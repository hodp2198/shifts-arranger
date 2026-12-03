// Private calendar revision registry — finding G3 (duplicate Google Calendar events on revised schedules).
//
// One private document per manager: users/{uid}/appData/calendarRevisions (covered by the existing
// appData rule: only the owning manager can read or write it). It holds:
//   - counter:    a revision number ordered by Firestore transactions (never by a client clock);
//   - ownerKey:   an anonymous hash of the manager id, written into the manager's calendar events;
//   - employees:  normalized name -> { id, name } — a random, never-changing identifier per employee;
//   - links:      the published links that still own at least one date (id, revision, period, active dates).
//
// Publishing a link is ONE transaction: it raises the counter, creates the link document and marks the
// overlapping dates of older links as superseded (supersededDates on their documents). Dates outside the
// new period stay owned by the older links. Everything is computed before the first write, so a failure
// (including a limit) publishes nothing.

export const REGISTRY_VERSION = 1;
// Firestore allows at most 500 writes per transaction: new link + registry + superseded links.
export const MAX_SUPERSEDED_LINKS_PER_PUBLISH = 400;
// Firestore documents are limited to 1 MiB.
export const MAX_REGISTRY_LENGTH = 800000;
export const MAX_PERIOD_DAYS = 400;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const STABLE_ID = /^[0-9a-v]{8,64}$/;
const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";

export class CalendarRegistryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CalendarRegistryError";
    this.code = code;
  }
}

export function randomStableId(length = 16) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let id = "";
  for (const byte of bytes) id += BASE32HEX[byte % BASE32HEX.length];
  return id;
}

