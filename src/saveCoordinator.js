// Conflict-safe saving of the manager workspace (users/{uid}/appData/current) — Phase 6 E–F.
//
// Every save is a compare-and-set: it writes only if the stored document is still the version this
// page loaded (or last saved itself). A version is identified by THREE fields:
//   - saveRevision: a counter raised by every conflict-safe save;
//   - saveId:       a random id of the save that wrote the document;
//   - updatedAt:    the server time of the last write (every writer sets it, the legacy code included).
// Legacy tabs (code from before this change) overwrite the whole document without saveRevision and saveId
// but with a new updatedAt, so their writes are detected even though they never raise the counter.
//
// Nothing is ever written after a conflict: the page stops saving, keeps the unsaved data on screen and
// in a local backup (per user), and asks for a refresh. Failed saves are retried only through the same
// check, so a retry can never overwrite newer data.

export const SAVE_CONFLICT = "save-conflict";
export const SAVE_TIMEOUT = "save-timeout";
export const SAVE_CANCELLED = "save-cancelled";
export const UNKNOWN_TIME = "?";
export const BACKUP_KEY_PREFIX = "shiftArranger.unsavedBackup.v1.";
export const MAX_BACKUPS_PER_USER = 5;
export const DEFAULT_COMMIT_TIMEOUT_MS = 15000;

const VERSION_FIELDS = ["saveRevision", "saveId", "updatedAt"];

export class SaveError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = "SaveError";
    this.code = code;
    if (cause) this.cause = cause;
  }
}

export function conflictError() {
  return new SaveError(SAVE_CONFLICT, "הנתונים עודכנו בחלון או במכשיר אחר. רענן את הדף כדי להמשיך.");
}

export function randomSaveId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// Firestore Timestamp, ISO text (isolated mode) or nothing.
export function timeToken(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return `s:${value}`;
  if (typeof value === "object" && Number.isFinite(value.seconds) && Number.isFinite(value.nanoseconds)) {
    return `t:${value.seconds}.${value.nanoseconds}`;
  }
  if (typeof value?.toMillis === "function") return `m:${value.toMillis()}`;
  return `x:${JSON.stringify(value)}`;
}

export function versionOf(data) {
  if (!data) return { exists: false, revision: null, saveId: null, updatedAt: null };
  return {
    exists: true,
    revision: data.saveRevision === undefined ? null : data.saveRevision,
    saveId: typeof data.saveId === "string" ? data.saveId : null,
    updatedAt: timeToken(data.updatedAt)
  };
}

export function sameVersion(expected, actual) {
  if (expected.exists !== actual.exists) return false;
  if (!actual.exists) return true;
  return expected.revision === actual.revision
    && expected.saveId === actual.saveId
    && (expected.updatedAt === UNKNOWN_TIME || expected.updatedAt === actual.updatedAt);
}

export function nextRevision(actual) {
  return Number.isSafeInteger(actual.revision) && actual.revision >= 0 ? actual.revision + 1 : 1;
}

// The page's workspace data without the version fields (they are managed here only).
export function withoutVersionFields(data) {
  if (!data || typeof data !== "object") return data;
  const copy = { ...data };
  VERSION_FIELDS.forEach(field => delete copy[field]);
  return copy;
}

// Accepts the document if it is the expected version, or one of our own earlier writes whose outcome is
// unknown (a timed-out save may still have landed: it carries our saveId).
function matches(accept, actual) {
  return sameVersion(accept.base, actual) || (actual.exists && actual.saveId && accept.ownIds.includes(actual.saveId));
}

// ---- Backends ------------------------------------------------------------------------------------------
// backend.load(uid) -> data | null
// backend.commit(uid, accept, data, saveId) -> { revision, updatedAt }   (atomic check-and-write)

