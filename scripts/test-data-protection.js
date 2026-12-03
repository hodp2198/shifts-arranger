/**
 * Data-protection tests — Phase 6, part 1 (A–D). Runs the REAL production code from index.html
 * (scheduling-engine harness) and the real firebase.json.
 *
 * Run:  node scripts/test-data-protection.js
 *
 *   A. Firebase Hosting publishes only runtime files (development files, tests, docs, rules hidden),
 *      and every file the pages need is still published.
 *   B. Saving is enabled only after the whole workspace was loaded and applied.
 *   C. When the workspace fails to load, the editing screens are locked (inert) with a message.
 *   D. Official-schedule saving and calendar links are blocked when the data they rely on did not load.
 *   E. Conflict-safe saving (src/saveCoordinator.js): a save writes only if the stored document is still
 *      the version this page loaded or saved — checked by saveRevision, saveId AND updatedAt, so writes by
 *      tabs running older code (no counter) are detected. Retries pass the same check.
 *   F. Unsaved changes are never silently lost: local backups per user, logout with a time limit, account
 *      switching cancels queued saves, the browser warns when closing with unsaved changes.
 *   G. Recovery and account safety: a backup is restored only with consent and only if a fresh server
 *      check shows the cloud unchanged (otherwise it can only be downloaded, with an employee-data
 *      warning); a declined backup is kept for a later login; data saved in the browser by the old
 *      pre-sign-in version is imported only with consent and removed only after the cloud save
 *      succeeded; the logout question claims a backup only if one was written; a load for an account
 *      that is no longer signed in never shows, enables saving for, or saves another account's data.
 *
 * E–F run the real coordinator against a fake Firestore that behaves like the real SDK for what is used
 * here: optimistic transactions (re-run when a read document changed before commit), server timestamps,
 * whole-document setDoc (the legacy write), offline failures and requests that never answer.
 *
 * Synthetic data only. No network: the data services are in-memory fakes.
 *
 * Known issues in OTHER suites (documented here, those files intentionally left unchanged):
 *   PE-6: scripts/test-siwar-manual-flow.js fails at step 1 ("Cannot set properties of null (setting
 *         'value')": the #startDate field is not on the page after the script's local sign-in step). It
 *         fails identically on commit 0ec8401, before Phase 6. The script also depends on a fixed local
 *         Chrome path and writes screenshots to a folder outside this project.
 *   PE-4 (see scripts/test-calendar-sync.js): scripts/test-calendar-xss.js test 4 is timing-dependent and
 *         fails intermittently (it passed on a rerun during Phase 6); unrelated to this phase.
 *
 * Changed expectations in two existing suites (Phase 6 E–F, approved behavior):
 *   - test-local-isolation.js test 3 now loads the workspace before saving (a save without a load is
 *     refused: it would be a blind overwrite).
 *   - test-auth-access-and-session.js test 1 allows exactly one beforeunload handler in index.html — the
 *     approved unsaved-changes warning — and still checks that authentication never relies on it.
 *
 * Limitation (A): Firebase Hosting's ignore matching is reproduced here with gitignore-style rules
 * for the patterns firebase.json uses. What Firebase actually uploads can only be confirmed by a real
 * deploy, which these tests never do.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createEngine, PROJECT_ROOT } = require("./helpers/scheduling-engine-harness.js");

const ROOT = PROJECT_ROOT;
const NAMES = ["אורן", "גלעד", "דנה", "הילה", "זיו", "טל"];
const WORKSPACE_LOAD_FAILED_MESSAGE = "שגיאה בטעינת נתונים — העריכה הושבתה. רענן את הדף כדי לנסות שוב.";
const OFFICIAL_SCHEDULES_LOAD_FAILED_MESSAGE = "טעינת הסידורים הרשמיים נכשלה. רענן את הדף לפני שמירה.";
let fairness = null;
let saving = null;

// ---- A. Hosting ------------------------------------------------------------------------------------
// gitignore-style matching, as Firebase documents for hosting.ignore: a pattern without "/" matches
// the file or folder name at any depth; a pattern with "/" is anchored at the public root.
function globToRegExp(glob) {
  let out = "";
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === "*") {
      if (glob[index + 1] === "*") {
        const slashAfter = glob[index + 2] === "/";
        out += slashAfter ? "(?:.*/)?" : ".*";
        index += slashAfter ? 2 : 1;
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}

function isIgnored(relativePath, patterns) {
  const segments = relativePath.split("/");
  return patterns.some(pattern => {
    const clean = pattern.replace(/^\//, "");
    if (!clean.includes("/")) {
      // Matches any path segment (a file name, or a folder that contains the file).
      const regex = new RegExp(`^${globToRegExp(clean)}$`);
      return segments.some(segment => regex.test(segment));
    }
    const regex = new RegExp(`^${globToRegExp(clean)}(?:/.*)?$`);
    return regex.test(relativePath);
  });
}

function walk(directory, base = directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, base));
    else files.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return files;
}

function hostingConfig() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "firebase.json"), "utf8")).hosting;
}

function deployedFiles(files = walk(ROOT)) {
  const hosting = hostingConfig();
  assert.equal(hosting.public, ".", "public folder");
  return files.filter(file => !isIgnored(file, hosting.ignore)).sort();
}

