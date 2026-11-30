/**
 * Guest trial clock. A visitor who is not signed in can use the site for GUEST_TRIAL seconds (default 3 minutes);
 * then the sign-in popup blocks further use until they sign in.
 *
 * Counted: time the tab is visible and the device is online. The used time is stored in localStorage so reloading the page
 * does not restart it. NOTE: this is a client-side gate — it cannot stop someone who clears site data or uses a private window;
 * it is a conversion nudge, not a security boundary (online multiplayer, friends, leaderboard etc. are protected by the backend anyway).
 */
"use client";

import { create } from "zustand";
import { config } from "@/lib/config";

const KEY = "sapludu-guest-trial";
export const GUEST_TRIAL_MS = config.guestTrialSeconds * 1000;

function load(): number {
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as { usedMs?: number }).usedMs : 0;
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(v, GUEST_TRIAL_MS) : 0;
  } catch {
    return 0;
  }
}

function save(usedMs: number) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ usedMs: Math.round(usedMs), t: Date.now() }));
  } catch {
    /* private mode: the clock then lives only for this page load */
  }
}

interface TrialState {
  usedMs: number;
  ready: boolean;
  init: () => void;
  add: (ms: number) => void;
  persist: () => void;
}

export const useGuestTrial = create<TrialState>()((set, get) => ({
  usedMs: 0,
  ready: false,
  init: () => {
    if (get().ready) return;
    set({ usedMs: load(), ready: true });
  },
  add: (ms) => set((s) => ({ usedMs: Math.min(GUEST_TRIAL_MS, s.usedMs + ms) })),
  persist: () => save(get().usedMs),
}));

export const trialExpired = (usedMs: number) => GUEST_TRIAL_MS > 0 && usedMs >= GUEST_TRIAL_MS;
export const trialRemainingMs = (usedMs: number) => Math.max(0, GUEST_TRIAL_MS - usedMs);
