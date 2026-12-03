(function () {
  const STORAGE_KEY = "shifts-arranger-calendar-events-v1";
  const TIMEZONE = "Asia/Jerusalem";

  function eventKey(scheduleId, employeeId, date, role) {
    return `${scheduleId}:${employeeId}:${date}:${role}`;
  }

  function readCreatedEvents() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    } catch (error) {
      localStorage.removeItem(STORAGE_KEY);
      return {};
    }
  }

  function writeCreatedEvents(events) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(events || {}));
  }

  function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim());
  }

  function shiftsForEmployee(schedule, employeeId) {
    const employee = schedule.employees.find(item => item.id === employeeId);
    if (!employee) return [];
    return schedule.entries.flatMap(entry => entry.assignments
      .filter(assignment => assignment.employeeName === employee.name)
      .map(assignment => ({
        key: eventKey(schedule.scheduleId, employee.id, entry.date, assignment.role),
        scheduleId: schedule.scheduleId,
        employeeId: employee.id,
        employeeName: employee.name,
        date: entry.date,
        dayName: entry.dayName,
        role: assignment.role,
        title: assignment.title,
        timezone: schedule.timezone || TIMEZONE,
        startTime: "14:30",
        endTime: "15:30"
      })));
  }

  function icsTimestamp(date, time) {
    return `${date.replace(/-/g, "")}T${time.replace(":", "")}00`;
  }

  function escapeIcs(value) {
    return String(value || "")
      .replace(/\\/g, "\\\\")
      .replace(/\n/g, "\\n")
      .replace(/,/g, "\\,")
      .replace(/;/g, "\\;");
  }

  function foldIcsLine(line) {
    if (line.length <= 72) return line;
    const parts = [];
    let current = line;
    while (current.length > 72) {
      parts.push(current.slice(0, 72));
      current = ` ${current.slice(72)}`;
    }
    parts.push(current);
    return parts.join("\r\n");
  }

  // Legacy fallback kept for manual calendar-file export if direct Google OAuth is unavailable.
  function buildIcs(events, calendarEmail) {
    const now = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Shifts Arranger//Finalized Schedule//HE",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      "X-WR-CALNAME:סידור משמרות"
    ];

    events.forEach(event => {
      lines.push(
        "BEGIN:VEVENT",
        `UID:${escapeIcs(event.key)}@shifts-arranger`,
        `DTSTAMP:${now}`,
        `DTSTART;TZID=${event.timezone}:${icsTimestamp(event.date, event.startTime)}`,
        `DTEND;TZID=${event.timezone}:${icsTimestamp(event.date, event.endTime)}`,
        `SUMMARY:${escapeIcs(event.title)}`,
        `DESCRIPTION:${escapeIcs(`סידור משמרות - ${event.employeeName}`)}`,
        `ORGANIZER;CN=${escapeIcs(event.employeeName)}:mailto:${calendarEmail}`,
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "DESCRIPTION:תזכורת למשמרת",
        "TRIGGER:-PT30M",
        "END:VALARM",
        "END:VEVENT"
      );
    });

    lines.push("END:VCALENDAR");
    return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
  }

  function downloadIcs(events, calendarEmail, scheduleId) {
    const blob = new Blob([buildIcs(events, calendarEmail)], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${scheduleId}-google-calendar.ics`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function googleDateTime(date, time) {
    return `${date}T${time}:00`;
  }

  function googleEventBody(event) {
    return {
      summary: event.title,
      description: `סידור משמרות - ${event.employeeName}`,
      start: {
        dateTime: googleDateTime(event.date, event.startTime),
        timeZone: event.timezone
      },
      end: {
        dateTime: googleDateTime(event.date, event.endTime),
        timeZone: event.timezone
      },
      reminders: {
        useDefault: false,
        overrides: [
          { method: "popup", minutes: 30 }
        ]
      },
      extendedProperties: {
        private: {
          stableKey: event.key,
          scheduleId: event.scheduleId,
          employeeId: event.employeeId,
          role: event.role
        }
      }
    };
  }

  async function googleCalendarRequest(accessToken, path, options = {}) {
    const { assertCalendarExportAllowed } = await import("./calendarIsolation.js");
    assertCalendarExportAllowed();
    const response = await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    });
    if (!response.ok) {
      const text = await response.text();
      const error = new Error(text || `Google Calendar request failed: ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }

  async function findExistingGoogleEvent(accessToken, stableKey) {
    const params = new URLSearchParams({
      privateExtendedProperty: `stableKey=${stableKey}`,
      maxResults: "1",
      singleEvents: "true"
    });
    const result = await googleCalendarRequest(accessToken, `/calendars/primary/events?${params.toString()}`);
    return result.items?.[0] || null;
  }

  async function upsertGoogleEvent(accessToken, event, createdEvents) {
    const body = googleEventBody(event);
    const stored = createdEvents[event.key];
    if (stored?.googleEventId) {
      try {
        return await googleCalendarRequest(accessToken, `/calendars/primary/events/${encodeURIComponent(stored.googleEventId)}`, {
          method: "PATCH",
          body: JSON.stringify(body)
        });
      } catch (error) {
        if (error.status !== 404 && error.status !== 410) throw error;
      }
    }

    const existing = await findExistingGoogleEvent(accessToken, event.key);
    if (existing?.id) {
      return googleCalendarRequest(accessToken, `/calendars/primary/events/${encodeURIComponent(existing.id)}`, {
        method: "PATCH",
        body: JSON.stringify(body)
      });
    }

    return googleCalendarRequest(accessToken, "/calendars/primary/events", {
      method: "POST",
      body: JSON.stringify(body)
    });
  }

  async function createGoogleCalendarEvents({ schedule, employeeId, accessToken }) {
    const { assertCalendarExportAllowed } = await import("./calendarIsolation.js");
    assertCalendarExportAllowed();
    if (!accessToken) {
      throw new Error("Google authorization failed. Please sign in again.");
    }
    const events = shiftsForEmployee(schedule, employeeId);
    if (!events.length) {
      throw new Error("No shifts found for this employee");
    }

    const createdEvents = readCreatedEvents();
    const existing = events.filter(event => createdEvents[event.key]);
    const results = [];

    for (const event of events) {
      const googleEvent = await upsertGoogleEvent(accessToken, event, createdEvents);
      createdEvents[event.key] = {
        eventId: event.key,
        googleEventId: googleEvent.id,
        scheduleId: event.scheduleId,
        employeeId: event.employeeId,
        date: event.date,
        role: event.role,
        calendarAccount: "primary",
        updatedAt: new Date().toISOString()
      };
      results.push(googleEvent);
    }
    writeCreatedEvents(createdEvents);

    return {
      events,
      googleEvents: results,
      existingCount: existing.length,
      createdCount: events.length - existing.length
    };
  }

  async function exportCalendarFile({ schedule, employeeId, calendarEmail }) {
    if (!isValidEmail(calendarEmail)) {
      throw new Error("Invalid email address");
    }
    const events = shiftsForEmployee(schedule, employeeId);
    if (!events.length) {
      throw new Error("No shifts found for this employee");
    }

    const createdEvents = readCreatedEvents();
    const existing = events.filter(event => createdEvents[event.key]);
    downloadIcs(events, calendarEmail, schedule.scheduleId);

    events.forEach(event => {
      createdEvents[event.key] = {
        eventId: event.key,
        scheduleId: event.scheduleId,
        employeeId: event.employeeId,
        date: event.date,
        role: event.role,
        calendarEmail,
        updatedAt: new Date().toISOString()
      };
    });
    writeCreatedEvents(createdEvents);

    return {
      events,
      existingCount: existing.length,
      createdCount: events.length - existing.length
    };
  }

  // ---- Revision-aware sync (G3) ---------------------------------------------------------------
  // Used only for links published with the calendar revision registry (schedule.calendar is set).
  // Legacy links keep createGoogleCalendarEvents above, unchanged.
  //
  // An event is ours only when ALL of its private properties validate in code (app marker, version,
  // manager key, employee identifier, date inside the link period, role, key, revision). Google search
  // filters only narrow the download; they are never trusted. Anything else is never modified or deleted.
  //
  // Order: read link state -> list -> create/update (If-Match) -> re-read link state -> compensate
  // -> fresh list -> deletions (If-Match) -> final link state check. Success is reported only when every
  // step finished and no newer link took over a date during the run.
  const SYNC_APP = "shifts-arranger";
  const SYNC_VERSION = "2";
  const SYNC_ROLES = new Set(["night1", "night2"]);
  const SYNC_STATE_KEY = "shifts-arranger-calendar-sync-v2";
  const SYNC_INCOMPLETE_MESSAGE = "הסנכרון ליומן לא הושלם. אפשר לנסות שוב.";
  const MAX_LIST_PAGES = 40;
  const MAX_CONDITIONAL_ATTEMPTS = 3;

  class CalendarSyncError extends Error {
    constructor(message, result) {
      super(message);
      this.name = "CalendarSyncError";
      this.result = result;
    }
  }

  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }

  function syncKey(ownerKey, employeeId, date, role) {
    return `sa2:${ownerKey}:${employeeId}:${date}:${role}`;
  }

  // Google allows client ids of base32hex characters (a-v, 0-9), 5-1024 long. Hex digits qualify.
  // Google does not guarantee that an id collision is detected, so this id is a hint, never a safeguard.
  async function deterministicEventId(key) {
    return `sa2${(await sha256Hex(key)).slice(0, 40)}`;
  }

  function readSyncState() {
    try {
      return JSON.parse(localStorage.getItem(SYNC_STATE_KEY) || "{}") || {};
    } catch (error) {
      localStorage.removeItem(SYNC_STATE_KEY);
      return {};
    }
  }

  function syncStateKey(schedule, employeeId) {
    return `${schedule.calendar.linkId}:${employeeId}`;
  }

  // True when this employee's shifts from this link were fully synced on this device.
  function isLinkSynced(schedule, employeeId) {
    const record = readSyncState()[syncStateKey(schedule, employeeId)];
    return Boolean(record && record.revision === schedule.calendar.revision);
  }

  function markLinkSynced(schedule, employeeId) {
    const state = readSyncState();
    state[syncStateKey(schedule, employeeId)] = { revision: schedule.calendar.revision, syncedAt: new Date().toISOString() };
    localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(state));
  }

  function linkPeriodDates(calendar) {
    const dates = [];
    const cursor = new Date(`${calendar.startIso}T00:00:00Z`);
    while (dates.length < 400) {
      const iso = cursor.toISOString().slice(0, 10);
      dates.push(iso);
      if (iso >= calendar.endIso) break;
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return dates;
  }

  // Dates of this link that a newer link has not taken over.
  function activeLinkDates(calendar, supersededDates = calendar.supersededDates || []) {
    const frozen = new Set(supersededDates);
    return linkPeriodDates(calendar).filter(date => !frozen.has(date));
  }

  function validCalendarInfo(calendar) {
    return Boolean(calendar
      && Number.isSafeInteger(calendar.revision) && calendar.revision > 0
      && /^[0-9a-f]{32}$/.test(calendar.ownerKey || "")
      && /^\d{4}-\d{2}-\d{2}$/.test(calendar.startIso || "") && /^\d{4}-\d{2}-\d{2}$/.test(calendar.endIso || "")
      && calendar.startIso <= calendar.endIso
      && typeof calendar.linkId === "string" && calendar.linkId);
  }

  function syncEventBody(event, ctx) {
    const base = googleEventBody(event);
    return {
      summary: base.summary,
      description: base.description,
      start: base.start,
      end: base.end,
      reminders: base.reminders,
      status: "confirmed",
      extendedProperties: {
        private: {
          app: SYNC_APP,
          v: SYNC_VERSION,
          owner: ctx.ownerKey,
          emp: ctx.employeeId,
          date: event.date,
          role: event.role,
          rev: String(ctx.revision),
          key: event.key
        }
      }
    };
  }

  // Offset of a time zone (ms) at a moment in time, including daylight saving time.
  function zoneOffsetMs(utcMs, timeZone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit"
    }).formatToParts(new Date(utcMs)).map(part => [part.type, part.value]));
    return Date.UTC(+parts.year, parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - utcMs;
  }

  // The moment an event time stands for. Google answers with RFC 3339 times that carry an offset
  // ("2027-01-03T14:30:00+02:00") even when they were sent without one plus a timeZone, so times are
  // compared as moments, never as text. An unknown time zone falls back to the text (an extra update at worst).
  function eventInstant(time) {
    const text = time?.dateTime || "";
    try {
      if (/(Z|[+-]\d\d:\d\d)$/i.test(text)) {
        const ms = Date.parse(text);
        if (!Number.isNaN(ms)) return `t:${ms}`;
      }
      const local = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d))?$/.exec(text);
      if (local && time.timeZone) {
        const wall = Date.UTC(+local[1], local[2] - 1, +local[3], +local[4], +local[5], +(local[6] || 0));
        const firstGuess = wall - zoneOffsetMs(wall, time.timeZone);
        return `t:${wall - zoneOffsetMs(firstGuess, time.timeZone)}`; // second pass: exact across a DST change
      }
    } catch (error) {
      // Unknown time zone: compare the text.
    }
    return `s:${text}`;
  }

  function sameEventContent(item, body) {
    const pick = value => JSON.stringify([
      value?.summary || "", value?.description || "",
      eventInstant(value?.start), value?.start?.timeZone || "",
      eventInstant(value?.end), value?.end?.timeZone || "",
      value?.extendedProperties?.private?.rev || ""
    ]);
    return pick(item) === pick(body);
  }

  // Independent ownership check. Returns null for anything that is not provably this sync's own event.
  function ownSyncEvent(item, ctx, { allowCancelled = false } = {}) {
    const props = item?.extendedProperties?.private;
    if (!props || typeof item.id !== "string" || !item.id) return null;
    if (!allowCancelled && item.status === "cancelled") return null;
    if (props.app !== SYNC_APP || props.v !== SYNC_VERSION) return null;
    if (props.owner !== ctx.ownerKey || props.emp !== ctx.employeeId) return null;
    if (!SYNC_ROLES.has(props.role) || !/^\d{4}-\d{2}-\d{2}$/.test(props.date || "")) return null;
    if (props.date < ctx.startIso || props.date > ctx.endIso) return null;
    if (props.key !== syncKey(ctx.ownerKey, ctx.employeeId, props.date, props.role)) return null;
    if (!/^[1-9]\d{0,15}$/.test(props.rev || "")) return null;
    return { id: item.id, etag: item.etag || null, date: props.date, role: props.role, key: props.key,
      rev: Number(props.rev), status: item.status || "confirmed", item };
  }

  function shiftDays(iso, days) {
    const date = new Date(`${iso}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }

  async function listOwnSyncEvents(accessToken, ctx) {
    const found = [];
    let pageToken = "";
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const params = new URLSearchParams({
        singleEvents: "true",
        showDeleted: "false",
        maxResults: "2500",
        // Bounds are generous on purpose: ownership is decided by ownSyncEvent, not by the query.
        timeMin: `${shiftDays(ctx.startIso, -2)}T00:00:00Z`,
        timeMax: `${shiftDays(ctx.endIso, 3)}T00:00:00Z`
      });
      params.append("privateExtendedProperty", `app=${SYNC_APP}`);
      params.append("privateExtendedProperty", `owner=${ctx.ownerKey}`);
      params.append("privateExtendedProperty", `emp=${ctx.employeeId}`);
      if (pageToken) params.set("pageToken", pageToken);
      const result = await googleRequestWithRetry(accessToken, `/calendars/primary/events?${params.toString()}`, {}, ctx);
      for (const item of result?.items || []) {
        const own = ownSyncEvent(item, ctx);
        if (own) found.push(own);
      }
      pageToken = result?.nextPageToken || "";
      if (!pageToken) return found;
    }
    throw new CalendarSyncError(SYNC_INCOMPLETE_MESSAGE, null);
  }

  function isRateLimited(error) {
    if (error?.status === 429) return true;
    return error?.status === 403 && /rateLimitExceeded|userRateLimitExceeded/.test(String(error.message || ""));
  }

  async function googleRequestWithRetry(accessToken, path, options, ctx) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await googleCalendarRequest(accessToken, path, options);
      } catch (error) {
        if (!isRateLimited(error) || attempt >= 3) throw error;
        await new Promise(resolve => setTimeout(resolve, (ctx.backoffMs ?? 500) * 2 ** attempt));
      }
    }
  }

  function eventPath(id) {
    return `/calendars/primary/events/${encodeURIComponent(id)}`;
  }

  async function getEventById(accessToken, id, ctx) {
    try {
      return await googleRequestWithRetry(accessToken, eventPath(id), {}, ctx);
    } catch (error) {
      if (error.status === 404 || error.status === 410) return null;
      throw error;
    }
  }

  // Conditional full update (If-Match). Never writes over a newer revision or over an event that is not ours.
  // Returns { status: "updated" | "newer" | "conflict", event? }.
  async function conditionalUpdate(accessToken, target, body, ctx, { allowCancelled = false } = {}) {
    let current = target;
    for (let attempt = 0; attempt < MAX_CONDITIONAL_ATTEMPTS; attempt++) {
      if (current.rev > ctx.revision) return { status: "newer" };
      if (!current.etag) return { status: "conflict" };
      try {
        const event = await googleRequestWithRetry(accessToken, eventPath(current.id), {
          method: "PUT",
          headers: { "If-Match": current.etag },
          body: JSON.stringify(body)
        }, ctx);
        return { status: "updated", event };
      } catch (error) {
        if (error.status === 404 || error.status === 410) return { status: "conflict" };
        if (error.status !== 412) throw error;
        const fresh = await getEventById(accessToken, current.id, ctx);
        const own = fresh && ownSyncEvent(fresh, ctx, { allowCancelled });
        if (!own || own.key !== target.key) return { status: "conflict" };
        current = own;
      }
    }
    return { status: "conflict" };
  }

  // Conditional delete (If-Match). 404/410 mean it is already gone.
  // Returns "deleted" | "gone" | "newer" | "conflict".
  async function conditionalDelete(accessToken, target, ctx) {
    let current = target;
    for (let attempt = 0; attempt < MAX_CONDITIONAL_ATTEMPTS; attempt++) {
      if (current.rev > ctx.revision) return "newer";
      if (!current.etag) return "conflict";
      try {
        await googleRequestWithRetry(accessToken, eventPath(current.id), {
          method: "DELETE",
          headers: { "If-Match": current.etag }
        }, ctx);
        return "deleted";
      } catch (error) {
        if (error.status === 404 || error.status === 410) return "gone";
        if (error.status !== 412) throw error;
        const fresh = await getEventById(accessToken, current.id, ctx);
        if (!fresh || fresh.status === "cancelled") return "gone";
        const own = ownSyncEvent(fresh, ctx);
        if (!own) return "conflict";
        current = own;
      }
    }
    return "conflict";
  }

  // Insert with the deterministic id; on 409 inspect the existing event before doing anything.
  // Returns { status: "created" | "updated" | "newer" | "conflict", event? }.
  async function insertSyncEvent(accessToken, desired, body, ctx) {
    const id = await deterministicEventId(desired.key);
    try {
      const event = await googleRequestWithRetry(accessToken, "/calendars/primary/events", {
        method: "POST",
        body: JSON.stringify({ ...body, id })
      }, ctx);
      return { status: "created", event };
    } catch (error) {
      if (error.status !== 409) throw error;
    }
    const existing = await getEventById(accessToken, id, ctx);
    if (!existing) return { status: "conflict" };
    const own = ownSyncEvent(existing, ctx, { allowCancelled: true });
    if (own && own.key === desired.key) {
      // Ours (possibly deleted by the employee): restore it, unless a newer revision wrote it.
      return conditionalUpdate(accessToken, own, body, ctx, { allowCancelled: true });
    }
    if (existing.status === "cancelled") {
      // A deleted event that cannot be proven ours or theirs: never resurrect anything blindly.
      return { status: "conflict" };
    }
    // A foreign event that happens to use the id: leave it untouched and let Google choose an id.
    const event = await googleRequestWithRetry(accessToken, "/calendars/primary/events", {
      method: "POST",
      body: JSON.stringify(body)
    }, ctx);
    return { status: "created", event };
  }

  function canonicalOf(matches, preferredId) {
    return matches.find(item => item.id === preferredId)
      || [...matches].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
      || null;
  }

  function groupByKey(events) {
    const groups = new Map();
    for (const event of events) {
      if (!groups.has(event.key)) groups.set(event.key, []);
      groups.get(event.key).push(event);
    }
    return groups;
  }

  function assertLinkState(state, ctx) {
    if (!state || state.revision !== ctx.revision || !Array.isArray(state.supersededDates)) {
      throw new CalendarSyncError(SYNC_INCOMPLETE_MESSAGE, null);
    }
    return new Set(state.supersededDates);
  }

  async function syncGoogleCalendarEvents({ schedule, employeeId, accessToken, readLinkState, backoffMs }) {
    const { assertCalendarExportAllowed } = await import("./calendarIsolation.js");
    assertCalendarExportAllowed();
    if (!accessToken) {
      throw new Error("Google authorization failed. Please sign in again.");
    }
    const calendar = schedule?.calendar;
    if (!validCalendarInfo(calendar) || typeof readLinkState !== "function") {
      throw new Error("קישור הסידור אינו תקין או שחסרים בו נתונים.");
    }
    const employee = (schedule.employees || []).find(item => item?.id === employeeId);
    if (!employee || !/^[0-9a-v]{8,64}$/.test(employeeId)) {
      throw new Error("No shifts found for this employee");
    }
    const ctx = { ownerKey: calendar.ownerKey, employeeId, revision: calendar.revision,
      startIso: calendar.startIso, endIso: calendar.endIso, backoffMs };
    const result = { created: 0, updated: 0, unchanged: 0, deleted: 0, skippedNewer: 0,
      frozenDates: [], newlyFrozenDates: [], conflicts: 0, compensated: 0, complete: false, stale: false };

    // 1. Which dates this link still owns.
    const frozenAtStart = assertLinkState(await readLinkState(), ctx);
    const desired = new Map();
    for (const shift of shiftsForEmployee(schedule, employeeId)) {
      if (!SYNC_ROLES.has(shift.role) || shift.date < ctx.startIso || shift.date > ctx.endIso) continue;
      if (frozenAtStart.has(shift.date)) continue;
      const key = syncKey(ctx.ownerKey, employeeId, shift.date, shift.role);
      desired.set(key, { ...shift, key });
    }

    // 2. Read, then create/update. Nothing is deleted in this phase.
    const existing = groupByKey(await listOwnSyncEvents(accessToken, ctx));
    const writtenThisRun = [];
    for (const [key, shift] of desired) {
      const body = syncEventBody(shift, ctx);
      const matches = existing.get(key) || [];
      if (matches.some(item => item.rev > ctx.revision)) {
        result.skippedNewer++;
        continue;
      }
      const keep = canonicalOf(matches, await deterministicEventId(key));
      let outcome;
      if (keep) {
        if (keep.rev === ctx.revision && sameEventContent(keep.item, body)) {
          result.unchanged++;
          continue;
        }
        outcome = await conditionalUpdate(accessToken, keep, body, ctx);
      } else {
        outcome = await insertSyncEvent(accessToken, shift, body, ctx);
      }
      if (outcome.status === "created") result.created++;
      else if (outcome.status === "updated") result.updated++;
      else if (outcome.status === "newer") result.skippedNewer++;
      else result.conflicts++;
      if (outcome.event?.id && (outcome.status === "created" || outcome.status === "updated")) {
        writtenThisRun.push({ id: outcome.event.id, etag: outcome.event.etag || null, date: shift.date,
          role: shift.role, key, rev: ctx.revision, created: outcome.status === "created" });
      }
    }

    // 3. Re-read the link: a newer link may have taken over dates while we were writing.
    const frozenAfterWrites = assertLinkState(await readLinkState(), ctx);
    const newlyFrozen = new Set([...frozenAfterWrites].filter(date => !frozenAtStart.has(date)));
    let compensationFailed = false;
    if (newlyFrozen.size) {
      result.stale = true;
      // Undo only the events this run created on those dates. Updates there are left to the newer
      // link, whose sync replaces them (they carry this older revision).
      for (const written of writtenThisRun.filter(item => item.created && newlyFrozen.has(item.date))) {
        try {
          const outcome = await conditionalDelete(accessToken, written, ctx);
          if (outcome === "deleted" || outcome === "gone") result.compensated++;
          else if (outcome === "conflict") compensationFailed = true;
        } catch (error) {
          compensationFailed = true;
        }
      }
    }

    // 4. Deletions, only after every read and write: shifts removed from this link, and duplicates.
    //    Only on dates this link still owns, only events of this or an older revision, each with If-Match.
    const fresh = groupByKey(await listOwnSyncEvents(accessToken, ctx));
    for (const [key, matches] of fresh) {
      const date = matches[0].date;
      if (frozenAfterWrites.has(date)) continue;
      if (matches.some(item => item.rev > ctx.revision)) continue;
      let doomed;
      if (desired.has(key)) {
        const keep = canonicalOf(matches, await deterministicEventId(key));
        doomed = matches.filter(item => item !== keep);
      } else {
        doomed = matches;
      }
      for (const target of doomed) {
        const outcome = await conditionalDelete(accessToken, target, ctx);
        if (outcome === "deleted") result.deleted++;
        else if (outcome === "newer") result.skippedNewer++;
        else if (outcome === "conflict") result.conflicts++;
      }
    }

    // 5. Final check: success only if no newer link took over anything during the whole run.
    const frozenAtEnd = assertLinkState(await readLinkState(), ctx);
    for (const date of frozenAtEnd) {
      if (!frozenAtStart.has(date)) newlyFrozen.add(date);
    }
    result.frozenDates = [...frozenAtEnd].sort();
    result.newlyFrozenDates = [...newlyFrozen].sort();
    result.stale = newlyFrozen.size > 0;

    if (compensationFailed || result.conflicts) {
      throw new CalendarSyncError(SYNC_INCOMPLETE_MESSAGE, result);
    }
    result.complete = !result.stale;
    if (result.complete) markLinkSynced(schedule, employeeId);
    return result;
  }

  window.calendarService = {
    eventKey,
    readCreatedEvents,
    isValidEmail,
    shiftsForEmployee,
    createGoogleCalendarEvents,
    exportCalendarFile,
    syncGoogleCalendarEvents,
    activeLinkDates,
    isLinkSynced,
    syncKey,
    deterministicEventId
  };
})();
