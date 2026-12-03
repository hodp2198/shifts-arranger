/**
 * Scheduling Engine Tests — runs the REAL production engine from index.html.
 *
 * Run:  node scripts/test-scheduling-engine.js
 *
 * - Loads index.html's inline engine + hebcal + calendarRules + constraintParser +
 *   workerAvailability into an isolated vm (see scripts/helpers/scheduling-engine-harness.js).
 * - Synthetic data only. Network is disabled inside the sandbox. No Firebase code is loaded.
 * - Randomness is seeded, so every run is reproducible.
 *
 * Categories:
 *   HARD     – rules the engine must never break (automatic scheduling).
 *   SOFT     – preferences the engine pursues when possible.
 *   MANUAL   – explicit manual edits by the manager (may break rules, must warn).
 *   ONE-TIME – one-time notes ("חייב", "לא יכול", "יכול רק", "אם חסר").
 *   CALENDAR – delivery-day rules (Friday, holiday eves, holidays, Saturday).
 *   LIMITS   – impossible / degenerate inputs.
 *   SEED     – controlled randomness and reproducibility.
 *
 * Known issues:
 *   A test registered with `knownIssue` asserts the CORRECT / stated business behavior.
 *   It is expected to FAIL today and is reported separately as a known failure — it is never
 *   skipped and never rewritten to accept the current behavior. If such a test starts passing,
 *   the run fails with "UNEXPECTED PASS" so the issue can be reviewed and reclassified.
 */

const assert = require("assert");
const vm = require("vm");
const { createEngine, scheduleRows, weeklyCounts } = require("./helpers/scheduling-engine-harness.js");

// ---------------------------------------------------------------------------
// Minimal runner
// ---------------------------------------------------------------------------

const tests = [];
function test(category, name, fn, options = {}) {
  tests.push({ category, name, fn, knownIssue: options.knownIssue || null });
}

const KNOWN_ISSUES = {};

// Confirmed business rules (decided by the owner; mandatory tests):
//   KD-2 (confirmed): a one-time 'X יכול רק ביום Y' note applies to the ENTIRE scheduling period —
//   X may be scheduled only on Y, in every week (applyOnlyRules blocks all other period days).

// Fixed issues kept as mandatory regression tests (must always pass):
//   KI-2 (fixed): a one-time 'X יכול רק ביום ...' note crashed schedule generation with
//   "ReferenceError: Cannot access 'parsed' before initialization" (inner `const parsed` shadowed the
//   outer one in applyOneTimeNotesToWorkerConstraints). Introduced in commit 661b4b2.
//   KI-3 (fixed): a one-time 'X רק אם חסר ביום ...' note was read as 'available only' (the word 'רק'),
//   so no backup rule was created and X was fully blocked (or, if X had submitted, pinned to that day).
//   'רק אם חסר' must behave exactly like 'אם חסר'.
//   KI-1 (fixed, Phase 7): the preference against consecutive shifts now also applies across a week
//   boundary (Saturday → Sunday), with the same weights; it stays a preference, not a restriction.
//   KI-4 (fixed, Phase 7): optimisation could move a worker off a mandatory one-time shift to another day
//   of the same week; the rule then failed at the weekly maximum with a misleading 'blocked by
//   constraints' warning. The other, non-mandatory shift is now handed to a valid replacement.
//   KD-1 (decided, Phase 7): a Thursday whose Friday is a holiday eve is a normal working night (Friday
//   morning has deliveries, like a regular Friday before Shabbat); Friday itself stays closed.

// ---------------------------------------------------------------------------
// Synthetic fixtures
// ---------------------------------------------------------------------------

// Synthetic names chosen so they never contain Hebrew day words/letters used by the parsers
// (e.g. "רק", "שני", standalone day letters).
const NAMES = ["אורן", "גלעד", "דנה", "הילה", "זיו", "טל", "יעל", "נועה", "עומר", "פז"];
const PERIOD_START = "2026-11-01"; // Sunday. 1.11–14.11.2026 contains no holidays.
const SEEDS = Array.from({ length: 25 }, (_, index) => index + 1);
const TUESDAY_WEEK0 = "2026-11-03";

function testRandom(seed) {
  let a = (seed * 9301 + 49297) >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roomyEngine(seed, { count = 8, min = 1, max = 2, weekCount = 2, extra = {} } = {}) {
  const engine = createEngine({ seed });
  const workers = NAMES.slice(0, count).map(name => ({ name, min, max, ...(extra[name] || {}) }));
  engine.configure({ startDate: PERIOD_START, weekCount, workers });
  workers.forEach(worker => engine.submitAllOpenDays(worker.name));
  return { engine, workers };
}

/**
 * Random but reproducible scenario mixing every worker type.
 * Returns the engine plus the exact inputs, so invariants are checked against inputs
 * (independent oracle), not against the engine's own internal state.
 */
function randomScenario(seed) {
  const rand = testRandom(seed);
  const engine = createEngine({ seed });
  const workers = NAMES.slice(0, 8).map((name, index) => {
    const min = Math.floor(rand() * 3);
    const max = Math.max(min, 1 + Math.floor(rand() * 3));
    return { name, min, max, onlyNight2: index === 1 };
  });
  workers[2].max = 0; workers[2].min = 0;            // max 0 → never schedulable
  engine.configure({ startDate: PERIOD_START, weekCount: 2, workers });

  const openDays = engine.openDays().map(day => day.iso);
  const input = {};
  workers.forEach((worker, index) => {
    if (index === 3) {                               // never submitted availability
      engine.setAvailability(worker.name, { hasSubmitted: false, source: "unsubmitted" });
      input[worker.name] = { hasSubmitted: false, submitted: new Set(), blocked: new Set() };
      return;
    }
    const submitted = []; const blocked = []; const preferred = []; const avoid = [];
    for (const iso of openDays) {
      const roll = rand();
      if (roll < 0.65) submitted.push(iso);
      else if (roll < 0.85) blocked.push(iso);
    }
    submitted.forEach(iso => { const r = rand(); if (r < 0.1) preferred.push(iso); else if (r < 0.2) avoid.push(iso); });
    engine.setAvailability(worker.name, { submitted, blocked, preferred, avoid });
    input[worker.name] = { hasSubmitted: true, submitted: new Set(submitted), blocked: new Set(blocked) };
  });
  return { engine, workers, input };
}

/** Independent hard-rule oracle. Returns a list of violations (empty = OK). */
function hardViolations(rows, workers, input) {
  const byName = new Map(workers.map(worker => [worker.name, worker]));
  const violations = [];
  for (const row of rows) {
    if (row.closed) {
      if (row.first || row.second) violations.push(`${row.iso}: assignment on a closed day`);
      continue;
    }
    if (row.first && row.first === row.second) violations.push(`${row.iso}: ${row.first} in both N1 and N2`);
    for (const [slot, name] of [[1, row.first], [2, row.second]]) {
      if (!name) continue;
      const worker = byName.get(name);
      if (!worker) { violations.push(`${row.iso}: unknown worker ${name}`); continue; }
      const given = input[name];
      if (worker.max === 0) violations.push(`${row.iso}: ${name} has max 0`);
      if (slot === 1 && worker.onlyNight2) violations.push(`${row.iso}: N2-only ${name} in N1`);
      if (!given.hasSubmitted) violations.push(`${row.iso}: ${name} never submitted availability`);
      if (given.blocked.has(row.iso)) violations.push(`${row.iso}: ${name} blocked this day`);
      if (!given.submitted.has(row.iso)) violations.push(`${row.iso}: ${name} did not submit this day`);
    }
  }
  return violations;
}

function shiftsOf(rows, name) {
  return rows.filter(row => !row.closed && (row.first === name || row.second === name));
}

function consecutivePairs(rows, name) {
  const days = shiftsOf(rows, name);
  const pairs = [];
  for (let index = 1; index < days.length; index++) {
    const gap = (Date.parse(days[index].iso) - Date.parse(days[index - 1].iso)) / 86400000;
    if (gap === 1) pairs.push([days[index - 1], days[index]]);
  }
  return pairs;
}

// ---------------------------------------------------------------------------
// HARD constraints
// ---------------------------------------------------------------------------

test("HARD", "All hard rules hold in 25 random mixed scenarios (blocked, unsubmitted day, unsubmitted worker, N2-only, max 0, duplicates, closed days)", async () => {
  const failures = [];
  for (const seed of SEEDS) {
    const { engine, workers, input } = randomScenario(seed);
    const result = await engine.build();
    const violations = hardViolations(scheduleRows(result.schedule), workers, input);
    if (violations.length) failures.push(`seed ${seed}: ${violations.join("; ")}`);
  }
  assert.deepStrictEqual(failures, []);
});

test("HARD", "A blocked day is never assigned, even when it leaves a slot empty", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const engine = createEngine({ seed });
    const workers = NAMES.slice(0, 3).map(name => ({ name, min: 1, max: 6 }));
    engine.configure({ startDate: PERIOD_START, weekCount: 1, workers });
    engine.submitAllOpenDays("אורן", { blocked: [TUESDAY_WEEK0] });
    engine.submitAllOpenDays("גלעד", { blocked: [TUESDAY_WEEK0] });
    engine.submitAllOpenDays("דנה");
    const rows = scheduleRows((await engine.build()).schedule);
    const tuesday = rows.find(row => row.iso === TUESDAY_WEEK0);
    assert.ok(![tuesday.first, tuesday.second].includes("אורן"), `seed ${seed}`);
    assert.ok(![tuesday.first, tuesday.second].includes("גלעד"), `seed ${seed}`);
    assert.deepStrictEqual([tuesday.first, tuesday.second].filter(Boolean), ["דנה"], `seed ${seed}`);
  }
});

