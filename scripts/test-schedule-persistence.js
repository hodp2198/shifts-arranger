/**
 * Schedule persistence tests (finding G1) — runs the REAL production code from index.html.
 *
 * Run:  node scripts/test-schedule-persistence.js
 *
 * A "reload" is simulated by saving through the real saveState() into an in-memory fake store,
 * then opening a NEW, independent engine instance and running the real loadUserWorkspace().
 * UI actions run the real handlers the page registers (build, copy, calendar link, manual edit,
 * smart alternative, refresh week, official save/view, quick reset).
 *
 * Synthetic data only. No Firebase module is loaded, no network is used: userDataService,
 * the official-schedule loaders and the calendar-link writer are in-memory fakes. The pure
 * functions of src/fairnessService.js are the real ones.
 *
 * The fake store mimics the production autosave: non-immediate saves stay PENDING (debounced)
 * until flushed or replaced; immediate saves cancel the pending one and commit at once.
 */

const assert = require("assert");
const path = require("path");
const { pathToFileURL } = require("url");
const { createEngine, createFakeElement, scheduleRows, PROJECT_ROOT } = require("./helpers/scheduling-engine-harness.js");

const NAMES = ["אורן", "גלעד", "דנה", "הילה", "זיו", "טל", "יעל"];
const PERIOD_START = "2026-11-01"; // Sunday, no holidays in the two weeks
const TUESDAY_WEEK0 = "2026-11-03";
const NO_ACTIVE_SCHEDULE_MESSAGE = "אין סידור פעיל. לחץ 'צור סידור' תחילה.";
const RESTORED_MESSAGE = "הסידור השמור שוחזר";
const RESTORED_CHANGED_MESSAGE = "הסידור השמור שוחזר — נתונים השתנו מאז יצירתו, מומלץ לבדוק או ליצור מחדש";

let fairness = null;

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function createFakeStore() {
  const committed = new Map();
  const writes = [];
  let pending = null;
  let failNextLoad = false;
  return {
    writes,
    doc(uid) { return committed.has(uid) ? JSON.parse(committed.get(uid)) : null; },
    put(uid, data) { committed.set(uid, JSON.stringify(data)); },
    hasPending() { return Boolean(pending); },
    flush() { if (pending) { committed.set(pending.uid, pending.json); pending = null; } },
    failNextLoad() { failNextLoad = true; },
    service: {
      async loadUserAppData(uid) {
        if (failNextLoad) { failNextLoad = false; throw new Error("simulated network error"); }
        return committed.has(uid) ? JSON.parse(committed.get(uid)) : null;
      },
      async saveUserAppData(uid, data, options = {}) {
        writes.push({ uid, immediate: Boolean(options.immediate), raw: data });
        const json = JSON.stringify(data);
        if (options.immediate) { pending = null; committed.set(uid, json); }
        else pending = { uid, json };
        return { success: true };
      },
      cancelPendingSave() { pending = null; }
    }
  };
}

function installApp(engine, store, ctx) {
  ctx.links = [];
  ctx.clipboard = [];
  ctx.confirms = [];
  ctx.officialSaves = ctx.officialSaves || [];
  if (ctx.confirmAnswer === undefined) ctx.confirmAnswer = true;
  engine.installServices({
    userDataService: store.service,
    fairnessService: {
      ...fairness,
      ...(ctx.fairnessOverrides || {}),
      loadOfficialSchedulesDocs: async () => JSON.parse(JSON.stringify(ctx.officialDocs || [])),
      saveOfficialScheduleDoc: async (uid, record) => { ctx.officialSaves.push(JSON.parse(JSON.stringify(record))); return { success: true }; }
    },
    scheduleExport: {
      createScheduleId: () => "test-schedule",
      employeeId: name => `emp-${name}`,
      createEmployeeExportLink: async payload => {
        ctx.links.push(JSON.parse(JSON.stringify(payload)));
        return "http://localhost/employee-calendar.html?id=test";
      }
    },
    calendarLinkUi: { setGeneratedLink({ link, inputEl }) { inputEl.value = link; }, showCopiedStatus() {} },
    navigator: { clipboard: { writeText: async text => { ctx.clipboard.push(text); } } },
    confirm: message => { ctx.confirms.push(message); return ctx.confirmAnswer; },
    alert: () => {}
  });
}

function spyGenerate(engine) {
  const spy = { calls: 0 };
  const original = engine.sandbox.generateSchedule;
  engine.sandbox.generateSchedule = (...args) => { spy.calls++; return original(...args); };
  return spy;
}

// ---------------------------------------------------------------------------
// App sessions
// ---------------------------------------------------------------------------

/** First session: configure synthetic workers, sign in, press "צור סידור". */
async function firstSession({ seed = 1, uid = "u1", store = createFakeStore(), ctx = {}, oneTimeRules = "" } = {}) {
  const engine = createEngine({ seed });
  const workers = NAMES.slice(0, 6).map(name => ({ name, min: 1, max: 3 }));
  engine.configure({ startDate: PERIOD_START, weekCount: 2, workers, oneTimeRules });
  workers.forEach(worker => engine.submitAllOpenDays(worker.name));
  installApp(engine, store, ctx);
  engine.setSession(uid, true);
  const spy = spyGenerate(engine);
  await engine.trigger("buildSchedule");
  return { engine, store, ctx, uid, spy };
}

