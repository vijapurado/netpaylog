/**
 * NetPayLog — Cloudflare Worker Backend
 *
 * Provides:
 * 1. Google OAuth 2.0 (OIDC + PKCE + CSRF state) restricted strictly to ALLOWED_EMAILS
 * 2. Optional Cloudflare Access email header support (when TRUST_CF_ACCESS="true")
 * 3. D1-backed hashed server-side sessions (HttpOnly, SameSite=Lax, Secure on HTTPS)
 * 4. User-scoped REST API for shifts, tax/deduction settings, and goal mixes
 * 5. Static asset serving via env.ASSETS (SPA fallback handled by wrangler.jsonc)
 */

import { parseIcsEvents, matchEventToFacility, formatDateInTz } from './icsParser.js';

const SESSION_COOKIE = 'netpaylog_session';
const OAUTH_STATE_COOKIE = 'netpaylog_oauth_state';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const OAUTH_COOKIE_TTL_SECONDS = 60 * 10; // 10 minutes
const CALENDAR_CONFIG_YEAR = 0; // Stored in existing settings table (no D1 migration needed!)
const MAX_ICS_BYTES = 3 * 1024 * 1024; // 3 MB safety limit

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      // Auth routes
      if (pathname === '/auth/google' && request.method === 'GET') {
        return await handleGoogleLoginStart(request, env, url);
      }
      if (pathname === '/auth/google/callback' && request.method === 'GET') {
        return await handleGoogleCallback(request, env, url);
      }
      if (pathname === '/auth/logout' && (request.method === 'POST' || request.method === 'GET')) {
        return await handleLogout(request, env, url);
      }

      // API routes
      if (pathname === '/api/me' && request.method === 'GET') {
        return await handleMe(request, env, url);
      }

      if (pathname.startsWith('/api/')) {
        const session = await getAuthenticatedSession(request, env, url);
        if (!session) {
          return jsonResponse({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }, 401);
        }

        // Clean up expired sessions occasionally (non-blocking)
        if (Math.random() < 0.02 && env.DB) {
          ctx.waitUntil(
            env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?')
              .bind(Math.floor(Date.now() / 1000))
              .run()
              .catch(() => {})
          );
        }

        if (pathname === '/api/bootstrap' && request.method === 'GET') {
          return await handleBootstrap(env, session, url);
        }
        if (pathname === '/api/shifts' && request.method === 'GET') {
          return await handleListShifts(env, session, url);
        }
        if (pathname === '/api/shifts' && request.method === 'POST') {
          return await handleCreateShift(request, env, session);
        }
        if (pathname === '/api/shifts/bulk' && request.method === 'POST') {
          return await handleBulkCreateShifts(request, env, session);
        }
        if (pathname === '/api/shifts/clear' && request.method === 'DELETE') {
          return await handleClearShifts(env, session, url);
        }
        const shiftIdMatch = pathname.match(/^\/api\/shifts\/([^/]+)$/);
        if (shiftIdMatch) {
          const shiftId = decodeURIComponent(shiftIdMatch[1]);
          if (request.method === 'PUT') {
            return await handleUpdateShift(request, env, session, shiftId);
          }
          if (request.method === 'DELETE') {
            return await handleDeleteShift(env, session, shiftId);
          }
        }
        if (pathname === '/api/settings' && request.method === 'PUT') {
          return await handleSaveSettings(request, env, session, url);
        }
        if (pathname === '/api/export' && request.method === 'GET') {
          return await handleExport(env, session);
        }
        if (pathname === '/api/calendar/config' && request.method === 'GET') {
          return await handleGetCalendarConfig(env, session);
        }
        if (pathname === '/api/calendar/config' && request.method === 'PUT') {
          return await handleSaveCalendarConfig(request, env, session);
        }
        if (pathname === '/api/calendar/sync' && request.method === 'POST') {
          return await handleCalendarSync(request, env, session);
        }
        if (pathname === '/api/calendar/import-ics' && request.method === 'POST') {
          return await handleImportIcs(request, env, session);
        }
        if (pathname === '/api/calendar/google/calendars' && request.method === 'GET') {
          return await handleListGoogleCalendars(env, session);
        }
        if (pathname === '/api/calendar/google/disconnect' && request.method === 'POST') {
          return await handleDisconnectGoogleCalendar(env, session);
        }

        return jsonResponse({ error: 'Not found' }, 404);
      }

      // Serve static frontend assets
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response('Assets binding not configured', { status: 500 });
    } catch (err) {
      console.error('Worker error:', err);
      return jsonResponse({ error: 'Internal server error' }, 500);
    }
  },
};

/* ---------------- Security & Helpers ---------------- */

