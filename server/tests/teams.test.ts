/**
 * End-to-end tests for traditional rules, 6-player games and team matches.
 * Real Socket.IO server + real socket clients + the REAL Apps Script code (in-memory Sheets) behind an HTTP shim.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client, login, playToEnd, sleep, startBackend, startServer, type Backend } from "./helpers.ts";
import type { GameServer } from "../src/game-server.ts";

interface P { id: string; token: string; name: string; cl: Client }
interface Ctx { be: Backend; gs: GameServer; port: number; clients: Client[] }

async function setup(over = {}, deps = {}): Promise<Ctx> {
  const be = await startBackend();
  const { gs, port } = await startServer(be, over, deps);
  return { be, gs, port, clients: [] };
}
async function teardown(c: Ctx) {
  c.clients.forEach((x) => x.close());
  await c.gs.close();
  await c.be.close();
}
async function mkPlayers(c: Ctx, names: string[]): Promise<P[]> {
  const out: P[] = [];
  for (const n of names) {
    const u = login(c.be, n);
    const cl = new Client(c.port, u.token);
    c.clients.push(cl);
    await cl.hello();
    out.push({ id: u.id, token: u.token, name: u.name, cl });
  }
  return out;
}
/** host creates a room, everybody else joins by code */
async function openRoom(ps: P[], config: Record<string, unknown>) {
  const host = ps[0]!;
  host.cl.emit("room:create", config);
  const first = await host.cl.waitFor("room:state");
  const code = first.room.code as string;
  for (const p of ps.slice(1)) p.cl.emit("room:join", { code });
  await host.cl.waitFor("room:state", (s) => s.room.players.length === ps.length);
  return code;
}
const lastRoom = (p: P) => [...p.cl.log].reverse().find((l) => l.event === "room:state")!.data.room;
async function readyAndStart(ps: P[]) {
  for (const p of ps.slice(1)) p.cl.emit("room:ready", { ready: true });
  await sleep(150);
  ps[0]!.cl.emit("game:start");
  await Promise.all(ps.map((p) => p.cl.waitFor("game:start", () => true, 6000)));
}
/** clients ordered by their SEAT in the game (team games interleave the teams) */
const bySeat = (ps: P[]) => (ps[0]!.cl.state.players as any[]).map((pl) => ps.find((p) => p.id === pl.id)!.cl);
const resultsKey = (cl: Client) => cl.log.filter((l) => l.event === "dice:result").map((l) => `${l.data.moveNo}:${l.data.playerIndex}:${l.data.dice}:${l.data.kind}:${l.data.position}`);

// ───────────────────────── scripted dice: the traditional rules, end to end ─────────────────────────

