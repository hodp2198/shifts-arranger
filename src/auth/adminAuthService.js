import {
  firebaseConfig,
  hasFirebaseConfig,
  isLocalEnvironment,
  EMULATOR_CONFIG,
  probeEmulator
} from "../../firebase-config.js";

let authInstance = null;
let firebaseAuthModule = null;
let authReadyPromise = null;
let firestoreInstance = null;
let firestoreModuleCache = null;
let isAuthEmulatorConnected = false;
let isFirestoreEmulatorConnected = false;
let legacyMigrationPromise = null;
let accessRequestDepth = 0;
let inFlightAccessRequestPromise = null;
let authEvaluationSeq = 0;
const localAuthListeners = new Set();

const LOCAL_DEV_AUTH_STORAGE_KEY = "isolated_dev_auth_logged_in";
const FIREBASE_LEGACY_DB_NAME = "firebaseLocalStorageDb";
export const REJECTION_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_GAS_BACKEND_URL =
  "https://script.google.com/macros/s/AKfycbxT1w9cSUVkRKNS7KeQEZJB9yUXXh3LWchwN5nrqwl4Z8fIeKcS4cUWX7sDX3l9bh0k/exec";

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

/**
 * Computes deterministic req_<sha256(emailLower)> document ID matching historical accessRequests.
 */
export async function computeRequestId(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return "";
  const data = new TextEncoder().encode(normalized);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return (
    "req_" +
    Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("")
  );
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

  if (!firestoreModuleCache) {
    firestoreModuleCache = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js");
  }

  if (!firestoreInstance) {
    const { initializeApp, getApps, getApp } = await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-app.js");
    const { getFirestore, connectFirestoreEmulator } = firestoreModuleCache;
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

  return { db: firestoreInstance, firestoreModule: firestoreModuleCache };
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

  if (authInstance && firebaseAuthModule) {
    return authInstance;
  }

  if (!authReadyPromise) {
    authReadyPromise = (async () => {
      // Clear legacy persistent Firebase Auth storage before initializing session-only Auth.
      await migrateLegacyPersistentAuthStorage();

      const [{ initializeApp, getApps, getApp }, authMod] = await Promise.all([
        import("https://www.gstatic.com/firebasejs/12.16.0/firebase-app.js"),
        import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js")
      ]);
      firebaseAuthModule = authMod;

      const {
        initializeAuth,
        getAuth,
        connectAuthEmulator,
        setPersistence,
        browserSessionPersistence,
        browserPopupRedirectResolver
      } = firebaseAuthModule;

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

      return authInstance;
    })().catch(err => {
      authReadyPromise = null;
      throw err;
    });
  }

  return authReadyPromise;
}

/**
 * Eagerly initializes Firebase Auth & Firestore modules on page load so
 * signInWithPopup executes synchronously within the click handler gesture.
 */
export async function preloadFirebaseAuth() {
  const isLocal = isLocalEnvironment();
  if (isLocal) {
    const emulatorActive = await probeEmulator();
    if (!emulatorActive) return null;
  }
  const [auth] = await Promise.all([
    getFirebaseAuth(),
    getAuthFirestore().catch(() => null)
  ]);
  return auth;
}

async function signInWithGooglePopupSyncAware(deps = {}) {
  let auth = deps.auth || authInstance;
  let authMod = deps.authModule || firebaseAuthModule;

  if (!auth || !authMod) {
    auth = deps.auth || await getFirebaseAuth();
    authMod = deps.authModule || firebaseAuthModule || await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");
  }

  const { GoogleAuthProvider, signInWithPopup, signOut } = authMod;
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  // Call signInWithPopup directly with zero preceding awaits when pre-warmed
  // so browsers preserve the synchronous user-activation token.
  let result;
  try {
    result = await signInWithPopup(auth, provider);
  } catch (error) {
    const translated = new Error(translateAuthError(error));
    translated.code = error?.code;
    translated.originalError = error;
    throw translated;
  }

  return { auth, signOut, user: result?.user || null };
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
    const firestoreCtx = (deps.db && deps.firestoreModule)
      ? { db: deps.db, firestoreModule: deps.firestoreModule }
      : await getAuthFirestore();
    const { db, firestoreModule } = firestoreCtx;
    const { doc, getDoc } = firestoreModule;
    const reqId = await computeRequestId(emailLower);

    const [allowSnap, hashedReqSnap, emailReqSnap] = await Promise.all([
      getDoc(doc(db, "allowedUsers", emailLower)),
      getDoc(doc(db, "accessRequests", reqId)),
      getDoc(doc(db, "accessRequests", emailLower))
    ]);

    const allowExists = allowSnap.exists();
    const allowApproved = allowExists && allowSnap.data()?.approved === true;

    const reqStatuses = [];
    if (hashedReqSnap.exists()) reqStatuses.push(hashedReqSnap.data()?.status || "pending");
    if (emailReqSnap.exists()) reqStatuses.push(emailReqSnap.data()?.status || "pending");

    const hasRevokedStatus = reqStatuses.some(s => s === "rejected" || s === "revoked");
    const hasApprovedReq = reqStatuses.includes("approved");
    const primaryStatus = reqStatuses[0] || "none";

    // Explicit revocation in either collection overrides approval in the other
    if (allowExists && !allowApproved) {
      return {
        authorized: false,
        requestStatus: hasRevokedStatus ? (reqStatuses.find(s => s === "rejected" || s === "revoked") || "revoked") : "revoked"
      };
    }

    if (hasRevokedStatus) {
      return {
        authorized: false,
        requestStatus: reqStatuses.find(s => s === "rejected" || s === "revoked")
      };
    }

    if (allowApproved) {
      return { authorized: true, source: "allowedUsers" };
    }

    if (hasApprovedReq) {
      return { authorized: true, source: "accessRequests" };
    }

    if (isLegacyApprovedEmail(emailLower)) {
      return { authorized: true, source: "legacyApproved" };
    }

    return { authorized: false, requestStatus: primaryStatus };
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
    case "auth/admin-restricted-operation":
      return "הרשמת משתמשים חדשים חסומה בהגדרות Firebase Authentication.";
    default:
      return error.message || "שגיאה בהתחברות למערכת.";
  }
}

