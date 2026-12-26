import { useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import {
  botModelKey,
  botModelPick,
  fallbackModelOffer,
  normalizeRunError,
  runErrorOffersModelFallback,
} from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import type { ModelFallbackRecovery } from "./composer-error";

/**
 * When the composer model picker is on and a user chat run fails on a model/quota/credit error,
 * offers a one-click switch+retry to the first configured backup model and a quick "Switch model"
 * action to open the picker.
 */
export function useModelFallbackRecovery({
  enabled,
  bot,
  runError,
  onBotSaved,
  onRetryRun,
  onSwitchModel,
}: {
  enabled: boolean;
  bot: Bot | undefined;
  runError: string | null;
  onBotSaved: (bot: Bot) => void;
  onRetryRun?: () => void;
  onSwitchModel: () => void;
}): ModelFallbackRecovery | null {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const eligible = Boolean(
    enabled && bot && runError && runErrorOffersModelFallback(normalizeRunError(runError)),
  );
  const backups = useQuery({ ...queries.models.backups.queryOptions(), enabled: eligible }).data;
  const credentials = useQuery({
    ...queries.models.credentials.queryOptions(),
    enabled: eligible,
  }).data;
  const catalog = useQuery({ ...queries.models.list.queryOptions(), enabled: eligible }).data;
  const me = useQuery({ ...queries.me.queryOptions(), enabled: eligible }).data;
  const switchAndRetry = useSave({
    save: (key: string, client) => {
      if (!bot) throw new Error("No active bot");
      return client.bots.update({ botId: bot.id, ...botModelPick(key) });
    },
    stale: [queries.bots.list.key()],
    onSaved: (updated) => {
      onBotSaved(updated);
      onRetryRun?.();
    },
    onFailed: (error: Error) => toast.error(errorText(error, t`Could not switch model`)),
  });

  if (!eligible || !bot) return null;
  const offer =
    backups && credentials && catalog && me
      ? fallbackModelOffer({
          backups,
          credentials,
          catalog: catalog.map(localizeModelEntry),
          me,
          modelKey: botModelKey(bot),
        })
      : null;

  return {
    backup:
      offer && onRetryRun
        ? {
            label: offer.label,
            pending: switchAndRetry.pending,
            onUse: () => switchAndRetry.run(offer.key),
          }
        : null,
    onSwitchModel,
  };
}