// Files the pages load: <script src>, <link href>, static and dynamic imports, followed recursively.
function runtimeReferences() {
  const needed = new Set();
  const queue = ["index.html", "employee-calendar.html", "approve-access.html"];
  for (const rewrite of hostingConfig().rewrites || []) queue.push(rewrite.destination.replace(/^\//, ""));
  while (queue.length) {
    const file = queue.shift();
    if (needed.has(file)) continue;
    needed.add(file);
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    const references = [
      ...[...text.matchAll(/<script[^>]+src="([^"]+)"/g)].map(match => match[1]),
      ...[...text.matchAll(/<link[^>]+href="([^"]+)"/g)].map(match => match[1]),
      ...[...text.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map(match => match[1]),
      ...[...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(match => match[1])
    ];
    for (const reference of references) {
      if (/^(https?:)?\/\//.test(reference) || reference.startsWith("data:")) continue;
      const clean = reference.split(/[?#]/)[0];
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), clean)).replace(/^\.\//, "");
      if (/\.(js|css|html)$/.test(resolved)) queue.push(resolved);
    }
  }
  return [...needed].sort();
}

// The explicit list of what may be published. A new file must be added here (or ignored) on purpose.
const PUBLISHABLE = [
  /^(index|employee-calendar|approve-access)\.html$/,
  /^firebase-config\.js$/,
  /^src\/(auth\/)?[A-Za-z]+\.js$/,
  /^styles\/[a-z]+\.css$/,
  /^vendor\/hebcal-core\.min\.js$/,
  /^vendor\/hebcal-core\.LICENSE$/
];

// ---- Harness helpers ---------------------------------------------------------------------------------
function createStore() {
  const docs = new Map();
  const writes = [];
  return {
    docs,
    writes,
    put(uid, data) { docs.set(uid, JSON.stringify(data)); },
    doc(uid) { return docs.has(uid) ? JSON.parse(docs.get(uid)) : null; },
    failLoad: null,
    service: {
      async loadUserAppData(uid) {
        if (this.owner.failLoad) throw this.owner.failLoad;
        return docs.has(uid) ? JSON.parse(docs.get(uid)) : null;
      },
      async saveUserAppData(uid, data, options = {}) {
        writes.push({ uid, immediate: Boolean(options.immediate) });
        docs.set(uid, JSON.stringify(data));
        return { success: true };
      },
      cancelPendingSave() {}
    }
  };
}

function services(store, ctx = {}) {
  store.service.owner = store;
  ctx.alerts = [];
  ctx.officialSaves = [];
  ctx.links = [];
  return {
    userDataService: store.service,
    fairnessService: {
      ...fairness,
      loadOfficialSchedulesDocs: async () => {
        if (ctx.officialLoadError) throw ctx.officialLoadError;
        return JSON.parse(JSON.stringify(ctx.officialDocs || []));
      },
      saveOfficialScheduleDoc: async (uid, record) => { ctx.officialSaves.push(record); return { success: true }; }
    },
    scheduleExport: {
      createScheduleId: () => "schedule-test",
      employeeId: name => `emp-${name}`,
      createEmployeeExportLink: async payload => { ctx.links.push(payload); return "http://localhost/employee-calendar.html?id=test"; }
    },
    calendarLinkUi: { setGeneratedLink({ link, inputEl }) { inputEl.value = link; }, showCopiedStatus() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    confirm: () => true,
    alert: message => ctx.alerts.push(message)
  };
}

// A saved workspace made by the real code: workers, availability and a generated schedule.
async function seededStore() {
  const store = createStore();
  const engine = createEngine({ seed: 3 });
  engine.configure({ startDate: "2026-11-01", weekCount: 2, workers: NAMES.map(name => ({ name, min: 1, max: 3 })) });
  NAMES.forEach(name => engine.submitAllOpenDays(name));
  engine.installServices(services(store)).setSession("u1", true);
  await engine.trigger("buildSchedule");
  store.writes.length = 0;
  return store;
}

function freshEngine(store, ctx = {}) {
  const engine = createEngine({ seed: 9 });
  engine.configure({ startDate: "", weekCount: 1, workers: NAMES.map(name => ({ name, min: 0, max: 0 })) });
  engine.installServices(services(store, ctx));
  engine.setSession("u1", false);
  return engine;
}

// Runs the real sign-in flow (handleAuthTransition) — the fake document gets what that flow touches.
async function signIn(engine, uid = "u1") {
  const doc = engine.sandbox.document;
  const classes = () => {
    const set = new Set();
    return { add: name => set.add(name), remove: (...names) => names.forEach(name => set.delete(name)), contains: name => set.has(name) };
  };
  doc.body = Object.assign(doc.body || {}, { classList: classes(), contains: () => true, appendChild: node => node });
  doc.documentElement = Object.assign(doc.documentElement || {}, { classList: classes() });
  let callback = null;
  engine.sandbox.authService = { onAdminAuthStateChanged(fn) { callback = fn; }, logoutAdmin: async () => {} };
  engine.sandbox.initAuthLifecycle();
  await callback({ uid, email: "manager@example.invalid" });
  return callback;
}

const BROKEN = {
  "a missing employee record": data => ({ ...data, workers: [null, ...data.workers] }),
  "a damaged availability record": data => ({ ...data, workers: data.workers.map((worker, index) => (index ? worker : { ...worker, availability: { submitted: 5 } })) })
};

// ---- Tests -------------------------------------------------------------------------------------------
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test("A1. Hosting publishes exactly the runtime files — no scripts, tests, docs, rules or package files", () => {
  const deployed = deployedFiles();
  const unexpected = deployed.filter(file => !PUBLISHABLE.some(pattern => pattern.test(file)));
  assert.deepEqual(unexpected, [], "every published file is on the explicit list");
  for (const hidden of ["firestore.rules", "GOOGLE_CALENDAR_SETUP.md", "vendor/hebcal-core.package.json", "firebase.json", ".firebaserc",
    "scripts/dev-server.js", "scripts/google-apps-script-backend.js", "scripts/helpers/scheduling-engine-harness.js", "scripts/test-data-protection.js"]) {
    if (fs.existsSync(path.join(ROOT, hidden))) assert.ok(!deployed.includes(hidden), `${hidden} is not published`);
  }
  assert.ok(!deployed.some(file => file.startsWith("scripts/")), "no file under scripts/ is published");
});

test("A2. Every file the three pages load (scripts, styles, imports, rewrites) is still published", () => {
  const deployed = new Set(deployedFiles());
  const needed = runtimeReferences();
  assert.ok(needed.length >= 25, `found the page dependencies (${needed.length})`);
  const missing = needed.filter(file => !deployed.has(file));
  assert.deepEqual(missing, [], "no runtime file is hidden");
  for (const file of ["src/calendarRevisionRegistry.js", "src/firebaseScheduleStore.js", "src/calendarIsolation.js", "firebase-config.js", "vendor/hebcal-core.min.js"]) {
    assert.ok(needed.includes(file), `${file} is detected as a dependency`);
  }
  for (const rewrite of hostingConfig().rewrites) assert.ok(deployed.has(rewrite.destination.replace(/^\//, "")), `${rewrite.source} target published`);
});

test("A3. Files added later are hidden or flagged: dev files, notes, logs and secrets never slip through silently", () => {
  const planted = ["scripts/new-tool.js", "notes.md", "docs/guide.md", "debug.log", "package.json", "package-lock.json",
    "firestore.indexes.json", ".env", "src/.env.local", "node_modules/x/index.js", ".claude/launch.json", "vendor/other.package.json"];
  assert.deepEqual(deployedFiles(planted), [], "all hidden");
  // A file that is neither hidden nor on the list is reported by A1's check.
  const candidates = deployedFiles(["backup.zip", "src/newModule.js"]);
  assert.deepEqual(candidates.filter(file => !PUBLISHABLE.some(pattern => pattern.test(file))), ["backup.zip"]);
});

test("B1. A load that fails part-way never enables saving: the saved document is never overwritten", async () => {
  for (const [label, damage] of Object.entries(BROKEN)) {
    const store = await seededStore();
    store.put("u1", damage(store.doc("u1")));
    const before = store.docs.get("u1");
    const engine = freshEngine(store);
    await assert.rejects(engine.sandbox.loadUserWorkspace("u1"), undefined, label);
    assert.equal(engine.session().hydrated, false, `${label}: saving stays disabled`);
    engine.sandbox.saveState(true);
    engine.sandbox.saveState(false);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(store.writes.length, 0, `${label}: nothing written`);
    assert.equal(store.docs.get("u1"), before, `${label}: document unchanged`);
  }
});

test("B2. A normal load writes nothing while loading and enables saving only at the end", async () => {
  const store = await seededStore();
  const engine = freshEngine(store);
  const seen = [];
  const original = engine.sandbox.restoreSavedSchedule;
  engine.sandbox.restoreSavedSchedule = async (...args) => { seen.push(engine.session().hydrated); return original(...args); };
  await engine.sandbox.loadUserWorkspace("u1");
  assert.equal(store.writes.length, 0, "no save during the load");
  assert.equal(engine.session().hydrated, true);
  engine.sandbox.saveState(true);
  assert.equal(store.writes.length, 1, "saving works after the load");
  const fresh = freshEngine(createStore());
  await fresh.sandbox.loadUserWorkspace("u1");
  assert.equal(fresh.session().hydrated, true, "a new, empty workspace is also enabled");
});

test("C1. Sign-in with a failed load locks editing (inert, no visual change) with the approved message; nothing is written", async () => {
  const store = await seededStore();
  store.failLoad = new Error("simulated network error");
  const before = store.docs.get("u1");
  const engine = freshEngine(store);
  await signIn(engine);
  assert.equal(engine.element("schedulingView").inert, true);
  assert.equal(engine.element("fairnessView").inert, true);
  assert.equal(engine.element("autosaveStatus").textContent, WORKSPACE_LOAD_FAILED_MESSAGE);
  assert.equal(engine.session().hydrated, false);
  engine.sandbox.saveState(true);
  assert.equal(store.writes.length, 0);
  assert.equal(store.docs.get("u1"), before);
});

test("C2. Sign-in with a part-way failure also locks editing; a later successful sign-in unlocks it", async () => {
  const store = await seededStore();
  const good = store.doc("u1");
  store.put("u1", BROKEN["a missing employee record"](good));
  const before = store.docs.get("u1");
  const engine = freshEngine(store);
  await signIn(engine);
  assert.equal(engine.element("schedulingView").inert, true);
  assert.equal(store.docs.get("u1"), before, "document unchanged");
  assert.equal(store.writes.length, 0);

  store.put("u1", good);
  const healthy = freshEngine(store);
  await signIn(healthy);
  assert.equal(healthy.element("schedulingView").inert, false, "unlocked after a successful load");
  assert.equal(healthy.session().hydrated, true);
});

test("D1. Official schedules failed to load: saving an official schedule is blocked with the approved message", async () => {
  const store = await seededStore();
  const ctx = { officialLoadError: new Error("simulated network error") };
  const engine = freshEngine(store, ctx);
  await signIn(engine);
  assert.equal(engine.session().hydrated, true, "the workspace itself loaded");
  assert.equal(engine.element("schedulingView").inert, false, "editing stays available");
  await engine.trigger("buildSchedule");
  await engine.trigger("saveOfficialSchedule");
  assert.deepEqual(ctx.alerts, [OFFICIAL_SCHEDULES_LOAD_FAILED_MESSAGE]);
  assert.equal(ctx.officialSaves.length, 0, "nothing saved");
});

test("D2. Official schedules loaded: saving works and the overlap confirmation is still asked", async () => {
  const store = await seededStore();
  const ctx = { officialDocs: [{ id: "2026-10-25_2026-11-07", startDate: "2026-10-25", endDate: "2026-11-07", status: "active", assignments: [], daysSnapshot: [] }] };
  const engine = freshEngine(store, ctx);
  const confirms = [];
  engine.sandbox.confirm = message => { confirms.push(message); return true; };
  await signIn(engine);
  await engine.trigger("buildSchedule");
  await engine.trigger("saveOfficialSchedule");
  assert.equal(ctx.officialSaves.length, 1);
  assert.ok(confirms.some(message => message.includes("נמצא סידור רשמי קיים החופף")), "overlap warning shown");
});

test("D3. Workspace not loaded: official saving and calendar links are blocked; nothing is written or created", async () => {
  const store = await seededStore();
  const ctx = {};
  const engine = freshEngine(store, ctx);
  await engine.sandbox.loadUserWorkspace("u1");
  // Simulate the state after a failed load with a schedule still on screen (defense in depth).
  engine.setSession("u1", false);
  await engine.trigger("saveOfficialSchedule");
  assert.deepEqual(ctx.alerts, [WORKSPACE_LOAD_FAILED_MESSAGE]);
  await engine.trigger("createCalendarExportLink");
  assert.equal(engine.element("calendarExportStatus").textContent, WORKSPACE_LOAD_FAILED_MESSAGE);
  assert.equal(ctx.officialSaves.length, 0);
  assert.equal(ctx.links.length, 0);
});

// ---- E–F helpers --------------------------------------------------------------------------------------
const SAVE_CONFLICT_MESSAGE = "הנתונים עודכנו בחלון או במכשיר אחר. רענן את הדף כדי להמשיך.";
const LOGOUT_UNSAVED_CONFIRM = "השמירה בענן לא הושלמה. השינויים נשמרו בגיבוי מקומי בדפדפן זה. להתנתק בכל זאת?";
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const quiet = { warn() {} };

function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
    clear: () => map.clear()
  };
}

function workspace(note) {
  return { startDate: "2026-11-01", weekCount: 2, note, workers: NAMES.slice(0, 3).map(name => ({ name, min: 1, max: 3 })) };
}

// Fake Firestore: optimistic transactions like the real SDK (all reads are re-checked at commit; a changed
// document re-runs the transaction; an error thrown inside it aborts without writing).
function createFakeFirestore() {
  const docs = new Map();
  const SERVER_TIME = { serverTimestamp: true };
  let clock = 1000;
  let version = 0;
  const net = { mode: "online", beforeCommit: [], commitGate: null, readbackFails: false, transactionRuns: 0 };
  const stats = { writes: 0 };
  const copy = value => JSON.parse(JSON.stringify(value));
  function put(pathKey, data) {
    clock++;
    const stored = {};
    for (const [key, value] of Object.entries(data)) stored[key] = value === SERVER_TIME ? { seconds: clock, nanoseconds: 0 } : copy(value);
    docs.set(pathKey, { data: stored, version: ++version });
    stats.writes++;
  }
  const snapshot = record => ({ exists: () => Boolean(record), data: () => (record ? copy(record.data) : undefined) });
  async function network() {
    if (net.mode === "offline") throw Object.assign(new Error("Failed to get document because the client is offline."), { code: "unavailable" });
    if (net.mode === "hang") await new Promise(() => {});
  }
  const sdk = {
    doc: (db, ...parts) => ({ path: parts.join("/") }),
    serverTimestamp: () => SERVER_TIME,
    async getDoc(ref) { await network(); return snapshot(docs.get(ref.path)); },
    async getDocFromServer(ref) {
      if (net.readbackFails) throw new Error("offline");
      await network();
      return snapshot(docs.get(ref.path));
    },
    async runTransaction(db, fn) {
      for (let attempt = 0; attempt < 5; attempt++) {
        net.transactionRuns++;
        await network();
        const reads = new Map();
        const writes = [];
        const tx = {
          async get(ref) { const record = docs.get(ref.path); reads.set(ref.path, record ? record.version : 0); return snapshot(record); },
          set(ref, data) { writes.push([ref.path, data]); }
        };
        const result = await fn(tx);
        for (const hook of net.beforeCommit.splice(0)) await hook();
        if (net.commitGate) { const gate = net.commitGate; net.commitGate = null; await gate; }
        if ([...reads].some(([key, seen]) => (docs.get(key)?.version || 0) !== seen)) continue;
        writes.forEach(([key, data]) => put(key, data));
        return result;
      }
      throw new Error("Transaction failed: too much contention.");
    }
  };
  const keyFor = uid => `users/${uid}/appData/current`;
  return {
    sdk,
    net,
    stats,
    doc: uid => (docs.has(keyFor(uid)) ? copy(docs.get(keyFor(uid)).data) : null),
    // Exactly what the code before Phase 6 E did: setDoc of the whole workspace + a server updatedAt.
    legacyWrite(uid, data) { put(keyFor(uid), { ...data, updatedAt: SERVER_TIME }); }
  };
}

function firestoreTab(fs, storage = memoryStorage(), options = {}) {
  return saving.createSaveCoordinator({
    backend: saving.createFirestoreBackend(async () => ({}), async () => fs.sdk),
    backups: saving.createBackupStore(storage),
    commitTimeoutMs: options.commitTimeoutMs ?? 300,
    log: quiet
  });
}

function backupNotes(storage, uid) {
  return saving.createBackupStore(storage).read(uid).map(entry => entry.data.note);
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

// ---- E. Conflict-safe saving --------------------------------------------------------------------------
test("E1. Two tabs: the second tab's save is refused, nothing is overwritten, its changes go to a local backup", async () => {
  const fs = createFakeFirestore();
  fs.legacyWrite("u1", workspace("start"));
  const storageB = memoryStorage();
  const tabA = firestoreTab(fs);
  const tabB = firestoreTab(fs, storageB);
  assert.equal((await tabA.load("u1")).note, "start");
  await tabB.load("u1");
  await tabA.save("u1", workspace("A"), { immediate: true });
  const writes = fs.stats.writes;
  await assert.rejects(tabB.save("u1", workspace("B"), { immediate: true }), { code: "save-conflict" });
  await assert.rejects(tabB.save("u1", workspace("B2"), { immediate: true }), { code: "save-conflict" });
  assert.equal(fs.stats.writes, writes, "the refused tab wrote nothing");
  assert.equal(fs.doc("u1").note, "A");
  assert.equal(tabB.isBlocked(), true);
  assert.equal(tabB.retry(), false, "no automatic retry after a conflict");
  assert.deepEqual(backupNotes(storageB, "u1"), ["B2"], "the newest unsaved changes are kept");
  assert.equal(tabB.hasUnsavedChanges(), true, "the page still reports unsaved changes (close warning)");
});

test("E2. A legacy tab's write over a revisioned document is detected (counter and saveId gone, new updatedAt)", async () => {
  const fs = createFakeFirestore();
  const tab = firestoreTab(fs);
  await tab.load("u1");
  await tab.save("u1", workspace("new-1"), { immediate: true });
  assert.equal(fs.doc("u1").saveRevision, 1);
  fs.legacyWrite("u1", workspace("legacy"));
  await assert.rejects(tab.save("u1", workspace("new-2"), { immediate: true }), { code: "save-conflict" });
  assert.equal(fs.doc("u1").note, "legacy", "the legacy tab's data is not overwritten");
});

test("E3. Legacy write over a document that never had a counter: caught only through updatedAt (the counter alone is not enough)", async () => {
  const fs = createFakeFirestore();
  fs.legacyWrite("u1", workspace("legacy-1"));
  const before = saving.versionOf(fs.doc("u1"));
  const tab = firestoreTab(fs);
  await tab.load("u1");
  fs.legacyWrite("u1", workspace("legacy-2"));
  const after = saving.versionOf(fs.doc("u1"));
  assert.equal(before.revision, after.revision, "the counter did not change");
  assert.equal(before.saveId, after.saveId, "no saveId either");
  assert.notEqual(before.updatedAt, after.updatedAt, "only updatedAt reveals the write");
  await assert.rejects(tab.save("u1", workspace("mine"), { immediate: true }), { code: "save-conflict" });
  assert.equal(fs.doc("u1").note, "legacy-2");
});

test("E4. updatedAt of our own save unreadable: no false conflict, and a later legacy write is still caught by saveId", async () => {
  const fs = createFakeFirestore();
  const tab = firestoreTab(fs);
  await tab.load("u1");
  fs.net.readbackFails = true;
  await tab.save("u1", workspace("one"), { immediate: true });
  assert.equal(tab.snapshot().base.updatedAt, saving.UNKNOWN_TIME);
  await tab.save("u1", workspace("two"), { immediate: true });
  assert.equal(fs.doc("u1").saveRevision, 2, "consecutive saves work");
  fs.legacyWrite("u1", workspace("legacy"));
  await assert.rejects(tab.save("u1", workspace("three"), { immediate: true }), { code: "save-conflict" });
  assert.equal(fs.doc("u1").note, "legacy");
});

test("E5. Concurrent tabs racing inside the transaction: the re-run sees the other write and refuses", async () => {
  const fs = createFakeFirestore();
  const tabA = firestoreTab(fs);
  const tabB = firestoreTab(fs);
  await tabA.load("u1");
  await tabB.load("u1");
  // Tab B commits between tab A's read and tab A's commit.
  fs.net.beforeCommit.push(() => tabB.save("u1", workspace("B"), { immediate: true }));
  const runsBefore = fs.net.transactionRuns;
  await assert.rejects(tabA.save("u1", workspace("A"), { immediate: true }), { code: "save-conflict" });
  assert.ok(fs.net.transactionRuns - runsBefore >= 3, "tab A's transaction was re-run after tab B's commit");
  assert.equal(fs.doc("u1").note, "B");
  assert.equal(fs.doc("u1").saveRevision, 1);
});

test("E6. One tab: rapid edits are combined, the newest data wins, every caller is answered, revisions count up", async () => {
  const fs = createFakeFirestore();
  const tab = firestoreTab(fs);
  await tab.load("u1");
  const results = await Promise.all(["e1", "e2", "e3"].map(note => tab.save("u1", workspace(note), { debounceMs: 20 })));
  assert.equal(fs.stats.writes, 1, "one write for three quick edits");
  assert.equal(fs.doc("u1").note, "e3");
  assert.ok(results.every(result => result.success && result.revision === 1));
  await tab.save("u1", workspace("e4"), { immediate: true });
  await tab.save("u1", workspace("e5"), { immediate: true });
  assert.equal(fs.doc("u1").saveRevision, 3);
  assert.equal(tab.hasUnsavedChanges(), false);
  assert.equal(Object.keys(fs.doc("u1")).includes("note"), true);
  assert.deepEqual(Object.keys(await firestoreTab(fs).load("u1")).filter(key => ["saveRevision", "saveId", "updatedAt"].includes(key)), [],
    "the page never sees the version fields");
});

test("E7. Offline: the save fails, data stays pending and backed up; back online the retry saves it and clears the backup", async () => {
  const fs = createFakeFirestore();
  fs.legacyWrite("u1", workspace("cloud"));
  const storage = memoryStorage();
  const tab = firestoreTab(fs, storage);
  await tab.load("u1");
  fs.net.mode = "offline";
  await assert.rejects(tab.save("u1", workspace("offline-edit"), { immediate: true }), { code: "save-failed" });
  assert.equal(fs.doc("u1").note, "cloud");
  assert.equal(tab.hasUnsavedChanges(), true);
  assert.deepEqual(backupNotes(storage, "u1"), ["offline-edit"]);
  fs.net.mode = "online";
  assert.equal(tab.retry(), true);
  await tick(10);
  assert.equal(fs.doc("u1").note, "offline-edit");
  assert.equal(tab.hasUnsavedChanges(), false);
  assert.deepEqual(backupNotes(storage, "u1"), [], "backup removed once the cloud has the data");
});

test("E8. A retry never overwrites newer data: another tab saved meanwhile, so the retry is refused", async () => {
  const fs = createFakeFirestore();
  const storageA = memoryStorage();
  const tabA = firestoreTab(fs, storageA);
  const tabB = firestoreTab(fs);
  await tabA.load("u1");
  await tabB.load("u1");
  fs.net.mode = "offline";
  await assert.rejects(tabA.save("u1", workspace("A-offline"), { immediate: true }));
  fs.net.mode = "online";
  await tabB.save("u1", workspace("B-newer"), { immediate: true });
  tabA.retry();
  await tick(10);
  assert.equal(fs.doc("u1").note, "B-newer");
  assert.equal(tabA.isBlocked(), true);
  assert.deepEqual(backupNotes(storageA, "u1"), ["A-offline"], "tab A's changes are still kept");
  // The next edit is not a back door either.
  await assert.rejects(tabA.save("u1", workspace("A-later"), { immediate: true }), { code: "save-conflict" });
  assert.equal(fs.doc("u1").note, "B-newer");
});

test("E9. A save that timed out but landed later is recognised as our own (no false conflict)", async () => {
  const fs = createFakeFirestore();
  const tab = firestoreTab(fs, memoryStorage(), { commitTimeoutMs: 30 });
  await tab.load("u1");
  const gate = deferred();
  fs.net.commitGate = gate.promise;
  await assert.rejects(tab.save("u1", workspace("slow"), { immediate: true }), { code: "save-timeout" });
  gate.resolve();
  await tick(10);
  assert.equal(fs.doc("u1").note, "slow", "the slow save landed");
  await tab.save("u1", workspace("next"), { immediate: true });
  assert.equal(fs.doc("u1").note, "next");
  assert.equal(fs.doc("u1").saveRevision, 2);
});

test("E10. A timed-out save that lands after another tab's write is still refused by the transaction check", async () => {
  const fs = createFakeFirestore();
  const tabA = firestoreTab(fs, memoryStorage(), { commitTimeoutMs: 30 });
  const tabB = firestoreTab(fs);
  await tabA.load("u1");
  await tabB.load("u1");
  const gate = deferred();
  fs.net.commitGate = gate.promise;
  await assert.rejects(tabA.save("u1", workspace("A-slow"), { immediate: true }), { code: "save-timeout" });
  await tabB.save("u1", workspace("B"), { immediate: true });
  gate.resolve();
  await tick(10);
  assert.equal(fs.doc("u1").note, "B", "the late write did not overwrite tab B");
  tabA.retry();
  await tick(10);
  assert.equal(fs.doc("u1").note, "B");
  assert.equal(tabA.isBlocked(), true);
});

test("E11. Each version field on its own is enough to detect a change (revision, saveId, updatedAt)", () => {
  const base = { exists: true, revision: 4, saveId: "a".repeat(32), updatedAt: "t:100.0" };
  assert.equal(saving.sameVersion(base, { ...base }), true);
  assert.equal(saving.sameVersion(base, { ...base, revision: 5 }), false, "revision");
  assert.equal(saving.sameVersion(base, { ...base, saveId: "b".repeat(32) }), false, "saveId");
  assert.equal(saving.sameVersion(base, { ...base, updatedAt: "t:101.0" }), false, "updatedAt");
  assert.equal(saving.sameVersion(base, { exists: false }), false, "deleted");
  assert.equal(saving.sameVersion({ exists: false }, base), false, "created by someone else");
  // Our own updatedAt unknown: revision and saveId still decide.
  const unknown = { ...base, updatedAt: saving.UNKNOWN_TIME };
  assert.equal(saving.sameVersion(unknown, { ...base, updatedAt: "t:999.0" }), true);
  assert.equal(saving.sameVersion(unknown, { ...base, revision: 5 }), false);
  assert.equal(saving.sameVersion(unknown, { ...base, saveId: null }), false);
});

// ---- F. Unsaved changes, backups, logout, account switching ------------------------------------------
test("F1. Logout saves pending changes first", async () => {
  const fs = createFakeFirestore();
  const tab = firestoreTab(fs);
  await tab.load("u1");
  const pending = tab.save("u1", workspace("before-logout"), { debounceMs: 60000 });
  assert.deepEqual(await tab.flushBeforeLogout({ timeoutMs: 1000 }), { ok: true });
  await pending;
  assert.equal(fs.doc("u1").note, "before-logout");
  tab.endSession();
  assert.deepEqual(await tab.flushBeforeLogout(), { ok: true }, "nothing left after logout");
});

test("F2. Logout while offline (no answer at all) ends within the time limit; the changes are backed up and never sent later", async () => {
  const fs = createFakeFirestore();
  const storage = memoryStorage();
  const tab = firestoreTab(fs, storage, { commitTimeoutMs: 5000 });
  await tab.load("u1");
  fs.net.mode = "hang";
  tab.save("u1", workspace("unsent"), { debounceMs: 60000 }).catch(() => {});
  const started = Date.now();
  const result = await tab.flushBeforeLogout({ timeoutMs: 50 });
  assert.ok(Date.now() - started < 1000, "logout did not hang");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "save-timeout");
  assert.equal(result.backedUp, true);
  assert.deepEqual(backupNotes(storage, "u1"), ["unsent"]);
  tab.endSession();
  fs.net.mode = "online";
  await assert.rejects(tab.save("u1", workspace("after-logout"), { immediate: true }), { code: "save-cancelled" });
  await tick(30);
  assert.equal(fs.doc("u1"), null, "nothing was written after logout");
});

test("F3. Account switch: the previous account's queued save never runs, nothing reaches either account", async () => {
  const fs = createFakeFirestore();
  fs.legacyWrite("u1", workspace("u1-cloud"));
  const storage = memoryStorage();
  const page = firestoreTab(fs, storage);
  await page.load("u1");
  const queued = page.save("u1", workspace("u1-unsaved"), { debounceMs: 20 }).then(() => "saved", error => error.code);
  await page.load("u2");
  assert.equal(await queued, "save-cancelled");
  await tick(40);
  assert.equal(fs.doc("u1").note, "u1-cloud", "u1 unchanged");
  assert.equal(fs.doc("u2"), null, "u2 untouched");
  await assert.rejects(page.save("u1", workspace("x"), { immediate: true }), { code: "save-cancelled" });
  assert.deepEqual(backupNotes(storage, "u1"), ["u1-unsaved"], "kept for u1 only");
  assert.deepEqual(backupNotes(storage, "u2"), []);
});

test("F4. Backups are kept per user: never readable as another user's, never restored automatically, never lost by a later save", async () => {
  const storage = memoryStorage();
  const backups = saving.createBackupStore(storage);
  backups.write("u1", "s1", workspace("u1-backup"), null, "test");
  assert.deepEqual(backups.read("u2"), []);
  assert.ok([...storage.map.keys()].every(key => key === `${saving.BACKUP_KEY_PREFIX}u1`), "one key, named by the user id");
  // A record placed under u2's key but belonging to u1 is ignored.
  storage.setItem(`${saving.BACKUP_KEY_PREFIX}u2`, storage.getItem(`${saving.BACKUP_KEY_PREFIX}u1`));
  assert.deepEqual(backups.read("u2"), []);
  for (let index = 0; index < 8; index++) backups.write("u1", `s${index}`, workspace(`n${index}`), null, "test");
  assert.equal(backups.read("u1").length, saving.MAX_BACKUPS_PER_USER);

  const fs = createFakeFirestore();
  fs.legacyWrite("u3", workspace("cloud"));
  const local = memoryStorage();
  const first = firestoreTab(fs, local);
  await first.load("u3");
  fs.net.mode = "offline";
  await assert.rejects(first.save("u3", workspace("lost-session"), { immediate: true }));
  first.endSession();
  fs.net.mode = "online";
  const second = firestoreTab(fs, local);
  assert.equal((await second.load("u3")).note, "cloud", "the cloud data is loaded, not the backup");
  await second.save("u3", workspace("new-session"), { immediate: true });
  assert.deepEqual(backupNotes(local, "u3"), ["lost-session"], "another session's backup is not removed");
});

test("F5. Isolated local mode: corrupt data is a load failure; legacy-format writes and a second tab are detected", async () => {
  const storage = memoryStorage();
  const local = () => saving.createSaveCoordinator({ backend: saving.createLocalBackend(storage), backups: saving.createBackupStore(storage), log: quiet });
  storage.setItem("isolated_dev_appData_u1", "{broken");
  await assert.rejects(local().load("u1"));
  assert.equal(storage.getItem("isolated_dev_appData_u1"), "{broken", "corrupt data left untouched");

  storage.removeItem("isolated_dev_appData_u1");
  const tabA = local();
  const tabB = local();
  await tabA.load("u1");
  await tabB.load("u1");
  await tabA.save("u1", workspace("A"), { immediate: true });
  await assert.rejects(tabB.save("u1", workspace("B"), { immediate: true }), { code: "save-conflict" });
  // The code before Phase 6 E wrote { ...data, updatedAt } in isolated mode.
  storage.setItem("isolated_dev_appData_u1", JSON.stringify({ ...workspace("legacy"), updatedAt: new Date(Date.now() + 5).toISOString() }));
  await assert.rejects(tabA.save("u1", workspace("A2"), { immediate: true }), { code: "save-conflict" });
  assert.equal(JSON.parse(storage.getItem("isolated_dev_appData_u1")).note, "legacy");
});

test("F6. The real userDataService (isolated mode): conflict, unsaved-changes flag, logout result and per-user backup", async () => {
  const savedFetch = globalThis.fetch;
  const savedStorage = globalThis.localStorage;
  globalThis.fetch = undefined; // no emulator probe: isolated mode, no network
  const storage = memoryStorage();
  globalThis.localStorage = storage;
  try {
    const service = await import(pathToFileURL(path.join(ROOT, "src", "userDataService.js")).href);
    assert.equal(await service.loadUserAppData("real-u1"), null);
    await service.saveUserAppData("real-u1", workspace("one"), { immediate: true });
    assert.equal(JSON.parse(storage.getItem("isolated_dev_appData_real-u1")).saveRevision, 1);
    storage.setItem("isolated_dev_appData_real-u1", JSON.stringify({ ...workspace("other-tab"), updatedAt: "2026-12-01T00:00:00.000Z" }));
    await assert.rejects(service.saveUserAppData("real-u1", workspace("two"), { immediate: true }), { code: "save-conflict" });
    assert.equal(service.hasUnsavedChanges(), true);
    assert.equal((await service.flushBeforeLogout({ timeoutMs: 50 })).reason, "save-conflict");
    service.cancelPendingSave();
    assert.equal(service.hasUnsavedChanges(), false);
    assert.equal(JSON.parse(storage.getItem("isolated_dev_appData_real-u1")).note, "other-tab");
    assert.deepEqual(backupNotes(storage, "real-u1"), ["two"]);
    storage.setItem("isolated_dev_appData_real-u2", "not json");
    await assert.rejects(service.loadUserAppData("real-u2"));
  } finally {
    globalThis.fetch = savedFetch;
    globalThis.localStorage = savedStorage;
  }
});

test("F7. Page: a conflict locks editing with the approved message; a cancelled save changes nothing on screen", async () => {
  const store = await seededStore();
  const engine = freshEngine(store);
  await signIn(engine);
  store.service.saveUserAppData = async () => { throw Object.assign(new Error("conflict"), { code: "save-conflict" }); };
  engine.sandbox.saveState(true);
  await tick(5);
  assert.equal(engine.element("autosaveStatus").textContent, SAVE_CONFLICT_MESSAGE);
  assert.equal(engine.element("schedulingView").inert, true);
  assert.equal(engine.element("fairnessView").inert, true);

  const other = freshEngine(await seededStore());
  await signIn(other);
  const status = other.element("autosaveStatus");
  other.sandbox.userDataService.saveUserAppData = async () => { throw Object.assign(new Error("cancelled"), { code: "save-cancelled" }); };
  other.sandbox.saveState(true);
  await tick(5);
  assert.notEqual(status.textContent, "שגיאה בשמירה בענן");
  assert.equal(other.element("schedulingView").inert, false);
});

test("F8. Page: switching account cancels the previous account's queued saves and disables saving before the new load", async () => {
  const store = await seededStore();
  const engine = freshEngine(store);
  const callback = await signIn(engine, "u1");
  assert.equal(engine.session().hydrated, true);
  let cancels = 0;
  const seenAtLoad = [];
  store.service.cancelPendingSave = () => { cancels++; };
  const load = store.service.loadUserAppData;
  store.service.loadUserAppData = async uid => {
    seenAtLoad.push(engine.session());
    engine.sandbox.saveState(true); // an autosave attempt during the switch
    return load.call(store.service, uid);
  };
  await callback({ uid: "u2", email: "other@example.invalid" });
  assert.equal(cancels, 1);
  assert.equal(seenAtLoad[0].uid, "u2");
  assert.equal(seenAtLoad[0].hydrated, false, "saving disabled before the new account's data is loaded");
  assert.equal(store.writes.length, 0, "nothing written to either account during the switch");
});

test("F9. Page logout: pending changes saved first; if that fails, the approved question is asked and 'cancel' keeps the session", async () => {
  const store = await seededStore();
  const engine = freshEngine(store);
  await signIn(engine);
  let logouts = 0;
  engine.sandbox.authService.logoutAdmin = async () => { logouts++; };
  const answers = [];
  const asked = [];
  engine.sandbox.confirm = message => { asked.push(message); return answers.shift(); };

  store.service.flushBeforeLogout = async () => ({ ok: true });
  answers.push(true);
  await engine.trigger("adminLogoutBtn");
  assert.equal(logouts, 1);
  assert.equal(asked.length, 1, "no extra question when everything is saved");

  store.service.flushBeforeLogout = async () => ({ ok: false, reason: "save-timeout", backedUp: true });
  asked.length = 0;
  answers.push(true, false);
  await engine.trigger("adminLogoutBtn");
  assert.deepEqual(asked.slice(1), [LOGOUT_UNSAVED_CONFIRM]);
  assert.equal(logouts, 1, "stays signed in");

  answers.push(true, true);
  await engine.trigger("adminLogoutBtn");
  assert.equal(logouts, 2, "signs out after confirming");
});

test("F10. Page: the browser's close warning is wired to unsaved changes only; the runtime file list still covers the new module", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const start = html.indexOf("beforeunload");
  const handler = html.slice(start, html.indexOf("});", start));
  assert.ok(handler.includes("hasUnsavedChanges()") && handler.includes("preventDefault()"));
  assert.ok(runtimeReferences().includes("src/saveCoordinator.js"));
  assert.ok(deployedFiles().includes("src/saveCoordinator.js"));
});

// ---- G. Backup recovery, old-data import, honest logout question, outdated account loads ---------------
const LOGOUT_UNSAVED_NO_BACKUP_CONFIRM = "השמירה בענן לא הושלמה, וגם לא ניתן היה לשמור גיבוי מקומי בדפדפן זה. אם תתנתק עכשיו, השינויים שלא נשמרו יאבדו. להתנתק בכל זאת?";
const legacyImportConfirm = count => `נמצאו בדפדפן זה נתונים מגרסה ישנה של האפליקציה (‎${count} עובדים), שנשמרו לפני שנוספה התחברות. לייבא אותם לחשבון שלך? בחר 'ביטול' אם הנתונים אינם שלך.`;
const backupRestoreConfirm = when => `נמצאו בדפדפן זה שינויים שלא נשמרו מתאריך ${when}. הנתונים בענן לא השתנו מאז. לשחזר את השינויים?`;
const backupNotRestoredConfirm = when => `נמצא גיבוי של שינויים שלא נשמרו מתאריך ${when}, אך הנתונים בענן עודכנו מאז ולכן הוא לא שוחזר. להוריד אותו כקובץ לבדיקה ידנית?\n\nשים לב: הקובץ מכיל נתוני עובדים. שמור אותו במקום מאובטח ומחק אותו כשאינו נחוץ עוד.`;
const LEGACY_KEY = "shifts-arranger-v4";

// The page wired to the real save coordinator over the fake Firestore (what userDataService does).
function pageService(cloud, storage) {
  const tab = firestoreTab(cloud, storage);
  return {
    tab,
    loadUserAppData: uid => tab.load(uid),
    saveUserAppData: (uid, data, options = {}) => tab.save(uid, data, { immediate: Boolean(options.immediate), debounceMs: options.debounceMs ?? 600 }),
    cancelPendingSave: () => tab.endSession(),
    retryPendingSave: () => tab.retry(),
    hasUnsavedChanges: () => tab.hasUnsavedChanges(),
    flushBeforeLogout: options => tab.flushBeforeLogout(options),
    findUnsavedBackup: uid => tab.findBackup(uid),
    prepareBackupRestore: (uid, id) => tab.prepareRestore(uid, id)
  };
}

// A browser page: the real page script, this browser's localStorage, the real stateStorage.js, recorded
// questions (answers given in order; a function answer runs first) and recorded file downloads.
function browserPage(service, storage, answers = []) {
  const engine = freshEngine(createStore());
  engine.sandbox.userDataService = service;
  engine.sandbox.localStorage = storage;
  require("node:vm").runInContext(fs.readFileSync(path.join(ROOT, "src", "stateStorage.js"), "utf8"), engine.sandbox);
  const asked = [];
  const downloads = [];
  engine.sandbox.confirm = message => {
    asked.push(message);
    const answer = answers.shift();
    return typeof answer === "function" ? answer(message) : Boolean(answer);
  };
  engine.sandbox.Blob = class { constructor(parts, options) { this.text = parts.join(""); this.type = options?.type; } };
  engine.sandbox.URL = { createObjectURL: blob => { downloads.push({ blob }); return "blob:test"; }, revokeObjectURL() {} };
  engine.sandbox.document.createElement = () => ({ click() { downloads[downloads.length - 1].name = this.download; }, remove() {} });
  return { engine, asked, downloads };
}

// The auth callback of a page, without signing in yet (signIn() does both).
function authCallback(engine) {
  let callback = null;
  const doc = engine.sandbox.document;
  const classes = () => {
    const set = new Set();
    return { add: name => set.add(name), remove: (...names) => names.forEach(name => set.delete(name)), contains: name => set.has(name) };
  };
  doc.body = Object.assign(doc.body || {}, { classList: classes(), contains: () => true, appendChild: node => node });
  doc.documentElement = Object.assign(doc.documentElement || {}, { classList: classes() });
  engine.sandbox.authService = { onAdminAuthStateChanged(fn) { callback = fn; }, logoutAdmin: async () => {} };
  engine.sandbox.initAuthLifecycle();
  return callback;
}

async function seededWorkspace(marker) {
  return { ...(await seededStore()).doc("u1"), bulkExcelNotes: marker };
}

const backupMarkers = (storage, uid) => saving.createBackupStore(storage).read(uid).map(entry => entry.data.bulkExcelNotes);
const backupTime = (storage, uid) => new Date(saving.createBackupStore(storage).read(uid).at(-1).savedAt).toLocaleString("he-IL");

// Leaves a local backup the way it really happens: the save fails offline and the user logs out.
async function leaveBackup(cloud, storage, uid, data) {
  const tab = firestoreTab(cloud, storage);
  await tab.load(uid);
  cloud.net.mode = "offline";
  await assert.rejects(tab.save(uid, data, { immediate: true }));
  tab.endSession();
  cloud.net.mode = "online";
}

test("G1. Old browser data is never imported without consent; 'cancel' imports nothing and keeps it; an account with cloud data is never asked", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  const legacy = { ...(await seededWorkspace("legacy")), schemaVersion: 4 };
  storage.setItem(LEGACY_KEY, JSON.stringify(legacy));
  cloud.legacyWrite("has-data", await seededWorkspace("own-cloud"));

  const withData = browserPage(pageService(cloud, storage), storage, []);
  await signIn(withData.engine, "has-data");
  assert.deepEqual(withData.asked, [], "no question for an account that has cloud data");
  assert.equal(withData.engine.element("bulkExcelNotes").value, "own-cloud");

  const writes = cloud.stats.writes;
  const declined = browserPage(pageService(cloud, storage), storage, [false]);
  await signIn(declined.engine, "empty-1");
  await tick(30);
  assert.deepEqual(declined.asked, [legacyImportConfirm(legacy.workers.length)], "asks first, shows only the employee count");
  assert.ok(!declined.asked[0].includes(legacy.workers[0].name), "no employee names in the question");
  assert.equal(declined.engine.element("bulkExcelNotes").value, "", "nothing imported");
  assert.equal(cloud.doc("empty-1"), null);
  assert.equal(cloud.stats.writes, writes, "nothing written");
  assert.equal(storage.getItem(LEGACY_KEY), JSON.stringify(legacy), "the old data is kept for its owner");
  assert.equal(declined.engine.session().hydrated, true, "the account works normally");
});

test("G2. Consent: the old data is imported, and removed from the browser only after the cloud save succeeded; a failed save keeps it", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  const legacy = { ...(await seededWorkspace("legacy")), schemaVersion: 4 };
  storage.setItem(LEGACY_KEY, JSON.stringify(legacy));

  // The save fails (offline): the old data stays in the browser.
  const failing = browserPage(pageService(cloud, storage), storage, [() => { cloud.net.mode = "offline"; return true; }]);
  await signIn(failing.engine, "empty-1");
  await tick(30);
  assert.equal(failing.engine.element("bulkExcelNotes").value, "legacy", "shown after consent");
  assert.equal(cloud.doc("empty-1"), null);
  assert.equal(storage.getItem(LEGACY_KEY), JSON.stringify(legacy), "kept: the cloud save did not succeed");
  failing.engine.sandbox.userDataService.cancelPendingSave();
  cloud.net.mode = "online";

  // The save succeeds: imported into this account, then removed from the browser.
  let keyAtCommit = "unset";
  cloud.net.beforeCommit.push(() => { keyAtCommit = storage.getItem(LEGACY_KEY); });
  const ok = browserPage(pageService(cloud, storage), storage, [true]);
  await signIn(ok.engine, "empty-2");
  await tick(30);
  assert.equal(keyAtCommit, JSON.stringify(legacy), "still in the browser while the save is in progress");
  assert.equal(cloud.doc("empty-2").bulkExcelNotes, "legacy");
  assert.equal(storage.getItem(LEGACY_KEY), null, "removed after the confirmed save");

  // So a third account is never offered it.
  const third = browserPage(pageService(cloud, storage), storage, []);
  await signIn(third.engine, "empty-3");
  assert.deepEqual(third.asked, []);
  assert.equal(cloud.doc("empty-3"), null);
});

test("G3. Restore: the user is asked; the cloud is rechecked on the server first; the backup is shown, saved through the check, then deleted", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  cloud.legacyWrite("u1", await seededWorkspace("cloud"));
  await leaveBackup(cloud, storage, "u1", await seededWorkspace("backup"));
  const when = backupTime(storage, "u1");

  let serverChecks = 0;
  const fromServer = cloud.sdk.getDocFromServer;
  const page = browserPage(pageService(cloud, storage), storage, [() => {
    cloud.sdk.getDocFromServer = async ref => { serverChecks++; return fromServer(ref); };
    return true;
  }]);
  await signIn(page.engine, "u1");
  await tick(30);
  cloud.sdk.getDocFromServer = fromServer;
  assert.deepEqual(page.asked, [backupRestoreConfirm(when)]);
  assert.ok(serverChecks >= 1, "the cloud version was rechecked on the server before restoring");
  assert.equal(page.engine.element("bulkExcelNotes").value, "backup");
  assert.equal(cloud.doc("u1").bulkExcelNotes, "backup", "saved to the cloud");
  assert.equal(cloud.doc("u1").saveRevision, 1);
  assert.deepEqual(backupMarkers(storage, "u1"), [], "deleted only now, after the save");
  assert.equal(page.downloads.length, 0);
});

test("G4. A declined backup is kept, changes nothing, and is offered again (and restorable) on a later login", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  cloud.legacyWrite("u1", await seededWorkspace("cloud"));
  await leaveBackup(cloud, storage, "u1", await seededWorkspace("backup"));
  const writes = cloud.stats.writes;

  const declined = browserPage(pageService(cloud, storage), storage, [false]);
  await signIn(declined.engine, "u1");
  await tick(30);
  assert.equal(declined.asked.length, 1, "only the restore question; no download question");
  assert.equal(declined.engine.element("bulkExcelNotes").value, "cloud");
  assert.equal(cloud.stats.writes, writes, "nothing written");
  assert.deepEqual(backupMarkers(storage, "u1"), ["backup"], "kept");
  declined.engine.sandbox.userDataService.cancelPendingSave();

  const later = browserPage(pageService(cloud, storage), storage, [true]);
  await signIn(later.engine, "u1");
  await tick(30);
  assert.equal(later.asked.length, 1, "offered again");
  assert.equal(cloud.doc("u1").bulkExcelNotes, "backup", "restored on the later login");
  assert.deepEqual(backupMarkers(storage, "u1"), []);
});

test("G5. The cloud changes while the question is open: the recheck refuses, nothing is overwritten; the download question warns about employee data", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  cloud.legacyWrite("u1", await seededWorkspace("cloud"));
  await leaveBackup(cloud, storage, "u1", await seededWorkspace("backup"));
  const when = backupTime(storage, "u1");

  const page = browserPage(pageService(cloud, storage), storage, [
    () => { cloud.legacyWrite("u1", { ...workspace("other-device"), bulkExcelNotes: "other-device" }); return true; },
    true
  ]);
  const writes = () => cloud.stats.writes;
  await signIn(page.engine, "u1");
  const afterOther = writes();
  await tick(30);
  assert.deepEqual(page.asked, [backupRestoreConfirm(when), backupNotRestoredConfirm(when)]);
  assert.ok(page.asked[1].includes("הקובץ מכיל נתוני עובדים"), "clear warning that the file holds employee data");
  assert.equal(cloud.doc("u1").bulkExcelNotes, "other-device", "the newer cloud data is untouched");
  assert.equal(writes(), afterOther, "nothing written");
  assert.notEqual(page.engine.element("bulkExcelNotes").value, "backup", "the backup is not shown as current data");
  assert.equal(page.downloads.length, 1, "downloaded only after the user agreed");
  assert.match(page.downloads[0].name, /^shift-arranger-unsaved-backup-\d+\.json$/, "no user id or name in the file name");
  assert.equal(JSON.parse(page.downloads[0].blob.text).data.bulkExcelNotes, "backup");
  assert.deepEqual(backupMarkers(storage, "u1"), ["backup"], "kept");
});

test("G6. The cloud changed before login: no restore offered at all; only the warned download question, and 'cancel' downloads nothing", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  cloud.legacyWrite("u1", await seededWorkspace("cloud"));
  await leaveBackup(cloud, storage, "u1", await seededWorkspace("backup"));
  cloud.legacyWrite("u1", await seededWorkspace("newer"));
  const when = backupTime(storage, "u1");
  const writes = cloud.stats.writes;

  const page = browserPage(pageService(cloud, storage), storage, [false]);
  await signIn(page.engine, "u1");
  await tick(30);
  assert.deepEqual(page.asked, [backupNotRestoredConfirm(when)]);
  assert.equal(page.downloads.length, 0);
  assert.equal(page.engine.element("bulkExcelNotes").value, "newer");
  assert.equal(cloud.stats.writes, writes);
  assert.deepEqual(backupMarkers(storage, "u1"), ["backup"], "kept");
});

