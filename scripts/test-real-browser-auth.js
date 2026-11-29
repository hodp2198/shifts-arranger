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

function startTestServer(port = 5500) {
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

async function runBrowserAuthTests() {
  console.log("=================================================");
  console.log("Running Complete Real Browser Authentication Tests");
  console.log("=================================================\n");

  const server = await startTestServer(5500);
  const chromePath = 'C:\\Users\\hodp2\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
  const profileDir = `C:\\Users\\hodp2\\AppData\\Local\\Temp\\chrome-real-test-profile-${Date.now()}`;
  const chrome = spawn(chromePath, [
    '--headless=new',
    '--remote-debugging-port=9228',
    '--disable-gpu',
    '--no-sandbox',
    `--user-data-dir=${profileDir}`,
    'http://localhost:5500'
  ]);

  try {
    await new Promise(r => setTimeout(r, 1500));

    const versionRes = await fetch('http://127.0.0.1:9228/json/version');
    const versionData = await versionRes.json();
    const browserWs = new WebSocket(versionData.webSocketDebuggerUrl);
    let id = 1;
    const callbacks = new Map();
    const networkRequests = [];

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
      } else if (msg.method === 'Network.requestWillBeSent') {
        networkRequests.push(msg.params.request.url);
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

    console.log('[PASS] Chrome DevTools Protocol connected');

    const targetsRes = await sendBrowser('Target.getTargets');
    const firstTarget = targetsRes.result.targetInfos.find(t => t.url.includes('localhost:5500'));
    assert(firstTarget, 'Initial localhost:5500 target must exist');
    const attach1 = await sendBrowser('Target.attachToTarget', { targetId: firstTarget.targetId, flatten: true });
    const session1 = attach1.result.sessionId;

    await sendBrowser('Page.enable', {}, session1);
    await sendBrowser('Runtime.enable', {}, session1);
    await sendBrowser('Network.enable', {}, session1);

    // Step 1: Wait for initial page load, then seed legacy persistent keys AND unrelated app data, then reload
    await new Promise(r => setTimeout(r, 800));
    const seedRes = await sendBrowser('Runtime.evaluate', {
      expression: `(() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem('shifts-arranger-v4', JSON.stringify({ schemaVersion: 4, workers: [] }));
        localStorage.setItem('isolated_dev_auth_logged_in', 'true');
        localStorage.setItem('firebase:authUser:test:[DEFAULT]', '{"uid":"legacy-uid"}');
        const seeded = localStorage.getItem('shifts-arranger-v4');
        location.reload();
        return { seeded: Boolean(seeded), origin: location.origin };
      })()`,
      returnByValue: true
    }, session1);
    console.log("Seed Result:", seedRes.result?.result?.value || seedRes.result);
    await new Promise(r => setTimeout(r, 1800));

    // Step 2: Verify Initial Login Screen Elements, Access Request Link & Legacy Migration
    const initialScreen = await sendBrowser('Runtime.evaluate', {
      expression: `({
        gatekeeperInDom: Boolean(document.getElementById('authGatekeeper')),
        mainShellInDom: Boolean(document.getElementById('mainShell')),
        btnText: document.getElementById('googleBtnText')?.textContent?.trim(),
        googleIconVisible: document.getElementById('googleLoginIcon')?.style?.display !== 'none',
        devIconVisible: document.getElementById('devLoginIcon')?.style?.display !== 'none',
        devNoticeVisible: Boolean(document.getElementById('authDevNotice') && !document.getElementById('authDevNotice').hidden),
        requestAccessExists: Boolean(document.getElementById('requestAccessBtn')),
        requestAccessText: document.getElementById('requestAccessBtn')?.textContent?.trim(),
        requestPromptText: document.getElementById('authRequestAccessRow')?.textContent?.trim(),
        loginBtnDisabled: document.getElementById('googleLoginBtn')?.disabled,
        requestAccessDisabled: document.getElementById('requestAccessBtn')?.disabled,
        unrelatedLocalKept: Boolean(localStorage.getItem('shifts-arranger-v4')),
        legacyDevFlagRemoved: localStorage.getItem('isolated_dev_auth_logged_in') === null
      })`,
      returnByValue: true
    }, session1);
    const initData = initialScreen.result.result.value;
    console.log("Initial Screen State:", initData);

    assert.strictEqual(initData.gatekeeperInDom, true, "Gatekeeper must be in DOM before login");
    assert.strictEqual(initData.mainShellInDom, false, "mainShell must NOT be in DOM before login");
    assert.strictEqual(initData.btnText, "כניסה למצב פיתוח", "Button label MUST be 'כניסה למצב פיתוח'");
    assert.strictEqual(initData.googleIconVisible, false, "Google icon must be hidden in local mode");
    assert.strictEqual(initData.devIconVisible, true, "Dev icon must be visible in local mode");
    assert.strictEqual(initData.devNoticeVisible, true, "Auth dev notice must be visible");
    assert.strictEqual(initData.requestAccessExists, true, "Request access link must exist");
    assert.strictEqual(initData.requestAccessText, "הגש בקשת גישה", "Link text must be 'הגש בקשת גישה'");
    assert.ok(initData.requestPromptText.includes("אין לך הרשאה?"), "Prompt text must include 'אין לך הרשאה?'");
    assert.strictEqual(initData.loginBtnDisabled, false, "Login button must be enabled once initialization completes");
    assert.strictEqual(initData.requestAccessDisabled, false, "Request access button must be enabled once initialization completes");
    assert.strictEqual(initData.unrelatedLocalKept, true, "Unrelated localStorage data must NOT be deleted");
    assert.strictEqual(initData.legacyDevFlagRemoved, true, "Legacy localStorage auth flag must be cleared on load");
    console.log("[PASS] 1. Initial login screen, Hebrew access request link, and selective legacy cleanup verified");

    // Step 3: Click 'כניסה למצב פיתוח'
    await sendBrowser('Runtime.evaluate', {
      expression: `document.getElementById('googleLoginBtn').click();`
    }, session1);
    await new Promise(r => setTimeout(r, 600));

    const loggedInScreen = await sendBrowser('Runtime.evaluate', {
      expression: `({
        gatekeeperInDom: Boolean(document.getElementById('authGatekeeper')),
        mainShellInDom: Boolean(document.getElementById('mainShell')),
        bodyAuthenticated: document.body.classList.contains('authenticated'),
        adminEmail: document.getElementById('adminUserEmail')?.textContent?.trim(),
        devBadgeVisible: Boolean(document.getElementById('devModeBadge') && !document.getElementById('devModeBadge').hidden),
        currentAuthUid: typeof currentAuthUid !== 'undefined' ? currentAuthUid : null
      })`,
      returnByValue: true
    }, session1);
    const loggedData = loggedInScreen.result.result.value;
    assert.strictEqual(loggedData.gatekeeperInDom, false);
    assert.strictEqual(loggedData.mainShellInDom, true);
    assert.strictEqual(loggedData.bodyAuthenticated, true);
    assert.strictEqual(loggedData.adminEmail, "dev-admin@shift-arranger.local");
    assert.strictEqual(loggedData.currentAuthUid, "dev-local-admin");
    assert.strictEqual(loggedData.devBadgeVisible, true);
    console.log("[PASS] 2. Logging in opens the scheduler interface as dev-local-admin");

    // Step 4: Page refresh MUST preserve session authentication
    await sendBrowser('Page.reload', {}, session1);
    await new Promise(r => setTimeout(r, 1500));
    const afterRefresh = await sendBrowser('Runtime.evaluate', {
      expression: `({
        gatekeeperInDom: Boolean(document.getElementById('authGatekeeper')),
        mainShellInDom: Boolean(document.getElementById('mainShell')),
        bodyAuthenticated: document.body.classList.contains('authenticated')
      })`,
      returnByValue: true
    }, session1);
    assert.strictEqual(afterRefresh.result.result.value.mainShellInDom, true, "Page refresh must preserve authentication");
    assert.strictEqual(afterRefresh.result.result.value.gatekeeperInDom, false);
    console.log("[PASS] 3. Page refresh preserves authentication session");

    // Step 5: Opening a new independent tab / fresh session context MUST require login again
    const newTargetRes = await sendBrowser('Target.createTarget', { url: 'http://localhost:5500' });
    const attach2 = await sendBrowser('Target.attachToTarget', { targetId: newTargetRes.result.targetId, flatten: true });
    const session2 = attach2.result.sessionId;
    await sendBrowser('Runtime.enable', {}, session2);
    await new Promise(r => setTimeout(r, 1500));
    const newTabState = await sendBrowser('Runtime.evaluate', {
      expression: `({
        gatekeeperInDom: Boolean(document.getElementById('authGatekeeper')),
        mainShellInDom: Boolean(document.getElementById('mainShell')),
        bodyAuthenticated: document.body.classList.contains('authenticated')
      })`,
      returnByValue: true
    }, session2);
    assert.strictEqual(newTabState.result.result.value.gatekeeperInDom, true, "New session tab must require login");
    assert.strictEqual(newTabState.result.result.value.mainShellInDom, false);
    console.log("[PASS] 4. New tab / reopened app without sessionStorage requires login again");

    // Step 6: Mobile viewport check (390x844 touch device emulation)
    await sendBrowser('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true
    }, session2);
    await sendBrowser('Emulation.setTouchEmulationEnabled', { enabled: true }, session2);
    const mobileCardState = await sendBrowser('Runtime.evaluate', {
      expression: `(() => {
        const card = document.querySelector('.auth-card');
        const link = document.getElementById('requestAccessBtn');
        const rect = link ? link.getBoundingClientRect() : null;
        return {
          cardWidth: card ? card.getBoundingClientRect().width : 0,
          linkVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
          fitsViewport: Boolean(card && card.getBoundingClientRect().right <= 390 && card.getBoundingClientRect().left >= 0)
        };
      })()`,
      returnByValue: true
    }, session2);
    assert.strictEqual(mobileCardState.result.result.value.linkVisible, true, "Access request link must be visible on mobile");
    assert.strictEqual(mobileCardState.result.result.value.fitsViewport, true, "Login card must fit mobile viewport cleanly");

    await sendBrowser('Runtime.evaluate', { expression: `document.getElementById('googleLoginBtn').click();` }, session2);
    await new Promise(r => setTimeout(r, 500));
    await sendBrowser('Page.enable', {}, session2);
    await sendBrowser('Page.reload', {}, session2);
    await new Promise(r => setTimeout(r, 1200));
    const mobileAfterRefresh = await sendBrowser('Runtime.evaluate', {
      expression: `Boolean(document.getElementById('mainShell')) && document.body.classList.contains('authenticated')`,
      returnByValue: true
    }, session2);
    assert.strictEqual(mobileAfterRefresh.result.result.value, true, "Mobile refresh must preserve authentication");
    console.log("[PASS] 5. Mobile viewport layout & session refresh verified");

    // Step 7: Verify Isolation from Production Network Endpoints
    const prodAuthRequests = networkRequests.filter(url =>
      url.includes('identitytoolkit.googleapis.com') ||
      url.includes('securetoken.googleapis.com') ||
      (url.includes('shift-arranger.firebaseapp.com') && !url.includes('localhost'))
    );
    assert.strictEqual(prodAuthRequests.length, 0, "Must NEVER dispatch requests to production Firebase Auth or Google OAuth");
    console.log("[PASS] 6. Zero network requests dispatched to production Firebase Auth or Google OAuth");

    // Step 8: Logout and Re-login
    await sendBrowser('Runtime.evaluate', { expression: `window.authService.logoutAdmin();` }, session1);
    await new Promise(r => setTimeout(r, 400));
    const loggedOutScreen = await sendBrowser('Runtime.evaluate', {
      expression: `({
        gatekeeperInDom: Boolean(document.getElementById('authGatekeeper')),
        mainShellInDom: Boolean(document.getElementById('mainShell')),
        bodyAuthenticated: document.body.classList.contains('authenticated')
      })`,
      returnByValue: true
    }, session1);
    assert.strictEqual(loggedOutScreen.result.result.value.gatekeeperInDom, true);
    assert.strictEqual(loggedOutScreen.result.result.value.mainShellInDom, false);
    assert.strictEqual(loggedOutScreen.result.result.value.bodyAuthenticated, false);
    console.log("[PASS] 7. Logout cleanly restores login gatekeeper");

    browserWs.close();
    console.log("\n=================================================");
    console.log("All Real Browser Authentication Tests PASSED (7/7)");
    console.log("=================================================");
  } finally {
    chrome.kill();
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) {}
  }
}

runBrowserAuthTests().catch(err => {
  console.error("Test failed:", err);
  process.exit(1);
});
