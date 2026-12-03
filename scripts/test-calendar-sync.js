/**
 * Calendar revision sync tests (finding G3) — runs the REAL production code:
 *   src/calendarRevisionRegistry.js, src/firebaseScheduleStore.js (isolated local mode),
 *   src/scheduleExport.js, src/calendarService.js, employee-calendar.html (page controller)
 *   and index.html's finalizedSchedulePayload (through the scheduling-engine harness).
 *
 * Run:  node scripts/test-calendar-sync.js
 *
 * Synthetic data only. No network at all: global fetch throws, Google Calendar is an in-memory fake
 * (If-Match/ETag, 409/410/412, cancelled events, pagination, configurable search semantics and
 * collision detection — the official docs leave those last two ambiguous), and Firestore is either
 * the store's isolated localStorage mode or an in-memory optimistic-transaction fake.
 *
 * Previously known issues, fixed in Phase 7:
 *   PE-3: the calendar-link field kept a link created before a schedule change. It is now cleared
 *         whenever the displayed schedule changes (test in scripts/test-schedule-persistence.js).
 *         A link already shared still shows the schedule it was created for.
 *   PE-4: scripts/test-calendar-xss.js test 4 waited a fixed number of event-loop turns; it now polls
 *         until the page is ready.
 *   PE-5: scripts/test-calendar-isolation.js re-runs itself with `--experimental-vm-modules` when needed.
 *
 * Remaining concurrency limitations (by design, see the report):
 *   - Google Calendar and Firestore cannot be updated atomically together. A sync re-reads its link
 *     after writing and again at the end; events it created on dates a newer link took over are
 *     removed (compensation) and the run is never reported as successful. If that compensation itself
 *     fails, the run reports failure and the leftover older-revision event is removed by the next sync
 *     of the newest link (it owns that date and the event carries an older revision).
 *   - Updates (not creations) made by an older link just before a newer link took the date over are
 *     not undone by the older link; they carry the older revision and are replaced by the newer link's
 *     sync. Until that sync runs, the employee's calendar shows the older version for those dates.
 *   - The isolated local (development) mode serializes nothing between two publishes running at the
 *     same instant in one browser; production publishes use Firestore transactions.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");

// ---- No network, ever ------------------------------------------------------------------------------
globalThis.fetch = async url => { throw new Error(`network blocked in tests: ${url}`); };
const storage = new Map();
globalThis.localStorage = {
  getItem: key => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key)
};

let registryModule = null;
let storeModule = null;

const MANAGER = "manager-synthetic-uid-1";
const OTHER_MANAGER = "manager-synthetic-uid-2";
const TZ = "Asia/Jerusalem";
const TITLES = { night1: "נייט 1", night2: "נייט 2" };
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// ---- Fake Google Calendar ------------------------------------------------------------------------
// Like the real API, stored times come back as RFC 3339 WITH the offset of the event's time zone
// ("2026-11-03T14:30:00+02:00", "+03:00" in summer), even when they were sent without one plus a timeZone.
function asGoogleTime(time) {
  if (!time?.dateTime || !time.timeZone || /(Z|[+-]\d\d:\d\d)$/i.test(time.dateTime)) return time;
  const local = time.dateTime.slice(0, 19);
  const approximate = new Date(Date.parse(`${local}Z`) - 2 * 3600 * 1000);
  const name = new Intl.DateTimeFormat("en-US", { timeZone: time.timeZone, timeZoneName: "longOffset" })
    .formatToParts(approximate).find(part => part.type === "timeZoneName").value; // "GMT+02:00"
  return { ...time, dateTime: `${local}${name === "GMT" ? "+00:00" : name.slice(3)}` };
}
const asGoogleReturns = event => ({ ...event,
  ...(event.start ? { start: asGoogleTime(event.start) } : {}), ...(event.end ? { end: asGoogleTime(event.end) } : {}) });

function createFakeGoogle({ searchMode = "AND", detectCollisions = true, cancelledDetails = true, pageSize = 2500 } = {}) {
  const events = new Map();
  let etagSeq = 0;
  let autoSeq = 0;
  const google = {
    events,
    decoys: new Set(),
    requests: [],
    options: { searchMode, detectCollisions, cancelledDetails, pageSize },
    faults: [],
    hooks: []
  };
  const newEtag = () => `"etag-${++etagSeq}"`;
  const response = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => clone(body),
    text: async () => JSON.stringify(body ?? {})
  });
  const failure = (status, reason) => response(status, { error: { code: status, errors: [{ reason }], message: reason } });

  google.seed = event => {
    const seeded = { status: "confirmed", ...clone(event), etag: newEtag() };
    events.set(seeded.id, seeded);
    return clone(seeded);
  };
  google.userDelete = id => { // the employee deletes an event in Google Calendar
    const event = events.get(id);
    event.status = "cancelled";
    event.etag = newEtag();
  };
  google.userEdit = (id, changes) => {
    Object.assign(events.get(id), clone(changes), { etag: newEtag() });
  };
  google.fail = (match, status, { times = 1, reason = "backendError" } = {}) => google.faults.push({ match, status, times, reason });
  google.before = (match, fn, { times = 1 } = {}) => google.hooks.push({ match, fn, times });

  const eventTime = value => {
    const text = value?.dateTime || (value?.date ? `${value.date}T00:00:00` : "");
    return text ? Date.parse(`${text.slice(0, 19)}Z`) - 2 * 3600 * 1000 : NaN;
  };

  function list(params) {
    const constraints = params.getAll("privateExtendedProperty").map(item => {
      const index = item.indexOf("=");
      return [item.slice(0, index), item.slice(index + 1)];
    });
    const showDeleted = params.get("showDeleted") === "true";
    const timeMin = params.get("timeMin") ? Date.parse(params.get("timeMin")) : -Infinity;
    const timeMax = params.get("timeMax") ? Date.parse(params.get("timeMax")) : Infinity;
    let items = [...events.values()].filter(event => showDeleted || event.status !== "cancelled");
    items = items.filter(event => {
      if (google.options.searchMode === "IGNORE" || !constraints.length) return true;
      const props = event.extendedProperties?.private || {};
      const hits = constraints.map(([key, value]) => props[key] === value);
      return google.options.searchMode === "AND" ? hits.every(Boolean) : hits.some(Boolean);
    });
    if (google.options.searchMode !== "IGNORE") {
      items = items.filter(event => eventTime(event.end) > timeMin && eventTime(event.start) < timeMax);
    }
    items.sort((a, b) => (a.id < b.id ? -1 : 1));
    const size = Math.min(Number(params.get("maxResults") || 250), google.options.pageSize);
    const offset = Number(params.get("pageToken") || 0);
    const page = items.slice(offset, offset + size);
    const body = { items: page.map(clone) };
    if (offset + size < items.length) body.nextPageToken = String(offset + size);
    return body;
  }

  function insert(body) {
    let id = body.id;
    if (id !== undefined) {
      if (!/^[a-v0-9]{5,1024}$/.test(id)) return failure(400, "invalid");
      if (events.has(id)) {
        if (google.options.detectCollisions) return failure(409, "duplicate");
        id = `${id}duq${++autoSeq}`; // simulated undetected collision: a second copy appears
      }
    } else {
      id = `auto${String(++autoSeq).padStart(6, "0")}`;
    }
    const event = { ...asGoogleReturns(clone(body)), id, status: body.status || "confirmed", etag: newEtag() };
    events.set(id, event);
    return response(200, event);
  }

  google.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.origin !== "https://www.googleapis.com") throw new Error(`unexpected host ${parsed.origin}`);
    const method = (options.method || "GET").toUpperCase();
    const headers = options.headers || {};
    const request = { method, path: parsed.pathname, params: parsed.searchParams, ifMatch: headers["If-Match"] || null,
      body: options.body ? JSON.parse(options.body) : null };
    assert.equal(headers.Authorization, "Bearer test-token");
    google.requests.push({ method, path: parsed.pathname, ifMatch: request.ifMatch, search: parsed.search });
    for (const hook of google.hooks) {
      if (hook.times > 0 && hook.match(request)) {
        hook.times--;
        await hook.fn(request);
      }
    }
    for (const fault of google.faults) {
      if (fault.times > 0 && fault.match(request)) {
        fault.times--;
        return failure(fault.status, fault.reason);
      }
    }
    const base = "/calendar/v3/calendars/primary/events";
    if (parsed.pathname === base && method === "GET") return response(200, list(parsed.searchParams));
    if (parsed.pathname === base && method === "POST") return insert(request.body);
    const id = decodeURIComponent(parsed.pathname.slice(base.length + 1));
    const event = events.get(id);
    if (!event) return failure(404, "notFound");
    if (method === "GET") {
      if (event.status === "cancelled" && !google.options.cancelledDetails) {
        return response(200, { id: event.id, etag: event.etag, status: "cancelled" });
      }
      return response(200, event);
    }
    if (method === "PUT") {
      if (request.ifMatch && request.ifMatch !== event.etag) return failure(412, "conditionNotMet");
      const next = { ...asGoogleReturns(clone(request.body)), id: event.id, status: request.body.status || "confirmed", etag: newEtag() };
      events.set(id, next);
      return response(200, next);
    }
    if (method === "PATCH") { // used only by the legacy flow
      const next = asGoogleReturns({ ...event, ...clone(request.body), id: event.id, etag: newEtag() });
      events.set(id, next);
      return response(200, next);
    }
    if (method === "DELETE") {
      if (event.status === "cancelled") return failure(410, "deleted");
      if (request.ifMatch && request.ifMatch !== event.etag) return failure(412, "conditionNotMet");
      event.status = "cancelled";
      event.etag = newEtag();
      return { ok: true, status: 204, json: async () => null, text: async () => "" };
    }
    return failure(400, "unsupported");
  };
  return google;
}

// ---- Production scripts in sandboxes ---------------------------------------------------------------
function replaceAll(source, pattern, replacement, minimum) {
  const count = (source.match(pattern) || []).length;
  assert.ok(count >= minimum, `expected at least ${minimum} matches of ${pattern}`);
  return source.replace(pattern, replacement);
}

function loadCalendarService(google, { blocked = false } = {}) {
  const source = replaceAll(fs.readFileSync(path.join(ROOT, "src/calendarService.js"), "utf8"),
    /await import\("\.\/calendarIsolation\.js"\)/g, "__isolation", 3);
  const deviceStorage = new Map();
  const sandbox = {
    location: { hostname: "shift-arranger.web.app", port: "", protocol: "https:" },
    URLSearchParams, URL, TextEncoder, crypto: globalThis.crypto, setTimeout, clearTimeout, console, Date, Blob,
    localStorage: {
      getItem: key => (deviceStorage.has(key) ? deviceStorage.get(key) : null),
      setItem: (key, value) => deviceStorage.set(key, String(value)),
      removeItem: key => deviceStorage.delete(key)
    },
    fetch: (...args) => google.fetch(...args),
    __isolation: { assertCalendarExportAllowed() { if (blocked) throw new Error("FAIL-CLOSED: blocked in test"); } }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { service: sandbox.calendarService, deviceStorage, sandbox };
}

function scheduleExportSource() {
  return replaceAll(fs.readFileSync(path.join(ROOT, "src/scheduleExport.js"), "utf8"),
    /await import\("\.\/firebaseScheduleStore\.js"\)/g, "__store", 3);
}

function loadScheduleExport({ search = "", hash = "" } = {}) {
  const sandbox = {
    location: { href: `https://shift-arranger.web.app/employee-calendar.html${search}${hash}`, search, hash,
      hostname: "shift-arranger.web.app", port: "", protocol: "https:" },
    URL, URLSearchParams, TextEncoder, TextDecoder, crypto: globalThis.crypto, Blob, Response,
    CompressionStream: globalThis.CompressionStream, DecompressionStream: globalThis.DecompressionStream,
    btoa: text => Buffer.from(text, "binary").toString("base64"),
    atob: text => Buffer.from(text, "base64").toString("binary"),
    __store: storeModule
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scheduleExportSource(), sandbox);
  return sandbox.scheduleExport;
}

// ---- Publishing through the real code ----------------------------------------------------------------
function periodWeeks(startIso, endIso) {
  return [{ index: 0, label: "", startDate: startIso, endDate: endIso }];
}

function payloadOf({ start, end, shifts, extraNames = [] }) {
  const byDate = new Map();
  for (const [date, role, name] of shifts) {
    if (!byDate.has(date)) byDate.set(date, { date, dayName: "יום", assignments: [] });
    byDate.get(date).assignments.push({ employeeName: name, role, title: TITLES[role] });
  }
  const names = [...new Set([...shifts.map(item => item[2]), ...extraNames])].sort((a, b) => a.localeCompare(b, "he"));
  return {
    scheduleId: "schedule-synthetic",
    createdAt: "2026-10-25T10:00:00.000Z",
    timezone: TZ,
    weeks: periodWeeks(start, end),
    employees: names.map(name => ({ id: name, name })),
    entries: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    whatsappText: ""
  };
}

async function publish(spec, uid = MANAGER) {
  const manager = loadScheduleExport();
  const link = await manager.createEmployeeExportLink(payloadOf(spec), "employee-calendar.html", uid);
  return openLink(link);
}

async function openLink(link) {
  const url = new URL(link);
  const page = loadScheduleExport({ search: url.search, hash: url.hash });
  const schedule = await page.readEmployeePayload();
  return { link, id: url.searchParams.get("id"), schedule, page, readLinkState: () => page.readCalendarLinkState(schedule) };
}

function employeeIdOf(opened, name) {
  const employee = opened.schedule.employees.find(item => item.name === name);
  assert.ok(employee, `employee ${name} is in the link`);
  return employee.id;
}

async function sync(calendar, opened, name, extra = {}) {
  return calendar.service.syncGoogleCalendarEvents({
    schedule: opened.schedule,
    employeeId: employeeIdOf(opened, name),
    accessToken: "test-token",
    readLinkState: opened.readLinkState,
    backoffMs: 0,
    ...extra
  });
}

// Confirmed events this app owns for one employee, as "date role rev".
function shiftsInCalendar(google, opened, name) {
  const owner = opened.schedule.calendar.ownerKey;
  const emp = employeeIdOf(opened, name);
  return [...google.events.values()]
    .filter(event => event.status !== "cancelled" && !google.decoys.has(event.id))
    .filter(event => event.extendedProperties?.private?.app === "shifts-arranger"
      && event.extendedProperties.private.owner === owner && event.extendedProperties.private.emp === emp
      && event.extendedProperties.private.v === "2")
    .map(event => `${event.extendedProperties.private.date} ${event.extendedProperties.private.role} r${event.extendedProperties.private.rev}`)
    .sort();
}

function writes(google) {
  return google.requests.filter(request => request.method !== "GET");
}

// Events the sync must never touch, seeded next to the real ones.
async function seedUnrelated(google, calendar, opened, name) {
  const owner = opened.schedule.calendar.ownerKey;
  // Decoy dates follow the link period so that only the intended check can reject each decoy.
  const day = offset => {
    const date = new Date(`${opened.schedule.calendar.startIso}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  };
  const emp = employeeIdOf(opened, name);
  const key = (o, e, date, role) => calendar.service.syncKey(o, e, date, role);
  const at = date => ({ start: { dateTime: `${date}T14:30:00`, timeZone: TZ }, end: { dateTime: `${date}T15:30:00`, timeZone: TZ } });
  const props = (overrides, date = day(2), role = "night1") => ({
    private: { app: "shifts-arranger", v: "2", owner, emp, date, role, rev: "1", key: key(owner, emp, date, role), ...overrides }
  });
  const seeds = [
    { id: "personal00001", summary: "אירוע פרטי", ...at(day(2)) },
    { id: "allday000001", summary: "יום חופש", start: { date: day(3) }, end: { date: day(4) } },
    { id: "otherapp0001", summary: "נייט 1", ...at(day(2)), extendedProperties: props({ app: "other-app" }) },
    { id: "legacy000001", summary: "נייט 1", ...at(day(2)), extendedProperties: { private: {
      stableKey: `schedule-OLD:${emp}:${day(2)}:night1`, scheduleId: "schedule-OLD", employeeId: emp, role: "night1" } } },
    { id: "otherowner01", summary: "נייט 1", ...at(day(4)),
      extendedProperties: props({ owner: "0".repeat(32), key: key("0".repeat(32), emp, day(4), "night1") }, day(4)) },
    { id: "otheremp0001", summary: "נייט 1", ...at(day(4)),
      extendedProperties: props({ emp: "vvvvvvvvvvvvvvvv", key: key(owner, "vvvvvvvvvvvvvvvv", day(4), "night1") }, day(4)) },
    { id: "outside00001", summary: "נייט 1", ...at(day(-12)),
      extendedProperties: props({ date: day(-12), key: key(owner, emp, day(-12), "night1") }, day(-12)) },
    { id: "spoofowner01", summary: "נייט 1", ...at(day(4)), // another manager, key forged with ours
      extendedProperties: props({ owner: "0".repeat(32) }, day(4)) },
    { id: "spoofemp0001", summary: "נייט 1", ...at(day(4)), // another employee, key forged with ours
      extendedProperties: props({ emp: "vvvvvvvvvvvvvvvv" }, day(4)) },
    { id: "tampered0001", summary: "נייט 1", ...at(day(5)), extendedProperties: props({ key: "sa2:tampered" }, day(5)) },
    { id: "badrev000001", summary: "נייט 1", ...at(day(5)), extendedProperties: props({ rev: "abc" }, day(5)) },
    { id: "version10001", summary: "נייט 1", ...at(day(5)), extendedProperties: props({ v: "1" }, day(5)) },
    { id: "wrongrole001", summary: "נייט 3", ...at(day(5)), extendedProperties: props({ role: "night3" }, day(5)) }
  ];
  seeds.forEach(seed => google.decoys.add(seed.id));
  return seeds.map(seed => google.seed(seed));
}

function assertUntouched(google, seeded) {
  for (const original of seeded) {
    assert.deepEqual(google.events.get(original.id), original, `unrelated event ${original.id} is untouched`);
  }
}

// ---- Fake Firestore with optimistic transactions (Firestore semantics: retry on conflict) -----------
function createFakeFirestore() {
  const docs = new Map(); // path -> { version, data }
  const db = { docs, commits: 0, attempts: 0 };
  const read = key => docs.get(key) || { version: 0, data: null };
  db.runTransaction = async (body, { yieldBetweenReads = false } = {}) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      db.attempts++;
      const seen = new Map();
      const pending = new Map();
      const tx = {
        async get(key) {
          if (pending.size) throw new Error("Firestore transactions require all reads before writes");
          if (yieldBetweenReads) await new Promise(resolve => setImmediate(resolve));
          const current = read(key);
          seen.set(key, current.version);
          return { exists: () => current.data !== null, data: () => clone(current.data) };
        },
        set(key, data) { pending.set(key, { type: "set", data }); },
        update(key, data) {
          if (!seen.has(key) && read(key).data === null) throw new Error("update of a missing document");
          pending.set(key, { type: "update", data });
        }
      };
      const result = await body(tx);
      if ([...seen].some(([key, version]) => read(key).version !== version)) continue; // conflict: retry
      for (const [key, write] of pending) {
        const current = read(key);
        let data;
        if (write.type === "set") {
          data = clone(write.data);
        } else {
          if (current.data === null) throw new Error("update of a missing document");
          data = { ...current.data };
          for (const [field, change] of Object.entries(write.data)) {
            data[field] = change && change.__arrayUnion
              ? [...new Set([...(current.data[field] || []), ...change.__arrayUnion])]
              : clone(change);
          }
        }
        docs.set(key, { version: current.version + 1, data });
      }
      db.commits++;
      return result;
    }
    throw new Error("transaction failed after retries");
  };
  return db;
}

async function publishWithFakeFirestore(db, { uid = MANAGER, startIso, endIso, employeeNames, buildPayload, newLinkId, yieldBetweenReads = false }) {
  const ownerKey = await registryModule.ownerKeyForUid(uid);
  let counter = 0;
  return db.runTransaction(tx => registryModule.publishInTransaction(tx, {
    uid, ownerKey, startIso, endIso, employeeNames,
    buildPayload: buildPayload || (details => JSON.stringify({ v: 2, r: details.revision, e: details.employees.map(item => item.name) })),
    registryRef: `users/${uid}/appData/calendarRevisions`,
    linkRefFor: id => `users/${uid}/employeeSchedules/${id}`,
    newLinkId: newLinkId || (() => `L${String(++counter).padStart(9, "0")}${Math.random().toString(36).slice(2, 6)}`),
    sdk: { serverTimestamp: () => "SERVER_TIMESTAMP", arrayUnion: (...values) => ({ __arrayUnion: values }) }
  }), { yieldBetweenReads });
}

// ---- Tests -----------------------------------------------------------------------------------------
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// Registry and publication ----------------------------------------------------------------------------
test("R1. Publishing stores the revision, the period and stable employee ids — in the link and in the private registry", async () => {
  const opened = await publish({ start: "2026-11-01", end: "2026-11-14", shifts: [["2026-11-03", "night1", "דנה"]], extraNames: ["טל"] });
  const calendar = opened.schedule.calendar;
  assert.equal(calendar.revision, 1);
  assert.equal(calendar.startIso, "2026-11-01");
  assert.equal(calendar.endIso, "2026-11-14");
  assert.deepEqual(calendar.supersededDates, []);
  assert.match(calendar.ownerKey, /^[0-9a-f]{32}$/);
  for (const employee of opened.schedule.employees) assert.match(employee.id, /^[0-9a-v]{16}$/);
  const doc = JSON.parse(storage.get(`isolated_dev_emp_${opened.id}`));
  assert.equal(doc.calendarRevision, 1);
  assert.equal(doc.ownerUid, MANAGER);
  const registry = JSON.parse(storage.get(`isolated_dev_calendarRevisions_${MANAGER}`));
  assert.equal(registry.counter, 1);
  assert.equal(registry.links.length, 1);
  assert.equal(registry.links[0].activeDates.length, 14);
  assert.ok(!Object.values(registry.employees).some(record => record.id.includes("דנה")), "ids are not derived from names");
});

test("R2. Partially overlapping periods: only the overlapping dates of the older link are taken over", async () => {
  const first = await publish({ start: "2026-12-01", end: "2026-12-14", shifts: [["2026-12-02", "night1", "דנה"], ["2026-12-10", "night1", "אורן"]] });
  const second = await publish({ start: "2026-12-08", end: "2026-12-21", shifts: [["2026-12-09", "night1", "דנה"]] });
  assert.equal(second.schedule.calendar.revision, first.schedule.calendar.revision + 1);
  const firstState = await first.readLinkState();
  assert.deepEqual(firstState.supersededDates, ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14"]);
  assert.deepEqual((await second.readLinkState()).supersededDates, []);
  // The employee of the replaced dates stays selectable in the newer link, with no shifts.
  assert.ok(second.schedule.employees.some(item => item.name === "אורן"), "employee of replaced dates is listed");
  assert.equal(employeeIdOf(second, "אורן"), employeeIdOf(first, "אורן"), "same stable id");
  // A third link covering only the rest of the old period freezes the remaining dates.
  await publish({ start: "2026-12-01", end: "2026-12-07", shifts: [["2026-12-02", "night2", "דנה"]] });
  assert.equal((await first.readLinkState()).supersededDates.length, 14, "old link fully taken over");
  const registry = JSON.parse(storage.get(`isolated_dev_calendarRevisions_${MANAGER}`));
  assert.ok(!registry.links.some(link => link.id === first.id), "a fully replaced link is pruned from the registry");
});

test("R3. Employee identity: same id across links, after removal and re-addition, and for spacing/case variants; new spelling = new id", async () => {
  const a = await publish({ start: "2027-01-03", end: "2027-01-09", shifts: [["2027-01-04", "night1", "רוני"], ["2027-01-05", "night1", "Avi"]] });
  const b = await publish({ start: "2027-01-10", end: "2027-01-16", shifts: [["2027-01-11", "night1", "גיל"]] }); // רוני not in this link
  const c = await publish({ start: "2027-01-17", end: "2027-01-23", shifts: [["2027-01-18", "night1", " רוני "], ["2027-01-19", "night1", "avi"]] });
  assert.equal(employeeIdOf(c, " רוני ") || employeeIdOf(c, "רוני"), employeeIdOf(a, "רוני"));
  assert.equal(employeeIdOf(c, "avi"), employeeIdOf(a, "Avi"));
  const d = await publish({ start: "2027-01-24", end: "2027-01-30", shifts: [["2027-01-25", "night1", "רוני ב"]] });
  assert.notEqual(employeeIdOf(d, "רוני ב"), employeeIdOf(a, "רוני"));
  assert.ok(b.schedule.employees.every(item => item.name !== "רוני"));
});

test("R4. Atomic publication: a failure, a limit or a corrupt registry publishes nothing and changes nothing", async () => {
  const db = createFakeFirestore();
  await publishWithFakeFirestore(db, { startIso: "2026-11-01", endIso: "2026-11-14", employeeNames: ["דנה"] });
  const before = clone([...db.docs]);
  await assert.rejects(publishWithFakeFirestore(db, { startIso: "2026-11-01", endIso: "2026-11-14", employeeNames: ["דנה"],
    buildPayload: () => { throw new Error("payload failure"); } }), /payload failure/);
  assert.deepEqual(clone([...db.docs]), before, "failed payload: nothing written");

  // Transaction limit: more overlapping links than one transaction may update.
  const ownerKey = await registryModule.ownerKeyForUid(MANAGER);
  const crowded = registryModule.emptyRegistry();
  crowded.ownerKey = ownerKey;
  crowded.counter = registryModule.MAX_SUPERSEDED_LINKS_PER_PUBLISH + 1;
  for (let index = 1; index <= crowded.counter; index++) {
    crowded.links.push({ id: `L${index}`, revision: index, startIso: "2026-11-01", endIso: "2026-11-01", activeDates: ["2026-11-01"], employeeIds: [] });
  }
  const limited = createFakeFirestore();
  limited.docs.set(`users/${MANAGER}/appData/calendarRevisions`, { version: 1, data: crowded });
  const limitedBefore = clone([...limited.docs]);
  await assert.rejects(publishWithFakeFirestore(limited, { startIso: "2026-11-01", endIso: "2026-11-02", employeeNames: ["דנה"] }),
    error => error.code === "transaction-limit");
  assert.deepEqual(clone([...limited.docs]), limitedBefore, "limit: nothing written");

  // Registry size limit.
  const huge = registryModule.emptyRegistry();
  huge.ownerKey = ownerKey;
  huge.counter = 1;
  huge.links.push({ id: "L1", revision: 1, startIso: "2020-01-01", endIso: "2020-01-01",
    activeDates: Array.from({ length: 70000 }, () => "2020-01-01"), employeeIds: [] });
  const big = createFakeFirestore();
  big.docs.set(`users/${MANAGER}/appData/calendarRevisions`, { version: 1, data: huge });
  await assert.rejects(publishWithFakeFirestore(big, { startIso: "2026-11-01", endIso: "2026-11-02", employeeNames: ["דנה"] }),
    error => error.code === "registry-limit");
  assert.equal(big.docs.size, 1, "size limit: nothing written");

  // Corrupt registry: never repaired or overwritten.
  for (const corrupt of [{ version: 99 }, { version: 1, counter: -1, ownerKey: null, employees: {}, links: [] },
    { version: 1, counter: 1, ownerKey: null, employees: { "x": { id: "BAD!", name: "x" } }, links: [] }]) {
    const broken = createFakeFirestore();
    broken.docs.set(`users/${MANAGER}/appData/calendarRevisions`, { version: 1, data: corrupt });
    await assert.rejects(publishWithFakeFirestore(broken, { startIso: "2026-11-01", endIso: "2026-11-02", employeeNames: ["דנה"] }),
      error => error.code === "corrupt-registry");
    assert.deepEqual(broken.docs.get(`users/${MANAGER}/appData/calendarRevisions`).data, corrupt);
    assert.equal(broken.docs.size, 1);
  }
});

test("R5. Concurrent publications are ordered by the transaction counter, never by clocks; no update is lost", async () => {
  const db = createFakeFirestore();
  const results = await Promise.all([
    publishWithFakeFirestore(db, { startIso: "2026-11-01", endIso: "2026-11-14", employeeNames: ["דנה"], yieldBetweenReads: true }),
    publishWithFakeFirestore(db, { startIso: "2026-11-08", endIso: "2026-11-21", employeeNames: ["אורן"], yieldBetweenReads: true })
  ]);
  assert.deepEqual(results.map(item => item.revision).sort(), [1, 2], "distinct revisions");
  assert.ok(db.attempts > db.commits, "the conflicting transaction was retried");
  const registry = db.docs.get(`users/${MANAGER}/appData/calendarRevisions`).data;
  assert.equal(registry.counter, 2);
  assert.equal(Object.keys(registry.employees).length, 2, "both employees registered");
  const [older, newer] = [...results].sort((a, b) => a.revision - b.revision);
  const olderDoc = db.docs.get(`users/${MANAGER}/employeeSchedules/${older.id}`).data;
  const newerDoc = db.docs.get(`users/${MANAGER}/employeeSchedules/${newer.id}`).data;
  assert.deepEqual(newerDoc.supersededDates, []);
  assert.equal(olderDoc.supersededDates.length, 7, "the newer revision took over exactly the 7 shared dates");
  assert.equal(newerDoc.createdAt, "SERVER_TIMESTAMP");
});

test("R6. Legacy links keep their format and behavior; tampered revision fields are rejected", async () => {
  const manager = loadScheduleExport();
  const legacyLink = await manager.createEmployeeExportLink(payloadOf({ start: "2026-11-01", end: "2026-11-14",
    shifts: [["2026-11-03", "night1", "דנה"]] }), "employee-calendar.html", null);
  const legacy = await openLink(legacyLink);
  assert.equal(legacy.schedule.calendar, undefined, "no calendar revision on legacy links");
  assert.equal(legacy.schedule.employees[0].id, "דנה", "legacy employee id derived from the name, as before");
  const legacyDoc = JSON.parse(storage.get(`isolated_dev_emp_${legacy.id}`));
  assert.ok(!("calendarRevision" in legacyDoc) && !JSON.parse(legacyDoc.payload).r);

  // Hash links created before this change still open.
  const compact = { v: 2, id: "schedule-hash", c: "x", tz: TZ, w: [], e: ["דנה"], d: [["2026-11-03", "ג", 0, -1]] };
  const hashPage = loadScheduleExport({ hash: `#p=${Buffer.from(JSON.stringify(compact)).toString("base64url")}` });
  const fromHash = await hashPage.readEmployeePayload();
  assert.equal(fromHash.calendar, undefined);
  assert.equal(fromHash.entries.length, 1);

  // A revisioned link whose stored revision does not match its text is refused.
  const opened = await publish({ start: "2027-02-01", end: "2027-02-07", shifts: [["2027-02-02", "night1", "דנה"]] });
  const key = `isolated_dev_emp_${opened.id}`;
  const doc = JSON.parse(storage.get(key));
  storage.set(key, JSON.stringify({ ...doc, calendarRevision: doc.calendarRevision + 5 }));
  const reopened = await openLink(opened.link);
  assert.equal(reopened.schedule, null, "mismatching revision: the link does not open");
  await assert.rejects(opened.readLinkState(), /אינם תקינים/);
  storage.set(key, JSON.stringify(doc));
  const page = loadScheduleExport();
  assert.throws(() => page.expandCompactPayload({ v: 2, e: ["דנה"], d: [], r: 1, o: "zz", p: ["2026-11-01", "2026-11-02"], i: ["0123456789abcdef"] }),
    /אינו תקין/);
});

// Synchronization ---------------------------------------------------------------------------------------
test("S1. The same link synced twice creates no duplicates and writes nothing the second time", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const opened = await publish({ start: "2026-11-01", end: "2026-11-14", shifts: [["2026-11-03", "night1", "דנה"], ["2026-11-05", "night2", "דנה"]] });
  const seeded = await seedUnrelated(google, calendar, opened, "דנה");
  const first = await sync(calendar, opened, "דנה");
  assert.equal(first.created, 2);
  assert.equal(first.complete, true);
  const writesAfterFirst = writes(google).length;
  const second = await sync(calendar, opened, "דנה");
  assert.equal(second.unchanged, 2);
  assert.equal(writes(google).length, writesAfterFirst, "no writes on the second sync");
  assert.deepEqual(shiftsInCalendar(google, opened, "דנה"), ["2026-11-03 night1 r" + opened.schedule.calendar.revision, "2026-11-05 night2 r" + opened.schedule.calendar.revision]);
  assert.ok(calendar.service.isLinkSynced(opened.schedule, employeeIdOf(opened, "דנה")));
  assertUntouched(google, seeded);
});

test("S18. Times returned with offsets (winter, summer, both DST change days) are not rewritten; a genuine time change is", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  // Israel 2027: daylight saving time from 26.3 to 31.10. Shifts are 14:30–15:30 local time.
  const dates = ["2027-01-05", "2027-03-25", "2027-03-26", "2027-10-30", "2027-10-31"];
  const opened = await publish({ start: "2027-01-03", end: "2027-11-06", shifts: dates.map(date => [date, "night1", "דנה"]) });
  const first = await sync(calendar, opened, "דנה");
  assert.equal(first.created, 5);
  const eventOn = date => [...google.events.values()].find(event => event.extendedProperties?.private?.date === date);
  assert.deepEqual(dates.map(date => eventOn(date).start.dateTime.slice(19)), ["+02:00", "+02:00", "+03:00", "+03:00", "+02:00"],
    "the fake answers like Google: local time with the offset of that date");

  // 1. Unchanged events: nothing is written (the original bug rewrote every event here).
  const writesBefore = writes(google).length;
  const second = await sync(calendar, opened, "דנה");
  assert.equal(second.unchanged, 5);
  assert.equal(writes(google).length, writesBefore, "no writes on an unchanged re-sync");

  // 2. The same moments written another way (UTC) are still the same: nothing is written.
  google.userEdit(eventOn("2027-01-05").id, { start: { dateTime: "2027-01-05T12:30:00Z", timeZone: TZ } });
  google.userEdit(eventOn("2027-03-26").id, { end: { dateTime: "2027-03-26T12:30:00Z", timeZone: TZ } });
  const third = await sync(calendar, opened, "דנה");
  assert.equal(third.unchanged, 5);
  assert.equal(writes(google).length, writesBefore, "equivalent times are not rewritten");

  // 3. Genuine changes are restored: one hour later, and the same clock time with a different offset.
  google.userEdit(eventOn("2027-03-25").id, { start: { dateTime: "2027-03-25T15:30:00+02:00", timeZone: TZ } });
  google.userEdit(eventOn("2027-10-30").id, { start: { dateTime: "2027-10-30T14:30:00+02:00", timeZone: TZ } });
  const fourth = await sync(calendar, opened, "דנה");
  assert.equal(fourth.updated, 2);
  assert.equal(fourth.complete, true);
  assert.equal(eventOn("2027-03-25").start.dateTime, "2027-03-25T14:30:00+02:00");
  assert.equal(eventOn("2027-10-30").start.dateTime, "2027-10-30T14:30:00+03:00");
});

test("S2. The SAME schedule through a new link (e.g. after a reload) updates the same events — no duplicates", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const spec = { start: "2027-03-01", end: "2027-03-14", shifts: [["2027-03-02", "night1", "דנה"], ["2027-03-04", "night1", "דנה"], ["2027-03-09", "night2", "דנה"]] };
  const first = await publish(spec);
  await sync(calendar, first, "דנה");
  const second = await publish(spec);
  const result = await sync(calendar, second, "דנה");
  assert.equal(result.created, 0);
  assert.equal(result.updated, 3, "revision moved forward on the same events");
  assert.equal(shiftsInCalendar(google, second, "דנה").length, 3);
  assert.ok(shiftsInCalendar(google, second, "דנה").every(item => item.endsWith(`r${second.schedule.calendar.revision}`)));
  // The older link is now fully taken over: syncing it changes nothing.
  const before = writes(google).length;
  const old = await sync(calendar, first, "דנה");
  assert.equal(writes(google).length, before);
  assert.equal(old.frozenDates.length, 14);
});

test("S3. A revised schedule: changed role, removed shift, added shift — exact result, unrelated events untouched (AND, OR and ignored search filters)", async () => {
  for (const searchMode of ["AND", "OR", "IGNORE"]) {
    const google = createFakeGoogle({ searchMode, pageSize: 3 });
    const calendar = loadCalendarService(google);
    const v1 = await publish({ start: "2027-04-01", end: "2027-04-14", shifts: [
      ["2027-04-02", "night1", "דנה"], ["2027-04-04", "night1", "דנה"], ["2027-04-06", "night2", "דנה"], ["2027-04-06", "night1", "אורן"]] });
    const seeded = await seedUnrelated(google, calendar, v1, "דנה");
    await sync(calendar, v1, "דנה");
    await sync(calendar, v1, "אורן");
    const v2 = await publish({ start: "2027-04-01", end: "2027-04-14", shifts: [
      ["2027-04-02", "night2", "דנה"], // N1 -> N2
      ["2027-04-06", "night2", "דנה"], // unchanged; 4.4 removed
      ["2027-04-10", "night1", "דנה"], // added
      ["2027-04-06", "night1", "אורן"]] });
    const result = await sync(calendar, v2, "דנה");
    const rev = v2.schedule.calendar.revision;
    assert.deepEqual(shiftsInCalendar(google, v2, "דנה"), [`2027-04-02 night2 r${rev}`, `2027-04-06 night2 r${rev}`, `2027-04-10 night1 r${rev}`], searchMode);
    assert.equal(result.complete, true);
    assert.equal(result.deleted, 2, `${searchMode}: the old N1 on 2.4 and the removed 4.4`);
    assert.deepEqual(shiftsInCalendar(google, v1, "אורן"), [`2027-04-06 night1 r${v1.schedule.calendar.revision}`], "another employee's events untouched");
    assertUntouched(google, seeded);
  }
});

test("S4. Same employee in both shifts on one date: two events, both kept", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const opened = await publish({ start: "2027-05-01", end: "2027-05-07", shifts: [["2027-05-03", "night1", "דנה"], ["2027-05-03", "night2", "דנה"]] });
  await sync(calendar, opened, "דנה");
  await sync(calendar, opened, "דנה");
  assert.equal(shiftsInCalendar(google, opened, "דנה").length, 2);
});

test("S5. An employee left with zero shifts removes the old shifts — only on the dates the new link owns", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const v1 = await publish({ start: "2027-06-01", end: "2027-06-14", shifts: [["2027-06-02", "night1", "שירה"], ["2027-06-12", "night1", "שירה"]] });
  await sync(calendar, v1, "שירה");
  const v2 = await publish({ start: "2027-06-08", end: "2027-06-21", shifts: [["2027-06-09", "night1", "אורן"]] });
  assert.ok(v2.schedule.employees.some(item => item.name === "שירה"), "listed with no shifts");
  const result = await sync(calendar, v2, "שירה");
  assert.equal(result.complete, true);
  assert.deepEqual(shiftsInCalendar(google, v2, "שירה"), [`2027-06-02 night1 r${v1.schedule.calendar.revision}`],
    "12.6 (owned by the new link) removed; 2.6 (still owned by the old link) kept");
});

test("S17. A link never deletes on dates a newer link took over — even events older than itself", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const l0 = await publish({ start: "2028-10-01", end: "2028-10-14", shifts: [["2028-10-03", "night1", "דנה"], ["2028-10-10", "night1", "דנה"]] });
  await sync(calendar, l0, "דנה");
  const l1 = await publish({ start: "2028-10-01", end: "2028-10-14", shifts: [["2028-10-03", "night1", "דנה"]] }); // drops 10.10
  await publish({ start: "2028-10-08", end: "2028-10-21", shifts: [["2028-10-10", "night1", "דנה"]] }); // keeps 10.10, owns it now
  const result = await sync(calendar, l1, "דנה");
  assert.equal(result.complete, true);
  const rev0 = l0.schedule.calendar.revision;
  assert.deepEqual(shiftsInCalendar(google, l1, "דנה"), [`2028-10-03 night1 r${l1.schedule.calendar.revision}`, `2028-10-10 night1 r${rev0}`],
    "10.10 belongs to the newest link: untouched by the middle link");
});

test("S6. An older link can never restore removed shifts — even when the latest has zero shifts or every event was deleted", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const v1 = await publish({ start: "2027-07-01", end: "2027-07-14", shifts: [["2027-07-02", "night1", "נועה"], ["2027-07-03", "night1", "נועה"]] });
  await sync(calendar, v1, "נועה");
  const v2 = await publish({ start: "2027-07-01", end: "2027-07-14", shifts: [["2027-07-02", "night1", "אורן"]], extraNames: ["נועה"] });
  await sync(calendar, v2, "נועה");
  assert.deepEqual(shiftsInCalendar(google, v2, "נועה"), [], "removed by the latest link");
  const before = writes(google).length;
  const replay = await sync(calendar, v1, "נועה");
  assert.deepEqual(shiftsInCalendar(google, v2, "נועה"), [], "the older link restored nothing");
  assert.equal(writes(google).length, before, "and wrote nothing");
  assert.equal(replay.frozenDates.length, 14);
  // Also when the employee deleted everything by hand and another device has no local record.
  const otherDevice = loadCalendarService(google);
  await sync(otherDevice, v1, "נועה");
  assert.deepEqual(shiftsInCalendar(google, v2, "נועה"), []);
});

test("S7. Race: a newer link takes dates over DURING an older sync — the older sync's creations are compensated and it is not reported as success", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const v1 = await publish({ start: "2027-08-01", end: "2027-08-14", shifts: [["2027-08-03", "night1", "דנה"], ["2027-08-05", "night1", "דנה"]] });
  let v2 = null;
  google.before(request => request.method === "POST", async () => {
    v2 = await publish({ start: "2027-08-01", end: "2027-08-14", shifts: [["2027-08-03", "night2", "דנה"], ["2027-08-07", "night1", "דנה"]] });
    await sync(loadCalendarService(google), v2, "דנה");
  });
  const result = await sync(calendar, v1, "דנה");
  assert.equal(result.complete, false, "never reported as success");
  assert.equal(result.stale, true);
  assert.ok(result.compensated >= 1);
  const rev = v2.schedule.calendar.revision;
  assert.deepEqual(shiftsInCalendar(google, v2, "דנה"), [`2027-08-03 night2 r${rev}`, `2027-08-07 night1 r${rev}`], "exactly the newer schedule");
  assert.equal(calendar.service.isLinkSynced(v1.schedule, employeeIdOf(v1, "דנה")), false);
});

test("S8. Race: an older sync can never delete events a newer revision wrote in the meantime", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const v1 = await publish({ start: "2027-09-01", end: "2027-09-14", shifts: [["2027-09-03", "night1", "דנה"], ["2027-09-09", "night1", "דנה"]] });
  await sync(calendar, v1, "דנה");
  const v2 = await publish({ start: "2027-09-01", end: "2027-09-14", shifts: [["2027-09-03", "night1", "דנה"]] }); // removes 9.9
  let v3 = null;
  google.before(request => request.method === "DELETE", async () => {
    v3 = await publish({ start: "2027-09-01", end: "2027-09-14", shifts: [["2027-09-03", "night1", "דנה"], ["2027-09-09", "night1", "דנה"]] });
    await sync(loadCalendarService(google), v3, "דנה");
  });
  const result = await sync(calendar, v2, "דנה");
  const rev = v3.schedule.calendar.revision;
  assert.deepEqual(shiftsInCalendar(google, v3, "דנה"), [`2027-09-03 night1 r${rev}`, `2027-09-09 night1 r${rev}`], "newer events intact");
  assert.equal(result.complete, false);
  assert.ok(google.requests.some(request => request.method === "DELETE" && request.ifMatch), "deletes are conditional");
});

test("S9. Two devices syncing the same link at once: no duplicates, with and without Google detecting id collisions", async () => {
  for (const detectCollisions of [true, false]) {
    const google = createFakeGoogle({ detectCollisions });
    const opened = await publish({ start: "2027-10-01", end: "2027-10-14", shifts: [["2027-10-02", "night1", "דנה"], ["2027-10-04", "night2", "דנה"]] });
    const results = await Promise.allSettled([sync(loadCalendarService(google), opened, "דנה"), sync(loadCalendarService(google), opened, "דנה")]);
    assert.ok(results.some(item => item.status === "fulfilled"), "at least one device completes");
    if (results.some(item => item.status === "rejected")) {
      await sync(loadCalendarService(google), opened, "דנה"); // a retry is always safe
    } else if (!detectCollisions) {
      await sync(loadCalendarService(google), opened, "דנה");
    }
    assert.deepEqual(shiftsInCalendar(google, opened, "דנה").map(item => item.slice(0, 17)), ["2027-10-02 night1", "2027-10-04 night2"],
      `detectCollisions=${detectCollisions}: exactly one event per shift`);
  }
});

test("S10. Partial failures (create, update, delete) are reported as failures and a retry completes without duplicates", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const v1 = await publish({ start: "2027-11-01", end: "2027-11-14", shifts: [["2027-11-02", "night1", "דנה"], ["2027-11-03", "night1", "דנה"], ["2027-11-04", "night1", "דנה"]] });
  let posts = 0;
  google.fail(request => request.method === "POST" && ++posts === 2, 500);
  await assert.rejects(sync(calendar, v1, "דנה"));
  assert.equal(calendar.service.isLinkSynced(v1.schedule, employeeIdOf(v1, "דנה")), false);
  const retried = await sync(calendar, v1, "דנה");
  assert.equal(retried.complete, true);
  assert.equal(shiftsInCalendar(google, v1, "דנה").length, 3);

  const v2 = await publish({ start: "2027-11-01", end: "2027-11-14", shifts: [["2027-11-02", "night2", "דנה"]] });
  google.fail(request => request.method === "DELETE", 500);
  await assert.rejects(sync(calendar, v2, "דנה"));
  google.fail(request => request.method === "PUT", 503);
  const v3 = await publish({ start: "2027-11-01", end: "2027-11-14", shifts: [["2027-11-02", "night2", "דנה"]] });
  await assert.rejects(sync(calendar, v3, "דנה"));
  const finalRun = await sync(calendar, v3, "דנה");
  assert.equal(finalRun.complete, true);
  assert.deepEqual(shiftsInCalendar(google, v3, "דנה"), [`2027-11-02 night2 r${v3.schedule.calendar.revision}`]);
});

test("S11. A shift the employee deleted by hand is restored on the next sync; an unidentifiable deleted id is never overwritten", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const opened = await publish({ start: "2027-12-01", end: "2027-12-07", shifts: [["2027-12-02", "night1", "דנה"]] });
  await sync(calendar, opened, "דנה");
  const [event] = [...google.events.values()].filter(item => item.extendedProperties?.private?.app === "shifts-arranger");
  google.userDelete(event.id);
  const restored = await sync(calendar, opened, "דנה");
  assert.equal(restored.updated, 1);
  assert.equal(google.events.get(event.id).status, "confirmed");
  assert.equal([...google.events.values()].length, 1, "restored, not duplicated");

  const strict = createFakeGoogle({ cancelledDetails: false });
  const strictCalendar = loadCalendarService(strict);
  await sync(strictCalendar, opened, "דנה");
  const [own] = [...strict.events.values()];
  strict.userDelete(own.id);
  await assert.rejects(sync(strictCalendar, opened, "דנה"), /לא הושלם/);
  assert.equal(strict.events.size, 1, "no blind insert next to a deleted event that cannot be identified");
  assert.equal(strict.events.get(own.id).status, "cancelled");
});

test("S12. A foreign event occupying the computed id is left untouched; ours gets a Google-chosen id", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const opened = await publish({ start: "2028-01-02", end: "2028-01-08", shifts: [["2028-01-03", "night1", "דנה"]] });
  const key = calendar.service.syncKey(opened.schedule.calendar.ownerKey, employeeIdOf(opened, "דנה"), "2028-01-03", "night1");
  const foreign = google.seed({ id: await calendar.service.deterministicEventId(key), summary: "אירוע אחר",
    start: { dateTime: "2028-01-03T10:00:00", timeZone: TZ }, end: { dateTime: "2028-01-03T11:00:00", timeZone: TZ } });
  await sync(calendar, opened, "דנה");
  await sync(calendar, opened, "דנה");
  assert.deepEqual(google.events.get(foreign.id), foreign);
  assert.equal(shiftsInCalendar(google, opened, "דנה").length, 1);
});

test("S13. Conditional writes: an event edited between read and write is re-read (412) and only then updated; rate limits are retried", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const v1 = await publish({ start: "2028-02-01", end: "2028-02-07", shifts: [["2028-02-02", "night1", "דנה"]] });
  await sync(calendar, v1, "דנה");
  const [event] = [...google.events.values()];
  const v2 = await publish({ start: "2028-02-01", end: "2028-02-07", shifts: [["2028-02-02", "night1", "דנה"]] });
  google.before(request => request.method === "PUT", async () => google.userEdit(event.id, { description: "הערה של העובדת" }));
  google.fail(request => request.method === "GET" && request.path.endsWith("/events"), 429, { reason: "rateLimitExceeded" });
  const result = await sync(calendar, v2, "דנה");
  assert.equal(result.complete, true);
  const puts = google.requests.filter(request => request.method === "PUT");
  assert.equal(puts.length, 2, "first PUT rejected with 412, second succeeded");
  assert.ok(puts.every(request => request.ifMatch));
  assert.deepEqual(shiftsInCalendar(google, v2, "דנה"), [`2028-02-02 night1 r${v2.schedule.calendar.revision}`]);
});

test("S14. Fail-closed: blocked environments, missing token, mismatching link revision — zero Google requests", async () => {
  const google = createFakeGoogle();
  const opened = await publish({ start: "2028-03-01", end: "2028-03-07", shifts: [["2028-03-02", "night1", "דנה"]] });
  await assert.rejects(sync(loadCalendarService(google, { blocked: true }), opened, "דנה"), /FAIL-CLOSED/);
  const calendar = loadCalendarService(google);
  await assert.rejects(sync(calendar, opened, "דנה", { accessToken: "" }), /authorization/);
  await assert.rejects(sync(calendar, opened, "דנה", { readLinkState: async () => ({ revision: 999, supersededDates: [] }) }), /לא הושלם/);
  await assert.rejects(calendar.service.syncGoogleCalendarEvents({ schedule: { ...opened.schedule, calendar: { ...opened.schedule.calendar, ownerKey: "x" } },
    employeeId: employeeIdOf(opened, "דנה"), accessToken: "test-token", readLinkState: opened.readLinkState }), /אינו תקין/);
  assert.equal(google.requests.length, 0);
});

test("S15. A compensation that fails is reported as a failure, never as success", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const v1 = await publish({ start: "2028-04-01", end: "2028-04-14", shifts: [["2028-04-03", "night1", "דנה"]] });
  google.before(request => request.method === "POST", async () => {
    await publish({ start: "2028-04-01", end: "2028-04-14", shifts: [["2028-04-03", "night2", "אורן"]], extraNames: ["דנה"] });
    google.fail(request => request.method === "DELETE", 500, { times: 10 });
  });
  await assert.rejects(sync(calendar, v1, "דנה"), error => /לא הושלם/.test(error.message) && error.result?.stale === true);
  assert.equal(calendar.service.isLinkSynced(v1.schedule, employeeIdOf(v1, "דנה")), false);
});

test("S16. Legacy links keep the previous calendar behavior exactly (same requests, same keys)", async () => {
  const google = createFakeGoogle();
  const calendar = loadCalendarService(google);
  const schedule = { scheduleId: "schedule-legacy", employees: [{ id: "dana", name: "דנה" }],
    entries: [{ date: "2026-11-03", dayName: "ג", assignments: [{ employeeName: "דנה", role: "night1", title: "נייט 1" }] }] };
  await calendar.service.createGoogleCalendarEvents({ schedule, employeeId: "dana", accessToken: "test-token" });
  await calendar.service.createGoogleCalendarEvents({ schedule, employeeId: "dana", accessToken: "test-token" });
  assert.deepEqual(google.requests.map(request => request.method), ["GET", "POST", "PATCH"]);
  const [event] = [...google.events.values()];
  assert.equal(event.extendedProperties.private.stableKey, "schedule-legacy:dana:2026-11-03:night1");
});

// Manager payload ---------------------------------------------------------------------------------------
test("M1. The manager's link lists active employees with zero shifts; scheduling itself is unchanged", async () => {
  const { createEngine } = require("./helpers/scheduling-engine-harness.js");
  const names = ["אורן", "גלעד", "דנה", "הילה", "זיו", "טל"];
  const engine = createEngine({ seed: 5 });
  engine.configure({ startDate: "2026-11-01", weekCount: 1, workers: [...names.map(name => ({ name, min: 1, max: 3 })), { name: "רז", min: 0, max: 0 }] });
  [...names, "רז"].forEach(name => engine.submitAllOpenDays(name)); // רז: active (submitted), max 0 shifts
  engine.installServices({ scheduleExport: { employeeId: name => `id-${name}`, createScheduleId: () => "schedule-test" } });
  await engine.trigger("buildSchedule");
  const payload = engine.sandbox.finalizedSchedulePayload();
  const assigned = new Set(payload.entries.flatMap(entry => entry.assignments.map(item => item.employeeName)));
  assert.ok(!assigned.has("רז"), "max 0: no shifts");
  assert.ok(engine.sandbox.getWorkersData().some(worker => worker.name === "רז"), "an active worker");
  assert.ok(payload.employees.some(item => item.name === "רז"), "listed with zero shifts");
  const listedNames = clone(payload.employees.map(item => item.name)); // copied out of the sandbox realm
  assert.deepEqual(listedNames, [...listedNames].sort((a, b) => a.localeCompare(b, "he")));
});

// Employee page ------------------------------------------------------------------------------------------
function createPage({ opened, google, authorized = true }) {
  const html = fs.readFileSync(path.join(ROOT, "employee-calendar.html"), "utf8");
  const controller = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/import .*? from ".*?";/, "");
  const events = new Map();
  const node = (id = "") => ({
    id, disabled: false, hidden: true, value: "", className: "", dir: "", children: [], _text: "",
    classList: { set: new Set(), add(name) { this.set.add(name); }, remove(name) { this.set.delete(name); } },
    get textContent() { return this.children.length ? this.children.map(child => child.textContent).join("") : this._text; },
    set textContent(value) { this.children = []; this._text = String(value ?? ""); },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...children) { this.children = children; },
    addEventListener(event, callback) { events.set(`${id}:${event}`, callback); }
  });
  const elements = {};
  const calendar = loadCalendarService(google);
  const sandbox = calendar.sandbox;
  Object.assign(sandbox, {
    document: {
      getElementById: id => (elements[id] ||= node(id)),
      createElement: () => node(),
      addEventListener: (event, callback) => events.set(event, callback)
    },
    addEventListener: (event, callback) => events.set(`window:${event}`, callback),
    isCalendarExportBlocked: () => false,
    CALENDAR_ISOLATION_NOTICE: "",
    scheduleExport: { readEmployeePayload: async () => opened.schedule, readCalendarLinkState: () => opened.readLinkState() },
    googleOAuthService: {
      hasConfiguredClient: () => true, initialize: async () => {}, signIn: async () => ({ expiresAt: Date.now() + 3600000 }),
      isAuthorized: () => authorized, getAccessToken: () => (authorized ? "test-token" : "")
    }
  });
  vm.runInContext(controller, sandbox);
  const settle = async () => { for (let index = 0; index < 30; index++) await new Promise(resolve => setImmediate(resolve)); };
  return {
    elements, settle, calendar,
    async select(name) {
      elements.employeeSelect.value = opened.schedule.employees.find(item => item.name === name).id;
      events.get("employeeSelect:change")();
    },
    async click() {
      await events.get("addToCalendar:click")();
      await settle();
    }
  };
}

test("P1. Employee page: zero-shift employee shows 'אין משמרות' and can sync; success shows 'הסידור ביומן עודכן'", async () => {
  const google = createFakeGoogle();
  const v1 = await publish({ start: "2028-05-01", end: "2028-05-14", shifts: [["2028-05-03", "night1", "מיכל"]] });
  await sync(loadCalendarService(google), v1, "מיכל");
  const v2 = await publish({ start: "2028-05-01", end: "2028-05-14", shifts: [["2028-05-03", "night1", "אורן"]], extraNames: ["מיכל"] });
  const page = createPage({ opened: v2, google });
  await page.settle();
  await page.select("מיכל");
  assert.equal(page.elements.eventPreview.textContent, "אין משמרות");
  assert.equal(page.elements.exportStatus.textContent, "אין משמרות");
  assert.equal(page.elements.addToCalendar.disabled, false);
  await page.click();
  assert.equal(page.elements.calendarMessage.textContent, "הסידור ביומן עודכן");
  assert.equal(page.elements.addToCalendar.textContent, "האירוע נוצר");
  assert.deepEqual(shiftsInCalendar(google, v2, "מיכל"), []);
});

test("P2. Employee page: a fully replaced link shows 'קיים קישור עדכני יותר' and cannot sync; a partly replaced one says so", async () => {
  const google = createFakeGoogle();
  const v1 = await publish({ start: "2028-06-01", end: "2028-06-14", shifts: [["2028-06-03", "night1", "דנה"]] });
  await publish({ start: "2028-06-01", end: "2028-06-14", shifts: [["2028-06-03", "night1", "דנה"]] });
  const reopened = await openLink(v1.link);
  const page = createPage({ opened: reopened, google });
  await page.settle();
  await page.select("דנה");
  assert.equal(page.elements.previewMessage.textContent, "קיים קישור עדכני יותר");
  assert.equal(page.elements.addToCalendar.disabled, true);
  await page.click();
  assert.equal(page.elements.calendarMessage.textContent, "קיים קישור עדכני יותר");
  assert.equal(google.requests.length, 0);

  const p1 = await publish({ start: "2028-07-01", end: "2028-07-14", shifts: [["2028-07-03", "night1", "דנה"]] });
  await publish({ start: "2028-07-10", end: "2028-07-20", shifts: [["2028-07-11", "night1", "דנה"]] });
  const partial = createPage({ opened: await openLink(p1.link), google });
  await partial.settle();
  await partial.select("דנה");
  assert.equal(partial.elements.previewMessage.textContent, "קיים קישור עדכני יותר לחלק מהתאריכים");
  assert.equal(partial.elements.addToCalendar.disabled, false);
  await partial.click();
  assert.equal(partial.elements.calendarMessage.textContent, "הסידור ביומן עודכן. קיים קישור עדכני יותר לחלק מהתאריכים");
});

test("P3. Employee page: a failed or stale sync is never shown as success", async () => {
  const google = createFakeGoogle();
  const opened = await publish({ start: "2028-08-01", end: "2028-08-14", shifts: [["2028-08-03", "night1", "דנה"]] });
  google.fail(request => request.method === "POST", 500, { times: 5 });
  const page = createPage({ opened, google });
  await page.settle();
  await page.select("דנה");
  await page.click();
  assert.notEqual(page.elements.addToCalendar.textContent, "האירוע נוצר");
  assert.notEqual(page.elements.calendarMessage.textContent, "הסידור ביומן עודכן");

  const google2 = createFakeGoogle();
  const stale = await publish({ start: "2028-09-01", end: "2028-09-14", shifts: [["2028-09-03", "night1", "דנה"]] });
  google2.before(request => request.method === "POST", async () => {
    await publish({ start: "2028-09-01", end: "2028-09-14", shifts: [["2028-09-03", "night2", "דנה"]] });
  });
  const stalePage = createPage({ opened: stale, google: google2 });
  await stalePage.settle();
  await stalePage.select("דנה");
  await stalePage.click();
  assert.equal(stalePage.elements.calendarMessage.textContent, "קיים קישור עדכני יותר");
  assert.notEqual(stalePage.elements.addToCalendar.textContent, "האירוע נוצר");
});

test("P4. Employee page: legacy links still use the previous flow and messages", async () => {
  const google = createFakeGoogle();
  const legacy = { schedule: { scheduleId: "schedule-legacy-page", timezone: TZ, employees: [{ id: "dana", name: "דנה" }],
    entries: [{ date: "2026-11-03", dayName: "ג", assignments: [{ employeeName: "דנה", role: "night1", title: "נייט 1" }] }] } };
  const page = createPage({ opened: legacy, google });
  await page.settle();
  page.elements.employeeSelect.value = "dana";
  await page.click(); // nothing selected through change yet: still fine
  assert.equal(page.elements.calendarMessage.textContent, "המשמרות נוספו ליומן Google בהצלחה.");
  assert.deepEqual(google.requests.map(request => request.method), ["GET", "POST"]);
});

// ---- Runner -----------------------------------------------------------------------------------------
(async () => {
  registryModule = await import(pathToFileURL(path.join(ROOT, "src/calendarRevisionRegistry.js")).href);
  storeModule = await import(pathToFileURL(path.join(ROOT, "src/firebaseScheduleStore.js")).href);
  let passed = 0;
  let failed = 0;
  for (const item of tests) {
    try {
      await item.fn();
      passed++;
      console.log(`[PASS] ${item.name}`);
    } catch (error) {
      failed++;
      console.log(`[FAIL] ${item.name}`);
      console.log(String(error.stack || error).split("\n").slice(0, 8).map(line => `    ${line}`).join("\n"));
    }
  }
  console.log("\n=================================================");
  console.log("Calendar Sync Test Summary");
  console.log("=================================================");
  console.log(`Total:     ${tests.length}`);
  console.log(`Passed:    ${passed}`);
  console.log(`Failed:    ${failed}`);
  process.exitCode = failed ? 1 : 0;
})();
