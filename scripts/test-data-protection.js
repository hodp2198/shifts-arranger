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
 *
 * Synthetic data only. No network: the data services are in-memory fakes.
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

// ---- Runner ------------------------------------------------------------------------------------------
(async () => {
  fairness = await import(pathToFileURL(path.join(ROOT, "src", "fairnessService.js")).href);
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
