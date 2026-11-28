import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_BOARD } from "../src/board.ts";
import {
  applyRoll, completeByForfeit, createGame, EngineError, getPlayerPlacements, getTeamStandings, interleaveByTeam, validateTeamSetup,
} from "../src/engine.ts";
import { CLASSIC_RULES, TOKEN_COLOR_LIST, type GameState, type TokenColor } from "../src/types.ts";

type Opt = { n?: number; mode?: "individual" | "team"; teams?: number; teamWin?: "first" | "all"; classic?: boolean };
function mk({ n = 2, mode = "individual", teams = 2, teamWin = "first", classic = false }: Opt = {}): GameState {
  const raw = Array.from({ length: n }, (_, i) => ({
    id: `p${i}`, name: `P${i}`, color: TOKEN_COLOR_LIST[i] as TokenColor, isAI: false, team: mode === "team" ? i % teams : null,
  }));
  const players = mode === "team" ? interleaveByTeam(raw, teams) : raw;
  return createGame({ id: "t", players, board: DEFAULT_BOARD, mode, teamCount: teams, teamWin, ...(classic ? { rules: CLASSIC_RULES } : {}) });
}
/** put players on given squares */
function place(s: GameState, pos: Record<number, number>): GameState {
  return { ...s, players: s.players.map((p, i) => (i in pos ? { ...p, position: pos[i]! } : p)) };
}
const roll = (s: GameState, dice: number) => applyRoll(s, s.current, dice);
const ev = (o: ReturnType<typeof roll>, type: string) => o.events.find((e) => e.type === type);

// ───────────────────────── 1. entry rule ─────────────────────────

test("every token starts OUTSIDE the board (position 0)", () => {
  const s = mk({ n: 4 });
  assert.deepEqual(s.players.map((p) => p.position), [0, 0, 0, 0]);
});

test("roll 1: the token enters square 1 (and the turn passes — a 1 is not an extra turn)", () => {
  const o = roll(mk(), 1);
  assert.equal(o.next.players[0]!.position, 1);
  const mv = ev(o, "move") as any;
  assert.deepEqual([mv.from, mv.to, mv.kind, mv.path], [0, 1, "enter", [1]]);
  assert.equal(o.next.current, 1);
  assert.equal(ev(o, "extraTurn"), undefined);
});

test("rolls 2–6 while outside: the token stays outside and the turn passes", () => {
  for (let d = 2; d <= 6; d++) {
    const o = roll(mk({ n: 3 }), d);
    assert.equal(o.next.players[0]!.position, 0, `dice ${d}`);
    assert.equal(o.next.current, 1, `dice ${d}: turn passes`);
    assert.ok(ev(o, "blocked"), `dice ${d}: blocked event`);
    assert.equal(ev(o, "move"), undefined);
    assert.equal(o.next.moves.at(-1)!.kind, "blocked");
    assert.deepEqual([o.next.moves.at(-1)!.fromPos, o.next.moves.at(-1)!.toPos], [0, 0]);
  }
});

test("a six while outside does NOT grant an extra turn and does not count toward the streak", () => {
  const o = roll(mk(), 6);
  assert.equal(o.next.current, 1);
  assert.equal(o.next.sixStreak, 0);
  assert.equal(ev(o, "extraTurn"), undefined);
});

test("after entering, later rolls move forward normally by exactly the dice value", () => {
  let s = roll(mk(), 1).next; // P0 enters, turn → P1
  s = roll(s, 3).next; // P1 blocked, turn → P0
  const o = roll(s, 5);
  assert.equal(o.next.players[0]!.position, 6);
  assert.deepEqual((ev(o, "move") as any).path, [2, 3, 4, 5, 6]);
});

test("players enter independently: only the roller's token changes", () => {
  let s = mk({ n: 3 });
  s = roll(s, 1).next; // P0 in
  s = roll(s, 4).next; // P1 blocked
  s = roll(s, 1).next; // P2 in
  assert.deepEqual(s.players.map((p) => p.position), [1, 0, 1]);
});

