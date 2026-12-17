import { Trans, useLingui } from "@lingui/react/macro";
import { fileShareSelection } from "@rakazo/contracts";
import {
  Button,
  FieldLabel,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  RadioGroup,
  RadioGroupItem,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Check, Globe, Lock } from "lucide-react";
import { useRef, useState } from "react";
import { useCopyText } from "../../lib/copy-text";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorCode, errorText } from "../../lib/query/user-error";
import { Notice } from "../Notice";
import { ManualCopy } from "../pages/SharePopover";

const TILE = "grid size-8 shrink-0 place-items-center rounded-sm bg-foreground/[0.04]";
const LINK_PILL =
  "flex h-8 min-w-0 flex-1 items-center justify-center gap-2 rounded-full ring-[0.5px] ring-border px-3 text-body font-normal text-foreground outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring";

/** Who can download a file: only this space, or anyone holding the link. */
export function FileSharePopover({ artifactId, name }: { artifactId: string; name: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [open, setOpen] = useState(false);
  const [copied, copy, copyFailed, resetCopy, failedText] = useCopyText();
  const read = queries.artifacts.share.queryOptions({ input: { artifactId } });
  const link = useQuery(read);
  const save = useSave({
    save: (shared: boolean, rpc) => rpc.artifacts.setShare({ artifactId, shared }),
    stale: [read.queryKey],
  });
  const shareUrl = link.data?.shareUrl ?? null;
  const unreadable = link.data?.unreadable === true && shareUrl === null;
  // A failed copy keeps the old URL until reset. Drop it when the link rotates, so the
  // fallback never offers a token that was just revoked.
  const copiedFor = useRef<string | null>(null);
  if (copiedFor.current !== shareUrl) {
    copiedFor.current = shareUrl;
    resetCopy();
  }
  const { shared, canChoose } = fileShareSelection(shareUrl, save, unreadable);
  const choose = (value: string) => {
    const next = value === "link";
    if (!canChoose(next)) return;
    save.run(next);
  };
  if (link.isFetched && link.isError && errorCode(link.error) === "FORBIDDEN") return null;
  const error = save.error
    ? errorText(save.error, t`Could not change who can download this file.`)
    : link.error
      ? errorText(link.error, t`Could not load this file's link.`)
      : null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-shared={shared || undefined}
        className="flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-body-sm text-foreground outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-foreground/[0.06]"
      >
        {shared ? <Globe className="size-4 text-primary" strokeWidth={1.6} /> : null}
        <Trans>Share</Trans>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={7.5}
        data-testid="file-share"
        className="w-[360px] max-w-[calc(100vw-32px)] gap-3 rounded-xl ring-[0.5px] ring-border px-0 pt-[17px] pb-4 shadow-lg"
      >
        <PopoverTitle className="truncate px-4 text-body-lg font-medium tracking-[-0.44px]">
          <Trans>Share “{name}”</Trans>
        </PopoverTitle>
        <RadioGroup
          aria-label={t`Who can download this file`}
          value={shared ? "link" : "private"}
          disabled={save.pending || link.data === undefined}
          onValueChange={choose}
          className="mx-2.5 gap-0.5"
        >
          {[
            {
              value: "private",
              title: t`Only this space`,
              detail: shared ? t`The shared link stops working` : undefined,
              icon: <Lock className="size-4 text-foreground/70!" strokeWidth={1.5} />,
            },
            {
              value: "link",
              title: t`Anyone with the link`,
              detail: unreadable ? t`The link can't be shown` : t`Can download without signing in`,
              icon: <Globe className="size-4 text-foreground/70!" strokeWidth={1.5} />,
            },
          ].map((option) => (
            <FieldLabel
              key={option.value}
              className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-[5px] font-normal hover:bg-foreground/[0.04] has-data-checked:bg-foreground/[0.06] has-disabled:cursor-default"
            >
              <span className={TILE}>{option.icon}</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-body tracking-[0.14px]">{option.title}</span>
                {option.detail ? (
                  <span className="truncate text-label text-foreground/60">{option.detail}</span>
                ) : null}
              </span>
              <RadioGroupItem value={option.value} className="me-1.5" />
            </FieldLabel>
          ))}
        </RadioGroup>
        {shared && shareUrl !== null && !save.pending && !link.error ? (
          <div className="flex flex-col gap-2 px-4">
            <div className="flex gap-2">
              <Button
                variant="ghost"
                className={`${LINK_PILL} ${copied ? "text-success" : ""}`}
                onClick={() => copy(shareUrl)}
              >
                {copied ? <Check className="size-[14px]" strokeWidth={1.8} /> : null}
                <span className="truncate">
                  {copied ? <Trans>Copied</Trans> : <Trans>Copy link</Trans>}
                </span>
              </Button>
              <a href={shareUrl} target="_blank" rel="noopener noreferrer" className={LINK_PILL}>
                <ArrowUpRight className="size-4" strokeWidth={1.6} />
                <span className="truncate">
                  <Trans>Open link</Trans>
                </span>
              </a>
            </div>
            {copyFailed && failedText === shareUrl ? (
              <ManualCopy url={failedText} label={t`File link`} />
            ) : null}
            <span role="status" className="sr-only">
              {copied ? t`Link copied` : ""}
            </span>
          </div>
        ) : null}
        {error ? (
          <div className="px-4">
            <Notice tone="error">{error}</Notice>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
