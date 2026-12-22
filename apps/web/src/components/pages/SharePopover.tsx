import { Trans, useLingui } from "@lingui/react/macro";
import type { PageAccessLevel, PageDetail, PageVisibility } from "@rakazo/contracts";
import { accountDisplay } from "@rakazo/core";
import {
  Button,
  Input,
  OptionSelect,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  RadioGroup,
  RadioGroupItem,
} from "@rakazo/ui-web";
import { ArrowUpRight, Building2, Check, Globe, Lock, Share, Users } from "lucide-react";
import type { ReactNode } from "react";
import { useId } from "react";
import { useCopyText } from "../../lib/copy-text";
import { IconTooltip } from "../IconTooltip";

const TILE = "grid size-8 shrink-0 place-items-center rounded-sm bg-foreground/[0.04]";
const LINK_PILL =
  "flex h-8 min-w-0 flex-1 items-center justify-center gap-2 rounded-full ring-[0.5px] ring-border px-3 text-body font-normal text-foreground outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring";

/** Two overlapping rounded squares: the Copy link glyph. */
function CopyGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 14 14"
      className="size-[14px]"
      fill="none"
      stroke="currentColor"
      strokeWidth="1"
    >
      <rect x="3.5" y="1" width="9.5" height="9.5" rx="1.5" />
      <path d="M1 4.5v6.75A1.25 1.25 0 0 0 2.25 12.5H9" strokeLinecap="round" />
    </svg>
  );
}

function OwnerImage({ initial, image }: { initial: string | null; image: string | null }) {
  if (image) return <img src={image} alt="" className="size-8 rounded-full object-cover" />;
  return (
    <span className="grid size-8 place-items-center rounded-full bg-foreground/[0.08] text-label font-medium text-foreground/60">
      {initial}
    </span>
  );
}

/** Everyone in the Space is a page shared with people that also names the Space. */
type Audience = PageVisibility | "space";

/** Whether someone the page is shared with may also change the lists it shows. */
export function PageAccessSelect({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: PageAccessLevel;
  disabled?: boolean;
  onChange: (access: PageAccessLevel) => void;
}) {
  const { t } = useLingui();
  return (
    <OptionSelect
      size="sm"
      className="w-auto shrink-0"
      aria-label={label}
      value={value}
      disabled={disabled}
      options={[
        { value: "view", label: t`Can view` },
        { value: "edit", label: t`Can edit` },
      ]}
      onValueChange={onChange}
    />
  );
}

