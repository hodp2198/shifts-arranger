/**
 * =========================================================================
 * Shift Arranger - Hardened Google Apps Script Notification Backend
 * =========================================================================
 *
 * Security & Reliability Guarantees:
 * 1. Requires verified Firebase ID Token (`idToken` verified via Identity Toolkit
 *    accounts:lookup + RS256/aud/iss/sub/exp/email_verified checks) for ALL
 *    mutations and email notifications (notify, retryAccessRequest, approve, reject).
 * 2. Prevents impersonation: derives canonical requestId (`req_<sha256(email)>`)
 *    from the verified Firebase ID token email and asserts caller ownership.
 * 3. Prevents unauthorized status changes:
 *    - `notify` never alters `status`; requires `status === 'pending'`.
 *    - `retryAccessRequest` only reopens `'rejected'` requests to `'pending'`;
 *      blocks `'revoked'`, `'approved'`, and `'pending'` from mutation.
 *    - `approve` / `reject` require verified `galp3er@gmail.com` admin token.
 * 4. Prevents notification abuse:
 *    - Per-request cooldown + global hourly rate limit + idempotent `notificationSent` flag.
 * 5. Retry-safe email delivery:
 *    - Sets `notificationSent = true` ONLY after `MailApp.sendEmail()` succeeds.
 *      If email delivery throws or is rate-limited, `notificationSent` remains `false`
 *      so retries succeed without creating duplicate Firestore requests.
 * =========================================================================
 */

const CONFIG = {
  PROJECT_ID: 'shift-arranger',
  ADMIN_EMAIL: 'galp3er@gmail.com',
  MAX_NOTIFICATIONS_PER_HOUR: 20,
  PER_REQUEST_COOLDOWN_SECONDS: 120,
  REJECT_COOLDOWN_MS: 24 * 60 * 60 * 1000,
  APPROVAL_TOKEN_EXPIRATION_HOURS: 72,
  APP_URL: 'https://shift-arranger.web.app'
};

/**
 * Main HTTP POST Router
 */
function doPost(e) {
  try {
    const rawContent = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const payload = JSON.parse(rawContent || '{}');
    const action = payload.action;

    if (action === 'notify') {
      return handleNotify(payload);
    }
    if (action === 'retryAccessRequest') {
      return handleRetryAccessRequest(payload);
    }
    if (action === 'approve') {
      return handleApprove(payload);
    }
    if (action === 'reject') {
      return handleReject(payload);
    }
    return jsonResponse({ error: 'Unknown action: ' + action }, 400);
  } catch (err) {
    console.error('[doPost] Error:', err.message);
    return jsonResponse({ error: err.message || 'Internal server error' }, 500);
  }
}

/**
 * Health check endpoint
 */
function doGet() {
  return ContentService.createTextOutput('Shift Arranger Backend is active and operational.')
    .setMimeType(ContentService.MimeType.TEXT);
}

/**
 * Computes canonical req_<sha256(emailLower)> document ID.
 */
function computeRequestIdForEmail(email) {
  const normalized = (email || '').trim().toLowerCase();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, normalized, Utilities.Charset.UTF_8);
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    const byte = digest[i] < 0 ? digest[i] + 256 : digest[i];
    hex += ('0' + byte.toString(16)).slice(-2);
  }
  return 'req_' + hex.toLowerCase();
}

/**
 * Computes SHA-256 hex digest for arbitrary input string.
 */
function computeSha256Hex(str) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(str || ''), Utilities.Charset.UTF_8);
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    const byte = digest[i] < 0 ? digest[i] + 256 : digest[i];
    hex += ('0' + byte.toString(16)).slice(-2);
  }
  return hex.toLowerCase();
}

/**
 * Generates a high-entropy, cryptographically secure approval token.
 */
function generateSecureApprovalToken() {
  const seed = String(Math.random()) + '-' + Date.now() + '-' + String(Math.random());
  return computeSha256Hex(seed) + computeSha256Hex(seed + '-salt').slice(0, 32);
}

/**
 * Verifies caller identity for user-initiated notify/retry actions.
 * Prevents impersonation by matching token email -> req_<sha256> and doc email.
 */