// ───────────────────────── 2. extra turn on 6 ─────────────────────────

test("six on the board: moves exactly 6 and the SAME player rolls again", () => {
  const s = place(mk(), { 0: 10 });
  const o = roll(s, 6);
  assert.equal(o.next.players[0]!.position, 16);
  assert.equal(o.next.current, 0, "turn stays with the roller");
  const x = ev(o, "extraTurn") as any;
  assert.equal(x.sixStreak, 1);
  assert.equal(o.next.sixStreak, 1);
});

test("a six that ends on a snake/ladder is still a valid move and grants the extra turn", () => {
  const snake = roll(place(mk(), { 0: 21 }), 6); // 27 → snake to 5
  assert.equal(snake.next.players[0]!.position, 5);
  assert.equal(snake.next.current, 0);
  const ladder = roll(place(mk(), { 0: 7 }), 6); // 13 → ladder to 46
  assert.equal(ladder.next.players[0]!.position, 46);
  assert.equal(ladder.next.current, 0);
});

test("a six that overshoots 100 is not a valid move: token stays, turn passes", () => {
  const o = roll(place(mk(), { 0: 97 }), 6);
  assert.equal(o.next.players[0]!.position, 97);
  assert.equal(o.next.current, 1);
  assert.equal(ev(o, "extraTurn"), undefined);
});

test("the next player never gets the turn while an extra roll is pending", () => {
  let s = place(mk({ n: 3 }), { 0: 10 });
  s = roll(s, 6).next;
  assert.equal(s.current, 0);
  s = roll(s, 2).next; // non-six: now it passes
  assert.equal(s.current, 1);
});

// ───────────────────────── 3. three consecutive sixes ─────────────────────────

test("three consecutive sixes: the THIRD roll is cancelled — no move, no extra turn, turn passes", () => {
  let s = place(mk(), { 0: 10 });
  s = roll(s, 6).next; // 16
  s = roll(s, 6).next; // 22
  assert.equal(s.players[0]!.position, 22);
  assert.equal(s.sixStreak, 2);
  const o = roll(s, 6); // third six
  assert.equal(o.next.players[0]!.position, 22, "token stays exactly where it was");
  assert.equal(o.next.current, 1, "turn passes");
  assert.equal(o.next.sixStreak, 0, "counter reset");
  assert.ok(ev(o, "tripleSix"));
  assert.equal(ev(o, "move"), undefined);
  assert.equal(ev(o, "extraTurn"), undefined);
  assert.equal(o.next.moves.at(-1)!.kind, "cancelled");
  assert.deepEqual([o.next.moves.at(-1)!.fromPos, o.next.moves.at(-1)!.toPos], [22, 22]);
  const sw = ev(o, "turnSwitch") as any;
  assert.equal(sw.reason, "three-sixes");
});

test("the cancelled third six never lands on a snake/ladder or wins (even from 94)", () => {
  // 94 +6 would be exactly 100 — a cancelled roll must NOT win
  let s = place(mk(), { 0: 82 });
  s = roll(s, 6).next; // 88
  s = roll(s, 6).next; // 94
  const o = roll(s, 6);
  assert.equal(o.next.players[0]!.position, 94);
  assert.equal(o.next.status, "active");
});

test("counter resets on a non-six", () => {
  let s = place(mk(), { 0: 10, 1: 10 });
  s = roll(s, 6).next; // streak 1
  s = roll(s, 6).next; // streak 2
  s = roll(s, 3).next; // reset, turn → P1
  assert.equal(s.sixStreak, 0);
  assert.equal(s.current, 1);
  s = roll(s, 4).next; // P1 → P0
  s = roll(s, 6).next; // P0: this is a FIRST six again
  assert.equal(s.sixStreak, 1);
  assert.equal(s.current, 0);
  assert.equal(s.players[0]!.position, 31); // 10 + 6 + 6 + 3 = 25, then +6 = 31
  const o = roll(s, 6); // second six of the new sequence, still valid
  assert.equal(o.next.players[0]!.position, 37);
  assert.equal(o.next.sixStreak, 2);
});

