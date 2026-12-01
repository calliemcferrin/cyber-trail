'use strict';
/**
 * Zero-dependency HTTP server (Node built-in `http` only).
 *
 * Security controls applied here (see ../SECURITY.md):
 *  - Strict security headers incl. a locked-down Content-Security-Policy
 *  - Per-IP in-memory rate limiting (anti brute-force / DoS)
 *  - Bounded request bodies (reject oversized payloads)
 *  - "Reject by default" input validation before any game logic
 *  - Generic error responses (no stack traces / internals leaked)
 *  - Server-authoritative game state (client cannot cheat)
 */
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const {
  startGame,
  choose,
  submitMiniGame,
  classifyTerminal,
  getView,
  GameEngineError,
} = require('./engine.js');
const { FACILITIES, ROLES } = require('./content.js');
const {
  isUuid,
  parseJson,
  validateStart,
  validateChoose,
  validateMiniGame,
  validateTermProbe,
} = require('./validate.js');

const PORT = Number(process.env.PORT) || 4000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 16 * 1024; // 16kb cap

// ───────────────────────── client IP (proxy-aware) ─────────────────────────
// By default we use the raw socket address (correct and un-spoofable for a
// directly-exposed server). When the app runs BEHIND a trusted reverse proxy /
// load balancer (the documented production model — see SECURITY.md), set
// TRUST_PROXY=1 and we read the ORIGINAL client IP from X-Forwarded-For.
//
// SECURITY: X-Forwarded-For is client-controllable, so trusting it when the app
// is directly exposed would let an attacker spoof a new IP per request and
// defeat the rate limiter. We therefore only honor it when explicitly opted in,
// i.e. when you've guaranteed a trusted proxy is the only thing that can reach
// the app and that it overwrites/sets the header.
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true';

function clientIp(req) {
  const socketIp = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!TRUST_PROXY) return socketIp;
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length) {
    // The left-most entry is the original client; proxies append their own.
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  return socketIp;
}

// Mask an IP for logs so we record enough to spot abuse patterns without
// storing a full address (privacy-conscious; IPs can be PII in some regimes).
// IPv4: keep the first two octets (a.b.x.x). IPv6: keep the first block.
function maskIp(ip) {
  if (!ip || ip === 'unknown') return 'unknown';
  // Normalize IPv4-mapped IPv6 (e.g. "::ffff:203.0.113.7") to its IPv4 form.
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) ip = mapped[1];
  if (ip === '::1') return 'localhost';
  const v4 = ip.split('.');
  if (v4.length === 4) return v4[0] + '.' + v4[1] + '.x.x'; // IPv4: a.b.x.x
  if (ip.indexOf(':') >= 0) {
    // IPv6: keep the first non-empty hextet group only.
    const g = ip.split(':').filter(Boolean)[0];
    return (g ? g : '0') + ':…';
  }
  return 'ip';
}

// ─────────────────────── security event logging ───────────────────────
// Structured, PII-free logging of security-relevant events (rate-limit trips,
// validation rejections, traversal/forbidden, not-found, method-not-allowed,
// and unexpected 500s). We log the event type, status, method, route, and a
// MASKED ip only — never request bodies, headers, or session contents. On by
// default; set LOG_SECURITY=0 to silence (e.g. noisy local dev).
const LOG_SECURITY = process.env.LOG_SECURITY !== '0' && process.env.LOG_SECURITY !== 'false';

function logSecurityEvent(event, req, extra) {
  if (!LOG_SECURITY) return;
  const rec = {
    ts: new Date().toISOString(),
    evt: event,
    method: (req && req.method) || '-',
    // route only (query/body never logged)
    route: req && req.url ? String(req.url).split('?')[0] : '-',
    // Resolved client IP (honors the trusted proxy when TRUST_PROXY is set),
    // masked for privacy — matches the IP the rate limiter keys on.
    ip: maskIp(req ? clientIp(req) : 'unknown'),
  };
  if (extra && extra.status) rec.status = extra.status;
  if (extra && extra.code) rec.code = extra.code;
  // Single-line JSON so it's easy to ship to a log pipeline.
  console.warn('[security] ' + JSON.stringify(rec));
}

