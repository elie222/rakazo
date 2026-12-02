import { t } from "@lingui/core/macro";
import { Plural, Trans } from "@lingui/react/macro";
import type { ListedBot } from "@rakazo/contracts";
import { BOT_AVATAR_LOOK_MAX_LENGTH } from "@rakazo/contracts";
import {
  BotAvatar,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@rakazo/ui-web";
import { Button } from "@rakazo/ui-web/components/ui/button";
import { Spinner } from "@rakazo/ui-web/components/ui/spinner";
import { Textarea } from "@rakazo/ui-web/components/ui/textarea";
import { useQuery } from "@tanstack/react-query";
import { RotateCw, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";

/** One look described once, drawn for every bot in the Space so they read as a set. */
export function GenerateAvatarsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queries = useSpaceQueries();
  const listOptions = queries.bots.list.queryOptions();
  const bots = (useQuery({ ...listOptions, enabled: open }).data ?? []).filter(
    (bot) => !bot.parentBotId,
  );
  const [look, setLook] = useState("");
  const [request, setRequest] = useState<{ look: string; round: number } | null>(null);
  const [pictures, setPictures] = useState<Record<string, string>>({});
  const chosen = bots.filter((bot) => pictures[bot.id]);
  const apply = useSave({
    save: (looks: { botId: string; color: string }[], rpc) =>
      Promise.all(looks.map((look) => rpc.bots.update(look))),
    stale: [listOptions.queryKey],
    onSaved: () => onOpenChange(false),
    closesScreen: true,
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" className="p-6" data-testid="generate-avatars">
        <DialogHeader>
          <DialogTitle>
            <Trans>Generate avatars</Trans>
          </DialogTitle>
        </DialogHeader>
        <form
          className="mt-4 flex items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const style = look.trim();
            if (style) setRequest((now) => ({ look: style, round: (now?.round ?? 0) + 1 }));
          }}
        >
          <Textarea
            aria-label={t`Describe a style for every bot`}
            placeholder={t`Illustrated portraits with a navy and green ring, white background`}
            value={look}
            maxLength={BOT_AVATAR_LOOK_MAX_LENGTH}
            rows={2}
            onChange={(event) => setLook(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <Button type="submit" variant="secondary" disabled={!look.trim()}>
            <Sparkles size={14} />
            <Trans>Generate</Trans>
          </Button>
        </form>
        <div className="mt-5 grid min-h-0 flex-1 grid-cols-3 content-start gap-x-2 gap-y-4 overflow-y-auto sm:grid-cols-5">
          {bots.map((bot) => (
            <GeneratedBotPicture
              key={bot.id}
              bot={bot}
              request={request}
              picture={pictures[bot.id]}
              onPicture={(image) => setPictures((now) => ({ ...now, [bot.id]: image }))}
            />
          ))}
        </div>
        {apply.error ? (
          <p role="alert" className="mt-3 text-body-sm text-destructive">
            {errorText(apply.error, t`Couldn't save the avatars`)}
          </p>
        ) : null}
        <DialogFooter className="mt-4">
          <Button variant="ghost" type="button" onClick={() => onOpenChange(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            type="button"
            disabled={!chosen.length || apply.pending}
            onClick={() =>
              apply.run(
                chosen.map((bot) => ({ botId: bot.id, color: pictures[bot.id] ?? bot.color })),
              )
            }
          >
            <Plural value={chosen.length} one="Use # avatar" other="Use # avatars" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function GeneratedBotPicture({
  bot,
  request,
  picture,
  onPicture,
}: {
  bot: ListedBot;
  request: { look: string; round: number } | null;
  picture: string | undefined;
  onPicture: (image: string) => void;
}) {
  const generate = useSave({
    save: (look: string, rpc) => rpc.botAvatars.generate({ botId: bot.id, look }),
    onSaved: ({ image }) => onPicture(image),
  });
  const { run } = generate;
  useEffect(() => {
    if (request) run(request.look);
  }, [request]);
  const failed = generate.error && !generate.pending;

  return (
    <div className="flex min-w-0 flex-col items-center gap-1.5">
      <button
        type="button"
        disabled={!request || generate.pending}
        onClick={() => request && run(request.look)}
        aria-label={t`Generate again for ${bot.name}`}
        title={failed ? errorText(generate.error, t`Couldn't generate a picture`) : undefined}
        className="group relative rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
      >
        <BotAvatar
          color={picture ?? bot.color}
          identity={bot.id}
          avatarSet={bot.avatarSet}
          size={64}
        />
        {generate.pending ? (
          <span className="absolute inset-0 grid place-items-center rounded-full bg-background/70">
            <Spinner />
          </span>
        ) : request ? (
          <span
            className={`absolute inset-0 grid place-items-center rounded-full bg-background/70 transition-opacity ${
              failed ? "opacity-100 text-destructive" : "opacity-0 group-hover:opacity-100"
            }`}
          >
            <RotateCw size={16} />
          </span>
        ) : null}
      </button>
      <span className="w-full truncate text-center text-label text-muted-foreground">
        {bot.name}
      </span>
    </div>
  );
}
