import { Trans, useLingui } from "@lingui/react/macro";
import type {
  MailApprovalItemDto,
  MailFolderView,
  MailLabelDto,
  MailThreadSummaryDto,
} from "@rakazo/contracts";
import {
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
} from "@rakazo/ui-web";
import {
  Archive,
  ArchiveRestore,
  Clock,
  Mail as MailIcon,
  MailOpen,
  Paperclip,
} from "lucide-react";
import { IconTooltip } from "../../../components/IconTooltip";
import { Notice } from "../../../components/Notice";
import { errorText } from "../../../lib/query/user-error";
import { formatMailTimestamp } from "./MailViewers";

export type MailLayoutMode = "list" | "split";

export function MailThreadList({
  folder,
  layoutMode,
  isPending,
  isError,
  error,
  threads,
  approvals,
  labelById,
  selectedThreadId,
  selectedApprovalId,
  focusedIndex,
  onSelectThread,
  onSelectApproval,
  onToggleArchive,
  onToggleRead,
}: {
  folder: MailFolderView;
  layoutMode: MailLayoutMode;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  threads: MailThreadSummaryDto[];
  approvals: MailApprovalItemDto[];
  labelById: Map<string, MailLabelDto>;
  selectedThreadId: string | null;
  selectedApprovalId: string | null;
  focusedIndex: number;
  onSelectThread: (thread: MailThreadSummaryDto, index: number) => void;
  onSelectApproval: (approval: MailApprovalItemDto, index: number) => void;
  onToggleArchive: (thread: MailThreadSummaryDto) => void;
  onToggleRead: (thread: MailThreadSummaryDto) => void;
}) {
  const { t } = useLingui();

  if (isPending) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="p-4">
        <Notice tone="error">{errorText(error, t`Couldn't load mail`)}</Notice>
      </div>
    );
  }

  if (folder === "needs_approval") {
    if (approvals.length === 0) {
      return (
        <div className="p-6">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Clock className="size-5" />
              </EmptyMedia>
              <EmptyTitle>
                <Trans>Nothing waiting for approval</Trans>
              </EmptyTitle>
              <EmptyDescription>
                <Trans>Outgoing emails that require your approval appear here.</Trans>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      );
    }

    return (
      <ul className="divide-y divide-border">
        {approvals.map((item, idx) => {
          const selected = selectedApprovalId === item.effectId;
          const focused = focusedIndex === idx;
          return (
            <li key={item.effectId}>
              <button
                type="button"
                onClick={() => onSelectApproval(item, idx)}
                className={`flex w-full text-start transition-colors duration-150 ${
                  layoutMode === "list"
                    ? "items-center gap-4 px-4 py-2.5"
                    : "flex-col gap-1 px-4 py-3"
                } ${selected ? "bg-accent" : focused ? "bg-accent/60" : "hover:bg-accent/50"}`}
              >
                {layoutMode === "list" ? (
                  <>
                    <span className="w-44 shrink-0 truncate text-body-sm font-medium text-foreground">
                      {item.to.join(", ") || item.botName}
                    </span>
                    <div className="flex min-w-0 flex-1 items-baseline gap-2">
                      <span className="shrink-0 truncate text-body-sm font-medium text-foreground">
                        {item.subject || t`(No subject)`}
                      </span>
                      <span className="min-w-0 truncate text-body-sm text-muted-foreground">
                        — {item.text}
                      </span>
                    </div>
                    <Badge variant="secondary">{item.botName}</Badge>
                    <span className="shrink-0 text-caption tabular-nums text-muted-foreground">
                      {formatMailTimestamp(item.createdAt)}
                    </span>
                  </>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-body-sm font-medium text-foreground">
                        {item.to.join(", ") || item.botName}
                      </span>
                      <span className="shrink-0 text-caption tabular-nums text-muted-foreground">
                        {formatMailTimestamp(item.createdAt)}
                      </span>
                    </div>
                    <p className="truncate text-body-sm text-foreground">
                      {item.subject || t`(No subject)`}
                    </p>
                    <p className="line-clamp-2 text-label text-muted-foreground">{item.text}</p>
                  </>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  if (threads.length === 0) {
    return (
      <div className="p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MailIcon className="size-5" />
            </EmptyMedia>
            <EmptyTitle>
              <Trans>No conversations</Trans>
            </EmptyTitle>
            <EmptyDescription>
              <Trans>Messages in this folder will appear here.</Trans>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  return (
    <ul className="divide-y divide-border">
      {threads.map((item, idx) => {
        const selected = selectedThreadId === item.id;
        const focused = focusedIndex === idx;
        return (
          <li
            key={item.id}
            className={`group relative transition-colors duration-150 ${
              selected ? "bg-accent" : focused ? "bg-accent/60" : "hover:bg-accent/50"
            }`}
          >
            <button
              type="button"
              onClick={() => onSelectThread(item, idx)}
              className={`flex w-full text-start ${
                layoutMode === "list"
                  ? "items-center gap-3 px-4 py-2.5"
                  : "flex-col gap-1 px-4 py-3"
              }`}
            >
              {layoutMode === "list" ? (
                <>
                  <span
                    aria-hidden="true"
                    className={`size-2 shrink-0 rounded-full ${
                      item.unread ? "bg-unread" : "bg-transparent"
                    }`}
                  />
                  {item.unread ? (
                    <span className="sr-only">
                      <Trans>Unread</Trans>
                    </span>
                  ) : null}
                  <span
                    className={`w-44 shrink-0 truncate text-body-sm ${
                      item.unread
                        ? "font-semibold text-foreground"
                        : "font-medium text-foreground/85"
                    }`}
                  >
                    {item.fromName || item.fromAddress}
                  </span>
                  <div className="flex min-w-0 flex-1 items-baseline gap-2">
                    <span
                      className={`max-w-[45%] shrink-0 truncate text-body-sm ${
                        item.unread ? "font-semibold text-foreground" : "text-foreground"
                      }`}
                    >
                      {item.subject || t`(No subject)`}
                    </span>
                    {item.snippet ? (
                      <span className="min-w-0 truncate text-body-sm text-muted-foreground">
                        — {item.snippet}
                      </span>
                    ) : null}
                  </div>
                  {item.labelIds.length > 0 ? (
                    <div className="hidden shrink-0 items-center gap-1 lg:flex">
                      {item.labelIds.slice(0, 2).map((id) => {
                        const label = labelById.get(id);
                        return label ? (
                          <Badge key={id} variant="secondary">
                            {label.name}
                          </Badge>
                        ) : null;
                      })}
                    </div>
                  ) : null}
                  {item.hasAttachments ? (
                    <Paperclip
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-label={t`Has attachments`}
                    />
                  ) : null}
                  {item.messageCount > 1 ? (
                    <span className="shrink-0 text-caption tabular-nums text-muted-foreground">
                      {item.messageCount}
                    </span>
                  ) : null}
                  <span className="w-16 shrink-0 text-end text-caption tabular-nums text-muted-foreground group-hover:invisible">
                    {formatMailTimestamp(item.lastMessageAt)}
                  </span>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    {item.unread ? (
                      <>
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full bg-unread"
                        />
                        <span className="sr-only">
                          <Trans>Unread</Trans>
                        </span>
                      </>
                    ) : null}
                    <span
                      className={`min-w-0 flex-1 truncate text-body-sm ${
                        item.unread
                          ? "font-semibold text-foreground"
                          : "font-medium text-foreground"
                      }`}
                    >
                      {item.fromName || item.fromAddress}
                    </span>
                    {item.hasAttachments ? (
                      <Paperclip
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-label={t`Has attachments`}
                      />
                    ) : null}
                    {item.messageCount > 1 ? (
                      <span className="shrink-0 text-caption tabular-nums text-muted-foreground">
                        {item.messageCount}
                      </span>
                    ) : null}
                    <span className="shrink-0 text-caption tabular-nums text-muted-foreground">
                      {formatMailTimestamp(item.lastMessageAt)}
                    </span>
                  </div>
                  <p
                    className={`truncate text-body-sm ${
                      item.unread ? "font-medium text-foreground" : "text-foreground"
                    }`}
                  >
                    {item.subject || t`(No subject)`}
                  </p>
                  <p className="line-clamp-1 text-label text-muted-foreground">{item.snippet}</p>
                  {item.labelIds.length > 0 ? (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {item.labelIds.map((id) => {
                        const label = labelById.get(id);
                        return label ? (
                          <Badge key={id} variant="secondary">
                            {label.name}
                          </Badge>
                        ) : null;
                      })}
                    </div>
                  ) : null}
                </>
              )}
            </button>

            {layoutMode === "list" ? (
              <div className="pointer-events-none absolute end-3 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100">
                <IconTooltip label={item.archived ? t`Move to inbox (e)` : t`Archive (e)`}>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={item.archived ? t`Move to inbox` : t`Archive`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onToggleArchive(item);
                    }}
                  >
                    {item.archived ? (
                      <ArchiveRestore className="size-3.5" />
                    ) : (
                      <Archive className="size-3.5" />
                    )}
                  </Button>
                </IconTooltip>
                <IconTooltip label={item.unread ? t`Mark as read` : t`Mark as unread`}>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={item.unread ? t`Mark as read` : t`Mark as unread`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onToggleRead(item);
                    }}
                  >
                    {item.unread ? (
                      <MailOpen className="size-3.5" />
                    ) : (
                      <MailIcon className="size-3.5" />
                    )}
                  </Button>
                </IconTooltip>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
