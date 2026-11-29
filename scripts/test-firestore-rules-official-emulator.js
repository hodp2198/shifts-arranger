/**
 * Official Google Cloud Firestore Emulator Test Suite
 *
 * Runs the official Google Cloud Firestore Emulator (cloud-firestore-emulator.jar)
 * and verifies real runtime behavior against firestore.rules:
 *
 * 1. Single document read (get) on published schedule: ALLOWED for unauthenticated employees.
 * 2. Collection listing (list) on employeeSchedules: STRICTLY DENIED (even for owning manager).
 * 3. Manager workspace data (appData, officialSchedules): STRICTLY DENIED for unauthenticated, unauthorized, and foreign users.
 * 4. Manager write operations: ALLOWED only for authorized, authenticated workspace owners.
 * 5. Legacy root collection & retired publicSchedules: read-only get on employeeSchedules, client writes & publicSchedules denied.
 * 6. Access requests under req_<sha256>:
 *    - Verified Google users can create a single pending request with notificationSent=false.
 *    - Rejected requests can be reopened from rejected -> pending with reopenCount+1 and notificationSent=false.
 *    - Revoked, pending, and approved requests cannot be altered by non-admins.
 *    - Preserved legacy user arad01245@gmail.com retains own workspace access without admin privileges.
 */

const { spawn } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const EMULATOR_PORT = 8088;
const PROJECT_ID = 'shift-arranger';
const EMULATOR_JAR = 'C:\\Users\\hodp2\\.cache\\firebase\\emulators\\cloud-firestore-emulator-v1.19.8.jar';
const RULES_PATH = path.resolve(__dirname, '../firestore.rules');

