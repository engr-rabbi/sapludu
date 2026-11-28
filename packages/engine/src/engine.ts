/**
 * Sapludu — pure, deterministic game engine.
 *
 * TRADITIONAL RULES (default for every new game — see RuleSet in types.ts)
 *  1. Every token starts OUTSIDE the board (position 0). Only a roll of 1 brings it onto square 1;
 *     rolling 2–6 leaves it outside and the turn passes.
 *  2. A token on the board moves exactly the rolled number of squares. Exact roll needed to finish on 100;
 *     overshooting leaves the token where it is. Ladders move up, snakes move down, resolved once.
 *  3. A six gives the same player another roll — but only after a VALID move (a six that is blocked because
 *     the token is still outside, or that overshoots 100, passes the turn).
 *  4. Three consecutive sixes: the third roll is cancelled entirely (no movement, no extra turn) and the turn passes.
 *     The streak resets on any non-six and whenever the turn passes.
 *
 * TEAM MATCHES (4 or 6 players, equal teams of 2 or 3; turn order interleaves the teams):
 *  - every player still moves ONLY their own token; team membership never creates extra or skipped turns.
 *  - teamWin "first": the first member to reach 100 wins the match for the whole team.
 *  - teamWin "all":  a team wins when every member has reached 100; a finished member is skipped in the rotation.
 *
 * Randomness is fully separated: applyRoll() receives the dice value; callers own the RNG
 * (crypto.randomInt online, Math.random locally). The engine itself never generates numbers, which makes every
 * transition reproducible and testable with predetermined dice.
 */

import { buildJumpMap, WINNING_SQUARE } from "./board";
import {
  CLASSIC_RULES,
  MAX_PLAYERS,
  MIN_PLAYERS,
  TRADITIONAL_RULES,
  type BoardConfig,
  type GameEvent,
  type GameMode,
  type GameState,
  type MoveKind,
  type PlayerState,
  type RollOutcome,
  type RuleSet,
  type TeamWinRule,
} from "./types";

export class EngineError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// ───────────────────────── team setup ─────────────────────────

export interface TeamSetupIssue {
  code: "TEAM_COUNT" | "PLAYER_COUNT" | "UNASSIGNED" | "UNEVEN_TEAMS" | "TEAM_TOO_SMALL" | "EMPTY_TEAM";
  message: string;
}

/** Valid team layouts: 2×2 (4 players), 2×3 (6 players), 3×2 (6 players). */
export function validateTeamSetup(teamOf: (number | null | undefined)[], teamCount: number): TeamSetupIssue | null {
  const n = teamOf.length;
  if (teamCount !== 2 && teamCount !== 3) return { code: "TEAM_COUNT", message: "Team matches use 2 or 3 teams" };
  if (n < 4 || n > MAX_PLAYERS) return { code: "PLAYER_COUNT", message: "Team matches need 4 or 6 players" };
  if (n % teamCount !== 0) {
    return { code: "UNEVEN_TEAMS", message: `${n} players cannot be split into ${teamCount} equal teams` };
  }
  const size = n / teamCount;
  if (size < 2) return { code: "TEAM_TOO_SMALL", message: "Each team needs at least 2 players" };
  const counts = new Array<number>(teamCount).fill(0);
  for (const t of teamOf) {
    if (t === null || t === undefined || !Number.isInteger(t) || t < 0 || t >= teamCount) {
      return { code: "UNASSIGNED", message: "Every player must be assigned to a team" };
    }
    counts[t]++;
  }
  if (counts.some((c) => c === 0)) return { code: "EMPTY_TEAM", message: "Every team needs at least one player" };
  if (counts.some((c) => c !== size)) {
    return { code: "UNEVEN_TEAMS", message: `Teams must be equal: ${teamCount} teams of ${size}` };
  }
  return null;
}

/** Turn order for team matches: teams alternate (A1 B1 C1 A2 B2 C2 …) so nobody plays twice in a row. */
export function interleaveByTeam<T extends { team?: number | null }>(players: T[], teamCount: number): T[] {
  const buckets: T[][] = Array.from({ length: teamCount }, () => []);
  for (const p of players) buckets[p.team ?? 0]!.push(p);
  const out: T[] = [];
  const longest = Math.max(...buckets.map((b) => b.length));
  for (let i = 0; i < longest; i++) for (const b of buckets) if (b[i]) out.push(b[i]!);
  return out;
}

// ───────────────────────── creation ─────────────────────────

