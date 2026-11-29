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
 * 5. Legacy root collection: Single document get ALLOWED, collection list and client writes DENIED.
 * 6. Access requests & allowlist: Unauthorized verified users can create a single pending request for themselves only;
 *    duplicate/self-approved requests, updates, deletes, and cross-user reads are DENIED.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const EMULATOR_PORT = 8088;
const PROJECT_ID = 'shift-arranger';
const EMULATOR_JAR = 'C:\\Users\\hodp2\\.cache\\firebase\\emulators\\cloud-firestore-emulator-v1.19.8.jar';
const RULES_PATH = path.resolve(__dirname, '../firestore.rules');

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
    const unauthUserUid = 'unauthUser789';
    const unauthUserEmail = 'pending.user@example.com';
    const unverifiedUid = 'unverifiedUser000';
    const unverifiedEmail = 'unverified@example.com';

    const aliceToken = createEmulatorToken(aliceUid, aliceEmail, true);
    const bobToken = createEmulatorToken(bobUid, bobEmail, true);
    const unauthUserToken = createEmulatorToken(unauthUserUid, unauthUserEmail, true);
    const unverifiedToken = createEmulatorToken(unverifiedUid, unverifiedEmail, false);

    console.log("Setting up allowlist and test documents...");

    // Seed allowlist via bootstrap admin:
    // - Alice via allowedUsers/{emailLower}
    // - Bob via accessRequests/{emailLower} with status='approved'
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
    assert.strictEqual(allowAliceRes.status, 200, `Setup Alice allowlist failed: ${allowAliceRes.status}`);

    const approveBobRes = await fetch(`${baseUrl}/accessRequests/${bobEmail}`, {
      method: 'PATCH',
      headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          uid: { stringValue: bobUid },
          email: { stringValue: bobEmail },
          emailLower: { stringValue: bobEmail },
          displayName: { stringValue: 'Bob Manager' },
          status: { stringValue: 'approved' }
        }
      })
    });
    assert.strictEqual(approveBobRes.status, 200, `Setup Bob approval failed: ${approveBobRes.status}`);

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
    assert.strictEqual(createPubRes.status, 200, `Setup Alice published schedule failed: ${createPubRes.status}`);

    // 2. Create private manager appData under Alice and Bob
    await fetch(`${baseUrl}/users/${aliceUid}/appData/current`, {
      method: 'PATCH',
      headers: { 'Authorization': aliceToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: { draftSchedule: { stringValue: 'private manager data' } }
      })
    });

    await fetch(`${baseUrl}/users/${bobUid}/appData/current`, {
      method: 'PATCH',
      headers: { 'Authorization': bobToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: { draftSchedule: { stringValue: 'bob private data' } }
      })
    });

    // 3. Create private official schedule under Alice
    await fetch(`${baseUrl}/users/${aliceUid}/officialSchedules/period_2026_03`, {
      method: 'PATCH',
      headers: { 'Authorization': aliceToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: { officialRecord: { stringValue: 'private fairness data' } }
      })
    });

    // 4. Create legacy root employee schedule using emulator owner bypass
    const legacySeedRes = await fetch(`${baseUrl}/employeeSchedules/legacyDocXYZ`, {
      method: 'PATCH',
      headers: { 'Authorization': 'Bearer owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: { payload: { stringValue: '{"v":2,"legacy":true}' } }
      })
    });
    assert.strictEqual(legacySeedRes.status, 200, `Setup legacy schedule failed: ${legacySeedRes.status}`);

    console.log("Setup complete. Running live security tests against emulator...\n");

    // =========================================================
    // Group 1: Employee Schedule Access & Enumeration Prevention
    // =========================================================
    console.log("--- Group 1: Employee Schedule Access & Enumeration Prevention ---");

    await test("1.1 Unauthenticated employee can GET specific published schedule by document ID", async () => {
      const res = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules/schedDocABC`);
      assert.strictEqual(res.status, 200, `Expected 200 OK, got ${res.status}`);
      const data = await res.json();
      assert(data.fields?.payload?.stringValue, "Must return payload field");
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
      assert.strictEqual(createRes.status, 200, `Expected 200 for create, got ${createRes.status}`);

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
      assert.strictEqual(updateRes.status, 200, `Expected 200 for update, got ${updateRes.status}`);

      const deleteRes = await fetch(`${baseUrl}/users/${aliceUid}/employeeSchedules/schedOwnedNew`, {
        method: 'DELETE',
        headers: { 'Authorization': aliceToken }
      });
      assert.strictEqual(deleteRes.status, 200, `Expected 200 for delete, got ${deleteRes.status}`);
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

    await test("2.4 Approved manager (accessRequests status='approved') CAN read their own private appData", async () => {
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
      assert.strictEqual(writeRes.status, 403, `Expected 403 for unauthorized write, got ${writeRes.status}`);

      const readRes = await fetch(`${baseUrl}/users/${unauthUserUid}/appData/current`, {
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(readRes.status, 403, `Expected 403 for unauthorized read, got ${readRes.status}`);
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
      assert(data.fields?.payload?.stringValue, "Must return payload field");
    });

    await test("3.2 Unauthenticated user CANNOT LIST legacy root employeeSchedules collection", async () => {
      const res = await fetch(`${baseUrl}/employeeSchedules`);
      assert.strictEqual(res.status, 403);
    });

    await test("3.3 Client writes to legacy root employeeSchedules are DENIED (even for authenticated/approved users)", async () => {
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
    // Group 4: Access Requests & Allowlist Rules
    // =========================================================
    console.log("\n--- Group 4: Access Request & Allowlist Security ---");

    await test("4.1 Unauthorized verified user CANNOT create request with status='approved' (no auto-approve)", async () => {
      const res = await fetch(`${baseUrl}/accessRequests/${unauthUserEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            uid: { stringValue: unauthUserUid },
            email: { stringValue: unauthUserEmail },
            emailLower: { stringValue: unauthUserEmail },
            displayName: { stringValue: 'Pending User' },
            status: { stringValue: 'approved' },
            requestedAt: { stringValue: '2026-11-29T09:00:00Z' }
          }
        })
      });
      assert.strictEqual(res.status, 403);
    });

    await test("4.2 Unauthorized verified user CAN create a single pending access request for their own email", async () => {
      const res = await fetch(`${baseUrl}/accessRequests/${unauthUserEmail}?currentDocument.exists=false`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            uid: { stringValue: unauthUserUid },
            email: { stringValue: unauthUserEmail },
            emailLower: { stringValue: unauthUserEmail },
            displayName: { stringValue: 'Pending User' },
            status: { stringValue: 'pending' },
            requestedAt: { stringValue: '2026-11-29T09:00:00Z' }
          }
        })
      });
      assert.strictEqual(res.status, 200, `Expected 200 OK, got ${res.status}`);
    });

    await test("4.3 Duplicate / update / delete of existing access request by requester is DENIED", async () => {
      const updateRes = await fetch(`${baseUrl}/accessRequests/${unauthUserEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            uid: { stringValue: unauthUserUid },
            email: { stringValue: unauthUserEmail },
            emailLower: { stringValue: unauthUserEmail },
            displayName: { stringValue: 'Pending User' },
            status: { stringValue: 'pending' },
            requestedAt: { stringValue: '2026-11-29T09:05:00Z' }
          }
        })
      });
      assert.strictEqual(updateRes.status, 403);

      const delRes = await fetch(`${baseUrl}/accessRequests/${unauthUserEmail}`, {
        method: 'DELETE',
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(delRes.status, 403);
    });

    await test("4.4 Unverified email user CANNOT submit access request", async () => {
      const res = await fetch(`${baseUrl}/accessRequests/${unverifiedEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': unverifiedToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            uid: { stringValue: unverifiedUid },
            email: { stringValue: unverifiedEmail },
            emailLower: { stringValue: unverifiedEmail },
            displayName: { stringValue: 'Unverified' },
            status: { stringValue: 'pending' },
            requestedAt: { stringValue: '2026-11-29T09:00:00Z' }
          }
        })
      });
      assert.strictEqual(res.status, 403);
    });

    await test("4.5 Non-admin CANNOT list accessRequests, read other users' requests, or write allowedUsers", async () => {
      const listReq = await fetch(`${baseUrl}/accessRequests`, {
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(listReq.status, 403);

      const readOtherReq = await fetch(`${baseUrl}/accessRequests/${bobEmail}`, {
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

    await test("4.6 Bootstrap admin CAN approve pending request in Firestore, granting workspace access afterward", async () => {
      const approveRes = await fetch(`${baseUrl}/accessRequests/${unauthUserEmail}?updateMask.fieldPaths=status`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: { status: { stringValue: 'approved' } }
        })
      });
      assert.strictEqual(approveRes.status, 200, `Expected 200 for admin approval, got ${approveRes.status}`);

      const wsRes = await fetch(`${baseUrl}/users/${unauthUserUid}/appData/current`, {
        method: 'PATCH',
        headers: { 'Authorization': unauthUserToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { initialized: { booleanValue: true } } })
      });
      assert.strictEqual(wsRes.status, 200, `Expected 200 after admin approval, got ${wsRes.status}`);
    });

    await test("4.7 Access revocation in EITHER allowedUsers OR accessRequests immediately blocks workspace access", async () => {
      // Seed allowedUsers=true while accessRequests is 'approved'
      await fetch(`${baseUrl}/allowedUsers/${unauthUserEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { approved: { booleanValue: true } } })
      });

      // Revoke in allowedUsers -> must deny even though accessRequests.status == 'approved'
      await fetch(`${baseUrl}/allowedUsers/${unauthUserEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { approved: { booleanValue: false } } })
      });
      const deniedByAllowlist = await fetch(`${baseUrl}/users/${unauthUserUid}/appData/current`, {
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(deniedByAllowlist.status, 403, 'Revoking allowedUsers.approved=false must block access');

      // Restore allowedUsers=true, then revoke in accessRequests -> must deny even though allowedUsers.approved == true
      await fetch(`${baseUrl}/allowedUsers/${unauthUserEmail}`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { approved: { booleanValue: true } } })
      });
      await fetch(`${baseUrl}/accessRequests/${unauthUserEmail}?updateMask.fieldPaths=status`, {
        method: 'PATCH',
        headers: { 'Authorization': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { status: { stringValue: 'revoked' } } })
      });
      const deniedByRequest = await fetch(`${baseUrl}/users/${unauthUserUid}/appData/current`, {
        headers: { 'Authorization': unauthUserToken }
      });
      assert.strictEqual(deniedByRequest.status, 403, 'Revoking accessRequests.status=revoked must block access');
    });

    await test("4.8 Preserved legacy account arad01245@gmail.com retains own workspace access without admin privileges, and publicSchedules stays denied", async () => {
      const aradUid = 'n3gkhyMMluWgfWnftAjwKlIodx83';
      const aradEmail = 'arad01245@gmail.com';
      const aradToken = createEmulatorToken(aradUid, aradEmail, true);

      const ownWrite = await fetch(`${baseUrl}/users/${aradUid}/appData/current`, {
        method: 'PATCH',
        headers: { 'Authorization': aradToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { ok: { booleanValue: true } } })
      });
      assert.strictEqual(ownWrite.status, 200);

      // Must NOT access Alice's workspace or admin collections
      const foreignRead = await fetch(`${baseUrl}/users/${aliceUid}/appData/current`, {
        headers: { 'Authorization': aradToken }
      });
      assert.strictEqual(foreignRead.status, 403);

      const listRequests = await fetch(`${baseUrl}/accessRequests`, {
        headers: { 'Authorization': aradToken }
      });
      assert.strictEqual(listRequests.status, 403);

      // Historical publicSchedules remains denied for unauthenticated and authenticated clients
      const pubSchedUnauth = await fetch(`${baseUrl}/publicSchedules/WEK8SQQy81`);
      assert.strictEqual(pubSchedUnauth.status, 403);
      const pubSchedAuth = await fetch(`${baseUrl}/publicSchedules/WEK8SQQy81`, {
        headers: { 'Authorization': aradToken }
      });
      assert.strictEqual(pubSchedAuth.status, 403);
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