function reqIdForEmail(email) {
  return 'req_' + crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

function findJava() {
  const jreDir = 'C:\\Users\\hodp2\\.jre';
  if (fs.existsSync(jreDir)) {
    const files = fs.readdirSync(jreDir, { recursive: true });
    for (const f of files) {
      if (f.endsWith('java.exe')) {
        return path.join(jreDir, f);
      }
    }
  }
  return 'java';
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createEmulatorToken(uid, email = null, emailVerified = true) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString('base64url');
  const claims = {
    user_id: uid,
    sub: uid,
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    auth_time: Math.floor(Date.now() / 1000)
  };
  if (email) {
    claims.email = email;
    claims.email_verified = emailVerified;
  }
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `Bearer ${header}.${payload}.`;
}

async function runEmulatorTests() {
  console.log("=================================================");
  console.log("Official Google Cloud Firestore Emulator Testing");
  console.log("=================================================\n");

  const javaBin = findJava();
  console.log(`Using Java: ${javaBin}`);
  console.log(`Using Rules: ${RULES_PATH}`);
  console.log(`Using Emulator JAR: ${EMULATOR_JAR}`);

  const emulatorProcess = spawn(javaBin, [
    '-jar', EMULATOR_JAR,
    '--host', '127.0.0.1',
    '--port', String(EMULATOR_PORT),
    '--rules', RULES_PATH
  ], {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  emulatorProcess.stderr.on('data', () => {});

  console.log(`Waiting for Firestore Emulator on port ${EMULATOR_PORT}...`);
  let isReady = false;
  for (let i = 0; i < 40; i++) {
    await wait(500);
    try {
      const res = await fetch(`http://127.0.0.1:${EMULATOR_PORT}/`);
      if (res.status === 200 || res.status === 404) {
        isReady = true;
        break;
      }
    } catch (_) {}
  }

  if (!isReady) {
    emulatorProcess.kill();
    throw new Error("Firestore Emulator failed to start in time.");
  }

  console.log("Firestore Emulator is running and rules are compiled successfully!\n");

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`[PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`[FAIL] ${name}`);
      console.error(`       ${err.message}`);
      failed++;
    }
  }

  try {
    const baseUrl = `http://127.0.0.1:${EMULATOR_PORT}/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
    const adminToken = createEmulatorToken('bootstrapAdminUid', 'galp3er@gmail.com', true);
    const aliceUid = 'aliceManager123';
    const aliceEmail = 'alice.manager@example.com';
    const bobUid = 'bobManager456';
    const bobEmail = 'bob.manager@example.com';
    const bobReqId = reqIdForEmail(bobEmail);
    const unauthUserUid = 'unauthUser789';
    const unauthUserEmail = 'pending.user@example.com';
    const unauthReqId = reqIdForEmail(unauthUserEmail);
    const hodUid = 'hodTestUid123';
    const hodEmail = 'hodp21@gmail.com';
    const hodReqId = reqIdForEmail(hodEmail);
    const unverifiedUid = 'unverifiedUser000';
    const unverifiedEmail = 'unverified@example.com';

    const aliceToken = createEmulatorToken(aliceUid, aliceEmail, true);
    const bobToken = createEmulatorToken(bobUid, bobEmail, true);
    const unauthUserToken = createEmulatorToken(unauthUserUid, unauthUserEmail, true);
    const hodToken = createEmulatorToken(hodUid, hodEmail, true);
    const unverifiedToken = createEmulatorToken(unverifiedUid, unverifiedEmail, false);

    console.log("Setting up allowlist and test documents...");

    // Seed Alice via allowedUsers and Bob via req_<sha256> accessRequests
    const allowAliceRes = await fetch(`${baseUrl}/allowedUsers/${aliceEmail}`, {
      method: 'PATCH',
      headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          email: { stringValue: aliceEmail },
          approved: { booleanValue: true }
        }
      })
    });
    assert.strictEqual(allowAliceRes.status, 200);

    const approveBobRes = await fetch(`${baseUrl}/accessRequests/${bobReqId}`, {
      method: 'PATCH',
      headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          uid: { stringValue: bobUid },
          email: { stringValue: bobEmail },
          emailLower: { stringValue: bobEmail },
          name: { stringValue: 'Bob Manager' },
          status: { stringValue: 'approved' }
        }
      })
    });
    assert.strictEqual(approveBobRes.status, 200);

    // Seed historical rejected doc for hodp21@gmail.com matching production schema
    const seedHodRes = await fetch(`${baseUrl}/accessRequests/${hodReqId}`, {
      method: 'PATCH',
      headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          email: { stringValue: hodEmail },
          name: { stringValue: 'הוד פאר' },
          status: { stringValue: 'rejected' },
          reopenCount: { integerValue: '2' },
          notificationSent: { booleanValue: true },
          createdAt: { timestampValue: '2026-08-30T10:44:58.704Z' },
          processedAt: { timestampValue: '2026-08-30T10:46:13.724Z' },
          processedBy: { stringValue: 'galp3er@gmail.com' }
        }
      })
    });
    assert.strictEqual(seedHodRes.status, 200);

    // 1. Create published employee schedule under Alice
    const createPubRes = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules/schedDocABC`, {
      method: 'PATCH',
      headers: { 'Authorization': aliceToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          payload: { stringValue: '{"v":2,"employees":["Gal","Hod"]}' },
          ownerUid: { stringValue: aliceUid },
          version: { integerValue: "1" }
        }
      })
    });
    assert.strictEqual(createPubRes.status, 200);

    // 2. Create private manager appData under Alice and Bob
    await fetch(`${baseUrl}/users/${aliceUid}/appData/current`, {
      method: 'PATCH',
      headers: { 'Authorization': aliceToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { draftSchedule: { stringValue: 'private manager data' } } })
    });

    await fetch(`${baseUrl}/users/${bobUid}/appData/current`, {
      method: 'PATCH',
      headers: { 'Authorization': bobToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { draftSchedule: { stringValue: 'bob private data' } } })
    });

    // 3. Create private official schedule under Alice
    await fetch(`${baseUrl}/users/${aliceUid}/officialSchedules/period_2026_03`, {
      method: 'PATCH',
      headers: { 'Authorization': aliceToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { officialRecord: { stringValue: 'private fairness data' } } })
    });

    // 4. Create legacy root employee schedule
    const legacySeedRes = await fetch(`${baseUrl}/employeeSchedules/legacyDocXYZ`, {
      method: 'PATCH',
      headers: { 'Authorization': 'Bearer owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { payload: { stringValue: '{"v":2,"legacy":true}' } } })
    });
    assert.strictEqual(legacySeedRes.status, 200);

    console.log("Setup complete. Running live security tests against emulator...\n");

    // =========================================================
    // Group 1: Employee Schedule Access & Enumeration Prevention
    // =========================================================
    console.log("--- Group 1: Employee Schedule Access & Enumeration Prevention ---");

    await test("1.1 Unauthenticated employee can GET specific published schedule by document ID", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules/schedDocABC`);
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert(data.fields?.payload?.stringValue);
    });

    await test("1.2 Unauthenticated employee CANNOT LIST employeeSchedules collection", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules`);
      assert.strictEqual(res.status, 403);
    });

    await test("1.3 Foreign user CANNOT LIST another manager's employeeSchedules collection", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules`, {
        headers: { 'Authorization': bobToken }
      });
      assert.strictEqual(res.status, 403);
    });

    await test("1.4 Even owning manager CANNOT LIST employeeSchedules (no overlapping wildcard bypass)", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules`, {
        headers: { 'Authorization': aliceToken }
      });
      assert.strictEqual(res.status, 403);
    });

    await test("1.5 Unauthenticated user CANNOT create/modify a published schedule", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules/unauthDoc`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { hack: { stringValue: "bad" } } })
      });
      assert.strictEqual(res.status, 403);
    });

    await test("1.6 Foreign manager CANNOT modify another manager's published schedule", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules/schedDocABC`, {
        method: 'PATCH',
        headers: { 'Authorization': bobToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { ownerUid: { stringValue: bobUid }, payload: { stringValue: "bad" } } })
      });
      assert.strictEqual(res.status, 403);
    });

    await test("1.7 Owning approved manager CAN publish (create), update, and delete their own employeeSchedule", async () => {
      const createRes = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules/schedOwnedNew?currentDocument.exists=false`, {
        method: 'PATCH',
        headers: { 'Authorization': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            version: { integerValue: "1" },
            ownerUid: { stringValue: aliceUid },
            payload: { stringValue: '{"v":2,"step":"create"}' }
          }
        })
      });
      assert.strictEqual(createRes.status, 200);

      const updateRes = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules/schedOwnedNew`, {
        method: 'PATCH',
        headers: { 'Authorization': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            version: { integerValue: "1" },
            ownerUid: { stringValue: aliceUid },
            payload: { stringValue: '{"v":2,"step":"update"}' }
          }
        })
      });
      assert.strictEqual(updateRes.status, 200);

      const deleteRes = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules/schedOwnedNew`, {
        method: 'DELETE',
        headers: { 'Authorization': aliceToken }
      });
      assert.strictEqual(deleteRes.status, 200);
    });

    // =========================================================
    // Group 2: Manager Private Workspace & Allowlist Enforcement
    // =========================================================
    console.log("\n--- Group 2: Manager Private Data & Allowlist Protection ---");

    await test("2.1 Unauthenticated user CANNOT read manager private appData", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/appData/current`);
      assert.strictEqual(res.status, 403);
    });

    await test("2.2 Foreign user CANNOT read manager private appData", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/appData/current`, {
        headers: { 'Authorization': bobToken }
      });
      assert.strictEqual(res.status, 403);
    });

    await test("2.3 Approved manager (allowedUsers) CAN read their own private appData", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/appData/current`, {
        headers: { 'Authorization': aliceToken }
      });
      assert.strictEqual(res.status, 200);
    });

    await test("2.4 Approved manager (req_<sha256> accessRequests status='approved') CAN read their own private appData", async () => {
      const res = await fetch(`${baseUrl}/users/${bobUid}/appData/current`, {
        headers: { 'Authorization': bobToken }
      });
      assert.strictEqual(res.status, 200);
    });

    await test("2.5 Unauthorized Google user CANNOT read or write their own workspace appData", async () => {
      const writeRes = await fetch(`${baseUrl}/users/${unauthUserUid}/appData/current`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { hack: { stringValue: "nope" } } })
      });
      assert.strictEqual(writeRes.status, 403);

      const readRes = await fetch(`${baseUrl}/users/${unauthUserUid}/appData/current`, {
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(readRes.status, 403);
    });

    await test("2.6 Unauthorized Google user CANNOT write officialSchedules or employeeSchedules", async () => {
      const offRes = await fetch(`${baseUrl}/users/${unauthUserUid}/officialSchedules/period_1`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { id: { stringValue: "period_1" } } })
      });
      assert.strictEqual(offRes.status, 403);

      const pubRes = await fetch(`${baseUrl}/users/${unauthUserUid}/employeeSchedules/doc1234567`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { ownerUid: { stringValue: unauthUserUid }, payload: { stringValue: "{}" } } })
      });
      assert.strictEqual(pubRes.status, 403);
    });

    await test("2.7 Unauthenticated user CANNOT read official fairness records", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/officialSchedules/period_2026_03`);
      assert.strictEqual(res.status, 403);
    });

    await test("2.8 Approved owning manager CAN read official fairness records", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/officialSchedules/period_2026_03`, {
        headers: { 'Authorization': aliceToken }
      });
      assert.strictEqual(res.status, 200);
    });

    // =========================================================
    // Group 3: Legacy Root Collection Security
    // =========================================================
    console.log("\n--- Group 3: Legacy Root Collection Read-Only Compatibility ---");

    await test("3.1 Unauthenticated employee can GET legacy root schedule by document ID", async () => {
      const res = await fetch(`${baseUrl}/employeeSchedules/legacyDocXYZ`);
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert(data.fields?.payload?.stringValue);
    });

    await test("3.2 Unauthenticated user CANNOT LIST legacy root employeeSchedules collection", async () => {
      const res = await fetch(`${baseUrl}/employeeSchedules`);
      assert.strictEqual(res.status, 403);
    });

    await test("3.3 Client writes to legacy root employeeSchedules are DENIED", async () => {
      const unauthWrite = await fetch(`${baseUrl}/employeeSchedules/newLegacyAttempt`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { payload: { stringValue: 'hijack' } } })
      });
      assert.strictEqual(unauthWrite.status, 403);

      const approvedWrite = await fetch(`${baseUrl}/employeeSchedules/legacyDocXYZ`, {
        method: 'PATCH',
        headers: { 'Authorization': aliceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { payload: { stringValue: 'overwrite' } } })
      });
      assert.strictEqual(approvedWrite.status, 403);
    });

    // =========================================================
    // Group 4: Access Requests (req_<sha256>), Reopen & Revocation
    // =========================================================
    console.log("\n--- Group 4: Access Request, Reopen & Allowlist Security ---");

    // Use Firestore documents:commit with serverTransform so request.time == createdAt/requestedAt/reopenedAt is verified!
    const commitUrl = `${baseUrl}:commit`;

    await test("4.1 Unauthorized verified user CANNOT create request with status='approved' (no auto-approve)", async () => {
      const res = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            update: {
              name: `projects/${PROJECT_ID}/databases/(default)/documents/accessRequests/${unauthReqId}`,
              fields: {
                uid: { stringValue: unauthUserUid },
                name: { stringValue: 'Pending User' },
                displayName: { stringValue: 'Pending User' },
                email: { stringValue: unauthUserEmail },
                emailLower: { stringValue: unauthUserEmail },
                status: { stringValue: 'approved' },
                notificationSent: { booleanValue: false },
                reopenCount: { integerValue: '0' }
              }
            },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'requestedAt', setToServerValue: 'REQUEST_TIME' }
            ],
            currentDocument: { exists: false }
          }]
        })
      });
      assert.strictEqual(res.status, 403);
    });

    await test("4.2 Unauthorized verified user CAN create a single pending request under req_<sha256> with notificationSent=false", async () => {
      const res = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            update: {
              name: `projects/${PROJECT_ID}/databases/(default)/documents/accessRequests/${unauthReqId}`,
              fields: {
                uid: { stringValue: unauthUserUid },
                name: { stringValue: 'Pending User' },
                displayName: { stringValue: 'Pending User' },
                email: { stringValue: unauthUserEmail },
                emailLower: { stringValue: unauthUserEmail },
                status: { stringValue: 'pending' },
                notificationSent: { booleanValue: false },
                reopenCount: { integerValue: '0' }
              }
            },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'requestedAt', setToServerValue: 'REQUEST_TIME' }
            ],
            currentDocument: { exists: false }
          }]
        })
      });
      assert.strictEqual(res.status, 200, `Expected 200 OK, got ${res.status}`);
    });

    await test("4.3 Duplicate update/delete on pending request by requester is DENIED", async () => {
      const updateRes = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            update: {
              name: `projects/${PROJECT_ID}/databases/(default)/documents/accessRequests/${unauthReqId}`,
              fields: {
                uid: { stringValue: unauthUserUid },
                name: { stringValue: 'Pending User' },
                displayName: { stringValue: 'Pending User' },
                email: { stringValue: unauthUserEmail },
                emailLower: { stringValue: unauthUserEmail },
                status: { stringValue: 'pending' },
                notificationSent: { booleanValue: false },
                reopenCount: { integerValue: '1' }
              }
            },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'requestedAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'reopenedAt', setToServerValue: 'REQUEST_TIME' }
            ],
            currentDocument: { exists: true }
          }]
        })
      });
      assert.strictEqual(updateRes.status, 403);

      const delRes = await fetch(`${baseUrl}/accessRequests/${unauthReqId}`, {
        method: 'DELETE',
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(delRes.status, 403);
    });

    await test("4.4 Historical rejected request (hodp21@gmail.com) CAN be reopened to pending with reopenCount+1 and never auto-approved", async () => {
      // Confirm rejected hodp21 cannot access workspace
      const wsBefore = await fetch(`${baseUrl}/users/${hodUid}/appData/current`, {
        headers: { 'Authorization': hodToken }
      });
      assert.strictEqual(wsBefore.status, 403);

      // Reopen rejected -> pending
      const reopenRes = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Authorization': hodToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            update: {
              name: `projects/${PROJECT_ID}/databases/(default)/documents/accessRequests/${hodReqId}`,
              fields: {
                uid: { stringValue: hodUid },
                name: { stringValue: 'הוד פאר' },
                displayName: { stringValue: 'Hod Peer' },
                email: { stringValue: hodEmail },
                emailLower: { stringValue: hodEmail },
                status: { stringValue: 'pending' },
                notificationSent: { booleanValue: false },
                reopenCount: { integerValue: '3' },
                createdAt: { timestampValue: '2026-08-30T10:44:58.704Z' }
              }
            },
            updateTransforms: [
              { fieldPath: 'requestedAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'reopenedAt', setToServerValue: 'REQUEST_TIME' }
            ],
            currentDocument: { exists: true }
          }]
        })
      });
      assert.strictEqual(reopenRes.status, 200, `Expected 200 for rejected->pending reopen, got ${reopenRes.status}`);

      // Still pending -> MUST NOT access workspace
      const wsPending = await fetch(`${baseUrl}/users/${hodUid}/appData/current`, {
        headers: { 'Authorization': hodToken }
      });
      assert.strictEqual(wsPending.status, 403);
    });

    await test("4.4b Recently rejected request (< 24h ago) CANNOT be reopened to pending (403 server cooldown)", async () => {
      const recentUid = 'recentRejectedUid';
      const recentEmail = 'recent.rejected@example.com';
      const recentReqId = reqIdForEmail(recentEmail);
      const recentToken = createEmulatorToken(recentUid, recentEmail, true);
      const twoHoursAgoIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

      const seedRecent = await fetch(`${baseUrl}/accessRequests/${recentReqId}`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            email: { stringValue: recentEmail },
            emailLower: { stringValue: recentEmail },
            name: { stringValue: 'Recent Rejected' },
            status: { stringValue: 'rejected' },
            reopenCount: { integerValue: '1' },
            notificationSent: { booleanValue: true },
            processedAt: { timestampValue: twoHoursAgoIso },
            createdAt: { timestampValue: '2026-08-30T10:44:58.704Z' }
          }
        })
      });
      assert.strictEqual(seedRecent.status, 200);

      const reopenTooSoonRes = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Authorization': recentToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            update: {
              name: `projects/${PROJECT_ID}/databases/(default)/documents/accessRequests/${recentReqId}`,
              fields: {
                uid: { stringValue: recentUid },
                name: { stringValue: 'Recent Rejected' },
                displayName: { stringValue: 'Recent Rejected' },
                email: { stringValue: recentEmail },
                emailLower: { stringValue: recentEmail },
                status: { stringValue: 'pending' },
                notificationSent: { booleanValue: false },
                reopenCount: { integerValue: '2' },
                createdAt: { timestampValue: '2026-08-30T10:44:58.704Z' }
              }
            },
            updateTransforms: [
              { fieldPath: 'requestedAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'reopenedAt', setToServerValue: 'REQUEST_TIME' }
            ],
            currentDocument: { exists: true }
          }]
        })
      });
      assert.strictEqual(reopenTooSoonRes.status, 403, 'Reopen < 24h after processedAt must be denied with 403');
    });

    await test("4.4c Self-escalation during accessRequest create (status=approved) is DENIED", async () => {
      const attackerUid = 'attackerUid999';
      const attackerEmail = 'attacker.selfapprove@example.com';
      const attackerReqId = reqIdForEmail(attackerEmail);
      const attackerToken = createEmulatorToken(attackerUid, attackerEmail, true);

      const res = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Authorization': attackerToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            update: {
              name: `projects/${PROJECT_ID}/databases/(default)/documents/accessRequests/${attackerReqId}`,
              fields: {
                uid: { stringValue: attackerUid },
                name: { stringValue: 'Attacker' },
                displayName: { stringValue: 'Attacker' },
                email: { stringValue: attackerEmail },
                emailLower: { stringValue: attackerEmail },
                status: { stringValue: 'approved' },
                notificationSent: { booleanValue: true },
                reopenCount: { integerValue: '0' }
              }
            },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'requestedAt', setToServerValue: 'REQUEST_TIME' }
            ],
            currentDocument: { exists: false }
          }]
        })
      });
      assert.strictEqual(res.status, 403);
    });

    await test("4.5 Unverified email user CANNOT submit access request", async () => {
      const unvReqId = reqIdForEmail(unverifiedEmail);
      const res = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Authorization': unverifiedToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            update: {
              name: `projects/${PROJECT_ID}/databases/(default)/documents/accessRequests/${unvReqId}`,
              fields: {
                uid: { stringValue: unverifiedUid },
                name: { stringValue: 'Unverified' },
                displayName: { stringValue: 'Unverified' },
                email: { stringValue: unverifiedEmail },
                emailLower: { stringValue: unverifiedEmail },
                status: { stringValue: 'pending' },
                notificationSent: { booleanValue: false },
                reopenCount: { integerValue: '0' }
              }
            },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'requestedAt', setToServerValue: 'REQUEST_TIME' }
            ],
            currentDocument: { exists: false }
          }]
        })
      });
      assert.strictEqual(res.status, 403);
    });

    await test("4.6 Non-admin CANNOT list accessRequests, read other users' requests, or write allowedUsers", async () => {
      const listReq = await fetch(`${baseUrl}/accessRequests`, {
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(listReq.status, 403);

      const readOtherReq = await fetch(`${baseUrl}/accessRequests/${bobReqId}`, {
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(readOtherReq.status, 403);

      const selfAllow = await fetch(`${baseUrl}/allowedUsers/${unauthUserEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { approved: { booleanValue: true } } })
      });
      assert.strictEqual(selfAllow.status, 403);
    });

    await test("4.7 Bootstrap admin CAN approve pending req_<sha256> request, granting workspace access afterward", async () => {
      const approveRes = await fetch(`${baseUrl}/accessRequests/${unauthReqId}?updateMask.fieldPaths=status`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { status: { stringValue: 'approved' } } })
      });
      assert.strictEqual(approveRes.status, 200);

      const wsRes = await fetch(`${baseUrl}/users/${unauthUserUid}/appData/current`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { initialized: { booleanValue: true } } })
      });
      assert.strictEqual(wsRes.status, 200);
    });

    await test("4.8 Access revocation in EITHER allowedUsers OR accessRequests immediately blocks workspace access and self-reopen", async () => {
      await fetch(`${baseUrl}/allowedUsers/${unauthUserEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { approved: { booleanValue: true } } })
      });

      await fetch(`${baseUrl}/allowedUsers/${unauthUserEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { approved: { booleanValue: false } } })
      });
      const deniedByAllowlist = await fetch(`${baseUrl}/users/${unauthUserUid}/appData/current`, {
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(deniedByAllowlist.status, 403);

      await fetch(`${baseUrl}/allowedUsers/${unauthUserEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { approved: { booleanValue: true } } })
      });
      await fetch(`${baseUrl}/accessRequests/${unauthReqId}?updateMask.fieldPaths=status`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { status: { stringValue: 'revoked' } } })
      });
      const deniedByRequest = await fetch(`${baseUrl}/users/${unauthUserUid}/appData/current`, {
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(deniedByRequest.status, 403);

      // Revoked user CANNOT self-reopen
      const reopenRevoked = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            update: {
              name: `projects/${PROJECT_ID}/databases/(default)/documents/accessRequests/${unauthReqId}`,
              fields: {
                uid: { stringValue: unauthUserUid },
                name: { stringValue: 'Pending User' },
                displayName: { stringValue: 'Pending User' },
                email: { stringValue: unauthUserEmail },
                emailLower: { stringValue: unauthUserEmail },
                status: { stringValue: 'pending' },
                notificationSent: { booleanValue: false },
                reopenCount: { integerValue: '1' }
              }
            },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'requestedAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'reopenedAt', setToServerValue: 'REQUEST_TIME' }
            ],
            currentDocument: { exists: true }
          }]
        })
      });
      assert.strictEqual(reopenRevoked.status, 403);
    });

    await test("4.9 Preserved legacy account arad01245@gmail.com retains own workspace access without admin privileges, and publicSchedules stays denied", async () => {
      const aradUid = 'n3gkhyMMluWgfWnftAjwKlIodx83';
      const aradEmail = 'arad01245@gmail.com';
      const aradToken = createEmulatorToken(aradUid, aradEmail, true);

      const ownWrite = await fetch(`${baseUrl}/users/${aradUid}/appData/current`, {
        method: 'PATCH',
        headers: { 'Authorization': aradToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { ok: { booleanValue: true } } })
      });
      assert.strictEqual(ownWrite.status, 200);

      const foreignRead = await fetch(`${baseUrl}/users/${aliceUid}/appData/current`, {
        headers: { 'Authorization': aradToken }
      });
      assert.strictEqual(foreignRead.status, 403);

      const listRequests = await fetch(`${baseUrl}/accessRequests`, {
        headers: { 'Authorization': aradToken }
      });
      assert.strictEqual(listRequests.status, 403);

      const pubSchedUnauth = await fetch(`${baseUrl}/publicSchedules/WEK8SQQy81`);
      assert.strictEqual(pubSchedUnauth.status, 403);
      const pubSchedAuth = await fetch(`${baseUrl}/publicSchedules/WEK8SQQy81`, {
        headers: { 'Authorization': aradToken }
      });
      assert.strictEqual(pubSchedAuth.status, 403);
    });

    await test("4.10 Unapproved & non-admin users CANNOT read/write bootstrap ADMIN workspace or self-escalate via accessRequests PATCH", async () => {
      const randUid = 'unapprovedRandomUid';
      const randEmail = 'random.unapproved@example.com';
      const randToken = createEmulatorToken(randUid, randEmail, true);
      const aradToken = createEmulatorToken('n3gkhyMMluWgfWnftAjwKlIodx83', 'arad01245@gmail.com', true);

      // Unapproved user cannot read/write private workspace paths, and cannot list or write employeeSchedules
      for (const path of [`users/${randUid}/appData/current`, `users/${randUid}/officialSchedules/latest`]) {
        const r = await fetch(`${baseUrl}/${path}`, { headers: { 'Authorization': randToken } });
        assert.strictEqual(r.status, 403, `Expected 403 reading ${path}`);
        const w = await fetch(`${baseUrl}/${path}`, {
          method: 'PATCH',
          headers: { 'Authorization': randToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: { hack: { booleanValue: true } } })
        });
        assert.strictEqual(w.status, 403, `Expected 403 writing ${path}`);
      }
      const listSched = await fetch(`${baseUrl}/users/${randUid}/employeeSchedules`, { headers: { 'Authorization': randToken } });
      assert.strictEqual(listSched.status, 403, 'Expected 403 listing employeeSchedules');
      const writeSched = await fetch(`${baseUrl}/users/${randUid}/employeeSchedules/s1`, {
        method: 'PATCH',
        headers: { 'Authorization': randToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { hack: { booleanValue: true } } })
      });
      assert.strictEqual(writeSched.status, 403, 'Expected 403 writing employeeSchedules');

      // Legacy approved user (arad01245) CANNOT read or overwrite bootstrap ADMIN workspace
      const adminReadByArad = await fetch(`${baseUrl}/users/bootstrapAdminUid/appData/current`, {
        headers: { 'Authorization': aradToken }
      });
      assert.strictEqual(adminReadByArad.status, 403);

      const adminWriteByArad = await fetch(`${baseUrl}/users/bootstrapAdminUid/officialSchedules/latest`, {
        method: 'PATCH',
        headers: { 'Authorization': aradToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { tampered: { booleanValue: true } } })
      });
      assert.strictEqual(adminWriteByArad.status, 403);

      // Authenticated non-admin cannot forge allowedUsers or approve anyone else
      const aradWriteAllowlist = await fetch(`${baseUrl}/allowedUsers/${randEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': aradToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { approved: { booleanValue: true } } })
      });
      assert.strictEqual(aradWriteAllowlist.status, 403);
    });

  } finally {
    console.log("\nStopping Firestore Emulator...");
    emulatorProcess.kill();
  }

  console.log("\n=================================================");
  console.log(`Official Emulator Results: ${passed} Passed, ${failed} Failed`);
  console.log("=================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runEmulatorTests().catch(err => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
