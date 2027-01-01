import { useLingui } from "@lingui/react/macro";
import type { PendingVideo } from "@rakazo/contracts";
import { Spinner } from "@rakazo/ui-web";

/** Placeholder frames shown in the thread while background `generate_video` jobs are still running. */
export function PendingVideoCards({ videos }: { videos?: readonly PendingVideo[] }) {
  const { t } = useLingui();
  if (!videos?.length) return null;
  return videos.map((video) => (
    <div key={video.id} className="flex justify-start">
      <div
        role="status"
        aria-label={t`Generating video…`}
        className="relative grid aspect-video w-md max-w-full place-items-center overflow-hidden rounded-2xl bg-muted"
      >
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 animate-pulse bg-foreground/[0.04] motion-reduce:animate-none"
        />
        <div className="relative flex items-center gap-2 text-body text-muted-foreground">
          <Spinner className="size-4" />
          <span>{t`Generating video…`}</span>
        </div>
      </div>
    </div>
  ));
}