test("G7. The recheck cannot reach the server: nothing restored, no false 'cloud changed' claim, the backup is kept", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  cloud.legacyWrite("u1", await seededWorkspace("cloud"));
  await leaveBackup(cloud, storage, "u1", await seededWorkspace("backup"));
  const writes = cloud.stats.writes;
  const page = browserPage(pageService(cloud, storage), storage, [() => { cloud.net.readbackFails = true; return true; }]);
  await signIn(page.engine, "u1");
  await tick(30);
  cloud.net.readbackFails = false;
  assert.equal(page.asked.length, 1);
  assert.equal(page.engine.element("bulkExcelNotes").value, "cloud");
  assert.equal(cloud.stats.writes, writes);
  assert.deepEqual(backupMarkers(storage, "u1"), ["backup"]);
});

test("G8. A newer write that lands between the recheck and the restore save is refused: editing locks, the backup is kept", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  cloud.legacyWrite("u1", await seededWorkspace("cloud"));
  await leaveBackup(cloud, storage, "u1", await seededWorkspace("backup"));
  cloud.net.beforeCommit.push(() => cloud.legacyWrite("u1", { ...workspace("racing"), bulkExcelNotes: "racing" }));
  const page = browserPage(pageService(cloud, storage), storage, [true]);
  await signIn(page.engine, "u1");
  await tick(30);
  assert.equal(cloud.doc("u1").bulkExcelNotes, "racing", "never overwritten");
  assert.equal(page.engine.element("autosaveStatus").textContent, SAVE_CONFLICT_MESSAGE);
  assert.equal(page.engine.element("schedulingView").inert, true);
  assert.deepEqual(backupMarkers(storage, "u1"), ["backup"], "kept");
});