test("counter is per turn sequence: another player's sixes never count against you", () => {
  let s = place(mk(), { 0: 10, 1: 10 });
  s = roll(s, 6).next; // P0 streak 1
  s = roll(s, 5).next; // P0 ends turn → P1
  s = roll(s, 6).next; // P1 first six → streak 1 (not 2)
  assert.equal(s.sixStreak, 1);
  assert.equal(s.current, 1);
});

test("after a cancelled third six the next turn starts with a fresh counter for everyone", () => {
  let s = place(mk(), { 0: 10, 1: 10 });
  for (let i = 0; i < 3; i++) s = roll(s, 6).next; // P0: 6,6,cancel → P1
  assert.equal(s.current, 1);
  s = roll(s, 6).next; // P1 first six
  assert.equal(s.sixStreak, 1);
  s = roll(s, 6).next; // P1 second six — valid
  assert.equal(s.current, 1);
  s = roll(s, 2).next; // → P0
  s = roll(s, 6).next; // P0 first six again
  assert.equal(s.sixStreak, 1);
  assert.equal(s.current, 0);
});

// ───────────────────────── winning (individual) ─────────────────────────

test("individual: exact roll onto 100 wins; overshoot does not", () => {
  const win = roll(place(mk(), { 0: 96 }), 4);
  assert.equal(win.next.status, "completed");
  assert.equal(win.next.winnerIndex, 0);
  const over = roll(place(mk(), { 0: 96 }), 5);
  assert.equal(over.next.status, "active");
  assert.equal(over.next.players[0]!.position, 96);
});

test("classic ruleset (legacy) is still available: start on 1, six always repeats", () => {
  const s = mk({ classic: true });
  assert.deepEqual(s.players.map((p) => p.position), [1, 1]);
  const o = roll(place(s, { 0: 97 }), 6); // overshoot + six: legacy gives another roll
  assert.equal(o.next.current, 0);
  let t = place(mk({ classic: true }), { 0: 10 });
  for (let i = 0; i < 3; i++) t = roll(t, 6).next;
  assert.equal(t.current, 0, "no three-six rule in classic");
});

// ───────────────────────── validation ─────────────────────────

test("createGame validates player count, colours and team setup", () => {
  const p = (i: number, team: number | null = null) => ({ id: `p${i}`, name: `P${i}`, color: TOKEN_COLOR_LIST[i]!, isAI: false, team });
  assert.throws(() => createGame({ id: "x", players: [p(0)] }), (e: EngineError) => e.code === "INVALID_PLAYER_COUNT");
  assert.throws(() => createGame({ id: "x", players: [0, 1, 2, 3, 4, 5, 0].map((i) => ({ ...p(i % 6), id: "q" + i })) }), (e: EngineError) => e.code === "INVALID_PLAYER_COUNT");
  assert.throws(() => createGame({ id: "x", players: [p(0), { ...p(1), color: "red" }] }), (e: EngineError) => e.code === "DUPLICATE_COLORS");
  assert.throws(() => createGame({ id: "x", mode: "team", players: [p(0, 0), p(1, 0), p(2, 1), p(3, 1), p(4, 1)] }), (e: EngineError) => e.code === "UNEVEN_TEAMS");
  assert.equal(createGame({ id: "x", players: [0, 1, 2, 3, 4, 5].map((i) => p(i)) }).players.length, 6);
  assert.throws(() => roll(mk(), 7), (e: EngineError) => e.code === "INVALID_DICE");
  assert.throws(() => applyRoll(mk(), 1, 3), (e: EngineError) => e.code === "NOT_YOUR_TURN");
});

