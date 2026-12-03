/**
 * Live Google Calendar test of the calendar sync, in a SEPARATE, EMPTY test calendar of your own account.
 * Step-by-step instructions (Hebrew): docs/backup-and-calendar-test.md
 *
 *   PowerShell:  $env:GOOGLE_CALENDAR_TOKEN = "<access token>"   (scope: calendar.events, from OAuth Playground)
 *                $env:TEST_CALENDAR_ID = "<id>@group.calendar.google.com"
 *                node scripts/calendar-live-test.js --check      (read-only: token works, calendar is empty)
 *                node scripts/calendar-live-test.js              (the test; removes its events at the end)
 *
 * What runs: the app's own src/calendarService.js and src/scheduleExport.js (unchanged), exactly as the
 * employee page runs them, with synthetic employees. Links are published to an in-memory store: Firebase,
 * the live site and real employee data are never touched (every non-Google request is blocked).
 *
 * Safety guards:
 *   - The app always writes to the 'primary' calendar; this script redirects ONLY the events API of
 *     'primary' to the test calendar. Any other Google URL stops the run.
 *   - TEST_CALENDAR_ID must be a secondary calendar (…@group.calendar.google.com); 'primary' and personal
 *     addresses are refused. The calendar must be EMPTY when the test starts.
 *   - The token is read only from the environment, never printed (it is masked in error messages), and
 *     nothing is written to disk.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const realFetch = globalThis.fetch;
// Firebase modules run in their isolated local mode; nothing but the guarded Google requests may leave.
globalThis.fetch = async url => { throw new Error(`network blocked: ${url}`); };
const memory = new Map();
globalThis.localStorage = {
  getItem: key => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: key => memory.delete(key)
};

const TOKEN = process.env.GOOGLE_CALENDAR_TOKEN || "";
const CALENDAR_ID = (process.env.TEST_CALENDAR_ID || "").trim();
const CHECK_ONLY = process.argv.includes("--check");
const mask = text => (TOKEN ? String(text).split(TOKEN).join("<token>") : String(text));
const stop = message => { console.error(`STOPPED: ${mask(message)}`); process.exit(1); };

if (!TOKEN) stop("set GOOGLE_CALENDAR_TOKEN (see docs/backup-and-calendar-test.md)");
if (!CALENDAR_ID) stop("set TEST_CALENDAR_ID to the ID of a NEW, EMPTY test calendar");
if (!/^[a-z0-9._-]+@group\.calendar\.google\.com$/i.test(CALENDAR_ID)) {
  stop("TEST_CALENDAR_ID must be a secondary calendar ID ending in @group.calendar.google.com ('primary' and personal addresses are refused)");
}

const API = "https://www.googleapis.com/calendar/v3/calendars/";
const APP_EVENTS = `${API}primary/events`;
const TEST_EVENTS = `${API}${encodeURIComponent(CALENDAR_ID)}/events`;
const stats = { writes: 0, requests: 0, violations: [] };

// The ONLY way a request reaches Google: it must target the events API, and it is pinned to the test calendar.
function googleFetch(url, options = {}) {
  let target = String(url);
  if (target === APP_EVENTS || target.startsWith(`${APP_EVENTS}/`) || target.startsWith(`${APP_EVENTS}?`)) {
    target = TEST_EVENTS + target.slice(APP_EVENTS.length);
  }
  if (!(target === TEST_EVENTS || target.startsWith(`${TEST_EVENTS}/`) || target.startsWith(`${TEST_EVENTS}?`))) {
    stats.violations.push(target.split("?")[0]);
    return Promise.reject(new Error("SAFETY STOP: request outside the test calendar was blocked"));
  }
  const method = (options.method || "GET").toUpperCase();
  stats.requests++;
  if (method !== "GET") stats.writes++;
  return realFetch(target, options);
}

async function raw(pathAndQuery = "", options = {}) {
  const res = await googleFetch(`${TEST_EVENTS}${pathAndQuery}`, {
    ...options, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...(options.headers || {}) }
  });
  if (res.status === 204) return null;
  const body = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(`Google ${res.status}: ${body?.error?.message || ""}`), { status: res.status });
  return body;
}

const PERIOD = { start: "2027-01-03", end: "2027-01-09" };
async function listAll() {
  const items = [];
  let pageToken = "";
  do {
    const qs = new URLSearchParams({ singleEvents: "true", showDeleted: "false", maxResults: "2500",
      timeMin: "2027-01-01T00:00:00Z", timeMax: "2027-01-12T00:00:00Z" });
    if (pageToken) qs.set("pageToken", pageToken);
    const page = await raw(`?${qs}`);
    items.push(...(page.items || []));
    pageToken = page.nextPageToken || "";
  } while (pageToken);
  return items;
}

// ---- The app's own modules, unchanged, in sandboxes (as in scripts/test-calendar-sync.js) -------------
function replaceAll(source, pattern, replacement, minimum) {
  assert.ok((source.match(pattern) || []).length >= minimum, `expected ${pattern}`);
  return source.replace(pattern, replacement);
}
let storeModule = null;
function loadCalendarService() {
  const source = replaceAll(fs.readFileSync(path.join(ROOT, "src/calendarService.js"), "utf8"),
    /await import\("\.\/calendarIsolation\.js"\)/g, "__isolation", 3);
  const deviceStorage = new Map();
  const sandbox = {
    location: { hostname: "shift-arranger.web.app", port: "", protocol: "https:" },
    URLSearchParams, URL, TextEncoder, crypto: globalThis.crypto, setTimeout, clearTimeout, console, Date, Blob,
    localStorage: { getItem: k => (deviceStorage.has(k) ? deviceStorage.get(k) : null), setItem: (k, v) => deviceStorage.set(k, String(v)), removeItem: k => deviceStorage.delete(k) },
    fetch: googleFetch,
    __isolation: { assertCalendarExportAllowed() {} }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox.calendarService;
}
function loadScheduleExport({ search = "", hash = "" } = {}) {
  const source = replaceAll(fs.readFileSync(path.join(ROOT, "src/scheduleExport.js"), "utf8"),
    /await import\("\.\/firebaseScheduleStore\.js"\)/g, "__store", 3);
  const sandbox = {
    location: { href: `https://shift-arranger.web.app/employee-calendar.html${search}${hash}`, search, hash, hostname: "shift-arranger.web.app", port: "", protocol: "https:" },
    URL, URLSearchParams, TextEncoder, TextDecoder, crypto: globalThis.crypto, Blob, Response,
    CompressionStream: globalThis.CompressionStream, DecompressionStream: globalThis.DecompressionStream,
    btoa: text => Buffer.from(text, "binary").toString("base64"), atob: text => Buffer.from(text, "base64").toString("binary"),
    __store: storeModule
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox.scheduleExport;
}

const MANAGER = `live-test-${crypto.randomBytes(6).toString("hex")}`; // fresh identity every run
const A = "עובד בדיקה א", B = "עובד בדיקה ב";
const TITLES = { night1: "נייט 1", night2: "נייט 2" };
function payloadOf(shifts, extraNames = []) {
  const byDate = new Map();
  for (const [date, role, name] of shifts) {
    if (!byDate.has(date)) byDate.set(date, { date, dayName: "יום", assignments: [] });
    byDate.get(date).assignments.push({ employeeName: name, role, title: TITLES[role] });
  }
  const names = [...new Set([...shifts.map(item => item[2]), ...extraNames])].sort((x, y) => x.localeCompare(y, "he"));
  return { scheduleId: "schedule-live-test", createdAt: new Date().toISOString(), timezone: "Asia/Jerusalem",
    weeks: [{ index: 0, label: "", startDate: PERIOD.start, endDate: PERIOD.end }],
    employees: names.map(name => ({ id: name, name })),
    entries: [...byDate.values()].sort((x, y) => x.date.localeCompare(y.date)), whatsappText: "" };
}
async function publish(shifts, extraNames) {
  const link = await loadScheduleExport().createEmployeeExportLink(payloadOf(shifts, extraNames), "employee-calendar.html", MANAGER);
  const url = new URL(link);
  const page = loadScheduleExport({ search: url.search, hash: url.hash });
  const schedule = await page.readEmployeePayload();
  return { schedule, readLinkState: () => page.readCalendarLinkState(schedule) };
}
const idOf = (opened, name) => opened.schedule.employees.find(item => item.name === name).id;
const service = () => loadCalendarService();
async function sync(opened, name, token = TOKEN) {
  return service().syncGoogleCalendarEvents({ schedule: opened.schedule, employeeId: idOf(opened, name), accessToken: token, readLinkState: opened.readLinkState });
}
async function shiftsOf(opened, name) {
  const emp = idOf(opened, name), owner = opened.schedule.calendar.ownerKey;
  return (await listAll()).filter(e => e.extendedProperties?.private?.owner === owner && e.extendedProperties.private.emp === emp)
    .map(e => `${e.extendedProperties.private.date} ${e.extendedProperties.private.role}`).sort();
}

// ---- Run ---------------------------------------------------------------------------------------------
const results = [];
async function step(name, fn) {
  const writesBefore = stats.writes;
  try { await fn(); results.push(true); console.log(`[PASS] ${name}`); }
  catch (error) { results.push(false); console.log(`[FAIL] ${name}\n    ${mask(error.message)}`); }
  if (stats.violations.length) stop(`a request outside the test calendar was attempted and blocked (${stats.violations[0]}); nothing else was run`);
  return stats.writes - writesBefore;
}

(async () => {
  // Pre-flight (read-only): the token works and the test calendar is empty.
  let existing;
  try { existing = await listAll(); }
  catch (error) { stop(`cannot read the test calendar (${mask(error.message)}). Check the token (valid 1 hour) and TEST_CALENDAR_ID.`); }
  if (existing.length) stop(`the test calendar is not empty (${existing.length} events in the test period). Use a NEW, EMPTY calendar.`);
  const any = await raw("?maxResults=1&showDeleted=false");
  if ((any.items || []).length) stop("the test calendar is not empty. Use a NEW, EMPTY calendar.");
  console.log("Pre-flight OK: token works, test calendar is empty.");
  if (CHECK_ONLY) return;

  storeModule = await import(pathToFileURL(path.join(ROOT, "src/firebaseScheduleStore.js")).href);
  let personal, linkA, linkB, linkC;

  await step("L0. A personal (non-app) event is placed in the test calendar to prove it is never touched", async () => {
    personal = await raw("", { method: "POST", body: JSON.stringify({ summary: "אירוע אישי — אסור לגעת",
      start: { dateTime: "2027-01-05T14:00:00", timeZone: "Asia/Jerusalem" }, end: { dateTime: "2027-01-05T15:00:00", timeZone: "Asia/Jerusalem" } }) });
    assert.ok(personal.id);
  });
  await step("L1. First sync creates exactly the employee's shifts", async () => {
    linkA = await publish([[PERIOD.start, "night1", A], ["2027-01-05", "night2", A], ["2027-01-07", "night1", A], ["2027-01-04", "night1", B]]);
    const result = await sync(linkA, A);
    assert.equal(result.complete, true);
    assert.equal(result.created, 3);
    assert.deepEqual(await shiftsOf(linkA, A), ["2027-01-03 night1", "2027-01-05 night2", "2027-01-07 night1"]);
  });
  await step("L2. Syncing the same link again: no duplicates, nothing written", async () => {
    const writesBefore = stats.writes;
    const result = await sync(linkA, A);
    assert.equal(result.complete, true);
    assert.equal(result.created + result.updated + result.deleted, 0);
    assert.equal(stats.writes, writesBefore, "no write requests");
    assert.equal((await shiftsOf(linkA, A)).length, 3);
  });
  await step("L3. A revised schedule (role changed, shift removed, shift added) gives exactly the new shifts", async () => {
    linkB = await publish([[PERIOD.start, "night2", A], ["2027-01-07", "night1", A], ["2027-01-08", "night1", A], ["2027-01-04", "night1", B]]);
    const result = await sync(linkB, A);
    assert.equal(result.complete, true);
    assert.deepEqual(await shiftsOf(linkB, A), ["2027-01-03 night2", "2027-01-07 night1", "2027-01-08 night1"]);
  });
  await step("L4. The OLD link can no longer change anything (its dates belong to the newer link)", async () => {
    const writesBefore = stats.writes;
    const result = await sync(linkA, A);
    assert.equal(result.frozenDates.length, 7, "all 7 dates taken over");
    assert.equal(stats.writes, writesBefore, "no write requests");
    assert.deepEqual(await shiftsOf(linkB, A), ["2027-01-03 night2", "2027-01-07 night1", "2027-01-08 night1"]);
  });
  await step("L5. An employee removed from every shift: their earlier shifts are removed", async () => {
    linkC = await publish([["2027-01-04", "night1", B]], [A]);
    const result = await sync(linkC, A);
    assert.equal(result.complete, true);
    assert.deepEqual(await shiftsOf(linkC, A), []);
  });
  await step("L6. An invalid token is never reported as success and changes nothing", async () => {
    const before = (await listAll()).map(e => `${e.id}:${e.etag}`).sort();
    let succeeded = false;
    try { succeeded = (await sync(linkC, A, "invalid-token")).complete === true; } catch (error) { succeeded = false; }
    assert.equal(succeeded, false);
    assert.deepEqual((await listAll()).map(e => `${e.id}:${e.etag}`).sort(), before);
  });
  await step("L7. The personal event is exactly as it was", async () => {
    const now = await raw(`/${encodeURIComponent(personal.id)}`);
    assert.equal(now.etag, personal.etag);
    assert.equal(now.status, "confirmed");
  });
  await step("L8. Cleanup: every event of this run is removed from the test calendar", async () => {
    for (const event of await listAll()) await raw(`/${encodeURIComponent(event.id)}`, { method: "DELETE" });
    assert.equal((await listAll()).length, 0);
  });

  const passed = results.filter(Boolean).length;
  console.log(`\nLive calendar test: ${passed} passed, ${results.length - passed} failed. Google requests: ${stats.requests}, blocked: ${stats.violations.length}.`);
  console.log("Now delete the test calendar in Google Calendar and revoke the OAuth Playground access (see the instructions).");
  process.exitCode = passed === results.length ? 0 : 1;
})().catch(error => stop(error.message));