test("G9. Backups stay per user: another user is never offered, shown or able to restore someone else's backup", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  cloud.legacyWrite("u1", await seededWorkspace("cloud"));
  await leaveBackup(cloud, storage, "u1", await seededWorkspace("backup"));
  const page = browserPage(pageService(cloud, storage), storage, [true, true]);
  await signIn(page.engine, "u2");
  await tick(30);
  assert.deepEqual(page.asked, [], "u2 is asked nothing");
  assert.equal(page.downloads.length, 0);
  const tab = page.engine.sandbox.userDataService.tab;
  assert.equal(tab.findBackup("u1"), null, "not even through the API while u2 is signed in");
  const u1Id = saving.createBackupStore(storage).read("u1")[0].id;
  assert.equal((await tab.prepareRestore("u1", u1Id)).status, "unavailable");
  assert.equal((await tab.prepareRestore("u2", u1Id)).status, "unavailable");
  assert.equal(cloud.doc("u2"), null);
  assert.deepEqual(backupMarkers(storage, "u1"), ["backup"]);
  // A backup with no recorded base version is never treated as restorable.
  const store = saving.createBackupStore(storage);
  store.write("u2", "old", workspace("no-base"), null, "test");
  await tab.load("u2");
  assert.equal(tab.findBackup("u2").restorable, false);
  assert.equal((await tab.prepareRestore("u2", "old")).status, "changed");
});

