/**
 * Regression for repairAssignmentChains in index.html: a short chain of valid moves must
 *   - fill a slot that would otherwise stay empty,
 *   - hand over a shift held above a weekly maximum,
 *   - give a shift to a worker below a weekly minimum,
 * whenever such a chain exists, and must never make anything worse.
 *
 * Run:  node scripts/test-empty-slot-regression.js [runsForFirstFixture]
 *
 * Reported shapes: on a day with only two submitters (one flexible, one night-2-only), the flexible
 * worker lands on night 2, night 1 stays empty, and the night-2-only worker's weekly quota is used
 * on another day. Later, with the same kind of input, that worker ended above her maximum while another
 * worker stayed below her minimum, although a valid assignment existed.
 *
 * Uses the real engine from index.html (see helpers/scheduling-engine-harness.js), synthetic data
 * and seeded randomness. "Before" is the same engine, seed and input with the repair switched off
 * (it is the only change, and it uses no randomness). A max-flow oracle proves how many slots can
 * be filled in each week.
 */

const assert = require("assert");
const { createEngine, scheduleRows, weeklyCounts } = require("./helpers/scheduling-engine-harness.js");

const START = "2026-12-13"; // Sunday
const RUNS = Number(process.argv[2]) || 1000;
const isoPlus = offset => new Date(Date.parse(`${START}T12:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);

// workers: [name, weekly min, weekly max, night-2-only, submitted day offsets from START]
const FIXTURES = [
  {
    label: "scarce Sunday (reported shape)",
    workers: [
      ["אורן", 2, 4, false, [0, 2, 3, 7, 8, 10, 11]],
      ["גלעד", 0, 1, true, [0, 4, 7, 10, 11, 13]],
      ["דנה", 2, 2, false, [3, 4, 6, 8, 9, 10, 11]],
      ["הילה", 2, 2, false, [1, 3, 6, 8, 9, 11, 13]],
      ["זיו", 1, 2, false, [1, 2, 3, 6, 9, 11, 13]],
      ["טל", 2, 3, false, [1, 2, 3, 6, 8, 9, 10, 11, 13]]
    ]
  },
  {
    label: "scarce Monday",
    workers: [
      ["אורן", 3, 4, false, [0, 1, 4, 6, 7, 8, 9, 10]],
      ["גלעד", 1, 2, true, [1, 2, 3, 8, 9]],
      ["דנה", 0, 1, false, [0, 2, 3, 4, 6, 7, 9, 10, 11]],
      ["הילה", 0, 3, false, [0, 2, 6, 10, 11]],
      ["זיו", 2, 3, false, [2, 4, 7, 9, 13]],
      ["טל", 2, 3, false, [0, 3, 4, 6, 7, 9, 10]]
    ]
  },
  {
    label: "scarce Tuesday",
    workers: [
      ["גלעד", 2, 5, false, [2, 6, 7, 9, 10, 11, 13]],
      ["דנה", 0, 1, true, [2, 3, 9, 10]],
      ["הילה", 0, 2, false, [0, 3, 7, 10]],
      ["זיו", 0, 1, false, [4, 6, 10]],
      ["טל", 0, 3, false, [1, 6, 8, 10, 11, 13]],
      ["יעל", 1, 3, false, [1, 3, 4, 10, 11, 13]]
    ]
  },
  {
    label: "scarce Wednesday",
    workers: [
      ["גלעד", 2, 4, false, [1, 2, 3, 4, 7, 8, 9, 10, 11, 13]],
      ["דנה", 1, 2, true, [0, 1, 2, 3, 4, 9, 10]],
      ["הילה", 0, 2, false, [0, 1, 4, 9, 11, 13]],
      ["זיו", 0, 1, false, [1, 2, 6, 7, 8, 9, 11]],
      ["טל", 0, 2, false, [0, 2, 4, 6, 7, 9, 11, 13]],
      ["יעל", 0, 1, false, [0, 1, 2, 4, 6, 7, 9, 13]]
    ]
  }
];

// ---------------------------------------------------------------------------
// Targeted cases: a hand-built week handed straight to repairAssignmentChains
// ---------------------------------------------------------------------------

const FLEX = "אורן";
const LIMITED = "גלעד";
const PARTNER = "דנה";
const FREE = "הילה";
const FREE2 = "זיו";
const EXTRA = "טל";

/**
 * Starting point (night 1 / night 2):  scarce day  - / FLEX,  other day  PARTNER / LIMITED(max reached).
 * Valid repair:                        scarce day  FLEX / LIMITED,  other day  PARTNER / replacement.
 */
function repairCase({ scarce = 0, other = 4, workers = [FREE], days = {}, max = {}, preferred = {}, avoid = {}, extraDays = {}, rules = [], overrides = {}, flexSecondMax = 4 } = {}) {
  const engine = createEngine({ seed: 1 });
  const submitted = {
    [FLEX]: [scarce],
    [LIMITED]: [scarce, other],
    [PARTNER]: [other],
    ...Object.fromEntries(workers.map(name => [name, [other]])),
    ...days
  };
  const limits = { [FLEX]: flexSecondMax, [LIMITED]: 1, ...max };
  engine.configure({
    startDate: START,
    weekCount: 1,
    workers: Object.keys(submitted).map(name => ({ name, min: 0, max: limits[name] ?? 2, onlyNight2: name === LIMITED }))
  });
  for (const [name, offsets] of Object.entries(submitted)) {
    engine.setAvailability(name, {
      submitted: offsets.map(isoPlus),
      preferred: (preferred[name] || []).map(isoPlus),
      avoid: (avoid[name] || []).map(isoPlus)
    });
  }
  const data = engine.sandbox.getWorkersData();
  const worker = name => data.find(item => item.name === name) || null;
  const plan = { [scarce]: [null, FLEX], [other]: [PARTNER, LIMITED], ...extraDays };
  const schedule = {
    0: engine.days().map(day => {
      if (day.closed) return { day, closed: true };
      const [first, second] = plan[day.dayIndex] || [];
      return { day, first: worker(first), second: worker(second) };
    })
  };
  engine.state.manualOverrides = Object.keys(overrides).length
    ? { 0: Object.fromEntries(Object.entries(overrides).map(([offset, employees]) => [isoPlus(+offset), { employees }])) }
    : {};
  const builtRules = rules.map(rule => ({ worker: worker(rule.name), iso: isoPlus(rule.day), slot: rule.slot ?? null, backup: Boolean(rule.backup) }));
  engine.sandbox.repairAssignmentChains(schedule, data, builtRules);
  const at = offset => {
    const entry = schedule[0].find(item => item.day.dayIndex === offset);
    return `${entry.first?.name || "-"}/${entry.second?.name || "-"}`;
  };
  return { at, scarce: at(scarce), other: at(other) };
}

const targeted = [];
const test = (name, fn) => targeted.push({ name, fn });
const REPAIRED = { scarce: `${FLEX}/${LIMITED}`, other: `${PARTNER}/${FREE}` };
const UNTOUCHED = { scarce: `-/${FLEX}`, other: `${PARTNER}/${LIMITED}` };
const expect = (result, expected) => assert.deepStrictEqual({ scarce: result.scarce, other: result.other }, expected);

test("chain fills night 1 (Sunday/Thursday)", () => expect(repairCase(), REPAIRED));
test("chain works on other days and in either order", () => {
  for (const [scarce, other] of [[2, 0], [6, 1], [3, 4]]) expect(repairCase({ scarce, other }), REPAIRED);
});
test("a higher weekly maximum with every shift used still hands one over", () => {
  const result = repairCase({
    max: { [LIMITED]: 2, [EXTRA]: 4 },
    days: { [LIMITED]: [0, 2, 4], [EXTRA]: [2] },
    extraDays: { 2: [EXTRA, LIMITED] }
  });
  expect(result, REPAIRED);
  assert.strictEqual(result.at(2), `${EXTRA}/${LIMITED}`);
});
test("no replacement for the other shift: nothing changes (maximum kept)", () => expect(repairCase({ workers: [] }), UNTOUCHED));
test("replacement already at maximum: nothing changes", () => expect(repairCase({ max: { [FREE]: 0 } }), UNTOUCHED));
test("a preferred shift is not moved to another day", () => expect(repairCase({ preferred: { [LIMITED]: [4] } }), UNTOUCHED));
test("a preferred day may still change night on that same day", () => expect(repairCase({ preferred: { [FLEX]: [0] } }), REPAIRED));
test("a mandatory one-time shift is not moved", () => expect(repairCase({ rules: [{ name: LIMITED, day: 4 }] }), UNTOUCHED));
test("a one-time night-2 rule keeps the worker on night 2", () => expect(repairCase({ rules: [{ name: FLEX, day: 0, slot: 2 }] }), UNTOUCHED));
test("a replacement who avoids the day is passed over when another exists", () => {
  expect(repairCase({ workers: [FREE, FREE2], avoid: { [FREE]: [4] } }), { ...REPAIRED, other: `${PARTNER}/${FREE2}` });
  expect(repairCase({ workers: [FREE, FREE2], avoid: { [FREE2]: [4] } }), REPAIRED);
});
test("an avoid day is still used when it is the only way to fill the slot", () => expect(repairCase({ avoid: { [FREE]: [4] } }), REPAIRED));
test("the replacement without a consecutive day is chosen", () => {
  for (const [busy, chosen] of [[FREE, FREE2], [FREE2, FREE]]) {
    const result = repairCase({
      workers: [FREE, FREE2],
      days: { [busy]: [3, 4], [EXTRA]: [3] },
      extraDays: { 3: [busy, EXTRA] }
    });
    assert.strictEqual(result.other, `${PARTNER}/${chosen}`);
  }
});
test("a manually edited day is never moved", () => {
  expect(repairCase({ overrides: { 4: [PARTNER, LIMITED] } }), UNTOUCHED);
});
test("manual edits count toward the maximum", () => {
  // The manager gave the only replacement their single weekly shift on another day.
  expect(repairCase({ max: { [FREE]: 1 }, overrides: { 2: [FREE, "-"] } }), UNTOUCHED);
});

/**
 * A hand-built week (no empty slot) handed straight to repairAssignmentChains.
 * workers: { name: [min, max, night-2-only, submitted offsets, preferred offsets] }
 * plan:    { offset: [night 1, night 2] }
 */
function weekCase(workerSpec, plan, rules = []) {
  const engine = createEngine({ seed: 1 });
  engine.configure({
    startDate: START,
    weekCount: 1,
    workers: Object.entries(workerSpec).map(([name, [min, max, onlyNight2]]) => ({ name, min, max, onlyNight2 }))
  });
  for (const [name, [, , , submitted, preferred = []]] of Object.entries(workerSpec)) {
    engine.setAvailability(name, { submitted: submitted.map(isoPlus), preferred: preferred.map(isoPlus) });
  }
  const data = engine.sandbox.getWorkersData();
  const worker = name => data.find(item => item.name === name) || null;
  const schedule = {
    0: engine.days().map(day => {
      if (day.closed) return { day, closed: true };
      const [first, second] = plan[day.dayIndex] || [];
      return { day, first: worker(first), second: worker(second) };
    })
  };
  engine.state.manualOverrides = {};
  engine.sandbox.repairAssignmentChains(schedule, data, rules.map(rule => ({ worker: worker(rule.name), iso: isoPlus(rule.day), slot: rule.slot ?? null, backup: false })));
  // Only the planned days (the other days stay empty: nobody submitted them).
  const rows = Object.fromEntries(schedule[0].filter(entry => !entry.closed && plan[entry.day.dayIndex])
    .map(entry => [entry.day.dayIndex, `${entry.first?.name || "-"}/${entry.second?.name || "-"}`]));
  const counts = name => schedule[0].filter(entry => !entry.closed && (entry.first?.name === name || entry.second?.name === name)).length;
  return { rows, counts };
}

// Above maximum: LIMITED (night 2 only, max 1) holds Sunday and Thursday. Thursday's only other submitters are
// EXTRA (night 1 that day) and PARTNER (at max with Monday); FREE has room on Monday only.
// Valid: PARTNER takes Thursday night 2, FREE takes PARTNER's Monday.
const OVER = {
  [FLEX]: [0, 4, false, [0, 1]],
  [LIMITED]: [0, 1, true, [0, 4]],
  [PARTNER]: [0, 1, false, [1, 4]],
  [FREE]: [0, 2, false, [1]],
  [EXTRA]: [0, 2, false, [4]]
};
const OVER_PLAN = { 0: [FLEX, LIMITED], 1: [FLEX, PARTNER], 4: [EXTRA, LIMITED] };
const OVER_UNTOUCHED = { 0: `${FLEX}/${LIMITED}`, 1: `${FLEX}/${PARTNER}`, 4: `${EXTRA}/${LIMITED}` };

test("over maximum: a two-step chain hands the extra shift over", () => {
  const result = weekCase(OVER, OVER_PLAN);
  assert.deepStrictEqual(result.rows, { 0: `${FLEX}/${LIMITED}`, 1: `${FLEX}/${FREE}`, 4: `${EXTRA}/${PARTNER}` });
  assert.strictEqual(result.counts(LIMITED), 1);
});
test("over maximum, no valid chain: the existing fallback stays (slot kept filled)", () => {
  assert.deepStrictEqual(weekCase({ ...OVER, [FREE]: [0, 0, false, [1]] }, OVER_PLAN).rows, OVER_UNTOUCHED);
});
test("over maximum: a mandatory one-time shift is not handed over", () => {
  assert.deepStrictEqual(weekCase(OVER, OVER_PLAN, [{ name: LIMITED, day: 4 }]).rows, OVER_UNTOUCHED);
});
test("over maximum: as in enforceMaximumCaps, a non-preferred shift is handed over before a preferred one", () => {
  // FREE2 can also take Sunday night 2, so both of LIMITED's shifts could go.
  const both = { ...OVER, [FREE2]: [0, 1, false, [0]] };
  assert.deepStrictEqual(weekCase({ ...both, [LIMITED]: [0, 1, true, [0, 4], [4]] }, OVER_PLAN).rows,
    { 0: `${FLEX}/${FREE2}`, 1: `${FLEX}/${PARTNER}`, 4: `${EXTRA}/${LIMITED}` });
  assert.deepStrictEqual(weekCase({ ...both, [LIMITED]: [0, 1, true, [0, 4], [0]] }, OVER_PLAN).rows,
    { 0: `${FLEX}/${LIMITED}`, 1: `${FLEX}/${FREE}`, 4: `${EXTRA}/${PARTNER}` });
});
test("over maximum: another worker's preferred day is never taken to make room", () => {
  assert.deepStrictEqual(weekCase({ ...OVER, [PARTNER]: [0, 1, false, [1, 4], [1]] }, OVER_PLAN).rows, OVER_UNTOUCHED);
});

// Below minimum: GAINER (min 2) has one shift. FILL's shifts are preferred (locked). HOLDER sits exactly at
// their minimum on Monday, SPARE has a shift to spare on Wednesday.
// Valid: GAINER takes HOLDER's Monday, HOLDER takes SPARE's Wednesday.
const UNDER = {
  [FLEX]: [2, 3, false, [1, 2]],
  [PARTNER]: [1, 2, false, [1, 3]],
  [FREE]: [0, 2, false, [3]],
  [EXTRA]: [0, 4, false, [1, 2, 3], [1, 2, 3]]
};
const UNDER_PLAN = { 1: [EXTRA, PARTNER], 2: [FLEX, EXTRA], 3: [EXTRA, FREE] };

test("under minimum: a two-step chain gives the worker a shift", () => {
  const result = weekCase(UNDER, UNDER_PLAN);
  assert.deepStrictEqual(result.rows, { 1: `${EXTRA}/${FLEX}`, 2: `${FLEX}/${EXTRA}`, 3: `${EXTRA}/${PARTNER}` });
  assert.strictEqual(result.counts(FLEX), 2);
  assert.strictEqual(result.counts(PARTNER), 1);
});
test("under minimum, no valid chain: nothing changes (no one is pushed below their own minimum)", () => {
  assert.deepStrictEqual(weekCase({ ...UNDER, [FREE]: [1, 2, false, [3]] }, UNDER_PLAN).rows,
    { 1: `${EXTRA}/${PARTNER}`, 2: `${FLEX}/${EXTRA}`, 3: `${EXTRA}/${FREE}` });
});

// ---------------------------------------------------------------------------
// Whole generations: before vs after on identical seeds and inputs
// ---------------------------------------------------------------------------

function scenario(input, seed, repair) {
  const engine = createEngine({ seed });
  if (!repair) engine.sandbox.repairAssignmentChains = () => {};
  const workers = input.workers.map(([name, min, max, onlyNight2]) => ({ name, min, max, onlyNight2 }));
  engine.configure({ startDate: START, weekCount: 2, workers, manualOverrides: input.manualOverrides });
  for (const [name, , , , offsets] of input.workers) {
    engine.setAvailability(name, {
      submitted: offsets.map(isoPlus),
      preferred: (input.preferred?.[name] || []).map(isoPlus),
      avoid: (input.avoid?.[name] || []).map(isoPlus)
    });
  }
  return { engine, workers };
}

/** Maximum number of slots that can be filled in one week without breaking any hard rule. */
function maxFillable(engine, workers, week) {
  const days = engine.openDays().filter(day => day.week === week);
  const edges = new Map();
  const edge = (from, to, capacity) => {
    if (!edges.has(from)) edges.set(from, new Map());
    if (!edges.has(to)) edges.set(to, new Map());
    edges.get(from).set(to, capacity);
    if (!edges.get(to).has(from)) edges.get(to).set(from, 0);
  };
  for (const day of days) {
    edge(`${day.iso}#1`, "sink", 1);
    edge(`${day.iso}#2`, "sink", 1);
  }
  for (const worker of workers) {
    edge("source", worker.name, worker.max);
    const submitted = engine.sandbox.getWorkerAvailability(worker.name).submitted;
    for (const day of days.filter(item => submitted.has(item.iso))) {
      const node = `${worker.name}@${day.iso}`;
      edge(worker.name, node, 1);
      if (!worker.onlyNight2) edge(node, `${day.iso}#1`, 1);
      edge(node, `${day.iso}#2`, 1);
    }
  }
  let flow = 0;
  const augment = (node, seen) => {
    if (node === "sink") return true;
    seen.add(node);
    for (const [next, capacity] of edges.get(node) || []) {
      if (capacity > 0 && !seen.has(next) && augment(next, seen)) {
        edges.get(node).set(next, capacity - 1);
        edges.get(next).set(node, edges.get(next).get(node) + 1);
        return true;
      }
    }
    return false;
  };
  while (augment("source", new Set())) flow += 1;
  return flow;
}

