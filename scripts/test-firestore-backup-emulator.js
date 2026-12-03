/**
 * Backup / restore drill for scripts/firestore-backup.js against the LOCAL Firestore emulator only.
 *
 * Synthetic data shaped like the app's collections (Hebrew text, nested maps, arrays, timestamps, nulls,
 * a large string, documents whose parent exists only through subcollections). Every child process runs
 * with a network blocker: any request to a host other than 127.0.0.1 fails, so even a broken guard could
 * never reach production. Backup files go to a temporary folder outside the project and are deleted.
 */
"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const TOOL = path.join(__dirname, "firestore-backup.js");
const PORT = 8092;
const EMULATOR_JAR = path.join(os.homedir(), ".cache", "firebase", "emulators", "cloud-firestore-emulator-v1.19.8.jar");
const BASE = `http://127.0.0.1:${PORT}/v1/projects/shift-arranger/databases/(default)/documents`;
const OWNER = { Authorization: "Bearer owner", "Content-Type": "application/json" };

function findJava() {
  const jreDir = path.join(os.homedir(), ".jre");
  if (fs.existsSync(jreDir)) {
    const found = fs.readdirSync(jreDir, { recursive: true }).find(file => String(file).endsWith("java.exe") || String(file).endsWith(path.join("bin", "java")));
    if (found) return path.join(jreDir, found);
  }
  return "java";
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "shift-arranger-backup-drill-"));
const blocker = path.join(work, "block-network.js");
fs.writeFileSync(blocker, `
const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const host = new URL(String(url)).hostname;
  if (host !== "127.0.0.1") return Promise.reject(new Error("NETWORK-BLOCKED-IN-TEST " + host));
  return realFetch(url, options);
};`);

