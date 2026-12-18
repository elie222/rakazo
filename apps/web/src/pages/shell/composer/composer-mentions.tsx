import { t } from "@lingui/core/macro";
import type { ComposerMention, ComposerMentionBinding, SlashActionId } from "@rakazo/core";
import { composerMentionSegments, mentionChipKey } from "@rakazo/core";
import { BotAvatar, cn, resolvePersonaColorDef } from "@rakazo/ui-web";
import { Box, Clock, Plug, X } from "lucide-react";
import type { Ref } from "react";
import { Fragment, useState } from "react";
import { FALLBACK_BOT_COLOR } from "../chat/chat-shared";

export function slashActionLabel(id: SlashActionId) {
  switch (id) {
    case "chat-settings":
      return t`Chat Settings`;
    case "settings-general":
      return t`Settings: General`;
    case "settings-usage":
      return t`Settings: Usage`;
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
  return <Plug size={size} strokeWidth={1.7} className="shrink-0 text-muted-foreground" />;
}

export function MentionOptionIcon({
  mention,
  compact = false,
}: {
  mention: ComposerMention;
  compact?: boolean;
}) {
  if (mention.kind === "bot") {
    return (
      <BotAvatar
        avatarSet={mention.avatarSet}
        color={mention.color ?? FALLBACK_BOT_COLOR}
        identity={mention.id}
        size={compact ? 12 : 20}
      />
    );
  }
  if (mention.kind === "group" || mention.kind === "everyone") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "grid place-items-center rounded-full bg-accent text-foreground/75",
          mention.kind === "group" ? "before:content-['G']" : "before:content-['@']",
          // off-scale: glyph must fit the small icon dot
          compact ? "size-3 text-[9px] leading-none" : "size-5 shrink-0 text-[10px] font-medium",
        )}
      />
    );
  }
  const size = compact ? 12 : 16;
  const icon =
    mention.kind === "connector" ? (
      <ConnectorMentionIcon
        logo={mention.logo}
        size={size}
        className={compact ? "size-3" : "size-5"}
      />
    ) : (
      <Clock
        size={size}
        strokeWidth={1.7}
        className={compact ? "text-muted-foreground/70" : "text-muted-foreground"}
      />
    );
  return compact ? icon : <span className="grid size-5 shrink-0 place-items-center">{icon}</span>;
}

export function ComposerMentionHighlights({
  ref,
  text,
  bindings,
  targets,
  mask,
  className,
}: {
  ref: Ref<HTMLDivElement>;
  text: string;
  bindings: readonly ComposerMentionBinding[];
  targets: readonly ComposerMention[];
  mask?: string;
  className: string;
}) {
  const current = new Map(targets.map((target) => [mentionChipKey(target), target]));
  return (
    <div ref={ref} inert aria-hidden className={className}>
      {composerMentionSegments(text, bindings).map((segment, index) => {
        const binding = segment.binding;
        if (!binding) return <Fragment key={index}>{segment.text}</Fragment>;
        const mention = current.get(mentionChipKey(binding.mention)) ?? binding.mention;
        // Every glyph stays where the textarea draws it, so nothing moves while a mention is typed,
        // picked or loses its trailing space. The chip only bleeds into the space or field edge beside it.
        const start =
          binding.start === 0 || /\s/.test(text[binding.start - 1]!) ? "-ms-0.75 ps-0.75" : "";
        const end =
          binding.end === text.length || /\s/.test(text[binding.end]!) ? "-me-0.75 pe-0.75" : "";
        return (
          // Native IME text stays visible. Cover the raw token beneath the translucent chip.
          <span key={index} className={mask}>
            <MentionChip mention={mention} text={segment.text} spacing={`${start} ${end}`} />
          </span>
        );
      })}
      {text.endsWith("\n") ? " " : null}
    </div>
  );
}

export function MentionChip({
  mention,
  text,
  sent,
  spacing,
}: {
  mention: ComposerMention;
  text: string;
  sent?: boolean;
  spacing?: string;
}) {
  return (
    <span
      data-testid={sent ? "sent-mention" : "mention-chip"}
      data-mention-kind={mention.kind}
      className={cn(
        "rounded-full bg-accent ring-1 ring-accent",
        sent
          ? "box-decoration-clone mx-1 inline-flex items-start gap-1 px-1.5"
          : `py-px ${spacing}`,
      )}
      style={
        mention.kind === "bot" && mention.color
          ? { color: resolvePersonaColorDef(mention.id, mention.color).hex }
          : undefined
      }
    >
      <span className="relative text-transparent">
        @
        <span className="absolute inset-0 grid place-items-center">
          <MentionOptionIcon mention={mention} compact />
        </span>
      </span>
      {text.slice(1)}
    </span>
  );
}

export function SkillChip({ name, onRemove }: { name: string; onRemove?: () => void }) {
  return (
    <span
      data-testid={onRemove ? "skill-chip" : "sent-skill"}
      className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-accent px-2.5 py-1 text-body-sm text-foreground"
    >
      <Box size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground/70" />
      <span dir="auto" className="truncate">
        {!onRemove && <span className="sr-only">/</span>}
        {name}
      </span>
      {onRemove && (
        <button
          type="button"
          aria-label={t`Remove skill ${name}`}
          onClick={onRemove}
          className="text-muted-foreground hover:text-foreground"
        >
          <X size={12} strokeWidth={2} />
        </button>
      )}
    </span>
  );
}
