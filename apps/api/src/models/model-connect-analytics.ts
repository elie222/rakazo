import type { ProductAnalytics } from "@rakazo/adapter-kit";
import type { PiOAuthEnded, PiOAuthMeasure, PiOAuthPending } from "@rakazo/adapters";
import { listPiCatalog, ModelCheckError } from "@rakazo/adapters";
import type {
  Actor,
  AnalyticsErrorKind,
  AnalyticsModelConnectMethod,
  AnalyticsModelSignInFlow,
  AnalyticsModelSignInStep,
} from "@rakazo/contracts";
import {
  AnalyticsSurface,
  canonicalPiProviderId,
  GOOGLE_KEY_AUTHENTICATION_ERROR,
  MODEL_KEY_REJECTED_ERROR,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import { normalizeRunError } from "@rakazo/core";
import { Prisma, rememberStarterCreditFailure } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { modelSetup } from "../routes/shared.js";

type ConnectMethod = Exclude<AnalyticsModelConnectMethod, "compatible">;

type ModelConnectOutcome =
  | { name: "model_connect_started"; appVersion?: string }
  | { name: "model_connected"; flow?: AnalyticsModelSignInFlow; durationMs?: number }
  | { name: "model_connect_failed"; error: unknown };

/** Where a try began and which of the person's tries it is. */
type ModelConnectTry = { surface?: AnalyticsSurface; attempt?: number };

/** The app a try began in, as its client reports it. */
export type ModelConnectClient = { surface?: AnalyticsSurface; appVersion?: string };

type ModelConnectRecorder = (
  provider: string | undefined,
  outcome: ModelConnectOutcome,
) => void | Promise<void>;

function readSetup(deps: RouterDeps, actor: Actor) {
  return bestEffort("model connect measurement", modelSetup(deps, actor));
}

function recorder(
  analytics: ProductAnalytics,
  userId: string,
  method: ConnectMethod,
  attempted: ModelConnectTry,
  starter?: RouterDeps["prisma"],
): ModelConnectRecorder {
  return (provider, outcome) => {
    const properties = { ...modelConnectProperties(provider, method), ...attempted };
    if (outcome.name === "model_connect_failed") {
      const errorKind = modelConnectErrorKind(outcome.error);
      analytics.capture(userId, { name: outcome.name, ...properties, errorKind });
      const { attempt, surface } = attempted;
      if (starter && attempt && surface) {
        return bestEffort(
          "remember starter credit failure",
          rememberStarterCreditFailure(starter, userId, {
            ...properties,
            attempt,
            surface,
            errorKind,
          }),
        );
      }
    } else analytics.capture(userId, { ...outcome, ...properties });
  };
}

/**
 * Records the outcome of a sign-in that was measured when it began. It stays measured to
 * its end, whatever else its person connects meanwhile; one that was not is never recorded.
 */
export function signInRecorder(
  analytics: ProductAnalytics | undefined,
  userId: string,
  measure: PiOAuthMeasure | undefined,
): ModelConnectRecorder {
  if (!analytics || !measure) return () => {};
  return recorder(analytics, userId, "oauth", signInTry(measure));
}

/**
 * Measures the "Connect a model" step: only while the user needs a model or only has starter credits, so
 * later settings edits stay out of the funnel. Begins a measured try: numbers it for the
 * person and records that it started. `measure` is what a sign-in carries so its later
 * steps are reported; absent when the try is not measured.
 */
export async function startModelConnect(
  deps: RouterDeps,
  actor: Actor,
  method: ConnectMethod,
  provider: string | undefined,
  { surface, appVersion }: ModelConnectClient,
): Promise<{ record: ModelConnectRecorder; measure?: PiOAuthMeasure }> {
  const analytics = deps.analytics;
  const setup = analytics && (await readSetup(deps, actor));
  if (!analytics || !(setup?.needsModel || setup?.starterCredits)) return { record: () => {} };
  const counted = await bestEffort(
    "model connect try number",
    deps.prisma.user.update({
      where: { id: actor.userId },
      // A newer try replaces a credits choice still waiting for its purchase.
      data: {
        modelConnectStarts: { increment: 1 },
        pendingCreditsConnect: null,
        starterCreditRecovery: Prisma.DbNull,
      },
      select: { modelConnectStarts: true },
    }),
  );
  // A try that could not be numbered is left out whole, so none starts without an outcome.
  if (!counted) return { record: () => {} };
  const attempt = counted.modelConnectStarts;
  const tried = { ...(surface ? { surface } : {}), attempt };
  const record = recorder(
    analytics,
    actor.userId,
    method,
    tried,
    setup.starterCredits ? deps.prisma : undefined,
  );
  record(provider, { name: "model_connect_started", ...(appVersion ? { appVersion } : {}) });
  return { record, measure: tried };
}

/**
 * Choosing credits connects at once when the account already holds some. Otherwise the
 * try waits for the purchase that funds it, which billing reports when it lands.
 */
export async function recordCreditsChoice(
  deps: RouterDeps,
  actor: Actor,
  started: Awaited<ReturnType<typeof startModelConnect>>,
): Promise<void> {
  if (!started.measure) return;
  const needsModel = (await readSetup(deps, actor))?.needsModel;
  if (needsModel === false) started.record(undefined, { name: "model_connected" });
  if (needsModel !== true) return;
  await bestEffort(
    "credits choice awaiting its purchase",
    deps.prisma.user.updateMany({
      where: { id: actor.userId, modelConnectStarts: started.measure.attempt },
      data: { pendingCreditsConnect: started.measure.attempt },
    }),
  );
}

/** Only fixed catalog ids leave the server; compatible endpoints never send their address. */
export function modelConnectProperties(
  provider: string | undefined,
  method: ConnectMethod,
): { method: AnalyticsModelConnectMethod; provider?: string } {
  if (provider === OPENAI_COMPATIBLE_PROVIDER_ID) return { method: "compatible" };
  const canonical = provider && canonicalPiProviderId(provider);
  return canonical && listPiCatalog().some((entry) => entry.provider === canonical)
    ? { method, provider: canonical }
    : { method };
}

export function modelConnectErrorKind(error: unknown): AnalyticsErrorKind {
  if (error instanceof ModelCheckError) return error.probeKind;
  const message = error instanceof Error ? error.message : "";
  if (message === MODEL_KEY_REJECTED_ERROR || message === GOOGLE_KEY_AUTHENTICATION_ERROR)
    return "auth";
  return normalizeRunError(message).kind ?? "other";
}

/** What a measured sign-in's try carries on every event. */
export function signInTry(measure: PiOAuthMeasure | undefined): ModelConnectTry {
  const surface = AnalyticsSurface.safeParse(measure?.surface);
  return {
    ...(surface.success ? { surface: surface.data } : {}),
    ...(measure ? { attempt: measure.attempt } : {}),
  };
}

export function signInFlow(mode: PiOAuthPending["mode"]): AnalyticsModelSignInFlow {
  return mode === "device-code" ? "device_code" : "paste_code";
}

export function signInDurationMs(startedAt: Date): number {
  return Math.max(0, Date.now() - startedAt.getTime());
}

/**
 * Reports a step of a subscription sign-in. Only a sign-in that began while its person
 * still needed a model is measured; it stays measured to its end, whatever else they
 * connect meanwhile.
 */
export function recordSignInStep(
  analytics: ProductAnalytics | undefined,
  signIn: PiOAuthPending,
  step: "code_issued" | AnalyticsModelSignInStep,
): void {
  if (!analytics || !signIn.measure) return;
  const properties = signInProperties(signIn);
  switch (step) {
    case "code_issued":
      analytics.capture(signIn.userId, { name: "model_connect_code_issued", ...properties });
      return;
    case "page_opened":
      analytics.capture(signIn.userId, { name: "model_connect_page_opened", ...properties });
      return;
    case "code_copied":
      analytics.capture(signIn.userId, { name: "model_connect_code_copied", ...properties });
      return;
    case "sheet_opened":
      analytics.capture(signIn.userId, {
        name: "model_connect_sheet_opened",
        ...properties,
      });
      return;
    case "sheet_closed":
      analytics.capture(signIn.userId, {
        name: "model_connect_sheet_closed",
        ...properties,
      });
      return;
  }
}

/** Reports a sign-in that gave the person a link or code and did not connect. */
export function recordSignInEnded(
  analytics: ProductAnalytics | undefined,
  ended: PiOAuthEnded,
): void {
  if (!analytics || !ended.measure) return;
  analytics.capture(ended.userId, {
    name: "model_connect_ended",
    ...signInProperties(ended),
    reason: ended.reason,
    ...(ended.errorClass ? { errorClass: ended.errorClass } : {}),
    durationMs: signInDurationMs(ended.startedAt),
  });
}

/** The client can read a failure on a different process before the end notification arrives. */
export async function rememberFailedSignIn(
  deps: RouterDeps,
  actor: Actor,
  result: { provider?: string; measure?: PiOAuthMeasure; error: string },
) {
  const { attempt, surface } = signInTry(result.measure);
  if (
    !deps.analytics ||
    !attempt ||
    !surface ||
    !result.provider ||
    !(await readSetup(deps, actor))?.starterCredits
  )
    return;
  await bestEffort(
    "remember failed starter sign-in",
    rememberStarterCreditFailure(deps.prisma, actor.userId, {
      ...modelConnectProperties(result.provider, "oauth"),
      attempt,
      surface,
      errorKind: modelConnectErrorKind(new Error(result.error)),
    }),
  );
}

function signInProperties(signIn: PiOAuthPending) {
  return {
    ...modelConnectProperties(signIn.provider, "oauth"),
    ...signInTry(signIn.measure),
    flow: signInFlow(signIn.mode),
  };
}
