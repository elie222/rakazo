import { useLingui } from "@lingui/react/macro";
import { COMPUTER_BUSY_ERROR } from "@rakazo/contracts";
import { errorCode } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useMemo, useRef, useState } from "react";
import { rpc } from "../api/api";
import { computerBootErrorDetail, errorText } from "../api/user-error";
import type { ComputerStatus } from "./computer";
import { COMPUTER_LIFECYCLE_TIMEOUT_MS, readScreenUrl, SCREEN_URL_OPEN_ATTEMPTS } from "./computer";
import { forgetComputerLoad } from "./computer-load";
import { createComputerRefresh } from "./computer-refresh";

/** A bot's computer status and screen link, kept fresh, and the boot that starts it. */
export function useComputerBoot(botId: string | undefined) {
  const { t } = useLingui();
  const [computer, setComputer] = useState<ComputerStatus | null>(null);
  const [screenUrl, setScreenUrl] = useState<string | null>(null);
  const [error, setErrorState] = useState<string | null>(null);
  const errorRecovery = useRef<{ read: object; kind: "read" | "start" } | null>(null);
  const readIdentity = useMemo(() => ({ botId }), [botId]);
  const setError = useCallback<typeof setErrorState>((value) => {
    errorRecovery.current = null;
    setErrorState(value);
  }, []);
  const [readyBotId, setReadyBotId] = useState<string | null>(null);
  const [bootingCount, setBootingCount] = useState(0);
  const booting = bootingCount > 0;
  const [bootFailed, setBootFailed] = useState(false);

  const refreshController = useMemo(
    () =>
      createComputerRefresh({
        readStatus: () => rpc("computer/status", { botId: botId ?? "" }),
        readScreen: (attempts) =>
          readScreenUrl(() => rpc("computer/screenUrl", { botId: botId ?? "" }), {
            attempts,
          }),
        onStatus: (status) => {
          setComputer(status);
          // Stop and sleep deliver no new reading, so a caption must not keep the last one.
          if (botId && (status.state !== "running" || !status.loadAvailable)) {
            forgetComputerLoad(botId);
          }
          // Another client may have started it since this one failed.
          if (status.state === "running") setBootFailed(false);
          const recovery = errorRecovery.current;
          if (
            recovery?.read === readIdentity &&
            (recovery.kind === "read" || status.state === "running")
          ) {
            setError(null);
          }
        },
        onScreen: setScreenUrl,
        onReady: () => setReadyBotId(botId ?? null),
        onInitialError: (err) => {
          setError(errorText(err));
          errorRecovery.current = { read: readIdentity, kind: "read" };
        },
      }),
    [botId, readIdentity, setError],
  );

  async function bootComputer({
    takeControl,
    showProgress,
    force = false,
  }: {
    takeControl: boolean;
    showProgress: boolean;
    force?: boolean;
  }) {
    if (!botId || !refreshController.isActive()) return false;
    const action = refreshController.beginAction();
    const needsBoot = force || computer?.state !== "running" || !screenUrl;
    let starting = needsBoot;
    const showBooting = showProgress && needsBoot;
    if (showBooting) {
      setBootingCount((count) => count + 1);
      setError(null);
    }
    setBootFailed(false);
    try {
      if (needsBoot) {
        const answered = await rpc(
          "computer/boot",
          { botId },
          { timeoutMs: COMPUTER_LIFECYCLE_TIMEOUT_MS },
        ).then(
          () => true,
          (err: unknown) => {
            // The server keeps booting after the client stops waiting; the status poll takes over.
            if (err instanceof Error && err.name === "TimeoutError") return false;
            throw err;
          },
        );
        if (!answered) return false;
      }
      starting = false;
      if (!action.isActive()) return false;
      if (takeControl) {
        await rpc("computer/takeover", { botId }).catch(async (err: unknown) => {
          if (!(err instanceof Error && err.name === "TimeoutError")) throw err;
          // The server may have granted control after the app stopped waiting: ask what it holds.
          const status = await rpc("computer/status", { botId });
          if (!status.controlLeaseId) throw err;
        });
      }
      if (!action.isActive()) return false;
      await action.refresh({ screenAttempts: SCREEN_URL_OPEN_ATTEMPTS });
      if (!action.isActive()) return false;
      setError(null);
      return true;
    } catch (err) {
      if (!action.isActive()) return false;
      if (starting && errorCode(err) === COMPUTER_BUSY_ERROR) {
        // Another run holds it: the fresh status names the bot instead of a failed start.
        const status = await bestEffort(
          "read busy computer status",
          action.refresh().then((read) => read ?? null),
        );
        if (!action.isActive()) return false;
        // A newer read superseded this one and owns what the screen shows.
        if (status === null) return false;
        if (status?.busyBotName) {
          setError(null);
          return false;
        }
      }
      setError(
        starting
          ? computerBootErrorDetail(err)
          : err instanceof Error && err.name === "TimeoutError"
            ? t`Request timed out`
            : errorText(err, t`Could not open computer`),
      );
      if (starting) errorRecovery.current = { read: readIdentity, kind: "start" };
      setBootFailed(starting);
      throw err;
    } finally {
      if (action.isActive() && showBooting) setBootingCount((count) => count - 1);
      action.finish();
    }
  }

  return {
    computer,
    setComputer,
    screenUrl,
    setScreenUrl,
    error,
    setError,
    readyBotId,
    setReadyBotId,
    booting,
    setBootingCount,
    bootFailed,
    setBootFailed,
    refreshController,
    bootComputer,
  };
}
