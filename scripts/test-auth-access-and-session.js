const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function expectedReqId(email) {
  return 'req_' + crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

async function runAuthAccessAndSessionTests() {
  console.log("=================================================");
  console.log("Running Auth Access Request, GAS & Session Tests");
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
  const gasSource = fs.readFileSync(path.join(root, 'scripts/google-apps-script-backend.js'), 'utf8');

  // -------------------------------------------------------------
  // 1. Static / API Guarantees
  // -------------------------------------------------------------
  test("1. Firebase Auth uses browserSessionPersistence, browserPopupRedirectResolver, preload, and zero beforeunload reliance", () => {
    assert.ok(authSource.includes('browserSessionPersistence'), 'Must use browserSessionPersistence');
    assert.ok(authSource.includes('initializeAuth'), 'Must use initializeAuth to avoid restoring legacy IndexedDB sessions');
    assert.ok(authSource.includes('browserPopupRedirectResolver'), 'Must pass browserPopupRedirectResolver to initializeAuth');
    assert.ok(authSource.includes('preloadFirebaseAuth'), 'Must expose preloadFirebaseAuth for synchronous popup opening');
    assert.ok(!authSource.includes('browserLocalPersistence'), 'Must NOT use browserLocalPersistence');
    assert.ok(!authSource.includes('beforeunload'), 'Must NOT rely on beforeunload');
    // Phase 6 (approved): index.html has exactly one beforeunload handler — the unsaved-changes warning —
    // and it does nothing with authentication.
    const unloadHandlers = indexHtml.split('beforeunload').length - 1;
    assert.strictEqual(unloadHandlers, 1, 'index.html has only the unsaved-changes beforeunload warning');
    const unloadStart = indexHtml.indexOf('beforeunload');
    const handler = indexHtml.slice(unloadStart, indexHtml.indexOf('});', unloadStart));
    assert.ok(handler.includes('hasUnsavedChanges()'), 'beforeunload only checks for unsaved changes');
    assert.ok(!/auth|logout|signOut|session/i.test(handler), 'index.html must NOT rely on beforeunload for auth');
  });

  test("2. Login card preserves design, starts buttons disabled until Auth ready, and includes Hebrew access request link", () => {
    assert.ok(indexHtml.includes('id="googleLoginBtn" class="btn-google-login" disabled'), 'Google login button must start disabled until Auth initializes');
    assert.ok(indexHtml.includes('אין לך הרשאה?'), 'Prompt text must be present');
    assert.ok(indexHtml.includes('id="requestAccessBtn" class="auth-request-link" disabled'), 'Request access button/link must start disabled until Auth initializes');
    assert.ok(indexHtml.includes('preloadFirebaseAuth()'), 'initAuthLifecycle must await preloadFirebaseAuth() before enabling buttons');
    assert.ok(indexHtml.includes('הגש בקשת גישה'), 'Link text must be "הגש בקשת גישה"');
    const cardBlock = indexHtml.slice(indexHtml.indexOf('<div class="auth-card">'), indexHtml.indexOf('</main>'));
    assert.ok(cardBlock.indexOf('id="googleLoginBtn"') < cardBlock.indexOf('id="requestAccessBtn"'),
      'Access request link must appear below Google login button inside .auth-card');
  });

  test("3. Firestore rules enforce req_<sha256>, remove overlapping wildcard, and lock legacy collections", () => {
    assert.ok(!rulesSource.includes('match /{document=**}'), 'Overlapping wildcard inside /users/{userId} must be removed');
    assert.ok(rulesSource.includes('hashing.sha256'), 'Rules must derive req_<sha256> IDs');
    assert.ok(rulesSource.includes('match /employeeSchedules/{scheduleId} {\n      allow get: if true;\n      allow list: if false;\n      allow write: if false;'),
      'Legacy /employeeSchedules must be read-only');
    assert.ok(rulesSource.includes('match /publicSchedules/{scheduleId} {\n      allow read, write: if false;'),
      'Retired /publicSchedules must remain denied');
    assert.ok(rulesSource.includes('isAllowedUser()'), 'Protected collections must require isAllowedUser()');
  });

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

  await asyncTest("4. computeRequestId matches historical SHA-256 request IDs", async () => {
    assert.strictEqual(
      await adminAuth.computeRequestId('hodp21@gmail.com'),
      'req_b742d23becda6d16edf3221caf8666db9ca45276c08ee21f8f0630da47447893'
    );
    assert.strictEqual(
      await adminAuth.computeRequestId('ARAD01245@gmail.com'),
      'req_04ed968bf2122fe8e69d0134bc99ce85d11fbb930717db7a4ad6eb72bfdecb14'
    );
  });

  await asyncTest("5. Legacy auth storage migration removes ONLY Firebase Auth & legacy dev login keys, preserving unrelated storage", async () => {
    await adminAuth.migrateLegacyPersistentAuthStorage();
    const dump = global.localStorage._dump();
    assert.strictEqual(dump['firebase:authUser:AIza123:[DEFAULT]'], undefined);
    assert.strictEqual(dump['firebase:redirectUser:AIza123:[DEFAULT]'], undefined);
    assert.strictEqual(dump['isolated_dev_auth_logged_in'], undefined);
    assert.strictEqual(dump['shifts-arranger-v4'], '{"schemaVersion":4,"workers":[{"name":"גיא"}]}');
    assert.strictEqual(dump['isolated_dev_appData_dev-local-admin'], '{"workers":[]}');
    assert.strictEqual(dump['calendar_events_v1'], '{"event1":true}');
    assert.deepStrictEqual(deletedDbs, ['firebaseLocalStorageDb']);
  });

  await asyncTest("6. Authorization supports req_<sha256>, legacy arad01245, strict emailVerified, and consistent revocation", async () => {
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
    assert.strictEqual(adminAuth.isBootstrapAdminEmail('arad01245@gmail.com'), false);

    // Rejected req_<sha256> must NOT be authorized
    fakeStore.set(`accessRequests/${expectedReqId('hodp21@gmail.com')}`, { status: 'rejected' });
    const rejectedRes = await adminAuth.checkUserAuthorization(
      { uid: 'u-hod', email: 'hodp21@gmail.com', emailVerified: true },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(rejectedRes.authorized, false);
    assert.strictEqual(rejectedRes.requestStatus, 'rejected');

    // Approved req_<sha256> authorizes user
    fakeStore.set(`accessRequests/${expectedReqId('hodp21@gmail.com')}`, { status: 'approved' });
    const approvedReqRes = await adminAuth.checkUserAuthorization(
      { uid: 'u-hod', email: 'hodp21@gmail.com', emailVerified: true },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(approvedReqRes.authorized, true);

    // Revocation in allowedUsers overrides approval in accessRequests
    fakeStore.set('allowedUsers/hodp21@gmail.com', { approved: false });
    const revokedByAllowlist = await adminAuth.checkUserAuthorization(
      { uid: 'u-hod', email: 'hodp21@gmail.com', emailVerified: true },
      { db: fakeDb, firestoreModule: fakeFirestore }
    );
    assert.strictEqual(revokedByAllowlist.authorized, false);

    // Unverified / undefined emailVerified strictly rejected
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
  });

  await asyncTest("7. Access request flow: new submit, failed-email retry without duplication, duplicate blocking, rejected reopen, and GAS webhook", async () => {
    const fakeStore = new Map();
    const fakeDb = { _store: fakeStore };
    let signOutCount = 0;
    let notifyCalls = [];
    let shouldFailEmail = true;

    const fakeAuth = { currentUser: null };
    const createAuthModuleFor = (email, uid, displayName) => ({
      GoogleAuthProvider: function () { this.setCustomParameters = () => {}; },
      signInWithPopup: async () => {
        const user = {
          uid,
          email,
          displayName,
          emailVerified: true,
          getIdToken: async () => `mock-id-token-${email}`
        };
        fakeAuth.currentUser = user;
        assert.strictEqual(adminAuth.isAccessRequestInFlight(), true);
        return { user };
      },
      signOut: async () => {
        signOutCount++;
        fakeAuth.currentUser = null;
      }
    });

    let setDocCalls = 0;
    const fakeFirestore = {
      doc: (db, col, id) => ({ path: `${col}/${id}` }),
      getDoc: async (ref) => ({
        exists: () => fakeStore.has(ref.path),
        data: () => fakeStore.get(ref.path)
      }),
      setDoc: async (ref, data) => {
        setDocCalls++;
        assert.strictEqual(fakeAuth.currentUser !== null, true);
        assert.strictEqual(data.status, 'pending');
        assert.strictEqual(data.notificationSent, false);
        fakeStore.set(ref.path, data);
      },
      serverTimestamp: () => 'SERVER_TS'
    };

    const fakeFetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      notifyCalls.push(body);
      if (shouldFailEmail) {
        return { ok: false, status: 500, text: async () => JSON.stringify({ error: 'Mail failure' }) };
      }
      // Simulate GAS marking notificationSent=true after email succeeds
      const key = `accessRequests/${body.requestId}`;
      const cur = fakeStore.get(key);
      fakeStore.set(key, { ...cur, notificationSent: true });
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, notificationSent: true }) };
    };

    const newEmail = 'New.Tester@gmail.com';
    const newReqId = expectedReqId(newEmail);
    const deps = {
      auth: fakeAuth,
      authModule: createAuthModuleFor(newEmail, 'new-uid', 'New Tester'),
      db: fakeDb,
      firestoreModule: fakeFirestore,
      gasUrl: 'https://mock-gas.local/exec',
      fetchFn: fakeFetch
    };

    // 1. Initial submit where email fails -> saved once with notificationSent=false
    const r1 = await adminAuth.requestAccessWithGoogle(deps);
    assert.strictEqual(r1.status, 'submitted_notification_pending');
    assert.strictEqual(setDocCalls, 1);
    assert.strictEqual(notifyCalls.length, 1);
    assert.strictEqual(notifyCalls[0].idToken, `mock-id-token-${newEmail}`);
    assert.strictEqual(fakeStore.get(`accessRequests/${newReqId}`).status, 'pending');
    assert.strictEqual(fakeStore.get(`accessRequests/${newReqId}`).notificationSent, false);
    assert.strictEqual(signOutCount, 1);

    // 2. Retry after failed email -> NO duplicate setDoc, retries email and marks notificationSent=true
    shouldFailEmail = false;
    const r2 = await adminAuth.requestAccessWithGoogle(deps);
    assert.strictEqual(r2.status, 'notification_retried');
    assert.strictEqual(setDocCalls, 1, 'Retry must NOT create duplicate request or overwrite doc');
    assert.strictEqual(notifyCalls.length, 2);
    assert.strictEqual(fakeStore.get(`accessRequests/${newReqId}`).notificationSent, true);

    // 3. Subsequent submit while pending & already notified -> duplicate blocked, zero writes & zero emails
    const r3 = await adminAuth.requestAccessWithGoogle(deps);
    assert.strictEqual(r3.status, 'duplicate_pending');
    assert.strictEqual(setDocCalls, 1);
    assert.strictEqual(notifyCalls.length, 2);

    // 4. Historical rejected request (>24h ago, hodp21@gmail.com, reopenCount=2) -> reopened to pending, reopenCount=3, email sent
    const hodEmail = 'hodp21@gmail.com';
    const hodReqId = expectedReqId(hodEmail);
    fakeStore.set(`accessRequests/${hodReqId}`, {
      email: hodEmail,
      name: 'הוד פאר',
      status: 'rejected',
      reopenCount: 2,
      notificationSent: true,
      createdAt: 'ORIG_TS',
      processedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    });
    const hodDeps = {
      ...deps,
      authModule: createAuthModuleFor(hodEmail, 'hod-uid', 'Hod Peer')
    };
    const r4 = await adminAuth.requestAccessWithGoogle(hodDeps);
    assert.strictEqual(r4.status, 'reopened');
    const updatedHod = fakeStore.get(`accessRequests/${hodReqId}`);
    assert.strictEqual(updatedHod.status, 'pending');
    assert.strictEqual(updatedHod.reopenCount, 3);
    assert.strictEqual(updatedHod.createdAt, 'ORIG_TS');
    assert.strictEqual(updatedHod.notificationSent, true);
    assert.strictEqual(notifyCalls[2].action, 'notify');
    assert.strictEqual(notifyCalls[2].requestId, hodReqId);
    assert.strictEqual(adminAuth.isAccessRequestInFlight(), false);

    // 4b. Recently rejected (< 24h) -> blocked by cooldown, zero writes & zero emails
    const coolEmail = 'cooldown.user@gmail.com';
    const coolReqId = expectedReqId(coolEmail);
    fakeStore.set(`accessRequests/${coolReqId}`, {
      email: coolEmail,
      name: 'Cool User',
      status: 'rejected',
      reopenCount: 1,
      notificationSent: true,
      processedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    });
    const setDocsBeforeCool = setDocCalls;
    const notifyBeforeCool = notifyCalls.length;
    const coolRes = await adminAuth.requestAccessWithGoogle({
      ...deps,
      authModule: createAuthModuleFor(coolEmail, 'cool-uid', 'Cool User')
    });
    assert.strictEqual(coolRes.status, 'rejected_cooldown');
    assert.ok(coolRes.retryAfterMs > 20 * 60 * 60 * 1000);
    assert.ok(coolRes.message.includes('24 שעות'));
    assert.strictEqual(setDocCalls, setDocsBeforeCool);
    assert.strictEqual(notifyCalls.length, notifyBeforeCool);

    // 4c. Revoked user request -> blocked, zero writes & zero emails
    const revEmail = 'revoked.user@gmail.com';
    const revReqId = expectedReqId(revEmail);
    fakeStore.set(`accessRequests/${revReqId}`, {
      email: revEmail,
      status: 'revoked',
      notificationSent: true
    });
    const revRes = await adminAuth.requestAccessWithGoogle({
      ...deps,
      authModule: createAuthModuleFor(revEmail, 'rev-uid', 'Revoked User')
    });
    assert.strictEqual(revRes.status, 'rejected');
    assert.ok(revRes.message.includes('בוטלה'));
    assert.strictEqual(setDocCalls, setDocsBeforeCool);
    assert.strictEqual(notifyCalls.length, notifyBeforeCool);

    // 4d. Concurrent requestAccessWithGoogle calls share a single in-flight mutex
    const concEmail = 'concurrent.user@gmail.com';
    const concReqId = expectedReqId(concEmail);
    let concPopups = 0;
    const concAuthModule = {
      GoogleAuthProvider: function () { this.setCustomParameters = () => {}; },
      signInWithPopup: async () => {
        concPopups++;
        await new Promise(r => setTimeout(r, 25));
        const user = {
          uid: 'conc-uid',
          email: concEmail,
          displayName: 'Concurrent User',
          emailVerified: true,
          getIdToken: async () => `mock-id-token-${concEmail}`
        };
        fakeAuth.currentUser = user;
        return { user };
      },
      signOut: async () => {
        signOutCount++;
        fakeAuth.currentUser = null;
      }
    };
    const [ca, cb] = await Promise.all([
      adminAuth.requestAccessWithGoogle({ ...deps, authModule: concAuthModule }),
      adminAuth.requestAccessWithGoogle({ ...deps, authModule: concAuthModule })
    ]);
    assert.strictEqual(concPopups, 1, 'Concurrent calls must only open 1 Google popup');
    assert.strictEqual(ca.status, 'submitted');
    assert.strictEqual(cb.status, 'submitted');
    assert.strictEqual(fakeStore.get(`accessRequests/${concReqId}`).status, 'pending');
    assert.strictEqual(adminAuth.isAccessRequestInFlight(), false);

    // 4e. Auth error translation includes auth/admin-restricted-operation in clear Hebrew
    const restrictedMsg = adminAuth.translateAuthError({ code: 'auth/admin-restricted-operation' });
    assert.ok(restrictedMsg.includes('הרשמת משתמשים חדשים'), 'Must translate auth/admin-restricted-operation');
  });

  // -------------------------------------------------------------
  // 5. Audited GAS Backend Execution Tests (Sandboxed VM)
  // -------------------------------------------------------------
  test("8. Hardened GAS backend requires verified Firebase ID tokens, enforces 24h cooldown + LockService, and blocks impersonation/abuse", () => {
    const hodEmail = 'hodp21@gmail.com';
    const hodReqId = expectedReqId(hodEmail);
    const recentEmail = 'recent.rejected@gmail.com';
    const recentReqId = expectedReqId(recentEmail);
    const attackerEmail = 'attacker@gmail.com';

    const firestoreDocs = new Map([
      [hodReqId, {
        name: `projects/shift-arranger/databases/(default)/documents/accessRequests/${hodReqId}`,
        fields: {
          email: { stringValue: hodEmail },
          name: { stringValue: 'הוד פאר' },
          status: { stringValue: 'rejected' },
          reopenCount: { integerValue: '2' },
          notificationSent: { booleanValue: true },
          processedAt: { timestampValue: '2026-08-30T10:46:13.724Z' }
        }
      }],
      [recentReqId, {
        name: `projects/shift-arranger/databases/(default)/documents/accessRequests/${recentReqId}`,
        fields: {
          email: { stringValue: recentEmail },
          name: { stringValue: 'Recent Rejected' },
          status: { stringValue: 'rejected' },
          reopenCount: { integerValue: '1' },
          notificationSent: { booleanValue: true },
          processedAt: { timestampValue: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() }
        }
      }]
    ]);

    const sentEmails = [];
    let mailShouldThrow = true;
    let lockBusy = false;
    const cacheMap = new Map();

    function makeJwt(email, sub) {
      const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const p = Buffer.from(JSON.stringify({
        aud: 'shift-arranger',
        iss: 'https://securetoken.google.com/shift-arranger',
        sub,
        email,
        exp: Math.floor(Date.now() / 1000) + 3600
      })).toString('base64url');
      return `${h}.${p}.sig`;
    }

    const sandbox = {
      console: { log: () => {}, warn: () => {}, error: () => {} },
      Date,
      Math,
      JSON,
      String,
      parseInt,
      isNaN,
      PropertiesService: {
        getScriptProperties: () => ({
          getProperty: (k) => k === 'ADMIN_EMAIL' ? 'galp3er@gmail.com' : (k === 'FIREBASE_PROJECT_ID' ? 'shift-arranger' : '')
        })
      },
      ScriptApp: { getOAuthToken: () => 'sa-token' },
      LockService: {
        getScriptLock: () => ({
          tryLock: () => !lockBusy,
          releaseLock: () => {}
        })
      },
      CacheService: {
        getScriptCache: () => ({
          get: (k) => cacheMap.get(k) || null,
          put: (k, v) => cacheMap.set(k, v)
        })
      },
      Utilities: {
        DigestAlgorithm: { SHA_256: 'SHA_256' },
        Charset: { UTF_8: 'UTF_8' },
        computeDigest: (alg, str) => Array.from(crypto.createHash('sha256').update(str).digest()).map(b => (b > 127 ? b - 256 : b)),
        base64Decode: (s) => Buffer.from(s, 'base64'),
        newBlob: (buf) => ({ getDataAsString: () => Buffer.from(buf).toString('utf8') })
      },
      ContentService: {
        MimeType: { JSON: 'JSON', TEXT: 'TEXT' },
        createTextOutput: (txt) => ({ setMimeType: () => JSON.parse(txt) })
      },
      MailApp: {
        sendEmail: (opts) => {
          if (mailShouldThrow) throw new Error('Simulated MailApp quota error');
          sentEmails.push(opts);
        }
      },
      UrlFetchApp: {
        fetch: (url, opts = {}) => {
          if (url.includes('accounts:lookup')) {
            const { idToken } = JSON.parse(opts.payload);
            const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
            return {
              getResponseCode: () => 200,
              getContentText: () => JSON.stringify({
                users: [{ localId: claims.sub, email: claims.email, emailVerified: true, disabled: false }]
              })
            };
          }
          if (url.includes('/accessRequests/')) {
            const reqId = url.split('/accessRequests/')[1].split('?')[0];
            if ((opts.method || 'GET') === 'GET') {
              const doc = firestoreDocs.get(reqId);
              return {
                getResponseCode: () => doc ? 200 : 404,
                getContentText: () => doc ? JSON.stringify(doc) : '{}'
              };
            }
            if (opts.method === 'PATCH') {
              const doc = firestoreDocs.get(reqId);
              const patch = JSON.parse(opts.payload).fields;
              Object.assign(doc.fields, patch);
              return { getResponseCode: () => 200, getContentText: () => JSON.stringify(doc) };
            }
          }
          throw new Error('Unexpected fetch: ' + url);
        }
      }
    };

    vm.runInNewContext(gasSource, sandbox);

    // 1. Unauthenticated notify / retryAccessRequest rejected
    const unauthRes = sandbox.doPost({ postData: { contents: JSON.stringify({ action: 'retryAccessRequest', requestId: hodReqId }) } });
    assert.ok(unauthRes.error.includes('Unauthorized'), 'Must reject unauthenticated retryAccessRequest');

    // 2. Impersonation rejected (attacker token with hodp21 requestId)
    const imposterRes = sandbox.doPost({
      postData: {
        contents: JSON.stringify({
          action: 'retryAccessRequest',
          requestId: hodReqId,
          idToken: makeJwt(attackerEmail, 'att-uid')
        })
      }
    });
    assert.ok(imposterRes.error.includes('Forbidden'), 'Must block impersonation');
    assert.strictEqual(firestoreDocs.get(hodReqId).fields.status.stringValue, 'rejected');

    // 3. Verified hodp21 reopens rejected -> pending; MailApp fails -> notificationSent stays FALSE
    const hodToken = makeJwt(hodEmail, 'hod-uid');
    const reopenFailEmail = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'retryAccessRequest', requestId: hodReqId, idToken: hodToken }) }
    });
    assert.strictEqual(reopenFailEmail.reopened, true);
    assert.strictEqual(reopenFailEmail.notificationSent, false);
    assert.strictEqual(firestoreDocs.get(hodReqId).fields.status.stringValue, 'pending');
    assert.strictEqual(firestoreDocs.get(hodReqId).fields.reopenCount.integerValue, '3');
    assert.strictEqual(firestoreDocs.get(hodReqId).fields.notificationSent.booleanValue, false);

    // 4. Retry notify when MailApp recovers -> sends email to galp3er@gmail.com WITHOUT bumping reopenCount
    mailShouldThrow = false;
    const retryOk = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'notify', requestId: hodReqId, idToken: hodToken }) }
    });
    assert.strictEqual(retryOk.success, true);
    assert.strictEqual(retryOk.notificationSent, true);
    assert.strictEqual(sentEmails.length, 1);
    assert.strictEqual(sentEmails[0].to, 'galp3er@gmail.com');
    assert.ok(sentEmails[0].subject.includes('בקשת גישה מחודשת'));
    assert.strictEqual(firestoreDocs.get(hodReqId).fields.reopenCount.integerValue, '3');
    assert.strictEqual(firestoreDocs.get(hodReqId).fields.notificationSent.booleanValue, true);

    // 5. Duplicate notify after notificationSent=true -> skipped (no spam)
    const dupNotify = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'notify', requestId: hodReqId, idToken: hodToken }) }
    });
    assert.strictEqual(dupNotify.alreadyNotified, true);
    assert.strictEqual(sentEmails.length, 1);

    // 6. Revoked status cannot be reopened by caller
    firestoreDocs.get(hodReqId).fields.status.stringValue = 'revoked';
    const revokedRetry = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'retryAccessRequest', requestId: hodReqId, idToken: hodToken }) }
    });
    assert.ok(revokedRetry.error.includes('Forbidden'));
    assert.strictEqual(firestoreDocs.get(hodReqId).fields.status.stringValue, 'revoked');

    // 7. Recently rejected (< 24h) blocked by GAS server-side cooldown (cooldownActive=true, no reopen/email)
    const recentToken = makeJwt(recentEmail, 'recent-uid');
    const cooldownRetry = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'retryAccessRequest', requestId: recentReqId, idToken: recentToken }) }
    });
    assert.strictEqual(cooldownRetry.cooldownActive, true);
    assert.ok(cooldownRetry.retryAfterMs > 20 * 60 * 60 * 1000);
    assert.ok(cooldownRetry.error.includes('24'));
    assert.strictEqual(firestoreDocs.get(recentReqId).fields.status.stringValue, 'rejected');
    assert.strictEqual(sentEmails.length, 1);

    // 8. Lock contention returns Busy without writing or sending email
    lockBusy = true;
    const busyNotify = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'notify', requestId: hodReqId, idToken: hodToken }) }
    });
    assert.ok(busyNotify.error.includes('Busy'));
    assert.strictEqual(sentEmails.length, 1);
    lockBusy = false;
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
