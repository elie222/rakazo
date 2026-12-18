import { Spinner } from "@rakazo/ui-web";
import type { ComponentProps } from "react";
import { Suspense } from "react";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { ErrorBoundary, SectionLoadFailed } from "../ErrorBoundary";
import type { VoiceChatCard } from "./VoiceChatCard";

const HistoryCard = lazyComponent(() =>
  import("./VoiceChatCard").then((module) => module.VoiceChatCard),
);

export function LazyVoiceChatCard(props: ComponentProps<typeof VoiceChatCard>) {
  return (
    <ErrorBoundary fallback={<SectionLoadFailed />}>
      <Suspense fallback={<Spinner />}>
        <HistoryCard {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
