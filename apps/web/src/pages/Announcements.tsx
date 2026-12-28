import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { Announcement } from "@rakazo/contracts";
import {
  ANNOUNCEMENT_BODY_MAX_LENGTH,
  ANNOUNCEMENT_TITLE_MAX_LENGTH,
  announcementDraft,
  announcementDraftReady,
  announcementWrite,
} from "@rakazo/contracts";
import { followStream } from "@rakazo/core";
import {
  Button,
  buttonVariants,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  SectionHeading,
  Switch,
  Textarea,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Megaphone, MoreHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { WindowChrome } from "../components/WindowChrome";
import { desktopBridge } from "../lib/platform/desktop";
import { useSave, useSpaceQueries } from "../lib/query/query";

export function AnnouncementsPage() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const feed = useQuery(queries.announcements.list.queryOptions());
  const [editor, setEditor] = useState<Announcement | "new" | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Announcement | null>(null);
  const markedRead = useRef(false);

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: queries.announcements.list.key() });

  const markRead = useSave({
    save: async (_: undefined, client) => {
      await client.announcements.markRead();
    },
    stale: [queries.announcements.list.key()],
  });

  useEffect(() => {
    if (!feed.data || markedRead.current || feed.data.unreadCount === 0) return;
    markedRead.current = true;
    markRead.run(undefined);
  }, [feed.data, markRead]);

  useEffect(() => {
    return followStream(
      (signal) => queries.notifications.subscribe.call(undefined, { signal }),
      (frame) => {
        if (frame.type === "announcements") void refresh();
      },
    );
  }, [queries.notifications.subscribe]);

  const items = feed.data?.items ?? [];
  const canManage = feed.data?.canManage === true;

  return (
    <div className="flex h-dvh min-w-0 flex-col overflow-hidden bg-background text-foreground">
      {desktopBridge() ? <WindowChrome /> : null}
      <header className="flex items-center gap-3 border-b px-4 py-3">
        <Link
          to="/app"
          className={buttonVariants({ variant: "ghost", size: "icon" })}
          aria-label={t`Back`}
        >
          <ChevronLeft className="rtl:rotate-180" />
        </Link>
        <SectionHeading as="h2" variant="heading" className="min-w-0 flex-1">
          <Trans>Announcements</Trans>
        </SectionHeading>
        {canManage ? (
          <Button size="sm" onClick={() => setEditor("new")}>
            <Trans>New announcement</Trans>
          </Button>
        ) : null}
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-6">
          {feed.isPending ? null : items.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Megaphone />
                </EmptyMedia>
                <EmptyTitle>
                  <Trans>No announcements yet</Trans>
                </EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            items.map((item) => (
              <article key={item.id} className="flex flex-col gap-2">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <SectionHeading as="h2">{item.title}</SectionHeading>
                    <div className="flex flex-wrap gap-x-3 text-body-sm text-muted-foreground">
                      {item.pinned ? (
                        <span>
                          <Trans>Pinned</Trans>
                        </span>
                      ) : null}
                      {item.authorName ? <span>{item.authorName}</span> : null}
                      <span>{new Date(item.updatedAt).toLocaleString()}</span>
                    </div>
                  </div>
                  {canManage ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={t`Announcement options`}
                          />
                        }
                      >
                        <MoreHorizontal aria-hidden="true" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => setEditor(item)}>
                          <Trans>Edit</Trans>
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => setPendingDelete(item)}>
                          <Trans>Delete</Trans>
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
                <ChatMarkdown>{item.body}</ChatMarkdown>
              </article>
            ))
          )}
        </div>
      </main>
      {editor ? (
        <AnnouncementEditor
          announcement={editor === "new" ? null : editor}
          onClose={() => setEditor(null)}
        />
      ) : null}
      {pendingDelete ? (
        <DeleteAnnouncement announcement={pendingDelete} onClose={() => setPendingDelete(null)} />
      ) : null}
    </div>
  );
}

function AnnouncementEditor({
  announcement,
  onClose,
}: {
  announcement: Announcement | null;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const draft = announcementDraft(announcement);
  const [title, setTitle] = useState(draft.title);
  const [body, setBody] = useState(draft.body);
  const [pinned, setPinned] = useState(draft.pinned);
  const save = useSave({
    save: async (_: undefined, client) => {
      const input = announcementWrite(title, body, pinned);
      if (announcement) await client.announcements.update({ id: announcement.id, ...input });
      else await client.announcements.create(input);
    },
    failed: announcement ? t`Could not save announcement` : t`Could not publish announcement`,
    stale: [queries.announcements.list.key()],
    onSaved: onClose,
  });
  const ready = announcementDraftReady(title, body);

  return (
    <Dialog open onOpenChange={(open) => !open && !save.pending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {announcement ? <Trans>Edit announcement</Trans> : <Trans>New announcement</Trans>}
          </DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready) save.run(undefined);
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="announcement-title">
                <Trans>Title</Trans>
              </FieldLabel>
              <Input
                id="announcement-title"
                value={title}
                maxLength={ANNOUNCEMENT_TITLE_MAX_LENGTH}
                onChange={(event) => setTitle(event.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="announcement-body">
                <Trans>Message</Trans>
              </FieldLabel>
              <Textarea
                id="announcement-body"
                value={body}
                maxLength={ANNOUNCEMENT_BODY_MAX_LENGTH}
                onChange={(event) => setBody(event.target.value)}
              />
            </Field>
            <Field className="flex-row items-center justify-between">
              <FieldLabel htmlFor="announcement-pinned">
                <Trans>Pin</Trans>
              </FieldLabel>
              <Switch id="announcement-pinned" checked={pinned} onCheckedChange={setPinned} />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose} disabled={save.pending}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={!ready || save.pending}>
              {announcement ? <Trans>Save</Trans> : <Trans>Publish</Trans>}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteAnnouncement({
  announcement,
  onClose,
}: {
  announcement: Announcement;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const remove = useSave({
    save: async (_: undefined, client) => {
      await client.announcements.remove({ id: announcement.id });
    },
    failed: t`Could not delete announcement`,
    stale: [queries.announcements.list.key()],
    onSaved: onClose,
  });
  return (
    <ConfirmDialog
      title={t`Delete this announcement?`}
      confirmLabel={t`Delete`}
      busy={remove.pending}
      onCancel={onClose}
      onConfirm={() => remove.run(undefined)}
    />
  );
}