/** Who can open a page: only its owner, people they choose, or anyone holding the link. */
export function SharePopover({
  title,
  owner,
  visibility,
  sharing,
  shareUrl,
  onVisibilityChange,
  pending = false,
  error = null,
  open,
  onOpenChange,
  compact = false,
  people,
}: {
  title: string;
  owner: { name: string; image: string | null };
  /** Null when a change's answer was lost and the page couldn't be read since: either choice sends. */
  visibility: PageVisibility | null;
  /** The Space's share of the page and the lists it shows, once read. */
  sharing?: PageDetail["sharing"];
  shareUrl: string | null;
  onVisibilityChange: (visibility: PageVisibility, spaceAccess?: PageAccessLevel) => void;
  /** A change is being saved; the choice waits for it. */
  pending?: boolean;
  error?: string | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  compact?: boolean;
  people?: ReactNode;
}) {
  const { t } = useLingui();
  const shownOwner = accountDisplay(owner, t`You`);
  const shared = visibility === "link";
  const spaceAccess = visibility === "people" ? (sharing?.spaceAccess ?? null) : null;
  const audience: Audience | null = spaceAccess ? "space" : visibility;
  const lists = sharing?.lists.join(", ");
  const options: {
    value: Audience;
    title: string;
    detail?: string;
    icon: ReactNode;
    disabled?: boolean;
  }[] = [
    {
      value: "private",
      title: t`Only you`,
      // Said where the choice is made: turning the link off breaks it for everyone holding it.
      detail:
        visibility === "link"
          ? t`The shared link stops working`
          : visibility === "people"
            ? t`Removes everyone you added`
            : undefined,
      icon: <Lock className="size-4 text-foreground/70!" strokeWidth={1.5} />,
    },
    ...(sharing?.hasSpaceMembers || spaceAccess
      ? [
          {
            value: "space" as const,
            title: t`Everyone in this Space`,
            detail: visibility === "link" ? t`The shared link stops working` : undefined,
            icon: <Building2 className="size-4 text-foreground/70!" strokeWidth={1.5} />,
          },
        ]
      : []),
    {
      value: "people",
      title: t`Specific people`,
      detail: visibility === "link" ? t`The shared link stops working` : undefined,
      icon: <Users className="size-4 text-foreground/70!" strokeWidth={1.5} />,
    },
    {
      value: "link",
      title: t`Anyone with the link`,
      disabled: Boolean(lists),
      detail: lists
        ? t`Not for pages that show lists`
        : visibility === "people"
          ? t`Anyone can view. Removes people you added.`
          : t`Can view without signing in`,
      icon: <Globe className="size-4 text-foreground/70!" strokeWidth={1.5} />,
    },
  ];
  const trigger = (
    <PopoverTrigger
      aria-label={shared ? t`Share, anyone with the link can view` : compact ? t`Share` : undefined}
      data-shared={shared || undefined}
      render={
        <Button
          variant="floating"
          size={compact ? "icon-lg" : "lg"}
          className={
            compact
              ? "relative data-popup-open:text-foreground"
              : "px-3.5 text-foreground/90 data-popup-open:text-foreground data-shared:pl-3"
          }
        />
      }
    >
      {compact ? (
        <>
          <Share className="size-4" strokeWidth={1.75} />
          {shared ? (
            <span className="absolute -top-0.5 -right-0.5 grid size-[18px] place-items-center rounded-full bg-primary text-primary-foreground ring-2 ring-card">
              <Globe className="size-3" strokeWidth={2} />
            </span>
          ) : null}
        </>
      ) : (
        <>
          {shared ? <Globe className="size-4 text-primary" strokeWidth={1.75} /> : null}
          <Trans>Share</Trans>
        </>
      )}
    </PopoverTrigger>
  );
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {compact ? (
        <IconTooltip label={shared ? t`Share, anyone with the link can view` : t`Share`}>
          {trigger}
        </IconTooltip>
      ) : (
        trigger
      )}
      <PopoverContent
        align="end"
        sideOffset={7.5}
        data-testid="page-share"
        className="w-[360px] max-w-[calc(100vw-32px)] gap-3 rounded-xl ring-[0.5px] ring-border px-0 pt-[17px] pb-4 shadow-lg"
      >
        <PopoverTitle className="truncate px-4 text-body-lg font-medium tracking-[-0.44px]">
          <Trans>Share “{title}”</Trans>
        </PopoverTitle>
        <div className="flex flex-col gap-[11px] px-4">
          <div className="flex min-h-11 items-center gap-3">
            <span className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-full">
              <OwnerImage initial={shownOwner.initial} image={shownOwner.image} />
            </span>
            <span className="min-w-0 flex-1 truncate text-body tracking-[0.14px]">
              {shownOwner.label}
            </span>
            <span className="px-2 text-label text-foreground/60">
              <Trans>Owner</Trans>
            </span>
          </div>
          <RadioGroup
            aria-label={t`Who can open this page`}
            value={audience}
            disabled={pending}
            onValueChange={(value) => {
              if (value === "space") onVisibilityChange("people", "view");
              else onVisibilityChange(value as PageVisibility);
            }}
            className="-mx-1.5 gap-0.5"
          >
            {options.map((option) => (
              // biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control.
              <label
                key={option.value}
                className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-[5px] hover:bg-foreground/[0.04] has-data-checked:bg-foreground/[0.06] has-disabled:cursor-default"
              >
                <span className={TILE}>{option.icon}</span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-body tracking-[0.14px]">{option.title}</span>
                  {option.detail ? (
                    <span className="truncate text-label text-foreground/60">{option.detail}</span>
                  ) : null}
                </span>
                {option.value === "space" && spaceAccess && sharing?.editable ? (
                  <PageAccessSelect
                    label={t`What everyone in this Space can do`}
                    value={spaceAccess}
                    disabled={pending}
                    onChange={(access) => onVisibilityChange("people", access)}
                  />
                ) : null}
                <RadioGroupItem
                  value={option.value}
                  disabled={option.disabled}
                  className="me-1.5"
                />
              </label>
            ))}
          </RadioGroup>
          {lists ? (
            <p className="text-label text-foreground/60">
              <Trans>People you share with see your lists on this page: {lists}</Trans>
            </p>
          ) : null}
        </div>
        {visibility === "people" ? people : null}
        {shared && shareUrl !== null ? <ShareLink key={shareUrl} shareUrl={shareUrl} /> : null}
        {error ? (
          <p role="alert" className="px-4 text-label text-destructive">
            {error}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function ShareLink({ shareUrl }: { shareUrl: string }) {
  const { t } = useLingui();
  const [copied, copy, copyFailed] = useCopyText();
  return (
    <div className="mt-0.5 flex flex-col gap-2 px-4">
      <div className="flex gap-2">
        <Button
          variant="ghost"
          className={`${LINK_PILL} ${copied ? "text-success" : ""}`}
          onClick={() => copy(shareUrl)}
        >
          {copied ? <Check className="size-[14px]" strokeWidth={1.8} /> : <CopyGlyph />}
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
      {copyFailed ? <ManualCopy url={shareUrl} /> : null}
      <span role="status" className="sr-only">
        {copied ? t`Link copied` : ""}
      </span>
    </div>
  );
}

/** The link, selected, for when the browser would not copy it: the user copies it by hand. */
export function ManualCopy({ url }: { url: string }) {
  const { t } = useLingui();
  const id = useId();
  return (
    <div className="flex flex-col gap-1 text-label text-foreground/70">
      <label htmlFor={id} role="alert">
        <Trans>Couldn't copy. Select the link and copy it.</Trans>
      </label>
      <Input
        id={id}
        readOnly
        value={url}
        aria-label={t`Page link`}
        autoFocus
        onFocus={(event) => event.currentTarget.select()}
        className="text-body-sm"
      />
    </div>
  );
}
