import type { Bot } from "@autobots/contracts";
import { botsWithOwnModel } from "@autobots/core";
import { Button, Popover, PopoverContent, PopoverTrigger, toast } from "@autobots/ui-web";
import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Bot as BotIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSave } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";

/**
 * Bots that ignore the main model. They stay out of sight behind a small icon by the
 * heading, and come up as a toast when the main model changes and they would not follow,
 * so a space-wide switch (say, after a subscription runs out) is still one step.
 */
export function SpaceBotsModelButton({ mainModelKey }: { mainModelKey: string }) {
  const rpc = useSpaceRpc();
  const { t } = useLingui();
  const [bots, setBots] = useState<Bot[] | null>(null);
  const [open, setOpen] = useState(false);
  const shownKey = useRef<string | null>(null);
  const latest = useRef(0);
  const known = useRef<Bot[]>([]);

  // Only the newest list counts, so a slow earlier one cannot bring back old overrides.
  // A replaced request gives undefined; a failed one, the last list that loaded.
  const load = useCallback(() => {
    const request = ++latest.current;
    return rpc.bots.list().then(
      (next) => {
        if (request !== latest.current) return undefined;
        known.current = next;
        setBots(next);
        return next;
      },
      () => (request === latest.current ? known.current : undefined),
    );
  }, [rpc]);

  const pinned = bots ? botsWithOwnModel(bots) : [];

  const switchAll = useSave({
    // Each bot saves on its own; any that fail are named and stay listed to retry.
    save: (targets: Bot[], client) =>
      Promise.allSettled(
        targets.map((bot) =>
          client.bots.update({
            botId: bot.id,
            modelProvider: null,
            modelId: null,
            thinkingLevel: null,
          }),
        ),
      ),
    onSaved: async (results, targets) => {
      setOpen(false);
      const failed = targets.filter((_, index) => results[index]?.status === "rejected");
      // Switched bots drop off at once, even if the refresh below fails.
      const switched = new Set(targets.filter((bot) => !failed.includes(bot)).map((bot) => bot.id));
      known.current = known.current.map((bot) =>
        switched.has(bot.id) ? { ...bot, modelProvider: null, modelId: null } : bot,
      );
      setBots(known.current);
      if (failed.length) {
        const failedNames = failed.map((bot) => bot.name).join(", ");
        toast.error(t`Could not switch ${failedNames}. Try again.`);
      }
      await load();
    },
  });
  // The notice outlives the render that raised it, so its action reaches the latest hook.
  const switchLatest = useRef(switchAll.run);
  switchLatest.current = switchAll.run;

  useEffect(() => {
    // The first load is what was already there; later ones follow a main model change.
    const changed = shownKey.current !== null && shownKey.current !== mainModelKey;
    shownKey.current = mainModelKey;
    void load().then((next) => {
      const stay = next ? botsWithOwnModel(next) : [];
      if (!changed || !stay.length) return;
      const names = stay.map((bot) => bot.name).join(", ");
      const count = stay.length;
      toast(
        t`${plural(count, { one: `${names} keeps its own model`, other: `${names} keep their own model` })}`,
        {
          id: "space-bots-model",
          action: { label: t`Use main model`, onClick: () => switchLatest.current(stay) },
        },
      );
    });
  }, [load, mainModelKey, t]);

  // The notice acts on this Space's bots, so it goes when this view does.
  useEffect(() => () => void toast.dismiss("space-bots-model"), []);

  if (!pinned.length) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="space-bots-model"
        aria-label={t`Bots with their own model`}
        render={<Button variant="ghost" size="xs" className="text-muted-foreground" />}
      >
        <BotIcon aria-hidden />
        {pinned.length}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64">
        <p className="px-1 text-label text-muted-foreground">{t`Bots with their own model`}</p>
        <ul className="text-body-sm">
          {pinned.map((bot) => (
            <li key={bot.id} className="truncate px-1 py-1">
              {bot.name}
            </li>
          ))}
        </ul>
        <Button
          variant="secondary"
          size="sm"
          disabled={switchAll.pending}
          onClick={() => switchAll.run(pinned)}
        >
          {switchAll.pending ? t`Switching…` : t`Use main model`}
        </Button>
      </PopoverContent>
    </Popover>
  );
}