test("G10. The logout result reports only a backup that was really written (storage full after an earlier backup)", async () => {
  const cloud = createFakeFirestore();
  cloud.legacyWrite("u1", workspace("cloud"));
  const storage = memoryStorage();
  let full = false;
  const setItem = storage.setItem;
  storage.setItem = (key, value) => { if (full) throw new Error("QuotaExceededError"); return setItem(key, value); };
  const tab = firestoreTab(cloud, storage);
  const warn = console.warn;
  console.warn = () => {}; // the expected "backup could not be written" warnings
  try {
    await tab.load("u1");
    cloud.net.mode = "offline";
    await assert.rejects(tab.save("u1", workspace("first"), { immediate: true }));
    assert.deepEqual(backupNotes(storage, "u1"), ["first"], "an earlier backup succeeded");
    full = true;
    await assert.rejects(tab.save("u1", workspace("second"), { immediate: true }));
    const result = await tab.flushBeforeLogout({ timeoutMs: 50 });
    assert.equal(result.ok, false);
    assert.equal(result.backedUp, false, "the newest changes are NOT in the backup");
    full = false;
    const again = await tab.flushBeforeLogout({ timeoutMs: 50 });
    assert.equal(again.backedUp, true, "true only when this backup was written");
    cloud.net.mode = "online";
  } finally {
    console.warn = warn;
  }
});

