# Testing — what was verified, and what is on you

## Automated (run from the repository root)

| Command | What it covers | Result when this release was assembled |
|---|---|---|
| `npm run test:engine` | (a) classic movement math: every square × every dice value (594 combinations); (b) **39 rules tests**: entry only on 1, blocked rolls, six = extra turn after a valid move, third six cancelled + counter resets, team layouts (2×2, 2×3, 3×2) and validation, team win `first`/`all`, finished-member skipping, forfeits, and 2,200 random complete games over 11 configurations checking every invariant | 39 / 39 pass |
| `npm run test:apps-script` | **56 tests** (adds: entry/extra-turn/three-sixes replay rules, **replay ≡ TypeScript engine on 1,100 random games**, team recording + team Elo, invalid team payloads, schema migration)  Previously: 44 tests running the real `.gs` files on in-memory fakes of Sheets, LockService, CacheService, UrlFetchApp: first/returning login, no duplicates, token audience/issuer/expiry/unverified e-mail/Google outage, session expiry/sliding/logout/suspension, profile validation & injection, admin authorisation, server-secret protection, Elo/streaks/achievements, replay validation (forged winner/dice/positions rejected), idempotency, friends/invitations, reports, maintenance, lock contention, rate limits | 56 / 56 pass |
| `npm run test:server` | **34 end-to-end tests** (15 core + 19 team/rules): scripted-dice rules on the real server, 6-player games, three team layouts, team lobby formation/assignment/balancing/validation, team invitations, public rooms + online players, simultaneous/duplicate roll requests, reconnect restoring the exact state, **no chat/messaging events or code anywhere**. Core: a real Socket.IO server + real clients + the real Apps Script code behind an HTTP shim: auth required, rooms/colours/ready/host rules, server-authoritative dice (client-supplied values ignored), identical results for all players, full 2- and 4-player games persisted with Elo, reconnect/take-over, forfeit on timeout, turn timeout, **Apps Script outage with retry**, queue surviving a restart, invitations, quick match, lobby grace, flood/garbage resistance | 34 / 34 pass |
| `npm run typecheck`, `npm run lint` | TypeScript strict (no `ignoreBuildErrors`), ESLint | clean |
| `npm run build` | Static export of the web app + bundled game server | succeeds |

### Browser end-to-end (manual tooling in `scripts/e2e/`)
`npm run mock:stack` starts the real Apps Script code (in-memory), the real game server and a static server for `web/out`
(build the web app with `NEXT_PUBLIC_*` pointing at `127.0.0.1:8787/3003`). `scripts/e2e/browser_multiplayer.py` and
`browser_pwa.py` (Python Playwright; `pip install playwright && playwright install chromium`, run e.g. `python3 scripts/e2e/browser_multiplayer.py`) then drive the **production bundle** in headless Chromium with a fake Google button:

* sign-in → account created → dashboard; two browsers (desktop + Pixel 7 viewport) create/join a room by code, ready, start,
  play a full game through the UI, and the result, ratings and 37 move rows land in the "Sheets" store;
* PWA: manifest valid, **Chromium reports no installability errors**, service worker controls the page, caches populated,
  page loads **offline** from cache, install bar hides in standalone mode, install-help dialog shows platform instructions.

### Browser: rules and team match (`scripts/e2e/browser_rules_local.py`, `browser_teams.py`)
* `browser_rules_local.py` scripts the dice in the real game screen (20 checks): entry only on 1, blocked feedback, no pawn drawn before entering, yard states,
  six = extra turn, streak indicator, third six cancelled (token stays on 46, turn passes), independent counters.
* `browser_teams.py` drives **four real browsers** (3 desktop + 1 phone): public-room discovery and live counts, joining from the list, team roster,
  host assignment (a full team refuses a third player), auto-balance, ready/start, team scoreboard / active team / token yard on every screen, a
  complete team match to a team win, identical results on all four screens, persisted team rows and team Elo.

### Guest preview (`scripts/e2e/browser_guest_trial.py`)
Build with `NEXT_PUBLIC_GUEST_TRIAL_SECONDS=8`, then 23 checks: free play at first, countdown strip, popup after the preview, popup offers Google sign-in,
Escape / outside click do not close it, no close button, the game behind it is unusable, reload does not reset the clock, signing in closes it and the player is never
interrupted again, signing out brings it back, no popup on the sign-in page, hidden tab and offline pause the clock, phone layout fits. (Tip for test authors: with Python Playwright use
`page.wait_for_timeout`, not `time.sleep`, or route handlers such as the fake Google script are not served while sleeping.)

### Token-motion probes (`scripts/e2e/token_motion_probe.py`, `token_start_probe.py`)
Sample every pawn's on-screen position on **every animation frame** during real moves and at game start, then look for the
"drop from above" signature (pawn appears in the board's top-left corner and travels away from it), height changes during glides and
per-frame jumps. The detector was validated against the previous build (it flags the bug: 29 frames in 30 rolls; pawns entered from the
corner at game start) and reports 0 on the fix across desktop/phone viewports, two board themes and a full online game.
Snake-swallow reappearance and ladder climbs are intentional choreography and are classified separately.

## What automated tests could NOT cover (verify after deploying)
These need real accounts/infrastructure — follow README §6:

1. **Real Google sign-in** with a real OAuth client ID (the tests use a fake token issuer; the audience/issuer/expiry logic is tested, the Google endpoint itself is not).
2. **Real Google Sheets / Apps Script behaviour** (quotas, latency, lock timeouts, cell-format conversions). The fakes follow documented semantics but are fakes.
3. **Two physical devices on different networks**, Android browsers and the native install prompt (`beforeinstallprompt`), iOS Safari "Add to Home Screen".
4. **Hosting-specific** behaviour (Render cold starts, TLS, WebSocket proxies).
5. Visual quality on your actual devices — screenshots were reviewed in Chromium only.
