/**
 * Sapludu — online lobby building blocks: room creation form, host settings, team roster, invitations,
 * public room list and online players. Display-only information plus game actions; there is no player-to-player
 * messaging of any kind.
 */
"use client";

import { useEffect, useState } from "react";
import { useOnlineStore, type LobbyOverview, type RoomSettings, type RoomState } from "@/stores/online-store";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { sound } from "@/lib/sound";
import { teamStyle } from "@/lib/teams";
import { TOKEN_COLORS } from "@/components/board/token";
import { UserAvatar } from "@/components/ui/user-avatar";
import { Button } from "@/components/ui/button";
import { Scale, UserPlus, Globe2, Users } from "lucide-react";

type Layout = "2x2" | "2x3" | "3x2";
const LAYOUTS: Record<Layout, { maxPlayers: number; teamCount: number }> = {
  "2x2": { maxPlayers: 4, teamCount: 2 },
  "2x3": { maxPlayers: 6, teamCount: 2 },
  "3x2": { maxPlayers: 6, teamCount: 3 },
};
const layoutOf = (maxPlayers: number, teamCount: number): Layout =>
  (Object.keys(LAYOUTS) as Layout[]).find((k) => LAYOUTS[k].maxPlayers === maxPlayers && LAYOUTS[k].teamCount === teamCount) ?? "2x2";

function Chip({ active, onClick, disabled, children, testId }: { active: boolean; onClick?: () => void; disabled?: boolean; children: React.ReactNode; testId?: string }) {
  return (
    <button
      type="button"
      disabled={disabled}
      data-testid={testId}
      aria-pressed={active}
      onClick={() => {
        sound.play("click");
        onClick?.();
      }}
      className={`rounded-xl border-2 px-3 py-2 text-sm font-bold transition disabled:cursor-default ${
        active ? "border-emerald-600 bg-emerald-50 text-emerald-800" : "border-gray-200 bg-white text-gray-600 enabled:hover:border-emerald-300"
      } ${disabled && !active ? "opacity-50" : ""}`}
    >
      {children}
    </button>
  );
}

/** Reusable settings controls: used by the create form (local state) and by the lobby (host edits live room settings). */
export function SettingsControls({
  value,
  onChange,
  readOnly = false,
  playerCount = 0,
}: {
  value: Required<RoomSettings>;
  onChange: (patch: RoomSettings) => void;
  readOnly?: boolean;
  playerCount?: number;
}) {
  const t = useT();
  const layout = layoutOf(value.maxPlayers, value.teamCount);
  return (
    <div className="space-y-3" data-testid="room-settings">
      <div>
        <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-gray-400">{t("online.mode")}</p>
        <div className="flex gap-2">
          <Chip testId="mode-individual" active={value.mode === "individual"} disabled={readOnly} onClick={() => onChange({ mode: "individual" })}>
            {t("online.mode.individual")}
          </Chip>
          <Chip testId="mode-team" active={value.mode === "team"} disabled={readOnly} onClick={() => onChange({ mode: "team", ...(value.mode === "team" ? {} : LAYOUTS[playerCount > 4 ? "2x3" : "2x2"]) })}>
            {t("online.mode.team")}
          </Chip>
        </div>
      </div>

      {value.mode === "individual" ? (
        <div>
          <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-gray-400">{t("online.sizeLabel")}</p>
          <div className="flex flex-wrap gap-2">
            {[2, 3, 4, 5, 6].map((n) => (
              <Chip key={n} testId={`size-${n}`} active={value.maxPlayers === n} disabled={readOnly || n < playerCount} onClick={() => onChange({ maxPlayers: n })}>
                {n}
              </Chip>
            ))}
          </div>
        </div>
      ) : (
        <>
          <div>
            <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-gray-400">{t("online.teamCount")}</p>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              {(Object.keys(LAYOUTS) as Layout[]).map((k) => (
                <Chip key={k} testId={`layout-${k}`} active={layout === k} disabled={readOnly || LAYOUTS[k].maxPlayers < playerCount} onClick={() => onChange(LAYOUTS[k])}>
                  {t(`online.layout.${k}` as never)}
                </Chip>
              ))}
            </div>
          </div>
          <div>
            <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-gray-400">{t("online.winRule")}</p>
            <div className="flex flex-col gap-2 sm:flex-row">
              {(["first", "all"] as const).map((w) => (
                <Chip key={w} testId={`win-${w}`} active={value.teamWin === w} disabled={readOnly} onClick={() => onChange({ teamWin: w })}>
                  {t(`online.win.${w}` as never)}
                </Chip>
              ))}
            </div>
          </div>
        </>
      )}

      <div>
        <p className="mb-1.5 text-xs font-bold uppercase tracking-wide text-gray-400">{t("online.visibility")}</p>
        <div className="flex flex-col gap-2 sm:flex-row">
          {(["private", "public"] as const).map((v) => (
            <Chip key={v} testId={`vis-${v}`} active={value.visibility === v} disabled={readOnly} onClick={() => onChange({ visibility: v })}>
              {t(`online.${v}` as never)}
            </Chip>
          ))}
        </div>
      </div>
    </div>
  );
}