export function parseFirestoreTimestampMs(value) {
  if (!value) return null;
  if (typeof value.toMillis === "function") {
    const ms = value.toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value.seconds === "number") {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return null;
}

function getRejectionTimestampMs(data) {
  if (!data || typeof data !== "object") return null;
  return (
    parseFirestoreTimestampMs(data.processedAt) ??
    parseFirestoreTimestampMs(data.reopenedAt) ??
    parseFirestoreTimestampMs(data.requestedAt) ??
    parseFirestoreTimestampMs(data.createdAt)
  );
}

function formatCooldownRemainingHebrew(remainingMs) {
  const hours = Math.max(1, Math.ceil(remainingMs / (60 * 60 * 1000)));
  if (hours === 1) return "כ-שעה אחת";
  return `כ-${hours} שעות`;
}

function buildUnauthorizedError(email, requestStatus) {
  let message = `החשבון ${email} אינו מורשה לגשת למערכת. ניתן להגיש בקשת גישה באמצעות הקישור למטה.`;
  if (requestStatus === "pending") {
    message = `בקשת הגישה עבור ${email} עדיין ממתינה לאישור מנהל.`;
  } else if (requestStatus === "rejected") {
    message = `בקשת הגישה עבור ${email} נדחתה. ניתן להגיש בקשה מחודשת באמצעות הקישור למטה.`;
  } else if (requestStatus === "revoked") {
    message = `הרשאת הגישה עבור ${email} בוטלה.`;
  }
  const err = new Error(message);
  err.code = "auth/unauthorized-user";
  err.requestStatus = requestStatus || "none";
  return err;
}

export async function dispatchAccessRequestNotification({ action = "notify", requestId, idToken, name }, deps = {}) {
  const fetchFn = deps.fetchFn || (typeof fetch === "function" ? fetch : null);
  const gasUrl = deps.gasUrl ?? (isLocalEnvironment() ? "" : DEFAULT_GAS_BACKEND_URL);
  if (!fetchFn || !gasUrl) {
    return { ok: false, skipped: true };
  }

  try {
    const resp = await fetchFn(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action, requestId, idToken, name })
    });
    const text = await resp.text().catch(() => "");
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {}

    const ok = Boolean(resp.ok && !data.error && data.success !== false && data.rateLimited !== true && data.notificationSent !== false);
    return { ok, data };
  } catch (err) {
    console.warn("[Auth] Access request email dispatch failed:", err);
    return { ok: false, error: err };
  }
}