test("HARD", "Blocked wins over submitted when a restored record lists the same day in both", async () => {
  // deserializeAvailability restores saved lists verbatim, so an inconsistent saved record is possible.
  for (const seed of SEEDS.slice(0, 10)) {
    const engine = createEngine({ seed });
    const workers = NAMES.slice(0, 3).map(name => ({ name, min: 1, max: 6 }));
    engine.configure({ startDate: PERIOD_START, weekCount: 1, workers });
    const allOpen = engine.openDays().map(day => day.iso);
    engine.setAvailability("אורן", { submitted: allOpen, blocked: [TUESDAY_WEEK0] });
    engine.setAvailability("גלעד", { submitted: allOpen, blocked: [TUESDAY_WEEK0] });
    engine.submitAllOpenDays("דנה");
    const rows = scheduleRows((await engine.build()).schedule);
    const tuesday = rows.find(row => row.iso === TUESDAY_WEEK0);
    assert.deepStrictEqual([tuesday.first, tuesday.second].filter(Boolean), ["דנה"], `seed ${seed}`);
  }
});

test("HARD", "An N2-only worker is never placed in N1, even when N1 stays empty", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const engine = createEngine({ seed });
    const workers = [{ name: "אורן", min: 0, max: 6, onlyNight2: true }, { name: "גלעד", min: 0, max: 6, onlyNight2: true }];
    engine.configure({ startDate: PERIOD_START, weekCount: 1, workers });
    workers.forEach(worker => engine.submitAllOpenDays(worker.name));
    const result = await engine.build();
    for (const row of scheduleRows(result.schedule).filter(item => !item.closed)) {
      assert.strictEqual(row.first, null, `seed ${seed} ${row.iso}: N1 must stay empty`);
      assert.ok(row.second, `seed ${seed} ${row.iso}: N2 should be filled`);
    }
    assert.ok(result.warnings.some(warning => warning.includes("נשארה משבצת חסרה")), "missing-slot warning expected");
  }
});

test("HARD", "The same worker never fills both N1 and N2 of a day (single available worker)", async () => {
  const engine = createEngine({ seed: 5 });
  engine.configure({ startDate: PERIOD_START, weekCount: 1, workers: [{ name: "אורן", min: 0, max: 6 }, { name: "גלעד", min: 0, max: 6 }] });
  engine.submitAllOpenDays("אורן");
  engine.setAvailability("גלעד", { submitted: [], blocked: engine.openDays().map(day => day.iso) });
  const rows = scheduleRows((await engine.build()).schedule).filter(row => !row.closed);
  for (const row of rows) {
    assert.notStrictEqual(row.first, row.second, row.iso);
    assert.strictEqual([row.first, row.second].filter(Boolean).length, 1, `${row.iso}: exactly one slot filled`);
  }
});

test("HARD", "A worker who has not submitted availability is never scheduled automatically", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const { engine } = roomyEngine(seed, { count: 4 });
    engine.setAvailability("אורן", { hasSubmitted: false, source: "unsubmitted" });
    const rows = scheduleRows((await engine.build()).schedule);
    assert.strictEqual(shiftsOf(rows, "אורן").length, 0, `seed ${seed}`);
  }
});

test("HARD", "Manual availability mode starts with every day closed (worker not scheduled until days are opened)", async () => {
  const { engine } = roomyEngine(2, { count: 4 });
  const availability = engine.sandbox.getWorkerAvailability("אורן");
  engine.sandbox.WorkerAvailability.startManualAvailability(availability, engine.sandbox.getScheduleDays());
  const rows = scheduleRows((await engine.build()).schedule);
  assert.strictEqual(shiftsOf(rows, "אורן").length, 0);
});

test("HARD", "A worker with max 0 is never scheduled, not even to cover a shortage", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const engine = createEngine({ seed });
    const workers = [{ name: "אורן", min: 0, max: 0 }, { name: "גלעד", min: 0, max: 1 }];
    engine.configure({ startDate: PERIOD_START, weekCount: 1, workers });
    workers.forEach(worker => engine.submitAllOpenDays(worker.name));
    const rows = scheduleRows((await engine.build()).schedule);
    assert.strictEqual(shiftsOf(rows, "אורן").length, 0, `seed ${seed}`);
  }
});

test("HARD", "A worker whose participation checkbox is off is not scheduled", async () => {
  const engine = createEngine({ seed: 4 });
  const workers = NAMES.slice(0, 4).map((name, index) => ({ name, min: 1, max: 3, active: index !== 0 }));
  engine.configure({ startDate: PERIOD_START, weekCount: 2, workers });
  workers.forEach(worker => engine.submitAllOpenDays(worker.name));
  const rows = scheduleRows((await engine.build()).schedule);
  assert.strictEqual(shiftsOf(rows, "אורן").length, 0);
});

