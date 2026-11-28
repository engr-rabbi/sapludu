# Sapludu — game rules (as implemented)

Board: 10×10 zig-zag, squares 1–100, **7 ladders** (4→25, 13→46, 33→49, 42→63, 50→69, 62→81, 74→92) and
**9 snakes** (27→5, 40→19, 54→31, 60→38, 70→48, 87→24, 93→68, 96→45, 99→72). The single source of truth is
`packages/engine/src/engine.ts` (shared by the browser and the multiplayer server; mirrored line-by-line in
`apps-script/Games.gs` for replay validation).

## Traditional rules (default for every game: local, vs-computer and online)

1. **Entering the board.** Every token starts *outside* the board. Only a roll of **1** puts it on square 1.
   Rolling 2–6 leaves the token outside and the turn passes. (A 1 is not an extra turn.)
2. **Moving.** A token on the board moves exactly the rolled number of squares. You must roll the **exact** number to land on 100;
   an overshoot leaves the token where it is. A snake/ladder at the landing square is applied once.
3. **Extra turn on a 6.** A six moves the token exactly 6 squares and the **same player rolls again** — but only after a
   *valid* move. A six that is blocked (token still outside) or that would overshoot 100 passes the turn.
4. **Three sixes in a row.** The third consecutive six is **cancelled**: the token does not move (it stays exactly where it was),
   there is no extra turn, and the turn passes. The counter resets on any non-six and whenever the turn passes; every player's
   counter is independent.

> Interpretation note: the original game also granted an extra turn for a six that overshoots 100. The new specification says the extra
> turn follows a *valid* move, so overshoots no longer repeat. `CLASSIC_RULES` (tokens start on square 1, every six repeats, no three-six
> rule) is still available in the engine for tests and legacy comparisons.

## Online matches (2–6 players)

* **Individual:** 2–6 players, first token to reach 100 wins.
* **Team matches:** equal teams only — **2 teams of 2** (4 players), **2 teams of 3** or **3 teams of 2** (6 players).
  Everyone still moves *only their own token*; teams alternate in the turn order (A1 B1 A2 B2 …) so nobody plays twice in a row
  and membership never creates extra or skipped turns. Host picks the win condition:
  * **first finisher** — the first member to reach 100 wins the match for the whole team;
  * **all members** — a team wins when every member has reached 100 (a finished member is skipped in the rotation).
* The three-sixes counter applies to the **rolling player** only.
* Team score = sum of the members' squares; progress = score ÷ (members × 100).
* Rating: individual — winner vs the average of the others; team — team-average vs team-average, every member receives their team's change.
  Forfeited games never change ratings.

## Online team lobby
Private (code) or public (listed) rooms · room code · invitations (friends or any online player, optionally to a team) ·
self-service team switching · host manual assignment and **auto-balance** (equal head-counts, then even total rating) ·
the server refuses to start an incomplete or uneven layout and says why · no joining after the match has started (no spectators) ·
**no chat, messaging or voice of any kind** — players only see names, pictures, teams, dice and moves.