// ─────────────────────── same-origin / CSRF guard ───────────────────────
// The client is served from the same origin as the API, so legitimate
// state-changing requests are always same-origin. We reject cross-origin
// writes as a lightweight CSRF defense (the app uses no cookies, so impact is
// already low, but this fails closed and matches the documented policy).
//
// Checks are permissive-by-absence: non-browser clients (curl, the smoketest)
// send no Origin/Sec-Fetch-Site and are allowed; a browser that DOES send a
// cross-site Origin/Sec-Fetch-Site is rejected. Allowed cross-origins can be
// configured via ALLOWED_ORIGINS (comma-separated) for legitimate API hosts.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isCrossOriginWrite(req) {
  const h = req.headers || {};
  // Prefer the Fetch Metadata header when the browser sends it.
  const site = h['sec-fetch-site'];
  if (typeof site === 'string') {
    // same-origin / same-site / none (direct navigation) are fine; only
    // cross-site is treated as a potential CSRF.
    if (site === 'cross-site') return !originAllowed(h.origin);
    return false;
  }
  // Fall back to Origin: if present and not our host (and not allow-listed),
  // treat as cross-origin. Absent Origin (non-browser client) → allowed.
  const origin = h.origin;
  if (!origin) return false;
  if (originAllowed(origin)) return false;
  // Compare the Origin's host to the request Host header.
  try {
    const originHost = new URL(origin).host;
    return originHost !== h.host;
  } catch {
    return true; // malformed Origin → reject
  }
}

function originAllowed(origin) {
  return !!origin && ALLOWED_ORIGINS.indexOf(origin) >= 0;
}

// ───────────────────────────── rate limiting ─────────────────────────────
// Sliding-window limiter: counts requests in the CURRENT and PREVIOUS fixed
// window and weights the previous window by how much of it still overlaps the
// trailing 60s. This smooths the classic fixed-window burst (where a client
// could send RATE_MAX at the end of one window and RATE_MAX at the start of the
// next). Still O(1) memory per IP, zero dependencies.
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 120;
const hits = new Map(); // ip -> { winStart, curr, prev }

function rateLimited(ip) {
  const now = Date.now();
  const winStart = now - (now % RATE_WINDOW_MS);
  let rec = hits.get(ip);
  if (!rec) {
    rec = { winStart, curr: 0, prev: 0 };
    hits.set(ip, rec);
  }
  if (winStart !== rec.winStart) {
    // Advance: if exactly one window elapsed, this window's count becomes prev;
    // if more than one elapsed, prev is stale → 0.
    rec.prev = winStart - rec.winStart === RATE_WINDOW_MS ? rec.curr : 0;
    rec.curr = 0;
    rec.winStart = winStart;
  }
  // Weight the previous window by the fraction of it still inside the last 60s.
  const elapsed = now - winStart;
  const weightedPrev = rec.prev * (1 - elapsed / RATE_WINDOW_MS);
  const estimate = rec.curr + weightedPrev;
  if (estimate >= RATE_MAX) return true;
  rec.curr += 1;
  return false;
}
// Periodically prune idle IPs so the map can't grow unbounded.
setInterval(() => {
  const now = Date.now();
  const cutoff = now - 2 * RATE_WINDOW_MS;
  for (const [ip, rec] of hits) if (rec.winStart < cutoff) hits.delete(ip);
}, RATE_WINDOW_MS).unref();

// ───────────────────────────── helpers ─────────────────────────────
function securityHeaders(res, isHtml) {
  // API responses get the strictest CSP; the HTML page needs its own styles/scripts.
  const csp = isHtml
    ? "default-src 'none'; img-src 'self'; style-src 'self'; " +
      "script-src 'self'; connect-src 'self'; base-uri 'none'; " +
      "form-action 'none'; frame-ancestors 'none'"
    : "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  // Transport security: once TLS is terminated at the edge (see SECURITY.md),
  // force browsers to stay on HTTPS. Only emitted in production to avoid
  // breaking plain-HTTP local development on localhost.
  if (process.env.NODE_ENV === 'production') {
    res.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains',
    );
  }
}

function sendJson(res, status, obj) {
  securityHeaders(res, false);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.writeHead(status);
  res.end(JSON.stringify(obj));
}