// ---------------------------------------------------------------------------
// Minimum / maximum limits (exact existing rules)
// ---------------------------------------------------------------------------
// Existing rule (index.html chooseWorker / fillMissingSlots / enforceMaximumCaps, commit ec46fca
// "Restrict over max to shortages"): the weekly max may be exceeded ONLY to fill a slot that would
// otherwise stay empty, and only when no eligible worker under their max exists for that slot.
// Every such case must produce a warning. These tests verify exactly that — the warning alone is
// never accepted as permission.

test("HARD", "Weekly max is respected whenever enough workers are available (25 seeds)", async () => {
  for (const seed of SEEDS) {
    const { engine, workers } = roomyEngine(seed, { count: 8, min: 1, max: 2 });
    const result = await engine.build();
    for (const [key, count] of weeklyCounts(result.schedule)) {
      const [name] = key.split("|");
      assert.ok(count <= workers.find(worker => worker.name === name).max, `seed ${seed}: ${key} = ${count}`);
    }
    assert.ok(!result.warnings.some(warning => warning.includes("מעל המקסימום")), `seed ${seed}: unexpected over-max warning`);
  }
});

test("HARD", "Over-max happens only when no eligible under-max alternative exists for that slot (25 random scenarios)", async () => {
  const failures = [];
  for (const seed of SEEDS) {
    const { engine, workers, input } = randomScenario(seed);
    const result = await engine.build();
    const rows = scheduleRows(result.schedule).filter(row => !row.closed);
    const counts = weeklyCounts(result.schedule);
    const count = (name, week) => counts.get(`${name}|${week}`) || 0;
    for (const worker of workers) {
      for (const week of [0, 1]) {
        if (count(worker.name, week) <= worker.max) continue;
        for (const row of rows.filter(item => item.week === week)) {
          for (const [slot, name, other] of [[1, row.first, row.second], [2, row.second, row.first]]) {
            if (name !== worker.name) continue;
            const alternative = workers.find(candidate => candidate.name !== name
              && candidate.name !== other
              && candidate.max > 0
              && count(candidate.name, week) < candidate.max
              && input[candidate.name].hasSubmitted
              && input[candidate.name].submitted.has(row.iso)
              && !input[candidate.name].blocked.has(row.iso)
              && !(slot === 1 && candidate.onlyNight2));
            if (alternative) failures.push(`seed ${seed} ${row.iso} N${slot}: ${name} over max while ${alternative.name} was available under max`);
          }
        }
      }
    }
  }
  assert.deepStrictEqual(failures, []);
});

test("HARD", "Every over-max assignment is accompanied by an over-max warning (shortage scenario)", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const engine = createEngine({ seed });
    const workers = [{ name: "אורן", min: 0, max: 2 }, { name: "גלעד", min: 0, max: 2 }];
    engine.configure({ startDate: PERIOD_START, weekCount: 1, workers });
    workers.forEach(worker => engine.submitAllOpenDays(worker.name));
    const result = await engine.build();
    for (const [key, count] of weeklyCounts(result.schedule)) {
      const [name] = key.split("|");
      if (count > 2) {
        assert.ok(result.warnings.some(warning => warning.includes(name) && warning.includes("מעל המקסימום")),
          `seed ${seed}: ${name} has ${count} shifts without an over-max warning`);
      }
    }
  }
});

test("SOFT", "Weekly minimum is reached when the worker submitted enough days and capacity allows (25 seeds)", async () => {
  for (const seed of SEEDS) {
    const { engine } = roomyEngine(seed, { count: 6, min: 2, max: 3 });
    const result = await engine.build();
    const counts = weeklyCounts(result.schedule);
    for (const name of NAMES.slice(0, 6)) {
      for (const week of [0, 1]) {
        assert.ok((counts.get(`${name}|${week}`) || 0) >= 2, `seed ${seed}: ${name} week ${week} below min`);
      }
    }
  }
});

test("HARD", "Every below-minimum result is reported with a warning", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const { engine } = roomyEngine(seed, { count: 4, min: 1, max: 3 });
    engine.setAvailability("אורן", { submitted: [TUESDAY_WEEK0], blocked: engine.openDays().map(day => day.iso).filter(iso => iso !== TUESDAY_WEEK0) });
    engine.sandbox.document.querySelectorAll(".worker")[0].parts[".min-shifts"].value = "2";
    const result = await engine.build();
    const counts = weeklyCounts(result.schedule);
    for (const week of [0, 1]) {
      if ((counts.get(`אורן|${week}`) || 0) < 2) {
        assert.ok(result.warnings.some(warning => warning.includes("אורן") && warning.includes("פחות מהמינימום")), `seed ${seed} week ${week}`);
      }
    }
  }
});

test("HARD", "Weekly counters reset at the week boundary (max 1 → at most one shift per week)", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    // Capacity without אורן: 7 workers × max 2 = 14 ≥ 12 slots per week, so no shortage forces over-max.
    const { engine } = roomyEngine(seed, { count: 8, min: 0, max: 2, extra: { "אורן": { min: 1, max: 1 } } });
    const counts = weeklyCounts((await engine.build()).schedule);
    assert.strictEqual(counts.get("אורן|0") || 0, 1, `seed ${seed} week 0`);
    assert.strictEqual(counts.get("אורן|1") || 0, 1, `seed ${seed} week 1`);
  }
});

test("HARD", "min > max is normalized by raising max to min (existing UI rule)", () => {
  const engine = createEngine({ seed: 1 });
  engine.configure({ startDate: PERIOD_START, weekCount: 1, workers: [{ name: "אורן", min: 3, max: 1 }] });
  engine.submitAllOpenDays("אורן");
  const worker = engine.sandbox.getAllWorkersData()[0];
  assert.strictEqual(worker.min, 3);
  assert.strictEqual(worker.max, 3);
});

// ---------------------------------------------------------------------------
// N1 / N2 and SOFT preferences
// ---------------------------------------------------------------------------

test("HARD", "Every open day gets two different workers when enough are available (25 seeds)", async () => {
  for (const seed of SEEDS) {
    const { engine } = roomyEngine(seed);
    const rows = scheduleRows((await engine.build()).schedule).filter(row => !row.closed);
    assert.strictEqual(rows.length, 12);
    for (const row of rows) {
      assert.ok(row.first && row.second && row.first !== row.second, `seed ${seed} ${row.iso}`);
    }
  }
});

test("SOFT", "N1/N2 split stays balanced per worker (|N1 − N2| ≤ 2) in a roomy scenario (25 seeds)", async () => {
  for (const seed of SEEDS) {
    const { engine } = roomyEngine(seed);
    const rows = scheduleRows((await engine.build()).schedule);
    for (const name of NAMES.slice(0, 8)) {
      const n1 = rows.filter(row => row.first === name).length;
      const n2 = rows.filter(row => row.second === name).length;
      assert.ok(Math.abs(n1 - n2) <= 2, `seed ${seed}: ${name} N1=${n1} N2=${n2}`);
    }
  }
});

