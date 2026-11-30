/**
 * Guest trial UI: a slim countdown in the last 30 seconds and the sign-in popup that appears when the free preview ends.
 * The popup cannot be dismissed (no close button, Escape / outside clicks are ignored) — it closes only when the visitor signs in.
 */
"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, ShieldCheck, Timer } from "lucide-react";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/auth-store";
import { useUiStore } from "@/stores/ui-store";
import { usePwaStore } from "@/lib/pwa";
import { useT } from "@/lib/i18n";
import { ApiError } from "@/lib/api";
import { isBackendConfigured } from "@/lib/config";
import { renderGoogleButton } from "@/lib/google";
import { GUEST_TRIAL_MS, trialExpired, trialRemainingMs, useGuestTrial } from "@/lib/guest-trial";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

/** Runs the clock. Mount once. Returns whether the trial applies to this visitor right now. */
export function useGuestTrialClock(): boolean {
  const user = useAuthStore((s) => s.user);
  const loaded = useAuthStore((s) => s.loaded);
  const online = usePwaStore((s) => s.online);
  const init = useGuestTrial((s) => s.init);
  const add = useGuestTrial((s) => s.add);
  const persist = useGuestTrial((s) => s.persist);
  // not enforced when disabled (0), when sign-in is not configured (nobody could sign in), or for signed-in players
  const applies = GUEST_TRIAL_MS > 0 && isBackendConfigured && loaded && !user;

  useEffect(() => {
    init();
  }, [init]);

  useEffect(() => {
    if (!applies) return;
    let last = Date.now();
    const id = setInterval(() => {
      const now = Date.now();
      const dt = Math.min(now - last, 2500); // a sleeping/throttled tab never adds a big jump
      last = now;
      if (document.visibilityState !== "visible" || !online) return; // hidden tab or offline: the clock is paused
      if (trialExpired(useGuestTrial.getState().usedMs)) return;
      add(dt);
    }, 1000);
    const save = () => persist();
    const saver = setInterval(save, 3000);
    document.addEventListener("visibilitychange", save);
    window.addEventListener("pagehide", save);
    return () => {
      clearInterval(id);
      clearInterval(saver);
      document.removeEventListener("visibilitychange", save);
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [applies, online, add, persist]);

  return applies;
}

const fmt = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function GuestTrialBanner({ applies }: { applies: boolean }) {
  const t = useT();
  const usedMs = useGuestTrial((s) => s.usedMs);
  const view = useUiStore((s) => s.view);
  const navigate = useUiStore((s) => s.navigate);
  const remaining = trialRemainingMs(usedMs);
  if (!applies || view === "auth" || trialExpired(usedMs) || remaining > 30_000) return null;
  return (
    <div role="status" data-testid="guest-countdown" className="flex items-center justify-center gap-3 bg-amber-500 px-3 py-1.5 text-xs font-bold text-amber-950">
      <Timer className="h-4 w-4 shrink-0" aria-hidden />
      <span>
        {t("guest.countdown")} {fmt(remaining)}
      </span>
      <Button size="sm" variant="secondary" className="h-6 px-2 text-xs" onClick={() => navigate("auth")}>
        {t("guest.signInNow")}
      </Button>
    </div>
  );
}

export function GuestTrialModal({ applies }: { applies: boolean }) {
  const t = useT();
  const usedMs = useGuestTrial((s) => s.usedMs);
  const view = useUiStore((s) => s.view);
  const language = useUiStore((s) => s.language);
  const online = usePwaStore((s) => s.online);
  const loginWithGoogle = useAuthStore((s) => s.loginWithGoogle);
  const open = applies && trialExpired(usedMs) && view !== "auth"; // on the sign-in page itself no second popup is needed
  const holder = useRef<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !online) return;
    let cancelled = false;
    // the dialog content mounts a tick after `open` — wait for the holder element
    const timer = setTimeout(() => {
      if (!holder.current) return;
      renderGoogleButton(
        holder.current,
        async (idToken) => {
          setBusy(true);
          setError(null);
          try {
            const { isNew } = await loginWithGoogle(idToken);
            toast.success(isNew ? t("auth.welcomeNew") : t("auth.success.loggedIn"));
            // the popup closes by itself: `applies` becomes false once the user is set — the visitor stays exactly where they were
          } catch (e) {
            setError(e instanceof ApiError && e.message ? e.message : t("auth.err.generic"));
          } finally {
            setBusy(false);
          }
        },
        { locale: language === "bn" ? "bn" : "en", width: 280 },
      ).catch(() => {
        if (!cancelled) setError(t("auth.google.loadError"));
      });
    }, 50);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, online, language, loginWithGoogle, t]);

  return (
    <Dialog open={open}>
      <DialogContent
        showCloseButton={false}
        data-testid="guest-trial-modal"
        className="max-w-sm"
        onEscapeKeyDown={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <div className="mx-auto mb-1 grid h-14 w-14 place-items-center rounded-2xl bg-emerald-100 text-3xl" aria-hidden>
            🐍
          </div>
          <DialogTitle className="text-center text-xl font-black">{t("guest.endedTitle")}</DialogTitle>
          <DialogDescription className="text-center">{t("guest.endedBody")}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-[48px] flex-col items-center gap-2">
          {!online ? (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-center text-sm text-amber-800">{t("auth.err.offline")}</p>
          ) : busy ? (
            <div className="flex items-center gap-2 py-2 text-sm font-semibold text-emerald-700" role="status">
              <Loader2 className="h-4 w-4 animate-spin" /> {t("auth.working")}
            </div>
          ) : (
            <div ref={holder} className="flex justify-center" data-testid="trial-google-button" />
          )}
          {error && (
            <p className="w-full rounded-lg bg-red-50 px-3 py-2 text-center text-sm text-red-700" role="alert">
              {error}
            </p>
          )}
        </div>
        <p className="flex items-start gap-2 text-xs text-gray-500">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
          <span>{t("auth.google.privacy")}</span>
        </p>
      </DialogContent>
    </Dialog>
  );
}
