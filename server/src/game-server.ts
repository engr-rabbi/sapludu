/**
 * SAPLUDU real-time game server (Socket.IO).
 *
 * The server is the single authority for online games:
 *   - identities come from Google Apps Script (session token → verified player), never from the browser
 *   - dice come from crypto.randomInt, every move goes through the shared pure engine
 *   - clients only send intents (roll, ready, join…); they can never submit a result
 *   - finished games are persisted to Google Sheets (via Apps Script) asynchronously with retries, so a slow
 *     Apps Script never delays the winner announcement
 *
 * Active rooms live in memory (single instance). Sheets is the durable store for users, games and ratings.
 */
import { createServer, type Server as HttpServer } from "node:http";
import { randomBytes, randomInt, createHash } from "node:crypto";
import { Server as IOServer, type Socket } from "socket.io";
import {
  applyRoll, completeByForfeit, createGame, EngineError, getPlayerPlacements, getTeamStandings, interleaveByTeam, validateTeamSetup,
} from "@sapludu/engine/engine";
import { DEFAULT_BOARD } from "@sapludu/engine/board";
import { MAX_PLAYERS, TOKEN_COLOR_LIST, type GameMode, type GameState, type TeamWinRule, type TokenColor } from "@sapludu/engine/types";
import type { ServerConfig } from "./config.ts";
import { GasError, ResultQueue, type GasClient, type RecordGamePayload, type VerifiedUser } from "./gas.ts";

const COLORS: TokenColor[] = TOKEN_COLOR_LIST;
/** 6-char room codes without confusing characters (no I, L, O, 0, 1). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MM_START_DELAY_MS = 1200;
const MAX_NAME_LEN = 60;

type Timer = ReturnType<typeof setTimeout>;

interface Session {
  playerId: string;
  displayName: string;
  picture: string;
  role: string;
  socketId: string;
  roomCode: string | null;
  mmQueued: boolean;
  rating: number;
  /** token bucket */
  tokens: number;
  tokensAt: number;
  lastRollAt: number;
  inviteTimes?: number[];
}

interface RoomPlayer {
  playerId: string;
  displayName: string;
  picture: string;
  color: TokenColor;
  ready: boolean;
  connected: boolean;
  /** team matches: 0-based team index, null = not on a team yet */
  team: number | null;
  rating: number;
}

type Visibility = "private" | "public";

interface RoomConfig {
  maxPlayers: number;
  mode: GameMode;
  teamCount: number; // 0 for individual rooms
  teamWin: TeamWinRule;
  visibility: Visibility;
}

interface Room extends RoomConfig {
  code: string;
  hostId: string;
  status: "lobby" | "active" | "completed";
  players: RoomPlayer[];
  autoReady: boolean;
  /** rollIds already accepted (idempotency) */
  game: { id: string; state: GameState; turnTimer: Timer | null; startedAt: number; rollIds: string[] } | null;
  matchReported: boolean;
  timers: Map<string, Timer>; // playerId → disconnect / lobby-grace timer
  deleteTimer: Timer | null;
}

interface CompletedResult {
  playerIndex: number;
  name: string;
  userId: string | null;
  placement: number;
  position: number;
  team: number | null;
  finished: boolean;
  ratingBefore: number | null;
  ratingAfter: number | null;
}