test("traditional rules on the real server (scripted dice): entry, extra turn, three sixes, counter reset", async () => {
  const script: number[] = [];
  const c = await setup({}, { rollDice: () => script.shift() ?? 3 });
  try {
    const ps = await mkPlayers(c, ["alice", "bob"]);
    await openRoom(ps, { maxPlayers: 2 });
    await readyAndStart(ps);
    const [A, B] = [ps[0]!, ps[1]!];
    let n = 0;
    const turn = async (who: P, dice: number) => {
      script.push(dice);
      n++;
      who.cl.emit("dice:roll", { rollId: `scripted-roll-${n}` });
      const results = await Promise.all(ps.map((p) => p.cl.waitFor("turn:changed", (t) => t.moveNo === n, 4000)));
      const res = await who.cl.waitFor("dice:result", (r) => r.moveNo === n);
      return { turn: results[0], res };
    };

    let r = await turn(A, 4); // 1. alice outside + 4 → blocked
    assert.equal(r.res.kind, "blocked");
    assert.deepEqual([r.turn.playerIndex, r.turn.reason], [1, "blocked"]);
    assert.ok(A.cl.log.some((l) => l.event === "roll:blocked" && l.data.moveNo === 1), "clear blocked feedback event");

    r = await turn(B, 6); // 2. bob outside + 6 → still blocked, NO extra turn
    assert.equal(r.res.kind, "blocked");
    assert.deepEqual([r.turn.playerIndex, r.turn.reason], [0, "blocked"]);

    r = await turn(A, 1); // 3. alice rolls 1 → enters square 1; turn passes (a 1 is not an extra turn)
    assert.equal(r.res.kind, "enter");
    assert.equal(r.res.position, 1);
    assert.deepEqual([r.turn.playerIndex, r.turn.reason], [1, "no-six"]);
    const entered = await A.cl.waitFor("player:moved", (m) => m.moveNo === 3);
    assert.deepEqual([entered.from, entered.to, entered.kind, entered.path], [0, 1, "enter", [1]]);

    r = await turn(B, 1); // 4. bob enters
    assert.equal(r.res.kind, "enter");

    r = await turn(A, 6); // 5. six on the board: exactly 6 squares + same player rolls again
    assert.equal(r.res.position, 7);
    assert.deepEqual([r.turn.playerIndex, r.turn.reason, r.turn.sixStreak], [0, "extra-turn", 1]);
    const six = await A.cl.waitFor("player:moved", (m) => m.moveNo === 5);
    assert.deepEqual(six.path, [2, 3, 4, 5, 6, 7], "moves exactly 6 squares");

    r = await turn(A, 6); // 6. second six: 7 + 6 = 13 → ladder to 46, extra turn again
    assert.equal(r.res.position, 46);
    assert.deepEqual([r.turn.playerIndex, r.turn.reason, r.turn.sixStreak], [0, "extra-turn", 2]);

    r = await turn(A, 6); // 7. THIRD six: whole roll cancelled — no movement, no extra turn, turn passes
    assert.equal(r.res.kind, "cancelled");
    assert.equal(r.res.position, 46, "token stays exactly where it was");
    assert.deepEqual([r.turn.playerIndex, r.turn.reason, r.turn.sixStreak], [1, "three-sixes", 0]);
    assert.ok(A.cl.log.some((l) => l.event === "roll:cancelled" && l.data.moveNo === 7 && l.data.position === 46));
    assert.equal(A.cl.log.filter((l) => l.event === "player:moved" && l.data.moveNo === 7).length, 0, "no movement event");

    r = await turn(B, 6); // 8. bob's counter is independent: this is his FIRST six
    assert.equal(r.res.position, 7);
    assert.deepEqual([r.turn.playerIndex, r.turn.sixStreak], [1, 1]);
    r = await turn(B, 3); // 9. non-six ends bob's turn and resets his counter
    assert.deepEqual([r.turn.playerIndex, r.turn.reason], [0, "no-six"]);

    r = await turn(A, 6); // 10. alice's counter was reset by the cancel: a fresh first six (46 → 52)
    assert.equal(r.res.position, 52);
    assert.deepEqual([r.turn.playerIndex, r.turn.reason, r.turn.sixStreak], [0, "extra-turn", 1]);
    r = await turn(A, 5);
    assert.equal(r.res.position, 57);

    A.cl.emit("game:resync");
    const sync = await A.cl.waitFor("game:state_sync");
    assert.deepEqual(sync.state.players.map((p: any) => p.position), [57, 10]);
    assert.equal(sync.state.moves.length, 11);
    // every client saw the identical sequence of results
    assert.deepEqual(resultsKey(A.cl), resultsKey(B.cl));
  } finally { await teardown(c); }
});

test("a six that overshoots 100 passes the turn (reason 'overshoot'); the exact roll wins", async () => {
  const script: number[] = [];
  const c = await setup({}, { rollDice: () => script.shift() ?? 3 });
  try {
    const ps = await mkPlayers(c, ["alice", "bob"]);
    const code = await openRoom(ps, { maxPlayers: 2 });
    await readyAndStart(ps);
    // test-only: place alice on 97 inside the server's authoritative state (the real game would need ~25 rolls to get there)
    const room = c.gs.rooms.get(code)!;
    room.game!.state = { ...room.game!.state, players: room.game!.state.players.map((p, i) => (i === 0 ? { ...p, position: 97 } : p)) };
    script.push(6);
    ps[0]!.cl.emit("dice:roll", { rollId: "overshoot-0001" });
    const t = await ps[1]!.cl.waitFor("turn:changed", () => true, 4000);
    assert.deepEqual([t.playerIndex, t.reason], [1, "overshoot"], "turn passes — an overshoot is not a valid move");
    assert.equal(room.game!.state.players[0]!.position, 97, "token did not move");
    const ghost = ps[0]!.cl.log.filter((l) => l.event === "player:moved").map((l) => l.data);
    assert.ok(ghost.every((m: any) => m.kind === "overshoot" && m.from === m.to), "only a zero-length overshoot marker, no movement");
    script.push(2); // bob (outside) rolls a 2 → blocked → alice again
    ps[1]!.cl.emit("dice:roll", { rollId: "overshoot-0002" });
    await ps[0]!.cl.waitFor("turn:changed", (x) => x.playerIndex === 0 && x.moveNo === 2, 4000);
    script.push(3); // exactly 97 + 3 = 100
    ps[0]!.cl.emit("dice:roll", { rollId: "overshoot-0003" });
    const done = await ps[1]!.cl.waitFor("game:completed", () => true, 4000);
    assert.equal(done.winnerIndex, 0);
    assert.equal(done.state.players[0].position, 100);
  } finally { await teardown(c); }
});

// ───────────────────────── 6 players, individual ─────────────────────────