export function CreateRoomForm() {
  const t = useT();
  const createRoom = useOnlineStore((s) => s.createRoom);
  const [cfg, setCfg] = useState<Required<RoomSettings>>({ maxPlayers: 4, mode: "individual", teamCount: 2, teamWin: "first", visibility: "private" });
  const apply = (patch: RoomSettings) => setCfg((c) => ({ ...c, ...patch }));
  return (
    <div className="space-y-3">
      <SettingsControls value={cfg} onChange={apply} />
      <p className="rounded-xl bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-900">{t("online.traditional")}</p>
      <Button
        data-testid="create-room"
        className="w-full bg-emerald-600 text-base font-black hover:bg-emerald-700"
        onClick={() => {
          sound.play("click");
          createRoom(cfg.mode === "team" ? cfg : { maxPlayers: cfg.maxPlayers, mode: "individual", teamWin: cfg.teamWin, visibility: cfg.visibility });
        }}
      >
        {t("online.createBtn")}
      </Button>
    </div>
  );
}

/** Host controls for the live room (everyone else sees the same settings read-only). */
export function RoomSettingsPanel({ room, isHost }: { room: RoomState; isHost: boolean }) {
  const t = useT();
  const setRoomSettings = useOnlineStore((s) => s.setRoomSettings);
  return (
    <div className="space-y-2 rounded-3xl border border-gray-200 bg-white p-5 shadow-lg">
      <p className="text-sm font-bold text-gray-700">{t("online.settings")}</p>
      <SettingsControls
        value={{ maxPlayers: room.maxPlayers, mode: room.mode, teamCount: room.teamCount || 2, teamWin: room.teamWin, visibility: room.visibility }}
        onChange={(p) => setRoomSettings(p)}
        readOnly={!isHost}
        playerCount={room.players.length}
      />
      {!isHost && <p className="text-[11px] text-gray-400">{t("online.hostOnlySettings")}</p>}
    </div>
  );
}

