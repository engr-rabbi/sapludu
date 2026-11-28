/**
 * Sapludu shared game-engine types.
 * Pure data contracts shared by the web client (local/AI modes) and the
 * server-authoritative Socket.IO game service (online mode).
 */

export type TokenColor = "red" | "green" | "yellow" | "purple" | "blue" | "orange";

/** Every token colour, in the order the lobby hands them out (up to 6 players). */
export const TOKEN_COLOR_LIST: TokenColor[] = ["red", "green", "yellow", "purple", "blue", "orange"];

export const MAX_PLAYERS = 6;
export const MIN_PLAYERS = 2;

export interface BoardConnection {
  from: number; // 2..99
  to: number; // 2..99
}

export interface BoardConfig {
  snakes: BoardConnection[]; // from > to (downward)
  ladders: BoardConnection[]; // from < to (upward)
}

export interface PlayerState {
  id: string; // stable id (userId, guest id, or ai id)
  name: string;
  color: TokenColor;
  /** 0 = still outside the board (waiting for the entry roll), 1..100 = on the board */
  position: number;
  /** team index (0-based) in team matches, null in individual matches */
  team?: number | null;
  /** team matches: this token has reached square 100 and takes no further turns */
  finished?: boolean;
  /** 1-based order in which tokens reached square 100 (team matches) */
  finishRank?: number | null;
  /** true for computer-controlled players (never gets special dice) */
  isAI: boolean;
  /** difficulty for AI players */
  aiLevel?: "easy" | "normal" | "hard";
  /** online-only connection flag */
  connected?: boolean;
}

export type MoveKind =
  | "normal"
  | "ladder"
  | "snake"
  | "overshoot"
  /** the entry roll: token moves from outside (0) onto square 1 */
  | "enter"
  /** token is outside the board and the roll was not the entry number: nothing happens */
  | "blocked"
  /** third consecutive six: the whole roll is cancelled, the token does not move */
  | "cancelled";

/** Rule variants. TRADITIONAL is the default for every new game. */
export interface RuleSet {
  /** dice value that brings a token onto square 1. null = tokens start on square 1 (legacy / classic) */
  entryRoll: number | null;
  /** the Nth consecutive six cancels the roll (null = never) */
  sixCancelAfter: number | null;
  /** a six only grants an extra turn when it produced a valid move (not blocked / overshoot / cancelled) */
  extraTurnNeedsMove: boolean;
}

export const TRADITIONAL_RULES: RuleSet = { entryRoll: 1, sixCancelAfter: 3, extraTurnNeedsMove: true };
export const CLASSIC_RULES: RuleSet = { entryRoll: null, sixCancelAfter: null, extraTurnNeedsMove: false };

export type GameMode = "individual" | "team";
/** team matches: "first" = the first member to reach 100 wins for the whole team, "all" = every member must reach 100 */
export type TeamWinRule = "first" | "all";

/** Atomic event emitted by a single applyRoll() transition. */
export type GameEvent =
  | {
      type: "move";
      playerIndex: number;
      dice: number;
      from: number;
      to: number;
      /** every intermediate square after each hop, ending with the final square */
      path: number[];
      kind: MoveKind;
    }
  | { type: "extraTurn"; playerIndex: number; dice: number; sixStreak: number }
  | { type: "turnSwitch"; playerIndex: number; reason: "no-six" | "win" | "blocked" | "three-sixes" | "overshoot" }
  | { type: "win"; playerIndex: number }
  /** token still outside the board and the roll was not the entry number */
  | { type: "blocked"; playerIndex: number; dice: number; needed: number }
  /** third consecutive six: roll cancelled, token stays exactly where it was */
  | { type: "tripleSix"; playerIndex: number; dice: number; position: number }
  /** team matches: a member's token reached 100 */
  | { type: "finish"; playerIndex: number; rank: number }
  | { type: "teamWin"; team: number; byPlayer: number };

export interface MoveRecord {
  playerIndex: number;
  playerName: string;
  dice: number;
  fromPos: number;
  toPos: number;
  kind: MoveKind;
  at: number; // logical move number
}

export type GameStatus = "active" | "completed";

export interface GameState {
  id: string;
  players: PlayerState[];
  /** index of the player whose turn it is */
  current: number;
  status: GameStatus;
  winnerIndex: number | null;
  /** team matches: winning team index */
  winnerTeam?: number | null;
  mode?: GameMode;
  teamCount?: number;
  teamWin?: TeamWinRule;
  rules?: RuleSet;
  /** consecutive sixes rolled by the CURRENT player in this turn sequence (resets when the turn passes) */
  sixStreak?: number;
  turnCount: number;
  lastDice: number | null;
  board: BoardConfig;
  moves: MoveRecord[];
  /** monotonically increasing version for online sync */
  version: number;
}

export interface RollOutcome {
  next: GameState; // new state (immutably produced)
  events: GameEvent[]; // ordered events for UI animation
}

export interface GameOverResult {
  winnerIndex: number;
  placements: { playerIndex: number; name: string; position: number }[];
}
