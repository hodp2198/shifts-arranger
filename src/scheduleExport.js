(function () {
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();

  function bytesToBase64Url(bytes) {
    let binary = "";
    bytes.forEach(byte => {
      binary += String.fromCharCode(byte);
    });
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  function base64UrlToBytes(value) {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    return Uint8Array.from(atob(padded), char => char.charCodeAt(0));
  }

  function encodePayload(payload) {
    return bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
  }

  function decodePayload(value) {
    return JSON.parse(textDecoder.decode(base64UrlToBytes(value)));
  }

  async function compressText(value) {
    if (!("CompressionStream" in window)) return null;
    const stream = new Blob([value]).stream().pipeThrough(new CompressionStream("gzip"));
    const buffer = await new Response(stream).arrayBuffer();
    return new Uint8Array(buffer);
  }

  async function decompressText(value) {
    if (!("DecompressionStream" in window)) {
      throw new Error("This browser cannot open compressed schedule links.");
    }
    const stream = new Blob([base64UrlToBytes(value)]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).text();
  }

  function createScheduleId() {
    const bytes = new Uint8Array(10);
    crypto.getRandomValues(bytes);
    return `schedule-${bytesToBase64Url(bytes)}`;
  }

  function employeeId(name) {
    return String(name || "")
      .trim()
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0591-\u05C7]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "employee";
  }

  function compactPayload(payload) {
    const employeeNames = (payload.employees || []).map(employee => employee.name);
    const employeeIndexes = new Map(employeeNames.map((name, index) => [name, index]));
    return {
      v: 2,
      id: payload.scheduleId,
      c: payload.createdAt,
      tz: payload.timezone,
      w: (payload.weeks || []).map(week => [week.startDate, week.endDate, week.label]),
      e: employeeNames,
      d: (payload.entries || []).map(entry => {
        const night1 = entry.assignments?.find(assignment => assignment.role === "night1");
        const night2 = entry.assignments?.find(assignment => assignment.role === "night2");
        return [
          entry.date,
          entry.dayName,
          night1 ? employeeIndexes.get(night1.employeeName) : -1,
          night2 ? employeeIndexes.get(night2.employeeName) : -1
        ];
      })
    };
  }

  const CALENDAR_STABLE_ID = /^[0-9a-v]{8,64}$/;
  const CALENDAR_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

  // Same normalization as calendarRevisionRegistry.normalizeEmployeeName.
  function normalizeEmployeeName(name) {
    return String(name ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
  }

  // Links published with the calendar revision registry (G3) carry r/o/p/i. A link that claims them but
  // carries invalid values is rejected instead of silently falling back to the legacy behavior.
  function compactCalendarInfo(payload) {
    if (payload.r === undefined && payload.o === undefined && payload.p === undefined && payload.i === undefined) return null;
    const names = payload.e || [];
    const valid = Number.isSafeInteger(payload.r) && payload.r > 0
      && typeof payload.o === "string" && /^[0-9a-f]{32}$/.test(payload.o)
      && Array.isArray(payload.p) && payload.p.length === 2
      && payload.p.every(value => typeof value === "string" && CALENDAR_ISO_DATE.test(value)) && payload.p[0] <= payload.p[1]
      && Array.isArray(payload.i) && payload.i.length === names.length
      && payload.i.every(id => typeof id === "string" && CALENDAR_STABLE_ID.test(id))
      && new Set(payload.i).size === payload.i.length;
    if (!valid) throw new Error("קישור הסידור אינו תקין או שחסרים בו נתונים.");
    return { revision: payload.r, ownerKey: payload.o, startIso: payload.p[0], endIso: payload.p[1] };
  }

  function expandCompactPayload(payload) {
    if (!payload || payload.v !== 2) return payload;
    const calendar = compactCalendarInfo(payload);
    const employees = (payload.e || []).map((name, index) => ({
      id: calendar ? payload.i[index] : employeeId(name),
      name
    }));
    return {
      ...(calendar ? { calendar } : {}),
      scheduleId: payload.id,
      createdAt: payload.c,
      timezone: payload.tz || "Asia/Jerusalem",
      weeks: (payload.w || []).map((week, index) => ({
        index,
        startDate: week[0],
        endDate: week[1],
        label: week[2] || ""
      })),
      employees,
      entries: (payload.d || []).map(entry => {
        const assignments = [];
        const night1Name = payload.e?.[entry[2]];
        const night2Name = payload.e?.[entry[3]];
        if (night1Name) {
          assignments.push({ employeeName: night1Name, role: "night1", title: "נייט 1" });
        }
        if (night2Name) {
          assignments.push({ employeeName: night2Name, role: "night2", title: "נייט 2" });
        }
        return {
          date: entry[0],
          dayName: entry[1],
          assignments
        };
      }).filter(entry => entry.assignments.length),
      whatsappText: ""
    };
  }

  function payloadPeriod(payload) {
    const starts = (payload.weeks || []).map(week => week.startDate).filter(Boolean).sort();
    const ends = (payload.weeks || []).map(week => week.endDate).filter(Boolean).sort();
    const entryDates = (payload.entries || []).map(entry => entry.date).filter(Boolean).sort();
    const startIso = [starts[0], entryDates[0]].filter(Boolean).sort()[0];
    const endIso = [ends[ends.length - 1], entryDates[entryDates.length - 1]].filter(Boolean).sort().pop();
    if (!CALENDAR_ISO_DATE.test(startIso || "") || !CALENDAR_ISO_DATE.test(endIso || "")) {
      throw new Error("תקופת הסידור אינה תקינה.");
    }
    return { startIso, endIso };
  }

  // Builds the stored link text with the calendar revision fields decided inside the publish transaction.
  function compactCalendarPayload(payload, { revision, ownerKey, employees, startIso, endIso }) {
    const compact = compactPayload(payload);
    const listed = new Set(compact.e.map(normalizeEmployeeName));
    const extraNames = employees.filter(item => item.extra && !listed.has(normalizeEmployeeName(item.name))).map(item => item.name);
    compact.e = [...compact.e, ...extraNames];
    const idByName = new Map(employees.map(item => [normalizeEmployeeName(item.name), item.id]));
    compact.i = compact.e.map(name => idByName.get(normalizeEmployeeName(name)));
    if (compact.i.some(id => !id)) throw new Error("זיהוי העובדים בקישור נכשל.");
    compact.r = revision;
    compact.o = ownerKey;
    compact.p = [startIso, endIso];
    return JSON.stringify(compact);
  }

  async function createEmployeeExportLink(payload, pagePath, uid = null) {
    const url = new URL(pagePath, window.location.href);
    const store = await import("./firebaseScheduleStore.js");
    let result;
    if (uid) {
      const { startIso, endIso } = payloadPeriod(payload);
      result = await store.publishCalendarLink({
        uid,
        startIso,
        endIso,
        employeeNames: (payload.employees || []).map(employee => employee.name),
        buildPayload: details => compactCalendarPayload(payload, details)
      });
    } else {
      // Legacy (no manager session): unchanged format and behavior.
      result = await store.saveSchedulePayload(JSON.stringify(compactPayload(payload)), uid);
    }
    url.search = "";
    if (result.uid) {
      url.searchParams.set("u", result.uid);
    }
    url.searchParams.set("id", result.id);
    url.hash = "";
    return url.href;
  }

  async function createLegacyEmployeeExportLink(payload, pagePath) {
    const url = new URL(pagePath, window.location.href);
    const compact = JSON.stringify(compactPayload(payload));
    const compressed = await compressText(compact);
    url.hash = compressed
      ? `z=${bytesToBase64Url(compressed)}`
      : `p=${bytesToBase64Url(textEncoder.encode(compact))}`;
    return url.href;
  }

  async function readPayloadFromHash() {
    const hash = window.location.hash.replace(/^#/, "");
    const params = new URLSearchParams(hash);
    const compressed = params.get("z");
    if (compressed) {
      return expandCompactPayload(JSON.parse(await decompressText(compressed)));
    }
    const packed = params.get("p");
    if (packed) {
      return expandCompactPayload(JSON.parse(textDecoder.decode(base64UrlToBytes(packed))));
    }
    const data = params.get("data");
    return data ? decodePayload(data) : null;
  }

  async function readPayloadFromFirestoreId() {
    const params = new URLSearchParams(window.location.search);
    const id = params.get("id");
    const uid = params.get("u");
    if (!id) return null;
    const { loadScheduleRecord } = await import("./firebaseScheduleStore.js");
    const record = await loadScheduleRecord(id, uid);
    const schedule = expandCompactPayload(JSON.parse(record.payload));
    if (schedule?.calendar) {
      // The revision inside the link text must match the one the publish transaction stored on the document.
      if (!record.calendar || record.calendar.revision !== schedule.calendar.revision) {
        throw new Error("נתוני הסידור בקישור אינם תקינים.");
      }
      schedule.calendar = { ...schedule.calendar, linkId: id, uid, supersededDates: record.calendar.supersededDates };
    }
    return schedule;
  }

  // Re-reads the link document: which of its dates a newer link has taken over since the page loaded.
  async function readCalendarLinkState(schedule) {
    const calendar = schedule?.calendar;
    if (!calendar?.linkId) throw new Error("נתוני הסידור בקישור אינם תקינים.");
    const { loadScheduleRecord } = await import("./firebaseScheduleStore.js");
    const record = await loadScheduleRecord(calendar.linkId, calendar.uid);
    if (!record.calendar || record.calendar.revision !== calendar.revision) {
      throw new Error("נתוני הסידור בקישור אינם תקינים.");
    }
    return record.calendar;
  }

  async function readEmployeePayload() {
    const firestorePayload = await readPayloadFromFirestoreId().catch(() => null);
    return firestorePayload || readPayloadFromHash();
  }

  window.scheduleExport = {
    createScheduleId,
    employeeId,
    createEmployeeExportLink,
    createLegacyEmployeeExportLink,
    readPayloadFromHash,
    readEmployeePayload,
    readCalendarLinkState,
    expandCompactPayload,
    compactCalendarPayload
  };
})();
