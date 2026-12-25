import { Trans, useLingui } from "@lingui/react/macro";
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
import { Clock, Eye, GitBranch, Globe, Mail, MessageSquare, Plug, Plus, Radio } from "lucide-react";
import { cronFreqLabel } from "../../../lib/routines/cron";
import type { RoutineDraftState } from "../../../lib/routines/routine-draft";
import { emptyWatchDraft } from "../../../lib/routines/routine-draft";

/** The menu that adds a schedule, message, change, email, Git, or webhook trigger. */
export function AddTriggerMenu({
  draft,
  onChange,
  fieldId,
  messageProviders,
  emailAvailable,
  appTriggersAvailable,
  onAddAppTrigger,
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
  /** Whether at least one external app trigger provider is configured. */
  appTriggersAvailable?: boolean;
  onAddAppTrigger?: () => void;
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

  async function addWebhook() {
    onChange({ ...draft, webhookEnabled: true });
    if (!webhookConfigured) {
      await onEnsureWebhook();
    }
  }

  async function addGithub() {
    onChange({ ...draft, githubEnabled: true });
    if (!webhookConfigured) {
      await onEnsureWebhook();
    }
  }

  function addMessageProvider(provider: string) {
    onChange({ ...draft, messageProvider: provider });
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
          onClick={() => onChange({ ...draft, watch: emptyWatchDraft() })}
        >
          <Eye />
          <Trans>When something changes</Trans>
        </DropdownMenuItem>

        {emailAvailable ? (
          <DropdownMenuItem
            disabled={Boolean(draft.emailSenders)}
            onClick={() => onChange({ ...draft, emailSenders: "owner" })}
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

        <DropdownMenuItem
          onClick={() =>
            onChange({
              ...draft,
              spaceEvents: [...draft.spaceEvents, { topic: "" }],
              useComputer: false,
            })
          }
        >
          <Radio />
          <Trans>Space event</Trans>
        </DropdownMenuItem>

        {appTriggersAvailable && onAddAppTrigger ? (
          <DropdownMenuItem onClick={onAddAppTrigger}>
            <Plug />
            <Trans>App event</Trans>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
