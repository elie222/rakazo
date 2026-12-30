import { Spinner } from "@rakazo/ui-web";
import type { ComponentProps } from "react";
import { Suspense } from "react";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import { ErrorBoundary, SectionLoadFailed } from "../ErrorBoundary";
import type { OutgoingDraftCard } from "./OutgoingDraftCard";

const DraftCard = lazyComponent(() =>
  import("./OutgoingDraftCard").then((module) => module.OutgoingDraftCard),
);

export function LazyOutgoingDraftCard(props: ComponentProps<typeof OutgoingDraftCard>) {
  return (
    <ErrorBoundary fallback={<SectionLoadFailed />}>
      <Suspense fallback={<Spinner />}>
        <DraftCard {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