/**
 * Whether one week can have every slot filled with every worker within their maximum and at their minimum
 * (capped by the days they submitted). Flow with lower bounds.
 */
function fullValidExists(engine, workers, week) {
  const days = engine.openDays().filter(day => day.week === week);
  const capacity = new Map();
  const excess = new Map();
  const edge = (from, to, amount) => {
    if (!capacity.has(from)) capacity.set(from, new Map());
    if (!capacity.has(to)) capacity.set(to, new Map());
    capacity.get(from).set(to, (capacity.get(from).get(to) || 0) + amount);
    if (!capacity.get(to).has(from)) capacity.get(to).set(from, 0);
  };
  const bounded = (from, to, lower, upper) => {
    edge(from, to, upper - lower);
    excess.set(to, (excess.get(to) || 0) + lower);
    excess.set(from, (excess.get(from) || 0) - lower);
  };
  for (const worker of workers) {
    const submitted = engine.sandbox.getWorkerAvailability(worker.name).submitted;
    const mine = days.filter(day => submitted.has(day.iso));
    bounded("source", worker.name, Math.min(worker.min, mine.length, worker.max), worker.max);
    for (const day of mine) {
      const node = `${worker.name}@${day.iso}`;
      edge(worker.name, node, 1);
      if (!worker.onlyNight2) edge(node, `${day.iso}#1`, 1);
      edge(node, `${day.iso}#2`, 1);
    }
  }
  for (const day of days) {
    bounded(`${day.iso}#1`, "sink", 1, 1);
    bounded(`${day.iso}#2`, "sink", 1, 1);
  }
  edge("sink", "source", 1e6);
  let demand = 0;
  for (const [node, amount] of excess) {
    if (amount > 0) { edge("super-source", node, amount); demand += amount; }
    if (amount < 0) edge(node, "super-sink", -amount);
  }
  const augment = (node, seen) => {
    if (node === "super-sink") return true;
    seen.add(node);
    for (const [next, left] of capacity.get(node) || []) {
      if (left > 0 && !seen.has(next) && augment(next, seen)) {
        capacity.get(node).set(next, left - 1);
        capacity.get(next).set(node, capacity.get(next).get(node) + 1);
        return true;
      }
    }
    return false;
  };
  let flow = 0;
  while (augment("super-source", new Set())) flow += 1;
  return flow === demand;
}