test("G11. Page logout: the question claims a backup only when one was written; otherwise it warns the changes will be lost", async () => {
  const store = await seededStore();
  const engine = freshEngine(store);
  await signIn(engine);
  let logouts = 0;
  engine.sandbox.authService.logoutAdmin = async () => { logouts++; };
  const asked = [];
  const answers = [];
  engine.sandbox.confirm = message => { asked.push(message); return answers.shift(); };
  for (const flush of [
    async () => ({ ok: false, reason: "save-timeout", backedUp: false }),
    async () => ({ ok: false, reason: "save-failed" }),
    async () => { throw new Error("unexpected"); }
  ]) {
    store.service.flushBeforeLogout = flush;
    asked.length = 0;
    answers.push(true, false);
    await engine.trigger("adminLogoutBtn");
    assert.deepEqual(asked.slice(1), [LOGOUT_UNSAVED_NO_BACKUP_CONFIRM]);
  }
  store.service.flushBeforeLogout = async () => ({ ok: false, reason: "save-timeout", backedUp: true });
  asked.length = 0;
  answers.push(true, false);
  await engine.trigger("adminLogoutBtn");
  assert.deepEqual(asked.slice(1), [LOGOUT_UNSAVED_CONFIRM]);
  assert.equal(logouts, 0, "'cancel' always keeps the session");
});