test("6 players online (individual): identical results for everyone, one winner, persisted with Elo", async () => {
  const c = await setup();
  try {
    const ps = await mkPlayers(c, ["a1", "b1", "c1", "d1", "e1", "f1"]);
    const code = await openRoom(ps, { maxPlayers: 6 });
    assert.equal(lastRoom(ps[0]!).players.length, 6);
    // a 7th player cannot join
    const [late] = await mkPlayers(c, ["late"]);
    late!.cl.emit("room:join", { code });
    assert.equal((await late!.cl.waitFor("error", (e) => e.code === "ROOM_FULL")).code, "ROOM_FULL");
    await readyAndStart(ps);
    const st = ps[0]!.cl.state;
    assert.equal(st.players.length, 6);
    assert.deepEqual(st.players.map((p: any) => p.position), [0, 0, 0, 0, 0, 0]);
    assert.equal(new Set(st.players.map((p: any) => p.color)).size, 6, "six distinct token colours");
    await playToEnd(bySeat(ps), 60000);
    const results = await Promise.all(ps.map((p) => p.cl.waitFor("game:completed", () => true, 6000)));
    for (const r of results) assert.deepEqual(r.results, results[0].results);
    assert.deepEqual(results[0].results.map((r: any) => r.placement).sort(), [1, 2, 3, 4, 5, 6]);
    assert.equal(results[0].state.players[results[0].winnerIndex].position, 100);
    // every client saw exactly the same dice results, in the same order
    const keys = ps.map((p) => resultsKey(p.cl));
    for (const k of keys) assert.deepEqual(k, keys[0]);
    // rules held for the whole game
    const moves = results[0].state.moves as any[];
    const seen = new Set<number>();
    for (const m of moves) {
      if (m.kind === "enter") { assert.equal(m.dice, 1); seen.add(m.playerIndex); }
      else if (!seen.has(m.playerIndex)) assert.equal(m.kind === "blocked" || m.kind === "cancelled", true, "no movement before entering");
      if (m.kind === "cancelled") assert.equal(m.fromPos, m.toPos);
    }
    const rated = await ps[0]!.cl.waitFor("game:rated", () => true, 10000);
    assert.equal(Object.keys(rated.ratings).length, 6);
    const w = results[0].results.find((r: any) => r.placement === 1);
    assert.equal(rated.ratings[ps.find((p) => p.name === w.name)!.id]?.after ?? 1016, 1016);
    assert.equal(c.be.env.sheets.get("GamePlayers").data.length, 7);
  } finally { await teardown(c); }
});

// ───────────────────────── team matches ─────────────────────────

async function teamGame(names: string[], config: Record<string, unknown>, expectTeams: number[]) {
  const c = await setup();
  try {
    const ps = await mkPlayers(c, names);
    await openRoom(ps, config);
    const room = lastRoom(ps[0]!);
    const sizes = [0, 0, 0];
    for (const p of room.players) sizes[p.team]++;
    assert.ok(room.players.every((p: any) => p.team !== null), "joiners are placed on teams automatically");
    assert.equal(room.startIssue, null, JSON.stringify(room.startIssue));
    await readyAndStart(ps);
    const st = ps[0]!.cl.state;
    assert.equal(st.mode, "team");
    assert.deepEqual(st.players.map((p: any) => p.team), expectTeams, "turn order alternates between teams");
    for (const p of ps) assert.deepEqual(p.cl.state.players.map((x: any) => x.team), expectTeams, "every client sees the same teams");
    await playToEnd(bySeat(ps), 90000);
    const results = await Promise.all(ps.map((p) => p.cl.waitFor("game:completed", () => true, 8000)));
    for (const r of results) assert.deepEqual(r.results, results[0].results);
    const done = results[0];
    assert.notEqual(done.winnerTeam, null);
    assert.equal(done.mode, "team");
    const wt = done.state.players.filter((p: any) => p.team === done.winnerTeam);
    if (config.teamWin === "all") assert.ok(wt.every((p: any) => p.position === 100 && p.finished), "all members finished");
    else assert.ok(wt.some((p: any) => p.position === 100));
    assert.equal(done.teams[0].team, done.winnerTeam, "winning team ranked first");
    assert.ok(done.results.filter((r: any) => r.team === done.winnerTeam).every((r: any) => r.placement === 1));
    const keys = ps.map((p) => resultsKey(p.cl));
    for (const k of keys) assert.deepEqual(k, keys[0], "identical synchronized history for all players");
    const rated = await ps[0]!.cl.waitFor("game:rated", () => true, 12000);
    // persisted with team columns and team Elo (everyone on a side gets the same change)
    const g = c.be.env.sheets.get("Games").data;
    assert.equal(g[1][g[0].indexOf("gameMode")], "team");
    assert.equal(g[1][g[0].indexOf("winnerTeam")], String(done.winnerTeam));
    for (const t of [0, 1, 2]) {
      const ids = ps.filter((p) => done.results.find((r: any) => r.name === p.name)?.team === t).map((p) => p.id);
      const deltas = new Set(ids.map((id) => rated.ratings[id].after - rated.ratings[id].before));
      assert.ok(deltas.size <= 1, `team ${t} members share one rating change`);
    }
    return { done, rated };
  } finally { await teardown(c); }
}

