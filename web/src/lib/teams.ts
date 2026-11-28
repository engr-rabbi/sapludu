/** Team identity (letters + colours) shared by the board, scoreboard, lobby and result screen. */
export interface TeamStyle {
  letter: string;
  /** strong colour for badges / borders */
  color: string;
  /** soft background tint */
  soft: string;
  /** readable text colour on the soft tint */
  text: string;
}

export const TEAM_STYLES: TeamStyle[] = [
  { letter: "A", color: "#4f46e5", soft: "#eef2ff", text: "#3730a3" },
  { letter: "B", color: "#0d9488", soft: "#f0fdfa", text: "#115e59" },
  { letter: "C", color: "#d97706", soft: "#fffbeb", text: "#92400e" },
];

export const teamStyle = (team: number | null | undefined): TeamStyle | null =>
  team === null || team === undefined ? null : (TEAM_STYLES[team] ?? null);
