import { Trans, useLingui } from "@lingui/react/macro";
import type { AskCodeOffer } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useSave } from "../../lib/query/query";

/**
 * On a pending code card: a texted code the relay found and holds for the person to use. Mounted
 * for as long as the card can take one, so a refused tap still says why after the offer is gone.
 */
export function TextedCodeOffer({
  offer,
  onAnswer,
}: {
  offer: AskCodeOffer | undefined;
  onAnswer: (use: boolean) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const answer = useSave({
    save: (use: boolean) => onAnswer(use),
    failed: t`Couldn't use the texted code`,
  });
  if (!offer) return null;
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