/** Weeks with a worker above max or below (capped) min although a fully valid week exists. */
function avoidableLimitIssues(context, schedule, weeks) {
  const counts = weeklyCounts(schedule);
  return weeks.filter(week => {
    const days = context.engine.openDays().filter(day => day.week === week);
    const broken = context.workers.some(worker => {
      const count = counts.get(`${worker.name}|${week}`) || 0;
      const submitted = context.engine.sandbox.getWorkerAvailability(worker.name).submitted;
      const available = days.filter(day => submitted.has(day.iso)).length;
      return count > worker.max || count < Math.min(worker.min, available);
    });
    return broken && fullValidExists(context.engine, context.workers, week);
  }).length;
}

// Availability exactly as in the reported two-week sheet (13–26.12, Friday closed), with synthetic names.
// Only two settings were stated: the night-2-only worker's maximum of 1 and one worker's minimum of 3.
// The other limits are ASSUMED; several combinations are tried.
const SHEET_DAYS = {
  "אורן": [0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 13],
  "דנה": [1, 2, 3, 4, 6, 8, 9, 10, 11, 13],
  "הילה": [1, 2, 4, 6, 8, 9, 11, 13],
  "זיו": [1, 2, 4, 6, 8, 9, 11, 13],
  "טל": [3, 8, 10],
  "יעל": [0, 1, 4, 7, 8, 9, 11]
};
// [min, max] per name; "יעל" is night 2 only with max 1, "דנה" has min 3 (stated); the rest are assumptions.
const SHEET_LIMITS = [
  { "אורן": [2, 3], "דנה": [3, 3], "הילה": [2, 2], "זיו": [2, 2], "טל": [0, 1], "יעל": [1, 1] },
  { "אורן": [1, 3], "דנה": [3, 4], "הילה": [1, 2], "זיו": [1, 2], "טל": [1, 1], "יעל": [0, 1] },
  { "אורן": [2, 4], "דנה": [3, 3], "הילה": [1, 3], "זיו": [2, 3], "טל": [1, 2], "יעל": [1, 1] }
];
const SHEET_FIXTURES = SHEET_LIMITS.map((limits, index) => ({
  label: `reported sheet, assumed limits #${index + 1}`,
  workers: Object.entries(SHEET_DAYS).map(([name, offsets]) => [name, limits[name][0], limits[name][1], name === "יעל", offsets])
}));

