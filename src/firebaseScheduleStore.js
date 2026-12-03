import {
  firebaseConfig,
  firestoreCollectionName,
  hasFirebaseConfig,
  isLocalEnvironment,
  EMULATOR_CONFIG,
  probeEmulator
} from "../firebase-config.js";

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const ID_LENGTH = 10;
const MAX_PAYLOAD_LENGTH = 200000;
const MAX_CREATE_ATTEMPTS = 8;

let firestoreDb = null;
let isEmulatorConnected = false;

class IdCollisionError extends Error {
  constructor() {
    super("Generated Firestore id already exists.");
    this.name = "IdCollisionError";
  }
}

async function getDb() {
  if (!hasFirebaseConfig()) {
    throw new Error("Firebase לא מוגדר. יש להדביק את firebaseConfig בקובץ firebase-config.js.");
  }
  if (!firestoreDb) {
    const { getApps, initializeApp, getApp } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-app.js");
    const { getFirestore, connectFirestoreEmulator } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js");

    const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    firestoreDb = getFirestore(app);

    if (isLocalEnvironment()) {
      const emulatorActive = await probeEmulator();
      if (emulatorActive && !isEmulatorConnected) {
        try {
          connectFirestoreEmulator(firestoreDb, EMULATOR_CONFIG.firestore.host, EMULATOR_CONFIG.firestore.port);
          isEmulatorConnected = true;
          console.info(`[ScheduleStore] Connected to local emulator at ${EMULATOR_CONFIG.firestore.host}:${EMULATOR_CONFIG.firestore.port}`);
        } catch (e) {}
      } else if (!emulatorActive) {
        if (typeof window !== "undefined") {
          window.__ISOLATED_DEV_MODE__ = true;
        }
      }
    }
  }
  return firestoreDb;
}

function assertValidPayload(payload) {
  if (typeof payload !== "string" || !payload.trim()) {
    throw new Error("אין נתוני סידור לשמירה.");
  }
  if (payload.length > MAX_PAYLOAD_LENGTH) {
    throw new Error("נתוני הסידור גדולים מדי לשיתוף.");
  }
}

function createDocumentId() {
  const bytes = new Uint8Array(ID_LENGTH);
  crypto.getRandomValues(bytes);
  let id = "";
  for (const byte of bytes) {
    id += ID_ALPHABET[byte % ID_ALPHABET.length];
  }
  return id;
}

function assertValidDocumentId(id) {
  if (!/^[A-Za-z0-9]{10}$/.test(id || "")) {
    throw new Error("מזהה הסידור בקישור אינו תקין.");
  }
}

export async function saveSchedulePayload(payload, uid = null) {
  assertValidPayload(payload);

  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  // FAIL-CLOSED SAFEGUARD:
  if (isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    const id = createDocumentId();
    const storageKey = `isolated_dev_emp_${id}`;
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(storageKey, JSON.stringify({
        payload,
        ownerUid: uid,
        createdAt: new Date().toISOString()
      }));
    }
    return { id, uid };
  }

  const db = await getDb();
  if (isLocal && !isEmulatorConnected) {
    throw new Error("FAIL-CLOSED: שמירת לוח עובדים לייצור חסומה מסביבת פיתוח מקומית ללא אימולטור.");
  }

  const { doc, runTransaction, serverTimestamp } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js");

  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
    const id = createDocumentId();
    const scheduleRef = uid
      ? doc(db, "users", uid, "employeeSchedules", id)
      : doc(db, firestoreCollectionName, id);
    try {
      await runTransaction(db, async transaction => {
        const existing = await transaction.get(scheduleRef);
        if (existing.exists()) {
          throw new IdCollisionError();
        }
        transaction.set(scheduleRef, {
          version: 1,
          createdAt: serverTimestamp(),
          ownerUid: uid || null,
          payload
        });
      });
      return { id, uid };
    } catch (error) {
      if (error instanceof IdCollisionError && attempt < MAX_CREATE_ATTEMPTS - 1) {
        continue;
      }
      throw error;
    }
  }

  throw new Error("נכשלה יצירת מזהה ייחודי לסידור. אנא נסה שוב.");
}

export async function loadSchedulePayload(id, uid = null) {
  assertValidDocumentId(id);

  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  // FAIL-CLOSED SAFEGUARD:
  if (isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    const storageKey = `isolated_dev_emp_${id}`;
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        try {
          return JSON.parse(raw).payload;
        } catch (e) {}
      }
    }
    throw new Error("לא נמצא סידור עבור הקישור הזה.");
  }

  const db = await getDb();
  const { doc, getDoc } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js");
  const scheduleRef = uid
    ? doc(db, "users", uid, "employeeSchedules", id)
    : doc(db, firestoreCollectionName, id);
  const snapshot = await getDoc(scheduleRef);

  if (!snapshot.exists()) {
    throw new Error("לא נמצא סידור עבור הקישור הזה.");
  }

  const data = snapshot.data();
  if (data?.version !== 1 || typeof data.payload !== "string" || !data.payload.trim()) {
    throw new Error("נתוני הסידור בקישור אינם תקינים.");
  }
  return data.payload;
}