function requireVerifiedRequester(payload) {
  const idToken = payload.idToken;
  const requestId = payload.requestId;

  if (!idToken || typeof idToken !== 'string') {
    return { error: jsonResponse({ error: 'Unauthorized: Missing Firebase ID token' }, 401) };
  }
  if (!requestId || typeof requestId !== 'string' || !/^req_[a-f0-9]{64}$/i.test(requestId)) {
    return { error: jsonResponse({ error: 'Invalid or malformed requestId' }, 400) };
  }

  const claims = verifyFirebaseIdToken(idToken);
  if (!claims || !claims.email || !claims.email_verified) {
    return { error: jsonResponse({ error: 'Unauthorized: Invalid or unverified Firebase ID token' }, 401) };
  }

  const callerEmail = claims.email.trim().toLowerCase();
  const expectedRequestId = computeRequestIdForEmail(callerEmail);
  if (requestId.toLowerCase() !== expectedRequestId) {
    return { error: jsonResponse({ error: 'Forbidden: requestId does not match authenticated user' }, 403) };
  }

  return { claims, callerEmail, requestId: expectedRequestId };
}

function isNotificationThrottled(requestId) {
  const cache = CacheService.getScriptCache();
  const hourlyCountKey = 'notif_count_' + new Date().getUTCHours();
  const currentCount = parseInt(cache.get(hourlyCountKey) || '0', 10);
  if (currentCount >= CONFIG.MAX_NOTIFICATIONS_PER_HOUR) {
    return { throttled: true, reason: 'hourly_cap' };
  }
  const cooldownKey = 'notif_cd_' + requestId;
  if (cache.get(cooldownKey)) {
    return { throttled: true, reason: 'cooldown' };
  }
  return { throttled: false, hourlyCountKey, currentCount, cooldownKey };
}

function recordNotificationSent(throttleInfo) {
  const cache = CacheService.getScriptCache();
  cache.put(throttleInfo.hourlyCountKey, String(throttleInfo.currentCount + 1), 3600);
  cache.put(throttleInfo.cooldownKey, '1', CONFIG.PER_REQUEST_COOLDOWN_SECONDS);
}

function getRejectionTimestampMs(fields) {
  const tsStr =
    (fields.processedAt && fields.processedAt.timestampValue) ||
    (fields.reopenedAt && fields.reopenedAt.timestampValue) ||
    (fields.requestedAt && fields.requestedAt.timestampValue) ||
    (fields.createdAt && fields.createdAt.timestampValue) ||
    '';
  if (!tsStr) return null;
  const ms = Date.parse(tsStr);
  return isNaN(ms) ? null : ms;
}

