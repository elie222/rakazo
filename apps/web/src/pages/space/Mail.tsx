import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, MailFolderView, MailLabelDto, MailThreadSummaryDto } from "@rakazo/contracts";
import { MAIL_FOLDERS } from "@rakazo/contracts";
import { botsForMailboxClaim, followStream, selectedMailbox } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  Button,
  buttonVariants,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  ListSearchInput,
  OptionSelect,
  SectionHeading,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
  toast,
  WorkspaceAppIllustration,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Check,
  Columns2,
  Inbox,
  MailOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Rows3,
  Send,
  SquarePen,
  Tag,
  Trash2,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { BotEmailAddressField } from "../../components/BotEmailAddressField";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { IconTooltip } from "../../components/IconTooltip";
import { Notice } from "../../components/Notice";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { useQueryUserId, useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorText } from "../../lib/query/user-error";
import { useEventListener } from "../../lib/use-event-listener";
import { useAppRail } from "../shell/app-rail";
import { LoadMoreButton } from "./artifact-list";
import type { MailLayoutMode } from "./mail/MailThreadList";
import { MailThreadList } from "./mail/MailThreadList";
import { ComposeMailDialog, ThreadViewer } from "./mail/MailViewers";
import { useMailThreads } from "./mail/use-mail-threads";

const MAIL_LAYOUT_STORAGE_KEY = "rakazo:mail:layout";
const MAIL_SIDEBAR_STORAGE_KEY = "rakazo:mail:sidebar-collapsed";

function readStoredLayout(): MailLayoutMode {
  try {
    return window.localStorage.getItem(MAIL_LAYOUT_STORAGE_KEY) === "split" ? "split" : "list";
  } catch {
    return "list";
  }
}

function readStoredSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(MAIL_SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function MailPage() {
  const { t } = useLingui();
  const rail = useAppRail();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  const [selectedMailboxId, setSelectedMailboxId] = useState<string | null>(null);
  const [folder, setFolder] = useState<MailFolderView>("inbox");
  const [selectedLabelId, setSelectedLabelId] = useState<string | null>(null);
  const mailboxSelectId = useId();
  const [search, setSearch] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [selectedThreadMailboxId, setSelectedThreadMailboxId] = useState<string | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [layoutMode, setLayoutMode] = useState<MailLayoutMode>(readStoredLayout);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readStoredSidebarCollapsed);
  const [composing, setComposing] = useState(false);
  const [claimingMailbox, setClaimingMailbox] = useState(false);
  const [creatingLabel, setCreatingLabel] = useState(false);
  const [newLabelName, setNewLabelName] = useState("");
  const [deletingLabel, setDeletingLabel] = useState<MailLabelDto | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const replyInputRef = useRef<HTMLTextAreaElement | null>(null);

  const updateLayoutMode = (next: MailLayoutMode) => {
    setLayoutMode(next);
    try {
      window.localStorage.setItem(MAIL_LAYOUT_STORAGE_KEY, next);
    } catch {
      // Ignore storage errors in restricted environments.
    }
  };

  const toggleSidebar = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(MAIL_SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage errors in restricted environments.
      }
      return next;
    });
  };

  const userId = useQueryUserId();
  const mailboxesQuery = useQuery(queries.mail.mailboxes.queryOptions());
  const mailboxes = mailboxesQuery.data ?? [];
  const noMailboxes = mailboxesQuery.isSuccess && mailboxes.length === 0;
  const botsQuery = useQuery({
    ...queries.bots.list.queryOptions(),
    enabled: noMailboxes,
  });
  const emailAddressesQuery = useQuery({
    ...queries.bots.emailAddresses.queryOptions(),
    enabled: noMailboxes,
  });
  const claimableBots = useMemo(
    () => botsForMailboxClaim(botsQuery.data ?? [], userId),
    [botsQuery.data, userId],
  );
  const emailDomain = emailAddressesQuery.data?.domain ?? null;
  const activeMailbox = selectedMailbox(mailboxes, selectedMailboxId);
  const activeMailboxId = activeMailbox?.id ?? null;
  const sendableMailboxes = mailboxes.filter((m) => m.address !== null);
  const defaultComposeMailboxId = activeMailbox?.address
    ? activeMailbox.id
    : (sendableMailboxes[0]?.id ?? null);

  function selectMailbox(id: string | null) {
    setSelectedMailboxId(id);
    setSelectedLabelId(null);
    setSelectedThreadId(null);
    setSelectedThreadMailboxId(null);
    setFocusedIndex(0);
  }

  // Keep the default selection through reorders, and reset the reader if it disappears.
  if (mailboxesQuery.isSuccess && selectedMailboxId !== activeMailboxId) {
    selectMailbox(activeMailboxId);
  }

  const labelsQuery = useQuery({
    ...queries.mail.labels.list.queryOptions({
      input: { mailboxId: activeMailboxId ?? "" },
    }),
    enabled: Boolean(activeMailboxId),
  });
  const labels = labelsQuery.data ?? [];
  const labelById = useMemo(() => new Map(labels.map((l) => [l.id, l])), [labels]);

  const { threadsQuery, threads, shownListKey } = useMailThreads(
    { mailboxId: activeMailboxId, folder, labelId: selectedLabelId, search },
    { enabled: mailboxes.length > 0 },
  );

  const activeThreadMailboxId = selectedThreadMailboxId ?? activeMailboxId;
  const threadDetailQuery = useQuery({
    ...queries.mail.thread.queryOptions({
      input: {
        mailboxId: activeThreadMailboxId ?? "",
        threadId: selectedThreadId ?? "",
      },
    }),
    enabled: Boolean(activeThreadMailboxId) && Boolean(selectedThreadId),
  });

  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (frame.type === "mail") {
            void spaceChanged("mail", queryClient);
          }
        },
      ),
    [queries, queryClient],
  );

  const invalidateMail = () => void spaceChanged("mail", queryClient);

  type ThreadStateInput = {
    mailboxId: string;
    threadId: string;
    throughMessageId?: string;
    read?: boolean;
    archived?: boolean;
  };
  // A conversation's read changes, the receipt sent on opening and the read toggle, go out one
  // after another, so a slow one is never overtaken and undone by the next.
  // `receiptThrough` marks the last one queued as an opening receipt up to that message.
  const readsSending = useRef(
    new Map<string, { settled: Promise<unknown>; receiptThrough?: string }>(),
  );
  const sendRead = <Sent,>(
    threadId: string,
    send: () => Promise<Sent>,
    receiptThrough?: string,
  ) => {
    const sent = (readsSending.current.get(threadId)?.settled ?? Promise.resolve()).then(send);
    const queued = { settled: Promise.allSettled([sent]), receiptThrough };
    readsSending.current.set(threadId, queued);
    void queued.settled.then(() => {
      if (readsSending.current.get(threadId) === queued) readsSending.current.delete(threadId);
    });
    return sent;
  };
  // Reading and archiving save apart, so an archive is not dropped while opening a conversation
  // still marks it read.
  const readSave = useSave({
    save: (input: ThreadStateInput, client) =>
      sendRead(input.threadId, () => client.mail.setThreadState(input)),
    failed: t`Couldn't update conversation`,
    onSaved: () => invalidateMail(),
  });
  const archiveSave = useSave({
    save: (input: ThreadStateInput, client) => client.mail.setThreadState(input),
    failed: t`Couldn't update conversation`,
    onSaved: () => invalidateMail(),
  });

  const labelCreate = useSave({
    save: (input: { mailboxId: string; name: string }, client) => client.mail.labels.create(input),
    failed: t`Couldn't create label`,
    onSaved: () => {
      setNewLabelName("");
      setCreatingLabel(false);
      invalidateMail();
    },
  });

  const labelDelete = useSave({
    save: (input: { mailboxId: string; labelId: string }, client) =>
      client.mail.labels.delete(input),
    failed: t`Couldn't delete label`,
    onSaved: () => {
      if (deletingLabel && selectedLabelId === deletingLabel.id) setSelectedLabelId(null);
      setDeletingLabel(null);
      invalidateMail();
    },
  });

  const threadLabelsSave = useSave({
    save: async (input: { mailboxId: string; threadId: string; labelIds: string[] }, client) => {
      const labels = await client.mail.labels.setOnThread(input);
      // The server replaces the whole set, so the next change has to start from what this one
      // confirmed. It goes to the conversation it was made on, whichever one is open by now.
      await writeSaved(
        queryClient,
        queries.mail.thread.queryKey({
          input: { mailboxId: input.mailboxId, threadId: input.threadId },
        }),
        (detail) => (detail ? { ...detail, labels } : undefined),
      );
      return labels;
    },
    failed: t`Couldn't update labels`,
    onSaved: () => invalidateMail(),
  });

  // Opening sends its read receipt apart from the read toggle, which drops a press while it
  // saves, so opening the next conversation before this one is saved still marks that one read.
  // One that fails leaves the conversation unread on screen, where the toggle can retry it.
  const markOpenedRead = (summary: MailThreadSummaryDto) => {
    // Picking it again before that receipt is answered asks for nothing new.
    if (readsSending.current.get(summary.id)?.receiptThrough === summary.lastMessageId) return;
    void bestEffort(
      "Mark opened conversation read",
      sendRead(
        summary.id,
        () =>
          queries.mail.setThreadState.call({
            mailboxId: summary.mailboxId,
            threadId: summary.id,
            throughMessageId: summary.lastMessageId,
            read: true,
          }),
        summary.lastMessageId,
      ).then(invalidateMail),
    );
  };

  const selectThread = (summary: MailThreadSummaryDto) => {
    setSelectedThreadId(summary.id);
    setSelectedThreadMailboxId(summary.mailboxId);
    if (summary.unread) markOpenedRead(summary);
  };

  const selectFolder = (next: MailFolderView) => {
    setFolder(next);
    setSelectedLabelId(null);
    setSelectedThreadId(null);
    setFocusedIndex(0);
  };

  const listCount = threads.length;
  const clampedFocusIndex = listCount > 0 ? Math.min(focusedIndex, listCount - 1) : -1;

  const hasSelection = Boolean(selectedThreadId);

  const showDetailFullScreen = layoutMode === "list" && hasSelection;

  useEventListener(
    composing || creatingLabel || deletingLabel ? null : window,
    "keydown",
    (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;

      if (isEditableTarget(event.target)) {
        if (event.key === "Escape" && event.target === searchInputRef.current) {
          searchInputRef.current?.blur();
        }
        return;
      }

      if (event.key === "[") {
        event.preventDefault();
        toggleSidebar();
        return;
      }

      if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (event.key === "c" && sendableMailboxes.length > 0) {
        event.preventDefault();
        setComposing(true);
        return;
      }

      if (event.key === "Escape" || event.key === "u") {
        if (hasSelection) {
          event.preventDefault();
          setSelectedThreadId(null);
        }
        return;
      }

      if (event.key === "r" && selectedThreadId) {
        event.preventDefault();
        replyInputRef.current?.focus();
        return;
      }

      if (event.key === "e") {
        const openDetail = selectedThreadId ? threadDetailQuery.data : null;
        if (openDetail) {
          const lastMsg = openDetail.messages[openDetail.messages.length - 1];
          const isArchived = openDetail.messages.every((m) => Boolean(m.archivedAt));
          event.preventDefault();
          // A press while the last archive saves would be dropped, so it must not leave either.
          if (archiveSave.pending) return;
          archiveSave.run({
            mailboxId: openDetail.mailboxId,
            threadId: openDetail.id,
            throughMessageId: lastMsg?.id,
            archived: !isArchived,
          });
          if (layoutMode === "list") setSelectedThreadId(null);
          return;
        }
        // While the open conversation loads, or fails to, the row under the focus may be another one.
        const focusedThread = selectedThreadId
          ? threads.find((thread) => thread.id === selectedThreadId)
          : threads[clampedFocusIndex];
        if (focusedThread) {
          event.preventDefault();
          archiveSave.run({
            mailboxId: focusedThread.mailboxId,
            threadId: focusedThread.id,
            throughMessageId: focusedThread.lastMessageId,
            archived: !focusedThread.archived,
          });
        }
        return;
      }

      if (showDetailFullScreen || listCount === 0) return;

      if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        setFocusedIndex((idx) => Math.min(idx + 1, listCount - 1));
        return;
      }

      if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        setFocusedIndex((idx) => Math.max(idx - 1, 0));
        return;
      }

      if (event.key === "Enter" || event.key === "o") {
        if (
          event.key === "Enter" &&
          event.target instanceof HTMLElement &&
          event.target.closest("button, a, [role='button'], [role='menuitem']")
        ) {
          return;
        }
        if (clampedFocusIndex < 0) return;
        event.preventDefault();
        const item = threads[clampedFocusIndex];
        if (item) selectThread(item);
      }
    },
  );

  const folderMeta: Record<MailFolderView, { label: string; icon: typeof Inbox; badge?: number }> =
    {
      inbox: {
        label: t`Inbox`,
        icon: Inbox,
        badge: activeMailbox?.unreadCount || undefined,
      },
      unread: { label: t`Unread`, icon: MailOpen },
      sent: { label: t`Sent`, icon: Send },
      archived: { label: t`Archived`, icon: Archive },
    };
  const folders = MAIL_FOLDERS.map((id) => ({ id, ...folderMeta[id] }));

  return (
    <div className="flex h-full min-w-0 bg-background" data-testid="mail-page">
      {!sidebarCollapsed ? (
        <aside className="hidden w-56 shrink-0 flex-col border-e border-border bg-sidebar md:flex">
          <div className="flex items-center justify-between gap-2 px-4 pt-4 pb-3">
            <div className="flex items-center gap-2">
              {desktopBridge() ? <WindowChrome besideRail={rail} /> : null}
              <SectionHeading variant="heading">
                <Trans>Mail</Trans>
              </SectionHeading>
            </div>
            {sendableMailboxes.length > 0 ? (
              <Button
                size="sm"
                onClick={() => setComposing(true)}
                data-testid="mail-compose-button"
              >
                <SquarePen className="size-3.5" data-icon="inline-start" />
                <Trans>Compose</Trans>
              </Button>
            ) : null}
          </div>

          {mailboxes.length > 1 ? (
            <div className="px-3 pb-3">
              <Field>
                <FieldLabel htmlFor={mailboxSelectId}>
                  <Trans>Mailbox</Trans>
                </FieldLabel>
                <OptionSelect
                  id={mailboxSelectId}
                  size="sm"
                  value={activeMailboxId ?? ""}
                  onValueChange={selectMailbox}
                  options={mailboxes.map((m) => ({
                    value: m.id,
                    label: `${m.displayName} (${m.address ?? t`No active address`})`,
                  }))}
                />
              </Field>
            </div>
          ) : activeMailbox ? (
            <div className="px-4 pb-3">
              <p className="truncate text-body-sm font-medium text-foreground">
                {activeMailbox.displayName}
              </p>
              <p className="truncate text-caption text-muted-foreground">
                {activeMailbox.address ?? t`No active address`}
              </p>
            </div>
          ) : null}

          <nav
            className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-4"
            aria-label={t`Mail folders`}
          >
            {folders.map((item) => {
              const Icon = item.icon;
              const active = folder === item.id && !selectedLabelId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => selectFolder(item.id)}
                  aria-current={active ? "page" : undefined}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-body-sm transition-colors duration-150 ${
                    active
                      ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                      : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                  }`}
                >
                  <Icon className="size-4 shrink-0" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1 truncate text-start">{item.label}</span>
                  {item.badge ? (
                    <span className="text-caption tabular-nums text-muted-foreground">
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}

            {activeMailbox ? (
              <div className="pt-5">
                <div className="flex items-center justify-between px-2.5 pb-1">
                  <SectionHeading variant="label">
                    <Trans>Labels</Trans>
                  </SectionHeading>
                  <IconTooltip label={t`New label`}>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t`New label`}
                      onClick={() => setCreatingLabel((v) => !v)}
                    >
                      <Plus className="size-4" />
                    </Button>
                  </IconTooltip>
                </div>
                {creatingLabel ? (
                  <form
                    className="flex items-center gap-1.5 px-2 pb-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const trimmed = newLabelName.trim();
                      if (!trimmed || !activeMailboxId) return;
                      labelCreate.run({ mailboxId: activeMailboxId, name: trimmed });
                    }}
                  >
                    <Input
                      size="sm"
                      value={newLabelName}
                      onChange={(event) => setNewLabelName(event.target.value)}
                      placeholder={t`Label name`}
                      autoFocus
                    />
                    <Button
                      type="submit"
                      size="icon"
                      variant="secondary"
                      aria-label={t`Add label`}
                      disabled={labelCreate.pending || !newLabelName.trim()}
                    >
                      <Check className="size-4" />
                    </Button>
                  </form>
                ) : null}
                {labels.map((label) => {
                  const active = selectedLabelId === label.id;
                  return (
                    <div
                      key={label.id}
                      className={`group flex items-center gap-1 rounded-lg pe-1 transition-colors duration-150 ${
                        active
                          ? "bg-sidebar-accent text-sidebar-accent-foreground"
                          : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedLabelId(active ? null : label.id);
                          setSelectedThreadId(null);
                          setFocusedIndex(0);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-1.5 text-body-sm"
                      >
                        <Tag className="size-3.5 shrink-0" strokeWidth={1.75} />
                        <span className="truncate">{label.name}</span>
                      </button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t`Delete label ${label.name}`}
                        className="opacity-0 text-muted-foreground hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100"
                        onClick={() => setDeletingLabel(label)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </nav>
        </aside>
      ) : null}

      {mailboxesQuery.isPending ? (
        <div className="flex flex-1 items-center justify-center">
          <Spinner />
        </div>
      ) : mailboxesQuery.isError ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <Notice tone="error">
            {errorText(mailboxesQuery.error, t`Couldn't load mailboxes`)}
          </Notice>
        </div>
      ) : mailboxes.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty>
            <EmptyHeader>
              <EmptyMedia>
                <WorkspaceAppIllustration app="mail" />
              </EmptyMedia>
              <EmptyTitle>
                <Trans>No bot mailboxes yet</Trans>
              </EmptyTitle>
              {emailAddressesQuery.isSuccess && emailAddressesQuery.data === null ? (
                <EmptyDescription>
                  <Trans>Bot email addresses aren't enabled on this server.</Trans>
                </EmptyDescription>
              ) : null}
            </EmptyHeader>
            {emailDomain && claimableBots.length > 0 ? (
              <EmptyContent>
                <Button onClick={() => setClaimingMailbox(true)}>
                  <Trans>Give a bot an email address</Trans>
                </Button>
              </EmptyContent>
            ) : emailDomain && botsQuery.isSuccess && claimableBots.length === 0 ? (
              <EmptyContent>
                <Link to="/app/new" className={buttonVariants()}>
                  <Trans>Create a bot</Trans>
                </Link>
              </EmptyContent>
            ) : null}
          </Empty>
        </div>
      ) : (
        <div className="flex min-w-0 flex-1">
          {!showDetailFullScreen ? (
            <section
              aria-label={t`Conversations`}
              className={`flex min-w-0 flex-col bg-background ${
                layoutMode === "split"
                  ? `w-full shrink-0 border-e border-border md:w-80 lg:w-96 ${
                      hasSelection ? "hidden md:flex" : "flex"
                    }`
                  : "flex-1"
              }`}
            >
              <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
                {desktopBridge() && sidebarCollapsed && rail ? (
                  <WindowChrome besideRail className="max-md:hidden" />
                ) : null}
                <IconTooltip label={sidebarCollapsed ? t`Show sidebar ([)` : t`Hide sidebar ([)`}>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="hidden md:inline-flex"
                    aria-label={sidebarCollapsed ? t`Show sidebar` : t`Hide sidebar`}
                    onClick={toggleSidebar}
                    data-testid="mail-sidebar-toggle"
                  >
                    {sidebarCollapsed ? (
                      <PanelLeftOpen className="size-4" />
                    ) : (
                      <PanelLeftClose className="size-4" />
                    )}
                  </Button>
                </IconTooltip>
                <div className="min-w-0 flex-1">
                  <ListSearchInput
                    inputRef={searchInputRef}
                    query={search}
                    setQuery={(next) => {
                      setSearch(next);
                      setFocusedIndex(0);
                    }}
                    label={t`Search mail`}
                    placeholder={t`Search mail…`}
                  />
                </div>
                <ToggleGroup
                  variant="segmented"
                  size="sm"
                  spacing={1}
                  className="hidden md:flex"
                  aria-label={t`Layout`}
                  value={[layoutMode]}
                  onValueChange={(next) => {
                    const value = next[0];
                    if (value === "list" || value === "split") updateLayoutMode(value);
                  }}
                >
                  <IconTooltip label={t`List view`}>
                    <ToggleGroupItem
                      value="list"
                      aria-label={t`List view`}
                      data-testid="mail-layout-list"
                    >
                      <Rows3 className="size-3.5" />
                    </ToggleGroupItem>
                  </IconTooltip>
                  <IconTooltip label={t`Split view`}>
                    <ToggleGroupItem
                      value="split"
                      aria-label={t`Split view`}
                      data-testid="mail-layout-split"
                    >
                      <Columns2 className="size-3.5" />
                    </ToggleGroupItem>
                  </IconTooltip>
                </ToggleGroup>
                {sendableMailboxes.length > 0 ? (
                  <Button
                    size="icon"
                    variant="secondary"
                    className={sidebarCollapsed ? "" : "md:hidden"}
                    aria-label={t`Compose`}
                    onClick={() => setComposing(true)}
                  >
                    <SquarePen className="size-4" />
                  </Button>
                ) : null}
              </div>

              <div
                className={`flex gap-1 overflow-x-auto border-b border-border px-2 py-1.5 ${
                  sidebarCollapsed ? "" : "md:hidden"
                }`}
              >
                {folders.map((item) => (
                  <Button
                    key={item.id}
                    size="xs"
                    variant={folder === item.id && !selectedLabelId ? "secondary" : "ghost"}
                    onClick={() => selectFolder(item.id)}
                  >
                    {item.label}
                  </Button>
                ))}
              </div>

              <div key={shownListKey} className="flex-1 overflow-y-auto">
                {threadsQuery.isRefetchError ? (
                  <div className="p-4">
                    <Notice tone="error">
                      {errorText(threadsQuery.error, t`Couldn't load mail`)}
                    </Notice>
                  </div>
                ) : null}
                <MailThreadList
                  layoutMode={layoutMode}
                  isPending={threadsQuery.isPending}
                  isError={threadsQuery.isLoadingError}
                  error={threadsQuery.error}
                  threads={threads}
                  labelById={labelById}
                  selectedThreadId={selectedThreadId}
                  focusedIndex={clampedFocusIndex}
                  onSelectThread={(thread, idx) => {
                    setFocusedIndex(idx);
                    selectThread(thread);
                  }}
                  onToggleArchive={(item) => {
                    archiveSave.run({
                      mailboxId: item.mailboxId,
                      threadId: item.id,
                      throughMessageId: item.lastMessageId,
                      archived: !item.archived,
                    });
                  }}
                  onToggleRead={(item) => {
                    readSave.run({
                      mailboxId: item.mailboxId,
                      threadId: item.id,
                      throughMessageId: item.lastMessageId,
                      read: item.unread,
                    });
                  }}
                  archivePending={archiveSave.pending}
                  readPending={readSave.pending}
                />
                {threadsQuery.hasNextPage ? (
                  <div className="px-4 pb-4">
                    {threadsQuery.isFetchNextPageError ? (
                      <Notice tone="error" className="mt-4">
                        {errorText(threadsQuery.error, t`Couldn't load mail`)}
                      </Notice>
                    ) : null}
                    <LoadMoreButton
                      loading={threadsQuery.isFetching}
                      onClick={() => void threadsQuery.fetchNextPage({ cancelRefetch: false })}
                    />
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          {layoutMode === "split" || showDetailFullScreen ? (
            <main
              className={`min-w-0 flex-1 flex-col bg-background ${
                hasSelection ? "flex" : "hidden md:flex"
              }`}
            >
              {selectedThreadId && threadDetailQuery.isPending ? (
                <div className="flex flex-1 items-center justify-center">
                  <Spinner />
                </div>
              ) : selectedThreadId && threadDetailQuery.isError ? (
                <div className="p-6">
                  <Notice tone="error">
                    {errorText(threadDetailQuery.error, t`Couldn't load conversation`)}
                  </Notice>
                </div>
              ) : selectedThreadId && threadDetailQuery.data ? (
                <ThreadViewer
                  key={selectedThreadId}
                  detail={threadDetailQuery.data}
                  allLabels={labels}
                  canReply={Boolean(
                    mailboxes.find((m) => m.id === threadDetailQuery.data!.mailboxId)?.address,
                  )}
                  archivePending={archiveSave.pending}
                  readPending={readSave.pending}
                  labelsPending={threadLabelsSave.pending}
                  besideRail={sidebarCollapsed && showDetailFullScreen && rail}
                  replyInputRef={replyInputRef}
                  onBack={() => setSelectedThreadId(null)}
                  onToggleArchive={(archived, throughMessageId) => {
                    archiveSave.run({
                      mailboxId: threadDetailQuery.data!.mailboxId,
                      threadId: threadDetailQuery.data!.id,
                      throughMessageId,
                      archived,
                    });
                  }}
                  onToggleRead={(read, throughMessageId) => {
                    readSave.run({
                      mailboxId: threadDetailQuery.data!.mailboxId,
                      threadId: threadDetailQuery.data!.id,
                      throughMessageId,
                      read,
                    });
                  }}
                  onUpdateLabels={(labelIds) => {
                    threadLabelsSave.run({
                      mailboxId: threadDetailQuery.data!.mailboxId,
                      threadId: threadDetailQuery.data!.id,
                      labelIds,
                    });
                  }}
                  onSent={invalidateMail}
                />
              ) : (
                <div className="flex flex-1 items-center justify-center p-6 text-body-sm text-muted-foreground">
                  <Trans>Select a conversation to read</Trans>
                </div>
              )}
            </main>
          ) : null}
        </div>
      )}

      {defaultComposeMailboxId ? (
        <ComposeMailDialog
          open={composing}
          onOpenChange={setComposing}
          mailboxes={sendableMailboxes}
          defaultMailboxId={defaultComposeMailboxId}
          onSent={() => {
            setComposing(false);
            invalidateMail();
          }}
        />
      ) : null}

      {emailDomain && claimableBots.length > 0 ? (
        <ClaimBotEmailDialog
          open={claimingMailbox}
          onOpenChange={setClaimingMailbox}
          bots={claimableBots}
          domain={emailDomain}
          onClaimed={(address) => {
            toast.success(t`Claimed ${address}`);
            setClaimingMailbox(false);
          }}
        />
      ) : null}

      <ConfirmDialog
        open={Boolean(deletingLabel)}
        onCancel={() => setDeletingLabel(null)}
        title={<Trans>Delete label?</Trans>}
        description={
          <Trans>This removes the label from all conversations without deleting any emails.</Trans>
        }
        confirmLabel={<Trans>Delete</Trans>}
        onConfirm={() => {
          if (deletingLabel) {
            labelDelete.run({
              mailboxId: deletingLabel.mailboxId,
              labelId: deletingLabel.id,
            });
          }
        }}
      />
    </div>
  );
}

function ClaimBotEmailDialog({
  open,
  onOpenChange,
  bots,
  domain,
  onClaimed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: readonly Bot[];
  domain: string;
  onClaimed: (address: string) => void;
}) {
  const { t } = useLingui();
  const [selectedBotId, setSelectedBotId] = useState<string>(() => bots[0]?.id ?? "");
  const selectedBot = bots.find((bot) => bot.id === selectedBotId) ?? bots[0];
  if (!selectedBot) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Give a bot an email address</Trans>
          </DialogTitle>
        </DialogHeader>
        <FieldGroup>
          {bots.length > 1 ? (
            <Field>
              <FieldLabel>
                <Trans>Bot</Trans>
              </FieldLabel>
              <OptionSelect
                aria-label={t`Bot`}
                value={selectedBot.id}
                onValueChange={setSelectedBotId}
                options={bots.map((bot) => ({ value: bot.id, label: bot.name }))}
              />
            </Field>
          ) : null}
          <Field>
            <FieldLabel>
              <Trans>Email address</Trans>
            </FieldLabel>
            <BotEmailAddressField
              bot={{ id: selectedBot.id, name: selectedBot.name }}
              domain={domain}
              address={null}
              onClaimed={onClaimed}
            />
          </Field>
        </FieldGroup>
      </DialogContent>
    </Dialog>
  );
}