/** A reload: a brand-new engine instance that loads the saved workspace through loadUserWorkspace. */
async function reopen(store, uid, ctx = {}, { seed = 101 } = {}) {
  const engine = createEngine({ seed });
  const saved = store.doc(uid);
  const names = (saved?.workers || []).map(worker => worker.name);
  // Cards as renderWorkers would create them; their values come from the saved workspace.
  engine.configure({ startDate: "", weekCount: 1, workers: names.map(name => ({ name, min: 0, max: 0 })) });
  installApp(engine, store, ctx);
  engine.setSession(uid, false);
  const spy = spyGenerate(engine);
  await engine.sandbox.loadUserWorkspace(uid);
  return { engine, spy, ctx };
}

const rowsOf = engine => scheduleRows(engine.state.currentSchedule);
const plainOf = engine => engine.element("plainResult").value;
const badgeOf = engine => engine.element("statusBadge").textContent;
const committedSnapshot = (store, uid) => store.doc(uid)?.scheduleSnapshot ?? null;
const liveAssignments = engine => JSON.parse(JSON.stringify(fairness.snapshotAssignments(engine.state.currentSchedule)));
const payloadCore = payload => ({ weeks: payload.weeks, employees: payload.employees, entries: payload.entries, whatsappText: payload.whatsappText });
// Creating a calendar link also copies the link itself to the clipboard; keep only WhatsApp copies.
const whatsappCopies = ctx => ctx.clipboard.filter(text => !text.startsWith("http"));
const withoutSavedAt = snapshot => { const { savedAt, ...rest } = snapshot || {}; return rest; };

async function applyManualEdit(engine, iso, first, second) {
  const panel = createFakeElement({
    querySelector: selector => (selector === '[data-slot="first"]' ? { value: first } : selector === '[data-slot="second"]' ? { value: second } : null)
  });
  const button = createFakeElement({ dataset: { iso }, closest: selector => (selector === ".manual-edit-panel" ? panel : null) });
  const target = createFakeElement({ closest: selector => (selector === ".apply-manual-override" ? button : null) });
  await engine.trigger("scheduleOutput", "click", { target });
}

async function applyAlternative(engine, iso, first, second) {
  const button = createFakeElement({ dataset: { iso, first, second } });
  const target = createFakeElement({ closest: selector => (selector === ".apply-alternative" ? button : null) });
  await engine.trigger("scheduleOutput", "click", { target });
}

async function refreshWeek(engine, week) {
  const button = createFakeElement({ dataset: { week: String(week) } });
  const target = createFakeElement({ closest: selector => (selector === ".refresh-week-schedule" ? button : null) });
  await engine.trigger("scheduleOutput", "click", { target });
}

/** Two workers (not the current pair) to put on a day. */
function otherPair(engine, iso) {
  const row = rowsOf(engine).find(item => item.iso === iso);
  const others = NAMES.slice(0, 6).filter(name => name !== row.first && name !== row.second);
  return [others[0], others[1]];
}

function shiftIso(iso, days) {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// 1 ------------------------------------------------------------------------
test("1. Reload restores the exact schedule and WhatsApp text without running the engine (5 seeds)", async () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const first = await firstSession({ seed });
    const rowsBefore = rowsOf(first.engine);
    const plainBefore = plainOf(first.engine);
    assert.ok(rowsBefore.length && plainBefore, `seed ${seed}: schedule built`);
    const { engine, spy } = await reopen(first.store, first.uid);
    assert.strictEqual(spy.calls, 0, `seed ${seed}: the engine must not run on load`);
    assert.deepStrictEqual(rowsOf(engine), rowsBefore, `seed ${seed}: identical schedule`);
    assert.strictEqual(plainOf(engine), plainBefore, `seed ${seed}: identical WhatsApp text`);
    assert.strictEqual(engine.state.restoredScheduleInputsChanged, false, `seed ${seed}: not flagged`);
    assert.strictEqual(badgeOf(engine), RESTORED_MESSAGE);
    // A second reload after saving again is still identical (no drift).
    engine.sandbox.saveState(true);
    const again = await reopen(first.store, first.uid);
    assert.deepStrictEqual(rowsOf(again.engine), rowsBefore, `seed ${seed}: identical after a second reload`);
  }
});

// 2 ------------------------------------------------------------------------
test("2. Manual edits are persisted and survive a reload", async () => {
  const first = await firstSession({ seed: 2 });
  const [a, b] = otherPair(first.engine, TUESDAY_WEEK0);
  await applyManualEdit(first.engine, TUESDAY_WEEK0, a, b);
  const rowsBefore = rowsOf(first.engine);
  const tuesday = rowsBefore.find(row => row.iso === TUESDAY_WEEK0);
  assert.deepStrictEqual([tuesday.first, tuesday.second], [a, b], "manual edit applied");
  const saved = committedSnapshot(first.store, first.uid).assignments.find(item => item.iso === TUESDAY_WEEK0);
  assert.deepStrictEqual([saved.slot1, saved.slot2], [a, b], "manual edit in the committed snapshot");
  const { engine, spy } = await reopen(first.store, first.uid);
  assert.strictEqual(spy.calls, 0);
  assert.deepStrictEqual(rowsOf(engine), rowsBefore);
  assert.ok(rowsOf(engine).find(row => row.iso === TUESDAY_WEEK0).manualOverride, "still marked as a manual edit");
  assert.strictEqual(plainOf(engine), plainOf(first.engine));
});