const openRows = (schedule, weeks) => scheduleRows(schedule).filter(row => !row.closed && weeks.includes(row.week));
const filled = rows => rows.reduce((total, row) => total + (row.first ? 1 : 0) + (row.second ? 1 : 0), 0);
const avoidableEmpty = (context, schedule, weeks) => weeks.reduce((sum, week) => (
  sum + Math.max(0, maxFillable(context.engine, context.workers, week) - filled(openRows(schedule, [week])))
), 0);

/** Everything the repair must never make worse, compared with the identical run without it. */
function assertNoHarm(input, context, before, after, weeks, label) {
  const oldRows = openRows(before, weeks);
  const newRows = openRows(after, weeks);
  const oldCounts = weeklyCounts(before);
  const newCounts = weeklyCounts(after);
  const manual = new Set(Object.values(input.manualOverrides || {}).flatMap(week => Object.keys(week)));

  // Nothing to repair → exactly the same schedule.
  const withinLimits = context.workers.every(worker => weeks.every(week => {
    const count = oldCounts.get(`${worker.name}|${week}`) || 0;
    return count <= worker.max && count >= worker.min;
  }));
  if (withinLimits && oldRows.every(row => row.first && row.second)) {
    assert.deepStrictEqual(newRows, oldRows, `${label}: changed a schedule with nothing to repair`);
  }
  assert.ok(filled(newRows) >= filled(oldRows), `${label}: fewer filled slots`);

  for (const worker of context.workers) {
    for (const week of weeks) {
      const key = `${worker.name}|${week}`;
      const was = oldCounts.get(key) || 0;
      const is = newCounts.get(key) || 0;
      assert.ok(is >= Math.min(was, worker.min), `${label}: ${key} new minimum deficit (${was} → ${is}, min ${worker.min})`);
      assert.ok(is <= Math.max(was, worker.max), `${label}: ${key} new maximum violation (${was} → ${is}, max ${worker.max})`);
    }
    // A preferred day may be given up only to bring a worker back within their maximum (as enforceMaximumCaps does).
    const wasOverMax = weeks.some(week => (oldCounts.get(`${worker.name}|${week}`) || 0) > worker.max);
    for (const offset of wasOverMax ? [] : input.preferred?.[worker.name] || []) {
      const works = rows => rows.some(row => row.iso === isoPlus(offset) && (row.first === worker.name || row.second === worker.name));
      if (works(oldRows)) assert.ok(works(newRows), `${label}: ${worker.name} lost a preferred day`);
    }
  }

  newRows.forEach((row, index) => {
    if (manual.has(row.iso)) return assert.deepStrictEqual(row, oldRows[index], `${label}: manual day ${row.iso} changed`);
    assert.ok(!row.first || row.first !== row.second, `${label}: duplicate on ${row.iso}`);
    for (const [name, slot] of [[row.first, 1], [row.second, 2]]) {
      if (!name) continue;
      assert.ok(context.engine.sandbox.getWorkerAvailability(name).submitted.has(row.iso), `${label}: ${name} not submitted ${row.iso}`);
      assert.ok(!(slot === 1 && context.workers.find(worker => worker.name === name).onlyNight2), `${label}: ${name} on night 1`);
    }
  });
}

