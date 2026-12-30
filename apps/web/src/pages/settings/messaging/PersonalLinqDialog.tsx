import { Trans, useLingui } from "@lingui/react/macro";
import type { PersonalLinqConnection, PersonalLinqProvider } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  OptionSelect,
  toast,
  useCopyText,
} from "@rakazo/ui-web";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useEffectEvent, useId, useState } from "react";
import { useSave } from "../../../lib/query/query";
import { useSpaceRpc } from "../../../lib/query/space-rpc";

export type BotChoice = { id: string; name: string; spaceName?: string };

const LINQ_SIGNUP_URL = "https://linqapp.com";

export function PersonalLinqDialog({
  provider,
  existing,
  bots,
  onClose,
  onSaved,
}: {
  provider: PersonalLinqProvider | null;
  existing?: PersonalLinqConnection | null;
  bots: readonly BotChoice[];
  onClose: () => void;
  onSaved: (connection: PersonalLinqConnection) => Promise<void> | void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const [copied, copy] = useCopyText();
  const idPrefix = useId();
  const [prepared, setPrepared] = useState<{ id: string; webhookUrl: string } | null>(null);
  const [botId, setBotId] = useState<string>("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [allowedMarkets, setAllowedMarkets] = useState("EEA, BR, TR");

  const open = provider !== null;
  const isWhatsApp = provider === "linq-whatsapp";

  const saveConnection = useSave({
    save: (
      input: {
        id?: string;
        provider: PersonalLinqProvider;
        botId: string;
        phoneNumber: string;
        apiKey: string;
        signingSecret: string;
        allowedMarkets?: string;
      },
      client,
    ) => client.messaging.personal.save(input),
    onSaved: async (saved) => {
      toast.success(t`Saved`);
      await onSaved(saved);
      onClose();
    },
    failed: t`Couldn't save Linq connection`,
  });

  // An event, because the bot list is new on every render behind the dialog and must not reset it.
  const chooseFirstBot = useEffectEvent(() => setBotId(existing?.botId ?? bots[0]?.id ?? ""));
  useEffect(() => {
    if (!provider) return;
    chooseFirstBot();
    setPhoneNumber(existing?.phoneNumber ?? "");
    setApiKey("");
    setSigningSecret("");
    setAllowedMarkets(existing?.allowedMarkets?.join(", ") ?? "EEA, BR, TR");
    if (existing) {
      setPrepared({ id: existing.id, webhookUrl: existing.webhookUrl });
      return;
    }
    setPrepared(null);
    let cancelled = false;
    void rpc.messaging.personal
      .prepare({ provider })
      .then((next) => {
        if (!cancelled) setPrepared(next);
      })
      .catch(() => {
        if (!cancelled) toast.error(t`Couldn't prepare webhook URL`);
      });
    return () => {
      cancelled = true;
    };
  }, [provider, existing, rpc, t]);

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!provider || !botId || saveConnection.pending) return;
    saveConnection.run({
      ...(prepared?.id ? { id: prepared.id } : {}),
      provider,
      botId,
      phoneNumber,
      apiKey,
      signingSecret,
      ...(isWhatsApp ? { allowedMarkets } : {}),
    });
  }

  const webhookUrl = prepared?.webhookUrl ?? "";
  const canSave =
    Boolean(botId) &&
    phoneNumber.trim().length > 0 &&
    apiKey.trim().length > 0 &&
    signingSecret.trim().length > 0 &&
    (!isWhatsApp || allowedMarkets.trim().length > 0);

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent className="max-w-md">
        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <DialogHeader>
            <DialogTitle>
              {isWhatsApp ? <Trans>Connect WhatsApp</Trans> : <Trans>Connect iMessage</Trans>}
            </DialogTitle>
            <DialogDescription>
              <Trans>
                Sign up for a free{" "}
                <a
                  href={LINQ_SIGNUP_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-0.5 text-foreground underline underline-offset-4"
                >
                  Linq account
                  <ExternalLinkIcon className="size-3" aria-hidden />
                </a>{" "}
                to connect your own number.
              </Trans>
            </DialogDescription>
          </DialogHeader>

          {webhookUrl ? (
            <Field>
              <FieldLabel htmlFor={`${idPrefix}-webhook`}>
                <Trans>Webhook URL</Trans>
              </FieldLabel>
              <div className="flex items-center gap-2">
                <Input
                  id={`${idPrefix}-webhook`}
                  value={webhookUrl}
                  readOnly
                  className="font-mono text-body-sm"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  aria-label={t`Copy webhook URL`}
                  onClick={() => void copy(webhookUrl)}
                >
                  {copied ? <CheckIcon className="size-4" /> : <CopyIcon className="size-4" />}
                </Button>
              </div>
              <FieldDescription>
                <Trans>Add this URL in Linq webhooks to get your signing secret.</Trans>
              </FieldDescription>
            </Field>
          ) : null}

          {bots.length > 1 ? (
            <Field>
              <FieldLabel htmlFor={`${idPrefix}-bot`}>
                <Trans>Bot</Trans>
              </FieldLabel>
              <OptionSelect
                id={`${idPrefix}-bot`}
                value={botId || null}
                onValueChange={setBotId}
                options={bots.map((bot) => ({
                  value: bot.id,
                  label: bot.spaceName ? `${bot.name} (${bot.spaceName})` : bot.name,
                }))}
              />
            </Field>
          ) : null}

          <Field>
            <FieldLabel htmlFor={`${idPrefix}-phone`}>
              <Trans>Phone number</Trans>
            </FieldLabel>
            <Input
              id={`${idPrefix}-phone`}
              value={phoneNumber}
              onChange={(event) => setPhoneNumber(event.target.value)}
              placeholder="+15550008888"
              autoComplete="off"
              required
            />
          </Field>

          <Field>
            <FieldLabel htmlFor={`${idPrefix}-api-key`}>
              <Trans>API key</Trans>
            </FieldLabel>
            <Input
              id={`${idPrefix}-api-key`}
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              autoComplete="off"
              required
            />
          </Field>

          <Field>
            <FieldLabel htmlFor={`${idPrefix}-secret`}>
              <Trans>Signing secret</Trans>
            </FieldLabel>
            <Input
              id={`${idPrefix}-secret`}
              type="password"
              value={signingSecret}
              onChange={(event) => setSigningSecret(event.target.value)}
              placeholder="whsec_..."
              autoComplete="off"
              required
            />
          </Field>

          {isWhatsApp ? (
            <Field>
              <FieldLabel htmlFor={`${idPrefix}-markets`}>
                <Trans>Allowed markets</Trans>
              </FieldLabel>
              <Input
                id={`${idPrefix}-markets`}
                value={allowedMarkets}
                onChange={(event) => setAllowedMarkets(event.target.value)}
                placeholder="EEA, BR, TR"
                autoComplete="off"
                required
              />
              <FieldDescription>
                <Trans>WhatsApp AI assistants are limited to EEA, BR, and TR.</Trans>
              </FieldDescription>
            </Field>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              onClick={onClose}
              disabled={saveConnection.pending}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={!canSave || saveConnection.pending}>
              {saveConnection.pending ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