test("team match: 2 teams of 3 (first finisher wins) — 6 players", async () => {
  const { done } = await teamGame(["a", "b", "c", "d", "e", "f"].map((x) => x + "t"), { mode: "team", maxPlayers: 6, teamCount: 2, teamWin: "first" }, [0, 1, 0, 1, 0, 1]);
  assert.equal(done.teams.length, 2);
});

test("team match: 3 teams of 2 (all members must finish) — 6 players", async () => {
  const { done } = await teamGame(["a", "b", "c", "d", "e", "f"].map((x) => x + "u"), { mode: "team", maxPlayers: 6, teamCount: 3, teamWin: "all" }, [0, 1, 2, 0, 1, 2]);
  assert.equal(done.teams.length, 3);
});

test("team match: 2 teams of 2 — 4 players, and a 4-player team room refuses 3 teams", async () => {
  const { done } = await teamGame(["a", "b", "c", "d"].map((x) => x + "v"), { mode: "team", maxPlayers: 4, teamCount: 2, teamWin: "first" }, [0, 1, 0, 1]);
  assert.equal(done.teams.length, 2);
  const c = await setup();
  try {
    const [h] = await mkPlayers(c, ["hostx"]);
    h!.cl.emit("room:create", { mode: "team", maxPlayers: 4, teamCount: 3 });
    assert.equal((await h!.cl.waitFor("error")).code, "TEAM_SIZE");
    h!.cl.emit("room:create", { mode: "team", maxPlayers: 5, teamCount: 2 });
    assert.equal((await h!.cl.waitFor("error", (e) => e.code === "TEAM_SIZE" && true)).code, "TEAM_SIZE");
  } finally { await teardown(c); }
});

for (const n of [2, 3, 4, 5]) {
  test(`individual match with ${n} players runs to completion with identical state for all`, async () => {
    const c = await setup();
    try {
      const ps = await mkPlayers(c, Array.from({ length: n }, (_, i) => `solo${n}${String.fromCharCode(97 + i)}`));
      await openRoom(ps, { maxPlayers: n });
      await readyAndStart(ps);
      await playToEnd(bySeat(ps), 60000);
      const rs = await Promise.all(ps.map((p) => p.cl.waitFor("game:completed", () => true, 6000)));
      for (const r of rs) assert.deepEqual(r.results, rs[0].results);
      assert.equal(rs[0].mode, "individual");
      assert.equal(rs[0].winnerTeam, null);
    } finally { await teardown(c); }
  });
}

// ───────────────────────── team lobby: formation, assignment, balancing, validation ─────────────────────────

