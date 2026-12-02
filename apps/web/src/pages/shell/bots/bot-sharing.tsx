import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { Bot, BotSharing } from "@rakazo/contracts";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Toggle,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { reportClientError } from "../../../lib/platform/monitoring";
import { spaceQueries, spaceSeedKey, useQueryUserId, useSave } from "../../../lib/query/query";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { useBoundSpaceId, useSpaceRpc } from "../../../lib/query/space-rpc";
import { errorText } from "../../../lib/query/user-error";
import { PanelSection, SettingsCard } from "./bot-settings-sections";

/** Past this many people the list gets a search box, for teams too big to scroll through. */
const MEMBER_SEARCH_FROM = 8;

/**
 * Who a bot is shared with. Everyone in a Space sees every bot by default; a bot can instead be
 * shared with only chosen people. The person who made it and the Space's owners always keep it.
 */
export function BotSharingSection({
  bot,
  onChanged,
}: {
  bot: Bot;
  /** The bot's row may have moved to its own computer; refresh the shell's copy. */
  onChanged?: () => Promise<unknown> | undefined;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const bound = useBoundSpaceId();
  const spaceId = bound === undefined ? selectedSpaceId() : bound;
  const [open, setOpen] = useState(false);
  const [refreshError, setRefreshError] = useState<unknown>(null);
  const sharing = useQuery({
    queryKey: ["bot-sharing", spaceId, bot.id],
    queryFn: () => rpc.bots.sharing({ botId: bot.id }),
    enabled: Boolean(spaceId),
  });

  const current = sharing.data;
  const summary = !current ? (
    <Trans>Loading…</Trans>
  ) : current.mode === "space" ? (
    <Trans>Everyone in this Space</Trans>
  ) : current.memberCount === 0 ? (
    <Trans>Only its creator and the Space's owners</Trans>
  ) : (
    <Plural value={current.memberCount} one="# chosen person" other="# chosen people" />
  );

  return (
    <PanelSection label={<Trans>Sharing</Trans>}>
      <div data-testid="bot-sharing">
        <SettingsCard>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-body text-foreground">
                <Trans>Who can use it</Trans>
              </div>
              <div className="text-body-sm text-muted-foreground" data-testid="bot-sharing-summary">
                {summary}
              </div>
            </div>
            {current?.canManage ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="bot-sharing-change"
                onClick={() => setOpen(true)}
              >
                <Trans>Change</Trans>
              </Button>
            ) : null}
          </div>
        </SettingsCard>
      </div>
      {open && current ? (
        <SharingDialog
          bot={bot}
          initial={current}
          onClose={() => setOpen(false)}
          onSaved={() => {
            setOpen(false);
            setRefreshError(null);
            void Promise.resolve()
              .then(() => onChanged?.())
              .catch((error: unknown) => {
                reportClientError(error, "rpc.transport", { surface: "bot-sharing" });
                setRefreshError(error);
              });
          }}
        />
      ) : null}
      {sharing.error ? (
        <p className="mt-2 text-body-sm text-destructive">
          {errorText(sharing.error, t`Could not load who can use this bot`)}
        </p>
      ) : null}
      {refreshError ? (
        <p className="mt-2 text-body-sm text-destructive" data-testid="bot-sharing-refresh-error">
          {errorText(
            refreshError,
            t`Sharing was saved, but this bot's settings could not refresh. Reopen the panel to see its computer.`,
          )}
        </p>
      ) : null}
    </PanelSection>
  );
}