test("G12. Outdated load: account A's official schedules arriving after a switch to B never show A's data, enable saving or save", async () => {
  const store = createStore();
  store.put("uA", await seededWorkspace("A-data"));
  store.put("uB", await seededWorkspace("B-data"));
  const engine = freshEngine(store);
  const callback = authCallback(engine);
  const officialGate = deferred();
  engine.sandbox.fairnessService.loadOfficialSchedulesDocs = async uid => {
    if (uid === "uA") { await officialGate.promise; return [{ id: "official-A", marker: "A" }]; }
    return [];
  };
  const signInA = callback({ uid: "uA", email: "a@example.invalid" });
  await tick(5); // A's workspace has loaded; its official schedules are still on their way
  await callback(null);
  await callback({ uid: "uB", email: "b@example.invalid" });
  assert.equal(engine.element("bulkExcelNotes").value, "B-data");

  officialGate.resolve();
  await signInA;
  await tick(10);
  assert.equal(engine.element("bulkExcelNotes").value, "B-data", "A's data never shown");
  assert.ok(!engine.state.officialSchedules.some(item => item.marker === "A"), "A's official schedules never shown");
  const session = engine.session();
  assert.equal(session.uid, "uB");
  assert.equal(session.hydrated, true);
  assert.equal(session.officialSchedulesLoaded, true);
  assert.equal(engine.element("schedulingView").inert, false, "B is not locked by A's outdated load");
  assert.notEqual(engine.element("autosaveStatus").textContent, WORKSPACE_LOAD_FAILED_MESSAGE);
  assert.equal(store.writes.length, 0, "nothing saved to either account");
  assert.equal(store.doc("uA").bulkExcelNotes, "A-data");
});

