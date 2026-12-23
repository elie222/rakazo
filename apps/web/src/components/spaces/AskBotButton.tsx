import { Trans } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { chatThreadKey, composerDraftKey } from "@rakazo/core";
import {
  BotAvatar,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import { ChevronDown, MessageCircle } from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import {
  appendComposerDraftText,
  readComposerDraft,
  replaceComposerDraft,
} from "../../lib/composer/composer-draft";

type AskBotTarget = Pick<Bot, "id" | "name" | "color" | "avatarSet" | "archivedAt" | "threadId">;

/**
 * Opens a bot chat with a starter prompt in the composer, letting the user pick
 * which bot when the space has more than one.
 */
export function AskBotButton({
  bots,
  prompt,
  label,
  variant = "secondary",
  size = "default",
}: {
  bots: readonly AskBotTarget[];
  prompt: string;
  label?: ReactNode;
  variant?: "default" | "secondary";
  size?: "sm" | "default";
}) {
  const navigate = useNavigate();
  const activeBots = bots.filter((bot) => !bot.archivedAt);
  if (activeBots.length === 0) return null;

  const buttonLabel = label ?? <Trans>Ask a bot</Trans>;

  function openBotWithPrompt(bot: AskBotTarget) {
    const draftKey = chatThreadKey(composerDraftKey({ botId: bot.id }), bot.threadId);
    if (!readComposerDraft(draftKey).trim()) {
      replaceComposerDraft(draftKey, prompt, []);
    } else {
      appendComposerDraftText(draftKey, prompt);
    }
    void navigate(`/app/${encodeURIComponent(bot.id)}`);
  }

  if (activeBots.length === 1) {
    return (
      <Button variant={variant} size={size} onClick={() => openBotWithPrompt(activeBots[0]!)}>
        <MessageCircle data-icon="inline-start" aria-hidden="true" />
        {buttonLabel}
      </Button>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant={variant} size={size} />}>
        <MessageCircle data-icon="inline-start" aria-hidden="true" />
        {buttonLabel}
        <ChevronDown data-icon="inline-end" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="max-h-64 min-w-44 overflow-y-auto">
        {activeBots.map((bot) => (
          <DropdownMenuItem key={bot.id} onClick={() => openBotWithPrompt(bot)}>
            <BotAvatar identity={bot.id} color={bot.color} avatarSet={bot.avatarSet} size={18} />
            <span className="truncate">{bot.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