// Firestore: sdk = { doc, getDoc, runTransaction, getDocFromServer, serverTimestamp }.
export function createFirestoreBackend(getDb, getSdk) {
  return {
    async load(uid) {
      const db = await getDb();
      const sdk = await getSdk();
      const snapshot = await sdk.getDoc(sdk.doc(db, "users", uid, "appData", "current"));
      return snapshot.exists() ? snapshot.data() : null;
    },
    // Straight from the server, never from the local cache: used to recheck the version right before a
    // backup is restored.
    async loadFresh(uid) {
      const db = await getDb();
      const sdk = await getSdk();
      const snapshot = await sdk.getDocFromServer(sdk.doc(db, "users", uid, "appData", "current"));
      return snapshot.exists() ? snapshot.data() : null;
    },
    async commit(uid, accept, data, saveId) {
      const db = await getDb();
      const sdk = await getSdk();
      const ref = sdk.doc(db, "users", uid, "appData", "current");
      const revision = await sdk.runTransaction(db, async tx => {
        const snapshot = await tx.get(ref);
        const actual = versionOf(snapshot.exists() ? snapshot.data() : null);
        if (!matches(accept, actual)) throw conflictError();
        const next = nextRevision(actual);
        tx.set(ref, { ...data, saveRevision: next, saveId, updatedAt: sdk.serverTimestamp() });
        return next;
      });
      // The server time of our own write; unknown if it cannot be read back or someone wrote after us.
      let updatedAt = UNKNOWN_TIME;
      try {
        const snapshot = await sdk.getDocFromServer(ref);
        const stored = snapshot.exists() ? snapshot.data() : null;
        if (stored?.saveId === saveId && stored.saveRevision === revision) updatedAt = timeToken(stored.updatedAt);
      } catch (error) {
        // Keep UNKNOWN_TIME: saveRevision + saveId still identify the version.
      }
      return { revision, updatedAt };
    }
  };
}

// Isolated local development mode (no emulator): the same check on localStorage. Corrupt data is a load
// failure, never an empty workspace.
export function createLocalBackend(storage, now = () => new Date().toISOString()) {
  const keyFor = uid => `isolated_dev_appData_${uid}`;
  const read = uid => {
    const raw = storage.getItem(keyFor(uid));
    if (!raw) return null;
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not an object");
      return data;
    } catch (error) {
      throw new Error("נתוני סביבת העבודה המקומית פגומים. הטעינה הופסקה כדי להגן עליהם.");
    }
  };
  return {
    async load(uid) {
      return read(uid);
    },
    async loadFresh(uid) {
      return read(uid);
    },
    async commit(uid, accept, data, saveId) {
      // Synchronous read-check-write: nothing else on this page can run in between.
      const actual = versionOf(read(uid));
      if (!matches(accept, actual)) throw conflictError();
      const revision = nextRevision(actual);
      const updatedAt = now();
      storage.setItem(keyFor(uid), JSON.stringify({ ...data, saveRevision: revision, saveId, updatedAt }));
      return { revision, updatedAt: timeToken(updatedAt) };
    }
  };
}

// ---- Local backups ------------------------------------------------------------------------------------
// One key per authenticated user; each record also carries the uid and is ignored if it does not match.
// A backup is written only when changes could not be saved, and is never restored automatically.
export function createBackupStore(storage, now = () => new Date().toISOString()) {
  const keyFor = uid => `${BACKUP_KEY_PREFIX}${uid}`;
  function read(uid) {
    if (!uid || typeof uid !== "string" || !storage) return [];
    try {
      const record = JSON.parse(storage.getItem(keyFor(uid)) || "null");
      if (!record || record.uid !== uid || !Array.isArray(record.entries)) return [];
      return record.entries.filter(entry => entry && typeof entry.id === "string" && entry.data && typeof entry.data === "object");
    } catch (error) {
      return [];
    }
  }
  function store(uid, entries) {
    try {
      if (entries.length) storage.setItem(keyFor(uid), JSON.stringify({ uid, entries }));
      else storage.removeItem(keyFor(uid));
      return true;
    } catch (error) {
      console.warn("[UserData] Local backup could not be written:", error);
      return false;
    }
  }
  return {
    read,
    write(uid, id, data, base, reason) {
      if (!uid || typeof uid !== "string" || !storage) return false;
      const others = read(uid).filter(entry => entry.id !== id);
      const entry = { id, savedAt: now(), reason, base, data: withoutVersionFields(data) };
      return store(uid, [...others, entry].slice(-MAX_BACKUPS_PER_USER));
    },
    remove(uid, id) {
      if (!uid || !storage) return false;
      const entries = read(uid);
      if (!entries.some(entry => entry.id === id)) return true;
      return store(uid, entries.filter(entry => entry.id !== id));
    }
  };
}

