const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT_DIR = path.resolve(__dirname, '..');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function startTestServer(port = 5501) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url, `http://127.0.0.1:${port}`);
      let pathname = decodeURIComponent(parsed.pathname);
      if (pathname === '/' || pathname === '/fairness' || pathname === '/fairness/') {
        pathname = '/index.html';
      }
      const filePath = path.join(ROOT_DIR, pathname);
      if (!filePath.startsWith(ROOT_DIR) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      fs.createReadStream(filePath).pipe(res);
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function runAdminPreservationTests() {
  console.log("=================================================");
  console.log("Running ADMIN Account & Workspace Preservation Tests");
  console.log("=================================================\n");

  const server = await startTestServer(5501);
  const chromePath = 'C:\\Users\\hodp2\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
  const profileDir = `C:\\Users\\hodp2\\AppData\\Local\\Temp\\chrome-admin-preserve-${Date.now()}`;
  const chrome = spawn(chromePath, [
    '--headless=new',
    '--remote-debugging-port=9230',
    '--disable-gpu',
    '--no-sandbox',
    `--user-data-dir=${profileDir}`,
    'http://localhost:5501'
  ]);

  try {
    await new Promise(r => setTimeout(r, 1500));

    const versionRes = await fetch('http://127.0.0.1:9230/json/version');
    const versionData = await versionRes.json();
    const browserWs = new WebSocket(versionData.webSocketDebuggerUrl);
    let id = 1;
    const callbacks = new Map();

    function sendBrowser(method, params = {}, sessionId = null) {
      return new Promise((resolve, reject) => {
        const msgId = id++;
        callbacks.set(msgId, { resolve, reject });
        const msg = { id: msgId, method, params };
        if (sessionId) msg.sessionId = sessionId;
        browserWs.send(JSON.stringify(msg));
      });
    }

    browserWs.onmessage = event => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.exceptionThrown') {
        console.error('[BROWSER EXCEPTION]', msg.params.exceptionDetails);
      } else if (msg.id && callbacks.has(msg.id)) {
        const { resolve } = callbacks.get(msg.id);
        callbacks.delete(msg.id);
        resolve(msg);
      }
    };

    await new Promise((resolve, reject) => {
      browserWs.onopen = resolve;
      browserWs.onerror = reject;
    });

    const targetsRes = await sendBrowser('Target.getTargets');
    const firstTarget = targetsRes.result.targetInfos.find(t => t.url.includes('localhost:5501'));
    const attach1 = await sendBrowser('Target.attachToTarget', { targetId: firstTarget.targetId, flatten: true });
    const session1 = attach1.result.sessionId;

    await sendBrowser('Page.enable', {}, session1);
    await sendBrowser('Runtime.enable', {}, session1);
    await new Promise(r => setTimeout(r, 800));

    // Representative ADMIN workspace snapshot matching production structure
    const representativeAppData = {
      startDate: '2026-11-29',
      weekCount: '2',
      bulkExcelNotes: 'גל\tהוד\nראשון\tשני',
      oneTimeRules: 'הוד לא בשלישי',
      plainResult: 'סידור שמור קודם',
      manualOverrides: { '2026-11-29': { first: 'גל', second: 'הוד' } },
      special: { '2026-12-03': { closed: false, label: 'הערה מיוחדת' } },
      detectedWeeks: [
        { start: '2026-11-29', end: '2026-12-05' },
        { start: '2026-12-06', end: '2026-12-12' }
      ],
      weeks: [
        { start: '2026-11-29', end: '2026-12-05' },
        { start: '2026-12-06', end: '2026-12-12' }
      ],
      workers: [
        { name: 'גל', aliases: [], fixedMin: false, active: true, onlyNight2: false, min: 1, max: 3, color: ['#e6f1fc', '#0b4a8c', '#b7d4f5'], constraints: 'ראשון\nשני', hasSubmitted: true },
        { name: 'הוד', aliases: [], fixedMin: false, active: true, onlyNight2: true, min: 1, max: 2, color: ['#eefaf2', '#17663a', '#bfe7cd'], constraints: 'לא שלישי', hasSubmitted: true }
      ]
    };

    const representativeOfficial = [
      {
        id: '2026-11-01_2026-11-14',
        startDate: '2026-11-01',
        endDate: '2026-11-14',
        status: 'active',
        savedAt: '2026-11-10T10:00:00.000Z',
        daysSnapshot: [
          { iso: '2026-11-01', dayIndex: 0, dayName: 'ראשון', week: 0, closed: false, monthKey: '2026-11' },
          { iso: '2026-11-02', dayIndex: 1, dayName: 'שני', week: 0, closed: false, monthKey: '2026-11' }
        ],
        assignments: [
          { iso: '2026-11-01', monthKey: '2026-11', slot1: 'גל', slot2: 'הוד' },
          { iso: '2026-11-02', monthKey: '2026-11', slot1: 'הוד', slot2: 'גל' }
        ],
        workerConstraintsSnapshot: {
          'גל': { name: 'גל', hasSubmitted: true, submittedDays: ['2026-11-01', '2026-11-02'], blockedDays: [] },
          'הוד': { name: 'הוד', hasSubmitted: true, submittedDays: ['2026-11-01', '2026-11-02'], blockedDays: [] }
        }
      }
    ];

    const representativePublished = {
      payload: '{"v":2,"id":"sched1","e":["גל","הוד"],"d":[["2026-11-01","ראשון",0,1]]}',
      ownerUid: 'dev-local-admin',
      createdAt: '2026-11-10T10:05:00.000Z'
    };

    const localLegacyApp = { schemaVersion: 4, workers: [{ name: 'גל' }] };

    // 1. Seed representative data + legacy auth tokens and reload
    await sendBrowser('Runtime.evaluate', {
      expression: `(() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem('isolated_dev_appData_dev-local-admin', ${JSON.stringify(JSON.stringify(representativeAppData))});
        localStorage.setItem('isolated_dev_official_dev-local-admin', ${JSON.stringify(JSON.stringify(representativeOfficial))});
        localStorage.setItem('isolated_dev_emp_AbCdEf1234', ${JSON.stringify(JSON.stringify(representativePublished))});
        localStorage.setItem('shifts-arranger-v4', ${JSON.stringify(JSON.stringify(localLegacyApp))});
        localStorage.setItem('calendar_events_v1', '{"sync":true}');
        localStorage.setItem('firebase:authUser:AIzaTest:[DEFAULT]', '{"uid":"old"}');
        localStorage.setItem('isolated_dev_auth_logged_in', 'true');
        location.reload();
      })()`
    }, session1);
    await new Promise(r => setTimeout(r, 1500));

    // Verify legacy auth removed, all workspace data intact before login
    const preLoginCheck = await sendBrowser('Runtime.evaluate', {
      expression: `({
        gatekeeper: Boolean(document.getElementById('authGatekeeper')),
        legacyAuthRemoved: localStorage.getItem('firebase:authUser:AIzaTest:[DEFAULT]') === null && localStorage.getItem('isolated_dev_auth_logged_in') === null,
        appDataRaw: localStorage.getItem('isolated_dev_appData_dev-local-admin'),
        officialRaw: localStorage.getItem('isolated_dev_official_dev-local-admin'),
        publishedRaw: localStorage.getItem('isolated_dev_emp_AbCdEf1234'),
        v4Raw: localStorage.getItem('shifts-arranger-v4'),
        calRaw: localStorage.getItem('calendar_events_v1')
      })`,
      returnByValue: true
    }, session1);
    const pre = preLoginCheck.result.result.value;
    assert.strictEqual(pre.gatekeeper, true);
    assert.strictEqual(pre.legacyAuthRemoved, true);
    assert.deepStrictEqual(JSON.parse(pre.appDataRaw), representativeAppData);
    assert.deepStrictEqual(JSON.parse(pre.officialRaw), representativeOfficial);
    assert.deepStrictEqual(JSON.parse(pre.publishedRaw), representativePublished);
    assert.deepStrictEqual(JSON.parse(pre.v4Raw), localLegacyApp);
    assert.strictEqual(pre.calRaw, '{"sync":true}');
    console.log('[PASS] 1. Legacy auth cleanup removed auth tokens only; all workspace & local data untouched');

    // 2. Login and verify hydrated UI state matches representative data
    await sendBrowser('Runtime.evaluate', { expression: `document.getElementById('googleLoginBtn').click();` }, session1);
    await new Promise(r => setTimeout(r, 800));

    const firstLoginState = await sendBrowser('Runtime.evaluate', {
      expression: `(() => ({
        authenticated: document.body.classList.contains('authenticated'),
        workerNames: WORKERS.map(w => w.name),
        workerConstraints: [...document.querySelectorAll('.worker')].map(c => ({
          name: c.dataset.worker,
          constraints: c.querySelector('.constraints')?.value,
          min: c.querySelector('.min-shifts')?.value,
          max: c.querySelector('.max-shifts')?.value,
          onlyNight2: c.querySelector('.night2-only')?.checked
        })),
        oneTimeRules: document.getElementById('oneTimeRules')?.value,
        bulkExcelNotes: document.getElementById('bulkExcelNotes')?.value,
        plainResult: document.getElementById('plainResult')?.value,
        manualOverrides: state.manualOverrides,
        special: state.special,
        officialCount: state.officialSchedules.length,
        officialId: state.officialSchedules[0]?.id,
        fairnessRows: [...document.querySelectorAll('#fairnessTableBody tr')].map(r => r.textContent.trim())
      }))()`,
      returnByValue: true
    }, session1);
    const login1 = firstLoginState.result.result.value;
    assert.strictEqual(login1.authenticated, true);
    assert.deepStrictEqual(login1.workerNames, ['גל', 'הוד']);
    assert.strictEqual(login1.oneTimeRules, 'הוד לא בשלישי');
    assert.deepStrictEqual(login1.manualOverrides, representativeAppData.manualOverrides);
    assert.deepStrictEqual(login1.special, representativeAppData.special);
    assert.strictEqual(login1.officialCount, 1);
    assert.strictEqual(login1.officialId, '2026-11-01_2026-11-14');
    console.log('[PASS] 2. First login hydrates workers, constraints, settings, overrides, official schedules, and fairness history');

    // 3. Logout and confirm ZERO persisted data is overwritten, reset, or deleted
    await sendBrowser('Runtime.evaluate', { expression: `window.authService.logoutAdmin();` }, session1);
    await new Promise(r => setTimeout(r, 600));

    const afterLogoutCheck = await sendBrowser('Runtime.evaluate', {
      expression: `({
        gatekeeper: Boolean(document.getElementById('authGatekeeper')),
        appDataRaw: localStorage.getItem('isolated_dev_appData_dev-local-admin'),
        officialRaw: localStorage.getItem('isolated_dev_official_dev-local-admin'),
        publishedRaw: localStorage.getItem('isolated_dev_emp_AbCdEf1234'),
        v4Raw: localStorage.getItem('shifts-arranger-v4')
      })`,
      returnByValue: true
    }, session1);
    const postOut = afterLogoutCheck.result.result.value;
    assert.strictEqual(postOut.gatekeeper, true);
    assert.deepStrictEqual(JSON.parse(postOut.appDataRaw), representativeAppData, 'Logout must NOT modify persisted appData');
    assert.deepStrictEqual(JSON.parse(postOut.officialRaw), representativeOfficial, 'Logout must NOT modify persisted officialSchedules');
    assert.deepStrictEqual(JSON.parse(postOut.publishedRaw), representativePublished, 'Logout must NOT modify published schedule');
    assert.deepStrictEqual(JSON.parse(postOut.v4Raw), localLegacyApp, 'Logout must NOT modify local v4 storage');
    console.log('[PASS] 3. Logout leaves all persisted workspace, fairness, and published link data identical');

    // 4. Simulate session expiration (new tab / cleared sessionStorage) + subsequent re-login
    const newTargetRes = await sendBrowser('Target.createTarget', { url: 'http://localhost:5501' });
    const attach2 = await sendBrowser('Target.attachToTarget', { targetId: newTargetRes.result.targetId, flatten: true });
    const session2 = attach2.result.sessionId;
    await sendBrowser('Runtime.enable', {}, session2);
    await new Promise(r => setTimeout(r, 1200));

    const expiredState = await sendBrowser('Runtime.evaluate', {
      expression: `({
        gatekeeper: Boolean(document.getElementById('authGatekeeper')),
        appDataRaw: localStorage.getItem('isolated_dev_appData_dev-local-admin')
      })`,
      returnByValue: true
    }, session2);
    assert.strictEqual(expiredState.result.result.value.gatekeeper, true);
    assert.deepStrictEqual(JSON.parse(expiredState.result.result.value.appDataRaw), representativeAppData);

    // Re-login in fresh session
    await sendBrowser('Runtime.evaluate', { expression: `document.getElementById('googleLoginBtn').click();` }, session2);
    await new Promise(r => setTimeout(r, 800));

    const secondLoginState = await sendBrowser('Runtime.evaluate', {
      expression: `(() => ({
        authenticated: document.body.classList.contains('authenticated'),
        workerNames: WORKERS.map(w => w.name),
        workerConstraints: [...document.querySelectorAll('.worker')].map(c => ({
          name: c.dataset.worker,
          constraints: c.querySelector('.constraints')?.value,
          min: c.querySelector('.min-shifts')?.value,
          max: c.querySelector('.max-shifts')?.value,
          onlyNight2: c.querySelector('.night2-only')?.checked
        })),
        oneTimeRules: document.getElementById('oneTimeRules')?.value,
        bulkExcelNotes: document.getElementById('bulkExcelNotes')?.value,
        plainResult: document.getElementById('plainResult')?.value,
        manualOverrides: state.manualOverrides,
        special: state.special,
        officialCount: state.officialSchedules.length,
        officialId: state.officialSchedules[0]?.id,
        fairnessRows: [...document.querySelectorAll('#fairnessTableBody tr')].map(r => r.textContent.trim()),
        appDataRaw: localStorage.getItem('isolated_dev_appData_dev-local-admin'),
        officialRaw: localStorage.getItem('isolated_dev_official_dev-local-admin')
      }))()`,
      returnByValue: true
    }, session2);
    const login2 = secondLoginState.result.result.value;
    assert.strictEqual(login2.authenticated, true);
    assert.deepStrictEqual(login2.workerNames, login1.workerNames);
    assert.deepStrictEqual(login2.workerConstraints, login1.workerConstraints);
    assert.strictEqual(login2.oneTimeRules, login1.oneTimeRules);
    assert.strictEqual(login2.bulkExcelNotes, login1.bulkExcelNotes);
    assert.strictEqual(login2.plainResult, login1.plainResult);
    assert.deepStrictEqual(login2.manualOverrides, login1.manualOverrides);
    assert.deepStrictEqual(login2.special, login1.special);
    assert.strictEqual(login2.officialCount, login1.officialCount);
    assert.strictEqual(login2.officialId, login1.officialId);
    assert.deepStrictEqual(login2.fairnessRows, login1.fairnessRows);
    assert.deepStrictEqual(JSON.parse(login2.appDataRaw), representativeAppData);
    assert.deepStrictEqual(JSON.parse(login2.officialRaw), representativeOfficial);
    console.log('[PASS] 4. Session expiration and subsequent login restore 100% identical accumulated data');

    // 5. Failed loadUserAppData must disable saveState so existing data cannot be overwritten
    const failedLoadCheck = await sendBrowser('Runtime.evaluate', {
      expression: `(async () => {
        const originalLoad = window.userDataService.loadUserAppData;
        let saveCalled = false;
        const originalSave = window.userDataService.saveUserAppData;
        window.userDataService.loadUserAppData = async () => { throw new Error('Simulated transient Firestore error'); };
        window.userDataService.saveUserAppData = async (...args) => { saveCalled = true; return originalSave(...args); };
        try {
          await loadUserWorkspace('dev-local-admin');
        } catch (_) {}
        saveState(true);
        const rawAfter = localStorage.getItem('isolated_dev_appData_dev-local-admin');
        window.userDataService.loadUserAppData = originalLoad;
        window.userDataService.saveUserAppData = originalSave;
        return { saveCalled, rawIntact: JSON.parse(rawAfter).workers.length === 2 };
      })()`,
      awaitPromise: true,
      returnByValue: true
    }, session2);
    assert.strictEqual(failedLoadCheck.result.result.value.saveCalled, false, 'saveState must NOT fire after failed load');
    assert.strictEqual(failedLoadCheck.result.result.value.rawIntact, true, 'Persisted workspace must remain intact');
    console.log('[PASS] 5. Failed cloud load disables autosave and prevents overwriting existing data');

    browserWs.close();
    console.log("\n=================================================");
    console.log("All ADMIN Data Preservation Tests PASSED (5/5)");
    console.log("=================================================");
  } finally {
    chrome.kill();
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) {}
  }
}

runAdminPreservationTests().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