function SharingDialog({
  bot,
  initial,
  onClose,
  onSaved,
}: {
  bot: Bot;
  initial: BotSharing;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const userId = useQueryUserId();
  const bound = useBoundSpaceId();
  const spaceId = bound === undefined ? selectedSpaceId() : bound;
  const [mode, setMode] = useState(initial.mode);
  const [picked, setPicked] = useState(() => new Set(initial.memberIds));
  const [query, setQuery] = useState("");
  const always = new Set(initial.alwaysIds);
  // Chosen people need the bot on its own computer; saving moves it there.
  const movesComputer = mode === "selected" && bot.computerMode !== "dedicated";
  const save = useSave({
    save: (input: { mode: BotSharing["mode"]; memberIds: string[] }, client) =>
      client.bots.setSharing({ botId: bot.id, ...input, ownComputer: movesComputer }),
    stale: [["bot-sharing", spaceId, bot.id], spaceSeedKey(userId, spaceId)],
    onSaved: () => onSaved(),
    closesScreen: true,
  });
  const saving = save.pending;
  const error = save.error ? errorText(save.error, t`Could not change who can use this bot`) : null;
  const members = useQuery({
    ...spaceQueries(userId, spaceId ?? "").spaces.members.list.queryOptions({
      input: { spaceId: spaceId ?? "" },
    }),
    enabled: Boolean(spaceId),
  });

  const everyone = members.data?.members ?? [];
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle
    ? everyone.filter((member) =>
        `${member.name} ${member.email}`.toLocaleLowerCase().includes(needle),
      )
    : everyone;

  function submit() {
    if (saving || !spaceId) return;
    save.run({ mode, memberIds: mode === "selected" ? [...picked] : [] });
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !saving && onClose()}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md"
        data-testid="bot-sharing-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            <Trans>Who can use {bot.name}</Trans>
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2">
            <Toggle
              variant="outline"
              pressed={mode === "space"}
              onPressedChange={(pressed) => pressed && setMode("space")}
              className="aria-pressed:border-foreground/40 aria-pressed:text-foreground"
            >
              <Trans>Everyone</Trans>
            </Toggle>
            <Toggle
              variant="outline"
              pressed={mode === "selected"}
              onPressedChange={(pressed) => pressed && setMode("selected")}
              className="aria-pressed:border-foreground/40 aria-pressed:text-foreground"
            >
              <Trans>Chosen people</Trans>
            </Toggle>
          </div>
          {mode === "space" ? null : (
            <>
              <p className="text-body-sm text-muted-foreground">
                <Trans>
                  Only the people ticked below can see and chat with this bot. Anyone else's
                  routines on this bot are paused.
                </Trans>
              </p>
              {movesComputer ? (
                <p
                  className="text-body-sm text-muted-foreground"
                  data-testid="bot-sharing-computer"
                >
                  <Trans>
                    Saving moves {bot.name} to its own computer, because a Team Computer's files are
                    shared by everyone in this Space.
                  </Trans>
                </p>
              ) : null}
              {everyone.length > MEMBER_SEARCH_FROM ? (
                <Input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t`Search people`}
                  aria-label={t`Search people`}
                />
              ) : null}
              <div className="max-h-64 overflow-y-auto rounded-xl bg-muted/50 px-4 py-1">
                {members.isPending ? (
                  <p className="py-3 text-body-sm text-muted-foreground">
                    <Trans>Loading…</Trans>
                  </p>
                ) : members.error ? (
                  <p className="py-3 text-body-sm text-destructive">
                    {errorText(members.error, t`Could not load the people in this Space`)}
                  </p>
                ) : shown.length === 0 ? (
                  <p className="py-3 text-body-sm text-muted-foreground">
                    <Trans>No one matches.</Trans>
                  </p>
                ) : (
                  shown.map((member) => (
                    <Label
                      key={member.userId}
                      className="cursor-pointer gap-3 font-normal text-body text-foreground"
                    >
                      <Checkbox
                        checked={always.has(member.userId) || picked.has(member.userId)}
                        disabled={always.has(member.userId)}
                        onCheckedChange={(checked) =>
                          setPicked((now) => {
                            const next = new Set(now);
                            if (checked) next.add(member.userId);
                            else next.delete(member.userId);
                            return next;
                          })
                        }
                      />
                      <span className="min-w-0 flex-1 truncate" dir="auto">
                        {member.name || member.email}
                        {member.userId === userId ? (
                          <span className="ms-2 text-muted-foreground">
                            <Trans>(you)</Trans>
                          </span>
                        ) : null}
                      </span>
                      {always.has(member.userId) ? (
                        <span className="shrink-0 text-body-sm text-muted-foreground">
                          <Trans>Always</Trans>
                        </span>
                      ) : null}
                    </Label>
                  ))
                )}
              </div>
            </>
          )}
          {error ? <p className="text-body-sm text-destructive">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
          <Button disabled={saving || !spaceId} onClick={submit}>
            <Trans>Save</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
