import { t } from "@lingui/core/macro";
import type { ComposerMention, ComposerMentionBinding, SlashActionId } from "@rakazo/core";
import { composerMentionSegments, mentionChipKey } from "@rakazo/core";
import { BotAvatar, resolvePersonaColorDef } from "@rakazo/ui-web";
import { Clock, Puzzle, User, X } from "lucide-react";
import type { ComponentProps, ReactNode, Ref } from "react";
import { useMemo, useState } from "react";
import { FALLBACK_BOT_COLOR } from "../chat/chat-shared";

export function slashActionLabel(id: SlashActionId) {
  switch (id) {
    case "chat-settings":
      return t`Chat Settings`;
    case "settings-general":
      return t`Settings: General`;
    case "settings-usage":
      return t`Settings: Usage`;
    case "diagnose":
      return t`Diagnose reply`;
    case "side-chat":
      return t`Side chat`;
  }
}

function ConnectorMentionIcon({
  logo,
  size,
  className,
}: {
  logo?: string | null;
  size: number;
  className: string;
}) {
  const [failedLogo, setFailedLogo] = useState<string | null>(null);
  if (logo && failedLogo !== logo) {
    return (
      <img
        src={logo}
        alt=""
        onError={() => setFailedLogo(logo)}
        className={`${className} shrink-0 rounded-sm bg-favicon-plate object-contain p-0.5`}
      />
    );
  }
  return <Puzzle size={size} strokeWidth={1.7} className="shrink-0 text-muted-foreground" />;
}

export function MentionOptionIcon({ mention }: { mention: ComposerMention }) {
  if (mention.kind === "person")
    return <User size={16} className="shrink-0 text-muted-foreground" />;
  if (mention.kind === "routine") {
    return (
      <span className="grid size-5 shrink-0 place-items-center text-muted-foreground">
        <Clock size={16} strokeWidth={1.7} />
      </span>
    );
  }
  if (mention.kind === "connector") {
    return (
      <span className="grid size-5 shrink-0 place-items-center">
        <ConnectorMentionIcon logo={mention.logo} size={16} className="size-5" />
      </span>
    );
  }
  if (mention.kind === "group") {
    return (
      <span
        // off-scale: glyph must fit the small icon dot
        className="grid size-5 shrink-0 place-items-center rounded-full bg-accent text-[10px] font-medium text-foreground/75"
      >
        G
      </span>
    );
  }
  if (mention.kind === "everyone") {
    return (
      <span
        // off-scale: glyph must fit the small icon dot
        className="grid size-5 shrink-0 place-items-center rounded-full bg-accent text-[10px] font-medium text-foreground/75"
      >
        @
      </span>
    );
  }
  return (
    <BotAvatar
      avatarSet={mention.avatarSet}
      color={mention.color ?? FALLBACK_BOT_COLOR}
      identity={mention.id}
      size={20}
    />
  );
}

function MentionCardIcon({ mention }: { mention: ComposerMention }) {
  if (mention.kind === "person")
    return <User size={16} className="shrink-0 text-muted-foreground" />;
  if (mention.kind === "routine") {
    return <Clock size={12} strokeWidth={1.7} className="text-muted-foreground/70" />;
  }
  if (mention.kind === "connector") {
    return <ConnectorMentionIcon logo={mention.logo} size={12} className="size-3" />;
  }
  if (mention.kind === "group" || mention.kind === "everyone") {
    return (
      <span
        // off-scale: glyph must fit the small icon dot
        className="grid size-3 place-items-center rounded-full bg-accent text-[9px] leading-none text-foreground/75"
      >
        {mention.kind === "group" ? "G" : "@"}
      </span>
    );
  }
  return (
    <BotAvatar
      avatarSet={mention.avatarSet}
      color={mention.color ?? FALLBACK_BOT_COLOR}
      identity={mention.id}
      size={12}
    />
  );
}

export function ComposerMentionHighlights({
  ref,
  text,
  bindings,
  targets,
  className,
}: {
  ref: Ref<HTMLDivElement>;
  text: string;
  bindings: readonly ComposerMentionBinding[];
  targets: readonly ComposerMention[];
  className: string;
}) {
  const current = useMemo(
    () =>
      bindings.length ? new Map(targets.map((target) => [mentionChipKey(target), target])) : null,
    [bindings.length, targets],
  );
  return (
    <div ref={ref} inert aria-hidden translate="no" className={className}>
      {composerMentionSegments(text, bindings).map((segment, index) => {
        const binding = segment.binding;
        if (!binding) return <span key={index}>{segment.text}</span>;
        const mention = current?.get(mentionChipKey(binding.mention)) ?? binding.mention;
        return (
          <span
            key={index}
            data-testid="mention-chip"
            data-mention-kind={mention.kind}
            className="rounded-full bg-accent ring-1 ring-accent box-decoration-clone"
            style={
              mention.kind === "bot" && mention.color
                ? { color: resolvePersonaColorDef(mention.id, mention.color).hex }
                : undefined
            }
          >
            <span className="relative text-transparent">
              @
              <span className="absolute inset-0 grid place-items-center">
                <MentionCardIcon mention={mention} />
              </span>
            </span>
            {segment.text.slice(1)}
          </span>
        );
      })}
      {text.endsWith("\n") ? <span> </span> : null}
    </div>
  );
}

/** The selected skill, shown before the draft in the composer field. */
export function ComposerChip({
  icon,
  label,
  removeLabel,
  onRemove,
  ...props
}: {
  icon: ReactNode;
  label: string;
  removeLabel: string;
  onRemove: () => void;
} & ComponentProps<"span">) {
  return (
    <span
      {...props}
      className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-accent px-2.5 py-1 text-body-sm text-foreground"
    >
      {icon}
      <span dir="auto" className="truncate">
        {label}
      </span>
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        className="text-muted-foreground hover:text-foreground"
      >
        <X size={12} strokeWidth={2} />
      </button>
    </span>
  );
}
