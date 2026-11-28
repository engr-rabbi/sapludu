/**
 * Sapludu — token yard and six-streak indicator.
 *
 * Traditional rule: every token starts OUTSIDE the board and needs a roll of 1 to enter. The yard makes that state
 * obvious: pawns waiting outside are shown here (ghosted, "needs a 1"); pawns in play show their square.
 */
"use client";

import type { GameState } from "@sapludu/engine/types";
import { useT } from "@/lib/i18n";
import { PawnSvg, TOKEN_COLORS } from "@/components/board/token";
import { teamStyle } from "@/lib/teams";

export function TokenYard({ state }: { state: GameState }) {
  const t = useT();
  if (state.rules && state.rules.entryRoll === null) return null; // classic rules: nobody waits outside
  return (
    <div className="rounded-2xl border border-gray-200 bg-white px-3 py-2.5 shadow-sm" data-testid="token-yard">
      <p className="mb-1.5 text-[11px] font-bold uppercase tracking-wide text-gray-400">{t("game.yardTitle")}</p>
      <ul className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {state.players.map((p, i) => {
          const outside = p.position < 1;
          const current = state.status === "active" && state.current === i;
          const ts = state.mode === "team" ? teamStyle(p.team) : null;
          return (
            <li
              key={p.id}
              data-outside={outside ? "1" : "0"}
              className={`flex items-center gap-1.5 rounded-xl border px-2 py-1 text-xs ${current ? "border-amber-400 bg-amber-50" : "border-gray-100 bg-gray-50"}`}
            >
              <span
                className={`relative grid h-9 w-8 place-items-center rounded-lg ${outside ? "border-2 border-dashed border-gray-300 bg-white" : "bg-white"}`}
                style={ts ? { borderColor: ts.color } : undefined}
              >
                <span className={`block h-8 w-7 ${outside ? "opacity-45 grayscale-[35%]" : ""}`}>
                  <PawnSvg color={p.color} active={false} team={state.mode === "team" ? p.team : null} />
                </span>
              </span>
              <span className="min-w-0 leading-tight">
                <span className="block max-w-[84px] truncate font-bold text-gray-800">{p.name}</span>
                <span className={`block font-semibold ${outside ? "text-amber-700" : p.finished ? "text-emerald-700" : "text-gray-500"}`}>
                  {outside ? `${t("game.outside")} · ${t("game.needOne")}` : p.finished ? `🏆 ${p.position}` : `${t("game.onBoard")} · ${p.position}`}
                </span>
              </span>
              <span className="sr-only" style={{ color: TOKEN_COLORS[p.color].base }}>
                {p.color}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Shows the current player's run of sixes; a third six would cancel the roll. */
export function SixStreak({ state }: { state: GameState }) {
  const t = useT();
  const streak = state.status === "active" ? (state.sixStreak ?? 0) : 0;
  if (!state.rules || state.rules.sixCancelAfter === null) return null;
  if (streak < 1) return null;
  const limit = state.rules.sixCancelAfter;
  const name = state.players[state.current]?.name ?? "";
  return (
    <div
      role="status"
      data-testid="six-streak"
      className={`flex items-center justify-center gap-2 rounded-xl px-3 py-1.5 text-xs font-bold ${streak >= limit - 1 ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-800"}`}
    >
      <span>
        {name} · {t("game.sixStreak")}
      </span>
      <span className="flex gap-1" aria-label={`${streak}/${limit - 1}`}>
        {Array.from({ length: limit - 1 }, (_, i) => (
          <span key={i} className={`grid h-5 w-5 place-items-center rounded-md text-[11px] font-black ${i < streak ? "bg-amber-400 text-amber-950" : "bg-gray-200 text-gray-400"}`}>
            6
          </span>
        ))}
      </span>
      {streak >= limit - 1 && <span>{t("game.sixWarn")}</span>}
    </div>
  );
}
