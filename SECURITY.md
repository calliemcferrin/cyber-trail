# Security Policy & Design

Security in CYBER TRAIL is **built in from the first commit**, not bolted on.
This document describes the controls, the trust boundary, and how to report
issues. It is intentionally public: the project is meant to be a teaching
artifact and a legitimate target for supervised penetration-testing exercises.

## Trust boundary

```
┌─────────────────────────┐        HTTPS (validated)        ┌──────────────────────────┐
│  CLIENT (UNTRUSTED)      │  ───────────────────────────▶  │  SERVER (TRUST BOUNDARY)  │
│  Vanilla-JS app in       │                                 │  Node `node:http` server  │
│  browser                 │  ◀───────────────────────────  │  (zero dependencies)      │
│  • renders game          │        authoritative state      │  • validates ALL input    │
│  • sends player intents  │                                 │  • advances game state    │
│  • holds NO secrets      │                                 │  • computes score/outcome │
└─────────────────────────┘                                 │  • rate limits & logs     │
                                                             └──────────────────────────┘
```

> **Live runtime:** the shipped backend is the **zero-dependency** Node server in
> `app/` (`node:http` + hand-rolled validation and security controls — no
> Express, no helmet, no Zod). An earlier React/Express/TypeScript/Zod scaffold
> exists under `client/`+`server/` as reference, but `app/` is what runs and what
> a pen-tester should target.

**Golden rule:** the client is never trusted. Anything the browser sends is
treated as hostile until validated. The server is the single source of truth for
game state, scoring, and win/lose outcomes — so the game resists cheating and
state tampering, which is exactly the boundary a pen-tester should probe.

## Controls (defense in depth)

The table below describes the controls **as implemented in the live `app/`
runtime** (hand-rolled, zero-dependency — not the aspirational Zod/helmet stack).

| Category               | Control (as implemented in `app/`)                                   |
|------------------------|----------------------------------------------------------------------|
| Input validation       | Hand-rolled reject-by-default validators (`validate.js`) on every body/param; strict key whitelists; runs before any game logic |
| Output handling        | Client builds DOM via `textContent`/`createElement` only — no `innerHTML` with server data, so content can't inject markup (XSS-safe) |
| HTTP security headers  | Hand-set CSP (`default-src 'none'` for the API, strict `'self'` for the page), `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Cross-Origin-Resource-Policy`, `Permissions-Policy`; HSTS in production |
| CORS / CSRF            | Same-origin policy by default; state-changing POSTs reject cross-site browser requests (`Sec-Fetch-Site`/`Origin` check); extra origins via `ALLOWED_ORIGINS`; no cookies used |
| Rate limiting          | Per-IP sliding-window throttle (`RATE_MAX`/min); proxy-aware client IP via opt-in `TRUST_PROXY` (defaults to raw socket IP to avoid `X-Forwarded-For` spoofing) |
| DoS hardening          | 16 KB bounded request bodies (clean 413); header/request/keep-alive timeouts (slow-loris) |
| Secrets management     | No secrets in code or client bundle; config via env (`.env` git-ignored). The flavor import passwords are NOT a security control (documented) |
| Error handling         | Generic opaque errors to the client; detailed logs server-side; no stack traces or internal paths leaked |
| State integrity        | Server-authoritative game state, scoring, grading, win/lose; mini-game answer keys never sent to the client; opaque, cryptographically-random (`randomUUID`) session tokens |
| Logging                | Structured, PII-free security-event logging (rate-limit trips, validation/engine rejects, 403 traversal/cross-origin, 404/405, 500) with masked IPs; `LOG_SECURITY=0` to silence |
| Dependency hygiene     | **Zero runtime dependencies** (Node built-ins only) — no third-party supply chain to audit |

## OWASP Top 10 mapping

Each control above maps to one or more OWASP Top 10 (2021) categories:
A01 Broken Access Control, A02 Cryptographic Failures, A03 Injection,
A04 Insecure Design, A05 Security Misconfiguration, A06 Vulnerable Components,
A07 Identification & Auth Failures, A08 Software & Data Integrity Failures,
A09 Logging & Monitoring Failures, A10 SSRF.

See [`docs/THREAT_MODEL.md`](./docs/THREAT_MODEL.md) for detail.

## Transport security (HTTP vs HTTPS) — a deliberate decision

The application process speaks plain **HTTP** via Node's `node:http` module. This
is intentional and is standard practice, not an oversight:

- **TLS is terminated at the edge.** In any real deployment the app sits behind a
  reverse proxy / load balancer (nginx, Caddy, cloud ALB, Cloudflare) that holds
  a CA-issued certificate, terminates TLS, and forwards plain HTTP to the app over
  a trusted internal network. Baking TLS into app code makes certificate rotation,
  termination, and scaling harder, so it is generally avoided.
- **HSTS is enforced in production.** When `NODE_ENV=production`, the server emits
  `Strict-Transport-Security`, forcing browsers to stay on HTTPS once TLS fronts it.
- **`http://localhost` is a secure context.** Browsers treat localhost as secure
  even over plain HTTP, so local development needs no certificate.
- **End-to-end TLS is one env var away.** Set `TLS_KEY_FILE` and `TLS_CERT_FILE`
  and the server listens over HTTPS directly (useful for labs). A self-signed cert
  is avoided by default because clicking through browser cert warnings teaches an
  unsafe habit.

**Requirement:** HTTPS is mandatory in production. Plain HTTP is acceptable only
for `localhost` development or on a trusted network segment behind TLS termination.

## Scope for penetration testing

In-scope: the game-state API, input validation, session handling, security
headers, rate limiting, and client-side state tampering resistance.

Out of scope / by design: there is **no functional exploit or malware** in this
repo. The in-game "attacks" are narrative simulations. Do not attempt to use
this project to attack real systems.

## Reporting a vulnerability

Open a private security advisory or contact the maintainers. Please include
reproduction steps and impact. Do not open public issues for undisclosed
vulnerabilities.