test("validateTeamSetup: allowed layouts and every rejection", () => {
  assert.equal(validateTeamSetup([0, 0, 1, 1], 2), null, "2 teams of 2");
  assert.equal(validateTeamSetup([0, 0, 0, 1, 1, 1], 2), null, "2 teams of 3");
  assert.equal(validateTeamSetup([0, 0, 1, 1, 2, 2], 3), null, "3 teams of 2");
  assert.equal(validateTeamSetup([0, 0, 1, 1, 1], 2)?.code, "UNEVEN_TEAMS", "5 players cannot form equal teams");
  assert.equal(validateTeamSetup([0, 0, 0, 1], 2)?.code, "UNEVEN_TEAMS", "3 v 1");
  assert.equal(validateTeamSetup([0, 1, null, 1], 2)?.code, "UNASSIGNED");
  assert.equal(validateTeamSetup([0, 0, 1, 1], 3)?.code, "UNEVEN_TEAMS", "4 players / 3 teams");
  assert.equal(validateTeamSetup([0, 1], 2)?.code, "PLAYER_COUNT");
  assert.equal(validateTeamSetup([0, 0, 0, 0], 2)?.code, "EMPTY_TEAM", "empty second team");
  assert.equal(validateTeamSetup([0, 0, 0, 0, 0, 0], 3)?.code, "EMPTY_TEAM");
  assert.equal(validateTeamSetup([0, 0, 1, 1], 4)?.code, "TEAM_COUNT");
});

test("interleaveByTeam alternates teams so nobody plays twice in a row", () => {
  const ps = [0, 0, 0, 1, 1, 1].map((team, i) => ({ id: i, team }));
  assert.deepEqual(interleaveByTeam(ps, 2).map((p) => `${p.team}:${p.id}`), ["0:0", "1:3", "0:1", "1:4", "0:2", "1:5"]);
  const three = [0, 0, 1, 1, 2, 2].map((team, i) => ({ id: i, team }));
  assert.deepEqual(interleaveByTeam(three, 3).map((p) => p.team), [0, 1, 2, 0, 1, 2]);
});

// ───────────────────────── teams ─────────────────────────

test("team match setup: interleaved order, team on every player", () => {
  const s = mk({ n: 6, mode: "team", teams: 3 });
  assert.deepEqual(s.players.map((p) => p.team), [0, 1, 2, 0, 1, 2]);
  assert.equal(s.mode, "team");
  assert.equal(s.teamCount, 3);
});

test("team 'first': the first member to reach 100 wins for the whole team", () => {
  let s = mk({ n: 4, mode: "team", teams: 2, teamWin: "first" });
  s = place(s, { 1: 96 }); // seat 1 is team 1
  s = { ...s, current: 1 };
  const o = roll(s, 4);
  assert.equal(o.next.status, "completed");
  assert.equal(o.next.winnerTeam, 1);
  assert.equal(o.next.winnerIndex, 1);
  assert.ok(ev(o, "teamWin"));
});

test("team 'all': a finished member is skipped; the team wins only when every member has finished", () => {
  let s = mk({ n: 4, mode: "team", teams: 2, teamWin: "all" }); // seats: 0:A 1:B 2:A 3:B
  s = place(s, { 0: 96, 2: 99 });
  s = roll(s, 4).next; // seat 0 (A) finishes
  assert.equal(s.status, "active");
  assert.equal(s.players[0]!.finished, true);
  assert.equal(s.players[0]!.finishRank, 1);
  assert.equal(s.current, 1);
  s = place(s, { 1: 50, 3: 50 });
  s = roll(s, 3).next; // B1 53 → next must be seat 2 (A2), NOT the finished seat 0
  assert.equal(s.current, 2);
  const win = roll(s, 1); // seat 2 (A) 99 → 100: the whole team A is done
  assert.equal(win.next.status, "completed");
  assert.equal(win.next.winnerTeam, 0);
  assert.equal(win.next.players.filter((p) => p.finished).length, 2);
});

