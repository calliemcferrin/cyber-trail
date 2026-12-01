# Threat Model — CYBER TRAIL

A lightweight threat model using a STRIDE-style breakdown. This doubles as
learning material: it shows how a real application reasons about threats.

## Assets

- **Game-state integrity** — the authoritative run state and score.
- **Service availability** — the API staying responsive.
- **(Future) user accounts & progress** — credentials and saved data.
- **Educational content** — the facility/role/event definitions.

## Entry points

- The HTTP API exposed by the server (`/api/*`).
- The static client bundle served to browsers.

## STRIDE analysis

| Threat                     | Example                                               | Mitigation                                                            |
|----------------------------|-------------------------------------------------------|-----------------------------------------------------------------------|
| **S**poofing               | Forging another player's session                      | Opaque, cryptographically-random (`randomUUID`) session tokens — infeasible to guess; (future) authenticated accounts |
| **T**ampering              | Editing score/state in the browser to "win"           | Server-authoritative state; client outcomes never trusted; mini-game answer keys never sent to the client |
| **R**epudiation            | Denying an action occurred                            | Structured, PII-free server-side logging of security-relevant events (rejects, 403/404/405/429, 500) with masked IPs |
| **I**nformation disclosure | Leaking stack traces, secrets, internal paths         | Generic opaque error responses; no secrets in code/bundle; no verbose errors or stack leaks |
| **D**enial of service      | Flooding the API                                      | Per-IP sliding-window rate limiting; 16 KB bounded bodies; header/request/keep-alive timeouts (slow-loris) |
| **E**levation of privilege | Accessing actions beyond the player's role            | Server-side authorization/validation on every state transition (event/mini-game/session-match guards) |

## Key design decisions

1. **Thin, untrusted client.** The browser renders and sends intents. It holds
   no secrets and no authority over outcomes.
2. **Server owns the game loop.** Advancing a turn, resolving an event, and
   scoring all happen server-side against validated input.
3. **Reject by default.** Unknown fields, wrong types, and out-of-range values
   are rejected before any logic runs.
4. **Fail closed.** On validation or auth failure, deny the action and return a
   generic error.

## Residual risk

No system is unhackable. Client-side rendering is inherently inspectable (by
design in browsers). The security value comes from the **server trust boundary**:
the client cannot change its score, skip consequences, or access role-restricted
actions without the server allowing it. Those are the properties worth testing.

Known, accepted residual risks (proportionate to a no-PII educational demo):

- **Session tokens are bearer tokens.** They are opaque and unguessable
  (`randomUUID`), but not bound to a client identity — anyone who *obtains* a
  session id (e.g. by observing it) could act on that run until it expires
  (1-hour TTL). Acceptable because the game stores no PII and nothing of value
  rides on a session. Authenticated accounts would close this if the game ever
  stores user data.
- **The terminal live-classify endpoint is a command oracle by design.** It
  tells the player whether a typed command is right/partial/wrong so it can
  teach — an attacker can enumerate commands, but it never returns the answer
  key and awards no score (grading is re-derived authoritatively on submit).
- **Rate limiting and logging are in-process.** They don't survive a restart or
  coordinate across horizontally-scaled instances; in a real multi-instance
  deployment these would move to shared infrastructure (e.g. a gateway / Redis).