// 3 ------------------------------------------------------------------------
test("3. An approved smart alternative is persisted and survives a reload", async () => {
  const first = await firstSession({ seed: 3 });
  const iso = "2026-11-10";
  const [a, b] = otherPair(first.engine, iso);
  await applyAlternative(first.engine, iso, a, b);
  const rowsBefore = rowsOf(first.engine);
  const row = rowsBefore.find(item => item.iso === iso);
  assert.deepStrictEqual([row.first, row.second], [a, b], "alternative applied");
  assert.strictEqual(row.manualOverride, false, "an alternative is not a manual override");
  const saved = committedSnapshot(first.store, first.uid).assignments.find(item => item.iso === iso);
  assert.deepStrictEqual([saved.slot1, saved.slot2], [a, b], "alternative in the committed snapshot");
  const { engine } = await reopen(first.store, first.uid);
  assert.deepStrictEqual(rowsOf(engine), rowsBefore);
  assert.strictEqual(plainOf(engine), plainOf(first.engine));
});

// 4 ------------------------------------------------------------------------
test("4. The employee calendar link after a reload matches the schedule and WhatsApp text from before it", async () => {
  const first = await firstSession({ seed: 4 });
  await first.engine.trigger("createCalendarExportLink");
  assert.strictEqual(first.ctx.links.length, 1);
  const before = payloadCore(first.ctx.links[0]);
  assert.strictEqual(before.whatsappText, plainOf(first.engine).trim());
  const { engine, spy, ctx } = await reopen(first.store, first.uid);
  await engine.trigger("createCalendarExportLink");
  assert.strictEqual(spy.calls, 0, "no regeneration");
  assert.strictEqual(ctx.confirms.length, 0, "no confirmation needed for an unchanged schedule");
  assert.strictEqual(ctx.links.length, 1);
  assert.deepStrictEqual(payloadCore(ctx.links[0]), before, "same days, assignments, weeks, employees and WhatsApp text");
  await engine.trigger("copyResult");
  assert.deepStrictEqual(whatsappCopies(ctx), [plainOf(first.engine)], "WhatsApp copy is the same text");
});

// 5 ------------------------------------------------------------------------
test("5. No silent regeneration: without a saved schedule the link is blocked and the legacy WhatsApp text is kept", async () => {
  const first = await firstSession({ seed: 5 });
  const legacy = first.store.doc(first.uid);
  delete legacy.scheduleSnapshot; // a workspace saved by the previous version
  first.store.put(first.uid, legacy);
  const { engine, spy, ctx } = await reopen(first.store, first.uid);
  assert.strictEqual(engine.state.currentSchedule, null);
  assert.strictEqual(plainOf(engine), legacy.plainResult, "legacy WhatsApp text loaded as before");
  await engine.trigger("createCalendarExportLink");
  await engine.trigger("calendarExportLinkButton");
  await engine.trigger("openCalendarExportLink");
  assert.strictEqual(spy.calls, 0, "the engine never runs");
  assert.strictEqual(ctx.links.length, 0, "no calendar link is created");
  assert.strictEqual(engine.element("calendarExportStatus").textContent, NO_ACTIVE_SCHEDULE_MESSAGE);
  await engine.trigger("copyResult");
  assert.deepStrictEqual(ctx.clipboard, [legacy.plainResult], "existing WhatsApp text copied unchanged");
  assert.strictEqual(spy.calls, 0);

  // Empty workspace: copying shows the message instead of generating.
  const store = createFakeStore();
  const empty = createEngine({ seed: 9 });
  empty.configure({ startDate: PERIOD_START, weekCount: 1, workers: [{ name: "אורן", min: 1, max: 2 }] });
  const emptyCtx = {};
  installApp(empty, store, emptyCtx);
  const emptySpy = spyGenerate(empty);
  await empty.trigger("copyResult");
  await empty.trigger("createCalendarExportLink");
  assert.strictEqual(emptySpy.calls, 0);
  assert.deepStrictEqual(emptyCtx.clipboard, []);
  assert.strictEqual(badgeOf(empty), NO_ACTIVE_SCHEDULE_MESSAGE);
});

// 6 ------------------------------------------------------------------------
test("6. A legacy workspace (no snapshot) loads and re-saves exactly as before — no migration, no field changes", async () => {
  const first = await firstSession({ seed: 6 });
  const initial = first.store.doc(first.uid);
  delete initial.scheduleSnapshot;
  first.store.put(first.uid, initial);
  // Synthetic workers start without a saved color; the first legacy load assigns one. This happens
  // identically with the code before this change, so the comparison starts after that first cycle.
  (await reopen(first.store, first.uid)).engine.sandbox.saveState(true);
  const legacy = first.store.doc(first.uid);
  delete legacy.scheduleSnapshot;
  first.store.put(first.uid, legacy);
  const { engine } = await reopen(first.store, first.uid);
  engine.sandbox.saveState(true);
  const resaved = first.store.doc(first.uid);
  assert.strictEqual(resaved.scheduleSnapshot, null, "no snapshot is invented");
  const { scheduleSnapshot, ...rest } = resaved;
  assert.deepStrictEqual(rest, legacy, "every existing field is preserved unchanged");
});