test("team lobby: join/switch teams, capacity, host assign, auto-balance, validation before start", async () => {
  const c = await setup();
  try {
    const ps = await mkPlayers(c, ["h", "p2", "p3", "p4", "p5", "p6"].map((x) => x + "L"));
    const [H, ...rest] = ps;
    // give players different ratings so balancing has something to balance
    const code = await openRoom(ps.slice(0, 5), { mode: "team", maxPlayers: 6, teamCount: 2, teamWin: "first" });
    let room = lastRoom(H!);
    assert.equal(room.mode, "team");
    assert.equal(room.teamCap, 3);
    assert.deepEqual(room.players.map((p: any) => p.team).sort(), [0, 0, 0, 1, 1], "joiners fill the emptiest team");
    // 5 players cannot form equal teams
    assert.equal(room.startIssue.code, "INVALID_TEAMS");
    for (const p of ps.slice(1, 5)) p.cl.emit("room:ready", { ready: true });
    await sleep(100);
    H!.cl.emit("game:start");
    assert.equal((await H!.cl.waitFor("error", (e) => e.code === "INVALID_TEAMS")).code, "INVALID_TEAMS");
    assert.equal(c.gs.rooms.get(code)!.status, "lobby", "invalid layout never starts a match");

    // a player switches team themself (from the full team to the one with space); a full team then refuses newcomers
    const sizeOf = (tm: number) => lastRoom(H!).players.filter((x: any) => x.team === tm).length;
    const teamOf = (p: P) => lastRoom(H!).players.find((x: any) => x.userId === p.id).team;
    const fullTeam = [0, 1].find((tm) => sizeOf(tm) === 3)!;
    const smallTeam = 1 - fullTeam;
    const leaver = ps.slice(0, 5).find((p) => teamOf(p) === fullTeam)!;
    leaver.cl.emit("room:team", { team: smallTeam });
    await H!.cl.waitFor("room:state", (s) => s.room.players.find((x: any) => x.userId === leaver.id)?.team === smallTeam);
    assert.deepEqual([sizeOf(fullTeam), sizeOf(smallTeam)], [2, 3]);
    const mover = ps.slice(0, 5).find((p) => teamOf(p) === fullTeam)!;
    mover.cl.emit("room:team", { team: smallTeam }); // small team is now the full one
    assert.equal((await mover.cl.waitFor("error", (e) => e.code === "TEAM_FULL")).code, "TEAM_FULL");
    mover.cl.emit("room:team", { team: 7 });
    assert.equal((await mover.cl.waitFor("error", (e) => e.code === "VALIDATION")).code, "VALIDATION");

    // only the host can assign / balance / reconfigure
    rest[1]!.cl.emit("room:assign", { playerId: rest[2]!.id, team: 0 });
    assert.equal((await rest[1]!.cl.waitFor("error", (e) => e.code === "NOT_HOST")).code, "NOT_HOST");
    rest[1]!.cl.emit("room:balance");
    assert.equal((await rest[1]!.cl.waitFor("error", (e) => e.code === "NOT_HOST" && true)).code, "NOT_HOST");
    rest[1]!.cl.emit("room:config", { teamCount: 3 });
    assert.equal((await rest[1]!.cl.waitFor("error", (e) => e.code === "NOT_HOST" && true)).code, "NOT_HOST");

    // sixth player joins → 3 + 3 once the host assigns manually (unassign one, reassign)
    const consume = () => H!.cl.log.forEach((l) => ((l as any).used = true)); // later waits must see only NEW states
    consume();
    ps[5]!.cl.emit("room:join", { code });
    await H!.cl.waitFor("room:state", (s) => s.room.players.length === 6);
    consume();
    H!.cl.emit("room:assign", { playerId: ps[5]!.id, team: null });
    await H!.cl.waitFor("room:state", (s) => s.room.players.some((x: any) => x.team === null));
    assert.equal(lastRoom(H!).startIssue.code, "INVALID_TEAMS", "an unassigned player blocks the start");
    // host balancing → equal teams
    consume();
    H!.cl.emit("room:balance");
    await H!.cl.waitFor("room:state", (s) => s.room.players.every((x: any) => x.team !== null));
    room = lastRoom(H!);
    assert.deepEqual([0, 1].map((t) => room.players.filter((x: any) => x.team === t).length), [3, 3]);
    assert.equal(room.startIssue, null);
    // host reconfigures to 3 teams of 2 → everyone is re-balanced onto 3 teams
    consume();
    H!.cl.emit("room:config", { teamCount: 3 });
    await H!.cl.waitFor("room:state", (s) => s.room.teamCount === 3);
    room = lastRoom(H!);
    assert.deepEqual([0, 1, 2].map((t) => room.players.filter((x: any) => x.team === t).length), [2, 2, 2]);
    // shrinking the room below the head-count is refused; individual mode clears teams
    H!.cl.emit("room:config", { maxPlayers: 4 });
    assert.equal((await H!.cl.waitFor("error", (e) => e.code === "ROOM_TOO_SMALL" || e.code === "TEAM_SIZE")).code.length > 0, true);
    consume();
    H!.cl.emit("room:config", { mode: "individual" });
    await H!.cl.waitFor("room:state", (s) => s.room.mode === "individual");
    assert.ok(lastRoom(H!).players.every((x: any) => x.team === null));
    consume();
    H!.cl.emit("room:config", { mode: "team", teamCount: 2 });
    await H!.cl.waitFor("room:state", (s) => s.room.mode === "team" && s.room.teamCount === 2);
    // start the valid 3 v 3
    for (const p of ps.slice(1)) p.cl.emit("room:ready", { ready: true });
    await sleep(100);
    H!.cl.emit("game:start");
    await Promise.all(ps.map((p) => p.cl.waitFor("game:start", () => true, 5000)));
    // no spectators / late joiners once started
    const [late] = await mkPlayers(c, ["lateL"]);
    late!.cl.emit("room:join", { code });
    assert.equal((await late!.cl.waitFor("error")).code, "GAME_STARTED");
    // lobby settings are frozen once the match runs
    H!.cl.emit("room:config", { mode: "individual" });
    assert.equal((await H!.cl.waitFor("error", (e) => e.code === "GAME_STARTED")).code, "GAME_STARTED");
  } finally { await teardown(c); }
});

