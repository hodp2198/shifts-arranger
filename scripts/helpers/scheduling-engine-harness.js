/**
 * Scheduling Engine Test Harness
 *
 * Loads the REAL production scheduling engine (the main inline <script> of index.html,
 * plus vendor/hebcal-core.min.js, src/calendarRules.js, src/constraintParser.js and
 * src/workerAvailability.js) into an isolated Node.js `vm` context. No production file
 * is modified, copied into the repository, or re-implemented here.
 *
 * What the harness provides (and nothing more):
 * - A minimal fake DOM: generic inert elements plus "worker cards" exposing only the
 *   inputs the engine reads (.min-shifts, .max-shifts, .night2-only, .active-worker, .constraints).
 * - A seeded, reproducible Math.random inside the sandbox (production code is untouched).
 * - A network kill-switch: fetch/XMLHttpRequest/WebSocket throw inside the sandbox.
 * - A tiny bridge exposing the script's top-level `let/const` bindings (WORKERS, state),
 *   which are not reachable as globals from outside a vm context.
 *
 * Synthetic data only. No Firebase module is ever loaded (the Firebase code lives in a
 * separate <script type="module"> that this harness does not execute).
 *
 * The project root can be overridden with SHIFT_ARRANGER_ROOT (used for mutation testing
 * against temporary copies outside the repository).
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const DEFAULT_ROOT = path.resolve(__dirname, "..", "..");
const PROJECT_ROOT = process.env.SHIFT_ARRANGER_ROOT
  ? path.resolve(process.env.SHIFT_ARRANGER_ROOT)
  : DEFAULT_ROOT;

const LIBRARY_FILES = [
  "vendor/hebcal-core.min.js",
  "src/calendarRules.js",
  "src/constraintParser.js",
  "src/workerAvailability.js"
];

// The shift-button handler in index.html sets this value before rendering a schedule.
const PRODUCTION_SHUFFLE_SEED = 34;

let compiledScripts = null;

function loadEngineSource(root) {
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  const engine = inlineScripts.filter(code => code.includes("function generateSchedule("));
  if (engine.length !== 1) {
    throw new Error(`Expected exactly one inline engine <script> in index.html, found ${engine.length}`);
  }
  return engine[0];
}

function getCompiledScripts() {
  if (compiledScripts) return compiledScripts;
  const libraries = LIBRARY_FILES.map(file => {
    let code = fs.readFileSync(path.join(PROJECT_ROOT, file), "utf8");
    if (file.includes("hebcal")) code += "\n;window.hebcal = hebcal;";
    return new vm.Script(code, { filename: file });
  });
  const bridge = `
;globalThis.__testBridge = {
  setWorkers(list) { WORKERS = list; },
  getWorkers() { return WORKERS; },
  // A hydrated session = a fully loaded workspace, official-schedule list included (as loadUserWorkspace does).
  setSession(uid, hydrated) { currentAuthUid = uid; isWorkspaceHydrated = hydrated; officialSchedulesLoaded = hydrated; },
  getSession() { return { uid: currentAuthUid, hydrated: isWorkspaceHydrated, officialSchedulesLoaded }; },
  state
};`;
  const engine = new vm.Script(loadEngineSource(PROJECT_ROOT) + bridge, { filename: "index.html#inline-engine" });
  compiledScripts = { libraries, engine };
  return compiledScripts;
}

function createSeededRandomSource(seed) {
  // mulberry32: small, well-known, deterministic PRNG.
  return `(function () {
    let a = ${Number(seed) >>> 0};
    Math.random = function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })();`;
}

function createFakeElement(props = {}) {
  const listeners = {};
  const element = {
    listeners,
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    textContent: "",
    innerHTML: "",
    title: "",
    style: {},
    dataset: {},
    options: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    // Listeners are recorded (never invoked automatically) so tests can trigger the real UI handlers.
    addEventListener(type, handler) { (listeners[type] = listeners[type] || []).push(handler); },
    removeEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
    appendChild() {},
    remove() {},
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  return Object.assign(element, props);
}

function createWorkerCard(worker) {
  const parts = {
    ".min-shifts": createFakeElement({ value: String(worker.min) }),
    ".max-shifts": createFakeElement({ value: String(worker.max) }),
    ".night2-only": createFakeElement({ checked: Boolean(worker.onlyNight2) }),
    ".active-worker": createFakeElement({ checked: worker.active !== false }),
    ".constraints": createFakeElement({ value: worker.constraints || "" }),
    ".worker-meta": createFakeElement(),
    ".worker-availability": createFakeElement(),
    ".one-time-indicator": createFakeElement()
  };
  return createFakeElement({
    dataset: { worker: worker.name },
    querySelector: selector => parts[selector] || null,
    parts
  });
}

/**
 * Creates a fresh, fully isolated engine instance.
 * @param {{ seed?: number }} options
 */