/** One seed: full generation, then the "regenerate this week" button, with and without the repair. */
async function compare(input, seed, label) {
  const old = scenario(input, seed, false);
  const now = scenario(input, seed, true);
  const before = (await old.engine.build()).schedule;
  const after = (await now.engine.build()).schedule;
  assertNoHarm(input, now, before, after, [0, 1], `${label} seed ${seed} full`);

  const week = seed % 2;
  // Exactly the button path: new shuffle seed, regenerateScheduleWeek, then renderSchedule (applies manual edits).
  const regenerate = async ({ engine }) => {
    engine.state.shuffleSeed += 1;
    await engine.sandbox.renderSchedule(engine.sandbox.regenerateScheduleWeek(week));
    return engine.state.currentSchedule;
  };
  const keptRows = JSON.stringify(openRows(after, [1 - week]));
  const oldWeek = await regenerate(old);
  const newWeek = await regenerate(now);
  assertNoHarm(input, now, oldWeek, newWeek, [week], `${label} seed ${seed} one week`);
  assert.strictEqual(JSON.stringify(openRows(newWeek, [1 - week])), keptRows, `${label} seed ${seed}: the other week changed`);
  return { now, week, before, after, oldWeek, newWeek };
}

function randomInput(number) {
  let state = number * 7919;
  const random = () => (state = (state * 16807) % 2147483647) / 2147483647;
  const int = (from, to) => from + Math.floor(random() * (to - from + 1));
  const names = [FLEX, LIMITED, PARTNER, FREE, FREE2, EXTRA];
  const offsets = [0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 13];
  const share = 0.35 + random() * 0.4;
  const input = { workers: [], preferred: {}, avoid: {}, manualOverrides: {} };
  names.forEach((name, index) => {
    const max = index === 1 ? int(1, 2) : int(1, 4);
    const submitted = offsets.filter(() => random() < (index === 0 ? 0.8 : share));
    input.workers.push([name, int(0, Math.min(2, max)), max, index === 1, submitted]);
    input.preferred[name] = submitted.filter(() => random() < 0.08);
    input.avoid[name] = submitted.filter(offset => !input.preferred[name].includes(offset) && random() < 0.1);
  });
  if (number % 2) {
    for (const offset of [offsets[int(0, 5)], offsets[int(6, 11)]]) {
      const week = offset < 7 ? 0 : 1;
      input.manualOverrides[week] = { [isoPlus(offset)]: { employees: [names[int(2, 5)], names[int(0, 1)]] } };
    }
  }
  return input;
}