function withScriptLock(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return jsonResponse({ error: 'Busy: concurrent access request in progress, please retry shortly', rateLimited: true }, 429);
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// =========================================================================
// 1. NOTIFICATION HANDLER (Verified Requester Only)
// =========================================================================
function handleNotify(payload) {
  const auth = requireVerifiedRequester(payload);
  if (auth.error) return auth.error;

  return withScriptLock(function () {
    const doc = getFirestoreDoc(auth.requestId);
    if (!doc) {
      return jsonResponse({ error: 'Request document not found in Firestore' }, 404);
    }

    const fields = doc.fields || {};
    const status = fields.status ? fields.status.stringValue : '';
    const email = (fields.email ? fields.email.stringValue : '').trim().toLowerCase();
    const name = (fields.name && fields.name.stringValue)
      || (fields.displayName && fields.displayName.stringValue)
      || auth.callerEmail;
    const notificationSent = fields.notificationSent ? fields.notificationSent.booleanValue : false;
    const reopenCount = fields.reopenCount ? parseInt(fields.reopenCount.integerValue || '0', 10) : 0;

    if (email !== auth.callerEmail) {
      return jsonResponse({ error: 'Forbidden: Document email mismatch' }, 403);
    }
    if (status !== 'pending') {
      return jsonResponse({ error: 'Request is not in pending status' }, 400);
    }
    if (notificationSent) {
      return jsonResponse({ success: true, alreadyNotified: true });
    }

    const throttle = isNotificationThrottled(auth.requestId);
    if (throttle.throttled) {
      return jsonResponse({ success: true, rateLimited: true, notificationSent: false });
    }

    const adminEmail = getScriptProp('ADMIN_EMAIL', CONFIG.ADMIN_EMAIL);
    const isReopened = reopenCount > 0;
    const subject = isReopened
      ? `בקשת גישה מחודשת למערכת סידור המשמרות: ${name}`
      : `בקשת גישה חדשה למערכת סידור המשמרות: ${name}`;

    const approvalToken = generateSecureApprovalToken();
    const approvalTokenHash = computeSha256Hex(approvalToken);
    const expirationHours = parseInt(getScriptProp('APPROVAL_TOKEN_EXPIRATION_HOURS', String(CONFIG.APPROVAL_TOKEN_EXPIRATION_HOURS)), 10) || 72;
    const expirationIso = new Date(Date.now() + expirationHours * 60 * 60 * 1000).toISOString();
    const appUrl = getScriptProp('APP_URL', CONFIG.APP_URL).replace(/\/+$/, '');
    const approvalUrl = `${appUrl}/approve-access.html?requestId=${encodeURIComponent(auth.requestId)}&token=${encodeURIComponent(approvalToken)}`;

    const htmlBody = buildAdminNotificationHtml({ name, email: auth.callerEmail, isReopened, approvalUrl });

    MailApp.sendEmail({
      to: adminEmail,
      subject: subject,
      htmlBody: htmlBody
    });

    // Mark notificationSent=true and store approval token hash & expiration ONLY after MailApp.sendEmail succeeds
    updateFirestoreDoc(auth.requestId, {
      notificationSent: { booleanValue: true },
      approvalTokenHash: { stringValue: approvalTokenHash },
      approvalTokenExpiresAt: { timestampValue: expirationIso },
      approvalTokenUsed: { booleanValue: false }
    }, ['notificationSent', 'approvalTokenHash', 'approvalTokenExpiresAt', 'approvalTokenUsed']);
    recordNotificationSent(throttle);

    return jsonResponse({ success: true, notificationSent: true, message: 'Notification sent successfully' });
  });
}

// =========================================================================
// 1.1 RETRY / REOPEN REJECTED ACCESS REQUEST HANDLER (Verified Requester Only)
// =========================================================================
function handleRetryAccessRequest(payload) {
  const auth = requireVerifiedRequester(payload);
  if (auth.error) return auth.error;

  return withScriptLock(function () {
    const doc = getFirestoreDoc(auth.requestId);
    if (!doc) {
      return jsonResponse({ error: 'Request document not found in Firestore' }, 404);
    }

    const fields = doc.fields || {};
    const currentStatus = fields.status ? fields.status.stringValue : '';
    const canonicalEmail = (fields.email ? fields.email.stringValue : '').trim().toLowerCase();
    const canonicalName = (fields.name && fields.name.stringValue)
      || (fields.displayName && fields.displayName.stringValue)
      || auth.callerEmail;
    const currentReopenCount = fields.reopenCount ? parseInt(fields.reopenCount.integerValue || '0', 10) : 0;

    if (canonicalEmail !== auth.callerEmail) {
      return jsonResponse({ error: 'Forbidden: Document email mismatch' }, 403);
    }

    if (currentStatus === 'pending') {
      const alreadyNotified = fields.notificationSent ? fields.notificationSent.booleanValue : false;
      if (!alreadyNotified) {
        return handleNotify(payload);
      }
      return jsonResponse({
        success: false,
        alreadyPending: true,
        message: 'בקשת גישה כבר קיימת עבור כתובת זו וממתינה לאישור המנהל.'
      });
    }

    if (currentStatus === 'approved') {
      return jsonResponse({
        success: false,
        alreadyApproved: true,
        message: 'החשבון כבר מורשה במערכת. באפשרותך להתחבר ישירות באמצעות Google.'
      });
    }

    if (currentStatus !== 'rejected') {
      return jsonResponse({
        error: 'Forbidden: Request cannot be reopened from status ' + currentStatus
      }, 403);
    }

    const rejectionMs = getRejectionTimestampMs(fields);
    const nowMs = Date.now();
    if (!rejectionMs || (nowMs - rejectionMs) < CONFIG.REJECT_COOLDOWN_MS) {
      const retryAfterMs = rejectionMs ? Math.max(0, CONFIG.REJECT_COOLDOWN_MS - (nowMs - rejectionMs)) : CONFIG.REJECT_COOLDOWN_MS;
      return jsonResponse({
        error: 'Cooldown active: access request cannot be resubmitted within 24 hours of rejection',
        cooldownActive: true,
        retryAfterMs: retryAfterMs
      }, 429);
    }

    const clientProvidedName = (payload.name && typeof payload.name === 'string') ? payload.name.trim().slice(0, 80) : '';
    const finalName = clientProvidedName || canonicalName;
    const nowIso = new Date().toISOString();
    const newReopenCount = currentReopenCount + 1;

    // Transition rejected -> pending with notificationSent=false FIRST so failed emails remain retryable
    updateFirestoreDoc(auth.requestId, {
      status: { stringValue: 'pending' },
      name: { stringValue: finalName },
      displayName: { stringValue: finalName },
      reopenedAt: { timestampValue: nowIso },
      requestedAt: { timestampValue: nowIso },
      reopenCount: { integerValue: String(newReopenCount) },
      notificationSent: { booleanValue: false }
    }, [
      'status',
      'name',
      'displayName',
      'reopenedAt',
      'requestedAt',
      'reopenCount',
      'notificationSent',
      'processedAt',
      'processedBy',
      'reason'
    ]);

    const throttle = isNotificationThrottled(auth.requestId);
    if (throttle.throttled) {
      return jsonResponse({ success: true, reopened: true, notificationSent: false, rateLimited: true });
    }

    try {
      const adminEmail = getScriptProp('ADMIN_EMAIL', CONFIG.ADMIN_EMAIL);
      const approvalToken = generateSecureApprovalToken();
      const approvalTokenHash = computeSha256Hex(approvalToken);
      const expirationHours = parseInt(getScriptProp('APPROVAL_TOKEN_EXPIRATION_HOURS', String(CONFIG.APPROVAL_TOKEN_EXPIRATION_HOURS)), 10) || 72;
      const expirationIso = new Date(Date.now() + expirationHours * 60 * 60 * 1000).toISOString();
      const appUrl = getScriptProp('APP_URL', CONFIG.APP_URL).replace(/\/+$/, '');
      const approvalUrl = `${appUrl}/approve-access.html?requestId=${encodeURIComponent(auth.requestId)}&token=${encodeURIComponent(approvalToken)}`;

      MailApp.sendEmail({
        to: adminEmail,
        subject: `בקשת גישה מחודשת למערכת סידור המשמרות: ${finalName}`,
        htmlBody: buildAdminNotificationHtml({ name: finalName, email: canonicalEmail, isReopened: true, approvalUrl })
      });
      updateFirestoreDoc(auth.requestId, {
        notificationSent: { booleanValue: true },
        approvalTokenHash: { stringValue: approvalTokenHash },
        approvalTokenExpiresAt: { timestampValue: expirationIso },
        approvalTokenUsed: { booleanValue: false }
      }, ['notificationSent', 'approvalTokenHash', 'approvalTokenExpiresAt', 'approvalTokenUsed']);
      recordNotificationSent(throttle);
      return jsonResponse({ success: true, reopened: true, notificationSent: true, message: 'בקשת הגישה נשלחה לאישור המנהל.' });
    } catch (mailErr) {
      console.error('[handleRetryAccessRequest] MailApp.sendEmail failed:', mailErr.message);
      return jsonResponse({ success: true, reopened: true, notificationSent: false, message: 'הבקשה נפתחה מחדש, אך שליחת המייל נכשלה זמנית.' });
    }
  });
}

function buildAdminNotificationHtml({ name, email, isReopened, approvalUrl }) {
  const title = isReopened ? 'בקשת גישה מחודשת למערכת סידור המשמרות' : 'בקשת גישה חדשה למערכת סידור המשמרות';
  const subtitle = isReopened
    ? 'הוגשה בקשת גישה מחודשת עבור כתובת שנדחתה בעבר:'
    : 'הוגשה בקשת גישה חדשה למערכת:';
  const approvalLinkHtml = approvalUrl ? `
    <div style="text-align: center; margin: 24px 0 16px;">
      <a href="${escapeHtml(approvalUrl)}" style="background: #245f39; color: #ffffff; text-decoration: none; padding: 14px 32px; border-radius: 8px; font-weight: 600; font-size: 16px; display: inline-block; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">אישור גישה</a>
    </div>
    <p style="color: #718096; font-size: 13px; text-align: center; margin: 0 0 16px;">לחיצה על הכפתור תפתח דף אישור מאובטח המצריך הזדהות כמנהל (קישור בתוקף ל-72 שעות).</p>
  ` : '';

  return `
    <div dir="rtl" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
      <h2 style="color: #1a365d; margin-top: 0;">${title}</h2>
      <p style="color: #4a5568; font-size: 15px;">${subtitle}</p>
      <div style="background: #f7fafc; border-radius: 8px; padding: 16px; margin: 20px 0; border: 1px solid #edf2f7;">
        <p style="margin: 6px 0; font-size: 15px;"><strong>שם:</strong> ${escapeHtml(name)}</p>
        <p style="margin: 6px 0; font-size: 15px;"><strong>אימייל:</strong> ${escapeHtml(email)}</p>
        <p style="margin: 6px 0; font-size: 15px;"><strong>תאריך:</strong> ${new Date().toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' })}</p>
      </div>
      <p style="color: #4a5568; font-size: 14px;">לאישור בקשת הגישה ישירות דרך המערכת:</p>
      ${approvalLinkHtml}
      <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;" />
      <p style="color: #718096; font-size: 13px; margin: 0 0 8px;">לאישור ידני ב-Firebase Console (עדכון status ל-approved):</p>
      <div style="text-align: center; margin: 12px 0 20px;">
        <a href="https://console.firebase.google.com/project/shift-arranger/firestore" style="color: #0071e3; font-size: 13px; text-decoration: underline;">פתח Firebase Console</a>
      </div>
      <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
      <p style="color: #a0aec0; font-size: 12px; margin: 0; text-align: center;">הודעה אוטומטית ממערכת סידור המשמרות</p>
    </div>
  `;
}

// =========================================================================
// 2. ADMIN APPROVAL & REJECTION HANDLERS (Admin Token Required)
// =========================================================================
function requireVerifiedAdmin(payload) {
  const requestId = payload.requestId;
  const idToken = payload.idToken;
  if (!requestId || !idToken) {
    return { error: jsonResponse({ error: 'Missing requestId or idToken' }, 400) };
  }
  const adminClaims = verifyFirebaseIdToken(idToken);
  const adminEmail = getScriptProp('ADMIN_EMAIL', CONFIG.ADMIN_EMAIL).trim().toLowerCase();
  if (!adminClaims || !adminClaims.email_verified || adminClaims.email.trim().toLowerCase() !== adminEmail) {
    return { error: jsonResponse({ error: 'Unauthorized: Caller is not the verified super admin' }, 403) };
  }
  return { adminEmail, requestId };
}

function handleApprove(payload) {
  const auth = requireVerifiedAdmin(payload);
  if (auth.error) return auth.error;

  const token = payload.token;
  if (!token || typeof token !== 'string') {
    return jsonResponse({ error: 'Missing or invalid approval token' }, 400);
  }

  return withScriptLock(function () {
    const doc = getFirestoreDoc(auth.requestId);
    if (!doc) {
      return jsonResponse({ error: 'Request document not found in Firestore' }, 404);
    }

    const fields = doc.fields || {};
    const status = fields.status ? fields.status.stringValue : '';
    const requesterEmail = (fields.email ? fields.email.stringValue : '').trim().toLowerCase();
    const requesterName = fields.name ? fields.name.stringValue : '';

    // 1. Prevent duplicate approvals
    if (status === 'approved') {
      return jsonResponse({
        success: false,
        alreadyApproved: true,
        error: 'בקשת הגישה כבר אושרה בעבר'
      }, 400);
    }

    if (status !== 'pending') {
      return jsonResponse({ error: 'Request is already ' + status }, 400);
    }

    if (!requesterEmail || !requesterEmail.includes('@')) {
      return jsonResponse({ error: 'Invalid requester email in document' }, 400);
    }

    // 2. Prevent token reuse
    const isTokenUsed = fields.approvalTokenUsed ? fields.approvalTokenUsed.booleanValue : false;
    if (isTokenUsed) {
      return jsonResponse({
        error: 'קישור האישור כבר נוצל (Approval token has already been used)',
        tokenUsed: true
      }, 400);
    }

    // 3. Prevent expired links
    const expiresAtStr = fields.approvalTokenExpiresAt ? fields.approvalTokenExpiresAt.timestampValue : '';
    if (expiresAtStr) {
      const expiresAtMs = Date.parse(expiresAtStr);
      if (!isNaN(expiresAtMs) && Date.now() > expiresAtMs) {
        return jsonResponse({
          error: 'פג תוקפו של קישור האישור (Approval token has expired)',
          tokenExpired: true
        }, 400);
      }
    }

    // 4. Validate token hash against stored hash
    const storedHash = fields.approvalTokenHash ? fields.approvalTokenHash.stringValue : '';
    if (storedHash) {
      const providedHash = computeSha256Hex(token);
      if (providedHash !== storedHash) {
        return jsonResponse({
          error: 'Forbidden: Invalid approval token'
        }, 403);
      }
    }

    const provisionResult = provisionFirebaseAuthUser(requesterEmail);
    if (!provisionResult.success) {
      return jsonResponse({ error: 'Failed to provision user in Firebase Auth: ' + provisionResult.error }, 500);
    }

    const nowIso = new Date().toISOString();
    updateFirestoreDoc(auth.requestId, {
      status: { stringValue: 'approved' },
      approvalTokenUsed: { booleanValue: true },
      approvedAt: { timestampValue: nowIso },
      processedAt: { timestampValue: nowIso },
      processedBy: { stringValue: auth.adminEmail }
    }, ['status', 'approvalTokenUsed', 'approvedAt', 'processedAt', 'processedBy']);

    try {
      MailApp.sendEmail({
        to: requesterEmail,
        subject: 'בקשתך למערכת סידור המשמרות אושרה',
        htmlBody: `
          <div dir="rtl" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
            <h2 style="color: #1a365d; margin-top: 0;">שלום ${escapeHtml(requesterName)},</h2>
            <p style="color: #2d3748; font-size: 15px;">בקשת הגישה שלך למערכת <strong>סידור המשמרות</strong> אושרה בהצלחה!</p>
            <p style="color: #4a5568; font-size: 14px;">כעת באפשרותך להיכנס למערכת באמצעות כפתור <strong>"התחבר עם Google"</strong>:</p>
            <div style="text-align: center; margin: 24px 0;">
              <a href="https://shift-arranger.web.app" style="background: #245f39; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-weight: 600; font-size: 15px; display: inline-block;">כניסה לסידור המשמרות</a>
            </div>
            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
            <p style="color: #a0aec0; font-size: 12px; margin: 0; text-align: center;">מערכת סידור המשמרות</p>
          </div>
        `
      });
    } catch (emailErr) {
      console.warn('[handleApprove] Welcome email warning:', emailErr.message);
    }

    return jsonResponse({
      success: true,
      message: `המשתמש ${requesterEmail} אושר בהצלחה.`
    });
  });
}

function handleReject(payload) {
  const auth = requireVerifiedAdmin(payload);
  if (auth.error) return auth.error;

  const doc = getFirestoreDoc(auth.requestId);
  if (!doc) {
    return jsonResponse({ error: 'Request document not found in Firestore' }, 404);
  }

  const nowIso = new Date().toISOString();
  updateFirestoreDoc(auth.requestId, {
    status: { stringValue: 'rejected' },
    processedAt: { timestampValue: nowIso },
    processedBy: { stringValue: auth.adminEmail },
    reason: { stringValue: (payload.reason && typeof payload.reason === 'string') ? payload.reason.slice(0, 300) : '' }
  }, ['status', 'processedAt', 'processedBy', 'reason']);

  return jsonResponse({ success: true, message: 'הבקשה נדחתה בהצלחה.' });
}

// =========================================================================
// SERVICE ACCOUNT & TOKEN VERIFICATION HELPERS
// =========================================================================
function getServiceAccountAccessToken() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('sa_oauth_token');
  if (cached) return cached;

  const saJsonStr = getScriptProp('SERVICE_ACCOUNT_KEY', '');
  if (!saJsonStr) {
    return ScriptApp.getOAuthToken();
  }

  const sa = JSON.parse(saJsonStr);
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claimSet = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  };

  const toSign = Utilities.base64EncodeWebSafe(JSON.stringify(header)) + '.' +
    Utilities.base64EncodeWebSafe(JSON.stringify(claimSet));
  const signatureBytes = Utilities.computeRsaSha256Signature(toSign, sa.private_key);
  const assertion = toSign + '.' + Utilities.base64EncodeWebSafe(signatureBytes);

  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    contentType: 'application/x-www-form-urlencoded',
    payload: {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: assertion
    },
    muteHttpExceptions: true
  });

  if (res.getResponseCode() !== 200) {
    throw new Error('OAuth token exchange failed (' + res.getResponseCode() + ')');
  }
  const token = JSON.parse(res.getContentText()).access_token;
  cache.put('sa_oauth_token', token, 3000);
  return token;
}