test("SOFT", "Preferred days are honored in most runs; avoided days are rarely used", async () => {
  let preferredHits = 0;
  let avoidedHits = 0;
  for (const seed of SEEDS) {
    const { engine } = roomyEngine(seed);
    engine.submitAllOpenDays("אורן", { preferred: [TUESDAY_WEEK0] });
    engine.submitAllOpenDays("גלעד", { avoid: [TUESDAY_WEEK0] });
    const tuesday = scheduleRows((await engine.build()).schedule).find(row => row.iso === TUESDAY_WEEK0);
    if ([tuesday.first, tuesday.second].includes("אורן")) preferredHits++;
    if ([tuesday.first, tuesday.second].includes("גלעד")) avoidedHits++;
  }
  assert.ok(preferredHits >= 20, `preferred honored ${preferredHits}/25`);
  assert.ok(avoidedHits <= 5, `avoided day used ${avoidedHits}/25`);
});

// ---------------------------------------------------------------------------
// Consecutive shifts and week boundaries
// ---------------------------------------------------------------------------

test("SOFT", "No consecutive-day shifts inside a week when alternatives exist (25 seeds)", async () => {
  const found = [];
  for (const seed of SEEDS) {
    const { engine } = roomyEngine(seed);
    const rows = scheduleRows((await engine.build()).schedule);
    for (const name of NAMES.slice(0, 8)) {
      consecutivePairs(rows, name)
        .filter(([a, b]) => a.week === b.week)
        .forEach(([a, b]) => found.push(`seed ${seed}: ${name} ${a.iso}→${b.iso}`));
    }
  }
  assert.deepStrictEqual(found, []);
});

test("SOFT", "No Saturday→Sunday consecutive shifts across the week boundary when alternatives exist (25 seeds)", async () => {
  const found = [];
  for (const seed of SEEDS) {
    const { engine } = roomyEngine(seed);
    const rows = scheduleRows((await engine.build()).schedule);
    for (const name of NAMES.slice(0, 8)) {
      consecutivePairs(rows, name)
        .filter(([a, b]) => a.week !== b.week)
        .forEach(([a, b]) => found.push(`seed ${seed}: ${name} ${a.iso}→${b.iso}`));
    }
  }
  assert.deepStrictEqual(found, []);
});

// ---------------------------------------------------------------------------
// CALENDAR / delivery-day rules
// ---------------------------------------------------------------------------
// Stated business rules (each night shift serves the NEXT day's deliveries):
//   Friday is always closed. Saturday works only if Sunday has deliveries. Holiday eves are closed.
//   A holiday works only if the following day has deliveries.
// Oracle: day X is open ⇔ X is not Friday and X+1 is a delivery day, where a delivery day is any
// day that is not Saturday and not a full holiday (Yom Tov) or Yom HaAtzmaut.
// Derived from the stated rules: ordinary Thursdays are working days, so Friday is a delivery day.

function deliveryOracle(engine) {
  const hebcal = engine.sandbox.hebcal;
  const SandboxDate = vm.runInContext("Date", engine.sandbox);
  const isNoDeliveryHoliday = date => (hebcal.getHolidaysOnDate(date, true) || [])
    .some(event => (event.getFlags() & hebcal.flags.CHAG) || /Yom HaAtzma/i.test(event.getDesc()));
  const isDeliveryDay = date => date.getDay() !== 6 && !isNoDeliveryHoliday(date);
  return day => {
    const next = new SandboxDate(day.date.getTime());
    next.setDate(next.getDate() + 1);
    return day.dayIndex !== 5 && isDeliveryDay(next);
  };
}