export interface CreateGameOptions {
  id: string;
  players: Omit<PlayerState, "position">[];
  board?: BoardConfig;
  /** defaults to TRADITIONAL_RULES; pass CLASSIC_RULES for the legacy "everyone starts on square 1" game */
  rules?: RuleSet;
  mode?: GameMode;
  teamCount?: number;
  teamWin?: TeamWinRule;
}

export function createGame(opts: CreateGameOptions): GameState {
  if (opts.players.length < MIN_PLAYERS || opts.players.length > MAX_PLAYERS) {
    throw new EngineError("INVALID_PLAYER_COUNT", `Sapludu requires ${MIN_PLAYERS} to ${MAX_PLAYERS} players`);
  }
  const colors = opts.players.map((p) => p.color);
  if (new Set(colors).size !== colors.length) {
    throw new EngineError("DUPLICATE_COLORS", "Each player needs a distinct token color");
  }
  const mode: GameMode = opts.mode ?? "individual";
  const rules = opts.rules ?? TRADITIONAL_RULES;
  let teamCount = 0;
  if (mode === "team") {
    teamCount = opts.teamCount ?? 2;
    const issue = validateTeamSetup(opts.players.map((p) => p.team), teamCount);
    if (issue) throw new EngineError(issue.code, issue.message);
  }
  const startPos = rules.entryRoll === null ? 1 : 0;
  return {
    id: opts.id,
    players: opts.players.map((p) => ({
      ...p,
      position: startPos,
      team: mode === "team" ? (p.team ?? 0) : null,
      finished: false,
      finishRank: null,
    })),
    current: 0,
    status: "active",
    winnerIndex: null,
    winnerTeam: null,
    mode,
    teamCount,
    teamWin: opts.teamWin ?? "first",
    rules,
    sixStreak: 0,
    turnCount: 0,
    lastDice: null,
    board: opts.board ?? { snakes: [], ladders: [] },
    moves: [],
    version: 0,
  };
}

export function serializeGameState(state: GameState): string {
  return JSON.stringify(state);
}

export function restoreGameState(json: string): GameState {
  const parsed = JSON.parse(json) as GameState;
  if (!parsed || !Array.isArray(parsed.players) || typeof parsed.current !== "number") {
    throw new EngineError("CORRUPT_STATE", "Serialized game state is malformed");
  }
  return parsed;
}

// ───────────────────────── turn handling ─────────────────────────

/** Rules of a state; states created before rule sets existed behave like the classic game. */
export function rulesOf(state: GameState): RuleSet {
  return state.rules ?? CLASSIC_RULES;
}

/**
 * Validate whether `playerIndex` may roll right now.
 * Returns null when valid, otherwise a machine-readable rejection code.
 */
export function validateTurn(state: GameState, playerIndex: number): string | null {
  if (state.status !== "active") return "GAME_NOT_ACTIVE";
  if (playerIndex < 0 || playerIndex >= state.players.length) return "INVALID_PLAYER";
  if (state.current !== playerIndex) return "NOT_YOUR_TURN";
  return null;
}

/** Next player in rotation who still has a token to move (team "all" matches skip finished members). */
export function nextActiveIndex(players: PlayerState[], from: number): number {
  const n = players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (from + step) % n;
    if (!players[idx]!.finished) return idx;
  }
  return (from + 1) % n;
}

// ───────────────────────── the roll ─────────────────────────

/**
 * Apply one dice roll atomically.
 * The dice value MUST come from a trusted source (server crypto online, local RNG offline).
 */