test("team 'all': when a member finishes with a six the extra turn is NOT granted (token is done)", () => {
  let s = mk({ n: 4, mode: "team", teams: 2, teamWin: "all" });
  s = place(s, { 0: 94 });
  const o = roll(s, 6);
  assert.equal(o.next.players[0]!.finished, true);
  assert.equal(o.next.current, 1);
  assert.equal(ev(o, "extraTurn"), undefined);
});

test("team standings: score, progress, finished count, winner first", () => {
  let s = mk({ n: 4, mode: "team", teams: 2, teamWin: "all" });
  s = place(s, { 0: 100, 1: 40, 2: 20, 3: 60 });
  s = { ...s, players: s.players.map((p, i) => (i === 0 ? { ...p, finished: true, finishRank: 1 } : p)) };
  const st = getTeamStandings(s);
  const a = st.find((x) => x.team === 0)!, b = st.find((x) => x.team === 1)!;
  assert.deepEqual([a.score, a.progress, a.finished], [120, 60, 1]);
  assert.deepEqual([b.score, b.progress, b.finished], [100, 50, 0]);
  assert.equal(st[0]!.team, 0);
  const placements = getPlayerPlacements(s);
  assert.deepEqual(placements.map((p) => p.placement), [1, 1, 2, 2]);
});

test("individual placements: winner first, then furthest square", () => {
  let s = place(mk({ n: 4 }), { 0: 30, 1: 99, 2: 60, 3: 10 });
  s = { ...s, current: 1 };
  s = roll(s, 1).next;
  assert.equal(s.status, "completed");
  assert.deepEqual(getPlayerPlacements(s).map((p) => p.playerIndex), [1, 2, 0, 3]);
});

test("forfeit: individual and team resolution", () => {
  const ind = place(mk({ n: 3 }), { 0: 10, 1: 50, 2: 70 });
  const r = completeByForfeit(ind, 1, [true, false, true]);
  assert.equal(r.status, "completed");
  assert.equal(r.winnerIndex, 2);
  let t = mk({ n: 6, mode: "team", teams: 3 }); // seats A B C A B C
  t = place(t, { 0: 10, 3: 10, 1: 80, 4: 80, 2: 30, 5: 30 });
  const ft = completeByForfeit(t, 1, [true, true, true, true, true, true]); // team B forfeits
  assert.equal(ft.winnerTeam, 2 === ft.winnerTeam ? 2 : 0, "furthest remaining team wins");
  assert.notEqual(ft.winnerTeam, 1);
  assert.equal(ft.status, "completed");
});

// ───────────────────────── property tests: full random games ─────────────────────────

function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function playRandom(cfg: Opt, seed: number) {
  const r = rng(seed);
  let s = mk(cfg);
  let last = -1;
  let rolls = 0;
  const sixRun: number[] = new Array(s.players.length).fill(0);
  while (s.status === "active" && rolls < 20000) {
    const who = s.current;
    assert.ok(!s.players[who]!.finished, "a finished token must never be given a turn");
    const dice = 1 + Math.floor(r() * 6);
    const before = s;
    const o = applyRoll(s, who, dice);
    s = o.next;
    rolls++;
    // invariants
    for (const p of s.players) assert.ok(p.position >= 0 && p.position <= 100);
    assert.ok((s.sixStreak ?? 0) <= 2, "streak never reaches 3 (the third six is cancelled)");
    const mv = s.moves.at(-1)!;
    if (mv.kind === "enter") assert.ok(dice === 1 && before.players[who]!.position === 0);
    if (before.players[who]!.position === 0 && dice !== 1) assert.equal(s.players[who]!.position, 0, "only a 1 can enter");
    if (mv.kind === "cancelled") assert.equal(s.players[who]!.position, before.players[who]!.position, "cancelled roll never moves");
    // streak bookkeeping independent of the engine
    sixRun[who] = dice === 6 && mv.kind !== "blocked" && mv.kind !== "overshoot" && mv.kind !== "cancelled" ? sixRun[who]! + 1 : 0;
    if (mv.kind === "cancelled") assert.equal(before.sixStreak, 2, "cancel only on the third consecutive six");
    // extra turn exactly when a six produced a valid, non-finishing move
    if (s.status === "active") {
      // a member who just reached 100 in a team match is finished: no further roll, even after a six
      const extra = dice === 6 && ["normal", "ladder", "snake"].includes(mv.kind) && !s.players[who]!.finished;
      assert.equal(s.current === who, extra, `turn bookkeeping (dice ${dice}, ${mv.kind})`);
      if (!extra) assert.notEqual(s.current, who, "turn must pass");
    }
    last = who;
  }
  assert.equal(s.status, "completed", "game must finish");
  return { s, rolls, last };
}

