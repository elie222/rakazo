import { t } from "@lingui/core/macro";
import { Alert, AppState, Platform } from "react-native";
import type { ApiRequestContext } from "../api/api";
import { captureApiRequestContext, currentApiBase } from "../api/api";
import { currentSessionGeneration } from "../api/session";

type ConfirmationTransport = {
  prepare(
    targetId: string,
    context: ApiRequestContext,
    signal: AbortSignal,
  ): Promise<{ status: "confirmed" | "rejected" } | { status: "pending"; challenge: string }>;
  confirm(
    targetId: string,
    challenge: string,
    context: ApiRequestContext,
    signal: AbortSignal,
  ): Promise<boolean>;
};

type PairedTarget = { deviceId: string; isCurrent: () => boolean };

type UsageGrantTransport = {
  prepareUsageGrant(
    targetId: string,
    context: ApiRequestContext,
    signal: AbortSignal,
  ): Promise<{ status: "already-granted" | "denied" } | { status: "pending"; challenge: string }>;
  confirmUsageGrant: ConfirmationTransport["confirm"];
};

type Scope = "device-consent" | "usage-grant";

export function confirmAndroidTargetUsage(target: PairedTarget, transport: ConfirmationTransport) {
  return runConfirmation(target, transport, "device-consent");
}

/** This separate action-specific Allow must not be derived from the device-consent dialog. */
export function confirmAndroidUsageGrant(target: PairedTarget, transport: UsageGrantTransport) {
  return runConfirmation(
    target,
    {
      prepare: async (...args) => {
        const result = await transport.prepareUsageGrant(...args);
        if (result.status === "pending") return result;
        return { status: result.status === "already-granted" ? "confirmed" : "rejected" };
      },
      confirm: (...args) => transport.confirmUsageGrant(...args),
    },
    "usage-grant",
  );
}

async function runConfirmation(
  target: PairedTarget,
  transport: ConfirmationTransport,
  scope: Scope,
): Promise<"confirmed" | "declined" | "unavailable"> {
  if (Platform.OS !== "android" || AppState.currentState !== "active") return "unavailable";
  const { deviceId, isCurrent } = target;
  const server = currentApiBase();
  const generation = currentSessionGeneration();
  const visit = new AbortController();
  const listener = AppState.addEventListener("change", (state) => {
    if (state !== "active") visit.abort();
  });
  const current = () =>
    !visit.signal.aborted &&
    AppState.currentState === "active" &&
    currentApiBase() === server &&
    currentSessionGeneration() === generation &&
    isCurrent();
  try {
    if (!current()) return "unavailable";
    const context = await captureApiRequestContext(null);
    if (
      !current() ||
      context.apiBase !== server ||
      context.sessionGeneration !== generation ||
      !context.headers.authorization
    )
      return "unavailable";
    const prepared = await transport.prepare(deviceId, context, visit.signal);
    if (!current()) return "unavailable";
    if (prepared.status === "confirmed") return "confirmed";
    if (prepared.status !== "pending") return "unavailable";

    const approved = await showUsageConfirmation(visit.signal, scope);
    if (!current()) return "unavailable";
    if (!approved) return "declined";
    const stored = await transport.confirm(deviceId, prepared.challenge, context, visit.signal);
    return stored && current() ? "confirmed" : "unavailable";
  } catch (error) {
    if (!current()) return "unavailable";
    throw error;
  } finally {
    listener.remove();
  }
}

function showUsageConfirmation(signal: AbortSignal, scope: Scope): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (approved: boolean) => {
      signal.removeEventListener("abort", cancel);
      resolve(approved);
    };
    const cancel = () => finish(false);
    signal.addEventListener("abort", cancel, { once: true });
    Alert.alert(
      scope === "usage-grant"
        ? t`Allow Rakazo to read today's app usage?`
        : t`Allow this phone to provide app usage?`,
      scope === "usage-grant"
        ? t`Rakazo can request today's total usage for an app on this phone. You can revoke access later.`
        : t`Rakazo still needs separate permission to read app usage.`,
      [
        { text: t`Cancel`, style: "cancel", onPress: cancel },
        { text: t`Allow`, onPress: () => finish(true) },
      ],
      { cancelable: true, onDismiss: cancel },
    );
  });
}