export function normalizeEmployeeName(name) {
  return String(name ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function isIsoDate(value) {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function periodDates(startIso, endIso) {
  if (!isIsoDate(startIso) || !isIsoDate(endIso) || startIso > endIso) {
    throw new CalendarRegistryError("invalid-period", "תקופת הסידור אינה תקינה.");
  }
  const dates = [];
  const cursor = new Date(`${startIso}T00:00:00Z`);
  while (true) {
    const iso = cursor.toISOString().slice(0, 10);
    dates.push(iso);
    if (iso === endIso) break;
    if (dates.length >= MAX_PERIOD_DAYS) throw new CalendarRegistryError("invalid-period", "תקופת הסידור ארוכה מדי.");
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

export function emptyRegistry() {
  return { version: REGISTRY_VERSION, counter: 0, ownerKey: null, employees: {}, links: [] };
}

// Strict validation: an unexpected registry is never "repaired" or overwritten — publishing stops instead.
export function readRegistry(data) {
  if (data === null || data === undefined) return emptyRegistry();
  const corrupt = () => new CalendarRegistryError("corrupt-registry", "רישום הגרסאות של היומן אינו תקין. הקישור לא נוצר.");
  if (typeof data !== "object" || data.version !== REGISTRY_VERSION) throw corrupt();
  if (!Number.isSafeInteger(data.counter) || data.counter < 0) throw corrupt();
  if (data.ownerKey !== null && (typeof data.ownerKey !== "string" || !/^[0-9a-f]{32}$/.test(data.ownerKey))) throw corrupt();
  if (!data.employees || typeof data.employees !== "object" || Array.isArray(data.employees)) throw corrupt();
  const ids = new Set();
  const employees = {};
  for (const [key, record] of Object.entries(data.employees)) {
    if (!record || typeof record.name !== "string" || !STABLE_ID.test(record.id || "") || ids.has(record.id)) throw corrupt();
    if (normalizeEmployeeName(record.name) !== key) throw corrupt();
    ids.add(record.id);
    employees[key] = { id: record.id, name: record.name };
  }
  if (!Array.isArray(data.links)) throw corrupt();
  const links = data.links.map(link => {
    if (!link || typeof link.id !== "string" || !link.id) throw corrupt();
    if (!Number.isSafeInteger(link.revision) || link.revision < 1 || link.revision > data.counter) throw corrupt();
    if (!isIsoDate(link.startIso) || !isIsoDate(link.endIso)) throw corrupt();
    if (!Array.isArray(link.activeDates) || !link.activeDates.every(isIsoDate)) throw corrupt();
    if (!Array.isArray(link.employeeIds) || !link.employeeIds.every(id => ids.has(id))) throw corrupt();
    return { id: link.id, revision: link.revision, startIso: link.startIso, endIso: link.endIso,
      activeDates: [...link.activeDates], employeeIds: [...link.employeeIds] };
  });
  return { version: REGISTRY_VERSION, counter: data.counter, ownerKey: data.ownerKey, employees, links };
}

// Pure planning step. Returns what to publish; nothing is written here.
export function planPublication(registryData, { startIso, endIso, employeeNames, ownerKey, newStableId = randomStableId }) {
  if (typeof ownerKey !== "string" || !/^[0-9a-f]{32}$/.test(ownerKey)) {
    throw new CalendarRegistryError("invalid-owner", "זיהוי המנהל אינו תקין.");
  }
  const registry = readRegistry(registryData);
  if (registry.ownerKey && registry.ownerKey !== ownerKey) {
    throw new CalendarRegistryError("corrupt-registry", "רישום הגרסאות של היומן אינו תקין. הקישור לא נוצר.");
  }
  registry.ownerKey = ownerKey;
  const dates = periodDates(startIso, endIso);
  const dateSet = new Set(dates);
  const revision = registry.counter + 1;
  registry.counter = revision;

  const usedIds = new Set(Object.values(registry.employees).map(record => record.id));
  const nameById = new Map(Object.values(registry.employees).map(record => [record.id, record.name]));
  const employees = [];
  const listed = new Set();
  for (const name of employeeNames || []) {
    const key = normalizeEmployeeName(name);
    if (!key || registry.employees[key] && listed.has(registry.employees[key].id)) continue;
    if (!registry.employees[key]) {
      let id;
      let attempts = 0;
      do {
        id = newStableId();
        if (++attempts > 20) throw new CalendarRegistryError("id-generation", "נכשלה יצירת מזהה עובד.");
      } while (!STABLE_ID.test(id) || usedIds.has(id));
      usedIds.add(id);
      registry.employees[key] = { id, name: String(name).trim() };
      nameById.set(id, registry.employees[key].name);
    }
    listed.add(registry.employees[key].id);
    employees.push({ name: String(name).trim(), id: registry.employees[key].id, extra: false });
  }

  const supersede = [];
  const remaining = [];
  for (const link of registry.links) {
    const frozen = link.activeDates.filter(date => dateSet.has(date));
    if (!frozen.length) {
      remaining.push(link);
      continue;
    }
    supersede.push({ linkId: link.id, revision: link.revision, dates: frozen });
    // Employees of the replaced dates stay selectable (with no shifts) so they can remove old shifts.
    for (const id of link.employeeIds) {
      if (!listed.has(id) && nameById.has(id)) {
        listed.add(id);
        employees.push({ name: nameById.get(id), id, extra: true });
      }
    }
    const left = link.activeDates.filter(date => !dateSet.has(date));
    if (left.length) remaining.push({ ...link, activeDates: left });
  }
  if (supersede.length > MAX_SUPERSEDED_LINKS_PER_PUBLISH) {
    throw new CalendarRegistryError("transaction-limit", "יותר מדי קישורים קודמים חופפים לתקופה. הקישור לא נוצר.");
  }

  return {
    revision,
    ownerKey,
    startIso,
    endIso,
    employees,
    supersede,
    finalize(linkId) {
      if (typeof linkId !== "string" || !linkId) throw new CalendarRegistryError("invalid-link", "מזהה הקישור אינו תקין.");
      const next = {
        ...registry,
        links: [...remaining, { id: linkId, revision, startIso, endIso, activeDates: dates, employeeIds: employees.map(item => item.id) }]
      };
      if (JSON.stringify(next).length > MAX_REGISTRY_LENGTH) {
        throw new CalendarRegistryError("registry-limit", "רישום הגרסאות של היומן גדול מדי. הקישור לא נוצר.");
      }
      return next;
    }
  };
}

// Runs inside ONE transaction (Firestore runTransaction, or the isolated local store). All reads happen
// before the first write; any error before the end publishes nothing.
//   tx:  { get(ref) -> { exists(), data() }, set(ref, data), update(ref, data) }
//   sdk: { serverTimestamp(), arrayUnion(...values) }
export async function publishInTransaction(tx, {
  uid, ownerKey, startIso, endIso, employeeNames, buildPayload,
  registryRef, linkRefFor, newLinkId, sdk, maxIdAttempts = 8, newStableId
}) {
  const registrySnapshot = await tx.get(registryRef);
  const plan = planPublication(registrySnapshot.exists() ? registrySnapshot.data() : null,
    { startIso, endIso, employeeNames, ownerKey, newStableId });

  let linkId = null;
  let linkRef = null;
  for (let attempt = 0; attempt < maxIdAttempts && !linkId; attempt++) {
    const candidate = newLinkId();
    const ref = linkRefFor(candidate);
    const snapshot = await tx.get(ref);
    if (!snapshot.exists()) {
      linkId = candidate;
      linkRef = ref;
    }
  }
  if (!linkId) throw new CalendarRegistryError("id-collision", "נכשלה יצירת מזהה ייחודי לסידור. אנא נסה שוב.");

  const superseded = [];
  for (const item of plan.supersede) {
    const ref = linkRefFor(item.linkId);
    const snapshot = await tx.get(ref);
    // A link document that no longer exists has nothing to protect; its registry entry is pruned by finalize.
    if (snapshot.exists()) superseded.push({ ref, dates: item.dates });
  }

  const payload = buildPayload({ linkId, revision: plan.revision, ownerKey, employees: plan.employees,
    startIso, endIso });
  if (typeof payload !== "string" || !payload.trim()) {
    throw new CalendarRegistryError("invalid-payload", "אין נתוני סידור לשמירה.");
  }
  const registry = plan.finalize(linkId);

  tx.set(linkRef, {
    version: 1,
    createdAt: sdk.serverTimestamp(),
    ownerUid: uid,
    payload,
    calendarRevision: plan.revision,
    supersededDates: []
  });
  for (const item of superseded) {
    tx.update(item.ref, { supersededDates: sdk.arrayUnion(...item.dates) });
  }
  tx.set(registryRef, registry);
  return { id: linkId, uid, revision: plan.revision, superseded: superseded.length };
}

// The link document fields the employee page relies on, validated.
export function linkCalendarState(data) {
  const revision = data?.calendarRevision;
  if (!Number.isSafeInteger(revision) || revision < 1) return null;
  const supersededDates = Array.isArray(data.supersededDates) ? data.supersededDates : [];
  if (!supersededDates.every(isIsoDate)) {
    throw new CalendarRegistryError("corrupt-link", "נתוני הסידור בקישור אינם תקינים.");
  }
  return { revision, supersededDates: [...new Set(supersededDates)].sort() };
}

export async function ownerKeyForUid(uid) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`shifts-arranger-owner:${uid}`));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
