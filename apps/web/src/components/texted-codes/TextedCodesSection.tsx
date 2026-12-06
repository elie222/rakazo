import { Trans, useLingui } from "@lingui/react/macro";
import type { TextedCodesStatus } from "@rakazo/contracts";
import { isIdentityConfirmationRequired } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Label,
  SectionHeading,
  Switch,
  toast,
} from "@rakazo/ui-web";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, X } from "lucide-react";
import { useId, useState } from "react";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { useLab } from "../../lib/use-lab";
import { useIdentityConfirmation } from "../account/ConfirmIdentityDialog";
import { ConfirmDialog } from "../ConfirmDialog";
import { PairingString } from "../credential-providers/CredentialProvidersSection";

function useTextedCodesQuery() {
  const rpc = useSpaceRpc();
  return queryOptions({
    queryKey: [...useSpaceQueries().key(), "texted-codes"],
    queryFn: (): Promise<TextedCodesStatus> => rpc.textedCodes.get(),
  });
}

type Action =
  | { kind: "pair" }
  | { kind: "disconnect" }
  | { kind: "enable"; enabled: boolean }
  | { kind: "remove"; id: string };

/**
 * Vault → Texted codes (Labs): the person's relay, a device of theirs that reads the codes texted
 * to them and sends one in when a bot signing in for them asks for it. Pairing shows its key
 * once.
 */
export function TextedCodesSection() {
  const on = useLab("texted_codes");
  const status = useQuery({ ...useTextedCodesQuery(), enabled: on }).data;
  if (!on || !status) return null;
  return <TextedCodes status={status} />;
}

function TextedCodes({ status }: { status: TextedCodesStatus }) {
  const { t } = useLingui();
  const switchId = useId();
  const query = useTextedCodesQuery();
  const queryClient = useQueryClient();
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  // Shown once, never cached or stored; it goes when the section does.
  const [pairing, setPairing] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const action = useSave({
    save: async (input: Action, rpc): Promise<{ status?: TextedCodesStatus; pairing?: string }> => {
      const { textedCodes } = rpc;
      if (input.kind === "pair")
        return (await withIdentityConfirmation(() => textedCodes.createPairing())) satisfies {
          pairing: string;
        };
      if (input.kind === "disconnect") return { status: await textedCodes.disconnect() };
      if (input.kind === "remove")
        return { status: await textedCodes.removeSender({ id: input.id }) };
      const { enabled } = input;
      return {
        status: await (enabled
          ? withIdentityConfirmation(() => textedCodes.setEnabled({ enabled }))
          : textedCodes.setEnabled({ enabled })),
      };
    },
    stale: (input) => (input.kind === "pair" ? [query.queryKey] : []),
    // Closing the confirmation is a choice, not a failure.
    onFailed: (failure) => {
      if (!isIdentityConfirmationRequired(failure))
        toast.error(errorText(failure, t`Couldn't update texted codes`));
    },
    onSaved: (saved, input) => {
      if (saved.status) queryClient.setQueryData(query.queryKey, saved.status);
      if (saved.pairing) setPairing(saved.pairing);
      if (input.kind === "disconnect") {
        setPairing(null);
        setDisconnecting(false);
      }
    },
  });
  const busy = action.pending;
  const failed = action.error;
  const error = !failed || isIdentityConfirmationRequired(failed) ? null : errorText(failed);
  const lastFill = status.lastFillAt ? formatRelativeTime(status.lastFillAt) : null;
  const state = !status.paired
    ? t`Not set up`
    : !status.connected
      ? t`Not connected`
      : t`Connected`;

  return (
    <section data-testid="texted-codes" className="space-y-2 pt-2">
      <SectionHeading variant="label">
        <Trans>Texted codes</Trans>
      </SectionHeading>
      <div className="overflow-hidden rounded-xl bg-muted/50">
        <div className="flex items-center gap-3 px-3.5 py-2.5">
          <span className="min-w-0 flex-1">
            <span
              data-testid="texted-codes-state"
              className="block truncate text-body text-foreground"
            >
              {state}
            </span>
            {status.paired && lastFill ? (
              <span className="block truncate text-body-sm text-muted-foreground">
                {t`Last code ${lastFill}`}
              </span>
            ) : null}
          </span>
          {status.paired ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={t`More`}
                data-testid="texted-codes-more"
                disabled={busy}
                render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground" />}
              >
                <MoreHorizontal />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto min-w-44">
                <DropdownMenuItem
                  data-testid="texted-codes-pair-again"
                  onClick={() => action.run({ kind: "pair" })}
                >
                  <Trans>Pair again</Trans>
                </DropdownMenuItem>
                <DropdownMenuItem
                  data-testid="texted-codes-disconnect"
                  className="text-destructive"
                  onClick={() => {
                    action.reset();
                    setDisconnecting(true);
                  }}
                >
                  <Trans>Disconnect</Trans>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button
              type="button"
              size="sm"
              data-testid="texted-codes-pair"
              disabled={busy}
              onClick={() => action.run({ kind: "pair" })}
            >
              <Trans>Pair</Trans>
            </Button>
          )}
        </div>
        {pairing ? (
          <PairingString
            key={pairing}
            text={pairing}
            hint={
              <Trans>Paste this into your relay's pair command. It won't be shown again.</Trans>
            }
            onDone={() => setPairing(null)}
          />
        ) : null}
        {status.paired ? (
          <div className="flex items-center gap-3 border-t border-border/60 px-3.5 py-2.5">
            <Label htmlFor={switchId} id={`${switchId}-label`} className="min-w-0 flex-1 text-body">
              <Trans>Use texted codes</Trans>
            </Label>
            <Switch
              id={switchId}
              // Named from the label explicitly: Base UI only finds it after hydration otherwise.
              aria-labelledby={`${switchId}-label`}
              data-testid="texted-codes-enabled"
              checked={status.enabled}
              disabled={busy}
              onCheckedChange={(enabled) => action.run({ kind: "enable", enabled })}
            />
          </div>
        ) : null}
      </div>
      {status.senders.length ? (
        <div data-testid="texted-codes-senders" className="space-y-2 pt-2">
          <SectionHeading variant="label">
            <Trans>Allowed senders</Trans>
          </SectionHeading>
          <ul className="divide-y divide-border/60 overflow-hidden rounded-xl bg-muted/50">
            {status.senders.map((sender) => (
              <li key={sender.id} className="flex items-center gap-3 px-3.5 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body text-foreground">{sender.sender}</span>
                  <span className="block truncate text-body-sm text-muted-foreground">
                    {sender.site}
                  </span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label={t`Stop using texts from ${sender.sender} for ${sender.site}`}
                  data-testid="texted-codes-sender-remove"
                  disabled={busy}
                  onClick={() => action.run({ kind: "remove", id: sender.id })}
                >
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {disconnecting ? (
        <ConfirmDialog
          onCancel={() => {
            setDisconnecting(false);
            action.reset();
          }}
          title={t`Disconnect your relay?`}
          description={t`Codes stop coming in from it, and the senders you allowed are forgotten.`}
          busy={busy}
          error={error}
          onConfirm={() => action.run({ kind: "disconnect" })}
          confirmLabel={<Trans>Disconnect</Trans>}
        />
      ) : null}
      {identityDialog}
    </section>
  );
}
