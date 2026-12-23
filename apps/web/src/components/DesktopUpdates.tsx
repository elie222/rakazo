import { Trans, useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { DesktopUpdateState } from "@rakazo/contracts";
import { CHANGELOG_URL } from "@rakazo/contracts";
import { Button, SectionHeading, Spinner, toast } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { desktopBridge } from "../lib/platform/desktop";

function useDesktopUpdates() {
  const { t } = useLingui();
  const bridge = desktopBridge()?.update;
  const [state, setState] = useState<DesktopUpdateState | null>(null);
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [confirmedCheck, setConfirmedCheck] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failureSeq, setFailureSeq] = useState(0);
  const pending = useRef(false);
  const revision = useRef(0);
  const lastMessage = useRef<string | null>(null);
  const hasChangeSignal = Boolean(bridge?.onChange);

  // Older desktop shells without onChange fall back to a two-second read; new shells push signals.
  const [nextRefresh, setNextRefresh] = useState<object | null>(null);
  async function refresh() {
    if (!bridge) return;
    const started = revision.current;
    try {
      const next = await bridge.state();
      if (started === revision.current && !pending.current) {
        if (next.message && next.message !== lastMessage.current) {
          setFailureSeq((n) => n + 1);
        }
        lastMessage.current = next.message;
        setState((current) =>
          current &&
          Object.entries(next).every(
            ([key, value]) => current[key as keyof DesktopUpdateState] === value,
          )
            ? current
            : next,
        );
        if (next.message || (next.phase !== "ready" && next.phase !== "installing")) {
          setInstalling(false);
        }
      }
    } catch {
      // A disappearing bridge during shutdown should not interrupt the app.
    } finally {
      if (!hasChangeSignal) setNextRefresh({});
    }
  }
  useEffect(() => {
    void refresh();
    if (!bridge?.onChange) return;
    return bridge.onChange(() => void refresh());
  }, [bridge]);
  useTimeout(
    () => void refresh(),
    bridge && !hasChangeSignal && nextRefresh ? 2_000 : null,
    nextRefresh,
  );

  async function act(action: "check" | "install") {
    if (!bridge || pending.current) return;
    pending.current = true;
    revision.current++;
    setBusy(true);
    setError(null);
    if (action === "check") setConfirmedCheck(null);
    if (action === "install") setInstalling(true);
    try {
      const next = await bridge[action]();
      lastMessage.current = next.message;
      setState(next);
      if (
        action === "check" &&
        next.phase === "idle" &&
        !next.message &&
        next.checkedAt !== state?.checkedAt
      ) {
        setConfirmedCheck(next.checkedAt);
      }
      if (next.phase === "error" || action === "install") {
        setError(next.message);
        if (next.phase === "error" || next.message !== null) {
          setFailureSeq((n) => n + 1);
        }
      }
      if (
        action === "install" &&
        (next.message !== null || (next.phase !== "installing" && next.phase !== "ready"))
      ) {
        setInstalling(false);
      }
    } catch {
      if (action === "install") setInstalling(false);
      setError(t`Could not complete the update. Try again.`);
      setFailureSeq((n) => n + 1);
    } finally {
      revision.current++;
      pending.current = false;
      setBusy(false);
    }
  }
  return {
    state,
    busy,
    installing: state?.phase === "installing" || installing,
    error,
    failureSeq,
    act,
    confirmedCheck,
  };
}

const UpdatesContext = createContext<ReturnType<typeof useDesktopUpdates> | null>(null);

const DESKTOP_UPDATE_TOAST = "desktop-update";