export function applyRoll(prev: GameState, playerIndex: number, dice: number): RollOutcome {
  const invalid = validateTurn(prev, playerIndex);
  if (invalid) throw new EngineError(invalid, `Roll rejected: ${invalid}`);
  if (!Number.isInteger(dice) || dice < 1 || dice > 6) {
    throw new EngineError("INVALID_DICE", "Dice value must be an integer 1..6");
  }

  const rules = rulesOf(prev);
  const events: GameEvent[] = [];
  const player = prev.players[playerIndex]!;
  const from = player.position;
  const streakBefore = prev.sixStreak ?? 0;

  let kind: MoveKind = "normal";
  let finalPos = from;
  let path: number[] = [];
  let validMove = false;

  const cancelled = rules.sixCancelAfter !== null && dice === 6 && streakBefore + 1 >= rules.sixCancelAfter;

  if (cancelled) {
    // Rule 4: the whole roll is void — token stays exactly where it was, no extra turn.
    kind = "cancelled";
  } else if (from === 0) {
    // Rule 1: the token is still outside; only the entry roll brings it onto square 1.
    if (rules.entryRoll !== null && dice === rules.entryRoll) {
      kind = "enter";
      finalPos = 1;
      path = [1];
      validMove = true;
    } else {
      kind = "blocked";
    }
  } else {
    const jumps = buildJumpMap(prev.board);
    const rawTarget = from + dice;
    if (rawTarget > WINNING_SQUARE) {
      kind = "overshoot";
      path = [from];
    } else {
      for (let s = from + 1; s <= rawTarget; s++) path.push(s); // exactly `dice` hops
      let pos = rawTarget;
      const jump = jumps.get(pos);
      if (jump !== undefined) {
        kind = jump > pos ? "ladder" : "snake";
        pos = jump;
        path.push(pos);
      }
      finalPos = pos;
      validMove = true;
    }
  }

  const record = {
    playerIndex,
    playerName: player.name,
    dice,
    fromPos: from,
    toPos: finalPos,
    kind,
    at: prev.turnCount + 1,
  };

  let players = prev.players.map((p, i) => (i === playerIndex ? { ...p, position: finalPos } : p));
  const base: GameState = {
    ...prev,
    players,
    lastDice: dice,
    turnCount: prev.turnCount + 1,
    moves: [...prev.moves, record],
    version: prev.version + 1,
  };

  // events describing what happened to the token
  if (kind === "blocked") {
    events.push({ type: "blocked", playerIndex, dice, needed: rules.entryRoll ?? 1 });
  } else if (kind === "cancelled") {
    events.push({ type: "tripleSix", playerIndex, dice, position: from });
  } else {
    events.push({ type: "move", playerIndex, dice, from, to: finalPos, path, kind });
  }

  // ── did the token finish? ──
  if (validMove && finalPos === WINNING_SQUARE) {
    return finishMove(base, playerIndex, events);
  }

  // ── six = another roll (only after a valid move, unless the rule set says otherwise) ──
  const grantsExtra = dice === 6 && !cancelled && (!rules.extraTurnNeedsMove || validMove);
  if (grantsExtra) {
    const streak = streakBefore + 1;
    events.push({ type: "extraTurn", playerIndex, dice, sixStreak: streak });
    return { next: { ...base, sixStreak: streak }, events }; // current stays
  }

  // ── turn passes ──
  const nextIdx = nextActiveIndex(base.players, playerIndex);
  const reason: "no-six" | "blocked" | "three-sixes" | "overshoot" =
    kind === "cancelled" ? "three-sixes" : kind === "blocked" ? "blocked" : kind === "overshoot" && dice === 6 ? "overshoot" : "no-six";
  events.push({ type: "turnSwitch", playerIndex: nextIdx, reason });
  return { next: { ...base, current: nextIdx, sixStreak: 0 }, events };
}

/** A token reached square 100: decide whether the game ends (individual win / team win) or play continues. */
function finishMove(base: GameState, playerIndex: number, events: GameEvent[]): RollOutcome {
  const mode = base.mode ?? "individual";
  if (mode === "individual") {
    events.push({ type: "win", playerIndex });
    events.push({ type: "turnSwitch", playerIndex, reason: "win" });
    return {
      next: { ...base, status: "completed", winnerIndex: playerIndex, sixStreak: 0, version: base.version + 1 },
      events,
    };
  }

  const finishedSoFar = base.players.filter((p) => p.finished).length;
  const rank = finishedSoFar + 1;
  const players = base.players.map((p, i) => (i === playerIndex ? { ...p, finished: true, finishRank: rank } : p));
  const team = players[playerIndex]!.team ?? 0;
  events.push({ type: "finish", playerIndex, rank });

  const teamDone =
    (base.teamWin ?? "first") === "first" || players.filter((p) => p.team === team).every((p) => p.finished);
  if (teamDone) {
    events.push({ type: "win", playerIndex });
    events.push({ type: "teamWin", team, byPlayer: playerIndex });
    events.push({ type: "turnSwitch", playerIndex, reason: "win" });
    return {
      next: {
        ...base,
        players,
        status: "completed",
        winnerIndex: playerIndex,
        winnerTeam: team,
        sixStreak: 0,
        version: base.version + 1,
      },
      events,
    };
  }

  // the team is not done yet: this member is finished, play moves on without them
  const nextIdx = nextActiveIndex(players, playerIndex);
  events.push({ type: "turnSwitch", playerIndex: nextIdx, reason: "no-six" });
  return { next: { ...base, players, current: nextIdx, sixStreak: 0 }, events };
}