function tool(args, env = {}) {
  const run = spawnSync(process.execPath, ["--require", blocker, TOOL, ...args], {
    cwd: work, encoding: "utf8", env: { ...process.env, FIRESTORE_TOKEN: "", FIRESTORE_EMULATOR_PORT: String(PORT), ...env }
  });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

async function rest(method, url, body) {
  const res = await fetch(url, { method, headers: OWNER, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
  return res;
}
const wipe = () => rest("DELETE", `http://127.0.0.1:${PORT}/emulator/v1/projects/shift-arranger/databases/(default)/documents`);
const put = (docPath, fields) => rest("PATCH", `${BASE}/${docPath}`, { fields });

async function seed() {
  const s = v => ({ stringValue: v }), i = v => ({ integerValue: String(v) }), b = v => ({ booleanValue: v });
  const t = v => ({ timestampValue: v }), n = { nullValue: null }, d = v => ({ doubleValue: v });
  const arr = (...values) => ({ arrayValue: { values } }), map = fields => ({ mapValue: { fields } });
  for (const email of ["alice.manager@example.com", "bob.manager@example.com"]) await put(`allowedUsers/${email}`, { approved: b(true) });
  await put(`accessRequests/req_${"0".repeat(63)}1`, { email: s("pending.user@example.com"), status: s("pending"), createdAt: t("2026-11-01T10:00:00Z") });
  for (const [uid, count] of [["drillAlice01", 7], ["drillBob02", 3]]) {
    const workers = Array.from({ length: count }, (_, k) => map({ name: s(`עובד ${k + 1}`), min: i(1), max: i(3), onlyNight2: b(k === 2), ratio: d(0.5 + k / 10) }));
    await put(`users/${uid}/appData/current`, {
      workers: arr(...workers), oneTimeRules: s("עובד 1 לא יכול יום שלישי 3.11\nשורה שנייה"), plainResult: s("x".repeat(20000)),
      saveRevision: i(12), saveId: s("abc123"), updatedAt: t("2026-12-01T08:30:15.123456Z"), emptyField: n,
      scheduleSnapshot: map({ version: i(1), assignments: arr(map({ iso: s("2026-11-01"), slot1: s("עובד 1"), slot2: n })), warnings: arr(s("אזהרה ⚠")), inputWarnings: arr() })
    });
    await put(`users/${uid}/appData/calendarRevisions`, { version: i(1), links: map({ l1: map({ dates: arr(s("2026-11-01")) }) }) });
    await put(`users/${uid}/officialSchedules/2026-11-01_2026-11-14`, { status: s("active") });
    for (let k = 0; k < 5; k++) {
      await put(`users/${uid}/employeeSchedules/link${uid}${k}abcdefgh`, { version: i(1), ownerUid: s(uid), payload: s(`{"v":2,"k":${k}}`), calendarRevision: i(k + 1), supersededDates: arr() });
    }
  }
  await put("employeeSchedules/legacyDocXYZ12345", { payload: s('{"v":2,"legacy":true}') });
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const file = path.join(work, "backup.json");

test("G1. Production is refused without --i-understand-production (before any network request)", async () => {
  const run = tool(["verify", "--file", file, "--base", "production"], { FIRESTORE_TOKEN: "dummy-token" });
  assert.equal(run.code, 1);
  assert.match(run.out, /requires --i-understand-production/);
  assert.doesNotMatch(run.out, /NETWORK-BLOCKED/);
});

test("G2. Production without a real token is refused; the token is never printed", async () => {
  const none = tool(["backup", "--out", file, "--base", "production", "--i-understand-production"]);
  assert.equal(none.code, 1);
  assert.match(none.out, /FIRESTORE_TOKEN/);
  const bad = tool(["backup", "--out", file, "--base", "production", "--i-understand-production"], { FIRESTORE_TOKEN: "owner" });
  assert.equal(bad.code, 1);
});

test("G3. A backup file inside the project folder is refused (keeps employee data out of Git and Hosting)", async () => {
  for (const target of [path.join(ROOT, "backup.json"), path.join(ROOT, "docs", "backup.json"), path.join(ROOT, "scripts", "x.json")]) {
    const run = tool(["backup", "--out", target]);
    assert.equal(run.code, 1, target);
    assert.match(run.out, /OUTSIDE the project folder/);
    assert.ok(!fs.existsSync(target), `${target} not created`);
  }
});

test("D1. Backup (with paging) captures every document; verify reports IDENTICAL", async () => {
  await wipe();
  await seed();
  const run = tool(["backup", "--out", file, "--page-size", "2"]);
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /backup: 20 documents/);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(data.counts, { accessRequests: 1, allowedUsers: 2, employeeSchedules: 1, users: 16 });
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /Bearer|owner"/, "no token in the backup file");
  const verify = tool(["verify", "--file", file]);
  assert.equal(verify.code, 0, verify.out);
  assert.match(verify.out, /IDENTICAL/);
});

test("G4. An existing backup file is never overwritten", async () => {
  const before = fs.readFileSync(file, "utf8");
  const run = tool(["backup", "--out", file]);
  assert.equal(run.code, 1);
  assert.match(run.out, /refusing to overwrite/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("D2. After the database is wiped: verify reports the loss; a dry run writes nothing", async () => {
  await wipe();
  const verify = tool(["verify", "--file", file]);
  assert.equal(verify.code, 3);
  assert.match(verify.out, /missing in live: 20/);
  const dry = tool(["restore", "--file", file, "--mode", "missing", "--dry-run"]);
  assert.equal(dry.code, 0, dry.out);
  assert.match(tool(["verify", "--file", file]).out, /missing in live: 20/);
});

test("D3. Restore ('missing') brings back every document exactly", async () => {
  const run = tool(["restore", "--file", file, "--mode", "missing"]);
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /written: 20, kept existing \(not overwritten\): 0, failed: 0/);
  const verify = tool(["verify", "--file", file]);
  assert.equal(verify.code, 0, verify.out);
  assert.match(verify.out, /IDENTICAL/);
});

test("D4. 'missing' never overwrites a newer change; 'overwrite' restores the backup exactly", async () => {
  await rest("PATCH", `${BASE}/users/drillAlice01/appData/current?updateMask.fieldPaths=oneTimeRules`, { fields: { oneTimeRules: { stringValue: "newer change" } } });
  const missing = tool(["restore", "--file", file, "--mode", "missing"]);
  assert.match(missing.out, /written: 0, kept existing \(not overwritten\): 20/);
  const verify = tool(["verify", "--file", file]);
  assert.match(verify.out, /different users\/drillAlice01\/appData\/current/);
  const overwrite = tool(["restore", "--file", file, "--mode", "overwrite"]);
  assert.equal(overwrite.code, 0, overwrite.out);
  assert.match(tool(["verify", "--file", file]).out, /IDENTICAL/);
});

test("G5. A damaged or edited backup file is refused", async () => {
  const bad = path.join(work, "damaged.json");
  fs.writeFileSync(bad, fs.readFileSync(file, "utf8").replace("drillAlice01", "drillAlice99"));
  const run = tool(["restore", "--file", bad, "--mode", "overwrite"]);
  assert.equal(run.code, 1);
  assert.match(run.out, /checksum mismatch/);
});

test("G6. Overwriting production requires --confirm-overwrite (refused before any network request)", async () => {
  const run = tool(["restore", "--file", file, "--mode", "overwrite", "--base", "production", "--i-understand-production"], { FIRESTORE_TOKEN: "dummy-token" });
  assert.equal(run.code, 1);
  assert.match(run.out, /requires --confirm-overwrite/);
  assert.doesNotMatch(run.out, /NETWORK-BLOCKED/);
});

test("G7. The network blocker works: a production read with a dummy token never leaves this computer", async () => {
  const run = tool(["verify", "--file", file, "--base", "production", "--i-understand-production"], { FIRESTORE_TOKEN: "dummy-token" });
  assert.equal(run.code, 1);
  assert.match(run.out, /NETWORK-BLOCKED-IN-TEST firestore\.googleapis\.com/);
  assert.doesNotMatch(run.out, /dummy-token/, "token never printed");
});

(async () => {
  if (!fs.existsSync(EMULATOR_JAR)) {
    console.error(`Firestore emulator not found at ${EMULATOR_JAR}`);
    process.exit(1);
  }
  const emulator = spawn(findJava(), ["-jar", EMULATOR_JAR, "--host", "127.0.0.1", "--port", String(PORT),
    "--rules", path.join(ROOT, "firestore.rules")], { stdio: "ignore" });
  let passed = 0, failed = 0;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60 && !ready; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      try { await fetch(`http://127.0.0.1:${PORT}/`); ready = true; } catch (error) { /* not yet */ }
    }
    if (!ready) throw new Error("Firestore emulator did not start");
    for (const { name, fn } of tests) {
      try { await fn(); passed++; console.log(`[PASS] ${name}`); }
      catch (error) { failed++; console.log(`[FAIL] ${name}\n    ${error.stack || error}`); }
    }
  } finally {
    emulator.kill();
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log(`\nBackup drill: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