export interface GameServer {
  io: IOServer;
  http: HttpServer;
  queue: ResultQueue;
  rooms: Map<string, Room>;
  listen(): Promise<number>;
  close(): Promise<void>;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
const isColor = (v: unknown): v is TokenColor => typeof v === "string" && (COLORS as string[]).includes(v);

/** Test seam only: production always uses crypto randomness. */
export interface ServerDeps {
  rollDice?: () => number;
}

export function createGameServer(cfg: ServerConfig, gas: GasClient, logger: (m: string) => void = console.log, deps: ServerDeps = {}): GameServer {
  const log = (m: string) => logger(m);

  const sessions = new Map<string, Session>(); // socketId → Session
  const byPlayer = new Map<string, string>(); // playerId → socketId
  const playerRoom = new Map<string, string>(); // playerId → room code (survives reconnects)
  const rooms = new Map<string, Room>();
  const mmQueue: string[] = []; // playerIds
  const verifyCache = new Map<string, { user: VerifiedUser; until: number }>();

  const queue = new ResultQueue(gas, { file: cfg.pendingFile, log });
  const http = createServer((req, res) => {
    if (req.url === "/health" || req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: true, service: "sapludu-game-server", rooms: rooms.size, players: sessions.size, pendingJobs: queue.size }));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("sapludu-game-server");
  });

  const io = new IOServer(http, {
    cors: { origin: cfg.corsOrigins.length ? cfg.corsOrigins : false, methods: ["GET", "POST"] },
    pingTimeout: 30_000,
    pingInterval: 20_000,
    maxHttpBufferSize: 16_384,
  });

  // ───────────── utilities ─────────────

  function newCode(): string {
    for (let i = 0; i < 64; i++) {
      let c = "";
      for (let k = 0; k < 6; k++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(c)) return c;
    }
    return randomBytes(3).toString("hex").toUpperCase();
  }

  const fail = (socket: Socket, code: string, message: string): void => void socket.emit("error", { code, message });

  function requireSession(socket: Socket): Session | null {
    const s = sessions.get(socket.id);
    if (!s) {
      fail(socket, "NO_SESSION", "Sign in first (hello)");
      return null;
    }
    return s;
  }

  const socketOf = (playerId: string): Socket | undefined => {
    const id = byPlayer.get(playerId);
    return id ? io.sockets.sockets.get(id) : undefined;
  };

  const roomOf = (s: Session): Room | null => (s.roomCode ? (rooms.get(s.roomCode) ?? null) : null);
  const indexIn = (room: Room, playerId: string) => room.players.findIndex((p) => p.playerId === playerId);
  const freeColor = (room: Room): TokenColor => {
    const taken = new Set(room.players.map((p) => p.color));
    return COLORS.find((c) => !taken.has(c)) ?? "red";
  };

  // ───────────── team helpers ─────────────

  /** how many players one team may hold (rooms are sized so that capacity × teams = maxPlayers) */
  const teamCap = (room: Room) => (room.mode === "team" ? Math.floor(room.maxPlayers / room.teamCount) : 0);
  const teamMembers = (room: Room, team: number) => room.players.filter((p) => p.team === team);

  /** Why the match cannot start yet (player count / team layout), or null. Single source of truth for server and UI. */
  function startIssue(room: Room): { code: string; message: string } | null {
    if (room.players.length < 2) return { code: "NOT_ENOUGH_PLAYERS", message: "Need at least 2 players to start" };
    if (room.mode === "team") {
      const issue = validateTeamSetup(room.players.map((p) => p.team), room.teamCount);
      if (issue) return { code: "INVALID_TEAMS", message: issue.message };
    }
    return null;
  }

  /** The team a new player should join: their invited team if it has room, otherwise the emptiest team. */
  function pickTeamFor(room: Room, preferred: number | null): number | null {
    const cap = teamCap(room);
    if (preferred !== null && preferred >= 0 && preferred < room.teamCount && teamMembers(room, preferred).length < cap) return preferred;
    let best: number | null = null;
    for (let t = 0; t < room.teamCount; t++) {
      const size = teamMembers(room, t).length;
      if (size >= cap) continue;
      if (best === null || size < teamMembers(room, best).length) best = t;
    }
    return best;
  }

  /** Automatic balancing: equal head-counts first, then even total rating (strongest players placed first). */
  function balanceTeams(room: Room) {
    const sizes = new Array<number>(room.teamCount).fill(0);
    const sums = new Array<number>(room.teamCount).fill(0);
    const cap = teamCap(room);
    const order = [...room.players].sort((a, b) => b.rating - a.rating || a.playerId.localeCompare(b.playerId));
    for (const p of order) {
      let best = -1;
      for (let t = 0; t < room.teamCount; t++) {
        if (sizes[t]! >= cap) continue;
        if (best < 0 || sizes[t]! < sizes[best]! || (sizes[t] === sizes[best] && sums[t]! < sums[best]!)) best = t;
      }
      p.team = best < 0 ? null : best;
      if (best >= 0) {
        sizes[best]!++;
        sums[best]! += p.rating;
      }
    }
  }

  function roomPayload(room: Room) {
    const issue = room.status === "lobby" ? startIssue(room) : null;
    return {
      room: {
        code: room.code,
        maxPlayers: room.maxPlayers,
        status: room.status,
        mode: room.mode,
        teamCount: room.teamCount,
        teamWin: room.teamWin,
        visibility: room.visibility,
        teamCap: teamCap(room),
        startIssue: issue,
        players: room.players.map((p) => ({
          sessionId: p.playerId,
          userId: p.playerId,
          displayName: p.displayName,
          picture: p.picture,
          color: p.color,
          ready: p.ready,
          connected: p.connected,
          isHost: p.playerId === room.hostId,
          team: p.team,
        })),
      },
    };
  }
  const emitRoom = (room: Room) => {
    io.to(room.code).emit("room:state", roomPayload(room));
    scheduleLobby();
  };

  // ───────────── lobby overview (public rooms + who is online) ─────────────
  // Read-only information shown on the Online screen. Players can never send each other text, voice or any other
  // free-form communication — the only things that travel between players are game actions and their results.

  const lobbySubs = new Set<string>(); // socket ids viewing the Online screen
  let lobbyTimer: ReturnType<typeof setTimeout> | null = null;

  function lobbySnapshot() {
    const roomsOut = [...rooms.values()]
      .filter((r) => r.status === "lobby" && r.visibility === "public")
      .map((r) => {
        const host = r.players.find((p) => p.playerId === r.hostId);
        return {
          code: r.code, hostName: host?.displayName ?? "?", hostPicture: host?.picture ?? "", players: r.players.length, maxPlayers: r.maxPlayers,
          mode: r.mode, teamCount: r.teamCount, teamWin: r.teamWin, full: r.players.length >= r.maxPlayers,
        };
      })
      .slice(0, 50);
    const online = [...sessions.values()].slice(0, 200).map((s) => {
      const room = s.roomCode ? rooms.get(s.roomCode) : undefined;
      const state = room ? (room.status === "active" ? "playing" : "lobby") : s.mmQueued ? "searching" : "idle";
      return { id: s.playerId, name: s.displayName, picture: s.picture, state };
    });
    return { rooms: roomsOut, online, onlineCount: sessions.size };
  }

  function broadcastLobby() {
    if (lobbySubs.size === 0) return;
    const snap = lobbySnapshot();
    for (const id of lobbySubs) io.sockets.sockets.get(id)?.emit("lobby:overview", snap);
  }

  function scheduleLobby() {
    if (lobbyTimer || lobbySubs.size === 0) return;
    lobbyTimer = setTimeout(() => {
      lobbyTimer = null;
      broadcastLobby();
    }, 250);
  }

  function clearTimers(room: Room) {
    stopTurnTimer(room);
    for (const t of room.timers.values()) clearTimeout(t);
    room.timers.clear();
  }

  function deleteRoom(room: Room, reason: string) {
    if (room.deleteTimer) clearTimeout(room.deleteTimer);
    clearTimers(room);
    for (const p of room.players) if (playerRoom.get(p.playerId) === room.code) playerRoom.delete(p.playerId);
    rooms.delete(room.code);
    scheduleLobby();
    log(`[room] ${room.code} deleted (${reason})`);
  }

  // ───────────── turns & dice ─────────────

  function stopTurnTimer(room: Room) {
    if (room.game?.turnTimer) {
      clearTimeout(room.game.turnTimer);
      room.game.turnTimer = null;
    }
  }
  function startTurnTimer(room: Room) {
    stopTurnTimer(room);
    if (room.status !== "active" || !room.game) return;
    room.game.turnTimer = setTimeout(() => onTurnTimeout(room), cfg.turnTimeMs);
  }
  function onTurnTimeout(room: Room) {
    if (room.game) room.game.turnTimer = null;
    if (room.status !== "active" || !room.game) return;
    const idx = room.game.state.current;
    io.to(room.code).emit("turn:timeout", { playerIndex: idx });
    performRoll(room, idx, null);
  }

  /** Used by `dice:roll` and the turn-timeout auto roll. Synchronous ⇒ duplicate rolls are impossible. */
  function performRoll(room: Room, playerIndex: number, sender: Socket | null, rollId: string | null = null) {
    if (!room.game || room.status !== "active") return;
    const dice = deps.rollDice ? deps.rollDice() : randomInt(1, 7); // the ONLY source of randomness for online games (crypto unless a test injects one)
    try {
      const prevState = room.game.state;
      const outcome = applyRoll(prevState, playerIndex, dice);
      const record = outcome.next.moves[outcome.next.moves.length - 1]!;
      const move = outcome.events.find((e) => e.type === "move");
      const extra = outcome.events.find((e) => e.type === "extraTurn");
      const moveNo = outcome.next.turnCount;
      const playerName = prevState.players[playerIndex]?.name ?? `P${playerIndex}`;
      io.to(room.code).emit("dice:result", {
        playerIndex, dice, moveNo, rollId, kind: record.kind, sixStreak: outcome.next.sixStreak ?? 0, position: record.toPos,
      });
      if (move && move.type === "move") {
        io.to(room.code).emit("player:moved", {
          playerIndex: move.playerIndex,
          playerName,
          dice,
          from: move.from,
          to: move.to,
          path: move.path,
          kind: move.kind,
          version: outcome.next.version,
          moveNo,
        });
      }
      for (const ev of outcome.events) {
        if (ev.type === "blocked") io.to(room.code).emit("roll:blocked", { playerIndex, playerName, dice, needed: ev.needed, moveNo });
        if (ev.type === "tripleSix") io.to(room.code).emit("roll:cancelled", { playerIndex, playerName, dice, position: ev.position, moveNo });
        if (ev.type === "finish") io.to(room.code).emit("player:finished", { playerIndex, playerName, rank: ev.rank, team: outcome.next.players[playerIndex]?.team ?? null, moveNo });
      }
      room.game.state = outcome.next;

      if (outcome.next.status === "completed") {
        stopTurnTimer(room);
        completeMatch(room, false, null);
        return;
      }
      if (extra && extra.type === "extraTurn") {
        io.to(room.code).emit("turn:changed", { playerIndex, reason: "extra-turn", sixStreak: extra.sixStreak, moveNo });
      } else {
        const sw = outcome.events.find((e) => e.type === "turnSwitch");
        io.to(room.code).emit("turn:changed", {
          playerIndex: outcome.next.current,
          reason: sw && sw.type === "turnSwitch" ? sw.reason : "no-six",
          sixStreak: 0,
          moveNo,
        });
      }
      startTurnTimer(room);
    } catch (err) {
      const target = sender ?? io.to(room.code);
      if (err instanceof EngineError) target.emit("error", { code: err.code, message: err.message });
      else {
        log(`[game] ${room.code} roll crashed: ${String(err)}`);
        target.emit("error", { code: "INTERNAL", message: "Internal server error" });
      }
    }
  }

  function startGame(room: Room): boolean {
    if (room.status !== "lobby" || room.game) return false;
    const issue = startIssue(room);
    if (issue) {
      io.to(room.code).emit("error", issue);
      return false;
    }
    // team matches: seat the players so that teams alternate (A1 B1 C1 A2 …); the room order IS the engine's turn order
    if (room.mode === "team") room.players = interleaveByTeam(room.players, room.teamCount);
    let state: GameState;
    const gameId = "g-" + randomBytes(8).toString("hex");
    try {
      state = createGame({
        id: gameId,
        players: room.players.map((p) => ({
          id: p.playerId, name: p.displayName.slice(0, MAX_NAME_LEN), color: p.color, isAI: false, connected: true,
          team: room.mode === "team" ? p.team : null,
        })),
        board: DEFAULT_BOARD,
        mode: room.mode,
        teamCount: room.mode === "team" ? room.teamCount : undefined,
        teamWin: room.teamWin,
      });
    } catch (err) {
      io.to(room.code).emit("error", err instanceof EngineError ? { code: err.code, message: err.message } : { code: "INTERNAL", message: "Failed to start the game" });
      return false;
    }
    room.game = { id: gameId, state, turnTimer: null, startedAt: Date.now(), rollIds: [] };
    room.status = "active";
    emitRoom(room);
    io.to(room.code).emit("game:start", { state });
    startTurnTimer(room);
    queue.enqueue("gameStarted", gameId, {
      gameId,
      roomCode: room.code,
      players: room.players.map((p) => ({ playerId: p.playerId, name: p.displayName })),
    });
    log(`[game] ${room.code} started (${gameId}) ${room.mode}${room.mode === "team" ? `×${room.teamCount}/${room.teamWin}` : ""} — ${state.players.map((p) => `${p.name}(${p.color}${p.team !== null && p.team !== undefined ? `/T${p.team}` : ""})`).join(", ")}`);
    return true;
  }

  // ───────────── completion (win / forfeit) ─────────────

  function completeMatch(room: Room, forfeited: boolean, forfeiterIndex: number | null) {
    if (room.status === "completed" || room.matchReported) return; // idempotent
    const game = room.game;
    if (!game) return;
    clearTimers(room);
    room.status = "completed";
    room.matchReported = true;
    const n = game.state.players.length;

    // the engine decides the outcome (also for forfeits) — the server only supplies who is still connected
    const finalState = forfeited && forfeiterIndex !== null ? completeByForfeit(game.state, forfeiterIndex, room.players.map((p) => p.connected)) : game.state;
    game.state = finalState;
    const winnerIndex = finalState.winnerIndex ?? 0;
    const winnerTeam = finalState.mode === "team" ? (finalState.winnerTeam ?? null) : null;
    const standings = getTeamStandings(finalState);

    const placementOf = new Map<number, number>();
    for (const p of getPlayerPlacements(finalState)) placementOf.set(p.playerIndex, p.placement);
    if (forfeited && forfeiterIndex !== null) {
      // whoever quit finishes last, whatever square they were on
      if (finalState.mode === "team") {
        const lostTeam = finalState.players[forfeiterIndex]!.team ?? 0;
        const ranked = standings.filter((s) => s.team !== lostTeam).map((s) => s.team).concat(lostTeam);
        finalState.players.forEach((p, i) => placementOf.set(i, ranked.indexOf(p.team ?? 0) + 1));
      } else {
        const order = [...placementOf.entries()].sort((a, b) => a[1] - b[1]).map(([i]) => i).filter((i) => i !== forfeiterIndex).concat(forfeiterIndex);
        order.forEach((idx, rank) => placementOf.set(idx, rank + 1));
      }
    }

    const results: CompletedResult[] = finalState.players.map((p, i) => ({
      playerIndex: i,
      name: p.name,
      userId: room.players[i]?.playerId ?? null,
      placement: placementOf.get(i) ?? n,
      position: p.position,
      team: finalState.mode === "team" ? (p.team ?? 0) : null,
      finished: p.finished === true,
      ratingBefore: null,
      ratingAfter: null,
    }));

    // 1) tell everybody immediately — never wait for Google
    io.to(room.code).emit("game:completed", {
      state: finalState, results, winnerIndex, winnerTeam, teams: standings, mode: finalState.mode ?? "individual", forfeited,
    });
    log(`[match] ${room.code} completed — winner p${winnerIndex}${winnerTeam !== null ? ` (team ${winnerTeam})` : ""}${forfeited ? " (forfeit)" : ""}, ${finalState.moves.length} moves`);

    // 2) persist asynchronously with retries
    const teamMode = finalState.mode === "team";
    const payload: RecordGamePayload = {
      gameId: game.id,
      roomCode: room.code,
      forfeited,
      mode: teamMode ? "team" : "individual",
      teamCount: teamMode ? (finalState.teamCount ?? 0) : 0,
      teamWin: teamMode ? (finalState.teamWin ?? "first") : "",
      winnerTeam: winnerTeam ?? -1,
      winnerSeat: winnerIndex,
      startedAt: new Date(game.startedAt).toISOString(),
      endedAt: new Date().toISOString(),
      players: results.map((r) => ({
        seat: r.playerIndex,
        playerId: r.userId ?? "",
        name: r.name.slice(0, MAX_NAME_LEN),
        color: finalState.players[r.playerIndex]!.color,
        ...(teamMode ? { team: r.team ?? 0 } : {}),
        finalPosition: r.position,
        placement: r.placement,
      })),
      moves: finalState.moves.map((m) => ({ seat: m.playerIndex, dice: m.dice, fromPos: m.fromPos, toPos: m.toPos, kind: m.kind })),
    };
    queue.enqueue("recordGame", game.id, payload);

    room.deleteTimer = setTimeout(() => {
      if (rooms.get(room.code) === room) deleteRoom(room, "TTL after completion");
    }, cfg.completedRoomTtlMs);
  }

  queue.onDone = (job, result) => {
    if (job.kind !== "recordGame") return;
    const p = job.payload as RecordGamePayload;
    const r = result as { ratings?: Record<string, { before: number; after: number }>; achievements?: Record<string, string[]> };
    io.to(p.roomCode).emit("game:rated", { gameId: p.gameId, ratings: r.ratings ?? {}, achievements: r.achievements ?? {} });
  };

  // ───────────── lobby helpers ─────────────

  function removeFromLobby(room: Room, playerId: string) {
    const idx = indexIn(room, playerId);
    if (idx >= 0) room.players.splice(idx, 1);
    const t = room.timers.get(playerId);
    if (t) clearTimeout(t);
    room.timers.delete(playerId);
    if (playerRoom.get(playerId) === room.code) playerRoom.delete(playerId);
    if (room.players.length === 0) return deleteRoom(room, "lobby empty");
    if (room.hostId === playerId) room.hostId = room.players[0]!.playerId;
    emitRoom(room);
  }

  function releaseCompleted(s: Session) {
    const room = roomOf(s);
    s.roomCode = null;
    playerRoom.delete(s.playerId);
    if (!room || room.status !== "completed") return;
    const idx = indexIn(room, s.playerId);
    if (idx >= 0) room.players.splice(idx, 1);
    socketOf(s.playerId)?.leave(room.code);
    if (room.players.length === 0) deleteRoom(room, "empty after completed release");
    else emitRoom(room);
  }

  function ensureFree(s: Session, socket: Socket): boolean {
    if (!s.roomCode) return true;
    const room = rooms.get(s.roomCode);
    if (!room) {
      s.roomCode = null;
      return true;
    }
    if (room.status === "completed") {
      releaseCompleted(s);
      return true;
    }
    fail(socket, "ALREADY_IN_ROOM", "You are already in a room");
    return false;
  }

  function newRoom(host: Session, config: RoomConfig, autoReady: boolean): Room {
    const room: Room = {
      ...config, code: newCode(), hostId: host.playerId, status: "lobby", players: [], autoReady, game: null,
      matchReported: false, timers: new Map(), deleteTimer: null,
    };
    rooms.set(room.code, room);
    return room;
  }

  function seat(room: Room, s: Session, socket: Socket, preferredTeam: number | null = null) {
    const player: RoomPlayer = {
      playerId: s.playerId, displayName: s.displayName, picture: s.picture, color: freeColor(room), ready: room.autoReady, connected: true,
      team: null, rating: s.rating,
    };
    room.players.push(player);
    if (room.mode === "team") player.team = pickTeamFor(room, preferredTeam);
    s.roomCode = room.code;
    playerRoom.set(s.playerId, room.code);
    socket.join(room.code);
  }

  const defaultConfig = (): RoomConfig => ({ maxPlayers: 2, mode: "individual", teamCount: 0, teamWin: "first", visibility: "private" });

  /**
   * Validate lobby settings. `patch` is untrusted client input; `base` is the current (valid) configuration.
   * Throws {code,message} for anything unsupported.
   */
  function resolveConfig(patch: Record<string, unknown>, base: RoomConfig, players: number): RoomConfig {
    const bad = (code: string, message: string): never => {
      throw { code, message };
    };
    const mode: GameMode = patch.mode === undefined ? base.mode : patch.mode === "team" || patch.mode === "individual" ? patch.mode : bad("VALIDATION", "Unknown game mode");
    let maxPlayers = base.maxPlayers;
    if (patch.maxPlayers !== undefined) {
      const m = patch.maxPlayers;
      if (typeof m !== "number" || !Number.isInteger(m) || m < 2 || m > MAX_PLAYERS) bad("VALIDATION", `Rooms hold 2 to ${MAX_PLAYERS} players`);
      maxPlayers = m as number;
    }
    let teamCount = 0;
    if (mode === "team") {
      if (maxPlayers !== 4 && maxPlayers !== 6) {
        if (patch.maxPlayers !== undefined) bad("TEAM_SIZE", "Team matches need a room for 4 or 6 players");
        maxPlayers = players <= 4 ? 4 : 6; // switching an existing room to teams
      }
      const wanted = patch.teamCount !== undefined ? patch.teamCount : base.teamCount || 2;
      if (wanted !== 2 && wanted !== 3) bad("VALIDATION", "Team matches use 2 or 3 teams");
      teamCount = wanted as number;
      if (maxPlayers % teamCount !== 0) bad("TEAM_SIZE", `${maxPlayers} players cannot be split into ${teamCount} equal teams`);
    }
    const teamWin: TeamWinRule = patch.teamWin === undefined ? base.teamWin : patch.teamWin === "first" || patch.teamWin === "all" ? patch.teamWin : bad("VALIDATION", "Unknown team win rule");
    const visibility: Visibility = patch.visibility === undefined ? base.visibility : patch.visibility === "public" || patch.visibility === "private" ? patch.visibility : bad("VALIDATION", "Unknown visibility");
    if (players > maxPlayers) bad("ROOM_TOO_SMALL", `${players} players are already in the room`);
    return { maxPlayers, mode, teamCount, teamWin, visibility };
  }

  // ───────────── matchmaking ─────────────

  const removeFromQueue = (id: string) => {
    const i = mmQueue.indexOf(id);
    if (i >= 0) mmQueue.splice(i, 1);
  };

  function tryMatchmaking() {
    while (mmQueue.length >= 2) {
      const group = mmQueue.splice(0, 4);
      const entries: { s: Session; socket: Socket }[] = [];
      for (const pid of group) {
        const socket = socketOf(pid);
        const s = socket ? sessions.get(socket.id) : undefined;
        if (s && socket && s.mmQueued && !s.roomCode) entries.push({ s, socket });
      }
      if (entries.length < 2) {
        for (const e of entries.reverse()) mmQueue.unshift(e.s.playerId);
        return;
      }
      const room = newRoom(entries[0]!.s, { ...defaultConfig(), maxPlayers: entries.length }, true);
      for (const { s, socket } of entries) {
        seat(room, s, socket);
        s.mmQueued = false;
        socket.emit("matchmaking:matched");
      }
      emitRoom(room);
      log(`[mm] matched ${entries.length} players into ${room.code}`);
      setTimeout(() => {
        if (rooms.get(room.code) === room && room.status === "lobby") {
          if (room.players.length < 2) {
            io.to(room.code).emit("room:closed");
            deleteRoom(room, "matchmaking abort");
          } else startGame(room);
        }
      }, MM_START_DELAY_MS);
    }
  }

  // ───────────── authentication ─────────────

  async function verify(token: string): Promise<VerifiedUser> {
    const key = createHash("sha256").update(token).digest("hex");
    const hit = verifyCache.get(key);
    if (hit && hit.until > Date.now()) return hit.user;
    const user = await gas.verifySession(token);
    const exp = Date.parse(user.expiresAt);
    verifyCache.set(key, { user, until: Math.min(Date.now() + cfg.sessionCacheMs, Number.isFinite(exp) ? exp : Infinity) });
    if (verifyCache.size > 5000) for (const k of [...verifyCache.keys()].slice(0, 1000)) verifyCache.delete(k);
    return user;
  }

  function onEvent(socket: Socket, event: string, fn: (data: unknown) => void | Promise<void>) {
    socket.on(event, (data: unknown) => {
      const s = sessions.get(socket.id);
      if (s) {
        // token bucket: 30 events burst, refilled at 8/s
        const now = Date.now();
        s.tokens = Math.min(30, s.tokens + ((now - s.tokensAt) / 1000) * 8);
        s.tokensAt = now;
        if (s.tokens < 1) return fail(socket, "RATE_LIMITED", "Too many requests");
        s.tokens -= 1;
      }
      try {
        const r = fn(data);
        if (r instanceof Promise) r.catch((e) => { log(`[${event}] async error: ${String(e)}`); fail(socket, "INTERNAL", "Internal server error"); });
      } catch (e) {
        log(`[${event}] error: ${String(e)}`);
        fail(socket, "INTERNAL", "Internal server error");
      }
    });
  }

  io.on("connection", (socket) => {
    // a socket that never authenticates is dropped
    const helloTimer = setTimeout(() => {
      if (!sessions.has(socket.id)) socket.disconnect(true);
    }, 15_000);
    socket.on("disconnect", () => clearTimeout(helloTimer));

    onEvent(socket, "hello", async (raw) => {
      const data = asRecord(raw) ?? {};
      const token = typeof data.sessionToken === "string" ? data.sessionToken : "";
      if (token.length < 40 || token.length > 200) {
        fail(socket, "AUTH_REQUIRED", "Please sign in with Google to play online");
        socket.disconnect(true);
        return;
      }
      let user: VerifiedUser;
      try {
        user = await verify(token);
      } catch (e) {
        const err = e instanceof GasError ? e : new GasError("INTERNAL", String(e), true);
        if (err.retryable) {
          fail(socket, "AUTH_UNAVAILABLE", "Sign-in service is temporarily unavailable — retrying");
        } else {
          fail(socket, err.code.startsWith("AUTH") || err.code === "ACCOUNT_SUSPENDED" ? err.code : "AUTH_FAILED", err.message);
          socket.disconnect(true);
        }
        return;
      }
      if (user.status !== "active") {
        fail(socket, "ACCOUNT_SUSPENDED", "This account is not active");
        socket.disconnect(true);
        return;
      }

      // takeover: one live connection per player
      const oldId = byPlayer.get(user.playerId);
      if (oldId && oldId !== socket.id) {
        const old = io.sockets.sockets.get(oldId);
        sessions.delete(oldId);
        old?.emit("session:replaced");
        old?.disconnect(true);
      }
      const s: Session = {
        playerId: user.playerId, displayName: user.displayName, picture: user.picture, role: user.role, socketId: socket.id,
        roomCode: playerRoom.get(user.playerId) ?? null, mmQueued: false, rating: user.rating ?? 1000, tokens: 30, tokensAt: Date.now(), lastRollAt: 0,
      };
      sessions.set(socket.id, s);
      byPlayer.set(user.playerId, socket.id);
      socket.emit("hello:ok", { sessionId: user.playerId, displayName: user.displayName, picture: user.picture });
      scheduleLobby();
      log(`[session] ${user.playerId} (${user.displayName}) connected`);

      // reconnect into an existing room
      const room = s.roomCode ? rooms.get(s.roomCode) : undefined;
      const idx = room ? indexIn(room, user.playerId) : -1;
      if (!room || idx < 0) {
        s.roomCode = null;
        playerRoom.delete(user.playerId);
        return;
      }
      socket.join(room.code);
      const rp = room.players[idx]!;
      const was = !rp.connected;
      rp.connected = true;
      rp.displayName = user.displayName;
      const t = room.timers.get(user.playerId);
      if (t) {
        clearTimeout(t);
        room.timers.delete(user.playerId);
      }
      if (room.status === "active" && room.game) room.game.state.players[idx]!.connected = true;
      socket.emit("room:state", roomPayload(room));
      if (was) {
        io.to(room.code).emit("player:reconnected", { playerIndex: idx });
        if (room.status === "lobby") emitRoom(room);
      }
      if (room.status === "active" && room.game) socket.emit("game:state_sync", { state: room.game.state });
    });

    onEvent(socket, "room:create", (raw) => {
      const s = requireSession(socket);
      if (!s || !ensureFree(s, socket)) return;
      const d = asRecord(raw) ?? {};
      let config: RoomConfig;
      try {
        // team rooms default to 4 players, individual rooms to 2 (as before)
        const base = defaultConfig();
        config = resolveConfig({ ...d, maxPlayers: d.maxPlayers ?? (d.mode === "team" ? 4 : 2) }, base, 0);
      } catch (e) {
        const err = e as { code?: string; message?: string };
        return fail(socket, err.code ?? "VALIDATION", err.message ?? "Invalid room settings");
      }
      removeFromQueue(s.playerId);
      s.mmQueued = false;
      const room = newRoom(s, config, false);
      seat(room, s, socket);
      socket.emit("room:state", roomPayload(room));
      scheduleLobby();
      log(`[room] ${room.code} created by ${s.displayName} (${config.mode}${config.mode === "team" ? `×${config.teamCount}` : ""}, max ${config.maxPlayers}, ${config.visibility})`);
    });

    onEvent(socket, "room:join", (raw) => {
      const s = requireSession(socket);
      if (!s) return;
      const d = asRecord(raw) ?? {};
      const code = typeof d.code === "string" ? d.code.trim().toUpperCase() : "";
      if (!/^[A-Z0-9]{6}$/.test(code)) return fail(socket, "ROOM_NOT_FOUND", "Room not found — check the code");
      if (!ensureFree(s, socket)) return;
      const room = rooms.get(code);
      if (!room) return fail(socket, "ROOM_NOT_FOUND", "Room not found — check the code");
      if (room.status !== "lobby") return fail(socket, "GAME_STARTED", "The game already started"); // no spectators
      if (room.players.length >= room.maxPlayers) return fail(socket, "ROOM_FULL", "This room is full");
      removeFromQueue(s.playerId);
      s.mmQueued = false;
      const wanted = typeof d.team === "number" && Number.isInteger(d.team) ? d.team : null;
      seat(room, s, socket, wanted);
      emitRoom(room);
      log(`[room] ${code} joined by ${s.displayName}`);
    });

    /** Host changes the lobby settings (mode, teams, win rule, size, visibility). Lobby only. */
    onEvent(socket, "room:config", (raw) => {
      const s = requireSession(socket);
      const room = s && roomOf(s);
      if (!s || !room) return;
      if (room.status !== "lobby") return fail(socket, "GAME_STARTED", "The game already started");
      if (room.hostId !== s.playerId) return fail(socket, "NOT_HOST", "Only the host can change the room settings");
      let next: RoomConfig;
      try {
        next = resolveConfig(asRecord(raw) ?? {}, room, room.players.length);
      } catch (e) {
        const err = e as { code?: string; message?: string };
        return fail(socket, err.code ?? "VALIDATION", err.message ?? "Invalid room settings");
      }
      const layoutChanged = next.mode !== room.mode || next.teamCount !== room.teamCount || next.maxPlayers !== room.maxPlayers;
      Object.assign(room, next);
      if (room.mode === "individual") for (const p of room.players) p.team = null;
      else if (layoutChanged) balanceTeams(room); // nobody is ever left on a team slot that no longer exists
      emitRoom(room);
    });

    /** A player moves themselves to a team (a player is always on exactly one team). */
    onEvent(socket, "room:team", (raw) => {
      const s = requireSession(socket);
      const room = s && roomOf(s);
      if (!s || !room) return;
      if (room.status !== "lobby") return fail(socket, "GAME_STARTED", "The game already started");
      if (room.mode !== "team") return fail(socket, "NOT_TEAM_ROOM", "This room is not a team match");
      const team = asRecord(raw)?.team;
      if (typeof team !== "number" || !Number.isInteger(team) || team < 0 || team >= room.teamCount) return fail(socket, "VALIDATION", "Unknown team");
      const me = room.players.find((p) => p.playerId === s.playerId);
      if (!me) return;
      if (me.team !== team && teamMembers(room, team).length >= teamCap(room)) return fail(socket, "TEAM_FULL", "That team is full");
      me.team = team;
      me.ready = room.autoReady ? true : me.ready;
      emitRoom(room);
    });

    /** Host manually assigns (or unassigns) any player. */
    onEvent(socket, "room:assign", (raw) => {
      const s = requireSession(socket);
      const room = s && roomOf(s);
      if (!s || !room) return;
      if (room.status !== "lobby") return fail(socket, "GAME_STARTED", "The game already started");
      if (room.hostId !== s.playerId) return fail(socket, "NOT_HOST", "Only the host can assign teams");
      if (room.mode !== "team") return fail(socket, "NOT_TEAM_ROOM", "This room is not a team match");
      const d = asRecord(raw) ?? {};
      const target = room.players.find((p) => p.playerId === d.playerId);
      if (!target) return fail(socket, "NOT_IN_ROOM", "That player is not in the room");
      const team = d.team === null ? null : d.team;
      if (team !== null && (typeof team !== "number" || !Number.isInteger(team) || team < 0 || team >= room.teamCount)) return fail(socket, "VALIDATION", "Unknown team");
      if (team !== null && target.team !== team && teamMembers(room, team).length >= teamCap(room)) return fail(socket, "TEAM_FULL", "That team is full");
      target.team = team;
      emitRoom(room);
    });

    /** Host: automatic team balancing (equal head-counts, then even total rating). */
    onEvent(socket, "room:balance", () => {
      const s = requireSession(socket);
      const room = s && roomOf(s);
      if (!s || !room) return;
      if (room.status !== "lobby") return fail(socket, "GAME_STARTED", "The game already started");
      if (room.hostId !== s.playerId) return fail(socket, "NOT_HOST", "Only the host can balance the teams");
      if (room.mode !== "team") return fail(socket, "NOT_TEAM_ROOM", "This room is not a team match");
      balanceTeams(room);
      emitRoom(room);
    });

    onEvent(socket, "lobby:subscribe", () => {
      if (!requireSession(socket)) return;
      lobbySubs.add(socket.id);
      socket.emit("lobby:overview", lobbySnapshot());
    });
    onEvent(socket, "lobby:unsubscribe", () => {
      lobbySubs.delete(socket.id);
    });

    onEvent(socket, "room:leave", () => {
      const s = requireSession(socket);
      if (!s || !s.roomCode) return;
      const room = rooms.get(s.roomCode);
      s.roomCode = null;
      if (!room) return void playerRoom.delete(s.playerId);
      const idx = indexIn(room, s.playerId);
      socket.leave(room.code);
      if (room.status === "lobby") return removeFromLobby(room, s.playerId);
      playerRoom.delete(s.playerId);
      if (room.status === "active") {
        if (idx >= 0) room.players[idx]!.connected = false;
        return completeMatch(room, true, Math.max(idx, 0));
      }
      if (idx >= 0) room.players.splice(idx, 1);
      if (room.players.length === 0) deleteRoom(room, "empty after completed leave");
      else emitRoom(room);
    });

    onEvent(socket, "room:ready", (raw) => {
      const s = requireSession(socket);
      const room = s && roomOf(s);
      if (!s || !room || room.status !== "lobby") return;
      const idx = indexIn(room, s.playerId);
      if (idx < 0) return;
      room.players[idx]!.ready = asRecord(raw)?.ready === true;
      emitRoom(room);
    });

    onEvent(socket, "room:color", (raw) => {
      const s = requireSession(socket);
      const room = s && roomOf(s);
      if (!s || !room || room.status !== "lobby") return;
      const color = asRecord(raw)?.color;
      if (!isColor(color)) return fail(socket, "INVALID_COLOR", "Unknown token color");
      const idx = indexIn(room, s.playerId);
      if (idx < 0) return;
      if (room.players.some((p, i) => i !== idx && p.color === color)) return fail(socket, "COLOR_TAKEN", "That color is already taken");
      room.players[idx]!.color = color;
      emitRoom(room);
    });

    onEvent(socket, "game:start", () => {
      const s = requireSession(socket);
      if (!s) return;
      const room = roomOf(s);
      if (!room) return fail(socket, "NOT_IN_ROOM", "You are not in a room");
      if (room.hostId !== s.playerId) return fail(socket, "NOT_HOST", "Only the host can start the game");
      if (room.status !== "lobby" || room.game) return fail(socket, "GAME_STARTED", "The game already started");
      const issue = startIssue(room);
      if (issue) return fail(socket, issue.code, issue.message);
      if (!room.autoReady && room.players.some((p) => !p.ready && p.playerId !== room.hostId)) return fail(socket, "NOT_ALL_READY", "Waiting for all players to be ready");
      if (room.players.some((p) => !p.connected)) return fail(socket, "PLAYER_OFFLINE", "A player is offline");
      startGame(room);
    });

    onEvent(socket, "dice:roll", (raw) => {
      const s = requireSession(socket);
      if (!s) return;
      const room = roomOf(s);
      if (!room) return fail(socket, "NOT_IN_ROOM", "You are not in a room");
      if (room.status !== "active" || !room.game || room.game.state.status !== "active") return fail(socket, "GAME_NOT_ACTIVE", "The game is not active");
      const idx = indexIn(room, s.playerId);
      if (idx < 0) return fail(socket, "NOT_IN_ROOM", "You are not in a room");
      // Idempotency: every roll request carries a unique id. A repeat (double tap, network retry, replay) is acknowledged
      // and ignored — it can never produce a second roll. The client never supplies a dice value.
      const rid = asRecord(raw)?.rollId;
      let rollId: string | null = null;
      if (rid !== undefined && rid !== null) {
        if (typeof rid !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(rid)) return fail(socket, "VALIDATION", "Invalid roll id");
        if (room.game.rollIds.includes(rid)) return void socket.emit("roll:duplicate", { rollId: rid });
        rollId = rid;
      }
      if (room.game.state.current !== idx) return fail(socket, "NOT_YOUR_TURN", "Not your turn");
      const now = Date.now();
      if (now - s.lastRollAt < cfg.minRollMs) return fail(socket, "TOO_FAST", "Slow down");
      s.lastRollAt = now;
      if (rollId) {
        room.game.rollIds.push(rollId);
        if (room.game.rollIds.length > 200) room.game.rollIds.shift();
      }
      performRoll(room, idx, socket, rollId);
    });

    onEvent(socket, "game:forfeit", () => {
      const s = requireSession(socket);
      const room = s && roomOf(s);
      if (!s || !room) return;
      if (room.status !== "active" || !room.game) return fail(socket, "GAME_NOT_ACTIVE", "The game is not active");
      const idx = indexIn(room, s.playerId);
      if (idx >= 0) completeMatch(room, true, idx);
    });

    onEvent(socket, "game:resync", () => {
      const s = requireSession(socket);
      const room = s && roomOf(s);
      if (room?.status === "active" && room.game) socket.emit("game:state_sync", { state: room.game.state });
    });

    /**
     * Invite another online player into the room (optionally to a specific team).
     * Any member may invite into their OWN team; the host may invite into any team. Friends get a persisted invitation
     * (Invitations sheet); other online players get a live, non-persisted one. Invitations carry no text.
     */
    onEvent(socket, "invite:send", async (raw) => {
      const s = requireSession(socket);
      if (!s) return;
      const room = roomOf(s);
      if (!room || room.status !== "lobby") return fail(socket, "NOT_IN_ROOM", "Open a room first");
      const me = room.players.find((p) => p.playerId === s.playerId);
      if (!me) return fail(socket, "NOT_IN_ROOM", "Open a room first");
      if (room.players.length >= room.maxPlayers) return fail(socket, "ROOM_FULL", "This room is full");
      const d = asRecord(raw) ?? {};
      const to = d.playerId;
      if (typeof to !== "string" || to.length < 3 || to.length > 40 || to === s.playerId) return fail(socket, "VALIDATION", "Invalid player");
      if (room.players.some((p) => p.playerId === to)) return fail(socket, "ALREADY_IN_ROOM", "That player is already in the room");

      let team: number | null = null;
      if (room.mode === "team") {
        const asked = d.team === undefined || d.team === null ? me.team : d.team;
        if (asked === null || typeof asked !== "number" || !Number.isInteger(asked) || asked < 0 || asked >= room.teamCount) return fail(socket, "VALIDATION", "Unknown team");
        if (room.hostId !== s.playerId && asked !== me.team) return fail(socket, "NOT_HOST", "You can only invite players to your own team");
        if (teamMembers(room, asked).length >= teamCap(room)) return fail(socket, "TEAM_FULL", "That team is full");
        team = asked;
      } else if (room.hostId !== s.playerId) {
        return fail(socket, "NOT_HOST", "Only the host can invite");
      }

      // anti-spam: at most 10 invitations per minute per sender
      const now = Date.now();
      s.inviteTimes = (s.inviteTimes ?? []).filter((x) => now - x < 60_000);
      if (s.inviteTimes.length >= 10) return fail(socket, "RATE_LIMITED", "Too many invitations — wait a moment");
      s.inviteTimes.push(now);

      const target = socketOf(to);
      let inviteId: string | null = null;
      try {
        const inv = await gas.createInvite({ fromPlayerId: s.playerId, toPlayerId: to, roomCode: room.code });
        inviteId = inv.inviteId;
      } catch (e) {
        const err = e as GasError;
        if (err.code !== "NOT_FRIENDS") return fail(socket, "INVITE_FAILED", err.message);
        if (!target) return fail(socket, "PLAYER_OFFLINE", "That player is not online (only friends can be invited while offline)");
      }
      target?.emit("invite:received", {
        inviteId, roomCode: room.code, team, from: { id: s.playerId, displayName: s.displayName, picture: s.picture },
      });
      socket.emit("invite:sent", { playerId: to, delivered: !!target, team });
    });

    onEvent(socket, "matchmaking:join", () => {
      const s = requireSession(socket);
      if (!s || !ensureFree(s, socket)) return;
      if (!s.mmQueued) {
        s.mmQueued = true;
        if (!mmQueue.includes(s.playerId)) mmQueue.push(s.playerId);
      }
      socket.emit("matchmaking:searching");
      tryMatchmaking();
    });

    onEvent(socket, "matchmaking:cancel", () => {
      const s = requireSession(socket);
      if (!s) return;
      removeFromQueue(s.playerId);
      s.mmQueued = false;
    });

    socket.on("disconnect", () => {
      try {
        const s = sessions.get(socket.id);
        if (!s) return; // replaced by a newer connection
        sessions.delete(socket.id);
        lobbySubs.delete(socket.id);
        if (byPlayer.get(s.playerId) === socket.id) byPlayer.delete(s.playerId);
        removeFromQueue(s.playerId);
        scheduleLobby();
        const room = roomOf(s);
        if (!room) return;
        const idx = indexIn(room, s.playerId);
        if (idx < 0) return;
        room.players[idx]!.connected = false;

        if (room.status === "completed") return emitRoom(room);
        if (room.status === "lobby") {
          // mobile browsers drop sockets when the tab sleeps: keep the seat for a short grace period
          emitRoom(room);
          room.timers.set(s.playerId, setTimeout(() => {
            room.timers.delete(s.playerId);
            const cur = room.players.find((p) => p.playerId === s.playerId);
            if (rooms.get(room.code) === room && room.status === "lobby" && cur && !cur.connected) removeFromLobby(room, s.playerId);
          }, cfg.lobbyGraceMs));
          return;
        }
        // active game: keep the seat, start the forfeit countdown
        if (room.game) room.game.state.players[idx]!.connected = false;
        io.to(room.code).emit("player:disconnected", { playerIndex: idx });
        log(`[room] ${room.code} p${idx} (${s.displayName}) disconnected`);
        room.timers.set(s.playerId, setTimeout(() => {
          room.timers.delete(s.playerId);
          const p = room.players[idx];
          if (rooms.get(room.code) !== room || room.status !== "active" || !p || p.connected) return;
          completeMatch(room, true, idx);
        }, cfg.disconnectForfeitMs));
      } catch (e) {
        log(`[disconnect] error: ${String(e)}`);
      }
    });
  });

  // ───────────── lifecycle ─────────────

  return {
    io, http, queue, rooms,
    listen: () =>
      new Promise((resolve, reject) => {
        http.once("error", reject);
        http.listen(cfg.port, () => {
          queue.start();
          const addr = http.address();
          resolve(typeof addr === "object" && addr ? addr.port : cfg.port);
        });
      }),
    async close() {
      if (lobbyTimer) clearTimeout(lobbyTimer);
      lobbyTimer = null;
      for (const room of rooms.values()) {
        if (room.status === "active" && room.game) queue.enqueue("gameAborted", room.game.id, { gameId: room.game.id });
        clearTimers(room);
        if (room.deleteTimer) clearTimeout(room.deleteTimer);
      }
      await queue.whenIdle(4000);
      queue.stop();
      await new Promise<void>((r) => io.close(() => r()));
      if (http.listening) await new Promise<void>((r) => http.close(() => r()));
    },
  };
}
