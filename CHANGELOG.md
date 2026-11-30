# Changelog

## 1.2.0 — Guest preview
- Guests get 3 free minutes (configurable, `NEXT_PUBLIC_GUEST_TRIAL_SECONDS`); then a non-dismissible Google sign-in popup. Time persists across reloads, pauses when the tab is hidden or the device is offline,
  never applies to signed-in players, and is skipped when sign-in is not configured. New: `web/src/lib/guest-trial.ts`, `web/src/components/auth/guest-trial.tsx`.

## 1.1.0 — Traditional rules and 6-player team matches
- **Engine:** tokens start outside the board and need a 1 to enter; a six gives another roll only after a valid move; the third consecutive six is cancelled;
  `RuleSet` (TRADITIONAL default, CLASSIC kept); teams (`validateTeamSetup`, `interleaveByTeam`, team standings, forfeit resolution); 6 token colours.
- **Server:** rooms for 2–6 players; modes individual / team (2×2, 2×3, 3×2) with first-finisher or all-members win; private/public rooms; room settings,
  team join, host assignment, auto-balance, start validation; invitations to a team (friends persisted, other online players live); public-room and
  online-player overview; roll ids for idempotency; moves numbered; new events (`roll:blocked`, `roll:cancelled`, `player:finished`).
- **Apps Script:** replay validator ported to the new rules (+teams), team Elo, 6-player recording, new `team`/`gameMode`/`teamCount`/`teamWin`/`winnerTeam` columns with additive migration.
- **Web:** token yard, six-streak indicator, entry/blocked/cancelled banners, team rings and letters on pawns, team scoreboard, active-team chip, team lobby (roster, settings,
  invites, public rooms, online players), team result screen. No chat/messaging UI exists anywhere (enforced by a test).
- Tests: engine 39, Apps Script 56 (incl. replay ≡ engine on 1,100 random games), server 34, browser suites for rules and a full 4-player team match.

## 1.0.1 — Token drop fix
- **Fixed the "pawn falls from above" effect.** When a move finished (and when the board first rendered), the pawn was re-created as a new
  element with no starting position, so Framer Motion animated it in from the board's top-left corner down to its square. The re-created pawn now
  starts exactly on the square where the glide ended (`web/src/components/board/token.tsx`, `initial` prop). Movement speed, step-by-step glide,
  square counting, snake/ladder choreography, dice and all rules are untouched.

## 1.0.0 — Google-powered online platform
- Replaced e-mail/password + SQLite/Prisma with **Sign in with Google** + **Google Apps Script** + **Google Sheets**.
- New monorepo: `web` (static export), `server` (Socket.IO), `apps-script`, shared `packages/engine`.
- Game server rewritten around verified identities, async persistence with retry queue, friend invitations, lobby grace period, rate limits.
- Backend replays every game before recording; Elo, achievements, leaderboards, friends, reports and admin tooling in Apps Script.
- PWA: manifest, service worker, icons, offline fallback, "Download for Your Mobile" bar, update banner.
- Phones (<640px): the install shortcut is now a large button inside the landing hero, directly above the headline; the board moves up (≈110–210 px) because the CTAs are compacted and links/chips sit below it. Tablet/desktop layout and the slim top install bar are unchanged.
- `setup()` now creates (and remembers) the spreadsheet when the Apps Script project is standalone instead of failing.
- Board: numbers drawn above snakes/ladders with a halo, 30 % larger snake heads.
- TypeScript errors are no longer ignored at build time; ESLint clean.
- Removed: Prisma, next-auth, bcrypt, SQLite, API routes, Caddy/sandbox scripts, 50 MB of screenshots, unused UI components and dependencies.
