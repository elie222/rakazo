import { Trans, useLingui } from "@lingui/react/macro";
import type { BotEmailAddress } from "@rakazo/contracts";
import { parseBotEmailName, suggestedEmailName } from "@rakazo/contracts";
import { Button, Input } from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Copy, X } from "lucide-react";
import { useState } from "react";
import { useCopyText } from "../lib/copy-text";
import { useSave, useSpaceQueries } from "../lib/query/query";
import { useSpaceRpc } from "../lib/query/space-rpc";
import { errorText } from "../lib/query/user-error";
import { ConfirmDialog } from "./ConfirmDialog";

/** A bot's email address with a copy button, or the form that claims it for good. */
export function BotEmailAddressField(props: {
  bot: { id: string; name: string };
  domain: string;
  address: string | null;
  onClaimed?: (address: string) => void;
}) {
  // A fresh form per bot, so a name suggested for one bot is never claimed for another.
  return <AddressField key={props.bot.id} {...props} />;
}

function AddressField({
  bot,
  domain,
  address,
  onClaimed,
}: {
  bot: { id: string; name: string };
  domain: string;
  address: string | null;
  onClaimed?: (address: string) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();
  const queryClient = useQueryClient();
  const [copied, copy] = useCopyText();
  const [name, setName] = useState(() => suggestedEmailName(bot.name));
  const [claiming, setClaiming] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);

  async function claim() {
    const parsed = parseBotEmailName(name);
    if (parsed.problem) {
      setClaimError(
        {
          length: t`Use 2 to 64 characters`,
          taken: t`That address isn't available`,
          characters: t`Use letters, numbers, dots, dashes or underscores`,
        }[parsed.problem],
      );
      return;
    }
    setClaiming(true);
    setClaimError(null);
    try {
      const claimed = await rpc.bots.claimEmailAddress({ botId: bot.id, name: parsed.name });
      queryClient.setQueryData(
        queries.bots.emailAddress.queryKey({ input: { botId: bot.id } }),
        (current) => (current ? { ...current, address: claimed.address } : current),
      );
      // The Vault lists every bot's address and Mail lists every bot with a mailbox.
      void queryClient.invalidateQueries({ queryKey: queries.bots.emailAddresses.queryKey() });
      void queryClient.invalidateQueries({ queryKey: queries.mail.mailboxes.queryKey() });
      onClaimed?.(claimed.address);
    } catch (error) {
      setClaimError(errorText(error, t`That address isn't available`));
    } finally {
      setClaiming(false);
    }
  }

  if (address) {
    return (
      <div className="flex items-center gap-1 rounded-lg bg-muted py-0.5 pr-0.5 pl-2.5">
        <span className="min-w-0 flex-1 break-all text-label text-foreground/75">{address}</span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={copied ? t`Copied` : t`Copy ${address}`}
          onClick={() => copy(address)}
          className="text-muted-foreground"
        >
          {copied ? <Check /> : <Copy />}
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-2.5">
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void claim();
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Input
            aria-label={t`Email address`}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setClaimError(null);
            }}
            className="min-w-0 flex-1 font-mono text-label"
          />
          <span className="shrink-0 font-mono text-label text-muted-foreground">@{domain}</span>
        </div>
        <Button type="submit" variant="secondary" size="sm" disabled={claiming || !name}>
          <Trans>Claim</Trans>
        </Button>
      </form>
      {claimError ? (
        <p role="alert" className="text-body-sm text-destructive">
          {claimError}
        </p>
      ) : null}
    </div>
  );
}

function BotEmailRecipients({ botId, addresses }: { botId: string; addresses: string[] }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [draft, setDraft] = useState("");
  const change = useSave({
    failed: t`Could not update email recipients`,
    save: (input: { address: string; allow: boolean }, client) =>
      client.bots.setEmailRecipient({ botId, ...input }),
    stale: [queries.bots.emailAddress.queryKey({ input: { botId } })],
    onSaved: () => setDraft(""),
  });
  return (
    <div className="mt-3 space-y-1">
      <div className="text-label font-medium">
        <Trans>Allowed recipients</Trans>
      </div>
      {addresses.map((address) => (
        <div className="flex items-center gap-1" key={address}>
          <span className="min-w-0 flex-1 break-all text-label">{address}</span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={t`Remove ${address}`}
            disabled={change.pending}
            onClick={() => change.run({ address, allow: false })}
          >
            <X />
          </Button>
        </div>
      ))}
      <form
        className="flex gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          if (!change.pending && draft.trim()) change.run({ address: draft.trim(), allow: true });
        }}
      >
        <Input
          className="text-label md:text-label"
          type="email"
          required
          aria-label={t`Recipient email`}
          placeholder={t`Recipient email`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={!draft.trim() || change.pending}
        >
          <Trans>Allow</Trans>
        </Button>
      </form>
    </div>
  );
}

export function BotEmailSettings({
  bot,
  email,
  unlinking,
  onClose,
}: {
  bot: { id: string; name: string };
  email: NonNullable<BotEmailAddress>;
  unlinking: string | null;
  onClose: () => void;
}) {
  const botId = bot.id;
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const unlink = useSave({
    failed: t`Could not unlink email address`,
    save: (address: string, client) => client.bots.unlinkEmailAddress({ botId, address }),
    stale: [
      queries.bots.emailAddress.queryKey({ input: { botId } }),
      queries.bots.emailAddresses.queryKey(),
      queries.mail.mailboxes.queryKey(),
    ],
    onSaved: onClose,
  });
  return (
    <div data-testid="bot-email" className="mt-2 w-full max-w-sm text-left">
      <BotEmailAddressField bot={bot} domain={email.domain} address={email.address} />
      {email.address && email.allowedRecipients ? (
        <BotEmailRecipients key={email.address} botId={botId} addresses={email.allowedRecipients} />
      ) : null}
      {unlinking && unlinking === email.address ? (
        <ConfirmDialog
          title={t`Unlink ${unlinking}?`}
          description={t`This address will stop receiving mail and can never be claimed again. The bot and its existing mail are kept.`}
          confirmLabel={t`Unlink`}
          busy={unlink.pending}
          onCancel={onClose}
          onConfirm={() => unlink.run(unlinking)}
        />
      ) : null}
    </div>
  );
}