function parseAllowedEmails(env) {
  const raw = String(env.ALLOWED_EMAILS || '');
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function isLocalhost(url) {
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
}

function isHttps(url, request) {
  const proto = request.headers.get('x-forwarded-proto') || url.protocol.replace(':', '');
  return proto === 'https';
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function htmlErrorPage(title, message, status = 403) {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} — NetPayLog</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#F6F7F5;font-family:system-ui,-apple-system,sans-serif;color:#141917;padding:24px;}
    .card{max-width:440px;width:100%;background:#fff;border:1px solid #E4E7E4;border-radius:16px;padding:32px;box-shadow:0 4px 20px rgba(20,25,23,.05);text-align:center;}
    h1{margin:0 0 12px;font-size:22px;font-weight:700;letter-spacing:-.02em;}
    p{margin:0 0 24px;color:#5B6560;line-height:1.55;font-size:14.5px;}
    a{display:inline-block;padding:10px 18px;border-radius:10px;background:#0F6A52;color:#fff;text-decoration:none;font-weight:600;font-size:14px;}
    a:hover{background:#0B5340;}
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <a href="/">Return to Sign In</a>
  </div>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])
  );
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function buildCookie(name, value, { maxAge, secure, sameSite = 'Lax', httpOnly = true, path = '/' }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `Max-Age=${maxAge}`, `SameSite=${sameSite}`];
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function base64UrlEncode(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken(byteLen = 32) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function sha256Base64Url(str) {
  const data = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64UrlEncode(new Uint8Array(digest));
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function decodeJwtPayload(jwt) {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('Malformed JWT');
  const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const json = atob(padded);
  return JSON.parse(json);
}

/* ---------------- Google OAuth 2.0 (PKCE + Allowlist) ---------------- */

async function handleGoogleLoginStart(request, env, url) {
  if (!env.DB) {
    return htmlErrorPage(
      'Database Binding Missing',
      'Add a D1 database binding named DB in Cloudflare Pages → Settings → Bindings (and run schema.sql in the D1 Console), then redeploy.',
      503
    );
  }
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return htmlErrorPage(
      'Google OAuth Not Configured',
      'Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and ALLOWED_EMAILS in your Cloudflare Pages Environment Variables before signing in.',
      503
    );
  }
  const allowed = parseAllowedEmails(env);
  if (allowed.size === 0) {
    return htmlErrorPage(
      'Allowlist Not Configured',
      'For your security, ALLOWED_EMAILS must include at least one approved Gmail address before login is enabled.',
      503
    );
  }

  const state = randomToken(24);
  const codeVerifier = randomToken(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const redirectUri = `${url.origin}/auth/google/callback`;
  const wantCalendar = url.searchParams.get('calendar') === '1';

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set(
    'scope',
    wantCalendar
      ? 'openid email profile https://www.googleapis.com/auth/calendar.readonly'
      : 'openid email profile'
  );
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  if (wantCalendar) {
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('include_granted_scopes', 'true');
    authUrl.searchParams.set('prompt', 'consent select_account');
  } else {
    authUrl.searchParams.set('prompt', 'select_account');
  }

  const secure = isHttps(url, request);
  const payload = JSON.stringify({ state, codeVerifier, wantCalendar });
  const headers = new Headers({
    Location: authUrl.toString(),
    'Cache-Control': 'no-store',
  });
  headers.append(
    'Set-Cookie',
    buildCookie(OAUTH_STATE_COOKIE, payload, {
      maxAge: OAUTH_COOKIE_TTL_SECONDS,
      secure,
      sameSite: 'Lax',
    })
  );
  return new Response(null, { status: 302, headers });
}

async function handleGoogleCallback(request, env, url) {
  const secure = isHttps(url, request);
  const clearOauthCookie = buildCookie(OAUTH_STATE_COOKIE, '', { maxAge: 0, secure });

  const errorParam = url.searchParams.get('error');
  if (errorParam) {
    return htmlErrorPage('Sign-In Cancelled', 'Google sign-in was cancelled or denied.', 400);
  }

  const code = url.searchParams.get('code');
  const returnedState = url.searchParams.get('state');
  const cookies = parseCookies(request.headers.get('cookie'));
  const rawStateCookie = cookies[OAUTH_STATE_COOKIE];

  if (!code || !returnedState || !rawStateCookie) {
    return htmlErrorPage('Invalid Sign-In Attempt', 'Missing OAuth state or authorization code. Please try again.', 400);
  }

  let stored;
  try {
    stored = JSON.parse(rawStateCookie);
  } catch {
    return htmlErrorPage('Invalid Sign-In State', 'Could not verify OAuth state cookie. Please try again.', 400);
  }

  if (!timingSafeEqual(returnedState, stored.state)) {
    return htmlErrorPage('Security Check Failed', 'OAuth state mismatch. Please start sign-in again.', 403);
  }

  const redirectUri = `${url.origin}/auth/google/callback`;
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      code_verifier: stored.codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    }),
  });

  if (!tokenRes.ok) {
    console.error('Google token exchange failed:', await tokenRes.text());
    return htmlErrorPage('Sign-In Failed', 'Could not complete token exchange with Google. Verify your OAuth redirect URI and secrets.', 502);
  }

  const tokenData = await tokenRes.json();
  if (!tokenData.id_token) {
    return htmlErrorPage('Sign-In Failed', 'Google did not return an identity token.', 502);
  }

  // Direct TLS token response validation (OIDC Core §3.1.3.7)
  const claims = decodeJwtPayload(tokenData.id_token);
  const nowSec = Math.floor(Date.now() / 1000);
  const validIssuer = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
  if (!validIssuer || claims.aud !== env.GOOGLE_CLIENT_ID || !claims.exp || claims.exp < nowSec) {
    return htmlErrorPage('Invalid Identity Token', 'The Google identity token failed verification.', 403);
  }
  if (claims.email_verified !== true || !claims.email) {
    return htmlErrorPage('Unverified Email', 'Your Google account email must be verified.', 403);
  }

  const email = String(claims.email).trim().toLowerCase();
  const allowed = parseAllowedEmails(env);
  if (!allowed.has(email)) {
    const res = htmlErrorPage(
      'Private Account — Access Denied',
      `The account ${email} is not on the authorized allowlist for this NetPayLog workspace.`,
      403
    );
    res.headers.append('Set-Cookie', clearOauthCookie);
    return res;
  }

  // Create hashed server-side session in D1
  const rawSessionToken = randomToken(32);
  const idHash = await sha256Base64Url(rawSessionToken);
  const expiresAt = nowSec + SESSION_TTL_SECONDS;

  await env.DB.prepare(
    `INSERT INTO sessions (id_hash, email, name, picture, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(idHash, email, String(claims.name || email), String(claims.picture || ''), expiresAt, nowSec)
    .run();

  // If the user requested Google Calendar read-only access, store tokens privately server-side in D1
  let redirectTarget = '/';
  if (stored.wantCalendar && tokenData.access_token) {
    const scopeStr = String(tokenData.scope || '');
    const hasCalScope = scopeStr.includes('calendar');
    if (hasCalScope) {
      const cfg = await loadCalendarConfig(env, email);
      cfg.googleAuth = {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || cfg.googleAuth?.refreshToken || '',
        expiresAt: nowSec + Number(tokenData.expires_in || 3500) - 60,
        connectedAt: new Date().toISOString(),
      };
      await saveCalendarConfig(env, email, cfg);
      redirectTarget = '/?calendar_connected=1';
    } else {
      redirectTarget = '/?calendar_error=scope_denied';
    }
  }

  const headers = new Headers({
    Location: redirectTarget,
    'Cache-Control': 'no-store',
  });
  headers.append('Set-Cookie', clearOauthCookie);
  headers.append(
    'Set-Cookie',
    buildCookie(SESSION_COOKIE, rawSessionToken, {
      maxAge: SESSION_TTL_SECONDS,
      secure,
      sameSite: 'Lax',
    })
  );
  return new Response(null, { status: 302, headers });
}

async function handleLogout(request, env, url) {
  const secure = isHttps(url, request);
  const cookies = parseCookies(request.headers.get('cookie'));
  const token = cookies[SESSION_COOKIE];
  if (token && env.DB) {
    const idHash = await sha256Base64Url(token);
    await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(idHash).run().catch(() => {});
  }
  const clearCookie = buildCookie(SESSION_COOKIE, '', { maxAge: 0, secure });
  if (request.method === 'POST') {
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearCookie });
  }
  return new Response(null, {
    status: 302,
    headers: { Location: '/', 'Set-Cookie': clearCookie, 'Cache-Control': 'no-store' },
  });
}

async function getAuthenticatedSession(request, env, url) {
  const allowed = parseAllowedEmails(env);

  // 1) Local dev bypass ONLY on localhost when explicitly enabled in .dev.vars
  if (env.LOCAL_DEV_BYPASS === 'true' && isLocalhost(url)) {
    const email = String(env.LOCAL_DEV_EMAIL || 'local-dev@gmail.com').trim().toLowerCase();
    return { email, name: 'Local Developer', picture: '', authMode: 'local_dev' };
  }

  // 2) Optional Cloudflare Zero Trust Access header
  if (env.TRUST_CF_ACCESS === 'true') {
    const cfEmail = request.headers.get('cf-access-authenticated-user-email');
    if (cfEmail) {
      const normalized = cfEmail.trim().toLowerCase();
      if (allowed.size > 0 && allowed.has(normalized)) {
        return { email: normalized, name: normalized, picture: '', authMode: 'cf_access' };
      }
      return null;
    }
  }

  // 3) Standard D1-backed Google OAuth session cookie
  if (!env.DB) return null;
  const cookies = parseCookies(request.headers.get('cookie'));
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;

  const idHash = await sha256Base64Url(token);
  const nowSec = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    'SELECT email, name, picture, expires_at FROM sessions WHERE id_hash = ? AND expires_at > ?'
  )
    .bind(idHash, nowSec)
    .first();

  if (!row) return null;
  const email = String(row.email).toLowerCase();

  // Re-check allowlist on every request so removing someone from ALLOWED_EMAILS revokes access immediately!
  if (allowed.size === 0 || !allowed.has(email)) {
    return null;
  }

  return {
    email,
    name: row.name || email,
    picture: row.picture || '',
    authMode: 'google_oauth',
  };
}

async function handleMe(request, env, url) {
  const oauthConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
  const allowedCount = parseAllowedEmails(env).size;
  const session = await getAuthenticatedSession(request, env, url);

  if (!session) {
    return jsonResponse({
      authenticated: false,
      oauthConfigured,
      allowlistConfigured: allowedCount > 0,
      hasDb: Boolean(env.DB),
    });
  }

  return jsonResponse({
    authenticated: true,
    user: {
      email: session.email,
      name: session.name,
      picture: session.picture,
    },
    authMode: session.authMode,
    oauthConfigured,
    allowedCount,
  });
}

/* ---------------- Data API (User-Scoped D1 Queries) ---------------- */

function normalizeYear(raw) {
  const y = Number(raw);
  if (Number.isInteger(y) && y >= 2020 && y <= 2040) return y;
  const cur = new Date().getFullYear();
  return cur >= 2020 && cur <= 2040 ? cur : 2026;
}

function parseYear(url) {
  return normalizeYear(url.searchParams.get('year'));
}

function mapShiftRow(r) {
  return {
    id: r.id,
    taxYear: r.tax_year,
    facilityId: r.facility_id,
    shiftDate: r.shift_date,
    hours: Number(r.hours),
    hourlyRate: Number(r.hourly_rate),
    status: r.status,
    differential: Number(r.differential || 0),
    notes: r.notes || '',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function validateShiftInput(body) {
  if (!body || typeof body !== 'object') return { error: 'Invalid JSON body' };
  const facilityId = String(body.facilityId || '').trim().slice(0, 64);
  const shiftDate = String(body.shiftDate || '').trim();
  const hours = Number(body.hours);
  const hourlyRate = Number(body.hourlyRate);
  const status = body.status === 'scheduled' ? 'scheduled' : 'completed';
  const differential = Number(body.differential || 0);
  const notes = String(body.notes || '').trim().slice(0, 400);
  const taxYear = Number(body.taxYear) || Number(shiftDate.slice(0, 4));

  if (!facilityId) return { error: 'Facility is required' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(shiftDate)) return { error: 'Valid YYYY-MM-DD shift date is required' };
  if (!Number.isFinite(hours) || hours <= 0 || hours > 48) return { error: 'Hours must be between 0.25 and 48' };
  if (!Number.isFinite(hourlyRate) || hourlyRate < 0 || hourlyRate > 5000) return { error: 'Invalid hourly rate' };
  if (!Number.isFinite(differential) || Math.abs(differential) > 50000) return { error: 'Invalid differential amount' };
  if (taxYear < 2020 || taxYear > 2040) return { error: 'Invalid tax year' };

  return {
    value: {
      id: typeof body.id === 'string' && body.id.length <= 100 ? body.id : crypto.randomUUID(),
      taxYear,
      facilityId,
      shiftDate,
      hours,
      hourlyRate,
      status,
      differential,
      notes,
    },
  };
}

async function handleBootstrap(env, session, url) {
  const year = parseYear(url);
  const shiftsRes = await env.DB.prepare(
    `SELECT id, tax_year, facility_id, shift_date, hours, hourly_rate, status, differential, notes, created_at, updated_at
     FROM shifts WHERE user_email = ? AND tax_year = ?
     ORDER BY shift_date ASC, created_at ASC`
  )
    .bind(session.email, year)
    .all();

  const settingsRow = await env.DB.prepare(
    'SELECT payload, updated_at FROM settings WHERE user_email = ? AND tax_year = ?'
  )
    .bind(session.email, year)
    .first();

  const yearsRes = await env.DB.prepare(
    `SELECT DISTINCT tax_year FROM shifts WHERE user_email = ? AND tax_year >= 2020
     UNION
     SELECT DISTINCT tax_year FROM settings WHERE user_email = ? AND tax_year >= 2020
     ORDER BY tax_year ASC`
  )
    .bind(session.email, session.email)
    .all();

  let settings = null;
  if (settingsRow && settingsRow.payload) {
    try {
      settings = JSON.parse(settingsRow.payload);
    } catch {
      settings = null;
    }
  }

  return jsonResponse({
    user: { email: session.email, name: session.name, picture: session.picture },
    authMode: session.authMode,
    year,
    years: (yearsRes.results || []).map((r) => Number(r.tax_year)).filter((y) => y >= 2020 && y <= 2040),
    shifts: (shiftsRes.results || []).map(mapShiftRow),
    settings,
  });
}

async function handleListShifts(env, session, url) {
  const year = parseYear(url);
  const res = await env.DB.prepare(
    `SELECT id, tax_year, facility_id, shift_date, hours, hourly_rate, status, differential, notes, created_at, updated_at
     FROM shifts WHERE user_email = ? AND tax_year = ?
     ORDER BY shift_date ASC, created_at ASC`
  )
    .bind(session.email, year)
    .all();
  return jsonResponse({ shifts: (res.results || []).map(mapShiftRow) });
}

async function handleCreateShift(request, env, session) {
  const body = await request.json().catch(() => null);
  const { error, value } = validateShiftInput(body);
  if (error) return jsonResponse({ error }, 400);

  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO shifts (id, user_email, tax_year, facility_id, shift_date, hours, hourly_rate, status, differential, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      value.id,
      session.email,
      value.taxYear,
      value.facilityId,
      value.shiftDate,
      value.hours,
      value.hourlyRate,
      value.status,
      value.differential,
      value.notes,
      now,
      now
    )
    .run();

  return jsonResponse({ shift: { ...value, createdAt: now, updatedAt: now } }, 201);
}

async function handleBulkCreateShifts(request, env, session) {
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.shifts) || body.shifts.length === 0 || body.shifts.length > 500) {
    return jsonResponse({ error: 'Provide 1 to 500 shifts' }, 400);
  }
  const now = Date.now();
  const stmts = [];
  const created = [];

  for (const item of body.shifts) {
    const { error, value } = validateShiftInput(item);
    if (error) return jsonResponse({ error: `Invalid shift entry: ${error}` }, 400);
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO shifts (id, user_email, tax_year, facility_id, shift_date, hours, hourly_rate, status, differential, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        value.id,
        session.email,
        value.taxYear,
        value.facilityId,
        value.shiftDate,
        value.hours,
        value.hourlyRate,
        value.status,
        value.differential,
        value.notes,
        now,
        now
      )
    );
    created.push({ ...value, createdAt: now, updatedAt: now });
  }

  await env.DB.batch(stmts);
  return jsonResponse({ shifts: created }, 201);
}

async function handleUpdateShift(request, env, session, shiftId) {
  const body = await request.json().catch(() => null);
  const { error, value } = validateShiftInput({ ...body, id: shiftId });
  if (error) return jsonResponse({ error }, 400);

  const now = Date.now();
  const res = await env.DB.prepare(
    `UPDATE shifts
     SET tax_year = ?, facility_id = ?, shift_date = ?, hours = ?, hourly_rate = ?, status = ?, differential = ?, notes = ?, updated_at = ?
     WHERE id = ? AND user_email = ?`
  )
    .bind(
      value.taxYear,
      value.facilityId,
      value.shiftDate,
      value.hours,
      value.hourlyRate,
      value.status,
      value.differential,
      value.notes,
      now,
      shiftId,
      session.email
    )
    .run();

  if (!res.meta || res.meta.changes === 0) {
    return jsonResponse({ error: 'Shift not found' }, 404);
  }
  return jsonResponse({ shift: { ...value, id: shiftId, updatedAt: now } });
}

async function handleDeleteShift(env, session, shiftId) {
  const res = await env.DB.prepare('DELETE FROM shifts WHERE id = ? AND user_email = ?')
    .bind(shiftId, session.email)
    .run();
  if (!res.meta || res.meta.changes === 0) {
    return jsonResponse({ error: 'Shift not found' }, 404);
  }
  return jsonResponse({ ok: true });
}

async function handleClearShifts(env, session, url) {
  const year = parseYear(url);
  await env.DB.prepare('DELETE FROM shifts WHERE user_email = ? AND tax_year = ?')
    .bind(session.email, year)
    .run();
  return jsonResponse({ ok: true });
}

async function handleSaveSettings(request, env, session, url) {
  const year = parseYear(url);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Invalid settings payload' }, 400);
  }
  const serialized = JSON.stringify(body);
  if (serialized.length > 65536) {
    return jsonResponse({ error: 'Settings payload too large' }, 400);
  }

  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO settings (user_email, tax_year, payload, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_email, tax_year) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
  )
    .bind(session.email, year, serialized, now)
    .run();

  return jsonResponse({ ok: true, updatedAt: now });
}

async function handleExport(env, session) {
  const shiftsRes = await env.DB.prepare(
    `SELECT id, tax_year, facility_id, shift_date, hours, hourly_rate, status, differential, notes, created_at, updated_at
     FROM shifts WHERE user_email = ? ORDER BY tax_year ASC, shift_date ASC`
  )
    .bind(session.email)
    .all();

  const settingsRes = await env.DB.prepare(
    'SELECT tax_year, payload, updated_at FROM settings WHERE user_email = ? ORDER BY tax_year ASC'
  )
    .bind(session.email)
    .all();

  const settings = {};
  for (const row of settingsRes.results || []) {
    try {
      settings[row.tax_year] = JSON.parse(row.payload);
    } catch {
      settings[row.tax_year] = null;
    }
  }

  return jsonResponse(
    {
      exportedAt: new Date().toISOString(),
      email: session.email,
      shifts: (shiftsRes.results || []).map(mapShiftRow),
      settings,
    },
    200,
    { 'Content-Disposition': `attachment; filename="netpaylog-backup-${new Date().toISOString().slice(0, 10)}.json"` }
  );
}

/* ---------------- Calendar Sync (.ics: Google Calendar, VA, HCA/Qgenda) ---------------- */

const DEFAULT_CALENDAR_FACILITIES = [
  { id: 'oviedo', name: 'Oviedo Free Standing ER', hourlyRate: 202.5, shiftHours: 12 },
  { id: 'osceola', name: 'Osceola Free Standing ER', hourlyRate: 235.0, shiftHours: 12 },
  { id: 'va', name: 'VA Fee Basis', hourlyRate: 265.0, shiftHours: 10 },
];

function sanitizeFeedUrl(rawUrl) {
  let u = String(rawUrl || '').trim();
  if (!u) return { error: 'Feed URL is required' };
  if (u.toLowerCase().startsWith('webcal://')) {
    u = 'https://' + u.slice('webcal://'.length);
  }
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    return { error: 'Invalid calendar URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { error: 'Only https:// (or webcal://) calendar URLs are supported' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '::1' ||
    host === '[::1]'
  ) {
    return { error: 'Private or local addresses are not allowed' };
  }
  return { url: parsed.toString() };
}

async function shortHexHash(input, len = 16) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex.slice(0, len);
}

async function loadCalendarConfig(env, email) {
  const row = await env.DB.prepare(
    'SELECT payload, updated_at FROM settings WHERE user_email = ? AND tax_year = ?'
  )
    .bind(email, CALENDAR_CONFIG_YEAR)
    .first();

  if (!row || !row.payload) {
    return { feeds: [], googleCalendars: [], rules: [], lastSyncedAt: null, googleAuth: null };
  }
  try {
    const parsed = JSON.parse(row.payload);
    return {
      feeds: Array.isArray(parsed.feeds) ? parsed.feeds : [],
      googleCalendars: Array.isArray(parsed.googleCalendars) ? parsed.googleCalendars : [],
      rules: Array.isArray(parsed.rules) ? parsed.rules : [],
      lastSyncedAt: parsed.lastSyncedAt || null,
      googleAuth: parsed.googleAuth || null,
    };
  } catch {
    return { feeds: [], googleCalendars: [], rules: [], lastSyncedAt: null, googleAuth: null };
  }
}

function sanitizeCalendarConfigForClient(cfg) {
  return {
    feeds: Array.isArray(cfg.feeds) ? cfg.feeds : [],
    googleCalendars: Array.isArray(cfg.googleCalendars) ? cfg.googleCalendars : [],
    rules: Array.isArray(cfg.rules) ? cfg.rules : [],
    lastSyncedAt: cfg.lastSyncedAt || null,
    googleConnected: Boolean(cfg.googleAuth?.refreshToken || cfg.googleAuth?.accessToken),
    googleConnectedAt: cfg.googleAuth?.connectedAt || null,
  };
}

async function saveCalendarConfig(env, email, config) {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO settings (user_email, tax_year, payload, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_email, tax_year) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
  )
    .bind(email, CALENDAR_CONFIG_YEAR, JSON.stringify(config), now)
    .run();
}

async function getGoogleAccessToken(env, email) {
  const cfg = await loadCalendarConfig(env, email);
  const auth = cfg.googleAuth;
  if (!auth) {
    throw new Error('Google Calendar is not connected yet. Click "Connect Google Calendar" first.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (auth.accessToken && auth.expiresAt && auth.expiresAt > nowSec + 30) {
    return auth.accessToken;
  }
  if (!auth.refreshToken) {
    throw new Error('Google Calendar access expired. Click "Reconnect Google Calendar".');
  }

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: auth.refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  if (!res.ok) {
    throw new Error('Could not refresh Google Calendar token. Click "Reconnect Google Calendar".');
  }

  const data = await res.json();
  cfg.googleAuth = {
    ...auth,
    accessToken: data.access_token,
    expiresAt: nowSec + Number(data.expires_in || 3500) - 60,
  };
  await saveCalendarConfig(env, email, cfg);
  return data.access_token;
}

async function handleListGoogleCalendars(env, session) {
  try {
    const token = await getGoogleAccessToken(env, session.email);
    const res = await fetch('https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader', {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      let hint = `Google Calendar API returned HTTP ${res.status}.`;
      if (res.status === 403 && errText.toLowerCase().includes('disabled')) {
        hint = 'Enable "Google Calendar API" in Google Cloud Console → APIs & Services → Library, then wait 30 seconds and refresh.';
      }
      return jsonResponse({ error: hint }, res.status === 401 ? 401 : 502);
    }

    const data = await res.json();
    const calendars = (data.items || [])
      .filter((c) => !c.deleted)
      .map((c) => ({
        id: c.id,
        summary: c.summaryOverride || c.summary || c.id,
        primary: Boolean(c.primary),
        backgroundColor: c.backgroundColor || '',
        accessRole: c.accessRole || '',
      }))
      .sort((a, b) => (a.primary === b.primary ? a.summary.localeCompare(b.summary) : a.primary ? -1 : 1));

    return jsonResponse({ calendars });
  } catch (err) {
    return jsonResponse({ error: err?.message || 'Failed to list Google Calendars' }, 400);
  }
}

async function handleDisconnectGoogleCalendar(env, session) {
  const cfg = await loadCalendarConfig(env, session.email);
  cfg.googleAuth = null;
  await saveCalendarConfig(env, session.email, cfg);
  return jsonResponse(sanitizeCalendarConfigForClient(cfg));
}

async function fetchGoogleCalendarEvents(token, calendarId, year) {
  const timeMin = `${year}-01-01T00:00:00-05:00`;
  const timeMax = `${year + 1}-01-02T00:00:00-05:00`;
  const allEvents = [];
  let pageToken = '';

  for (let page = 0; page < 10; page++) {
    const apiUrl = new URL(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`
    );
    apiUrl.searchParams.set('singleEvents', 'true');
    apiUrl.searchParams.set('showDeleted', 'false');
    apiUrl.searchParams.set('maxResults', '500');
    apiUrl.searchParams.set('timeMin', timeMin);
    apiUrl.searchParams.set('timeMax', timeMax);
    if (pageToken) apiUrl.searchParams.set('pageToken', pageToken);

    const res = await fetch(apiUrl.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} reading Google Calendar`);
    }

    const data = await res.json();
    for (const item of data.items || []) {
      if (item.status === 'cancelled') continue;
      let shiftDate = '';
      let isAllDay = false;
      let durationHours = null;

      if (item.start?.date) {
        shiftDate = item.start.date;
        isAllDay = true;
      } else if (item.start?.dateTime) {
        const startDt = new Date(item.start.dateTime);
        shiftDate = formatDateInTz(startDt, 'America/New_York');
        if (item.end?.dateTime) {
          const endDt = new Date(item.end.dateTime);
          const diffHrs = (endDt.getTime() - startDt.getTime()) / 3600000;
          if (diffHrs > 0 && diffHrs <= 36) {
            durationHours = Math.round(diffHrs * 4) / 4;
          }
        }
      }

      if (!shiftDate || Number(shiftDate.slice(0, 4)) !== year) continue;

      allEvents.push({
        uid: item.id || `${shiftDate}-${item.summary || 'ev'}`,
        summary: item.summary || '(Untitled Event)',
        location: item.location || '',
        description: item.description || '',
        shiftDate,
        year,
        isAllDay,
        durationHours,
      });
    }

    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  return allEvents;
}

async function loadUserFacilities(env, email, year) {
  const row = await env.DB.prepare(
    'SELECT payload FROM settings WHERE user_email = ? AND tax_year = ?'
  )
    .bind(email, year)
    .first();
  if (row?.payload) {
    try {
      const parsed = JSON.parse(row.payload);
      if (Array.isArray(parsed.facilities) && parsed.facilities.length > 0) {
        return parsed.facilities;
      }
    } catch {}
  }
  return DEFAULT_CALENDAR_FACILITIES;
}

function validateCalendarConfig(body) {
  if (!body || typeof body !== 'object') return { error: 'Invalid config body' };
  const rawFeeds = Array.isArray(body.feeds) ? body.feeds.slice(0, 12) : [];
  const rawGoogleCals = Array.isArray(body.googleCalendars) ? body.googleCalendars.slice(0, 20) : [];
  const rawRules = Array.isArray(body.rules) ? body.rules.slice(0, 200) : [];

  const feeds = [];
  for (const f of rawFeeds) {
    const { error, url } = sanitizeFeedUrl(f.url);
    if (error) return { error: `Feed "${f.label || 'Calendar'}": ${error}` };
    feeds.push({
      id: String(f.id || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || crypto.randomUUID().slice(0, 12),
      label: String(f.label || 'Calendar Feed').trim().slice(0, 80),
      url,
      enabled: f.enabled !== false,
      defaultFacilityId: String(f.defaultFacilityId || 'auto').trim().slice(0, 40),
      hoursMode: f.hoursMode === 'event' ? 'event' : 'facility',
      useBuiltinHints: f.useBuiltinHints !== false,
    });
  }

  const googleCalendars = [];
  for (const c of rawGoogleCals) {
    const calId = String(c.id || '').trim().slice(0, 250);
    if (!calId) continue;
    googleCalendars.push({
      id: calId,
      label: String(c.label || calId).trim().slice(0, 100),
      enabled: c.enabled !== false,
      defaultFacilityId: String(c.defaultFacilityId || 'auto').trim().slice(0, 40),
      hoursMode: c.hoursMode === 'event' ? 'event' : 'facility',
      useBuiltinHints: c.useBuiltinHints !== false,
    });
  }

  const rules = [];
  for (const r of rawRules) {
    const pattern = String(r.pattern || '').trim().slice(0, 140);
    if (!pattern) continue;
    const facilityId = String(r.facilityId || '').trim().slice(0, 40);
    if (!facilityId) continue;
    rules.push({
      id: String(r.id || crypto.randomUUID()).slice(0, 40),
      pattern,
      facilityId,
      matchType: r.matchType === 'exact' ? 'exact' : 'contains',
      matchField: r.matchField === 'summary_only' ? 'summary_only' : 'summary_and_location',
    });
  }

  return { value: { feeds, googleCalendars, rules } };
}

async function handleGetCalendarConfig(env, session) {
  const cfg = await loadCalendarConfig(env, session.email);
  return jsonResponse(sanitizeCalendarConfigForClient(cfg));
}

async function handleSaveCalendarConfig(request, env, session) {
  const body = await request.json().catch(() => null);
  const { error, value } = validateCalendarConfig(body);
  if (error) return jsonResponse({ error }, 400);
  const prev = await loadCalendarConfig(env, session.email);
  // Preserve server-only googleAuth token object!
  const next = {
    ...value,
    lastSyncedAt: prev.lastSyncedAt || null,
    googleAuth: prev.googleAuth || null,
  };
  await saveCalendarConfig(env, session.email, next);
  return jsonResponse(sanitizeCalendarConfigForClient(next));
}

async function applyNormalizedEventsToDb({
  env,
  session,
  year,
  feedKey,
  feedLabel,
  hoursMode,
  defaultFacilityId,
  useBuiltinHints,
  rules,
  facilities,
  events,
  pruneMissing,
}) {
  const todayEt = formatDateInTz(new Date(), 'America/New_York');
  const facMap = new Map(facilities.map((f) => [f.id, f]));
  const feedPrefix = `cal_${await shortHexHash(feedKey, 10)}_`;
  const now = Date.now();

  // Load existing rows for this feed first so we can preserve manual edits (1.5x differential,
  // notes, custom hours/rate) even if Google Calendar / Qgenda rotates event UIDs between syncs.
  const existingRes = await env.DB.prepare(
    `SELECT id, facility_id, shift_date, hours, hourly_rate, status, differential, notes, created_at
     FROM shifts
     WHERE user_email = ? AND tax_year = ? AND id LIKE ?
     ORDER BY created_at ASC`
  )
    .bind(session.email, year, `${feedPrefix}%`)
    .all();

  const existingRows = existingRes.results || [];
  const existingById = new Map(existingRows.map((r) => [r.id, r]));

  const stmts = [];
  const activeIds = new Set();
  const unmatchedMap = new Map();
  const resolvedEvents = [];
  let matchedCount = 0;
  let ignoredCount = 0;

  for (const ev of events) {
    const match = matchEventToFacility(ev, {
      rules,
      feedDefaultFacilityId: defaultFacilityId,
      useBuiltinHints,
    });

    if (match.action === 'ignore') {
      ignoredCount += 1;
      continue;
    }
    if (match.action === 'unmatched') {
      const key = ev.summary.trim() || '(Untitled Event)';
      const existing = unmatchedMap.get(key) || {
        title: key,
        count: 0,
        sampleDate: ev.shiftDate,
        sampleHours: ev.durationHours,
        feedLabel,
      };
      existing.count += 1;
      unmatchedMap.set(key, existing);
      continue;
    }

    const fac = facMap.get(match.facilityId);
    if (!fac) continue;

    const uidHash = await shortHexHash(ev.uid, 16);
    const shiftId = `${feedPrefix}${uidHash}`;
    const hours =
      hoursMode === 'event' && ev.durationHours && ev.durationHours > 0
        ? ev.durationHours
        : Number(fac.shiftHours) || 12;
    const status = ev.shiftDate < todayEt ? 'completed' : 'scheduled';
    const noteBase = `${ev.summary}${feedLabel ? ` (${feedLabel})` : ''}`.slice(0, 380);

    resolvedEvents.push({
      shiftId,
      fac,
      shiftDate: ev.shiftDate,
      hours,
      status,
      noteBase,
    });
  }

  // Pass 1: exact ID matches — update only calendar-managed fields in place
  const newEvents = [];
  for (const ev of resolvedEvents) {
    if (existingById.has(ev.shiftId) && !activeIds.has(ev.shiftId)) {
      activeIds.add(ev.shiftId);
      stmts.push(
        env.DB.prepare(
          `UPDATE shifts
           SET tax_year = ?, facility_id = ?, shift_date = ?, status = ?, updated_at = ?
           WHERE id = ? AND user_email = ?`
        ).bind(year, ev.fac.id, ev.shiftDate, ev.status, now, ev.shiftId, session.email)
      );
      matchedCount += 1;
    } else {
      newEvents.push(ev);
    }
  }

  // Pass 2: fallback-match rotated event IDs by (facility_id, shift_date), preferring edited rows
  const remainingByFacDate = new Map();
  for (const row of existingRows) {
    if (activeIds.has(row.id)) continue;
    const key = `${row.facility_id}|${row.shift_date}`;
    const bucket = remainingByFacDate.get(key) || [];
    bucket.push(row);
    remainingByFacDate.set(key, bucket);
  }
  for (const bucket of remainingByFacDate.values()) {
    bucket.sort((a, b) => Math.abs(Number(b.differential) || 0) - Math.abs(Number(a.differential) || 0));
  }

  for (const ev of newEvents) {
    const key = `${ev.fac.id}|${ev.shiftDate}`;
    const bucket = remainingByFacDate.get(key);
    if (bucket && bucket.length > 0) {
      const reused = bucket.shift();
      activeIds.add(reused.id);
      stmts.push(
        env.DB.prepare(
          `UPDATE shifts
           SET tax_year = ?, facility_id = ?, shift_date = ?, status = ?, updated_at = ?
           WHERE id = ? AND user_email = ?`
        ).bind(year, ev.fac.id, ev.shiftDate, ev.status, now, reused.id, session.email)
      );
      matchedCount += 1;
      continue;
    }

    // Pass 3: genuinely new shift from calendar
    activeIds.add(ev.shiftId);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO shifts
         (id, user_email, tax_year, facility_id, shift_date, hours, hourly_rate, status, differential, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           tax_year = excluded.tax_year,
           facility_id = excluded.facility_id,
           shift_date = excluded.shift_date,
           status = excluded.status,
           updated_at = excluded.updated_at
         WHERE shifts.user_email = excluded.user_email`
      ).bind(
        ev.shiftId,
        session.email,
        year,
        ev.fac.id,
        ev.shiftDate,
        ev.hours,
        Number(ev.fac.hourlyRate) || 0,
        ev.status,
        0,
        ev.noteBase,
        now,
        now
      )
    );
    matchedCount += 1;
  }

  for (let i = 0; i < stmts.length; i += 80) {
    await env.DB.batch(stmts.slice(i, i + 80));
  }

  let prunedCount = 0;
  // Guard against transient empty calendar responses wiping out synced shifts
  if (pruneMissing && events.length > 0) {
    const toDelete = existingRows
      .map((r) => r.id)
      .filter((id) => !activeIds.has(id));

    for (let i = 0; i < toDelete.length; i += 80) {
      const chunk = toDelete.slice(i, i + 80);
      await env.DB.batch(
        chunk.map((id) =>
          env.DB.prepare('DELETE FROM shifts WHERE id = ? AND user_email = ?').bind(id, session.email)
        )
      );
      prunedCount += chunk.length;
    }
  }

  return {
    totalEventsInYear: events.length,
    matchedCount,
    ignoredCount,
    prunedCount,
    unmatched: Array.from(unmatchedMap.values()),
  };
}

