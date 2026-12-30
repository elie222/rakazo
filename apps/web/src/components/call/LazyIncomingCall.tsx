import type { ComponentProps } from "react";
import { Suspense } from "react";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { ErrorBoundary } from "../ErrorBoundary";
import type { IncomingCall } from "./IncomingCall";

const IncomingCallWindow = lazyComponent(() =>
  import("./IncomingCall").then((module) => module.IncomingCall),
);

/**
 * Rings for a bot's call. It loads right after the app shows, so startup does not wait for it, and
 * the app stays up without it when it cannot load.
 */
export function LazyIncomingCall(props: ComponentProps<typeof IncomingCall>) {
  return (
    <ErrorBoundary fallback={null}>
      <Suspense fallback={null}>
        <IncomingCallWindow {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