function calendarScan(fromYear, toYear) {
  const engine = createEngine({ seed: 1 });
  const expectedOpen = deliveryOracle(engine);
  const mismatches = [];
  let checked = 0;
  const cursor = new Date(fromYear, 0, 1, 12);
  while (cursor.getDay() !== 0) cursor.setDate(cursor.getDate() + 1);
  while (cursor.getFullYear() <= toYear) {
    const iso = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}-${String(cursor.getDate()).padStart(2, "0")}`;
    engine.configure({ startDate: iso, weekCount: 1, workers: [] });
    for (const day of engine.days()) {
      checked++;
      const open = expectedOpen(day);
      if (open === day.closed) {
        mismatches.push({ iso: day.iso, dayIndex: day.dayIndex, engine: day.closed ? "closed" : "open", rule: open ? "open" : "closed", title: day.dayType.title || "" });
      }
    }
    cursor.setDate(cursor.getDate() + 7);
  }
  return { checked, mismatches };
}

const isThursdayBeforeFridayEve = mismatch => mismatch.dayIndex === 4 && mismatch.engine === "closed" && mismatch.rule === "open";

test("CALENDAR", "Friday is never a schedule day and never assigned", async () => {
  const { engine } = roomyEngine(3);
  const days = engine.days();
  assert.ok(days.every(day => day.dayIndex !== 5));
  assert.ok(days.every(day => new Date(`${day.iso}T12:00:00`).getDay() !== 5));
  const rows = scheduleRows((await engine.build()).schedule);
  assert.ok(rows.every(row => new Date(`${row.iso}T12:00:00`).getDay() !== 5));
});

test("CALENDAR", "Delivery rules hold for every schedule day 2026–2035 (KD-1 decided: no exceptions)", () => {
  const { checked, mismatches } = calendarScan(2026, 2035);
  assert.ok(checked > 3000);
  assert.deepStrictEqual(mismatches, []);
});

test("CALENDAR", "Thursday before a Friday holiday eve (holiday on Saturday) is a working day per the stated delivery rules", () => {
  const { mismatches } = calendarScan(2026, 2035);
  assert.deepStrictEqual(mismatches.filter(isThursdayBeforeFridayEve).map(mismatch => mismatch.iso), []);
});

test("CALENDAR", "Concrete delivery-rule examples (Rosh Hashana 2026, Yom Kippur 2026, Shavuot 2029, Yom HaAtzmaut 2026)", () => {
  const engine = createEngine({ seed: 1 });
  const status = (start, iso) => {
    engine.configure({ startDate: start, weekCount: 1, workers: [] });
    const day = engine.days().find(item => item.iso === iso);
    return day.closed ? "closed" : "open";
  };
  // Rosh Hashana 12–13.9.2026 (Sat–Sun)
  assert.strictEqual(status("2026-09-06", "2026-09-10"), "open", "Thu before Fri Erev RH: Friday morning has deliveries (KD-1)");
  // Friday 11.9 itself is never a scheduled night (Fridays are not part of the schedule), so it stays closed.
  assert.ok(!engine.days().some(item => item.iso === "2026-09-11"), "Fri Erev RH is not a scheduled night");
  assert.strictEqual(status("2026-09-06", "2026-09-12"), "closed", "Sat RH day 1: next day is RH day 2 (no deliveries)");
  assert.strictEqual(status("2026-09-13", "2026-09-13"), "open", "Sun RH day 2: Monday has deliveries");
  // Yom Kippur 21.9.2026 (Mon)
  assert.strictEqual(status("2026-09-13", "2026-09-19"), "open", "Sat before Sunday (eve) → Sunday has deliveries");
  assert.strictEqual(status("2026-09-20", "2026-09-20"), "closed", "Sun = Yom Kippur eve");
  assert.strictEqual(status("2026-09-20", "2026-09-21"), "open", "Mon = Yom Kippur, Tuesday has deliveries");
  // Shavuot 20.5.2029 (Sun): Saturday before is closed
  assert.strictEqual(status("2029-05-13", "2029-05-19"), "closed", "Sat before Sunday holiday");
  assert.strictEqual(status("2029-05-20", "2029-05-20"), "open", "Sun Shavuot, Monday has deliveries");
  // Yom HaAtzmaut 22.4.2026 (Wed)
  assert.strictEqual(status("2026-04-19", "2026-04-21"), "closed", "Tue = eve of Yom HaAtzmaut");
  assert.strictEqual(status("2026-04-19", "2026-04-22"), "open", "Wed = Yom HaAtzmaut, Thursday has deliveries");
});

test("CALENDAR", "The engine leaves closed holiday days empty and staffs open holiday days (Rosh Hashana / Yom Kippur 2026)", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const engine = createEngine({ seed });
    const workers = NAMES.slice(0, 8).map(name => ({ name, min: 0, max: 3 }));
    engine.configure({ startDate: "2026-09-06", weekCount: 3, workers });
    workers.forEach(worker => engine.submitAllOpenDays(worker.name));
    const rows = scheduleRows((await engine.build()).schedule);
    for (const iso of ["2026-09-12", "2026-09-20"]) {
      const row = rows.find(item => item.iso === iso);
      assert.ok(row.closed && !row.first && !row.second, `seed ${seed}: ${iso} must be closed and empty`);
    }
    for (const iso of ["2026-09-13", "2026-09-19", "2026-09-21"]) {
      const row = rows.find(item => item.iso === iso);
      assert.ok(!row.closed && row.first && row.second, `seed ${seed}: ${iso} must be open and staffed`);
    }
  }
});

test("MANUAL", "A manually closed day overrides the calendar and is left empty", async () => {
  const engine = createEngine({ seed: 2 });
  const workers = NAMES.slice(0, 6).map(name => ({ name, min: 0, max: 3 }));
  engine.configure({ startDate: PERIOD_START, weekCount: 1, workers, special: { [TUESDAY_WEEK0]: { closed: true, label: "אין עבודה" } } });
  workers.forEach(worker => engine.submitAllOpenDays(worker.name));
  const row = scheduleRows((await engine.build()).schedule).find(item => item.iso === TUESDAY_WEEK0);
  assert.ok(row.closed && !row.first && !row.second);
});

test("MANUAL", "A manually opened day overrides a calendar closure (holiday eve) and is staffed", async () => {
  const engine = createEngine({ seed: 2 });
  const workers = NAMES.slice(0, 6).map(name => ({ name, min: 0, max: 3 }));
  engine.configure({ startDate: "2026-09-20", weekCount: 1, workers, special: { "2026-09-20": { closed: false, label: "יום עבודה" } } });
  workers.forEach(worker => engine.submitAllOpenDays(worker.name));
  const row = scheduleRows((await engine.build()).schedule).find(item => item.iso === "2026-09-20");
  assert.ok(!row.closed && row.first && row.second);
});

// ---------------------------------------------------------------------------
// MANUAL schedule edits
// ---------------------------------------------------------------------------

test("MANUAL", "A manual edit is applied as entered, even against the rules, and is flagged with warnings", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const engine = createEngine({ seed });
    const workers = NAMES.slice(0, 6).map(name => ({ name, min: 0, max: 3 }));
    engine.configure({
      startDate: PERIOD_START, weekCount: 1, workers,
      manualOverrides: { 0: { [TUESDAY_WEEK0]: { employees: ["אורן", "גלעד"] } } }
    });
    workers.forEach(worker => engine.submitAllOpenDays(worker.name, worker.name === "אורן" ? { blocked: [TUESDAY_WEEK0] } : {}));
    const result = await engine.build();
    const row = scheduleRows(result.schedule).find(item => item.iso === TUESDAY_WEEK0);
    assert.strictEqual(row.first, "אורן", `seed ${seed}`);
    assert.strictEqual(row.second, "גלעד", `seed ${seed}`);
    assert.ok(row.manualOverride);
    assert.ok(result.warnings.some(warning => warning.includes("שיבוץ ידני חורג מהחוקים") && warning.includes("אורן")), `seed ${seed}: warning expected`);
  }
});

test("MANUAL", "Manual edits survive regeneration with a different seed; other days keep hard rules", async () => {
  const outcomes = [];
  for (const seed of [11, 12, 13]) {
    const engine = createEngine({ seed });
    const workers = NAMES.slice(0, 6).map(name => ({ name, min: 0, max: 3 }));
    engine.configure({ startDate: PERIOD_START, weekCount: 1, workers, manualOverrides: { 0: { [TUESDAY_WEEK0]: { employees: ["דנה", "הילה"] } } } });
    const input = {};
    workers.forEach(worker => {
      engine.submitAllOpenDays(worker.name);
      input[worker.name] = { hasSubmitted: true, submitted: new Set(engine.openDays().map(day => day.iso)), blocked: new Set() };
    });
    const rows = scheduleRows((await engine.build()).schedule);
    const tuesday = rows.find(item => item.iso === TUESDAY_WEEK0);
    outcomes.push(`${tuesday.first}/${tuesday.second}`);
    assert.deepStrictEqual(hardViolations(rows.filter(row => row.iso !== TUESDAY_WEEK0), workers, input), []);
  }
  assert.deepStrictEqual(outcomes, ["דנה/הילה", "דנה/הילה", "דנה/הילה"]);
});

// ---------------------------------------------------------------------------
// ONE-TIME notes
// ---------------------------------------------------------------------------

async function oneTimeRun(seed, rule, { pazAvailability = "all", workerCount = 6, pazMax = 3 } = {}) {
  const engine = createEngine({ seed });
  const names = [...NAMES.slice(0, workerCount - 1), "פז"];
  const workers = names.map(name => ({ name, min: 0, max: name === "פז" ? pazMax : 3 }));
  engine.configure({ startDate: PERIOD_START, weekCount: 2, workers, oneTimeRules: rule });
  names.forEach(name => {
    if (name !== "פז") return engine.submitAllOpenDays(name);
    if (pazAvailability === "none") return engine.setAvailability(name, { hasSubmitted: false, source: "unsubmitted" });
    return engine.submitAllOpenDays(name);
  });
  const result = await engine.build();
  return { engine, result, rows: scheduleRows(result.schedule) };
}

test("ONE-TIME", "'חייב נייט 1' forces the worker into N1 on that day", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const { rows } = await oneTimeRun(seed, "פז חייב נייט 1 ביום שלישי 3.11");
    assert.strictEqual(rows.find(row => row.iso === TUESDAY_WEEK0).first, "פז", `seed ${seed}`);
  }
});

test("ONE-TIME", "'נייט 2' forces the worker into N2 on that day", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const { rows } = await oneTimeRun(seed, "פז נייט 2 יום שלישי 3.11");
    assert.strictEqual(rows.find(row => row.iso === TUESDAY_WEEK0).second, "פז", `seed ${seed}`);
  }
});

test("ONE-TIME", "A satisfied forced slot rule produces no false 'blocked by constraints' warning", async () => {
  const { rows, result } = await oneTimeRun(1, "פז נייט 2 יום שלישי 3.11", { pazMax: 1 });
  assert.strictEqual(rows.find(row => row.iso === TUESDAY_WEEK0).second, "פז");
  assert.deepStrictEqual(result.warnings.filter(warning => warning.includes("פז") && warning.includes("החריג המחייב לא שובץ")), []);
});

test("ONE-TIME", "A mandatory shift is kept within the weekly maximum on every seed (KI-4)", async () => {
  const pazWeekCounts = schedule => [...weeklyCounts(schedule)].filter(([key]) => key.startsWith("פז|")).map(([, count]) => count);
  for (const seed of SEEDS) {
    const { rows, result } = await oneTimeRun(seed, "פז נייט 2 יום שלישי 3.11", { pazMax: 1 });
    assert.strictEqual(rows.find(row => row.iso === TUESDAY_WEEK0).second, "פז", `seed ${seed}: mandatory shift kept`);
    assert.ok(pazWeekCounts(result.schedule).every(count => count <= 1), `seed ${seed}: maximum 1 kept`);
    assert.deepStrictEqual(result.warnings.filter(warning => warning.includes("פז") && warning.includes("החריג המחייב")), [], `seed ${seed}`);
  }
});

test("ONE-TIME", "A mandatory shift that truly cannot be met still warns, with the matching existing message (KI-4)", async () => {
  // Blocked that day by a one-time note: the constraints message.
  const blocked = await oneTimeRun(1, "פז לא יכול יום שלישי 3.11\nפז נייט 2 יום שלישי 3.11");
  assert.notStrictEqual(blocked.rows.find(row => row.iso === TUESDAY_WEEK0).second, "פז");
  assert.ok(blocked.result.warnings.some(warning => warning.includes("פז חסום/ה לפי האילוצים ולכן החריג המחייב לא שובץ")));
  // Two mandatory shifts in one week with a weekly maximum of 1: one cannot be met. A mandatory shift is never
  // handed over, the maximum is kept, and the message is 'no valid place', never 'blocked by constraints'.
  const { result } = await oneTimeRun(1, "פז נייט 2 יום שלישי 3.11\nפז נייט 1 יום רביעי 4.11", { pazMax: 1 });
  const pazCounts = [...weeklyCounts(result.schedule)].filter(([key]) => key.startsWith("פז|")).map(([, count]) => count);
  assert.ok(pazCounts.every(count => count <= 1), "maximum kept");
  assert.ok(!result.warnings.some(warning => warning.includes("פז חסום/ה לפי האילוצים")), "no false 'blocked by constraints'");
  assert.ok(result.warnings.some(warning => warning.includes("פז לא שובץ/ה בחריג המחייב כי אין מקום תקין במשמרת")), "the unmet rule is reported");
});

test("ONE-TIME", "'לא יכול' blocks the worker on that day even though they submitted it", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const { rows } = await oneTimeRun(seed, "פז לא יכול יום שלישי 3.11");
    const tuesday = rows.find(row => row.iso === TUESDAY_WEEK0);
    assert.ok(![tuesday.first, tuesday.second].includes("פז"), `seed ${seed}`);
  }
});

test("ONE-TIME", "'אם חסר' backup is used only when the day is short-staffed", async () => {
  // No shortage: backup worker stays unused.
  const calm = await oneTimeRun(3, "פז אם חסר ביום שלישי 3.11", { pazAvailability: "none" });
  assert.strictEqual(shiftsOf(calm.rows, "פז").length, 0);
  // Shortage on Tuesday: only one regular worker available that day.
  const engine = createEngine({ seed: 3 });
  const workers = [{ name: "אורן", min: 0, max: 6 }, { name: "גלעד", min: 0, max: 6 }, { name: "פז", min: 0, max: 3 }];
  engine.configure({ startDate: PERIOD_START, weekCount: 1, workers, oneTimeRules: "פז אם חסר ביום שלישי 3.11" });
  engine.submitAllOpenDays("אורן");
  engine.submitAllOpenDays("גלעד", { blocked: [TUESDAY_WEEK0] });
  engine.setAvailability("פז", { hasSubmitted: false, source: "unsubmitted" });
  const rows = scheduleRows((await engine.build()).schedule);
  const tuesday = rows.find(row => row.iso === TUESDAY_WEEK0);
  assert.ok([tuesday.first, tuesday.second].includes("פז"), "backup should fill the shortage");
  assert.deepStrictEqual(shiftsOf(rows, "פז").map(row => row.iso), [TUESDAY_WEEK0], "backup only on the named day");
});

test("ONE-TIME", "'רק אם חסר' backup is used when the day is short-staffed", async () => {
  const engine = createEngine({ seed: 3 });
  const workers = [{ name: "אורן", min: 0, max: 6 }, { name: "גלעד", min: 0, max: 6 }, { name: "פז", min: 0, max: 3 }];
  engine.configure({ startDate: PERIOD_START, weekCount: 1, workers, oneTimeRules: "פז רק אם חסר ביום שלישי 3.11" });
  engine.submitAllOpenDays("אורן");
  engine.submitAllOpenDays("גלעד", { blocked: [TUESDAY_WEEK0] });
  engine.setAvailability("פז", { hasSubmitted: false, source: "unsubmitted" });
  const rows = scheduleRows((await engine.build()).schedule);
  const tuesday = rows.find(row => row.iso === TUESDAY_WEEK0);
  assert.ok([tuesday.first, tuesday.second].includes("פז"), "backup should fill the shortage");
  assert.deepStrictEqual(shiftsOf(rows, "פז").map(row => row.iso), [TUESDAY_WEEK0], "backup only on the named day");
});

test("ONE-TIME", "KI-3 regression: 'רק אם חסר' is never used when there is no shortage (10 seeds)", async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const { rows } = await oneTimeRun(seed, "פז רק אם חסר ביום שלישי 3.11", { pazAvailability: "none" });
    assert.strictEqual(shiftsOf(rows, "פז").length, 0, `seed ${seed}`);
  }
});

test("ONE-TIME", "KI-3 regression: 'רק אם חסר' produces exactly the same schedule as 'אם חסר' (shortage/calm, submitted/not, any/N1/N2 slot)", async () => {
  const run = async (seed, rule, scenario) => {
    const engine = createEngine({ seed });
    const names = scenario.shortage ? ["אורן", "גלעד", "פז"] : [...NAMES.slice(0, 5), "פז"];
    engine.configure({ startDate: PERIOD_START, weekCount: 2, workers: names.map(name => ({ name, min: 0, max: name === "פז" ? 3 : 6 })), oneTimeRules: rule });
    names.forEach(name => {
      if (name === "פז") {
        return scenario.pazSubmitted ? engine.submitAllOpenDays(name) : engine.setAvailability(name, { hasSubmitted: false, source: "unsubmitted" });
      }
      return engine.submitAllOpenDays(name, scenario.shortage && name === "גלעד" ? { blocked: [TUESDAY_WEEK0] } : {});
    });
    const result = await engine.build();
    return { rows: scheduleRows(result.schedule), warnings: result.warnings };
  };
  const mismatches = [];
  for (const slot of ["", "נייט 1 ", "נייט 2 "]) {
    for (const shortage of [true, false]) {
      for (const pazSubmitted of [true, false]) {
        for (const seed of [1, 2, 3]) {
          const scenario = { shortage, pazSubmitted };
          const plain = await run(seed, `פז אם חסר ${slot}ביום שלישי 3.11`, scenario);
          const onlyIf = await run(seed, `פז רק אם חסר ${slot}ביום שלישי 3.11`, scenario);
          try {
            assert.deepStrictEqual(onlyIf.rows, plain.rows);
            assert.deepStrictEqual(onlyIf.warnings, plain.warnings);
          } catch {
            mismatches.push(`slot='${slot.trim()}' shortage=${shortage} submitted=${pazSubmitted} seed=${seed}`);
          }
        }
      }
    }
  }
  assert.deepStrictEqual(mismatches, []);
});

test("ONE-TIME", "'יכול רק ביום' limits the worker to that single day of the week (KI-2 regression: no crash)", async () => {
  const { rows, result } = await oneTimeRun(4, "פז יכול רק ביום שלישי 3.11");
  assert.ok(result.schedule, "schedule must be generated");
  const week0 = shiftsOf(rows, "פז").filter(row => row.week === 0).map(row => row.iso);
  assert.ok(week0.every(iso => iso === TUESDAY_WEEK0), `week 0 shifts: ${week0.join(",")}`);
});

// Two-week availability written as constraint text (the import path), every day available.
const TWO_WEEK_TEXT = (tuesdayWeek0 = "") => [
  "תאריך: 1.11-7.11", "ראשון -", "שני -", `שלישי -${tuesdayWeek0 ? " " + tuesdayWeek0 : ""}`, "רביעי -", "חמישי -", "שבת -", "",
  "תאריך: 8.11-14.11", "ראשון -", "שני -", "שלישי -", "רביעי -", "חמישי -", "שבת -"
].join("\n");

async function onlyNoteRun(seed, rule, { baseText = null } = {}) {
  const engine = createEngine({ seed });
  const names = [...NAMES.slice(0, 5), "פז"];
  const workers = names.map(name => ({ name, min: 0, max: 3 }));
  engine.configure({ startDate: PERIOD_START, weekCount: 2, workers, oneTimeRules: rule });
  names.forEach(name => (baseText === null ? engine.submitAllOpenDays(name) : engine.setConstraintsText(name, baseText)));
  const result = await engine.build(); // must not throw (KI-2)
  return { engine, result, rows: scheduleRows(result.schedule) };
}

const fullyStaffed = rows => rows.filter(row => !row.closed).every(row => row.first && row.second && row.first !== row.second);

test("ONE-TIME", "KI-2 regression: every 'only available' phrasing (יכול/יכולה/זמין/זמינה/פנוי/פנויה רק) builds without crashing and limits that week", async () => {
  for (const verb of ["יכול", "יכולה", "זמין", "זמינה", "פנוי", "פנויה"]) {
    for (const seed of [1, 2, 3]) {
      const { rows, result } = await onlyNoteRun(seed, `פז ${verb} רק ביום שלישי 3.11`);
      assert.ok(result.schedule, `${verb} seed ${seed}: schedule must be generated`);
      assert.ok(!result.warnings.some(warning => warning.includes("לא זוהה אילוץ חד פעמי")), `${verb}: note must be recognized`);
      const week0 = shiftsOf(rows, "פז").filter(row => row.week === 0).map(row => row.iso);
      assert.ok(week0.every(iso => iso === TUESDAY_WEEK0), `${verb} seed ${seed}: week 0 shifts ${week0.join(",")}`);
      assert.ok(fullyStaffed(rows), `${verb} seed ${seed}: other workers still fill every open day`);
    }
  }
});

test("ONE-TIME", "KI-2 regression: date-only form and a second-week date are applied to the right week", async () => {
  const dateOnly = await onlyNoteRun(1, "פז יכול רק ב-3.11");
  assert.ok(shiftsOf(dateOnly.rows, "פז").filter(row => row.week === 0).every(row => row.iso === TUESDAY_WEEK0));
  const secondWeek = await onlyNoteRun(1, "פז יכול רק ביום שלישי 10.11");
  const week1 = shiftsOf(secondWeek.rows, "פז").filter(row => row.week === 1).map(row => row.iso);
  assert.ok(week1.every(iso => iso === "2026-11-10"), `week 1 shifts: ${week1.join(",")}`);
  assert.ok(fullyStaffed(secondWeek.rows));
});

test("ONE-TIME", "KI-2 regression: the text-import path applies the note to the target week's availability", async () => {
  const { engine, rows, result } = await onlyNoteRun(1, "פז יכול רק ביום שלישי 3.11", { baseText: TWO_WEEK_TEXT() });
  assert.ok(result.schedule);
  const availability = engine.sandbox.getWorkerAvailability("פז");
  // Copy into this realm's arrays (sandbox arrays fail deepStrictEqual's prototype check).
  const week0Open = [...engine.openDays().filter(day => day.week === 0).map(day => day.iso)];
  assert.deepStrictEqual(week0Open.filter(iso => availability.submitted.has(iso)), [TUESDAY_WEEK0]);
  assert.ok(shiftsOf(rows, "פז").filter(row => row.week === 0).every(row => row.iso === TUESDAY_WEEK0));
});

test("ONE-TIME", "KI-2 regression: incomplete 'only' notes warn instead of crashing, and the schedule is still built", async () => {
  const cases = [
    ["פז יכול רק ביום שלישי", "חסר יום או תאריך"],
    ["פז יכול רק", "חסר יום או תאריך"],
    ["פז יכול רק ביום שלישי 3.12", "התאריך לא נמצא בטווח הסידור"],
    ["יכול רק ביום שלישי 3.11", "חסר שם עובד"]
  ];
  for (const [rule, reason] of cases) {
    const { rows, result } = await onlyNoteRun(1, rule);
    assert.ok(result.schedule, `${rule}: schedule must be generated`);
    assert.ok(result.warnings.some(warning => warning.includes("לא זוהה אילוץ חד פעמי") && warning.includes(reason)), `${rule}: expected warning (${reason})`);
    assert.ok(fullyStaffed(rows), `${rule}: schedule unaffected`);
  }
});

test("ONE-TIME", "KI-2 regression: an 'only' note on a day the worker blocked does not override the block and warns", async () => {
  const { rows, result } = await onlyNoteRun(1, "פז יכול רק ביום שלישי 3.11", { baseText: TWO_WEEK_TEXT("לא יכולה") });
  assert.ok(result.schedule);
  assert.ok(!shiftsOf(rows, "פז").some(row => row.iso === TUESDAY_WEEK0));
  assert.ok(result.warnings.some(warning => warning.includes("פז") && warning.includes("ההערה החד פעמית לא דורסת")));
});

test("ONE-TIME", "KD-2 (confirmed rule): an 'only' note applies to the entire period — no shifts on any other day, in any week (10 seeds × 2 input paths)", async () => {
  const violations = [];
  for (const path of ["text", "saved"]) {
    for (const seed of SEEDS.slice(0, 10)) {
      const engine = createEngine({ seed });
      const names = [...NAMES.slice(0, 5), "פז"];
      engine.configure({ startDate: PERIOD_START, weekCount: 2, workers: names.map(name => ({ name, min: 1, max: 3 })), oneTimeRules: "פז יכול רק ביום שלישי 3.11" });
      names.forEach(name => (path === "text" ? engine.setConstraintsText(name, TWO_WEEK_TEXT()) : engine.submitAllOpenDays(name)));
      const result = await engine.build();
      const rows = scheduleRows(result.schedule);
      shiftsOf(rows, "פז").filter(row => row.iso !== TUESDAY_WEEK0).forEach(row => violations.push(`${path} seed ${seed}: ${row.iso}`));
      if (!fullyStaffed(rows)) violations.push(`${path} seed ${seed}: other workers did not fill every open day`);
    }
  }
  assert.deepStrictEqual(violations, []);
});

test("ONE-TIME", "An unrecognized one-time note produces a visible warning instead of being silently ignored", async () => {
  const { result } = await oneTimeRun(1, "פז חייב נייט 1");
  assert.ok(result.warnings.some(warning => warning.includes("לא זוהה אילוץ חד פעמי")));
});

// ---------------------------------------------------------------------------
// LIMITS: impossible and degenerate inputs
// ---------------------------------------------------------------------------

test("LIMITS", "No start date: no schedule days, clear warning, no crash", async () => {
  const engine = createEngine({ seed: 1 });
  engine.configure({ startDate: "", weekCount: 2, workers: [{ name: "אורן", min: 1, max: 2 }] });
  const result = engine.generateRaw();
  assert.deepStrictEqual(Object.keys(result.schedule), []);
  assert.ok(result.warnings.some(warning => warning.includes("בחר תאריך התחלה")));
});

test("LIMITS", "No workers: every open slot stays empty, warnings explain why", async () => {
  const engine = createEngine({ seed: 1 });
  engine.configure({ startDate: PERIOD_START, weekCount: 1, workers: [] });
  const result = await engine.build();
  assert.ok(scheduleRows(result.schedule).every(row => !row.first && !row.second));
  assert.ok(result.warnings.some(warning => warning.includes("צריך לפחות שני עובדים")));
  assert.ok(result.warnings.some(warning => warning.includes("אף עובד לא הגיש")));
});

test("LIMITS", "Everyone blocked for a whole week: nothing assigned that week, missing-slot warnings", async () => {
  const engine = createEngine({ seed: 1 });
  const workers = NAMES.slice(0, 4).map(name => ({ name, min: 1, max: 2 }));
  engine.configure({ startDate: PERIOD_START, weekCount: 2, workers });
  const week0 = engine.openDays().filter(day => day.week === 0).map(day => day.iso);
  workers.forEach(worker => engine.submitAllOpenDays(worker.name, { blocked: week0 }));
  const result = await engine.build();
  const rows = scheduleRows(result.schedule);
  assert.ok(rows.filter(row => row.week === 0).every(row => !row.first && !row.second));
  assert.ok(result.warnings.some(warning => warning.includes("נשארה משבצת חסרה")));
});

test("LIMITS", "A critical constraint error (day/date mismatch) stops generation instead of guessing", async () => {
  const engine = createEngine({ seed: 1 });
  const workers = NAMES.slice(0, 3).map(name => ({ name, min: 1, max: 2 }));
  engine.configure({ startDate: PERIOD_START, weekCount: 1, workers });
  workers.forEach(worker => engine.submitAllOpenDays(worker.name));
  engine.setAvailability("אורן", { submitted: [], criticalErrors: ["שגיאה קריטית סינתטית: יום ותאריך לא תואמים"] });
  const result = engine.generateRaw();
  assert.strictEqual(result.schedule, null);
  assert.ok(result.warnings.some(warning => warning.includes("הסידור לא נוצר")));
  await engine.build(); // the UI path must not throw either
  assert.strictEqual(engine.state.currentSchedule, null);
});

// ---------------------------------------------------------------------------
// SEED: controlled randomness and reproducibility
// ---------------------------------------------------------------------------

test("SEED", "Same seed and same input produce an identical schedule and identical warnings", async () => {
  for (const seed of [1, 7, 19]) {
    const first = randomScenario(seed);
    const second = randomScenario(seed);
    const a = await first.engine.build();
    const b = await second.engine.build();
    assert.deepStrictEqual(scheduleRows(a.schedule), scheduleRows(b.schedule), `seed ${seed}`);
    assert.deepStrictEqual(a.warnings, b.warnings, `seed ${seed}`);
    assert.strictEqual(a.plainText, b.plainText, `seed ${seed}`);
  }
});

test("SEED", "Different seeds explore different valid schedules (randomness is real but controlled)", async () => {
  const distinct = new Set();
  for (const seed of SEEDS.slice(0, 10)) {
    const { engine } = roomyEngine(seed);
    distinct.add(JSON.stringify(scheduleRows((await engine.build()).schedule)));
  }
  assert.ok(distinct.size >= 2, `only ${distinct.size} distinct schedules`);
});

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

(async () => {
  const started = Date.now();
  const results = { pass: [], fail: [], known: [], unexpectedPass: [] };

  for (const item of tests) {
    const label = `[${item.category}] ${item.name}`;
    let error = null;
    try {
      await item.fn();
    } catch (caught) {
      error = caught;
    }
    if (item.knownIssue) {
      if (error) {
        results.known.push({ label, id: item.knownIssue, error });
        console.log(`[KNOWN ${item.knownIssue}] ${label}`);
        console.log(`    ↳ ${String(error.message).split("\n")[0].slice(0, 300)}`);
      } else {
        results.unexpectedPass.push({ label, id: item.knownIssue });
        console.log(`[UNEXPECTED PASS ${item.knownIssue}] ${label}`);
      }
    } else if (error) {
      results.fail.push({ label, error });
      console.log(`[FAIL] ${label}`);
      console.log(String(error.stack || error).split("\n").slice(0, 12).map(line => `    ${line}`).join("\n"));
    } else {
      results.pass.push(label);
      console.log(`[PASS] ${label}`);
    }
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log("\n=================================================");
  console.log("Scheduling Engine Test Summary");
  console.log("=================================================");
  console.log(`Total:            ${tests.length}`);
  console.log(`Passed:           ${results.pass.length}`);
  console.log(`Failed:           ${results.fail.length}`);
  console.log(`Known failures:   ${results.known.length}`);
  console.log(`Unexpected pass:  ${results.unexpectedPass.length}`);
  console.log(`Duration:         ${seconds}s`);
  if (results.known.length) {
    console.log("\nKnown issues (asserting correct behavior; failing today):");
    for (const item of results.known) console.log(`  ${item.id}: ${KNOWN_ISSUES[item.id]}`);
  }

  process.exitCode = (results.fail.length || results.unexpectedPass.length) ? 1 : 0;
})();