// 7 ------------------------------------------------------------------------
test("7a. Changed inputs: the exact saved schedule is restored, flagged, and cannot be published without confirmation", async () => {
  const first = await firstSession({ seed: 7 });
  const rowsBefore = rowsOf(first.engine);
  const plainBefore = plainOf(first.engine);
  const doc = first.store.doc(first.uid);
  // After the schedule was created, one worker's availability changed (Tuesday now blocked).
  const worker = doc.workers.find(item => item.name === "אורן");
  worker.availability.submitted = worker.availability.submitted.filter(iso => iso !== TUESDAY_WEEK0);
  worker.availability.blocked = [...worker.availability.blocked, TUESDAY_WEEK0];
  first.store.put(first.uid, doc);

  const ctx = { confirmAnswer: false };
  const { engine, spy } = await reopen(first.store, first.uid, ctx);
  assert.strictEqual(spy.calls, 0, "never regenerated");
  assert.deepStrictEqual(rowsOf(engine), rowsBefore, "exact saved schedule shown");
  assert.strictEqual(plainOf(engine), plainBefore);
  assert.strictEqual(engine.state.restoredScheduleInputsChanged, true);
  assert.strictEqual(badgeOf(engine), RESTORED_CHANGED_MESSAGE);

  // Declined: nothing is published.
  await engine.trigger("createCalendarExportLink");
  await engine.trigger("copyResult");
  await engine.trigger("saveOfficialSchedule");
  assert.strictEqual(ctx.confirms.length, 3, "each publish action asks");
  assert.strictEqual(ctx.links.length, 0);
  assert.deepStrictEqual(ctx.clipboard, []);
  assert.strictEqual(ctx.officialSaves.length, 0);

  // Confirmed: the displayed schedule is published exactly as it is.
  ctx.confirmAnswer = true;
  await engine.trigger("createCalendarExportLink");
  await engine.trigger("copyResult");
  assert.strictEqual(ctx.links.length, 1);
  assert.strictEqual(ctx.links[0].whatsappText, plainBefore.trim());
  assert.deepStrictEqual(whatsappCopies(ctx), [plainBefore]);
  assert.strictEqual(spy.calls, 0);
});

test("7b. Changed one-time notes are also detected as changed inputs", async () => {
  const first = await firstSession({ seed: 8 });
  const doc = first.store.doc(first.uid);
  doc.oneTimeRules = "פז לא יכול יום שלישי 3.11";
  first.store.put(first.uid, doc);
  const { engine } = await reopen(first.store, first.uid);
  assert.strictEqual(engine.state.restoredScheduleInputsChanged, true);
});

test("7c. Changed period: the old schedule is not shown, publishing is blocked, and the saved snapshot is kept unchanged", async () => {
  const first = await firstSession({ seed: 9 });
  const doc = first.store.doc(first.uid);
  const originalSnapshot = JSON.parse(JSON.stringify(doc.scheduleSnapshot));
  doc.startDate = shiftIso(doc.startDate, 7);
  doc.detectedWeeks = doc.detectedWeeks.map(week => ({ start: shiftIso(week.start, 7), end: shiftIso(week.end, 7) }));
  doc.weeks = doc.weeks.map(week => ({ start: week.start ? shiftIso(week.start, 7) : "", end: week.end ? shiftIso(week.end, 7) : "" }));
  first.store.put(first.uid, doc);
  const { engine, spy, ctx } = await reopen(first.store, first.uid);
  assert.strictEqual(engine.state.currentSchedule, null, "not displayed for another period");
  await engine.trigger("createCalendarExportLink");
  assert.strictEqual(ctx.links.length, 0);
  assert.strictEqual(spy.calls, 0);
  engine.sandbox.saveState(true);
  assert.deepStrictEqual(committedSnapshot(first.store, first.uid), originalSnapshot, "snapshot carried forward, not deleted");
  // An explicit "צור סידור" for the new period replaces it.
  await engine.trigger("buildSchedule");
  assert.strictEqual(committedSnapshot(first.store, first.uid).startIso, shiftIso(originalSnapshot.startIso, 7));
});

// 8 ------------------------------------------------------------------------
test("8. Explicit regeneration still works and updates the saved snapshot ('צור סידור', 'רענן שבוע')", async () => {
  const first = await firstSession({ seed: 10 });
  const { engine, spy } = first;
  const callsBefore = spy.calls;
  await engine.trigger("buildSchedule");
  assert.ok(spy.calls > callsBefore, "'צור סידור' runs the engine");
  assert.deepStrictEqual(committedSnapshot(first.store, first.uid).assignments, liveAssignments(engine));
  const week0Before = rowsOf(engine).filter(row => row.week === 0);
  const callsBeforeRefresh = spy.calls;
  await refreshWeek(engine, 1);
  assert.ok(spy.calls > callsBeforeRefresh, "'רענן שבוע' runs the engine");
  assert.deepStrictEqual(rowsOf(engine).filter(row => row.week === 0), week0Before, "other week untouched");
  assert.deepStrictEqual(committedSnapshot(first.store, first.uid).assignments, liveAssignments(engine));

  // After a flagged restore, an explicit rebuild clears the flag.
  const doc = first.store.doc(first.uid);
  doc.oneTimeRules = "גלעד לא יכול יום שלישי 3.11";
  first.store.put(first.uid, doc);
  const reopened = await reopen(first.store, first.uid);
  assert.strictEqual(reopened.engine.state.restoredScheduleInputsChanged, true);
  await reopened.engine.trigger("buildSchedule");
  assert.strictEqual(reopened.engine.state.restoredScheduleInputsChanged, false);
  await reopened.engine.trigger("createCalendarExportLink");
  assert.strictEqual(reopened.ctx.confirms.length, 0, "no confirmation after an explicit rebuild");
  const afterRebuild = await reopen(first.store, first.uid);
  assert.strictEqual(afterRebuild.engine.state.restoredScheduleInputsChanged, false, "the rebuilt schedule matches its inputs");
});

