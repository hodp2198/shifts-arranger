const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function runAuthAccessAndSessionTests() {
  console.log("=================================================");
  console.log("Running Auth Access Request & Session Tests");
  console.log("=================================================\n");

  let passed = 0;
  let failed = 0;

  async function asyncTest(name, fn) {
    try {
      await fn();
      console.log(`[PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`[FAIL] ${name}`);
      console.error(err);
      failed++;
    }
  }

  function test(name, fn) {
    try {
      fn();
      console.log(`[PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`[FAIL] ${name}`);
      console.error(err);
      failed++;
    }
  }

  const root = path.resolve(__dirname, '..');
  const authSource = fs.readFileSync(path.join(root, 'src/auth/adminAuthService.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const rulesSource = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8').replace(/\r\n/g, '\n');

  // -------------------------------------------------------------
  // 1. Static / API Guarantees
  // -------------------------------------------------------------
  test("1. Firebase Auth uses browserSessionPersistence + browserPopupRedirectResolver and zero beforeunload reliance", () => {
    assert.ok(authSource.includes('browserSessionPersistence'), 'Must use browserSessionPersistence');
    assert.ok(authSource.includes('initializeAuth'), 'Must use initializeAuth to avoid restoring legacy IndexedDB sessions');
    assert.ok(authSource.includes('browserPopupRedirectResolver'), 'Must pass browserPopupRedirectResolver to initializeAuth so signInWithPopup works');
    assert.ok(!authSource.includes('browserLocalPersistence'), 'Must NOT use browserLocalPersistence');
    assert.ok(!authSource.includes('beforeunload'), 'Must NOT rely on beforeunload');
    assert.ok(!indexHtml.includes('beforeunload'), 'index.html must NOT rely on beforeunload for auth');
  });

  test("2. Login card preserves design and includes Hebrew access request link", () => {
    assert.ok(indexHtml.includes('id="googleLoginBtn"'), 'Google login button must exist');
    assert.ok(indexHtml.includes('אין לך הרשאה?'), 'Prompt text must be present');
    assert.ok(indexHtml.includes('id="requestAccessBtn"'), 'Request access button/link must exist');
    assert.ok(indexHtml.includes('הגש בקשת גישה'), 'Link text must be "הגש בקשת גישה"');
    const cardBlock = indexHtml.slice(indexHtml.indexOf('<div class="auth-card">'), indexHtml.indexOf('</main>'));
    assert.ok(cardBlock.indexOf('id="googleLoginBtn"') < cardBlock.indexOf('id="requestAccessBtn"'),
      'Access request link must appear below Google login button inside .auth-card');
  });

  test("3. Firestore rules do not contain overlapping user wildcard or open legacy writes", () => {
    assert.ok(!rulesSource.includes('match /{document=**}'), 'Overlapping wildcard inside /users/{userId} must be removed');
    assert.ok(rulesSource.includes('match /employeeSchedules/{scheduleId} {\n      allow get: if true;\n      allow list: if false;\n      allow write: if false;'),
      'Legacy /employeeSchedules must be read-only');
    assert.ok(rulesSource.includes('isAllowedUser()'), 'Protected collections must require isAllowedUser()');
  });

  // Setup mock browser storage for unit tests
  function createMockStorage(initial = {}) {
    const map = { ...initial };
    return {
      get length() { return Object.keys(map).length; },
      key(i) { return Object.keys(map)[i] ?? null; },
      getItem(k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
      setItem(k, v) { map[k] = String(v); },
      removeItem(k) { delete map[k]; },
      clear() { Object.keys(map).forEach(k => delete map[k]); },
      _dump() { return { ...map }; }
    };
  }

  global.localStorage = createMockStorage({
    'shifts-arranger-v4': '{"schemaVersion":4,"workers":[{"name":"גיא"}]}',
    'isolated_dev_appData_dev-local-admin': '{"workers":[]}',
    'calendar_events_v1': '{"event1":true}',
    'firebase:authUser:AIza123:[DEFAULT]': '{"uid":"old-user"}',
    'firebase:redirectUser:AIza123:[DEFAULT]': '{}',
    'isolated_dev_auth_logged_in': 'true'
  });
  global.sessionStorage = createMockStorage();

  const deletedDbs = [];
  global.indexedDB = {
    databases: async () => [
      { name: 'firebaseLocalStorageDb', version: 1 },
      { name: 'unrelatedUserAppDb', version: 1 }
    ],
    deleteDatabase: (name) => {
      deletedDbs.push(name);
      const req = { onsuccess: null, onerror: null, onblocked: null };
      setTimeout(() => req.onsuccess && req.onsuccess(), 0);
      return req;
    }
  };
  global.window = {
    location: { hostname: 'shift-arranger.web.app', port: '', protocol: 'https:' },
    localStorage: global.localStorage,
    sessionStorage: global.sessionStorage
  };

  const adminAuth = await import('../src/auth/adminAuthService.js');

  // -------------------------------------------------------------
  // 2. Selective Legacy Auth Migration
  // -------------------------------------------------------------
  await asyncTest("4. Legacy auth storage migration removes ONLY Firebase Auth & legacy dev login keys, preserving unrelated storage", async () => {
    await adminAuth.migrateLegacyPersistentAuthStorage();

    const dump = global.localStorage._dump();
    assert.strictEqual(dump['firebase:authUser:AIza123:[DEFAULT]'], undefined, 'Legacy firebase:authUser key must be removed');
    assert.strictEqual(dump['firebase:redirectUser:AIza123:[DEFAULT]'], undefined, 'Legacy firebase:redirectUser key must be removed');
    assert.strictEqual(dump['isolated_dev_auth_logged_in'], undefined, 'Legacy localStorage dev login flag must be removed');

    // Unrelated storage MUST remain intact
    assert.strictEqual(dump['shifts-arranger-v4'], '{"schemaVersion":4,"workers":[{"name":"גיא"}]}', 'Unrelated app data must be preserved');
    assert.strictEqual(dump['isolated_dev_appData_dev-local-admin'], '{"workers":[]}', 'Unrelated isolated dev data must be preserved');
    assert.strictEqual(dump['calendar_events_v1'], '{"event1":true}', 'Unrelated calendar data must be preserved');

    assert.deepStrictEqual(deletedDbs, ['firebaseLocalStorageDb'], 'Only firebaseLocalStorageDb should be deleted');
  });

  // -------------------------------------------------------------
  // 3. Authorization & Allowlist Checks
  // -------------------------------------------------------------
  await asyncTest("5. Authorization allows bootstrap admin and Firestore-approved accounts, blocks unauthorized users", async () => {
    const fakeStore = new Map();
    const fakeDb = { _store: fakeStore };
    const fakeFirestore = {
      doc: (db, col, id) => ({ path: `${col}/${id}` }),
      getDoc: async (ref) => ({
        exists: () => fakeStore.has(ref.path),
        data: () => fakeStore.get(ref.path)
      })
    };

    const bootstrapRes = await adminAuth.checkUserAuthorization(
      { uid: 'u1', email: 'GalP3er@gmail.com', emailVerified: true },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(bootstrapRes.authorized, true);

    const legacyPreservedRes = await adminAuth.checkUserAuthorization(
      { uid: 'u-arad', email: 'Arad01245@gmail.com', emailVerified: true },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(legacyPreservedRes.authorized, true);
    assert.strictEqual(legacyPreservedRes.source, 'legacyApproved');
    assert.strictEqual(adminAuth.isBootstrapAdminEmail('arad01245@gmail.com'), false, 'Legacy user must not have admin privileges');

    const unauthRes = await adminAuth.checkUserAuthorization(
      { uid: 'u2', email: 'second.account@gmail.com', emailVerified: true },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(unauthRes.authorized, false);

    // Approve via accessRequests
    fakeStore.set('accessRequests/second.account@gmail.com', { status: 'approved' });
    const reqApprovedRes = await adminAuth.checkUserAuthorization(
      { uid: 'u2', email: 'second.account@gmail.com', emailVerified: true },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(reqApprovedRes.authorized, true);

    // Unverified / undefined / null emailVerified is strictly rejected
    const unverifiedRes = await adminAuth.checkUserAuthorization(
      { uid: 'u3', email: 'galp3er@gmail.com', emailVerified: false },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(unverifiedRes.authorized, false);

    const undefinedVerifiedRes = await adminAuth.checkUserAuthorization(
      { uid: 'u4', email: 'galp3er@gmail.com' },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(undefinedVerifiedRes.authorized, false);

    // Revocation consistency: revoking allowedUsers OR accessRequests denies access even if the other is approved
    fakeStore.set('allowedUsers/second.account@gmail.com', { approved: false });
    const revokedByAllowlist = await adminAuth.checkUserAuthorization(
      { uid: 'u2', email: 'second.account@gmail.com', emailVerified: true },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(revokedByAllowlist.authorized, false);

    fakeStore.set('allowedUsers/second.account@gmail.com', { approved: true });
    fakeStore.set('accessRequests/second.account@gmail.com', { status: 'revoked' });
    const revokedByRequest = await adminAuth.checkUserAuthorization(
      { uid: 'u2', email: 'second.account@gmail.com', emailVerified: true },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(revokedByRequest.authorized, false);
  });

  // -------------------------------------------------------------
  // 4. Access Request Flow, Duplicate Prevention & Race Protection
  // -------------------------------------------------------------
  await asyncTest("6. Access request submits pending request, prevents duplicates, never auto-approves, and avoids race with auth listener", async () => {
    const fakeStore = new Map();
    const fakeDb = { _store: fakeStore };
    let signOutCount = 0;
    let inFlightObservedDuringWrite = false;

    const fakeAuth = { currentUser: null };
    const fakeAuthModule = {
      GoogleAuthProvider: function () { this.setCustomParameters = () => {}; },
      signInWithPopup: async () => {
        const user = {
          uid: 'second-uid',
          email: 'Second.Account@gmail.com',
          displayName: 'Second User',
          emailVerified: true
        };
        fakeAuth.currentUser = user;
        // Simulate onAuthStateChanged firing immediately upon popup sign-in:
        assert.strictEqual(adminAuth.isAccessRequestInFlight(), true,
          'isAccessRequestInFlight() must already be true when signInWithPopup resolves');
        return { user };
      },
      signOut: async () => {
        signOutCount++;
        fakeAuth.currentUser = null;
      }
    };

    const fakeFirestore = {
      doc: (db, col, id) => ({ path: `${col}/${id}` }),
      getDoc: async (ref) => ({
        exists: () => fakeStore.has(ref.path),
        data: () => fakeStore.get(ref.path)
      }),
      setDoc: async (ref, data) => {
        inFlightObservedDuringWrite = adminAuth.isAccessRequestInFlight();
        assert.strictEqual(fakeAuth.currentUser !== null, true, 'User must still be signed in during Firestore write');
        assert.strictEqual(data.status, 'pending', 'Access request must never auto-approve');
        fakeStore.set(ref.path, data);
      },
      serverTimestamp: () => 'SERVER_TS'
    };

    // First request -> submitted
    const res1 = await adminAuth.requestAccessWithGoogle({
      auth: fakeAuth,
      authModule: fakeAuthModule,
      db: fakeDb,
      firestoreModule: fakeFirestore
    });
    assert.strictEqual(res1.status, 'submitted');
    assert.strictEqual(inFlightObservedDuringWrite, true);
    assert.strictEqual(signOutCount, 1, 'Transient auth session must be signed out after request');
    assert.strictEqual(fakeAuth.currentUser, null);
    assert.strictEqual(adminAuth.isAccessRequestInFlight(), false, 'In-flight flag must reset after completion');
    assert.strictEqual(fakeStore.get('accessRequests/second.account@gmail.com').status, 'pending');

    // Second request -> duplicate prevented, no overwrite
    let setDocCalledOnDup = false;
    fakeFirestore.setDoc = async () => { setDocCalledOnDup = true; };
    const res2 = await adminAuth.requestAccessWithGoogle({
      auth: fakeAuth,
      authModule: fakeAuthModule,
      db: fakeDb,
      firestoreModule: fakeFirestore
    });
    assert.strictEqual(res2.status, 'duplicate_pending');
    assert.strictEqual(setDocCalledOnDup, false, 'Duplicate request must not overwrite existing document');
    assert.strictEqual(signOutCount, 2);
    assert.strictEqual(adminAuth.isAccessRequestInFlight(), false);
  });

  console.log("\n=================================================");
  console.log(`Auth Access & Session Tests: ${passed} Passed, ${failed} Failed`);
  console.log("=================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runAuthAccessAndSessionTests().catch(err => {
  console.error("Test failed:", err);
  process.exit(1);
});