export function DesktopUpdatesProvider({ children }: { children: ReactNode }) {
  const updates = useDesktopUpdates();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const { state, error, failureSeq } = updates;
  const failureMessage = error ?? state?.message ?? null;
  useEffect(() => {
    if (failureSeq > 0) setDismissed(null);
  }, [failureSeq]);
  const prompt = Boolean(
    state &&
      (state.phase === "ready" || (failureMessage && state.availableVersion)) &&
      dismissed !== state.availableVersion,
  );
  // Keep the toast up while a retry or install runs, so a quick failure reuses it instead of
  // racing its dismissal.
  const [shown, setShown] = useState(false);
  const visible = prompt || (shown && (updates.busy || updates.installing));
  useEffect(() => {
    setShown(visible);
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    // The app's Toaster renders inside this provider, so the toast reads live state from context.
    toast.custom(() => <DesktopUpdatePrompt onLater={setDismissed} />, {
      id: DESKTOP_UPDATE_TOAST,
      duration: Number.POSITIVE_INFINITY,
      dismissible: false,
    });
    return () => {
      toast.dismiss(DESKTOP_UPDATE_TOAST);
    };
  }, [visible]);
  return <UpdatesContext.Provider value={updates}>{children}</UpdatesContext.Provider>;
}

function DesktopUpdatePrompt({ onLater }: { onLater: (version: string | null) => void }) {
  const { t } = useLingui();
  const updates = useContext(UpdatesContext);
  if (!updates?.state) return null;
  const { state, busy, installing, error, act } = updates;
  return (
    <aside
      aria-label={t`Desktop update`}
      className="w-full rounded-xl border border-border bg-card p-3 text-card-foreground shadow-lg"
    >
      <div className="flex items-center gap-2">
        <Button
          disabled={busy || installing}
          onClick={() => void act(state.phase === "ready" ? "install" : "check")}
        >
          {installing ? (
            <>
              <Spinner aria-hidden="true" />
              <Trans>Restarting…</Trans>
            </>
          ) : state.phase === "ready" ? (
            <Trans>Restart to update</Trans>
          ) : (
            <Trans>Check for updates</Trans>
          )}
        </Button>
        <Button
          variant="ghost"
          disabled={busy || installing}
          onClick={() => onLater(state.availableVersion)}
        >
          <Trans>Later</Trans>
        </Button>
      </div>
      {error || state.message ? (
        <p role="status" className="mt-2 text-body">
          {error ?? state.message}
        </p>
      ) : null}
    </aside>
  );
}

export function useSidebarUpdate() {
  const updates = useContext(UpdatesContext);
  const phase = updates?.state?.phase;
  const downloading = phase === "available" || phase === "downloading";
  const installing = phase === "installing" || Boolean(updates?.installing);
  const percent = downloading ? Math.max(0, Math.min(100, updates?.state?.percent ?? 0)) : null;
  return {
    available: downloading || phase === "ready" || installing,
    downloading,
    installing,
    percent,
    busy: updates?.busy ?? false,
    install: () => {
      void updates?.act("install");
    },
  };
}

export function DesktopUpdateSection() {
  const updates = useContext(UpdatesContext);
  if (!updates?.state) return null;
  const { state, busy, installing, error, act, confirmedCheck } = updates;
  const ready = state.phase === "ready";
  const downloading = state.phase === "available" || state.phase === "downloading";
  return (
    <section
      data-testid="desktop-update-settings"
      className="rounded-xl border border-border px-4 py-4"
    >
      <SectionHeading variant="heading">
        <Trans>Desktop app</Trans>
      </SectionHeading>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3 text-body text-muted-foreground">
          <span>v{state.currentVersion}</span>
          <a
            href={CHANGELOG_URL}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4 hover:text-foreground"
          >
            <Trans>Changelog</Trans>
          </a>
        </div>
        <Button
          variant="outline"
          disabled={busy || installing || downloading || state.phase === "checking"}
          onClick={() => void act(ready ? "install" : "check")}
        >
          {installing ? (
            <>
              <Spinner aria-hidden="true" />
              <Trans>Restarting…</Trans>
            </>
          ) : ready ? (
            <Trans>Restart to update</Trans>
          ) : downloading ? (
            <Trans>Downloading…</Trans>
          ) : busy || state.phase === "checking" ? (
            <Trans>Checking…</Trans>
          ) : (
            <Trans>Check for updates</Trans>
          )}
        </Button>
      </div>
      <p role="status" className="mt-2 text-body text-muted-foreground">
        {error ??
          state.message ??
          (downloading ? (
            `${state.percent ?? 0}%`
          ) : state.phase === "idle" && confirmedCheck && state.checkedAt === confirmedCheck ? (
            <Trans>Up to date</Trans>
          ) : null)}
      </p>
    </section>
  );
}