async function applyParsedEventsToDb(opts) {
  if (!String(opts.rawIcsText || '').includes('BEGIN:VCALENDAR')) {
    throw new Error('Response is not a valid iCalendar (.ics) file');
  }
  const events = parseIcsEvents(opts.rawIcsText).filter((ev) => ev.year === opts.year);
  return applyNormalizedEventsToDb({ ...opts, events });
}

async function handleCalendarSync(request, env, session) {
  const body = await request.json().catch(() => ({}));
  const year = normalizeYear(body.year);
  const cfg = await loadCalendarConfig(env, session.email);
  const enabledGoogle = (cfg.googleCalendars || []).filter((c) => c.enabled !== false);
  const enabledFeeds = (cfg.feeds || []).filter((f) => f.enabled !== false);

  if (enabledGoogle.length === 0 && enabledFeeds.length === 0) {
    return jsonResponse(
      { error: 'Connect Google Calendar and check at least one calendar (or add an .ics URL) first.' },
      400
    );
  }

  const facilities = await loadUserFacilities(env, session.email, year);
  const unmatchedMerged = new Map();
  const feedReports = [];
  let totalMatched = 0;
  let totalIgnored = 0;
  let totalPruned = 0;

  const mergeReport = (label, id, report) => {
    totalMatched += report.matchedCount;
    totalIgnored += report.ignoredCount;
    totalPruned += report.prunedCount;
    for (const u of report.unmatched) {
      const prev = unmatchedMerged.get(u.title);
      if (prev) prev.count += u.count;
      else unmatchedMerged.set(u.title, { ...u });
    }
    feedReports.push({
      id,
      label,
      ok: true,
      totalEvents: report.totalEventsInYear,
      matched: report.matchedCount,
      ignored: report.ignoredCount,
      pruned: report.prunedCount,
      unmatchedCount: report.unmatched.reduce((a, b) => a + b.count, 0),
    });
  };

  // 1) Sync selected Google Calendar API calendars (works for VA + subscribed HCA/Qgenda!)
  if (enabledGoogle.length > 0) {
    let token = null;
    try {
      token = await getGoogleAccessToken(env, session.email);
    } catch (err) {
      feedReports.push({
        id: 'google-auth',
        label: 'Google Calendar API',
        ok: false,
        error: err?.message || 'Google Calendar auth failed',
      });
    }

    if (token) {
      for (const cal of enabledGoogle) {
        try {
          const events = await fetchGoogleCalendarEvents(token, cal.id, year);
          const report = await applyNormalizedEventsToDb({
            env,
            session,
            year,
            feedKey: `gcal_${cal.id}`,
            feedLabel: cal.label,
            hoursMode: cal.hoursMode,
            defaultFacilityId: cal.defaultFacilityId,
            useBuiltinHints: cal.useBuiltinHints,
            rules: cfg.rules,
            facilities,
            events,
            pruneMissing: true,
          });
          mergeReport(cal.label, cal.id, report);
        } catch (err) {
          feedReports.push({
            id: cal.id,
            label: cal.label,
            ok: false,
            error: err?.message || 'Failed to sync Google Calendar',
          });
        }
      }
    }
  }

  // 2) Sync any configured .ics URL feeds
  for (const feed of enabledFeeds) {
    const check = sanitizeFeedUrl(feed.url);
    if (check.error) {
      feedReports.push({ id: feed.id, label: feed.label, ok: false, error: check.error });
      continue;
    }

    try {
      const res = await fetch(check.url, {
        headers: { 'User-Agent': 'NetPayLog/1.0 CalendarSync', Accept: 'text/calendar, text/plain, */*' },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        feedReports.push({ id: feed.id, label: feed.label, ok: false, error: `HTTP ${res.status} fetching feed` });
        continue;
      }

      const rawText = await res.text();
      if (rawText.length > MAX_ICS_BYTES) {
        feedReports.push({ id: feed.id, label: feed.label, ok: false, error: 'Feed exceeds 3 MB limit' });
        continue;
      }

      const report = await applyParsedEventsToDb({
        env,
        session,
        year,
        feedKey: feed.id,
        feedLabel: feed.label,
        hoursMode: feed.hoursMode,
        defaultFacilityId: feed.defaultFacilityId,
        useBuiltinHints: feed.useBuiltinHints,
        rules: cfg.rules,
        facilities,
        rawIcsText: rawText,
        pruneMissing: true,
      });
      mergeReport(feed.label, feed.id, report);
    } catch (err) {
      feedReports.push({
        id: feed.id,
        label: feed.label,
        ok: false,
        error: err?.message || 'Failed to fetch calendar feed',
      });
    }
  }

  cfg.lastSyncedAt = new Date().toISOString();
  await saveCalendarConfig(env, session.email, cfg);

  const shiftsRes = await env.DB.prepare(
    `SELECT id, tax_year, facility_id, shift_date, hours, hourly_rate, status, differential, notes, created_at, updated_at
     FROM shifts WHERE user_email = ? AND tax_year = ?
     ORDER BY shift_date ASC, created_at ASC`
  )
    .bind(session.email, year)
    .all();

  return jsonResponse({
    year,
    totalMatched,
    totalIgnored,
    totalPruned,
    lastSyncedAt: cfg.lastSyncedAt,
    feedReports,
    unmatchedTitles: Array.from(unmatchedMerged.values()).sort((a, b) => b.count - a.count),
    shifts: (shiftsRes.results || []).map(mapShiftRow),
  });
}

async function handleImportIcs(request, env, session) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body.icsText !== 'string') {
    return jsonResponse({ error: 'Missing .ics file content' }, 400);
  }
  if (body.icsText.length > MAX_ICS_BYTES) {
    return jsonResponse({ error: '.ics file exceeds 3 MB limit' }, 400);
  }

  const year = normalizeYear(body.year);
  const label = String(body.label || 'Uploaded .ics').trim().slice(0, 80);
  const cfg = await loadCalendarConfig(env, session.email);
  const facilities = await loadUserFacilities(env, session.email, year);

  try {
    const report = await applyParsedEventsToDb({
      env,
      session,
      year,
      feedKey: `upload_${label.toLowerCase()}`,
      feedLabel: label,
      hoursMode: body.hoursMode === 'event' ? 'event' : 'facility',
      defaultFacilityId: String(body.defaultFacilityId || 'auto'),
      useBuiltinHints: true,
      rules: cfg.rules,
      facilities,
      rawIcsText: body.icsText,
      pruneMissing: false,
    });

    const shiftsRes = await env.DB.prepare(
      `SELECT id, tax_year, facility_id, shift_date, hours, hourly_rate, status, differential, notes, created_at, updated_at
       FROM shifts WHERE user_email = ? AND tax_year = ?
       ORDER BY shift_date ASC, created_at ASC`
    )
      .bind(session.email, year)
      .all();

    return jsonResponse({
      year,
      totalMatched: report.matchedCount,
      totalIgnored: report.ignoredCount,
      unmatchedTitles: report.unmatched.sort((a, b) => b.count - a.count),
      shifts: (shiftsRes.results || []).map(mapShiftRow),
    });
  } catch (err) {
    return jsonResponse({ error: err?.message || 'Could not parse .ics file' }, 400);
  }
}


