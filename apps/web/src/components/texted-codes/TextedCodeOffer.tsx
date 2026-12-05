import { Trans, useLingui } from "@lingui/react/macro";
import type { AskCodeOffer, TextedCodeCardNote } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useSave } from "../../lib/query/query";

/** On a pending code card: a texted code the relay found and holds for the person to use. */
export function TextedCodeOffer({
  offer,
  onAnswer,
}: {
  offer: AskCodeOffer;
  onAnswer: (use: boolean) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const answer = useSave({
    save: (use: boolean) => onAnswer(use),
    failed: t`Couldn't use the texted code`,
  });
  const { sender, site } = offer;
  return (
    <div
      data-testid="texted-code-offer"
      className="mt-3 rounded-lg border border-border px-3 py-2.5"
    >
      <p className="text-body text-foreground">{t`Use texts from ${sender} for ${site}?`}</p>
      <div className="mt-2 flex justify-end gap-2">
        <Button
          type="button"
          variant="text"
          data-testid="texted-code-offer-dismiss"
          disabled={answer.pending}
          onClick={() => answer.run(false)}
        >
          <Trans>Not now</Trans>
        </Button>
        <Button
          type="button"
          data-testid="texted-code-offer-use"
          disabled={answer.pending}
          onClick={() => answer.run(true)}
        >
          <Trans>Use</Trans>
        </Button>
      </div>
    </div>
  );
}

/** On a pending code card: why no texted code will be typed for it. */
export function TextedCodeNote({ note }: { note: TextedCodeCardNote }) {
  const { t } = useLingui();
  const text: Record<TextedCodeCardNote, string> = {
    computer_busy: t`A texted code waits until no other run is using this bot's computer.`,
    adjacency: t`No texted code here: the bot did more than sign in before asking.`,
    not_login_bot: t`Texted codes are typed only for a login bot.`,
  };
  return (
    <p data-testid="texted-code-note" className="mt-2 text-body-sm text-muted-foreground">
      {text[note]}
    </p>
  );
}