function sendError(res, status, message, code) {
  sendJson(res, status, code ? { error: message, code } : { error: message });
}

/**
 * Read a request body with a hard size cap. On overflow we respond with a clean
 * 413 and then stop reading, rather than abruptly destroying the socket (which
 * would surface to clients as a confusing connection reset).
 * Resolves to a string on success, or null if the response was already sent.
 */
function readBody(req, res) {
  return new Promise((resolve) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        sendError(res, 413, 'Payload too large.', 'too_large');
        // Drain the rest so the socket closes cleanly after our response.
        req.resume();
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => {
      if (done) return;
      done = true;
      resolve(null);
    });
  });
}

// ───────────────────────── static file serving ─────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function serveStatic(req, res) {
  // Only GET/HEAD; map "/" to index.html. Prevent path traversal.
  let rel;
  try {
    rel = decodeURIComponent(req.url.split('?')[0]);
  } catch {
    // Malformed percent-encoding (e.g. "%ZZ") — reject cleanly, don't 500.
    logSecurityEvent('bad_request', req, { status: 400 });
    return sendError(res, 400, 'Bad request.');
  }
  if (rel === '/') rel = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  // Must resolve to a path strictly INSIDE PUBLIC_DIR. The trailing-separator
  // guard prevents a sibling dir whose name is a prefix (e.g. "public-evil")
  // from passing a naive startsWith check.
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    logSecurityEvent('path_traversal', req, { status: 403 });
    return sendError(res, 403, 'Forbidden.');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) return sendError(res, 404, 'Not found.');
    const ext = path.extname(filePath);
    securityHeaders(res, ext === '.html');
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.writeHead(200);
    res.end(data);
  });
}

// ───────────────────────────── router ─────────────────────────────
const requestHandler = async (req, res) => {
  const ip = clientIp(req);
  const url = req.url || '/';
  const method = req.method || 'GET';

  // Consistent "reject + log" for the opaque validation failure used across
  // every mutating route, so rejections are observable without duplicating code.
  const rejectInvalid = () => {
    logSecurityEvent('validation_reject', req, { status: 400, code: 'validation' });
    return sendError(res, 400, 'Invalid request.', 'validation');
  };

  try {
    if (rateLimited(ip)) {
      logSecurityEvent('rate_limited', req, { status: 429, code: 'rate_limited' });
      return sendError(res, 429, 'Too many requests.', 'rate_limited');
    }

    // CSRF / cross-origin guard on state-changing requests (all mutating API
    // calls are POST). Fails closed on a cross-site browser request.
    if (method === 'POST' && isCrossOriginWrite(req)) {
      logSecurityEvent('cross_origin_blocked', req, { status: 403, code: 'forbidden' });
      return sendError(res, 403, 'Forbidden.', 'forbidden');
    }

    // API routes
    if (url.startsWith('/api/')) {
      const route = url.split('?')[0];

      if (method === 'GET' && route === '/api/health') {
        return sendJson(res, 200, { status: 'ok' });
      }
      if (method === 'GET' && route === '/api/content/facilities') {
        return sendJson(res, 200, { facilities: Object.values(FACILITIES) });
      }
      if (method === 'GET' && route === '/api/content/roles') {
        return sendJson(res, 200, { roles: Object.values(ROLES) });
      }

      if (method === 'POST' && route === '/api/game/start') {
        const raw = await readBody(req, res);
        if (raw === null) return; // response already sent (too large / error)
        const parsed = parseJson(raw);
        if (!parsed.ok) return rejectInvalid();
        const v = validateStart(parsed.value);
        if (!v.ok) return rejectInvalid();
        return sendJson(res, 201, startGame(v.value));
      }

      // /api/game/:sessionId  and  /api/game/:sessionId/{choose,minigame,terminal}
      const gameMatch = route.match(/^\/api\/game\/([^/]+)(\/choose|\/minigame|\/terminal)?$/);
      if (gameMatch) {
        const sessionId = gameMatch[1];
        const action = gameMatch[2]; // undefined | '/choose' | '/minigame'
        if (!isUuid(sessionId)) {
          return rejectInvalid();
        }
        if (method === 'GET' && !action) {
          return sendJson(res, 200, getView(sessionId));
        }
        if (method === 'POST' && action === '/choose') {
          const raw = await readBody(req, res);
          if (raw === null) return; // response already sent (too large / error)
          const parsed = parseJson(raw);
          if (!parsed.ok) return rejectInvalid();
          const v = validateChoose(parsed.value);
          if (!v.ok) return rejectInvalid();
          return sendJson(res, 200, choose(sessionId, v.value));
        }
        if (method === 'POST' && action === '/minigame') {
          const raw = await readBody(req, res);
          if (raw === null) return; // response already sent (too large / error)
          const parsed = parseJson(raw);
          if (!parsed.ok) return rejectInvalid();
          const v = validateMiniGame(parsed.value);
          if (!v.ok) return rejectInvalid();
          return sendJson(res, 200, submitMiniGame(sessionId, v.value));
        }
        if (method === 'POST' && action === '/terminal') {
          const raw = await readBody(req, res);
          if (raw === null) return; // response already sent (too large / error)
          const parsed = parseJson(raw);
          if (!parsed.ok) return rejectInvalid();
          const v = validateTermProbe(parsed.value);
          if (!v.ok) return rejectInvalid();
          return sendJson(res, 200, classifyTerminal(sessionId, v.value));
        }
      }

      logSecurityEvent('not_found', req, { status: 404, code: 'not_found' });
      return sendError(res, 404, 'Not found.', 'not_found');
    }

    // Static client (GET/HEAD only)
    if (method === 'GET' || method === 'HEAD') {
      return serveStatic(req, res);
    }
    logSecurityEvent('method_not_allowed', req, { status: 405 });
    return sendError(res, 405, 'Method not allowed.');
  } catch (err) {
    if (err instanceof GameEngineError) {
      // Domain-level rejection (e.g. bad_choice, event_mismatch, no_session) —
      // log it as a security-relevant event (it's an invalid/forged intent).
      logSecurityEvent('engine_reject', req, { status: 400, code: err.code });
      return sendError(res, 400, err.message, err.code);
    }
    // Unexpected: log server-side only, return nothing revealing.
    logSecurityEvent('internal_error', req, { status: 500, code: 'internal' });
    console.error('[error]', err);
    return sendError(res, 500, 'Internal server error.', 'internal');
  }
};

