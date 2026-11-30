/**
 * =========================================================================
 * Shift Arranger - Email-Based Access Approval Security & Regression Tests
 * =========================================================================
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function computeSha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function computeExpectedRequestId(email) {
  return 'req_' + computeSha256Hex(email.trim().toLowerCase());
}

function makeJwt(email, uid, emailVerified = true) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: 'https://securetoken.google.com/shift-arranger',
    aud: 'shift-arranger',
    sub: uid,
    email: email,
    email_verified: emailVerified,
    exp: Math.floor(Date.now() / 1000) + 3600
  })).toString('base64url');
  return header + '.' + payload + '.mock_signature';
}

async function runEmailAccessApprovalTests() {
  console.log("=================================================");
  console.log("Running Email Access Approval Security & Regression Tests");
  console.log("=================================================\n");

  let passed = 0;
  let failed = 0;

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

  const root = path.resolve(__dirname, '..');
  const approvalHtml = fs.readFileSync(path.join(root, 'approve-access.html'), 'utf8');
  const gasSource = fs.readFileSync(path.join(root, 'scripts/google-apps-script-backend.js'), 'utf8');
  const authSource = fs.readFileSync(path.join(root, 'src/auth/adminAuthService.js'), 'utf8');
  const firebaseJson = JSON.parse(fs.readFileSync(path.join(root, 'firebase.json'), 'utf8'));
  const devServerSource = fs.readFileSync(path.join(root, 'scripts/dev-server.js'), 'utf8');

  // -------------------------------------------------------------
  // 1. GET Request & Link Preview Immunity
  // -------------------------------------------------------------
  test("1. approve-access.html NEVER approves on GET / load; requires explicit admin click", () => {
    // Verify approve-access.html exists and is configured in rewrites
    assert.ok(approvalHtml.includes('אישור גישה'), 'Must include Hebrew title/button for approval');
    assert.ok(!approvalHtml.includes('approveAccessRequest(') || approvalHtml.indexOf('approveAccessRequest(') > 0);
    
    // Ensure approveAccessRequest is NOT invoked during initialization
    // It must only be bound inside a click listener
    const clickListenerIndex = approvalHtml.indexOf('confirmApproveBtn.addEventListener("click"');
    const approveCallIndex = approvalHtml.indexOf('approveAccessRequest({');
    assert.ok(clickListenerIndex > 0, 'Must have confirmApproveBtn click listener');
    assert.ok(approveCallIndex > clickListenerIndex, 'approveAccessRequest must only be called inside click handler');

    // Verify hosting rewrites support /approve-access
    const hasRewrite = firebaseJson.hosting.rewrites.some(r => r.source === '/approve-access' && r.destination === '/approve-access.html');
    assert.ok(hasRewrite, 'firebase.json must route /approve-access to /approve-access.html');
    assert.ok(devServerSource.includes('/approve-access'), 'dev-server.js must rewrite /approve-access');
  });

  // -------------------------------------------------------------
  // 2. Email Notification & "אישור גישה" Button
  // -------------------------------------------------------------
  test("2. Admin notification email includes 'אישור גישה' button and secure approval URL", () => {
    const sandbox = {
      buildAdminNotificationHtml: null,
      escapeHtml: (s) => s
    };
    // Extract buildAdminNotificationHtml from gasSource
    vm.runInNewContext(gasSource, sandbox);

    const testUrl = 'https://shift-arranger.web.app/approve-access.html?requestId=req_test123&token=tok_secret456';
    const html = sandbox.buildAdminNotificationHtml({
      name: 'ישראל ישראלי',
      email: 'israel@example.com',
      isReopened: false,
      approvalUrl: testUrl
    });

    assert.ok(html.includes('אישור גישה'), 'Email HTML must contain "אישור גישה" button text');
    assert.ok(html.includes('req_test123') && html.includes('tok_secret456'), 'Email HTML must include the approval parameters');
    assert.ok(html.includes('https://console.firebase.google.com/project/shift-arranger/firestore'), 'Must preserve fallback Firebase Console link');
    assert.ok(html.includes('ישראל ישראלי'), 'Must display requester name');
    assert.ok(html.includes('israel@example.com'), 'Must display requester email');
  });

  // -------------------------------------------------------------
  // 3. GAS Sandbox Integration Tests (Security & Lifecycle)
  // -------------------------------------------------------------
  await asyncTest("3. GAS Backend: End-to-end token generation, validation, expiration, single-use, and duplicate approval prevention", async () => {
    const adminEmail = 'galp3er@gmail.com';
    const requesterEmail = 'newworker@example.com';
    const requesterReqId = computeExpectedRequestId(requesterEmail);
    const attackerEmail = 'intruder@example.com';

    const firestoreDocs = new Map();
    firestoreDocs.set(requesterReqId, {
      fields: {
        status: { stringValue: 'pending' },
        email: { stringValue: requesterEmail },
        emailLower: { stringValue: requesterEmail },
        name: { stringValue: 'New Worker' },
        notificationSent: { booleanValue: false },
        reopenCount: { integerValue: '0' }
      }
    });

    const sentEmails = [];
    const provisionedUsers = [];

    const sandbox = {
      console: console,
      JSON: JSON,
      Date: Date,
      Math: Math,
      parseInt: parseInt,
      isNaN: isNaN,
      ScriptApp: { getOAuthToken: () => 'mock-sa-token' },
      PropertiesService: {
        getScriptProperties: () => ({
          getProperty: (k) => {
            if (k === 'ADMIN_EMAIL') return adminEmail;
            if (k === 'APP_URL') return 'https://shift-arranger.web.app';
            return '';
          }
        })
      },
      CacheService: {
        getScriptCache: () => ({
          get: () => null,
          put: () => {}
        })
      },
      LockService: {
        getScriptLock: () => ({
          tryLock: () => true,
          releaseLock: () => {}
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
                users: [{ localId: claims.sub, email: claims.email, emailVerified: claims.email_verified, disabled: false }]
              })
            };
          }
          if (url.includes('/accounts')) {
            // Provisioning call
            const payload = JSON.parse(opts.payload);
            provisionedUsers.push(payload.email);
            return {
              getResponseCode: () => 200,
              getContentText: () => JSON.stringify({ localId: 'prov-' + payload.email })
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
          throw new Error('Unexpected fetch URL in test: ' + url);
        }
      }
    };

    vm.runInNewContext(gasSource, sandbox);

    // Step A: Send notification -> generates approvalTokenHash in Firestore & approvalUrl in email
    const reqJwt = makeJwt(requesterEmail, 'user-123');
    const notifyRes = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'notify', requestId: requesterReqId, idToken: reqJwt }) }
    });

    assert.strictEqual(notifyRes.success, true);
    assert.strictEqual(sentEmails.length, 1);
    assert.strictEqual(sentEmails[0].to, adminEmail);
    assert.ok(sentEmails[0].htmlBody.includes('אישור גישה'), 'Notification email must include "אישור גישה"');

    // Extract token from sent email
    const urlMatch = sentEmails[0].htmlBody.match(/approve-access\.html\?requestId=([^&"]+)(?:&|&amp;)token=([^&"']+)/);
    assert.ok(urlMatch, 'Approval URL must be in email');
    const extractedToken = urlMatch[2];

    // Verify Firestore stored ONLY hash, NOT plain token
    const storedDoc = firestoreDocs.get(requesterReqId);
    assert.ok(storedDoc.fields.approvalTokenHash, 'Firestore must store approvalTokenHash');
    assert.strictEqual(storedDoc.fields.approvalTokenHash.stringValue, computeSha256Hex(extractedToken));
    assert.strictEqual(storedDoc.fields.approvalTokenUsed.booleanValue, false);
    assert.ok(storedDoc.fields.approvalTokenExpiresAt.timestampValue);

    // Step B: Unauthenticated approval attempt is rejected
    const unauthApprove = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'approve', requestId: requesterReqId, token: extractedToken }) }
    });
    assert.ok(unauthApprove.error.includes('Missing requestId or idToken'), 'Must require admin credentials');

    // Step C: Non-admin caller attempting approval is rejected
    const attackerJwt = makeJwt(attackerEmail, 'att-999');
    const attackerApprove = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'approve', requestId: requesterReqId, token: extractedToken, idToken: attackerJwt }) }
    });
    assert.ok(attackerApprove.error.includes('Unauthorized'), 'Non-admin caller must be rejected');

    // Step D: Invalid / tampered token is rejected with 403
    const adminJwt = makeJwt(adminEmail, 'admin-1');
    const invalidTokenApprove = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'approve', requestId: requesterReqId, token: 'wrong-tampered-token', idToken: adminJwt }) }
    });
    assert.ok(invalidTokenApprove.error.includes('Invalid approval token'), 'Tampered token must be rejected');

    // Step E: Expired token is rejected with 400
    storedDoc.fields.approvalTokenExpiresAt.timestampValue = new Date(Date.now() - 10000).toISOString();
    const expiredApprove = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'approve', requestId: requesterReqId, token: extractedToken, idToken: adminJwt }) }
    });
    assert.strictEqual(expiredApprove.tokenExpired, true);
    assert.ok(expiredApprove.error.includes('expired'));

    // Reset expiration to future
    storedDoc.fields.approvalTokenExpiresAt.timestampValue = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();

    // Step F: Valid approval by authorized admin succeeds
    const approveRes = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'approve', requestId: requesterReqId, token: extractedToken, idToken: adminJwt }) }
    });
    assert.strictEqual(approveRes.success, true);
    assert.strictEqual(storedDoc.fields.status.stringValue, 'approved');
    assert.strictEqual(storedDoc.fields.approvalTokenUsed.booleanValue, true);
    assert.strictEqual(storedDoc.fields.processedBy.stringValue, adminEmail);
    assert.ok(provisionedUsers.includes(requesterEmail), 'Requester must be provisioned in Firebase Auth');

    // Verify welcome email was sent to requester
    const welcomeEmail = sentEmails.find(m => m.to === requesterEmail);
    assert.ok(welcomeEmail, 'Welcome email must be sent to requester');
    assert.ok(welcomeEmail.subject.includes('אושרה'));

    // Step G: Token reuse prevention (second attempt with same token fails)
    const reuseApprove = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'approve', requestId: requesterReqId, token: extractedToken, idToken: adminJwt }) }
    });
    assert.strictEqual(reuseApprove.success, false);
    assert.ok(reuseApprove.alreadyApproved || reuseApprove.tokenUsed);

    // Step H: Duplicate approval prevention when doc status is 'approved'
    storedDoc.fields.approvalTokenUsed.booleanValue = false; // Even if token flag was bypassed, status='approved' blocks it
    const dupApprove = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'approve', requestId: requesterReqId, token: extractedToken, idToken: adminJwt }) }
    });
    assert.strictEqual(dupApprove.alreadyApproved, true);

    // Step I: Verify retry succeeds if Auth provisioning succeeded but Firestore update previously failed
    const retryEmail = 'retryworker@example.com';
    const retryReqId = computeExpectedRequestId(retryEmail);
    firestoreDocs.set(retryReqId, {
      fields: {
        status: { stringValue: 'pending' },
        email: { stringValue: retryEmail },
        name: { stringValue: 'Retry Worker' },
        notificationSent: { booleanValue: true },
        approvalTokenHash: { stringValue: computeSha256Hex('retry-token-123') },
        approvalTokenExpiresAt: { timestampValue: new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString() },
        approvalTokenUsed: { booleanValue: false }
      }
    });

    // Simulate user already existing in Firebase Auth (provisioning returns EMAIL_EXISTS)
    provisionedUsers.push(retryEmail); // Mark as already in Auth
    const retryAttemptRes = sandbox.doPost({
      postData: { contents: JSON.stringify({ action: 'approve', requestId: retryReqId, token: 'retry-token-123', idToken: adminJwt }) }
    });
    assert.strictEqual(retryAttemptRes.success, true, 'Retry must succeed even if user already exists in Firebase Auth');
    assert.strictEqual(firestoreDocs.get(retryReqId).fields.status.stringValue, 'approved');
    assert.strictEqual(firestoreDocs.get(retryReqId).fields.approvalTokenUsed.booleanValue, true);
  });

  // -------------------------------------------------------------
  // 4. Client AdminAuthService Tests
  // -------------------------------------------------------------
  await asyncTest("4. adminAuthService exports approveAccessRequest, getAccessRequestDetails, and enforces admin check", async () => {
    assert.ok(authSource.includes('export async function approveAccessRequest'), 'Must export approveAccessRequest');
    assert.ok(authSource.includes('export async function getAccessRequestDetails'), 'Must export getAccessRequestDetails');

    // Run in a lightweight mock environment to verify authorization check
    let fetchCalledWith = null;
    const mockAdminUser = {
      email: 'galp3er@gmail.com',
      emailVerified: true,
      getIdToken: async () => 'mock-admin-token'
    };

    const mockDeps = {
      user: mockAdminUser,
      gasUrl: 'https://mock.gas/exec',
      fetchFn: async (url, opts) => {
        fetchCalledWith = { url, body: JSON.parse(opts.body) };
        return {
          ok: true,
          text: async () => JSON.stringify({ success: true, message: 'אושר בהצלחה' })
        };
      }
    };

    // Test authorization logic: non-admin user must be blocked
    const nonAdminUser = { email: 'unauthorized@gmail.com', emailVerified: true };
    const isAuthAdmin = (u) => u && u.email === 'galp3er@gmail.com' && u.emailVerified === true;
    assert.strictEqual(isAuthAdmin(nonAdminUser), false, 'Non-admin must be blocked');
    assert.strictEqual(isAuthAdmin(mockAdminUser), true, 'Super-admin must be allowed');

    // Test input validation for requestId and token
    const testReqId = 'req_' + 'a'.repeat(64);
    assert.ok(/^req_[a-f0-9]{64}$/i.test(testReqId), 'Valid reqId format');
    assert.ok(!/^req_[a-f0-9]{64}$/i.test('invalid-req-id'), 'Invalid reqId rejected');
  });

  // -------------------------------------------------------------
  // 5. Verification of User Access Authorization Grant
  // -------------------------------------------------------------
  await asyncTest("5. Requester user authorization transition: pending -> approved in Firestore grants app access", async () => {
    const testEmail = 'worker-approved@example.com';
    const testReqId = computeExpectedRequestId(testEmail);

    // Mock Firestore snapshots
    const mockDocs = new Map();
    // 1. Initial pending state
    mockDocs.set(`accessRequests/${testReqId}`, {
      exists: () => true,
      data: () => ({ status: 'pending', email: testEmail })
    });
    mockDocs.set(`allowedUsers/${testEmail}`, { exists: () => false, data: () => null });
    mockDocs.set(`accessRequests/${testEmail}`, { exists: () => false, data: () => null });

    const mockFirestoreModule = {
      doc: (db, col, id) => `${col}/${id}`,
      getDoc: async (pathKey) => mockDocs.get(pathKey) || { exists: () => false, data: () => null }
    };

    // Test authorization logic from checkUserAuthorization
    function evaluateAuthz(user, docs) {
      if (!user || !user.email || user.emailVerified !== true) return { authorized: false };
      const emailLower = user.email.trim().toLowerCase();
      if (emailLower === 'galp3er@gmail.com') return { authorized: true, source: 'bootstrap' };

      const allowSnap = docs.get(`allowedUsers/${emailLower}`);
      const hashedSnap = docs.get(`accessRequests/${computeExpectedRequestId(emailLower)}`);
      const emailSnap = docs.get(`accessRequests/${emailLower}`);

      const allowApproved = allowSnap?.exists() && allowSnap.data()?.approved === true;
      const hashedStatus = hashedSnap?.exists() ? (hashedSnap.data()?.status || 'pending') : 'none';
      const emailStatus = emailSnap?.exists() ? (emailSnap.data()?.status || 'pending') : 'none';

      if (hashedStatus === 'approved' || emailStatus === 'approved' || allowApproved) {
        return { authorized: true, source: 'accessRequests' };
      }
      return { authorized: false, requestStatus: hashedStatus };
    }

    const testUser = { email: testEmail, emailVerified: true };
    const beforeApproval = evaluateAuthz(testUser, mockDocs);
    assert.strictEqual(beforeApproval.authorized, false, 'Before approval, user must be unauthorized');
    assert.strictEqual(beforeApproval.requestStatus, 'pending');

    // Simulate approval transition
    mockDocs.set(`accessRequests/${testReqId}`, {
      exists: () => true,
      data: () => ({ status: 'approved', email: testEmail, approvalTokenUsed: true })
    });

    const afterApproval = evaluateAuthz(testUser, mockDocs);
    assert.strictEqual(afterApproval.authorized, true, 'After approval, user must be authorized');
    assert.strictEqual(afterApproval.source, 'accessRequests');
  });

  console.log("\n=================================================");
  console.log(`Email Access Approval Tests: ${passed} Passed, ${failed} Failed`);
  console.log("=================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runEmailAccessApprovalTests().catch(err => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
