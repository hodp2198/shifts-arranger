import {
  firebaseConfig,
  hasFirebaseConfig,
  isLocalEnvironment,
  EMULATOR_CONFIG,
  probeEmulator
} from "../../firebase-config.js";

let authInstance = null;
let firestoreInstance = null;
let isAuthEmulatorConnected = false;
let isFirestoreEmulatorConnected = false;
let legacyMigrationPromise = null;
let accessRequestDepth = 0;
let authEvaluationSeq = 0;
const localAuthListeners = new Set();

const LOCAL_DEV_AUTH_STORAGE_KEY = "isolated_dev_auth_logged_in";
const FIREBASE_LEGACY_DB_NAME = "firebaseLocalStorageDb";

// Bootstrap allowlist of authorized admin emails.
// Additional users are approved in Firestore (`accessRequests` status='approved' or `allowedUsers` approved=true).
export const ALLOWED_ADMIN_EMAILS = [
  "galp3er@gmail.com"
];

// Previously approved non-admin accounts preserved across migration (revocable via Firestore).
export const LEGACY_APPROVED_EMAILS = [
  "arad01245@gmail.com"
];

export const LOCAL_DEV_ADMIN_USER = {
  uid: "dev-local-admin",
  email: "dev-admin@shift-arranger.local",
  displayName: "מנהל פיתוח מקומי",
  isAnonymous: false,
  emailVerified: true
};

export function normalizeEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

export function isBootstrapAdminEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  return ALLOWED_ADMIN_EMAILS.some(entry => normalizeEmail(entry) === normalized);
}

export function isLegacyApprovedEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  return LEGACY_APPROVED_EMAILS.some(entry => normalizeEmail(entry) === normalized);
}

export function isAuthorizedAdmin(email) {
  return isBootstrapAdminEmail(email);
}

export function isAccessRequestInFlight() {
  return accessRequestDepth > 0;
}

function getSessionStorageSafe() {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch (_) {
    return null;
  }
}

function getLocalStorageSafe() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch (_) {
    return null;
  }
}

function hasSessionStorageFirebaseAuth() {
  const store = getSessionStorageSafe();
  if (!store) return false;
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith("firebase:authUser:")) {
        return true;
      }
    }
  } catch (_) {}
  return false;
}