/**
 * Transport: in production, TLS is normally terminated at a reverse proxy /
 * load balancer with a CA-issued certificate, and this app receives plain HTTP
 * on a trusted internal network (see SECURITY.md → Transport security).
 *
 * For end-to-end TLS in a lab, set TLS_KEY_FILE and TLS_CERT_FILE and the server
 * will listen over HTTPS instead — no code changes needed.
 */
let server;
if (process.env.TLS_KEY_FILE && process.env.TLS_CERT_FILE) {
  const options = {
    key: fs.readFileSync(process.env.TLS_KEY_FILE),
    cert: fs.readFileSync(process.env.TLS_CERT_FILE),
  };
  server = https.createServer(options, requestHandler);
  server.listen(PORT, () => {
    console.log(`[cyber-trail] running on https://localhost:${PORT} (TLS)`);
  });
} else {
  server = http.createServer(requestHandler);
  server.listen(PORT, () => {
    console.log(
      `[cyber-trail] running on http://localhost:${PORT} ` +
        `(plain HTTP — fine for localhost; terminate TLS at the edge in prod)`,
    );
  });
}

// DoS hardening: bound how long a client may take to send headers and the full
// request, so a slow-loris (dribbling bytes to hold connections open) can't tie
// up the server. Applies to both the HTTP and HTTPS listeners.
//   - headersTimeout: max time to receive the complete request headers.
//   - requestTimeout:  max time to receive the entire request.
//   - keepAliveTimeout: idle keep-alive socket lifetime.
server.headersTimeout = 15 * 1000;     // 15s to send headers
server.requestTimeout = 30 * 1000;     // 30s for the whole request
server.keepAliveTimeout = 10 * 1000;   // close idle keep-alive sockets after 10s

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[cyber-trail] ${sig} received, shutting down.`);
    server.close(() => process.exit(0));
  });
}

module.exports = { server };