// 9 ------------------------------------------------------------------------
test("9. Explicit resets clear the saved snapshot; a cancelled reset does not", async () => {
  const first = await firstSession({ seed: 11 });
  const snapshot = committedSnapshot(first.store, first.uid);
  first.ctx.confirmAnswer = false;
  await first.engine.trigger("quickReset");
  // (The handler still saves after a cancelled reset, as before; only the save time may differ.)
  assert.deepStrictEqual(withoutSavedAt(committedSnapshot(first.store, first.uid)), withoutSavedAt(snapshot), "cancelled reset keeps it");
  first.ctx.confirmAnswer = true;
  await first.engine.trigger("quickReset");
  assert.strictEqual(committedSnapshot(first.store, first.uid), null, "reset clears it");
  assert.strictEqual(first.store.doc(first.uid).plainResult, "");
  const { engine } = await reopen(first.store, first.uid);
  assert.strictEqual(engine.state.currentSchedule, null);
});

// 10 -----------------------------------------------------------------------
test("10. Corrupted, unknown-version or failing restores never crash and never delete the saved snapshot; failed loads never write", async () => {
  // a) corrupted and b) unknown future version: carried forward unchanged.
  for (const broken of [{ version: 1, startIso: 5, assignments: "x" }, { version: 2, startIso: "2026-11-01", future: true }]) {
    const first = await firstSession({ seed: 12 });
    const doc = first.store.doc(first.uid);
    doc.scheduleSnapshot = broken;
    first.store.put(first.uid, doc);
    const { engine, spy } = await reopen(first.store, first.uid);
    assert.strictEqual(engine.state.currentSchedule, null);
    assert.strictEqual(spy.calls, 0);
    assert.strictEqual(plainOf(engine), doc.plainResult, "saved WhatsApp text kept");
    engine.sandbox.saveState(true);
    assert.deepStrictEqual(committedSnapshot(first.store, first.uid), broken, "kept unchanged");
  }

  // c) the restore itself throws: no crash, text kept, snapshot kept.
  const first = await firstSession({ seed: 13 });
  const original = committedSnapshot(first.store, first.uid);
  const plain = first.store.doc(first.uid).plainResult;
  const ctx = { fairnessOverrides: { reconstructScheduleFromOfficial() { throw new Error("simulated restore failure"); } } };
  const { engine } = await reopen(first.store, first.uid, ctx);
  assert.strictEqual(engine.state.currentSchedule, null);
  assert.strictEqual(plainOf(engine), plain);
  engine.sandbox.saveState(true);
  assert.deepStrictEqual(committedSnapshot(first.store, first.uid), original);

  // d) the load fails (network error): it throws, and no save is ever written afterwards.
  const writesBefore = first.store.writes.length;
  const before = first.store.doc(first.uid);
  const failing = createEngine({ seed: 14 });
  failing.configure({ startDate: "", weekCount: 1, workers: before.workers.map(worker => ({ name: worker.name, min: 0, max: 0 })) });
  installApp(failing, first.store, {});
  failing.setSession(first.uid, false);
  first.store.failNextLoad();
  await assert.rejects(() => failing.sandbox.loadUserWorkspace(first.uid));
  failing.sandbox.saveState(true);
  await failing.trigger("buildSchedule");
  assert.strictEqual(first.store.writes.length, writesBefore, "no writes after a failed load");
  assert.deepStrictEqual(first.store.doc(first.uid), before);
});

// Warnings -----------------------------------------------------------------

const WARNING_SCENARIOS = [
  { name: "roomy (no warnings)", count: 6, min: 1, max: 3 },
  { name: "shortage: over max and below min", count: 2, min: 3, max: 2 },
  { name: "worker who did not submit availability", count: 4, min: 1, max: 3, unsubmitted: "דנה" },
  {
    name: "one-time notes: forced, unrecognized, conflicting",
    count: 5, min: 1, max: 2,
    // Phase 7 (KI-4): אורן's rule used to fail only because of KI-4 and is now honoured; the warning comes
    // from a rule that truly cannot be met (גלעד is blocked that day).
    oneTimeRules: "אורן חייב נייט 1 ביום שלישי 3.11\nזיו חייב נייט 1\nגלעד לא יכול יום שלישי 3.11\nגלעד חייב נייט 2 ביום שלישי 3.11",
    mustInclude: ["לא זוהה אילוץ חד פעמי", "החריג המחייב לא שובץ"]
  },
  { name: "N2-only workers leave N1 empty", count: 2, min: 0, max: 6, allNight2: true, mustInclude: ["נשארה משבצת חסרה"] }
];

async function warningSession(scenario, { seed = 3, store = createFakeStore(), uid = "u1" } = {}) {
  const engine = createEngine({ seed });
  const workers = NAMES.slice(0, scenario.count).map(name => ({ name, min: scenario.min, max: scenario.max, onlyNight2: Boolean(scenario.allNight2) }));
  engine.configure({ startDate: PERIOD_START, weekCount: 2, workers, oneTimeRules: scenario.oneTimeRules || "" });
  workers.forEach(worker => engine.submitAllOpenDays(worker.name));
  if (scenario.unsubmitted) engine.setAvailability(scenario.unsubmitted, { hasSubmitted: false, source: "unsubmitted" });
  const ctx = {};
  installApp(engine, store, ctx);
  engine.setSession(uid, true);
  await engine.trigger("buildSchedule");
  return { engine, store, uid, ctx };
}

