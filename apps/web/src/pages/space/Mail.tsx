import { Trans, useLingui } from "@lingui/react/macro";
import type {
  MailFolderView,
  MailLabelDto,
  MailMailboxDto,
  MailThreadSummaryDto,
} from "@rakazo/contracts";
import { MAIL_FOLDERS } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldLabel,
  Input,
  OptionSelect,
  SectionHeading,
  Spinner,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Check,
  Clock,
  Columns2,
  Inbox,
  Mail as MailIcon,
  MailOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Rows3,
  Search,
  Send,
  SquarePen,
  Tag,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { IconTooltip } from "../../components/IconTooltip";
import { Notice } from "../../components/Notice";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { followStream } from "../../lib/query/follow-stream";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { errorText } from "../../lib/query/user-error";
import { useEventListener } from "../../lib/use-event-listener";
import { useAppRail } from "../shell/app-rail";
import type { MailLayoutMode } from "./mail/MailThreadList";
import { MailThreadList } from "./mail/MailThreadList";
import { ApprovalViewer, ComposeMailDialog, ThreadViewer } from "./mail/MailViewers";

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
  const [search, setSearch] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [selectedThreadMailboxId, setSelectedThreadMailboxId] = useState<string | null>(null);
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [layoutMode, setLayoutMode] = useState<MailLayoutMode>(readStoredLayout);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readStoredSidebarCollapsed);
  const [composing, setComposing] = useState(false);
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

  const mailboxesQuery = useQuery(queries.mail.mailboxes.queryOptions());
  const mailboxes = mailboxesQuery.data ?? [];

  const activeMailboxId = useMemo(() => {
    if (selectedMailboxId && mailboxes.some((m) => m.id === selectedMailboxId)) {
      return selectedMailboxId;
    }
    return mailboxes[0]?.id ?? null;
  }, [mailboxes, selectedMailboxId]);

  const activeMailbox: MailMailboxDto | undefined = mailboxes.find((m) => m.id === activeMailboxId);

  const labelsQuery = useQuery({
    ...queries.mail.labels.list.queryOptions({
      input: { mailboxId: activeMailboxId ?? "" },
    }),
    enabled: Boolean(activeMailboxId),
  });
  const labels = labelsQuery.data ?? [];
  const labelById = useMemo(() => new Map(labels.map((l) => [l.id, l])), [labels]);

  const threadsQuery = useQuery({
    ...queries.mail.threads.queryOptions({
      input: {
        ...(activeMailboxId ? { mailboxId: activeMailboxId } : {}),
        folder,
        ...(selectedLabelId && folder !== "needs_approval" ? { labelId: selectedLabelId } : {}),
        ...(search.trim() ? { search: search.trim() } : {}),
      },
    }),
    enabled: mailboxes.length > 0,
  });

  const threads = threadsQuery.data?.threads ?? [];
  const approvals = threadsQuery.data?.approvals ?? [];

  const activeThreadMailboxId = selectedThreadMailboxId ?? activeMailboxId;
  const threadDetailQuery = useQuery({
    ...queries.mail.thread.queryOptions({
      input: {
        mailboxId: activeThreadMailboxId ?? "",
        threadId: selectedThreadId ?? "",
      },
    }),
    enabled:
      Boolean(activeThreadMailboxId) && Boolean(selectedThreadId) && folder !== "needs_approval",
  });

  const selectedApproval =
    folder === "needs_approval" && selectedApprovalId
      ? (approvals.find((a) => a.effectId === selectedApprovalId) ?? null)
      : null;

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

  const stateMutation = useSave({
    save: (
      input: {
        mailboxId: string;
        threadId: string;
        throughMessageId?: string;
        read?: boolean;
        archived?: boolean;
      },
      client,
    ) => client.mail.setThreadState(input),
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
    save: (input: { mailboxId: string; threadId: string; labelIds: string[] }, client) =>
      client.mail.labels.setOnThread(input),
    failed: t`Couldn't update labels`,
    onSaved: () => invalidateMail(),
  });

  const approvalRespond = useSave({
    save: (
      input: { runId: string; threadId: string; messageId: string; decision: "allow" | "deny" },
      client,
    ) => client.mail.respondApproval(input),
    failed: t`Couldn't update approval`,
    onSaved: (_, input) => {
      toast.success(input.decision === "allow" ? t`Email approved` : t`Email discarded`);
      setSelectedApprovalId(null);
      invalidateMail();
    },
  });

  const selectThread = (summary: MailThreadSummaryDto) => {
    setSelectedThreadId(summary.id);
    setSelectedThreadMailboxId(summary.mailboxId);
    if (summary.unread) {
      stateMutation.run({
        mailboxId: summary.mailboxId,
        threadId: summary.id,
        throughMessageId: summary.lastMessageId,
        read: true,
      });
    }
  };

  const selectFolder = (next: MailFolderView) => {
    setFolder(next);
    setSelectedLabelId(null);
    setSelectedThreadId(null);
    setSelectedApprovalId(null);
    setFocusedIndex(0);
  };

  const listCount = folder === "needs_approval" ? approvals.length : threads.length;
  const clampedFocusIndex = listCount > 0 ? Math.min(focusedIndex, listCount - 1) : -1;

  const hasSelection =
    (folder === "needs_approval" && Boolean(selectedApproval)) ||
    (folder !== "needs_approval" && Boolean(selectedThreadId));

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

      if (event.key === "c" && activeMailbox) {
        event.preventDefault();
        setComposing(true);
        return;
      }

      if (event.key === "Escape" || event.key === "u") {
        if (hasSelection) {
          event.preventDefault();
          setSelectedThreadId(null);
          setSelectedApprovalId(null);
        }
        return;
      }

      if (event.key === "r" && selectedThreadId && folder !== "needs_approval") {
        event.preventDefault();
        replyInputRef.current?.focus();
        return;
      }

      if (event.key === "e" && folder !== "needs_approval") {
        const openDetail = selectedThreadId ? threadDetailQuery.data : null;
        if (openDetail) {
          const lastMsg = openDetail.messages[openDetail.messages.length - 1];
          const isArchived = openDetail.messages.some((m) => Boolean(m.archivedAt));
          event.preventDefault();
          stateMutation.run({
            mailboxId: openDetail.mailboxId,
            threadId: openDetail.id,
            throughMessageId: lastMsg?.id,
            archived: !isArchived,
          });
          if (layoutMode === "list") setSelectedThreadId(null);
          return;
        }
        const focusedThread = clampedFocusIndex >= 0 ? threads[clampedFocusIndex] : undefined;
        if (focusedThread) {
          event.preventDefault();
          stateMutation.run({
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
        if (clampedFocusIndex < 0) return;
        event.preventDefault();
        if (folder === "needs_approval") {
          const item = approvals[clampedFocusIndex];
          if (item) setSelectedApprovalId(item.effectId);
        } else {
          const item = threads[clampedFocusIndex];
          if (item) selectThread(item);
        }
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
      needs_approval: {
        label: t`Needs approval`,
        icon: Clock,
        badge: approvals.length || undefined,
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
              {desktopBridge() && !rail ? <WindowChrome /> : null}
              <SectionHeading variant="heading">
                <Trans>Mail</Trans>
              </SectionHeading>
            </div>
            {activeMailbox ? (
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
                <FieldLabel>
                  <Trans>Mailbox</Trans>
                </FieldLabel>
                <OptionSelect
                  size="sm"
                  value={activeMailboxId ?? ""}
                  onValueChange={(value) => {
                    setSelectedMailboxId(value);
                    setSelectedLabelId(null);
                    setSelectedThreadId(null);
                    setFocusedIndex(0);
                  }}
                  options={mailboxes.map((m) => ({
                    value: m.id,
                    label: `${m.displayName} (${m.address})`,
                  }))}
                />
              </Field>
            </div>
          ) : activeMailbox ? (
            <div className="px-4 pb-3">
              <p className="truncate text-body-sm font-medium text-foreground">
                {activeMailbox.displayName}
              </p>
              <p className="truncate text-caption text-muted-foreground">{activeMailbox.address}</p>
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
                          if (folder === "needs_approval") setFolder("inbox");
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
              <EmptyMedia variant="icon">
                <MailIcon className="size-5" />
              </EmptyMedia>
              <EmptyTitle>
                <Trans>No bot mailboxes yet</Trans>
              </EmptyTitle>
              <EmptyDescription>
                <Trans>
                  Give a bot an email address in its settings to read and send mail here.
                </Trans>
              </EmptyDescription>
            </EmptyHeader>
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
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    ref={searchInputRef}
                    size="sm"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder={t`Search mail…`}
                    className="ps-8"
                    aria-label={t`Search mail`}
                  />
                </div>
                <fieldset
                  className="hidden items-center rounded-md border border-border p-0.5 md:flex"
                  aria-label={t`Layout`}
                >
                  <IconTooltip label={t`List view`}>
                    <Button
                      size="icon-xs"
                      variant={layoutMode === "list" ? "secondary" : "ghost"}
                      aria-label={t`List view`}
                      aria-pressed={layoutMode === "list"}
                      onClick={() => updateLayoutMode("list")}
                      data-testid="mail-layout-list"
                    >
                      <Rows3 className="size-3.5" />
                    </Button>
                  </IconTooltip>
                  <IconTooltip label={t`Split view`}>
                    <Button
                      size="icon-xs"
                      variant={layoutMode === "split" ? "secondary" : "ghost"}
                      aria-label={t`Split view`}
                      aria-pressed={layoutMode === "split"}
                      onClick={() => updateLayoutMode("split")}
                      data-testid="mail-layout-split"
                    >
                      <Columns2 className="size-3.5" />
                    </Button>
                  </IconTooltip>
                </fieldset>
                {activeMailbox ? (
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

              <div className="flex-1 overflow-y-auto">
                <MailThreadList
                  folder={folder}
                  layoutMode={layoutMode}
                  isPending={threadsQuery.isPending}
                  isError={threadsQuery.isError}
                  error={threadsQuery.error}
                  threads={threads}
                  approvals={approvals}
                  labelById={labelById}
                  selectedThreadId={selectedThreadId}
                  selectedApprovalId={selectedApproval?.effectId ?? null}
                  focusedIndex={clampedFocusIndex}
                  onSelectThread={(thread, idx) => {
                    setFocusedIndex(idx);
                    selectThread(thread);
                  }}
                  onSelectApproval={(approval, idx) => {
                    setFocusedIndex(idx);
                    setSelectedApprovalId(approval.effectId);
                  }}
                  onToggleArchive={(item) => {
                    stateMutation.run({
                      mailboxId: item.mailboxId,
                      threadId: item.id,
                      throughMessageId: item.lastMessageId,
                      archived: !item.archived,
                    });
                  }}
                  onToggleRead={(item) => {
                    stateMutation.run({
                      mailboxId: item.mailboxId,
                      threadId: item.id,
                      throughMessageId: item.lastMessageId,
                      read: item.unread,
                    });
                  }}
                />
              </div>
            </section>
          ) : null}

          {layoutMode === "split" || showDetailFullScreen ? (
            <main
              className={`min-w-0 flex-1 flex-col bg-background ${
                hasSelection ? "flex" : "hidden md:flex"
              }`}
            >
              {folder === "needs_approval" ? (
                selectedApproval ? (
                  <ApprovalViewer
                    approval={selectedApproval}
                    pending={approvalRespond.pending}
                    onBack={() => setSelectedApprovalId(null)}
                    onDecision={(decision) => {
                      if (!selectedApproval.messageId) return;
                      approvalRespond.run({
                        runId: selectedApproval.runId,
                        threadId: selectedApproval.threadId,
                        messageId: selectedApproval.messageId,
                        decision,
                      });
                    }}
                  />
                ) : (
                  <div className="flex flex-1 items-center justify-center p-6 text-body-sm text-muted-foreground">
                    <Trans>Select an email to review</Trans>
                  </div>
                )
              ) : selectedThreadId && threadDetailQuery.isPending ? (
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
                  statePending={stateMutation.pending}
                  labelsPending={threadLabelsSave.pending}
                  replyInputRef={replyInputRef}
                  onBack={() => setSelectedThreadId(null)}
                  onToggleArchive={(archived, throughMessageId) => {
                    stateMutation.run({
                      mailboxId: threadDetailQuery.data!.mailboxId,
                      threadId: threadDetailQuery.data!.id,
                      throughMessageId,
                      archived,
                    });
                  }}
                  onToggleRead={(read, throughMessageId) => {
                    stateMutation.run({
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

      {activeMailbox ? (
        <ComposeMailDialog
          open={composing}
          onOpenChange={setComposing}
          mailboxes={mailboxes}
          defaultMailboxId={activeMailbox.id}
          onSent={() => {
            setComposing(false);
            invalidateMail();
          }}
        />
      ) : null}

      <AlertDialog
        open={Boolean(deletingLabel)}
        onOpenChange={(open) => {
          if (!open) setDeletingLabel(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Delete label?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>
                This removes the label from all conversations without deleting any emails.
              </Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deletingLabel) {
                  labelDelete.run({
                    mailboxId: deletingLabel.mailboxId,
                    labelId: deletingLabel.id,
                  });
                }
              }}
            >
              <Trans>Delete</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