(async () => {
  let failures = 0;
  for (const item of targeted) {
    try {
      item.fn();
      console.log(`[PASS] ${item.name}`);
    } catch (error) {
      failures += 1;
      console.log(`[FAIL] ${item.name}: ${error.message}`);
    }
  }

  for (const [index, fixture] of FIXTURES.entries()) {
    const runs = index === 0 ? RUNS : Math.ceil(RUNS / 10);
    const empty = { before: 0, after: 0, beforeWeek: 0, afterWeek: 0 };
    for (let seed = 1; seed <= runs; seed++) {
      const result = await compare(fixture, seed, fixture.label);
      const { now, week } = result;
      if (avoidableEmpty(now, result.before, [0, 1])) empty.before += 1;
      if (avoidableEmpty(now, result.after, [0, 1])) empty.after += 1;
      if (avoidableEmpty(now, result.oldWeek, [week])) empty.beforeWeek += 1;
      if (avoidableEmpty(now, result.newWeek, [week])) empty.afterWeek += 1;
    }
    const ok = !empty.after && !empty.afterWeek;
    if (!ok) failures += 1;
    console.log(`[${ok ? "PASS" : "FAIL"}] ${fixture.label}: ${runs} seeds | runs with a fillable empty slot, before → after: full ${empty.before} → ${empty.after}, one week ${empty.beforeWeek} → ${empty.afterWeek}`);
  }

  for (const fixture of [...FIXTURES, ...SHEET_FIXTURES]) {
    const runs = Math.ceil(RUNS / 10);
    const issues = { before: 0, after: 0, beforeWeek: 0, afterWeek: 0 };
    for (let seed = 1; seed <= runs; seed++) {
      const result = await compare(fixture, seed, fixture.label);
      const { now, week } = result;
      issues.before += avoidableLimitIssues(now, result.before, [0, 1]);
      issues.after += avoidableLimitIssues(now, result.after, [0, 1]);
      issues.beforeWeek += avoidableLimitIssues(now, result.oldWeek, [week]);
      issues.afterWeek += avoidableLimitIssues(now, result.newWeek, [week]);
    }
    const ok = !issues.after && !issues.afterWeek;
    if (!ok) failures += 1;
    console.log(`[${ok ? "PASS" : "FAIL"}] ${fixture.label}: ${runs} seeds | weeks above max / below min although a valid week exists, before → after: full ${issues.before} → ${issues.after}, one week ${issues.beforeWeek} → ${issues.afterWeek}`);
  }

  const configs = Math.ceil(RUNS / 10);
  for (let number = 1; number <= configs; number++) {
    for (let seed = 1; seed <= 5; seed++) await compare(randomInput(number), seed, `random setup ${number}`);
  }
  console.log(`[PASS] ${configs} random setups x 5 seeds (preferred, avoid, manual edits): nothing got worse`);

  assert.strictEqual(failures, 0, `${failures} failing check(s)`);
  console.log("PASS");
})().catch(error => {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
});