/** Team columns: who is on which team, free slots, switching teams and (host) manual assignment + auto-balance. */
export function TeamRoster({ room, mySessionId }: { room: RoomState; mySessionId: string | null }) {
  const t = useT();
  const setTeam = useOnlineStore((s) => s.setTeam);
  const assignTeam = useOnlineStore((s) => s.assignTeam);
  const balanceTeams = useOnlineStore((s) => s.balanceTeams);
  const me = room.players.find((p) => p.sessionId === mySessionId);
  const isHost = me?.isHost ?? false;
  const teams = Array.from({ length: room.teamCount }, (_, i) => i);
  const unassigned = room.players.filter((p) => p.team === null);

  const row = (p: RoomState["players"][number]) => (
    <li key={p.sessionId} data-testid="roster-row" data-player={p.userId ?? ""} className="flex items-center gap-2 rounded-lg bg-white/80 px-2 py-1.5">
      <span className="relative">
        <UserAvatar name={p.displayName} picture={p.picture} className="h-8 w-8" textClass="text-[11px]" />
        <span className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-white" style={{ backgroundColor: TOKEN_COLORS[p.color].base }} aria-hidden />
      </span>
      <span className="min-w-0 flex-1 truncate text-sm font-bold text-gray-800">
        {p.displayName}
        {p.isHost && <span className="ml-1 rounded bg-amber-100 px-1 text-[9px] font-black text-amber-700">{t("online.host")}</span>}
        {p.sessionId === mySessionId && <span className="ml-1 rounded bg-emerald-100 px-1 text-[9px] font-black text-emerald-700">{t("online.you")}</span>}
        {!p.connected && <span className="ml-1 text-[10px] font-semibold text-red-500">{t("common.offline")}</span>}
      </span>
      <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-black ${p.ready || p.isHost ? "bg-emerald-100 text-emerald-700" : "bg-gray-200 text-gray-500"}`}>
        {p.ready || p.isHost ? "✓" : "…"}
      </span>
      {isHost && (
        <span className="flex shrink-0 gap-1" aria-label={t("online.assignTo")}>
          {teams
            .filter((tm) => tm !== p.team)
            .map((tm) => (
              <button
                key={tm}
                type="button"
                title={`${t("online.assignTo")} ${t("team.name")} ${teamStyle(tm)?.letter}`}
                data-testid={`assign-${tm}`}
                onClick={() => assignTeam(p.userId ?? "", tm)}
                className="grid h-6 w-6 place-items-center rounded-full text-[10px] font-black text-white"
                style={{ background: teamStyle(tm)?.color }}
              >
                {teamStyle(tm)?.letter}
              </button>
            ))}
        </span>
      )}
    </li>
  );

  return (
    <div className="space-y-3" data-testid="team-roster">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" style={room.teamCount === 2 ? undefined : undefined}>
        {teams.map((tm) => {
          const ts = teamStyle(tm)!;
          const members = room.players.filter((p) => p.team === tm);
          const free = room.teamCap - members.length;
          const mine = me?.team === tm;
          return (
            <section key={tm} data-team={tm} className="rounded-2xl border-2 p-3" style={{ borderColor: ts.color, background: ts.soft }}>
              <header className="mb-2 flex items-center justify-between">
                <h3 className="flex items-center gap-1.5 text-sm font-black" style={{ color: ts.text }}>
                  <span className="grid h-6 w-6 place-items-center rounded-full text-xs text-white" style={{ background: ts.color }}>
                    {ts.letter}
                  </span>
                  {t("team.name")} {ts.letter}
                </h3>
                <span className="text-[11px] font-bold text-gray-500">
                  {members.length}/{room.teamCap} · {free} {t("online.teamSlotsFree")}
                </span>
              </header>
              <ul className="space-y-1.5">
                {members.map(row)}
                {Array.from({ length: Math.max(0, free) }, (_, i) => (
                  <li key={`free-${i}`} className="rounded-lg border border-dashed border-gray-300 px-2 py-2 text-center text-xs text-gray-400">
                    —
                  </li>
                ))}
              </ul>
              {me && !mine && free > 0 && (
                <Button size="sm" variant="outline" data-testid={`join-team-${tm}`} className="mt-2 w-full" onClick={() => setTeam(tm)}>
                  {t("online.joinTeam")}
                </Button>
              )}
            </section>
          );
        })}
      </div>
      {unassigned.length > 0 && (
        <section className="rounded-2xl border-2 border-dashed border-gray-300 p-3">
          <h3 className="mb-1.5 text-xs font-black uppercase text-gray-500">{t("online.unassigned")}</h3>
          <ul className="space-y-1.5">{unassigned.map(row)}</ul>
        </section>
      )}
      {isHost && (
        <Button type="button" variant="outline" data-testid="balance-teams" className="w-full" onClick={() => balanceTeams()}>
          <Scale className="mr-2 h-4 w-4" /> {t("online.balance")}
        </Button>
      )}
    </div>
  );
}

/** Invite friends or any online player (to a team in team matches). Invitations carry no text. */
export function InvitePanel({ room, mySessionId, lobby }: { room: RoomState; mySessionId: string | null; lobby: LobbyOverview | null }) {
  const t = useT();
  const invite = useOnlineStore((s) => s.invite);
  const me = room.players.find((p) => p.sessionId === mySessionId);
  const isHost = me?.isHost ?? false;
  const [friends, setFriends] = useState<{ id: string; displayName: string; picture: string; avatar: string }[]>([]);
  const [sent, setSent] = useState<Record<string, boolean>>({});
  const [team, setTeam] = useState<number | null>(null);
  useEffect(() => {
    api<{ friends: typeof friends }>("friends.list", {}, { retry: true }).then((d) => setFriends(d.friends)).catch(() => {});
  }, []);
  const targetTeam = room.mode === "team" ? (isHost ? (team ?? me?.team ?? 0) : (me?.team ?? 0)) : null;
  if (room.players.length >= room.maxPlayers) return null;
  if (room.mode !== "team" && !isHost) return null;

  const inRoom = (id: string) => room.players.some((p) => p.userId === id);
  const friendIds = new Set(friends.map((f) => f.id));
  const people = [
    ...friends.filter((f) => !inRoom(f.id)).map((f) => ({ id: f.id, name: f.displayName, picture: f.picture, group: "friends" as const })),
    ...(lobby?.online ?? []).filter((o) => o.state === "idle" && o.id !== mySessionId && !inRoom(o.id) && !friendIds.has(o.id)).map((o) => ({ id: o.id, name: o.name, picture: o.picture, group: "online" as const })),
  ];
  return (
    <div className="border-t border-gray-100 pt-3" data-testid="invite-panel">
      <p className="mb-1.5 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-gray-400">
        <UserPlus className="h-3.5 w-3.5" /> {t("online.invitePanelTitle")}
        {room.mode === "team" && targetTeam !== null && <span style={{ color: teamStyle(targetTeam)?.color }}>→ {t("team.name")} {teamStyle(targetTeam)?.letter}</span>}
      </p>
      {room.mode === "team" && isHost && (
        <div className="mb-2 flex items-center gap-1.5 text-xs text-gray-500">
          {t("online.inviteToTeam")}:
          {Array.from({ length: room.teamCount }, (_, i) => (
            <button key={i} type="button" onClick={() => setTeam(i)} className={`h-6 w-6 rounded-full text-[10px] font-black text-white ${targetTeam === i ? "ring-2 ring-offset-1" : "opacity-60"}`} style={{ background: teamStyle(i)?.color }}>
              {teamStyle(i)?.letter}
            </button>
          ))}
        </div>
      )}
      {people.length === 0 ? (
        <p className="text-xs text-gray-400">{t("online.noFriends")}</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {people.map((f) => (
            <button
              key={f.id}
              type="button"
              disabled={sent[f.id]}
              data-testid="invite-target"
              onClick={() => {
                sound.play("click");
                invite(f.id, targetTeam);
                setSent((m) => ({ ...m, [f.id]: true }));
              }}
              className="flex items-center gap-1.5 rounded-full border border-gray-200 bg-white py-1 pl-1 pr-3 text-xs font-bold text-gray-700 shadow-sm transition hover:bg-emerald-50 disabled:opacity-50"
              title={f.group === "friends" ? t("online.invitesFriendsLabel") : t("online.invitesOnlineLabel")}
            >
              <UserAvatar name={f.name} picture={f.picture} className="h-6 w-6" textClass="text-[10px]" />
              {sent[f.id] ? "✓" : "+"} {f.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Public rooms (live) + players currently online. Names and pictures only. */
export function LobbyOverviewPanel({ lobby, onJoin }: { lobby: LobbyOverview | null; onJoin: (code: string) => void }) {
  const t = useT();
  return (
    <div className="space-y-4">
      <section className="rounded-3xl border border-gray-200 bg-white p-5 shadow-lg" data-testid="public-rooms">
        <h2 className="mb-2 flex items-center gap-2 text-sm font-black text-gray-800">
          <Globe2 className="h-4 w-4 text-emerald-600" /> {t("online.publicRooms")}
        </h2>
        {!lobby || lobby.rooms.length === 0 ? (
          <p className="text-sm text-gray-500">{t("online.noPublicRooms")}</p>
        ) : (
          <ul className="space-y-2">
            {lobby.rooms.map((r) => (
              <li key={r.code} data-testid="public-room" className="flex items-center gap-3 rounded-xl border border-gray-100 bg-gray-50 px-3 py-2">
                <UserAvatar name={r.hostName} picture={r.hostPicture} className="h-9 w-9" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-bold text-gray-800">{r.hostName}</p>
                  <p className="text-[11px] text-gray-500">
                    {r.mode === "team" ? `${r.teamCount} ${t("online.teamsOf")} · ${t(r.teamWin === "all" ? "online.wins.allShort" : "online.wins.firstShort")}` : t("online.mode.individual")}
                  </p>
                </div>
                <span className="rounded-full bg-emerald-100 px-2 py-1 text-xs font-black text-emerald-800">
                  {r.players}/{r.maxPlayers}
                </span>
                <Button size="sm" disabled={r.full} className="bg-emerald-600 hover:bg-emerald-700" onClick={() => onJoin(r.code)}>
                  {t("online.joinPublic")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-3xl border border-gray-200 bg-white p-5 shadow-lg" data-testid="online-players">
        <h2 className="mb-2 flex items-center gap-2 text-sm font-black text-gray-800">
          <Users className="h-4 w-4 text-emerald-600" /> {t("online.onlinePlayers")} ({lobby?.onlineCount ?? 0})
        </h2>
        <ul className="flex flex-wrap gap-2">
          {(lobby?.online ?? []).slice(0, 40).map((o) => (
            <li key={o.id} className="flex items-center gap-1.5 rounded-full border border-gray-200 bg-gray-50 py-1 pl-1 pr-2.5 text-xs">
              <UserAvatar name={o.name} picture={o.picture} className="h-6 w-6" textClass="text-[10px]" />
              <span className="max-w-[110px] truncate font-bold text-gray-700">{o.name}</span>
              <span className={`text-[10px] font-semibold ${o.state === "idle" ? "text-emerald-600" : "text-gray-400"}`}>{t(`online.state.${o.state}` as never)}</span>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-[11px] text-gray-400">{t("online.noMessaging")}</p>
      </section>
    </div>
  );
}
