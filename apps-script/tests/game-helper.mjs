import { applyRoll, createGame, getPlayerPlacements, interleaveByTeam } from '../../packages/engine/src/engine.ts';
import { DEFAULT_BOARD } from '../../packages/engine/src/board.ts';
import { TOKEN_COLOR_LIST } from '../../packages/engine/src/types.ts';

/**
 * Plays a full game with the REAL shared engine (traditional rules) and a seeded dice sequence; returns
 * backend-shaped data.  Options: players (2–6), seed, stopAfter (max moves), team: { teams: 2|3, win: 'first'|'all' }.
 */
export function playGame({ players = 2, seed = 1, maxTurns = 20000, stopAfter = Infinity, team = null, forceDice = null } = {}) {
  let s = seed >>> 0;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  const raw = Array.from({ length: players }, (_, i) => ({ id: 'p' + i, name: 'P' + i, color: TOKEN_COLOR_LIST[i], isAI: false, team: team ? i % team.teams : null }));
  const seats = team ? interleaveByTeam(raw, team.teams) : raw;
  let state = createGame({
    id: 'T', players: seats, board: DEFAULT_BOARD,
    ...(team ? { mode: 'team', teamCount: team.teams, teamWin: team.win ?? 'first' } : {}),
  });
  let n = 0;
  while (state.status === 'active' && n < maxTurns && state.moves.length < stopAfter) {
    const seat = state.current;
    const dice = forceDice ? forceDice(n, state) : 1 + Math.floor(rnd() * 6);
    state = applyRoll(state, seat, dice).next;
    n++;
  }
  const moves = state.moves.map((m) => ({ seat: m.playerIndex, dice: m.dice, fromPos: m.fromPos, toPos: m.toPos, kind: m.kind }));
  return {
    state, moves,
    winnerSeat: state.winnerIndex ?? -1,
    winnerTeam: state.winnerTeam ?? -1,
    positions: state.players.map((p) => p.position),
    colors: state.players.map((p) => p.color),
    teamOf: state.players.map((p) => (p.team ?? -1)),
    mode: team ? 'team' : 'individual',
    teamCount: team ? team.teams : 0,
    teamWin: team ? (team.win ?? 'first') : '',
    placements: getPlayerPlacements(state),
  };
}

/** Builds the payload of server.recordGame from a played game (seat i is registered as playerIds[i]). */
export function recordPayload(g, playerIds, extra = {}) {
  const placeOf = {};
  g.placements.forEach((p) => { placeOf[p.playerIndex] = p.placement; });
  const winnerSeat = g.winnerSeat;
  return {
    gameId: 'game-' + Math.random().toString(36).slice(2, 10),
    roomCode: 'ABC234',
    forfeited: false,
    mode: g.mode, teamCount: g.teamCount, teamWin: g.teamWin, winnerTeam: g.winnerTeam,
    winnerSeat,
    players: g.positions.map((pos, seat) => ({
      seat, playerId: playerIds[seat] ?? '', name: 'P' + seat, color: g.colors[seat], team: g.teamOf[seat] ?? undefined,
      finalPosition: pos, placement: placeOf[seat],
    })),
    moves: JSON.parse(JSON.stringify(g.moves)),
    ...extra,
  };
}