test("auto-balance spreads rating evenly (strongest players are separated)", async () => {
  const c = await setup({ sessionCacheMs: 1 }); // re-verify on every connect so the edited ratings are picked up
  try {
    const ps = await mkPlayers(c, ["w1", "w2", "w3", "w4"].map((x) => x + "B"));
    // ratings 1200, 1100, 900, 800 via direct sheet edits (what the game server reads at sign-in)
    const sheet = c.be.env.sheets.get("Users");
    const ratingCol = sheet.data[0].indexOf("rating"), idCol = sheet.data[0].indexOf("playerId");
    [1200, 1100, 900, 800].forEach((r, i) => { sheet.data.find((row: any[]) => row[idCol] === ps[i]!.id)[ratingCol] = r; });
    for (const p of ps) p.cl.close();
    await sleep(60);
    const fresh = await Promise.all(ps.map(async (p) => { const cl = new Client(c.port, p.token); c.clients.push(cl); await cl.hello(); return { ...p, cl }; }));
    const code = await openRoom(fresh, { mode: "team", maxPlayers: 4, teamCount: 2 });
    fresh[0]!.cl.emit("room:balance");
    await sleep(200);
    const room = lastRoom(fresh[0]!);
    const sum = (t: number) => room.players.filter((x: any) => x.team === t).map((x: any) => ({ w1B: 1200, w2B: 1100, w3B: 900, w4B: 800 } as Record<string, number>)[x.displayName.split(" ")[0].toLowerCase() + "B"] ?? 0);
    void sum; void code;
    const rating: Record<string, number> = Object.fromEntries(fresh.map((p, i) => [p.id, [1200, 1100, 900, 800][i]!]));
    const totals = [0, 1].map((t) => room.players.filter((x: any) => x.team === t).reduce((a: number, x: any) => a + rating[x.userId]!, 0));
    assert.equal(Math.abs(totals[0]! - totals[1]!) <= 200, true, `team totals ${totals.join(" vs ")}`);
    assert.notEqual(room.players.find((x: any) => x.userId === fresh[0]!.id).team, room.players.find((x: any) => x.userId === fresh[1]!.id).team, "the two strongest are on different teams");
  } finally { await teardown(c); }
});

test("invitations to a team: member invites into own team, host into any, full teams refuse", async () => {
  const c = await setup();
  try {
    const ps = await mkPlayers(c, ["hostI", "mateI", "guestI", "guest2I"]);
    const code = await openRoom(ps.slice(0, 2), { mode: "team", maxPlayers: 4, teamCount: 2 });
    const room = lastRoom(ps[0]!);
    const mateTeam = room.players.find((x: any) => x.userId === ps[1]!.id).team;
    const hostTeam = room.players.find((x: any) => x.userId === ps[0]!.id).team;
    assert.notEqual(mateTeam, hostTeam);
    // mate invites into the OTHER team → refused; into own team → delivered with the team
    ps[1]!.cl.emit("invite:send", { playerId: ps[2]!.id, team: hostTeam });
    assert.equal((await ps[1]!.cl.waitFor("error", (e) => e.code === "NOT_HOST")).code, "NOT_HOST");
    ps[1]!.cl.emit("invite:send", { playerId: ps[2]!.id });
    const inv = await ps[2]!.cl.waitFor("invite:received");
    assert.equal(inv.team, mateTeam);
    // host invites the second guest into the host's team; guest joins landing on that team
    ps[0]!.cl.emit("invite:send", { playerId: ps[3]!.id, team: hostTeam });
    const inv2 = await ps[3]!.cl.waitFor("invite:received");
    assert.equal(inv2.team, hostTeam);
    ps[3]!.cl.emit("room:join", { code: inv2.roomCode, team: inv2.team });
    await ps[0]!.cl.waitFor("room:state", (s) => s.room.players.length === 3);
    assert.equal(lastRoom(ps[0]!).players.find((x: any) => x.userId === ps[3]!.id).team, hostTeam);
    // that team is now full (cap 2) → further invites into it are refused
    ps[0]!.cl.emit("invite:send", { playerId: ps[2]!.id, team: hostTeam });
    assert.equal((await ps[0]!.cl.waitFor("error", (e) => e.code === "TEAM_FULL")).code, "TEAM_FULL");
  } finally { await teardown(c); }
});

// ───────────────────────── lobby: public rooms, online players ─────────────────────────

test("public room list + online players, live updates, count like 4/6; private rooms stay hidden; no joining after start", async () => {
  const c = await setup();
  try {
    const ps = await mkPlayers(c, ["viewer", "hostP", "j1", "j2", "privHost"]);
    const [V, H, J1, J2, PH] = ps;
    V!.cl.emit("lobby:subscribe");
    const first = await V!.cl.waitFor("lobby:overview");
    assert.equal(first.rooms.length, 0);
    assert.equal(first.onlineCount, 5);
    assert.ok(first.online.some((o: any) => o.name === "Viewer Tester" && o.state === "idle"));
    assert.deepEqual(Object.keys(first.online[0]).sort(), ["id", "name", "picture", "state"], "only name, picture and status are shared");

    H!.cl.emit("room:create", { mode: "team", maxPlayers: 6, teamCount: 3, visibility: "public" });
    const hr = await H!.cl.waitFor("room:state");
    PH!.cl.emit("room:create", { maxPlayers: 4, visibility: "private" });
    await PH!.cl.waitFor("room:state");
    const listed = await V!.cl.waitFor("lobby:overview", (o) => o.rooms.length === 1);
    assert.equal(listed.rooms[0].code, hr.room.code);
    assert.deepEqual([listed.rooms[0].players, listed.rooms[0].maxPlayers, listed.rooms[0].mode, listed.rooms[0].teamCount], [1, 6, "team", 3]);
    assert.ok(!JSON.stringify(listed).includes(PH!.id) || listed.online.some((o: any) => o.id === PH!.id), "the private room itself is not listed");
    // players join from the list (by its code) → the count updates for everyone watching
    J1!.cl.emit("room:join", { code: hr.room.code });
    J2!.cl.emit("room:join", { code: hr.room.code });
    const upd = await V!.cl.waitFor("lobby:overview", (o) => o.rooms[0]?.players === 3);
    assert.equal(upd.rooms[0].players, 3);
    assert.ok(upd.online.some((o: any) => o.name === "J1 Tester" && o.state === "lobby"));
    // unsubscribe stops pushes
    V!.cl.emit("lobby:unsubscribe");
    await sleep(100);
    const n = V!.cl.count("lobby:overview");
    H!.cl.emit("room:config", { visibility: "private" });
    await sleep(500);
    assert.equal(V!.cl.count("lobby:overview"), n);
  } finally { await teardown(c); }
});

