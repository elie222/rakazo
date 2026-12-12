import { Trans, useLingui } from "@lingui/react/macro";
import { ROUTINE_SPACE_EVENTS_MAX } from "@rakazo/contracts";
import type { CronFreq, CronPreset } from "@rakazo/core";
import { CRON_FREQS, cronFromPreset, defaultCronPreset } from "@rakazo/core";
import { routineMessageTriggerLabel } from "@rakazo/i18n/routine-event";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import { Clock, Eye, GitBranch, Globe, Mail, MessageSquare, Plus, Zap } from "lucide-react";
import { cronFreqLabel } from "../../../lib/routines/cron";
import type { RoutineDraftState } from "../../../lib/routines/routine-draft";
import { emptyWatchDraft } from "../../../lib/routines/routine-draft";

/** The menu that adds a schedule, message, change, email, Git, webhook, or bot event trigger. */
export function AddTriggerMenu({
  draft,
  onChange,
  fieldId,
  messageProviders,
  emailAvailable,
  eventsAvailable,
  webhookConfigured,
  onEnsureWebhook,
}: {
  draft: RoutineDraftState;
  onChange: (next: RoutineDraftState) => void;
  fieldId: string;
  /** The chat apps connected to this bot; one message trigger each. */
  messageProviders: string[];
  /** Whether this server receives email for the bot. */
  emailAvailable: boolean;
  eventsAvailable: boolean;
  webhookConfigured: boolean;
  onEnsureWebhook: () => Promise<void>;
}) {
  const { t } = useLingui();
  const noChatAppReasonId = `${fieldId}-no-chat-app-reason`;

  function addSchedule(freq: CronFreq) {
    const base = defaultCronPreset();
    const next: CronPreset =
      freq === "Advanced" ? { ...base, freq, cron: cronFromPreset(base) } : { ...base, freq };
    onChange({ ...draft, schedules: [...draft.schedules, next] });
  }

  // A bot that outside events start never gets the owner's computer, nor does a watch's run.
  async function addWebhook() {
    onChange({ ...draft, webhookEnabled: true, useComputer: false });
    if (!webhookConfigured) {
      await onEnsureWebhook();
    }
  }

  async function addGithub() {
    onChange({ ...draft, githubEnabled: true, useComputer: false });
    if (!webhookConfigured) {
      await onEnsureWebhook();
    }
  }

  function addMessageProvider(provider: string) {
    onChange({ ...draft, messageProvider: provider, useComputer: false });
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="mt-2" />}>
        <Plus />
        <Trans>Add trigger</Trans>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-auto">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={Boolean(draft.watch)}>
            <Clock />
            <Trans>On a schedule</Trans>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-[170px]">
            {CRON_FREQS.map((freq) => (
              <DropdownMenuItem key={freq} onClick={() => addSchedule(freq)}>
                {freq === "Advanced" ? t`Advanced...` : cronFreqLabel(freq)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        {messageProviders.length > 0 ? (
          messageProviders.map((provider) => (
            <DropdownMenuItem
              key={provider}
              disabled={Boolean(draft.messageProvider)}
              onClick={() => addMessageProvider(provider)}
            >
              <MessageSquare />
              {routineMessageTriggerLabel(provider)}
            </DropdownMenuItem>
          ))
        ) : (
          <span className="block" title={t`No chat app connected`}>
            <DropdownMenuItem disabled aria-describedby={noChatAppReasonId}>
              <MessageSquare />
              <Trans>Chat message</Trans>
            </DropdownMenuItem>
            <span id={noChatAppReasonId} className="sr-only">
              <Trans>No chat app connected</Trans>
            </span>
          </span>
        )}

        <DropdownMenuItem
          disabled={Boolean(draft.watch) || draft.schedules.length > 0}
          onClick={() => onChange({ ...draft, watch: emptyWatchDraft(), useComputer: false })}
        >
          <Eye />
          <Trans>When something changes</Trans>
        </DropdownMenuItem>

        {emailAvailable ? (
          <DropdownMenuItem
            disabled={Boolean(draft.emailSenders)}
            onClick={() => onChange({ ...draft, emailSenders: "owner", useComputer: false })}
          >
            <Mail />
            {t({ message: "Email", context: "routine trigger" })}
          </DropdownMenuItem>
        ) : null}

        <DropdownMenuItem disabled={draft.githubEnabled} onClick={() => void addGithub()}>
          <GitBranch />
          <Trans>Git event</Trans>
        </DropdownMenuItem>

        <DropdownMenuItem disabled={draft.webhookEnabled} onClick={() => void addWebhook()}>
          <Globe />
          <Trans>Webhook</Trans>
        </DropdownMenuItem>

        {eventsAvailable ? (
          <DropdownMenuItem
            disabled={draft.spaceEvents.length >= ROUTINE_SPACE_EVENTS_MAX}
            onClick={() =>
              onChange({
                ...draft,
                spaceEvents: [
                  ...draft.spaceEvents,
                  { botId: "", topic: "", where: {}, field: "", values: "" },
                ],
                useComputer: false,
              })
            }
          >
            <Zap />
            <Trans>Bot event</Trans>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