test("G13. Outdated load arriving while B is still loading, and a direct switch whose load fails: B never sees A's data", async () => {
  const store = createStore();
  store.put("uA", await seededWorkspace("A-data"));
  store.put("uB", await seededWorkspace("B-data"));
  const engine = freshEngine(store);
  const callback = authCallback(engine);
  const gateA = deferred();
  const gateB = deferred();
  const load = store.service.loadUserAppData;
  store.service.loadUserAppData = async function (uid) {
    await (uid === "uA" ? gateA.promise : gateB.promise);
    return load.call(this, uid);
  };
  const signInA = callback({ uid: "uA", email: "a@example.invalid" });
  await tick(5);
  await callback(null);
  const signInB = callback({ uid: "uB", email: "b@example.invalid" });
  gateA.resolve();
  await signInA;
  await tick(5);
  assert.equal(engine.element("bulkExcelNotes").value, "", "A's data not shown while B loads");
  assert.equal(engine.session().hydrated, false, "saving still off");
  gateB.resolve();
  await signInB;
  assert.equal(engine.element("bulkExcelNotes").value, "B-data");
  assert.equal(store.writes.length, 0);

  // Direct switch (no logout in between) to an account whose load fails: B's data is cleared, not left.
  store.service.loadUserAppData = load;
  store.failLoad = new Error("offline");
  await callback({ uid: "uC", email: "c@example.invalid" });
  assert.equal(engine.element("bulkExcelNotes").value, "", "the previous account's data is cleared");
  assert.equal(engine.element("autosaveStatus").textContent, WORKSPACE_LOAD_FAILED_MESSAGE);
  assert.equal(engine.session().hydrated, false);
});

test("G14. Save coordinator: an outdated load never becomes the session; the new account's saves go only to it", async () => {
  const cloud = createFakeFirestore();
  cloud.legacyWrite("uA", workspace("A"));
  cloud.legacyWrite("uB", workspace("B"));
  const tab = firestoreTab(cloud);
  const gate = deferred();
  const getDoc = cloud.sdk.getDoc;
  cloud.sdk.getDoc = async ref => { if (ref.path.includes("uA")) await gate.promise; return getDoc(ref); };
  const loadA = tab.load("uA");
  assert.equal((await tab.load("uB")).note, "B");
  gate.resolve();
  await assert.rejects(loadA, { code: "save-cancelled" });
  assert.equal(tab.snapshot().uid, "uB");
  await assert.rejects(tab.save("uA", workspace("x"), { immediate: true }), { code: "save-cancelled" });
  await tab.save("uB", workspace("B2"), { immediate: true });
  assert.equal(cloud.doc("uB").note, "B2");
  assert.equal(cloud.doc("uA").note, "A");
});

test("G15. Logout while a load is still running: when it finishes, nothing of that account is applied and saving stays off", async () => {
  const store = createStore();
  store.put("uA", await seededWorkspace("A-data"));
  const engine = freshEngine(store);
  const callback = authCallback(engine);
  const gate = deferred();
  const load = store.service.loadUserAppData;
  store.service.loadUserAppData = async function (uid) { await gate.promise; return load.call(this, uid); };
  const signInA = callback({ uid: "uA", email: "a@example.invalid" });
  await tick(5);
  await callback(null);
  gate.resolve();
  await signInA;
  await tick(10);
  assert.equal(engine.element("bulkExcelNotes").value, "", "nothing applied after logout");
  assert.equal(engine.state.scheduleSnapshot, null);
  assert.equal(engine.session().uid, null);
  assert.equal(engine.session().hydrated, false);
  assert.equal(store.writes.length, 0);
});

test("G16. Restore recheck: a backup that matches the cloud is still refused if this page shows an older version", async () => {
  const cloud = createFakeFirestore();
  const storage = memoryStorage();
  cloud.legacyWrite("u1", workspace("X"));
  const page = firestoreTab(cloud, storage);
  await page.load("u1"); // this page shows version X
  const other = firestoreTab(cloud, storage);
  await other.load("u1");
  await other.save("u1", workspace("Y"), { immediate: true }); // the cloud is now Y
  cloud.net.mode = "offline";
  await assert.rejects(other.save("u1", workspace("Y-unsaved"), { immediate: true })); // a backup built on Y
  other.endSession();
  cloud.net.mode = "online";
  const entry = saving.createBackupStore(storage).read("u1")[0];
  assert.equal(page.findBackup("u1").restorable, false);
  assert.equal((await page.prepareRestore("u1", entry.id)).status, "changed");
  assert.equal(cloud.doc("u1").note, "Y");
});

test("G17. After a conflict, logout reports no backup when the newest backup could not be written", async () => {
  const cloud = createFakeFirestore();
  cloud.legacyWrite("u1", workspace("cloud"));
  const storage = memoryStorage();
  let full = false;
  const setItem = storage.setItem;
  storage.setItem = (key, value) => { if (full) throw new Error("QuotaExceededError"); return setItem(key, value); };
  const tab = firestoreTab(cloud, storage);
  const warn = console.warn;
  console.warn = () => {};
  try {
    await tab.load("u1");
    cloud.legacyWrite("u1", workspace("other-tab"));
    await assert.rejects(tab.save("u1", workspace("first"), { immediate: true }), { code: "save-conflict" });
    assert.deepEqual(backupNotes(storage, "u1"), ["first"]);
    full = true;
    await assert.rejects(tab.save("u1", workspace("second"), { immediate: true }), { code: "save-conflict" });
    const result = await tab.flushBeforeLogout({ timeoutMs: 50 });
    assert.equal(result.reason, "save-conflict");
    assert.equal(result.backedUp, false);
    assert.equal(cloud.doc("u1").note, "other-tab");
  } finally {
    console.warn = warn;
  }
});

// ---- Runner ------------------------------------------------------------------------------------------
(async () => {
  fairness = await import(pathToFileURL(path.join(ROOT, "src", "fairnessService.js")).href);
  saving = await import(pathToFileURL(path.join(ROOT, "src", "saveCoordinator.js")).href);
  let passed = 0;
  let failed = 0;
  for (const item of tests) {
    try {
      await item.fn();
      passed++;
      console.log(`[PASS] ${item.name}`);
    } catch (error) {
      failed++;
      console.log(`[FAIL] ${item.name}`);
      console.log(String(error.stack || error).split("\n").slice(0, 8).map(line => `    ${line}`).join("\n"));
    }
  }
  console.log("\n=================================================");
  console.log("Data Protection Test Summary");
  console.log("=================================================");
  console.log(`Total:     ${tests.length}`);
  console.log(`Passed:    ${passed}`);
  console.log(`Failed:    ${failed}`);
  process.exitCode = failed ? 1 : 0;
})();