/** Convenience used by tests/tools: run a full match with a predetermined dice sequence (deterministic simulation). */
export function simulateMatch(
  state: GameState,
  diceSequence: number[]
): { state: GameState; events: GameEvent[][]; rolls: number } {
  let cur = state;
  const allEvents: GameEvent[][] = [];
  let i = 0;
  while (cur.status === "active" && i < diceSequence.length) {
    const outcome = applyRoll(cur, cur.current, diceSequence[i]!);
    cur = outcome.next;
    allEvents.push(outcome.events);
    i++;
  }
  return { state: cur, events: allEvents, rolls: i };
}

// ───────────────────────── standings ─────────────────────────

export interface TeamStanding {
  team: number;
  members: number[]; // player indexes
  /** sum of member squares (0..100 each) */
  score: number;
  /** score as a percentage of the maximum (members × 100) */
  progress: number;
  finished: number;
  rank: number;
  won: boolean;
}

/** Team scoreboard: finished members first, then total squares. The winning team (if any) is always rank 1. */
export function getTeamStandings(state: GameState): TeamStanding[] {
  if ((state.mode ?? "individual") !== "team") return [];
  const count = state.teamCount ?? 0;
  const rows: TeamStanding[] = [];
  for (let t = 0; t < count; t++) {
    const members = state.players.map((p, i) => ({ p, i })).filter((x) => x.p.team === t);
    const score = members.reduce((a, x) => a + x.p.position, 0);
    rows.push({
      team: t,
      members: members.map((x) => x.i),
      score,
      progress: members.length ? Math.round((score / (members.length * WINNING_SQUARE)) * 1000) / 10 : 0,
      finished: members.filter((x) => x.p.finished).length,
      rank: 0,
      won: state.winnerTeam === t,
    });
  }
  rows.sort((a, b) => Number(b.won) - Number(a.won) || b.finished - a.finished || b.score - a.score || a.team - b.team);
  rows.forEach((r, i) => (r.rank = i + 1));
  return rows;
}

/** Final placements per player. Individual: winner first, then furthest square. Team: every member shares the team rank. */
export function getPlayerPlacements(state: GameState): { playerIndex: number; name: string; position: number; placement: number }[] {
  if ((state.mode ?? "individual") === "team") {
    const rankOf = new Map(getTeamStandings(state).map((s) => [s.team, s.rank]));
    return state.players
      .map((p, i) => ({ playerIndex: i, name: p.name, position: p.position, placement: rankOf.get(p.team ?? 0) ?? 1 }))
      .sort((a, b) => a.placement - b.placement || b.position - a.position);
  }
  return [...state.players]
    .map((p, i) => ({ playerIndex: i, name: p.name, position: p.position }))
    .sort((a, b) => (b.playerIndex === state.winnerIndex ? 1000 : b.position) - (a.playerIndex === state.winnerIndex ? 1000 : a.position))
    .map((p, rank) => ({ ...p, placement: rank + 1 }));
}

/** Kept for compatibility with existing callers. */
export function getPlacements(state: GameState) {
  return [...state.players].map((p, i) => ({ playerIndex: i, name: p.name, position: p.position })).sort((a, b) => b.position - a.position);
}

// ───────────────────────── forfeit ─────────────────────────

/**
 * A player leaves (or stays offline too long) mid-game: the match ends immediately.
 * The leaver's side loses; the winner is the furthest remaining player (individual) or team (team match),
 * preferring participants who are still connected.
 */
export function completeByForfeit(state: GameState, forfeiter: number, connected: boolean[] = []): GameState {
  const mode = state.mode ?? "individual";
  const isUp = (i: number) => connected[i] !== false;
  if (mode === "team") {
    const lostTeam = state.players[forfeiter]!.team ?? 0;
    const candidates = getTeamStandings({ ...state, winnerTeam: null }).filter((s) => s.team !== lostTeam);
    const withPeople = candidates.filter((s) => s.members.some(isUp));
    const pick = (withPeople.length ? withPeople : candidates)[0];
    const team = pick?.team ?? 0;
    const lead = pick ? [...pick.members].sort((a, b) => state.players[b]!.position - state.players[a]!.position)[0]! : 0;
    return { ...state, status: "completed", winnerTeam: team, winnerIndex: lead, version: state.version + 1 };
  }
  const others = state.players.map((p, i) => ({ i, pos: p.position })).filter((x) => x.i !== forfeiter);
  const pool = others.filter((x) => isUp(x.i)).length ? others.filter((x) => isUp(x.i)) : others;
  pool.sort((a, b) => b.pos - a.pos || a.i - b.i);
  return { ...state, status: "completed", winnerIndex: pool[0]?.i ?? forfeiter, version: state.version + 1 };
}