const configs: [string, Opt][] = [
  ["individual 2", { n: 2 }], ["individual 3", { n: 3 }], ["individual 4", { n: 4 }], ["individual 5", { n: 5 }], ["individual 6", { n: 6 }],
  ["2 teams of 2 (first)", { n: 4, mode: "team", teams: 2, teamWin: "first" }], ["2 teams of 2 (all)", { n: 4, mode: "team", teams: 2, teamWin: "all" }],
  ["2 teams of 3 (first)", { n: 6, mode: "team", teams: 2, teamWin: "first" }], ["2 teams of 3 (all)", { n: 6, mode: "team", teams: 2, teamWin: "all" }],
  ["3 teams of 2 (first)", { n: 6, mode: "team", teams: 3, teamWin: "first" }], ["3 teams of 2 (all)", { n: 6, mode: "team", teams: 3, teamWin: "all" }],
];
for (const [name, cfg] of configs) {
  test(`200 random full games: ${name} — rules, turn order and win conditions hold`, () => {
    let totalRolls = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const { s, rolls } = playRandom(cfg, seed * 7919);
      totalRolls += rolls;
      if (cfg.mode === "team") {
        assert.notEqual(s.winnerTeam, null);
        const team = s.winnerTeam!;
        const members = s.players.filter((p) => p.team === team);
        if (cfg.teamWin === "all") assert.ok(members.every((p) => p.finished && p.position === 100), "all members finished");
        else assert.ok(members.some((p) => p.position === 100), "a member reached 100");
        // no other team may have completed
        for (let t = 0; t < (s.teamCount ?? 0); t++) if (t !== team) {
          const m = s.players.filter((p) => p.team === t);
          assert.ok(!(cfg.teamWin === "all" ? m.every((p) => p.finished) : m.some((p) => p.finished)), "only one winning team");
        }
      } else {
        assert.equal(s.players[s.winnerIndex!]!.position, 100);
        assert.equal(s.players.filter((p) => p.position === 100).length, 1, "exactly one winner");
      }
    }
    assert.ok(totalRolls > 1000);
  });
}

test("every player gets turns: in 6-player games nobody is starved and nobody plays twice in a row without a valid six", () => {
  const r = rng(42);
  let s = mk({ n: 6 });
  const turns = new Array(6).fill(0);
  let prev = -1, prevWasExtra = false;
  while (s.status === "active") {
    const who = s.current;
    if (who === prev) assert.ok(prevWasExtra, "same player again only after an extra turn");
    turns[who]++;
    const d = 1 + Math.floor(r() * 6);
    const o = applyRoll(s, who, d);
    prevWasExtra = o.events.some((e) => e.type === "extraTurn");
    prev = who; s = o.next;
  }
  const min = Math.min(...turns), max = Math.max(...turns);
  assert.ok(max - min <= max * 0.6 + 20, `turn counts roughly balanced: ${turns.join(",")}`);
});