export const readSchedulePayload = loadSchedulePayload;


// ---- Calendar revision registry (G3) ----
// Publishes a link together with its calendar revision in ONE transaction. See calendarRevisionRegistry.js.
export async function publishCalendarLink({ uid, startIso, endIso, employeeNames, buildPayload }) {
  if (!uid) throw new Error("נדרשת התחברות מנהל כדי ליצור קישור יומן.");
  const {
    publishInTransaction, ownerKeyForUid, randomStableId
  } = await import("./calendarRevisionRegistry.js");
  const ownerKey = await ownerKeyForUid(uid);
  const wrappedBuild = details => {
    const payload = buildPayload(details);
    assertValidPayload(payload);
    return payload;
  };
  const common = { uid, ownerKey, startIso, endIso, employeeNames, buildPayload: wrappedBuild,
    newLinkId: createDocumentId, maxIdAttempts: MAX_CREATE_ATTEMPTS, newStableId: () => randomStableId() };

  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  // FAIL-CLOSED SAFEGUARD: isolated local mode keeps everything in localStorage.
  if (isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    return runLocalTransaction(tx => publishInTransaction(tx, {
      ...common,
      registryRef: `isolated_dev_calendarRevisions_${uid}`,
      linkRefFor: id => `isolated_dev_emp_${id}`,
      sdk: { serverTimestamp: () => new Date().toISOString(), arrayUnion: (...values) => ({ __arrayUnion: values }) }
    }));
  }

  const db = await getDb();
  if (isLocal && !isEmulatorConnected) {
    throw new Error("FAIL-CLOSED: שמירת לוח עובדים לייצור חסומה מסביבת פיתוח מקומית ללא אימולטור.");
  }
  const { doc, runTransaction, serverTimestamp, arrayUnion } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js");
  return runTransaction(db, tx => publishInTransaction(tx, {
    ...common,
    registryRef: doc(db, "users", uid, "appData", "calendarRevisions"),
    linkRefFor: id => doc(db, "users", uid, "employeeSchedules", id),
    sdk: { serverTimestamp, arrayUnion }
  }));
}

// Isolated local mode only: buffered writes applied together at the end, nothing on failure.
async function runLocalTransaction(body) {
  const writes = new Map();
  const read = key => {
    if (writes.has(key)) throw new Error("local transaction: read after write");
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
    return raw ? JSON.parse(raw) : null;
  };
  const tx = {
    async get(key) {
      const value = read(key);
      return { exists: () => value !== null, data: () => value };
    },
    set(key, value) { writes.set(key, { type: "set", value }); },
    update(key, value) { writes.set(key, { type: "update", value }); }
  };
  const result = await body(tx);
  const finalValues = [];
  for (const [key, write] of writes) {
    if (write.type === "set") {
      const value = { ...write.value };
      // The employee-page reader expects the same { payload, ownerUid, createdAt } layout as before.
      finalValues.push([key, value]);
      continue;
    }
    const current = JSON.parse(localStorage.getItem(key) || "null");
    if (!current) throw new Error("local transaction: missing document");
    const next = { ...current };
    for (const [field, change] of Object.entries(write.value)) {
      next[field] = change && change.__arrayUnion
        ? [...new Set([...(Array.isArray(current[field]) ? current[field] : []), ...change.__arrayUnion])]
        : change;
    }
    finalValues.push([key, next]);
  }
  finalValues.forEach(([key, value]) => localStorage.setItem(key, JSON.stringify(value)));
  return result;
}

// Reads a link with its calendar revision fields: { payload, calendar: { revision, supersededDates } | null }.
export async function loadScheduleRecord(id, uid = null) {
  assertValidDocumentId(id);
  const { linkCalendarState } = await import("./calendarRevisionRegistry.js");

  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  if (isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(`isolated_dev_emp_${id}`) : null;
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (e) {}
    if (!data || typeof data.payload !== "string" || !data.payload.trim()) {
      throw new Error("לא נמצא סידור עבור הקישור הזה.");
    }
    return { payload: data.payload, calendar: linkCalendarState(data) };
  }

  const db = await getDb();
  const { doc, getDoc } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js");
  const scheduleRef = uid
    ? doc(db, "users", uid, "employeeSchedules", id)
    : doc(db, firestoreCollectionName, id);
  const snapshot = await getDoc(scheduleRef);
  if (!snapshot.exists()) {
    throw new Error("לא נמצא סידור עבור הקישור הזה.");
  }
  const data = snapshot.data();
  if (data?.version !== 1 || typeof data.payload !== "string" || !data.payload.trim()) {
    throw new Error("נתוני הסידור בקישור אינם תקינים.");
  }
  return { payload: data.payload, calendar: linkCalendarState(data) };
}