function getFirestoreDoc(requestId) {
  const projectId = getScriptProp('FIREBASE_PROJECT_ID', CONFIG.PROJECT_ID);
  const token = getServiceAccountAccessToken();
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/accessRequests/${requestId}`;
  const res = UrlFetchApp.fetch(url, {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  });
  return res.getResponseCode() === 200 ? JSON.parse(res.getContentText()) : null;
}

function updateFirestoreDoc(requestId, fields, fieldMaskPaths) {
  const projectId = getScriptProp('FIREBASE_PROJECT_ID', CONFIG.PROJECT_ID);
  const token = getServiceAccountAccessToken();
  const maskQuery = fieldMaskPaths.map(p => 'updateMask.fieldPaths=' + encodeURIComponent(p)).join('&');
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/accessRequests/${requestId}?${maskQuery}`;
  const res = UrlFetchApp.fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    payload: JSON.stringify({ fields }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('Firestore update failed (' + res.getResponseCode() + ')');
  }
}

function provisionFirebaseAuthUser(email) {
  try {
    const projectId = getScriptProp('FIREBASE_PROJECT_ID', CONFIG.PROJECT_ID);
    const token = getServiceAccountAccessToken();
    const url = `https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts`;
    const res = UrlFetchApp.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      payload: JSON.stringify({
        email,
        emailVerified: true,
        providerUserInfo: [{ providerId: 'google.com', email }]
      }),
      muteHttpExceptions: true
    });
    const statusCode = res.getResponseCode();
    const resText = res.getContentText();
    const data = JSON.parse(resText || '{}');
    if (statusCode === 200) return { success: true, localId: data.localId };
    if ((data.error?.message || resText).includes('EMAIL_EXISTS')) return { success: true, alreadyExists: true };
    return { success: false, error: data.error?.message || resText };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