function createEngine(options = {}) {
  const seed = options.seed ?? 1;
  const { libraries, engine } = getCompiledScripts();

  const elementsById = new Map();
  let workerCards = [];

  const document = {
    title: "",
    body: createFakeElement(),
    documentElement: createFakeElement(),
    getElementById(id) {
      if (!elementsById.has(id)) elementsById.set(id, createFakeElement({ id }));
      return elementsById.get(id);
    },
    querySelector(selector) {
      // Supports the worker-card lookup used when a saved workspace is applied: .worker[data-worker="NAME"]
      const match = /^\.worker\[data-worker="(.*)"\]$/.exec(selector);
      if (match) return workerCards.find(card => card.dataset.worker === match[1]) || null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === ".worker") return [...workerCards];
      return [];
    },
    createElement: () => createFakeElement(),
    addEventListener() {}
  };

  const blockedNetwork = () => {
    throw new Error("Network access is disabled inside the scheduling engine test harness.");
  };

  const sandbox = {
    document,
    console: { log() {}, info() {}, debug() {}, warn() {}, error() {} },
    history: { pushState() {}, replaceState() {} },
    location: { pathname: "/", hash: "", search: "", hostname: "localhost", protocol: "http:", port: "" },
    navigator: { clipboard: { writeText: async () => {} } },
    alert() {},
    confirm: () => false,
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    fetch: blockedNetwork,
    XMLHttpRequest: blockedNetwork,
    WebSocket: blockedNetwork,
    CSS: { escape: value => String(value) }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(createSeededRandomSource(seed), sandbox);
  for (const script of libraries) script.runInContext(sandbox);
  engine.runInContext(sandbox);

  const bridge = sandbox.__testBridge;

  const api = {
    sandbox,

    /**
     * Configures the period and workers through the same inputs the UI provides.
     * @param {{
     *   startDate: string, weekCount?: number,
     *   workers: Array<{name: string, min: number, max: number, onlyNight2?: boolean, active?: boolean}>,
     *   oneTimeRules?: string,
     *   special?: Object<string, {closed: boolean, label?: string}>,
     *   manualOverrides?: Object
     * }} config
     */
    configure(config) {
      document.getElementById("startDate").value = config.startDate;
      document.getElementById("weekCount").value = String(config.weekCount ?? 2);
      document.getElementById("oneTimeRules").value = config.oneTimeRules || "";
      bridge.setWorkers(config.workers.map(worker => ({
        name: worker.name,
        min: worker.min,
        max: worker.max,
        onlyNight2: Boolean(worker.onlyNight2),
        aliases: []
      })));
      workerCards = config.workers.map(createWorkerCard);
      bridge.state.special = config.special ? JSON.parse(JSON.stringify(config.special)) : {};
      bridge.state.manualOverrides = config.manualOverrides ? JSON.parse(JSON.stringify(config.manualOverrides)) : {};
      return api;
    },

    /** Production schedule days (calendar rules + manual special days applied). */
    days() {
      return sandbox.getScheduleDays();
    },

    openDays() {
      return api.days().filter(day => !day.closed);
    },

    /**
     * Restores a worker's availability through the production restore path
     * (WorkerAvailability.deserializeAvailability + setWorkerAvailability),
     * exactly as a saved workspace is restored.
     */
    setAvailability(name, availability) {
      const restored = sandbox.WorkerAvailability.deserializeAvailability({
        workerName: name,
        blocked: availability.blocked || [],
        avoid: availability.avoid || [],
        preferred: availability.preferred || [],
        submitted: availability.submitted || [],
        hasSubmitted: availability.hasSubmitted ?? true,
        source: availability.source || "submitted",
        rawConstraints: "",
        manualEdits: [],
        warnings: [],
        criticalErrors: availability.criticalErrors || []
      });
      sandbox.setWorkerAvailability(name, restored);
      return api;
    },

    /** Convenience: worker submitted every open day except `blocked`. */
    submitAllOpenDays(name, extra = {}) {
      const blocked = new Set(extra.blocked || []);
      const submitted = api.openDays().map(day => day.iso).filter(iso => !blocked.has(iso));
      return api.setAvailability(name, { ...extra, blocked: [...blocked], submitted });
    },

    /** Free-text constraints through the production parser path (parseConstraints + populateAvailabilityFromParsed). */
    setConstraintsText(name, text) {
      const card = workerCards.find(item => item.dataset.worker === name);
      if (card) card.parts[".constraints"].value = text;
      const availability = sandbox.getWorkerAvailability(name);
      const parsed = sandbox.parseConstraints(text, name);
      sandbox.WorkerAvailability.populateAvailabilityFromParsed(availability, parsed, sandbox.getScheduleDays());
      return api;
    },

    /** Raw production generator (no manual overrides), as in generateSchedule(). */
    generateRaw({ shuffleSeed = PRODUCTION_SHUFFLE_SEED } = {}) {
      bridge.state.shuffleSeed = shuffleSeed;
      sandbox.syncOneTimeConstraintsNow("test harness");
      return sandbox.generateSchedule();
    },

    /**
     * Exactly the "build schedule" button path:
     *   state.shuffleSeed = 34; syncOneTimeConstraintsNow(); await renderSchedule();
     * Returns the resulting production state (schedule, warnings, workers).
     */
    async build({ shuffleSeed = PRODUCTION_SHUFFLE_SEED } = {}) {
      bridge.state.shuffleSeed = shuffleSeed;
      bridge.state.currentSchedule = null;
      sandbox.syncOneTimeConstraintsNow("test harness");
      await sandbox.renderSchedule();
      return {
        schedule: bridge.state.currentSchedule,
        warnings: [...bridge.state.currentWarnings],
        workers: bridge.state.currentWorkers,
        plainText: document.getElementById("plainResult").value
      };
    },

    validate(schedule, workers) {
      return sandbox.validateSchedule(schedule, workers, "test", { silent: true });
    },

    /** Installs fake services/globals (e.g. userDataService, fairnessService, scheduleExport) into the sandbox. */
    installServices(services) {
      Object.assign(sandbox, services);
      return api;
    },

    /** Sets the signed-in uid and the "workspace hydrated" flag that gate saveState. */
    setSession(uid, hydrated = true) {
      bridge.setSession(uid, hydrated);
      return api;
    },

    session() {
      return bridge.getSession();
    },

    /** Runs the real handlers the page registered on an element id, in order. */
    async trigger(id, type = "click", event = {}) {
      const handlers = document.getElementById(id).listeners[type] || [];
      if (!handlers.length) throw new Error(`No '${type}' handler registered on #${id}`);
      for (const handler of handlers) await handler({ preventDefault() {}, target: createFakeElement(), ...event });
    },

    element(id) {
      return document.getElementById(id);
    },

    state: bridge.state
  };

  return api;
}

/** Flattens a production schedule object into plain, comparable rows. */
function scheduleRows(schedule) {
  if (!schedule) return [];
  return Object.values(schedule)
    .flat()
    .map(entry => ({
      iso: entry.day.iso,
      week: entry.day.week,
      dayIndex: entry.day.dayIndex,
      closed: Boolean(entry.closed),
      first: entry.closed ? null : (entry.first?.name || null),
      second: entry.closed ? null : (entry.second?.name || null),
      manualOverride: Boolean(entry.manualOverride)
    }))
    .sort((a, b) => a.iso.localeCompare(b.iso));
}

/** Weekly shift counts per worker, computed independently from the engine's own counters. */
function weeklyCounts(schedule) {
  const counts = new Map();
  for (const row of scheduleRows(schedule)) {
    if (row.closed) continue;
    for (const name of [row.first, row.second]) {
      if (!name) continue;
      const key = `${name}|${row.week}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return counts;
}

module.exports = {
  PROJECT_ROOT,
  PRODUCTION_SHUFFLE_SEED,
  createEngine,
  createFakeElement,
  scheduleRows,
  weeklyCounts
};
