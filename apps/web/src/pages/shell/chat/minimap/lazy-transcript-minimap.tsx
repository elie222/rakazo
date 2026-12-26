import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ComponentProps } from "react";
import { Suspense } from "react";
import { ErrorBoundary } from "../../../../components/ErrorBoundary";
import { lazyComponent } from "../../../../lib/platform/preload-recovery";
import { previewMessageText } from "../chat-shared";
import type { TranscriptMinimap } from "./transcript-minimap";

const Minimap = lazyComponent(() =>
  import("./transcript-minimap").then((module) => module.TranscriptMinimap),
);

export function LazyTranscriptMinimap(
  props: Omit<ComponentProps<typeof TranscriptMinimap>, "preview" | "useTimer">,
) {
  return (
    <ErrorBoundary fallback={null}>
      <Suspense fallback={null}>
        <Minimap {...props} preview={previewMessageText} useTimer={useTimeout} />
      </Suspense>
    </ErrorBoundary>
  );
}