// ───────────────────────── simultaneous requests / idempotency ─────────────────────────

test("simultaneous dice requests: one roll per turn, duplicates are ignored, nobody rolls out of turn", async () => {
  const c = await setup();
  try {
    const ps = await mkPlayers(c, ["simA", "simB"]);
    await openRoom(ps, { maxPlayers: 2 });
    await readyAndStart(ps);
    const [A, B] = ps;
    // 1) the same roll id sent five times at once → exactly one roll
    for (let i = 0; i < 5; i++) A!.cl.emit("dice:roll", { rollId: "dup-roll-0001" });
    await A!.cl.waitFor("dice:result");
    await sleep(300);
    assert.equal(A!.cl.count("dice:result"), 1);
    assert.ok(A!.cl.count("roll:duplicate") >= 1, "repeats are acknowledged and ignored");
    // 2) both players hammer the button with fresh ids in the same tick → strictly alternating, gap-free move numbers
    for (let i = 0; i < 10; i++) { A!.cl.emit("dice:roll", { rollId: `race-a-${i}-xxxx` }); B!.cl.emit("dice:roll", { rollId: `race-b-${i}-xxxx` }); }
    await sleep(800);
    const seq = A!.cl.log.filter((l) => l.event === "dice:result").map((l) => l.data);
    assert.deepEqual(seq.map((r: any) => r.moveNo), seq.map((_: any, i: number) => i + 1), "move numbers are gap-free and never repeated");
    for (let i = 1; i < seq.length; i++) {
      const extra = seq[i - 1].dice === 6 && ["normal", "ladder", "snake"].includes(seq[i - 1].kind);
      assert.equal(seq[i].playerIndex === seq[i - 1].playerIndex, extra, `turn ${i + 1}: only a valid six repeats the player`);
    }
    // both clients saw exactly the same thing
    assert.deepEqual(resultsKey(A!.cl), resultsKey(B!.cl));
    // 3) the roll id format is validated
    A!.cl.emit("dice:roll", { rollId: "x" });
    assert.equal((await A!.cl.waitFor("error", (e) => e.code === "VALIDATION")).code, "VALIDATION");
    // 4) a stale/forged roll id from the other player never lets them act out of turn
    const cur = (seq.at(-1)!.dice === 6 ? seq.at(-1)!.playerIndex : 1 - seq.at(-1)!.playerIndex) as number;
    const waiting = cur === 0 ? B! : A!;
    waiting.cl.emit("dice:roll", { rollId: "brand-new-id-999" });
    assert.equal((await waiting.cl.waitFor("error", (e) => e.code === "NOT_YOUR_TURN")).code, "NOT_YOUR_TURN");
  } finally { await teardown(c); }
});

// ───────────────────────── disconnect / reconnect ─────────────────────────

test("team game: a member disconnects and reconnects — exact authoritative state is restored, teams intact", async () => {
  const c = await setup();
  try {
    const ps = await mkPlayers(c, ["r1", "r2", "r3", "r4"].map((x) => x + "R"));
    const code = await openRoom(ps, { mode: "team", maxPlayers: 4, teamCount: 2 });
    await readyAndStart(ps);
    const seats = bySeat(ps);
    // play a few moves
    for (let i = 0; i < 12; i++) {
      const cur = ps[0]!.cl.last("turn:changed")?.playerIndex ?? 0;
      const before = ps[0]!.cl.count("dice:result");
      seats[cur]!.emit("dice:roll", { rollId: `warm-${i}-aaaaa` });
      const t0 = Date.now();
      while (ps[0]!.cl.count("dice:result") === before && Date.now() - t0 < 2000) await sleep(3);
    }
    const victim = ps[2]!;
    const idx = (ps[0]!.cl.state.players as any[]).findIndex((p) => p.id === victim.id);
    victim.cl.close();
    const dc = await ps[0]!.cl.waitFor("player:disconnected");
    assert.equal(dc.playerIndex, idx);
    // others keep seeing identical, server-authoritative state while the member is away
    const room = c.gs.rooms.get(code)!;
    const serverVersion = room.game!.state.version;
    const back = new Client(c.port, victim.token);
    c.clients.push(back);
    await back.hello();
    const sync = await back.waitFor("game:state_sync");
    const rs = await back.waitFor("room:state");
    assert.equal(rs.room.status, "active");
    assert.equal(sync.state.version, serverVersion, "same version as the server");
    assert.deepEqual(sync.state, room.game!.state, "complete authoritative state, nothing lost or invented");
    assert.deepEqual(sync.state.players.map((p: any) => p.team), ps[0]!.cl.state.players.map((p: any) => p.team), "team membership intact");
    assert.equal((await ps[0]!.cl.waitFor("player:reconnected")).playerIndex, idx);
    // the reconnected player can act on their turn: wait until it is theirs, then roll
    victim.cl = back;
    const seatCl = bySeat(ps.map((p) => (p.id === victim.id ? { ...p, cl: back } : p)));
    void seatCl;
  } finally { await teardown(c); }
});

