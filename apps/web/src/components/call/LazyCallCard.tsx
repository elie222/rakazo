import type { ComponentProps } from "react";
import { Suspense, useSyncExternalStore } from "react";
import { hasActiveCall, subscribeActiveCall } from "../../lib/calls/call-runtime-hooks";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { ErrorBoundary } from "../ErrorBoundary";
import type { CallCard } from "./CallCard";

const CallCardOverlay = lazyComponent(() => import("./CallCard").then((module) => module.CallCard));
const CallReturnBarOverlay = lazyComponent(() =>
  import("./CallCard").then((module) => module.CallReturnBar),
);

function useHasActiveCall(): boolean {
  return useSyncExternalStore(subscribeActiveCall, hasActiveCall, hasActiveCall);
}

/**
 * Loads `CallCard` only once a call is active, keeping voice and card dependencies off the initial
 * entry graph.
 */
export function LazyCallCard(props: ComponentProps<typeof CallCard>) {
  if (!useHasActiveCall()) return null;
  return (
    <ErrorBoundary fallback={null}>
      <Suspense fallback={null}>
        <CallCardOverlay {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function LazyCallReturnBar() {
  if (!useHasActiveCall()) return null;
  return (
    <ErrorBoundary fallback={null}>
      <Suspense fallback={null}>
        <CallReturnBarOverlay />
      </Suspense>
    </ErrorBoundary>
  );
}
