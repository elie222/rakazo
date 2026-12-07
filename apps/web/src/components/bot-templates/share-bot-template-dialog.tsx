import { Trans, useLingui } from "@lingui/react/macro";
import type { BotTemplateSharing } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  Spinner,
  Textarea,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { useId, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorCode, errorDetails } from "../../lib/query/user-error";
import { ErrorNotice } from "../ErrorNotice";
import { Notice } from "../Notice";
import { TemplateContents } from "./bot-templates-dialog";

/**
 * Asks this server's admins to list a bot in Bot templates. Only its configuration is shared,
 * and the owner sees all of it before sending.
 */
export function ShareBotTemplateDialog({ botId, onClose }: { botId: string; onClose: () => void }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const sharing = useQuery({
    ...queries.bots.templateSharing.queryOptions({ input: { botId } }),
    staleTime: 0,
  });
  const latest = sharing.data?.latest;
  // Someone else's bot, or one deleted since, stays refused however often it is read again.
  const refused = ["FORBIDDEN", "NOT_FOUND"].includes(String(errorCode(sharing.error)));

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent size="lg" className="bg-card" data-testid="share-bot-template-dialog">
        <DialogHeader>
          <DialogTitle>
            <Trans>Share as template</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Shares the instructions, scheduled routines and the skills they mention, never chats,
              memory, files or connections. An admin reviews it first.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        {sharing.error ? (
          <ErrorNotice error={errorDetails(sharing.error, t`Could not load this bot`)}>
            {refused ? null : (
              <Button variant="outline" size="sm" onClick={() => void sharing.refetch()}>
                <Trans>Retry</Trans>
              </Button>
            )}
          </ErrorNotice>
        ) : !sharing.data ? (
          <div className="grid place-items-center py-10">
            <Spinner className="size-5 text-muted-foreground" aria-label={t`Loading…`} />
          </div>
        ) : (
          <ShareForm
            // A new request starts from what the last one said.
            key={latest?.id ?? "new"}
            botId={botId}
            sharing={sharing.data}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ShareForm({
  botId,
  sharing,
  onClose,
}: {
  botId: string;
  sharing: BotTemplateSharing;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const ids = useId();
  const queryClient = useQueryClient();
  const { draft, fingerprint, latest, listed } = sharing;
  const [summary, setSummary] = useState(latest?.template.summary ?? "");
  const [sample, setSample] = useState(latest?.template.sample ?? "");
  const stale = [queries.bots.templateSharing.key(), queries.bots.templates.key()];
  const share = useSave({
    save: (listing: { summary: string; sample: string }, rpc) =>
      rpc.bots.shareTemplate({
        botId,
        fingerprint,
        ...listing,
        apps: latest?.template.apps ?? [],
      }),
    stale,
    // The bot may have changed since it was shown; read what it shares now before sending again.
    onFailed: () => queryClient.invalidateQueries({ queryKey: queries.bots.templateSharing.key() }),
  });
  const stop = useSave({
    save: (id: string, rpc) => rpc.bots.unshareTemplate({ botId: id }),
    stale,
  });
  const pending = share.pending || stop.pending;
  const error = share.error ?? stop.error;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!summary.trim() || !sample.trim()) return;
    share.run({ summary, sample });
  }

  return (
    <form onSubmit={submit} className="min-h-0 space-y-5 overflow-y-auto">
      {latest?.status === "pending" ? (
        <Notice tone="warning">
          <Trans>Waiting for an admin to review it.</Trans>
        </Notice>
      ) : latest?.status === "rejected" ? (
        <Notice tone="error">
          <Trans>Not approved: {latest.reason}</Trans>
        </Notice>
      ) : null}
      {listed ? (
        <Notice tone="success">
          <Trans>Listed in Bot templates. Changes show once an admin approves them.</Trans>
        </Notice>
      ) : null}
      <Field>
        <FieldLabel htmlFor={`${ids}-summary`}>
          <Trans>Summary</Trans>
        </FieldLabel>
        <Input
          id={`${ids}-summary`}
          value={summary}
          maxLength={120}
          required
          placeholder={t`What this bot does, in one line`}
          onChange={(event) => setSummary(event.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${ids}-sample`}>
          <Trans>Example</Trans>
        </FieldLabel>
        <Textarea
          id={`${ids}-sample`}
          value={sample}
          maxLength={2000}
          required
          rows={5}
          placeholder={t`A message this bot might send`}
          onChange={(event) => setSample(event.target.value)}
        />
      </Field>
      <TemplateContents name={draft.name} template={{ ...draft, apps: [] }} />
      {error ? <ErrorNotice error={errorDetails(error, t`Could not share this bot`)} /> : null}
      <DialogFooter>
        {latest || listed ? (
          <Button
            type="button"
            variant="ghost"
            className="me-auto text-destructive"
            disabled={pending}
            onClick={() => stop.run(botId)}
          >
            <Trans>Stop sharing</Trans>
          </Button>
        ) : null}
        <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button type="submit" disabled={pending || !summary.trim() || !sample.trim()}>
          {share.pending ? <Trans>Sending…</Trans> : <Trans>Send for review</Trans>}
        </Button>
      </DialogFooter>
    </form>
  );
}