// ---- Coordinator --------------------------------------------------------------------------------------
export function createSaveCoordinator({
  backend,
  backups = null,
  newSaveId = randomSaveId,
  commitTimeoutMs = DEFAULT_COMMIT_TIMEOUT_MS,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) },
  log = console
} = {}) {
  let generation = 0;
  let session = null;

  function newSession(uid, data) {
    return {
      uid,
      generation,
      base: { ...versionOf(data) },
      ownIds: [],
      pending: null,
      sending: null,
      inFlight: null,
      timer: null,
      blocked: null,
      lastError: null,
      backupId: newSaveId(),
      backupWritten: false,
      idleWaiters: []
    };
  }

  function current(target) {
    return session && target === session && target.generation === generation;
  }

  function writeBackup(target, data, reason) {
    if (!backups || !data) return false;
    const ok = backups.write(target.uid, target.backupId, data, target.base, reason);
    if (ok) target.backupWritten = true;
    return ok;
  }

  // The newest data not yet confirmed as saved: queued, or the save currently on its way.
  function unsavedData(target) {
    return target.pending?.data || target.sending || null;
  }

  function settle(waiters, error, value) {
    waiters.forEach(waiter => (error ? waiter.reject(error) : waiter.resolve(value)));
  }

  function notifyIdle(target) {
    if (target.inFlight || target.pending && !target.blocked && !target.lastError) return;
    const waiters = target.idleWaiters;
    target.idleWaiters = [];
    waiters.forEach(resolve => resolve());
  }

  function withTimeout(promise) {
    return new Promise((resolve, reject) => {
      const id = timers.setTimeout(() => reject(new SaveError(SAVE_TIMEOUT, "השמירה בענן לא הסתיימה בזמן.")), commitTimeoutMs);
      promise.then(value => { timers.clearTimeout(id); resolve(value); }, error => { timers.clearTimeout(id); reject(error); });
    });
  }

  // Runs queued saves one at a time. The in-flight marker is cleared in the same step the run ends, so a
  // save requested right after a finished one always starts a new run.
  function run(target) {
    if (target.inFlight) return target.inFlight;
    if (!target.pending || target.blocked || !current(target)) {
      notifyIdle(target);
      return Promise.resolve();
    }
    target.inFlight = (async () => {
      try {
        while (target.pending && !target.blocked && current(target)) {
          const job = target.pending;
          target.pending = null;
          target.sending = job.data;
          const saveId = newSaveId();
          target.ownIds.push(saveId);
          try {
            const accept = { base: target.base, ownIds: [...target.ownIds] };
            const result = await withTimeout(backend.commit(target.uid, accept, withoutVersionFields(job.data), saveId));
            target.sending = null;
            target.base = { exists: true, revision: result.revision, saveId, updatedAt: result.updatedAt };
            target.ownIds = [];
            target.lastError = null;
            if (!target.pending && target.backupWritten && backups) {
              // The cloud now holds everything this page wrote to the backup.
              if (backups.remove(target.uid, target.backupId)) target.backupWritten = false;
            }
            settle(job.waiters, null, { success: true, revision: result.revision });
          } catch (error) {
            target.sending = null;
            const failure = error instanceof SaveError ? error : new SaveError("save-failed", error?.message || "השמירה בענן נכשלה.", error);
            // Its saveId stays accepted: a failure can be ambiguous (the write may still have landed), and a
            // document carrying our own saveId is exactly the data this page wrote.
            // Keep the newest unsaved data: a newer edit (if any) supersedes this one.
            if (!target.pending) target.pending = { data: job.data, waiters: [] };
            if (failure.code === SAVE_CONFLICT) target.blocked = failure;
            else target.lastError = failure;
            // Even after logout or an account switch: the backup belongs to this save's own user.
            writeBackup(target, target.pending.data, failure.code);
            log.warn?.("[UserData] Save failed:", failure.code, failure.message);
            settle(job.waiters, failure);
            break;
          }
        }
      } finally {
        target.inFlight = null;
        notifyIdle(target);
      }
    })();
    return target.inFlight;
  }

  const api = {
    async load(uid) {
      if (!uid || typeof uid !== "string") throw new Error("מזהה משתמש (UID) אינו תקין.");
      api.endSession();
      const myGeneration = generation;
      const data = await backend.load(uid);
      if (myGeneration !== generation) throw new SaveError(SAVE_CANCELLED, "הטעינה בוטלה.");
      session = newSession(uid, data);
      return data ? withoutVersionFields(data) : null;
    },

    save(uid, data, { immediate = false, debounceMs = 600 } = {}) {
      const target = session;
      if (!target || !uid || target.uid !== uid) {
        return Promise.reject(new SaveError(SAVE_CANCELLED, "אין סביבת עבודה טעונה לשמירה."));
      }
      if (target.blocked) {
        target.pending = { data, waiters: target.pending?.waiters || [] };
        writeBackup(target, data, SAVE_CONFLICT);
        return Promise.reject(target.blocked);
      }
      return new Promise((resolve, reject) => {
        const waiters = target.pending ? target.pending.waiters : [];
        waiters.push({ resolve, reject });
        target.pending = { data, waiters };
        if (target.timer) timers.clearTimeout(target.timer);
        target.timer = null;
        if (immediate) {
          run(target);
        } else {
          target.timer = timers.setTimeout(() => {
            target.timer = null;
            if (current(target)) run(target);
          }, debounceMs);
        }
      });
    },

    // Retry after a network failure (the browser came back online, or the page asks). Same check as a save.
    retry() {
      const target = session;
      if (!target || target.blocked || !target.pending || target.inFlight || target.timer) return false;
      target.lastError = null;
      run(target);
      return true;
    },

    hasUnsavedChanges() {
      return Boolean(session && (session.pending || session.inFlight));
    },

    isBlocked() {
      return Boolean(session?.blocked);
    },

    // Before logout: try to save what is pending, within a time limit. Never waits forever.
    async flushBeforeLogout({ timeoutMs = 8000 } = {}) {
      const target = session;
      if (!target || !(target.pending || target.inFlight)) return { ok: true };
      // backedUp reports THIS backup write only (it is false if local storage is full or blocked), so the
      // page never claims a backup that was not saved.
      if (target.blocked) {
        const backedUp = writeBackup(target, unsavedData(target), SAVE_CONFLICT);
        return { ok: false, reason: SAVE_CONFLICT, backedUp };
      }
      if (target.timer) {
        timers.clearTimeout(target.timer);
        target.timer = null;
      }
      target.lastError = null;
      const idle = new Promise(resolve => {
        target.idleWaiters.push(resolve);
        run(target).catch(() => {});
      });
      let timedOut = false;
      let timerId = null;
      await Promise.race([idle, new Promise(resolve => { timerId = timers.setTimeout(() => { timedOut = true; resolve(); }, timeoutMs); })]);
      timers.clearTimeout(timerId);
      if (!target.pending && !target.inFlight) return { ok: true };
      const backedUp = writeBackup(target, unsavedData(target), timedOut ? SAVE_TIMEOUT : target.blocked ? SAVE_CONFLICT : "save-failed");
      return { ok: false, reason: target.blocked ? SAVE_CONFLICT : timedOut ? SAVE_TIMEOUT : "save-failed", backedUp };
    },

    // Logout or account switch: nothing queued for this session may run afterwards. Unsaved data is kept
    // in the user's local backup, never silently dropped. A save already sent cannot be recalled, but it
    // only ever targets its own user's document and still passes the version check.
    endSession() {
      generation++;
      const target = session;
      session = null;
      if (!target) return;
      if (target.timer) timers.clearTimeout(target.timer);
      target.timer = null;
      if (target.pending || target.sending) writeBackup(target, unsavedData(target), SAVE_CANCELLED);
      if (target.pending) {
        settle(target.pending.waiters, new SaveError(SAVE_CANCELLED, "השמירה בוטלה עם היציאה מהחשבון."));
        target.pending = null;
      }
    },

    // The newest local backup of this user's unsaved changes from an earlier session (never this one).
    // restorable: the cloud still holds exactly the version the backup was built on, so restoring it
    // overwrites nothing newer. Only the signed-in user's own backups are ever looked at.
    findBackup(uid) {
      const target = session;
      if (!backups || !target || target.uid !== uid) return null;
      const entries = backups.read(uid).filter(entry => entry.id !== target.backupId);
      const entry = entries[entries.length - 1];
      if (!entry) return null;
      const restorable = Boolean(entry.base && typeof entry.base === "object") && sameVersion(entry.base, target.base);
      return { id: entry.id, savedAt: entry.savedAt, reason: entry.reason, restorable, data: entry.data };
    },

    // Rechecks the cloud version straight from the server right before a restore. Returns
    //   { status: "restorable", data }  the cloud is unchanged: the page may show and save the backup;
    //   { status: "changed" }            newer cloud data exists: the backup is never restored;
    //   { status: "unavailable" }        the check could not be made: nothing is restored, the backup is kept.
    // When restorable, this session takes over the backup: it is deleted only after it is saved to the cloud.
    async prepareRestore(uid, backupId) {
      const target = session;
      if (!backups || !target || target.uid !== uid) return { status: "unavailable" };
      const entry = backups.read(uid).find(item => item.id === backupId);
      if (!entry || !entry.base || typeof entry.base !== "object") return { status: entry ? "changed" : "unavailable" };
      let actual;
      try {
        actual = versionOf(await backend.loadFresh(uid));
      } catch (error) {
        return { status: "unavailable" };
      }
      if (!current(target)) return { status: "unavailable" };
      if (!sameVersion(entry.base, actual) || !sameVersion(target.base, actual)) return { status: "changed" };
      target.backupId = entry.id;
      target.backupWritten = true;
      return { status: "restorable", data: entry.data };
    },

    // For tests and diagnostics.
    snapshot() {
      return session ? { uid: session.uid, base: { ...session.base }, blocked: session.blocked?.code || null,
        pending: Boolean(session.pending), inFlight: Boolean(session.inFlight) } : null;
    }
  };
  return api;
}