test("Warnings: the exact warnings are restored after a reload — none lost, none duplicated (5 scenarios)", async () => {
  for (const scenario of WARNING_SCENARIOS) {
    const first = await warningSession(scenario);
    const before = [...first.engine.state.currentWarnings];
    for (const text of scenario.mustInclude || []) {
      assert.ok(before.some(warning => warning.includes(text)), `${scenario.name}: scenario produces '${text}'`);
    }
    assert.deepStrictEqual(committedSnapshot(first.store, first.uid).warnings, before, `${scenario.name}: warnings saved`);
    const { engine } = await reopen(first.store, first.uid);
    const after = [...engine.state.currentWarnings];
    assert.deepStrictEqual(after, before, `${scenario.name}: identical warnings, same order`);
    assert.strictEqual(new Set(after).size, after.length, `${scenario.name}: no duplicates`);
    // Colors are ignored: synthetic workers have no saved color in the first session (see test 6).
    const withoutColors = html => html.replace(/#[0-9a-f]{6}/gi, "#color");
    assert.strictEqual(withoutColors(engine.element("scheduleOutput").innerHTML), withoutColors(first.engine.element("scheduleOutput").innerHTML), `${scenario.name}: identical schedule view (per-day warnings included)`);
    assert.strictEqual(withoutColors(engine.element("scheduleWarnings").innerHTML), withoutColors(first.engine.element("scheduleWarnings").innerHTML), `${scenario.name}: identical health panel`);
    assert.strictEqual(engine.state.restoredScheduleInputsChanged, false, `${scenario.name}: not flagged`);
  }
});

test("Warnings: warnings shown with manual edits are restored exactly as shown", async () => {
  const first = await warningSession(WARNING_SCENARIOS[3]);
  await applyManualEdit(first.engine, "2026-11-09", "הילה", "זיו");
  const before = [...first.engine.state.currentWarnings];
  const { engine } = await reopen(first.store, first.uid);
  assert.deepStrictEqual([...engine.state.currentWarnings], before);
});

test("Warnings: an older snapshot without the 'warnings' field still restores (warnings recomputed, schedule identical)", async () => {
  const first = await warningSession(WARNING_SCENARIOS[1]);
  const doc = first.store.doc(first.uid);
  delete doc.scheduleSnapshot.warnings;
  first.store.put(first.uid, doc);
  const rowsBefore = rowsOf(first.engine);
  const { engine, spy } = await reopen(first.store, first.uid);
  assert.strictEqual(spy.calls, 0);
  assert.deepStrictEqual(rowsOf(engine), rowsBefore);
  assert.ok(engine.state.currentWarnings.length > 0, "recomputed warnings are shown");
  assert.strictEqual(new Set(engine.state.currentWarnings).size, engine.state.currentWarnings.length, "no duplicates");
  assert.strictEqual(badgeOf(engine), RESTORED_MESSAGE);
});

test("Warnings: an explicit 'צור סידור' replaces outdated warnings, in the view and in the saved snapshot", async () => {
  const first = await warningSession(WARNING_SCENARIOS[3]);
  const { engine } = await reopen(first.store, first.uid);
  assert.ok(engine.state.currentWarnings.some(warning => warning.includes("לא זוהה אילוץ חד פעמי")));
  engine.element("oneTimeRules").value = ""; // the manager removes the notes, then regenerates
  await engine.trigger("buildSchedule");
  const fresh = [...engine.state.currentWarnings];
  assert.ok(!fresh.some(warning => warning.includes("לא זוהה אילוץ חד פעמי") || warning.includes("החריג המחייב לא שובץ")), "outdated warnings gone");
  assert.deepStrictEqual(committedSnapshot(first.store, first.uid).warnings, fresh, "saved warnings replaced");
  const again = await reopen(first.store, first.uid);
  assert.deepStrictEqual([...again.engine.state.currentWarnings], fresh);
});

// Manual replacement candidates after a restore ----------------------------
// The candidate chips ("נייט 1: ..." / "נייט 2: ...") of every day's alternatives panel, by date.
function replacementCandidates(engine) {
  const result = {};
  for (const panel of engine.element("scheduleOutput").innerHTML.split('class="alternatives-panel"').slice(1)) {
    const iso = (panel.match(/data-iso="(\d{4}-\d{2}-\d{2})"/) || [])[1];
    const chips = label => {
      const line = (panel.match(new RegExp(`<strong>${label}:</strong>(.*?)</div>`, "s")) || [])[1] || "";
      return [...line.matchAll(/>([^<>]+)<\/span>/g)].map(match => match[1]);
    };
    if (iso) result[iso] = { n1: chips("נייט 1"), n2: chips("נייט 2") };
  }
  return result;
}

test("Restore: manual replacement candidates respect one-time notes; restoring changes no assignment and runs no generation", async () => {
  const scenario = {
    name: "one-time notes incl. 'יכול רק'", count: 6, min: 1, max: 3,
    oneTimeRules: "אורן חייב נייט 1 ביום שלישי 3.11\nגלעד לא יכול יום שלישי 3.11\nהילה יכול רק ביום רביעי 4.11"
  };
  const first = await warningSession(scenario);
  const before = replacementCandidates(first.engine);
  assert.ok(Object.keys(before).length > 0, "the schedule shows replacement panels");
  const savedBefore = JSON.parse(JSON.stringify(first.store.doc(first.uid)));
  const rowsBefore = rowsOf(first.engine);

  const { engine, spy } = await reopen(first.store, first.uid);
  const after = replacementCandidates(engine);
  assert.deepStrictEqual(after, before, "identical candidates for every day, before and after the reload");
  for (const [iso, { n1, n2 }] of Object.entries(after)) {
    if (iso === TUESDAY_WEEK0) assert.ok(!n1.includes("גלעד") && !n2.includes("גלעד"), "'לא יכול' blocks the worker on that day");
    if (iso !== "2026-11-04") assert.ok(!n1.includes("הילה") && !n2.includes("הילה"), `'יכול רק' blocks the worker on ${iso} (whole period, KD-2)`);
  }
  assert.strictEqual(spy.calls, 0, "no generation");
  assert.deepStrictEqual(rowsOf(engine), rowsBefore, "assignments unchanged");
  assert.strictEqual(plainOf(engine), first.engine.element("plainResult").value, "WhatsApp text unchanged");
  assert.deepStrictEqual(first.store.doc(first.uid), savedBefore, "nothing written while restoring");
  assert.strictEqual(engine.state.restoredScheduleInputsChanged, false);
});

// Fixed in Phase 7 ----------------------------------------------------------
// PE-1: a manual edit (or smart alternative) used to recompute the warnings with collectFinalWarnings()
//       only, dropping input warnings such as "לא זוהה אילוץ חד פעמי" and unmet mandatory shifts.
test("PE-1: input warnings survive manual edits and reloads; an unmet mandatory shift is re-checked after an edit", async () => {
  const first = await warningSession(WARNING_SCENARIOS[3]);
  const has = (engine, text) => engine.state.currentWarnings.some(warning => warning.includes(text));
  const UNRECOGNIZED = "לא זוהה אילוץ חד פעמי";
  const GILAD_UNMET = "גלעד חסום/ה לפי האילוצים ולכן החריג המחייב לא שובץ";
  assert.ok(has(first.engine, UNRECOGNIZED) && has(first.engine, GILAD_UNMET), "scenario produces both warnings");
  // An edit on an unrelated day keeps both.
  await applyManualEdit(first.engine, "2026-11-09", "הילה", "זיו");
  assert.ok(has(first.engine, UNRECOGNIZED), "input warning kept after a manual edit");
  assert.ok(has(first.engine, GILAD_UNMET), "unmet mandatory shift still reported");
  assert.strictEqual(new Set(first.engine.state.currentWarnings).size, first.engine.state.currentWarnings.length, "no duplicates");
  // After a reload, a further edit still keeps the input warning (saved with the snapshot).
  const { engine } = await reopen(first.store, first.uid);
  assert.ok(Array.isArray(committedSnapshot(first.store, first.uid).inputWarnings), "input warnings saved with the snapshot");
  await applyManualEdit(engine, "2026-11-10", "הילה", "זיו");
  assert.ok(has(engine, UNRECOGNIZED), "input warning kept after reload + edit");
  // The manager puts גלעד on Tuesday night 2 by hand: the mandatory-shift warning goes, the input warning stays.
  const tuesday = rowsOf(engine).find(row => row.iso === TUESDAY_WEEK0);
  const partner = [tuesday.first, tuesday.second, ...NAMES].find(name => name && name !== "גלעד");
  await applyManualEdit(engine, TUESDAY_WEEK0, partner, "גלעד");
  assert.strictEqual(rowsOf(engine).find(row => row.iso === TUESDAY_WEEK0).second, "גלעד");
  assert.ok(!engine.state.currentWarnings.some(warning => warning.startsWith("גלעד") && warning.includes("החריג המחייב")), "satisfied rule no longer warned");
  assert.ok(has(engine, UNRECOGNIZED), "input warning still kept");
  // A smart alternative also keeps the input warning.
  const [c, d] = otherPair(engine, "2026-11-11");
  await applyAlternative(engine, "2026-11-11", c, d);
  assert.ok(has(engine, UNRECOGNIZED), "input warning kept after a smart alternative");
});

// PE-2: 'הצג סידור רשמי' used to rebuild the official schedule without the one-time notes, so its
//       replacement panels could offer a worker a one-time note blocks on that day.
test("PE-2: 'הצג סידור רשמי' replacement candidates respect one-time notes", async () => {
  const scenario = {
    name: "one-time notes incl. 'יכול רק'", count: 6, min: 1, max: 3,
    oneTimeRules: "גלעד לא יכול יום שלישי 3.11\nהילה יכול רק ביום רביעי 4.11"
  };
  const { engine, ctx } = await warningSession(scenario);
  ctx.officialDocs = ctx.officialSaves;
  await engine.trigger("saveOfficialSchedule");
  assert.strictEqual(ctx.officialSaves.length, 1);
  await engine.trigger("resetManualOverrides");
  await engine.trigger("viewOfficialSchedule");
  assert.deepStrictEqual(liveAssignments(engine).map(item => [item.iso, item.slot1, item.slot2]),
    ctx.officialSaves[0].assignments.map(item => [item.iso, item.slot1, item.slot2]), "official schedule displayed");
  const candidates = replacementCandidates(engine);
  assert.ok(Object.keys(candidates).length > 0, "replacement panels shown");
  for (const [iso, { n1, n2 }] of Object.entries(candidates)) {
    if (iso === TUESDAY_WEEK0) assert.ok(!n1.includes("גלעד") && !n2.includes("גלעד"), "'לא יכול' blocks the worker on that day");
    if (iso !== "2026-11-04") assert.ok(!n1.includes("הילה") && !n2.includes("הילה"), `'יכול רק' blocks the worker on ${iso}`);
  }
});

// PE-3: a calendar link created earlier stayed on screen after the schedule changed, so the manager
//       could share a link that no longer matched the displayed schedule.
test("PE-3: the calendar link on screen is cleared whenever the displayed schedule changes", async () => {
  const { engine, ctx } = await firstSession({ seed: 17 });
  const link = () => engine.element("calendarExportLink").value;
  const makeLink = async () => {
    await engine.trigger("calendarExportLinkButton");
    assert.ok(link().startsWith("http"), "a link is shown");
  };
  await makeLink();
  const [a, b] = otherPair(engine, TUESDAY_WEEK0);
  await applyManualEdit(engine, TUESDAY_WEEK0, a, b);
  assert.strictEqual(link(), "", "cleared after a manual edit");
  await makeLink();
  const [c, d] = otherPair(engine, "2026-11-10");
  await applyAlternative(engine, "2026-11-10", c, d);
  assert.strictEqual(link(), "", "cleared after a smart alternative");
  await makeLink();
  await refreshWeek(engine, 0);
  assert.strictEqual(link(), "", "cleared after 'רענן שבוע'");
  await makeLink();
  await engine.trigger("buildSchedule");
  assert.strictEqual(link(), "", "cleared after 'צור סידור'");
  await engine.trigger("saveOfficialSchedule");
  ctx.officialDocs = ctx.officialSaves;
  await applyManualEdit(engine, TUESDAY_WEEK0, a, b);
  await makeLink();
  await engine.trigger("viewOfficialSchedule");
  assert.strictEqual(link(), "", "cleared after 'הצג סידור רשמי'");
  assert.strictEqual(engine.element("calendarExportLinkText").textContent, "כאן יופיע קישור לעובדים", "the existing placeholder text is shown");
});

// Extra --------------------------------------------------------------------
test("Pending autosave: after every schedule change the committed document already holds the latest schedule", async () => {
  const first = await firstSession({ seed: 15 });
  const { engine, store, uid, ctx } = first;
  const check = label => {
    assert.deepStrictEqual(committedSnapshot(store, uid).assignments, liveAssignments(engine), `${label}: committed snapshot is current`);
    assert.strictEqual(store.doc(uid).plainResult, plainOf(engine), `${label}: committed WhatsApp text is current`);
    store.flush(); // anything still pending must not be older
    assert.deepStrictEqual(committedSnapshot(store, uid).assignments, liveAssignments(engine), `${label}: still current after pending saves`);
  };
  check("build");
  const [a, b] = otherPair(engine, TUESDAY_WEEK0);
  await applyManualEdit(engine, TUESDAY_WEEK0, a, b);
  check("manual edit");
  const [c, d] = otherPair(engine, "2026-11-10");
  await applyAlternative(engine, "2026-11-10", c, d);
  check("smart alternative");
  await refreshWeek(engine, 0);
  check("refresh week");
  await engine.trigger("saveOfficialSchedule");
  assert.strictEqual(ctx.officialSaves.length, 1);
  ctx.officialDocs = ctx.officialSaves;
  await engine.trigger("resetManualOverrides");
  check("reset manual edits");
  await engine.trigger("viewOfficialSchedule");
  assert.deepStrictEqual(liveAssignments(engine).map(item => [item.iso, item.slot1, item.slot2]),
    ctx.officialSaves[0].assignments.map(item => [item.iso, item.slot1, item.slot2]), "official schedule displayed");
  check("view official schedule");
});

test("Saved data is valid for Firestore: no undefined values, no nested arrays, small size", async () => {
  const first = await firstSession({ seed: 16 });
  const raw = first.store.writes[first.store.writes.length - 1].raw;
  const problems = [];
  const walk = (value, where, parentIsArray) => {
    if (value === undefined) problems.push(`${where}: undefined`);
    else if (Array.isArray(value)) {
      if (parentIsArray) problems.push(`${where}: nested array`);
      value.forEach((item, index) => walk(item, `${where}[${index}]`, true));
    } else if (value && typeof value === "object") {
      Object.entries(value).forEach(([key, item]) => walk(item, `${where}.${key}`, false));
    }
  };
  walk(raw.scheduleSnapshot, "scheduleSnapshot", false);
  assert.deepStrictEqual(problems, []);
  const size = Buffer.byteLength(JSON.stringify(raw.scheduleSnapshot));
  assert.ok(size < 20000, `snapshot size ${size} bytes`);
});

test("Signing in as another user never carries the previous user's snapshot", async () => {
  const first = await firstSession({ seed: 17 });
  assert.ok(first.engine.state.scheduleSnapshot);
  await first.engine.sandbox.loadUserWorkspace("someone-else"); // empty workspace
  first.engine.setSession("someone-else", first.engine.session().hydrated);
  assert.strictEqual(first.engine.state.scheduleSnapshot, null);
  assert.strictEqual(first.engine.state.currentSchedule, null);
});

// ---------------------------------------------------------------------------

(async () => {
  fairness = await import(pathToFileURL(path.join(PROJECT_ROOT, "src", "fairnessService.js")).href);
  const started = Date.now();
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
      console.log(String(error.stack || error).split("\n").slice(0, 10).map(line => `    ${line}`).join("\n"));
    }
  }
  console.log("\n=================================================");
  console.log("Schedule Persistence Test Summary");
  console.log("=================================================");
  console.log(`Total:     ${tests.length}`);
  console.log(`Passed:    ${passed}`);
  console.log(`Failed:    ${failed}`);
  console.log(`Duration:  ${((Date.now() - started) / 1000).toFixed(1)}s`);
  process.exitCode = failed ? 1 : 0;
})();
