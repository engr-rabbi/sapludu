/**
 * Sapludu — team scoreboard for team matches: per-team progress, finished members and the team whose player is rolling.
 */
"use client";

import { getTeamStandings } from "@sapludu/engine/engine";
import type { GameState } from "@sapludu/engine/types";
import { useT } from "@/lib/i18n";
import { teamStyle } from "@/lib/teams";

export function TeamScoreboard({ state }: { state: GameState }) {
  const t = useT();
  if ((state.mode ?? "individual") !== "team") return null;
  const standings = getTeamStandings(state);
  const activeTeam = state.status === "active" ? (state.players[state.current]?.team ?? null) : null;
  const byTeam = [...standings].sort((a, b) => a.team - b.team);
  return (
    <section aria-label={t("team.scoreboard")} className="space-y-2" data-testid="team-scoreboard">
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${byTeam.length}, minmax(0, 1fr))` }}>
        {byTeam.map((s) => {
          const ts = teamStyle(s.team)!;
          const playing = activeTeam === s.team;
          return (
            <div
              key={s.team}
              data-team={s.team}
              data-playing={playing ? "1" : "0"}
              className="rounded-xl border-2 bg-white px-2.5 py-2 transition"
              style={{ borderColor: playing ? ts.color : "#e5e7eb", background: playing ? ts.soft : "#fff", boxShadow: playing ? `0 0 0 3px ${ts.color}33` : undefined }}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="flex items-center gap-1.5 text-sm font-black" style={{ color: ts.text }}>
                  <span className="grid h-5 w-5 place-items-center rounded-full text-[11px] text-white" style={{ background: ts.color }}>
                    {ts.letter}
                  </span>
                  {t("team.name")} {ts.letter}
                </span>
                {playing && <span className="rounded-full px-1.5 py-0.5 text-[9px] font-black uppercase text-white" style={{ background: ts.color }}>{t("game.teamPlaying")}</span>}
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-gray-200" role="progressbar" aria-valuenow={s.progress} aria-valuemin={0} aria-valuemax={100}>
                <div className="h-full rounded-full transition-all duration-500" style={{ width: `${s.progress}%`, background: ts.color }} />
              </div>
              <p className="mt-1 flex items-center justify-between text-[11px] font-semibold text-gray-600">
                <span>
                  {t("team.score")} {s.score}
                </span>
                <span>
                  {s.finished}/{s.members.length} {t("team.finished")}
                </span>
              </p>
              <p className="mt-0.5 truncate text-[11px] text-gray-500">{s.members.map((m) => state.players[m]!.name).join(" · ")}</p>
            </div>
          );
        })}
      </div>
    </section>
  );
}