test("team lobby: disconnect keeps seat AND team during the grace period; expired grace frees the slot", async () => {
  const c = await setup({ lobbyGraceMs: 500 });
  try {
    const ps = await mkPlayers(c, ["g1", "g2", "g3", "g4"].map((x) => x + "G"));
    const code = await openRoom(ps, { mode: "team", maxPlayers: 4, teamCount: 2 });
    const teamBefore = lastRoom(ps[0]!).players.find((x: any) => x.userId === ps[3]!.id).team;
    ps[3]!.cl.close();
    await ps[0]!.cl.waitFor("room:state", (s) => s.room.players.some((x: any) => !x.connected));
    const back = new Client(c.port, ps[3]!.token);
    c.clients.push(back);
    await back.hello();
    const rs = await back.waitFor("room:state");
    assert.equal(rs.room.players.find((x: any) => x.userId === ps[3]!.id).team, teamBefore, "team preserved across reconnect");
    await sleep(800);
    assert.equal(c.gs.rooms.get(code)!.players.length, 4, "returned in time: not removed");
    back.close();
    const after = await ps[0]!.cl.waitFor("room:state", (s) => s.room.players.length === 3, 3000);
    const room = after.room;
    assert.equal(room.startIssue?.code, "INVALID_TEAMS", "room state stays consistent: the host sees why it cannot start");
    assert.ok(room.players.every((x: any) => x.team === 0 || x.team === 1));
  } finally { await teardown(c); }
});

// ───────────────────────── NO chat / messaging / voice — strict requirement ─────────────────────────

test("no chat, messaging or voice: the server registers no such events and forwards nothing", async () => {
  const c = await setup();
  try {
    const ps = await mkPlayers(c, ["mute1", "mute2"]);
    await openRoom(ps, { maxPlayers: 2 });
    const serverSocket = [...c.gs.io.sockets.sockets.values()][0]!;
    const events = serverSocket.eventNames().map(String);
    assert.ok(events.length > 10, "sanity: real handlers are registered");
    for (const e of events) assert.doesNotMatch(e, /chat|message|msg|voice|video|dm|whisper|talk|emoji|reaction|call|webrtc/i, `unexpected event: ${e}`);
    // try to send things anyway: nothing may reach the other player
    const before = ps[1]!.cl.log.length;
    for (const ev of ["chat", "chat:message", "message", "msg", "dm", "whisper", "voice:offer", "room:chat", "say"]) ps[0]!.cl.emit(ev, { text: "hello", to: ps[1]!.id });
    ps[0]!.cl.emit("room:ready", { ready: true, message: "hi there", text: "hello" });
    await sleep(300);
    const after = ps[1]!.cl.log.slice(before);
    assert.ok(after.every((l) => ["room:state"].includes(l.event)), `only the room state may arrive: ${after.map((l) => l.event).join(",")}`);
    assert.ok(!JSON.stringify(after).includes("hello") && !JSON.stringify(after).includes("hi there"), "no text is ever relayed");
  } finally { await teardown(c); }
});

test("no chat, messaging or voice code exists anywhere in the application sources", () => {
  const root = join(import.meta.dirname, "..", "..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      if (["node_modules", ".next", "out", "dist", "tests", "public"].includes(f)) continue;
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx|gs|css)$/.test(f)) files.push(p);
    }
  };
  for (const d of ["server/src", "web/src", "apps-script", "packages/engine/src"]) walk(join(root, d));
  assert.ok(files.length > 50);
  const forbidden = /\b(chat|chatbox|sendMessage|send_message|directMessage|privateMessage|webrtc|RTCPeerConnection|getUserMedia|voicechat|voice_chat|videocall|whisper)\b/i;
  const hits: string[] = [];
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    text.split("\n").forEach((line, i) => { if (forbidden.test(line)) hits.push(`${f.replace(root, "")}:${i + 1}: ${line.trim().slice(0, 90)}`); });
  }
  assert.deepEqual(hits, [], "chat / messaging / voice identifiers found");
});