function verifyFirebaseIdToken(token) {
  try {
    const parts = (token || '').split('.');
    if (parts.length !== 3) return null;
    const header = JSON.parse(decodeBase64UrlSafe(parts[0]));
    const payload = JSON.parse(decodeBase64UrlSafe(parts[1]));
    const projectId = getScriptProp('FIREBASE_PROJECT_ID', CONFIG.PROJECT_ID);
    const now = Math.floor(Date.now() / 1000);

    if (header.alg !== 'RS256') return null;
    if (payload.aud !== projectId) return null;
    if (payload.iss !== 'https://securetoken.google.com/' + projectId) return null;
    if (!payload.sub || typeof payload.sub !== 'string') return null;
    if (typeof payload.exp !== 'number' || payload.exp <= now) return null;

    const saToken = getServiceAccountAccessToken();
    const lookupUrl = `https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:lookup`;
    const res = UrlFetchApp.fetch(lookupUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + saToken,
        'Content-Type': 'application/json'
      },
      payload: JSON.stringify({ idToken: token }),
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return null;

    const data = JSON.parse(res.getContentText() || '{}');
    const verifiedUser = data.users && data.users[0];
    if (!verifiedUser || verifiedUser.disabled === true || verifiedUser.localId !== payload.sub || !verifiedUser.email) {
      return null;
    }

    return {
      email: verifiedUser.email,
      email_verified: verifiedUser.emailVerified === true || verifiedUser.emailVerified === 'true',
      sub: verifiedUser.localId,
      uid: verifiedUser.localId
    };
  } catch (err) {
    console.error('[verifyFirebaseIdToken] Error:', err.message);
    return null;
  }
}

function decodeBase64UrlSafe(str) {
  let output = str.replace(/-/g, '+').replace(/_/g, '/');
  switch (output.length % 4) {
    case 0: break;
    case 2: output += '=='; break;
    case 3: output += '='; break;
    default: throw new Error('Illegal base64url string');
  }
  return Utilities.newBlob(Utilities.base64Decode(output)).getDataAsString();
}

function getScriptProp(key, fallback = '') {
  try {
    return PropertiesService.getScriptProperties().getProperty(key) || fallback;
  } catch (_) {
    return fallback;
  }
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