export async function loginWithGoogle(deps = {}) {
  if (isAccessRequestInFlight()) {
    throw new Error("תהליך בקשת גישה פעיל כרגע. אנא המתן לסיומו.");
  }

  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  // FAIL-CLOSED SAFEGUARD for localhost:
  if (!deps.auth && isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    const sessionStore = getSessionStorageSafe();
    if (sessionStore) {
      sessionStore.setItem(LOCAL_DEV_AUTH_STORAGE_KEY, "true");
    }
    notifyLocalAuthListeners(LOCAL_DEV_ADMIN_USER);
    return LOCAL_DEV_ADMIN_USER;
  }

  const { auth, signOut, user } = await signInWithGooglePopupSyncAware(deps);

  if (!user || !user.email || user.emailVerified !== true) {
    await signOut(auth);
    throw new Error("לא התקבלו פרטי משתמש מאומתים מ-Google.");
  }

  const authz = await checkUserAuthorization(user, deps);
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
  const { signInWithEmailAndPassword, signOut } = firebaseAuthModule || await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");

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
 * Submits or reopens an access request for a verified Google user under req_<sha256(email)>.
 * - Pre-warmed popup avoids losing browser user gesture.
 * - Protected against race conditions with onAdminAuthStateChanged.
 * - Reopens previously rejected requests without duplicating records.
 * - Retries failed email notifications without creating duplicate requests or bumping reopenCount.
 * - Never grants access automatically and always signs out the transient Auth session.
 */
export async function requestAccessWithGoogle(deps = {}) {
  const isLocal = isLocalEnvironment();
  const emulatorActive = isLocal ? await probeEmulator() : false;

  if (!deps.auth && isLocal && (!emulatorActive || (typeof window !== "undefined" && window.__ISOLATED_DEV_MODE__))) {
    throw new Error("הגשת בקשת גישה באמצעות Google אינה זמינה במצב פיתוח מבודד (ללא אימולטור).");
  }

  // Deduplicate concurrent requests triggered by rapid clicks before the first settles.
  if (inFlightAccessRequestPromise && !deps.allowConcurrentTest) {
    return inFlightAccessRequestPromise;
  }

  const runPromise = (async () => {
    accessRequestDepth += 1;
    let activeAuth = deps.auth || authInstance || null;
    let signOutFn = deps.signOut || deps.authModule?.signOut || firebaseAuthModule?.signOut || null;

    try {
      let user = deps.user || null;
      if (!user) {
        const popupRes = await signInWithGooglePopupSyncAware(deps);
        activeAuth = popupRes.auth;
        signOutFn = popupRes.signOut;
        user = popupRes.user;
      }

      if (!user || !user.email || user.emailVerified !== true) {
        throw new Error("לא התקבלו פרטי משתמש מאומתים מ-Google.");
      }

      const emailLower = normalizeEmail(user.email);
      const idToken = deps.idToken || (typeof user.getIdToken === "function" ? await user.getIdToken(true) : "");
      const firestoreCtx = (deps.db && deps.firestoreModule)
        ? { db: deps.db, firestoreModule: deps.firestoreModule }
        : await getAuthFirestore();
      const { db, firestoreModule } = firestoreCtx;
      const { doc, getDoc, setDoc, serverTimestamp } = firestoreModule;

      if (isBootstrapAdminEmail(emailLower)) {
        return {
          status: "already_authorized",
          email: user.email,
          message: "לחשבון זה כבר קיימת הרשאת מנהל במערכת. ניתן להתחבר כרגיל."
        };
      }

      const requestId = await computeRequestId(emailLower);
      const requestRef = doc(db, "accessRequests", requestId);
      const [allowSnap, hashedSnap, emailSnap] = await Promise.all([
        getDoc(doc(db, "allowedUsers", emailLower)),
        getDoc(requestRef),
        getDoc(doc(db, "accessRequests", emailLower))
      ]);

      const allowExists = allowSnap.exists();
      const allowApproved = allowExists && allowSnap.data()?.approved === true;
      const emailReqStatus = emailSnap.exists() ? (emailSnap.data()?.status || "pending") : "none";

      if (allowExists && !allowApproved) {
        return {
          status: "rejected",
          email: user.email,
          message: `הרשאת הגישה עבור ${user.email} בוטלה.`
        };
      }

      if (emailReqStatus === "revoked") {
        return {
          status: "rejected",
          email: user.email,
          message: `הרשאת הגישה עבור ${user.email} בוטלה.`
        };
      }

      const existingSnap = hashedSnap.exists() ? hashedSnap : null;
      const existingData = existingSnap ? (existingSnap.data() || {}) : null;
      const existingStatus = existingData ? (existingData.status || "pending") : "none";

      if (existingStatus === "revoked") {
        return {
          status: "rejected",
          email: user.email,
          message: `הרשאת הגישה עבור ${user.email} בוטלה.`
        };
      }

      if (allowApproved || existingStatus === "approved" || emailReqStatus === "approved" || isLegacyApprovedEmail(emailLower)) {
        return {
          status: "already_authorized",
          email: user.email,
          message: "לחשבון זה כבר קיימת הרשאת גישה מאושרת. ניתן להתחבר כרגיל."
        };
      }

      const displayName = (typeof user.displayName === "string" && user.displayName.trim())
        ? user.displayName.trim().slice(0, 80)
        : ((existingData?.name && String(existingData.name).trim()) || emailLower);

      // Case A: Request already exists as 'pending'
      if (existingStatus === "pending") {
        if (existingData?.notificationSent === true) {
          return {
            status: "duplicate_pending",
            requestId,
            email: user.email,
            message: `כבר נשלחה בקשת גישה עבור ${user.email} והיא ממתינה לאישור.`
          };
        }

        // Retry failed email notification WITHOUT creating a duplicate request or changing reopenCount
        const retryNotify = await dispatchAccessRequestNotification(
          { action: "notify", requestId, idToken, name: displayName },
          deps
        );
        if (retryNotify.ok) {
          return {
            status: "notification_retried",
            requestId,
            email: user.email,
            message: `בקשת הגישה עבור ${user.email} כבר קיימת במערכת, והתראת המייל למנהל נשלחה כעת מחדש.`
          };
        }
        return {
          status: "submitted_notification_pending",
          requestId,
          email: user.email,
          message: `בקשת הגישה עבור ${user.email} שמורה במערכת, אך שליחת ההתראה במייל נכשלה זמנית. ניתן ללחוץ שוב כדי לנסות לשלוח התראה.`
        };
      }

      // Case B: Previously 'rejected' request -> enforce 24-hour cooldown before reopening to 'pending'
      if (existingStatus === "rejected") {
        const nowMs = typeof deps.nowMs === "number" ? deps.nowMs : Date.now();
        const rejectionMs = getRejectionTimestampMs(existingData);
        if (rejectionMs === null || (nowMs - rejectionMs) < REJECTION_COOLDOWN_MS) {
          const retryAfterMs = rejectionMs === null
            ? REJECTION_COOLDOWN_MS
            : Math.max(0, REJECTION_COOLDOWN_MS - (nowMs - rejectionMs));
          return {
            status: "rejected_cooldown",
            requestId,
            email: user.email,
            retryAfterMs,
            message: `בקשת הגישה עבור ${user.email} נדחתה לאחרונה. ניתן להגיש בקשה מחודשת רק לאחר 24 שעות ממועד הדחייה (בעוד ${formatCooldownRemainingHebrew(retryAfterMs)}).`
          };
        }

        const prevCount = Number.isInteger(existingData?.reopenCount) ? existingData.reopenCount : 0;
        const nowServerTs = serverTimestamp();
        try {
          await setDoc(requestRef, {
            uid: user.uid,
            name: displayName,
            displayName,
            email: user.email.trim(),
            emailLower,
            status: "pending",
            notificationSent: false,
            reopenCount: prevCount + 1,
            createdAt: existingData?.createdAt || nowServerTs,
            requestedAt: nowServerTs,
            reopenedAt: nowServerTs
          });
        } catch (reopenErr) {
          if (reopenErr?.code === "permission-denied") {
            return {
              status: "rejected_cooldown",
              requestId,
              email: user.email,
              message: `לא ניתן להגיש בקשה מחודשת עבור ${user.email} כרגע (נדרשות 24 שעות ממועד הדחייה האחרון).`
            };
          }
          throw reopenErr;
        }

        const notifyRes = await dispatchAccessRequestNotification(
          { action: "notify", requestId, idToken, name: displayName },
          deps
        );
        if (notifyRes.ok) {
          return {
            status: "reopened",
            requestId,
            email: user.email,
            message: `בקשת הגישה עבור ${user.email} הוגשה מחדש בהצלחה וממתינה לאישור מנהל.`
          };
        }
        return {
          status: "submitted_notification_pending",
          requestId,
          email: user.email,
          message: `בקשת הגישה עבור ${user.email} הוגשה מחדש ונשמרה, אך שליחת התראת המייל למנהל נכשלה זמנית. ניתן לנסות שוב.`
        };
      }

      // Case C: Brand new request -> create pending doc under req_<sha256(emailLower)>
      const nowServerTs = serverTimestamp();
      try {
        await setDoc(requestRef, {
          uid: user.uid,
          name: displayName,
          displayName,
          email: user.email.trim(),
          emailLower,
          status: "pending",
          notificationSent: false,
          reopenCount: 0,
          createdAt: nowServerTs,
          requestedAt: nowServerTs
        });
      } catch (writeErr) {
        const code = writeErr?.code || "";
        if (code === "permission-denied" || code === "already-exists") {
          const retrySnap = await getDoc(requestRef).catch(() => null);
          if (retrySnap && retrySnap.exists()) {
            const retryData = retrySnap.data() || {};
            const retryStatus = retryData.status || "pending";
            if (retryStatus === "pending" && retryData.notificationSent !== true) {
              const retryNotify = await dispatchAccessRequestNotification(
                { action: "notify", requestId, idToken, name: displayName },
                deps
              );
              return {
                status: retryNotify.ok ? "notification_retried" : "submitted_notification_pending",
                requestId,
                email: user.email,
                message: retryNotify.ok
                  ? `בקשת הגישה עבור ${user.email} כבר קיימת במערכת, והתראת המייל למנהל נשלחה כעת מחדש.`
                  : `בקשת הגישה עבור ${user.email} שמורה במערכת, אך שליחת התראת המייל נכשלה זמנית.`
              };
            }
            return {
              status: (retryStatus === "rejected" || retryStatus === "revoked") ? "rejected" : "duplicate_pending",
              requestId,
              email: user.email,
              message: (retryStatus === "rejected" || retryStatus === "revoked")
                ? `הרשאת הגישה עבור ${user.email} נדחתה או בוטלה.`
                : `כבר נשלחה בקשת גישה עבור ${user.email} והיא ממתינה לאישור.`
            };
          }
        }
        throw writeErr;
      }

      const notifyRes = await dispatchAccessRequestNotification(
        { action: "notify", requestId, idToken, name: displayName },
        deps
      );
      if (notifyRes.ok) {
        return {
          status: "submitted",
          requestId,
          email: user.email,
          message: `בקשת הגישה עבור ${user.email} נשלחה בהצלחה וממתינה לאישור מנהל.`
        };
      }
      return {
        status: "submitted_notification_pending",
        requestId,
        email: user.email,
        message: `בקשת הגישה עבור ${user.email} נשמרה במערכת, אך שליחת התראת המייל למנהל נכשלה זמנית. ניתן ללחוץ שוב כדי לנסות לשלוח התראה.`
      };
    } finally {
      try {
        if (activeAuth && signOutFn) {
          await signOutFn(activeAuth);
        }
      } catch (signOutErr) {
        console.warn("[Auth] Failed to sign out after access request:", signOutErr);
      }
      accessRequestDepth = Math.max(0, accessRequestDepth - 1);
    }
  })();

  if (!deps.allowConcurrentTest) {
    inFlightAccessRequestPromise = runPromise;
  }
  try {
    return await runPromise;
  } finally {
    if (inFlightAccessRequestPromise === runPromise) {
      inFlightAccessRequestPromise = null;
    }
  }
}

/**
 * Computes SHA-256 hex digest for arbitrary input string.
 */
export async function computeTokenSha256(str) {
  const normalized = typeof str === "string" ? str.trim() : "";
  if (!normalized) return "";
  const data = new TextEncoder().encode(normalized);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Retrieves access request document details for verification by an authorized admin.
 */
export async function getAccessRequestDetails(requestId, deps = {}) {
  if (!requestId || typeof requestId !== "string" || !/^req_[a-f0-9]{64}$/i.test(requestId)) {
    return { ok: false, error: "מזהה בקשה לא תקין." };
  }

  const user = deps.user || getCurrentAdminUser() || authInstance?.currentUser;
  if (!user || !user.email || user.emailVerified !== true || !isBootstrapAdminEmail(user.email)) {
    return { ok: false, error: "נדרשת הזדהות כמנהל מורשה לצפייה בפרטי הבקשה.", unauthorized: true };
  }

  try {
    const firestoreCtx = (deps.db && deps.firestoreModule)
      ? { db: deps.db, firestoreModule: deps.firestoreModule }
      : await getAuthFirestore();
    const { db, firestoreModule } = firestoreCtx;
    const { doc, getDoc } = firestoreModule;
    const snap = await getDoc(doc(db, "accessRequests", requestId));
    if (!snap.exists()) {
      return { ok: false, error: "בקשת הגישה לא נמצאה במערכת." };
    }
    return { ok: true, data: snap.data() };
  } catch (err) {
    console.warn("[Auth] getAccessRequestDetails error:", err);
    return { ok: false, error: "שגיאה בטעינת פרטי הבקשה מ-Firestore.", originalError: err };
  }
}

/**
 * Confirms approval of an access request by an authorized admin.
 * Requires:
 * 1. Authenticated & verified super-admin (galp3er@gmail.com).
 * 2. Valid, non-expired, single-use approval token.
 * Dispatches to GAS backend (or updates Firestore in isolated local tests).
 */
export async function approveAccessRequest({ requestId, token, idToken }, deps = {}) {
  if (!requestId || typeof requestId !== "string" || !/^req_[a-f0-9]{64}$/i.test(requestId)) {
    return { ok: false, error: "מזהה בקשה לא תקין." };
  }
  if (!token || typeof token !== "string" || !token.trim()) {
    return { ok: false, error: "טוקן אישור חסר או לא תקין." };
  }

  const user = deps.user || getCurrentAdminUser() || authInstance?.currentUser;
  if (!user || !user.email || user.emailVerified !== true || !isBootstrapAdminEmail(user.email)) {
    return { ok: false, error: "פעולה זו מותרת רק למנהל מערכת מורשה.", unauthorized: true };
  }

  const fetchFn = deps.fetchFn || (typeof fetch === "function" ? fetch : null);
  const gasUrl = deps.gasUrl ?? (isLocalEnvironment() ? "" : DEFAULT_GAS_BACKEND_URL);

  // If live GAS backend URL is configured or provided via deps, dispatch to GAS
  if (gasUrl && fetchFn) {
    try {
      const adminIdToken = idToken || deps.idToken || (typeof user.getIdToken === "function" ? await user.getIdToken(true) : "");
      if (!adminIdToken) {
        return { ok: false, error: "לא ניתן היה להפיק מזהה אבטחה (ID token) עבור המנהל." };
      }

      const resp = await fetchFn(gasUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ action: "approve", requestId, token: token.trim(), idToken: adminIdToken })
      });
      const text = await resp.text().catch(() => "");
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch (_) {}

      if (resp.ok && data.success) {
        return { ok: true, message: data.message || "הבקשה אושרה בהצלחה.", data };
      }
      return {
        ok: false,
        error: data.error || "אישור הבקשה נכשל.",
        alreadyApproved: Boolean(data.alreadyApproved),
        tokenUsed: Boolean(data.tokenUsed),
        tokenExpired: Boolean(data.tokenExpired),
        data
      };
    } catch (err) {
      console.warn("[Auth] approveAccessRequest dispatch failed:", err);
      return { ok: false, error: "שגיאת תקשורת עם שרת האישורים.", originalError: err };
    }
  }

  // Fallback for isolated local environment without live GAS
  try {
    const firestoreCtx = (deps.db && deps.firestoreModule)
      ? { db: deps.db, firestoreModule: deps.firestoreModule }
      : await getAuthFirestore();
    const { db, firestoreModule } = firestoreCtx;
    const { doc, getDoc, updateDoc, serverTimestamp } = firestoreModule;
    const requestRef = doc(db, "accessRequests", requestId);
    const snap = await getDoc(requestRef);
    if (!snap.exists()) {
      return { ok: false, error: "בקשת הגישה לא נמצאה במערכת." };
    }
    const data = snap.data() || {};
    if (data.status === "approved") {
      return { ok: false, error: "בקשת הגישה כבר אושרה בעבר.", alreadyApproved: true };
    }
    if (data.approvalTokenUsed === true) {
      return { ok: false, error: "קישור האישור כבר נוצל.", tokenUsed: true };
    }
    if (data.approvalTokenHash) {
      const tokenHash = await computeTokenSha256(token);
      if (tokenHash !== data.approvalTokenHash) {
        return { ok: false, error: "טוקן אישור שגוי או לא תקף." };
      }
    }
    const expiresAtMs = parseFirestoreTimestampMs(data.approvalTokenExpiresAt);
    if (expiresAtMs && Date.now() > expiresAtMs) {
      return { ok: false, error: "פג תוקפו של קישור האישור.", tokenExpired: true };
    }

    const nowServerTs = typeof serverTimestamp === "function" ? serverTimestamp() : new Date();
    await updateDoc(requestRef, {
      status: "approved",
      approvalTokenUsed: true,
      approvedAt: nowServerTs,
      processedAt: nowServerTs,
      processedBy: user.email
    });
    return { ok: true, message: `המשתמש ${data.email || ""} אושר בהצלחה.` };
  } catch (err) {
    console.warn("[Auth] approveAccessRequest local execution error:", err);
    return { ok: false, error: "שגיאה בעדכון מסד הנתונים.", originalError: err };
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
  const { signOut } = firebaseAuthModule || await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");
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
          const { onAuthStateChanged, signOut } = firebaseAuthModule || await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");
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

  // Production path: preload auth & firestore eagerly so popups open synchronously on click
  let unsubscribeFn = () => {};
  preloadFirebaseAuth().then(async auth => {
    if (!auth) return;
    const { onAuthStateChanged, signOut } = firebaseAuthModule || await import("https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js");
    unsubscribeFn = attachFirebaseAuthListener(auth, onAuthStateChanged, signOut, callback);
  }).catch(err => {
    console.error("[Auth] Error setting up auth state listener:", err);
    callback(null);
  });

  return () => unsubscribeFn();
}