function clearLegacyLocalStorageAuthKeys() {
  const localStore = getLocalStorageSafe();
  if (!localStore) return;
  try {
    const keysToRemove = [];
    for (let i = 0; i < localStore.length; i += 1) {
      const key = localStore.key(i);
      if (
        key === LOCAL_DEV_AUTH_STORAGE_KEY ||
        (key && (key.startsWith("firebase:authUser:") || key.startsWith("firebase:redirectUser:")))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStore.removeItem(key);
    }
  } catch (err) {
    console.warn("[Auth] Legacy localStorage cleanup warning:", err);
  }
}

/**
 * Selectively removes legacy persistent Firebase Auth storage artifacts without
 * deleting unrelated app data in localStorage or other IndexedDB databases.
 */
export async function migrateLegacyPersistentAuthStorage() {
  clearLegacyLocalStorageAuthKeys();
  if (legacyMigrationPromise) return legacyMigrationPromise;

  legacyMigrationPromise = (async () => {
    if (typeof indexedDB === "undefined" || hasSessionStorageFirebaseAuth()) {
      return;
    }

    try {
      let shouldDeleteLegacyDb = true;
      if (typeof indexedDB.databases === "function") {
        const dbs = await indexedDB.databases();
        shouldDeleteLegacyDb = Array.isArray(dbs) && dbs.some(db => db && db.name === FIREBASE_LEGACY_DB_NAME);
      }

      if (shouldDeleteLegacyDb) {
        await new Promise(resolve => {
          const req = indexedDB.deleteDatabase(FIREBASE_LEGACY_DB_NAME);
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        });
      }
    } catch (err) {
      console.warn("[Auth] Legacy IndexedDB auth cleanup warning:", err);
    }
  })();

  return legacyMigrationPromise;
}

function getLocalStoredUser() {
  clearLegacyLocalStorageAuthKeys();
  const sessionStore = getSessionStorageSafe();
  if (!sessionStore) return null;
  const isLogged = sessionStore.getItem(LOCAL_DEV_AUTH_STORAGE_KEY);
  return isLogged === "true" ? LOCAL_DEV_ADMIN_USER : null;
}

function notifyLocalAuthListeners(user) {
  for (const listener of localAuthListeners) {
    try {
      listener(user);
    } catch (e) {
      console.error("[LocalAuth] Error in listener:", e);
    }
  }
}

async function getAuthFirestore() {
  if (!hasFirebaseConfig()) {
    throw new Error("הגדרות Firebase אינן תקינות או חסרות ב-firebase-config.js");
  }

  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;
  if (isLocal && !emulatorActive) {
    throw new Error("FAIL-CLOSED: גישה לשרת הייצור חסומה מסביבת פיתוח מקומית ללא אימולטור.");
  }

  if (!firestoreInstance) {
    const { initializeApp, getApps, getApp } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-app.js");
    const { getFirestore, connectFirestoreEmulator } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js");
    const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    firestoreInstance = getFirestore(app);

    if (isLocal && emulatorActive && !isFirestoreEmulatorConnected) {
      try {
        connectFirestoreEmulator(firestoreInstance, EMULATOR_CONFIG.firestore.host, EMULATOR_CONFIG.firestore.port);
        isFirestoreEmulatorConnected = true;
      } catch (e) {
        console.warn("[Auth] Firestore emulator connection warning:", e);
      }
    }
  }

  return firestoreInstance;
}

export async function getFirebaseAuth() {
  if (!hasFirebaseConfig()) {
    throw new Error("הגדרות Firebase אינן תקינות או חסרות ב-firebase-config.js");
  }

  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  if (isLocal && !emulatorActive) {
    throw new Error("FAIL-CLOSED: התחברות לשרת הייצור חסומה מסביבת פיתוח מקומית ללא אימולטור.");
  }

  if (!authInstance) {
    // Clear legacy persistent Firebase Auth storage before initializing session-only Auth.
    await migrateLegacyPersistentAuthStorage();

    const { initializeApp, getApps, getApp } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-app.js");
    const {
      initializeAuth,
      getAuth,
      connectAuthEmulator,
      setPersistence,
      browserSessionPersistence,
      browserPopupRedirectResolver
    } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");

    const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    try {
      authInstance = initializeAuth(app, {
        persistence: browserSessionPersistence,
        popupRedirectResolver: browserPopupRedirectResolver
      });
    } catch (initErr) {
      if (initErr?.code === "auth/already-initialized") {
        authInstance = getAuth(app);
        await setPersistence(authInstance, browserSessionPersistence);
      } else {
        throw initErr;
      }
    }

    if (isLocal && emulatorActive && !isAuthEmulatorConnected) {
      try {
        connectAuthEmulator(authInstance, EMULATOR_CONFIG.auth.url, { disableWarnings: true });
        isAuthEmulatorConnected = true;
        console.info(`[Auth] Connected to local emulator at ${EMULATOR_CONFIG.auth.url}`);
      } catch (e) {
        console.warn("[Auth] Emulator connection warning:", e);
      }
    }
  }

  return authInstance;
}

export async function checkUserAuthorization(user, deps = {}) {
  if (!user || !user.email || user.emailVerified !== true) {
    return { authorized: false, reason: "missing_verified_email" };
  }

  const emailLower = normalizeEmail(user.email);
  if (!emailLower) {
    return { authorized: false, reason: "invalid_email" };
  }

  if (isBootstrapAdminEmail(emailLower)) {
    return { authorized: true, source: "bootstrap" };
  }

  try {
    const db = deps.db || await getAuthFirestore();
    const firestoreModule = deps.firestoreModule || await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js");
    const { doc, getDoc } = firestoreModule;

    const [allowSnap, reqSnap] = await Promise.all([
      getDoc(doc(db, "allowedUsers", emailLower)),
      getDoc(doc(db, "accessRequests", emailLower))
    ]);

    const allowExists = allowSnap.exists();
    const allowApproved = allowExists && allowSnap.data()?.approved === true;
    const reqExists = reqSnap.exists();
    const reqStatus = reqExists ? (reqSnap.data()?.status || "pending") : "none";

    // Explicit revocation in either collection overrides approval in the other
    if (allowExists && !allowApproved) {
      return {
        authorized: false,
        requestStatus: (reqStatus === "rejected" || reqStatus === "revoked") ? reqStatus : "revoked"
      };
    }

    if (reqExists && (reqStatus === "rejected" || reqStatus === "revoked")) {
      return { authorized: false, requestStatus: reqStatus };
    }

    if (allowApproved) {
      return { authorized: true, source: "allowedUsers" };
    }

    if (reqExists && reqStatus === "approved") {
      return { authorized: true, source: "accessRequests" };
    }

    if (isLegacyApprovedEmail(emailLower)) {
      return { authorized: true, source: "legacyApproved" };
    }

    return { authorized: false, requestStatus: reqStatus };
  } catch (err) {
    console.warn("[Auth] Authorization check failed:", err);
    return { authorized: false, reason: "verification_failed", error: err };
  }
}

export function translateAuthError(error) {
  if (!error) return "אירעה שגיאה בלתי צפויה בהתחברות.";
  const code = error.code || "";

  switch (code) {
    case "auth/invalid-email":
      return "כתובת האימייל שהוזנה אינה תקינה.";
    case "auth/user-not-found":
      return "משתמש זה אינו קיים במערכת.";
    case "auth/wrong-password":
    case "auth/invalid-credential":
      return "אימייל או סיסמה שגויים. אנא נסה שוב.";
    case "auth/user-disabled":
      return "חשבון משתמש זה הושבת.";
    case "auth/too-many-requests":
      return "יותר מדי ניסיונות כושלים. אנא המתן מספר דקות ונסה שוב.";
    case "auth/network-request-failed":
      return "שגיאת תקשורת. אנא בדוק את חיבור האינטרנט שלך.";
    case "auth/operation-not-allowed":
      return "שיטת התחברות זו אינה מופעלת עדיין ב-Firebase Console.";
    case "auth/popup-closed-by-user":
      return "חלון ההתחברות של Google נסגר לפני השלמת התהליך.";
    case "auth/popup-blocked":
      return "הדפדפן חסם את החלון הקופץ. אנא אשר פתיחת חלונות קופצים ונסה שוב.";
    default:
      return error.message || "שגיאה בהתחברות למערכת.";
  }
}

function buildUnauthorizedError(email, requestStatus) {
  let message = `החשבון ${email} אינו מורשה לגשת למערכת. ניתן להגיש בקשת גישה באמצעות הקישור למטה.`;
  if (requestStatus === "pending") {
    message = `בקשת הגישה עבור ${email} עדיין ממתינה לאישור מנהל.`;
  } else if (requestStatus === "rejected" || requestStatus === "revoked") {
    message = `בקשת הגישה עבור ${email} נדחתה או בוטלה.`;
  }
  const err = new Error(message);
  err.code = "auth/unauthorized-user";
  err.requestStatus = requestStatus || "none";
  return err;
}

export async function loginWithGoogle() {
  if (isAccessRequestInFlight()) {
    throw new Error("תהליך בקשת גישה פעיל כרגע. אנא המתן לסיומו.");
  }

  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  // FAIL-CLOSED SAFEGUARD for localhost:
  if (isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    const sessionStore = getSessionStorageSafe();
    if (sessionStore) {
      sessionStore.setItem(LOCAL_DEV_AUTH_STORAGE_KEY, "true");
    }
    notifyLocalAuthListeners(LOCAL_DEV_ADMIN_USER);
    return LOCAL_DEV_ADMIN_USER;
  }

  const auth = await getFirebaseAuth();
  const { GoogleAuthProvider, signInWithPopup, signOut } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  let result;
  try {
    result = await signInWithPopup(auth, provider);
  } catch (error) {
    const translated = new Error(translateAuthError(error));
    translated.code = error?.code;
    translated.originalError = error;
    throw translated;
  }

  const user = result.user;
  if (!user || !user.email || user.emailVerified !== true) {
    await signOut(auth);
    throw new Error("לא התקבלו פרטי משתמש מאומתים מ-Google.");
  }

  const authz = await checkUserAuthorization(user);
  if (!authz.authorized) {
    await signOut(auth);
    throw buildUnauthorizedError(user.email, authz.requestStatus);
  }

  return user;
}

export const loginLocalDev = loginWithGoogle;

export async function loginWithEmailPassword(email, password) {
  if (isAccessRequestInFlight()) {
    throw new Error("תהליך בקשת גישה פעיל כרגע. אנא המתן לסיומו.");
  }

  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  if (isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    const sessionStore = getSessionStorageSafe();
    if (sessionStore) {
      sessionStore.setItem(LOCAL_DEV_AUTH_STORAGE_KEY, "true");
    }
    notifyLocalAuthListeners(LOCAL_DEV_ADMIN_USER);
    return LOCAL_DEV_ADMIN_USER;
  }

  const auth = await getFirebaseAuth();
  const { signInWithEmailAndPassword, signOut } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");

  const result = await signInWithEmailAndPassword(auth, email.trim(), password);
  const user = result.user;

  if (!user || !user.email || user.emailVerified !== true) {
    await signOut(auth);
    throw new Error("לא התקבלו פרטי משתמש מאומתים.");
  }

  const authz = await checkUserAuthorization(user);
  if (!authz.authorized) {
    await signOut(auth);
    throw buildUnauthorizedError(user.email, authz.requestStatus);
  }

  return user;
}

/**
 * Submits an access request for an unauthorized Google user.
 * Protected against race conditions with onAdminAuthStateChanged and prevents duplicates.
 * Never grants access automatically and always signs out the transient Auth session.
 */
export async function requestAccessWithGoogle(deps = {}) {
  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  if (!deps.auth && isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    throw new Error("הגשת בקשת גישה באמצעות Google אינה זמינה במצב פיתוח מבודד (ללא אימולטור).");
  }

  accessRequestDepth += 1;
  let auth = deps.auth || null;
  let signOutFn = deps.signOut || null;

  try {
    if (!auth) {
      auth = await getFirebaseAuth();
    }
    const authModule = deps.authModule || await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");
    signOutFn = signOutFn || authModule.signOut;

    let user = deps.user || null;
    if (!user) {
      const { GoogleAuthProvider, signInWithPopup } = authModule;
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      let result;
      try {
        result = await signInWithPopup(auth, provider);
      } catch (error) {
        const translated = new Error(translateAuthError(error));
        translated.code = error?.code;
        translated.originalError = error;
        throw translated;
      }
      user = result?.user || null;
    }

    if (!user || !user.email || user.emailVerified !== true) {
      throw new Error("לא התקבלו פרטי משתמש מאומתים מ-Google.");
    }

    const emailLower = normalizeEmail(user.email);
    const db = deps.db || await getAuthFirestore();
    const firestoreModule = deps.firestoreModule || await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js");
    const { doc, getDoc, setDoc, serverTimestamp } = firestoreModule;

    if (isBootstrapAdminEmail(emailLower)) {
      return {
        status: "already_authorized",
        email: user.email,
        message: "לחשבון זה כבר קיימת הרשאת מנהל במערכת. ניתן להתחבר כרגיל."
      };
    }

    const requestRef = doc(db, "accessRequests", emailLower);
    const [allowSnap, existingSnap] = await Promise.all([
      getDoc(doc(db, "allowedUsers", emailLower)),
      getDoc(requestRef)
    ]);

    const allowExists = allowSnap.exists();
    const allowApproved = allowExists && allowSnap.data()?.approved === true;
    const existingStatus = existingSnap.exists() ? (existingSnap.data()?.status || "pending") : "none";

    if (allowExists && !allowApproved) {
      return {
        status: "rejected",
        email: user.email,
        message: `הרשאת הגישה עבור ${user.email} בוטלה.`
      };
    }

    if (existingStatus === "rejected" || existingStatus === "revoked") {
      return {
        status: "rejected",
        email: user.email,
        message: `בקשת הגישה עבור ${user.email} נדחתה או בוטלה.`
      };
    }

    if (allowApproved || existingStatus === "approved" || isLegacyApprovedEmail(emailLower)) {
      return {
        status: "already_authorized",
        email: user.email,
        message: "לחשבון זה כבר קיימת הרשאת גישה מאושרת. ניתן להתחבר כרגיל."
      };
    }

    if (existingSnap.exists()) {
      return {
        status: "duplicate_pending",
        email: user.email,
        message: `כבר נשלחה בקשת גישה עבור ${user.email} והיא ממתינה לאישור.`
      };
    }

    try {
      await setDoc(requestRef, {
        uid: user.uid,
        email: user.email.trim(),
        emailLower,
        displayName: typeof user.displayName === "string" ? user.displayName.trim() : "",
        status: "pending",
        requestedAt: serverTimestamp()
      });
    } catch (writeErr) {
      const code = writeErr?.code || "";
      if (code === "permission-denied" || code === "already-exists") {
        const retrySnap = await getDoc(requestRef).catch(() => null);
        if (retrySnap && retrySnap.exists()) {
          const retryStatus = retrySnap.data()?.status || "pending";
          return {
            status: retryStatus === "rejected" ? "rejected" : "duplicate_pending",
            email: user.email,
            message: retryStatus === "rejected"
              ? `בקשת הגישה עבור ${user.email} נדחתה בעבר.`
              : `כבר נשלחה בקשת גישה עבור ${user.email} והיא ממתינה לאישור.`
          };
        }
      }
      throw writeErr;
    }

    return {
      status: "submitted",
      email: user.email,
      message: `בקשת הגישה עבור ${user.email} נשלחה בהצלחה וממתינה לאישור מנהל.`
    };
  } finally {
    try {
      if (auth && signOutFn) {
        await signOutFn(auth);
      }
    } catch (signOutErr) {
      console.warn("[Auth] Failed to sign out after access request:", signOutErr);
    }
    accessRequestDepth = Math.max(0, accessRequestDepth - 1);
  }
}

export async function logoutAdmin() {
  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  if (isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    const sessionStore = getSessionStorageSafe();
    if (sessionStore) {
      sessionStore.removeItem(LOCAL_DEV_AUTH_STORAGE_KEY);
    }
    const localStore = getLocalStorageSafe();
    if (localStore) {
      localStore.removeItem(LOCAL_DEV_AUTH_STORAGE_KEY);
    }
    notifyLocalAuthListeners(null);
    return;
  }

  const auth = await getFirebaseAuth();
  const { signOut } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");
  await signOut(auth);
}

function attachFirebaseAuthListener(auth, onAuthStateChanged, signOut, callback) {
  return onAuthStateChanged(auth, async user => {
    const seq = ++authEvaluationSeq;
    if (!user) {
      if (seq === authEvaluationSeq) callback(null);
      return;
    }
    if (isAccessRequestInFlight()) {
      // Keep main app unmounted while requestAccessWithGoogle holds the transient Auth session.
      callback(null);
      return;
    }
    const authz = await checkUserAuthorization(user);
    if (seq !== authEvaluationSeq || isAccessRequestInFlight()) {
      return;
    }
    if (authz.authorized) {
      callback(user);
    } else {
      try {
        await signOut(auth);
      } catch (_) {}
      if (seq === authEvaluationSeq && !isAccessRequestInFlight()) {
        callback(null);
      }
    }
  });
}

export function getCurrentAdminUser() {
  if (isLocalEnvironment()) {
    return getLocalStoredUser() || authInstance?.currentUser || null;
  }
  return authInstance?.currentUser || null;
}

export function onAdminAuthStateChanged(callback) {
  const isLocal = isLocalEnvironment();

  if (isLocal) {
    // Synchronously register listener immediately to prevent any race condition
    localAuthListeners.add(callback);

    // Asynchronously dispatch current local state
    const currentUser = getLocalStoredUser();
    setTimeout(() => {
      if (localAuthListeners.has(callback)) {
        callback(currentUser);
      }
    }, 0);

    // If emulator becomes active and not in forced isolated mode, connect emulator listener
    let emulatorUnsubscribe = () => {};
    probeEmulator().then(async emulatorActive => {
      if (emulatorActive && typeof window !== "undefined" && !window.__ISOLATED_DEV_MODE__) {
        try {
          const auth = await getFirebaseAuth();
          const { onAuthStateChanged, signOut } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");
          emulatorUnsubscribe = attachFirebaseAuthListener(auth, onAuthStateChanged, signOut, callback);
        } catch (e) {
          console.warn("[Auth] Emulator auth listener notice:", e);
        }
      }
    }).catch(() => {});

    return () => {
      localAuthListeners.delete(callback);
      emulatorUnsubscribe();
    };
  }

  // Production path
  let unsubscribeFn = () => {};
  getFirebaseAuth().then(async auth => {
    const { onAuthStateChanged, signOut } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");
    unsubscribeFn = attachFirebaseAuthListener(auth, onAuthStateChanged, signOut, callback);
  }).catch(err => {
    console.error("[Auth] Error setting up auth state listener:", err);
    callback(null);
  });

  return () => unsubscribeFn();
}
