import {
  firebaseConfig,
  hasFirebaseConfig,
  isLocalEnvironment,
  EMULATOR_CONFIG,
  probeEmulator
} from "../firebase-config.js";
import {
  createSaveCoordinator,
  createFirestoreBackend,
  createLocalBackend,
  createBackupStore
} from "./saveCoordinator.js";

let firestoreDb = null;
let isEmulatorConnected = false;

async function getDb() {
  if (!hasFirebaseConfig()) {
    throw new Error("Firebase אינו מוגדר בקובץ firebase-config.js.");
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
          console.info(`[UserData] Connected to local emulator at ${EMULATOR_CONFIG.firestore.host}:${EMULATOR_CONFIG.firestore.port}`);
        } catch (e) {
          console.warn("[UserData] Emulator connection warning:", e);
        }
      } else if (!emulatorActive) {
        if (typeof window !== "undefined") {
          window.__ISOLATED_DEV_MODE__ = true;
        }
      }
    }
  }
  return firestoreDb;
}

// Conflict-safe saving (Phase 6 E–F): see saveCoordinator.js.
const FIRESTORE_URL = "https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js";

async function useIsolatedStore() {
  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;
  // FAIL-CLOSED SAFEGUARD: a local environment without an emulator never touches Firestore.
  return isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__));
}

// Resolved on every call, as before (the storage may be set up after this module loads).
const hasStorage = () => typeof localStorage !== "undefined" && localStorage !== null;
const browserStorage = {
  getItem: key => (hasStorage() ? localStorage.getItem(key) : null),
  setItem: (key, value) => {
    if (!hasStorage()) throw new Error("האחסון המקומי אינו זמין.");
    localStorage.setItem(key, value);
  },
  removeItem: key => (hasStorage() ? localStorage.removeItem(key) : undefined)
};
const localBackend = createLocalBackend(browserStorage);
const firestoreBackend = createFirestoreBackend(getDb, () => import(FIRESTORE_URL));

const backend = {
  async load(uid) {
    if (await useIsolatedStore()) return localBackend.load(uid);
    return firestoreBackend.load(uid);
  },
  async loadFresh(uid) {
    if (await useIsolatedStore()) return localBackend.loadFresh(uid);
    return firestoreBackend.loadFresh(uid);
  },
  async commit(uid, accept, data, saveId) {
    if (await useIsolatedStore()) {
      return localBackend.commit(uid, accept, data, saveId);
    }
    await getDb();
    if (isLocalEnvironment() && !isEmulatorConnected) {
      throw new Error("FAIL-CLOSED: שמירה לשרת הייצור חסומה מסביבת פיתוח מקומית ללא אימולטור.");
    }
    return firestoreBackend.commit(uid, accept, data, saveId);
  }
};

const coordinator = createSaveCoordinator({
  backend,
  backups: createBackupStore(browserStorage)
});

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  // Retry a failed save when the connection returns. The retry uses the same version check.
  window.addEventListener("online", () => coordinator.retry());
}

export async function loadUserAppData(uid) {
  if (!uid || typeof uid !== "string") {
    throw new Error("מזהה משתמש (UID) אינו תקין.");
  }
  return coordinator.load(uid);
}

// Logout or account switch: queued saves never run afterwards; unsaved data goes to the user's local backup.
export function cancelPendingSave() {
  coordinator.endSession();
}

export async function saveUserAppData(uid, data, options = {}) {
  if (!uid || typeof uid !== "string") {
    return;
  }
  return coordinator.save(uid, data, {
    immediate: Boolean(options.immediate),
    debounceMs: options.debounceMs ?? 600
  });
}

export function retryPendingSave() {
  return coordinator.retry();
}

export function hasUnsavedChanges() {
  return coordinator.hasUnsavedChanges();
}

export function flushBeforeLogout(options) {
  return coordinator.flushBeforeLogout(options);
}

// The newest local backup of THIS user's unsaved changes from an earlier session, or null. Never restored
// automatically: the page asks first, and restores only after prepareBackupRestore rechecks the cloud.
export function findUnsavedBackup(uid) {
  return coordinator.findBackup(uid);
}

export function prepareBackupRestore(uid, backupId) {
  return coordinator.prepareRestore(uid, backupId);
}
