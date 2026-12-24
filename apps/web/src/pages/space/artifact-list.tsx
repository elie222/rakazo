import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Artifact, Bot } from "@rakazo/contracts";
import { isAttachmentModelMimeType } from "@rakazo/contracts";
import { artifactTypeLabel } from "@rakazo/core";
import { BotAvatar, Button, Checkbox, cn, Label, Spinner } from "@rakazo/ui-web";
import { Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { IconTooltip } from "../../components/IconTooltip";
import { formatRelativeTime } from "../../lib/locale/relative-time";

export type ViewMode = "grid" | "list";
export type ArtifactSummary = Artifact & { versionCount: number };

export function BrowsingPane({
  items,
  loadError,
  viewMode,
  botsById,
  selected,
  onToggleSelected,
  onRequestDelete,
  nextCursor,
  loadingMore,
  onLoadMore,
  empty,
}: {
  items: ArtifactSummary[] | null;
  loadError: string | null;
  viewMode: ViewMode;
  botsById: Map<string, Bot>;
  selected: ReadonlySet<string> | null;
  onToggleSelected: (id: string, checked: boolean) => void;
  onRequestDelete: (artifact: ArtifactSummary) => void;
  nextCursor: string | null;
  loadingMore: boolean;
  onLoadMore: () => void;
  empty: ReactNode;
}) {
  if (items === null) {
    return (
      <div className="grid flex-1 place-items-center text-body text-muted-foreground/80">
        {loadError ?? <Spinner aria-label={t`Loading…`} />}
      </div>
    );
  }
  if (items.length === 0) return empty;
  const selection = (item: ArtifactSummary) =>
    selected
      ? {
          checked: selected.has(item.id),
          onCheckedChange: (checked: boolean) => onToggleSelected(item.id, checked),
        }
      : undefined;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      {viewMode === "grid" ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
          {items.map((item) => (
            <ArtifactCard
              key={item.id}
              artifact={item}
              bot={item.botId ? botsById.get(item.botId) : undefined}
              selection={selection(item)}
              onRequestDelete={onRequestDelete}
            />
          ))}
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border">
          {items.map((item) => (
            <ArtifactRow
              key={item.id}
              artifact={item}
              bot={item.botId ? botsById.get(item.botId) : undefined}
              selection={selection(item)}
              onRequestDelete={onRequestDelete}
            />
          ))}
        </div>
      )}
      {nextCursor ? <LoadMoreButton loading={loadingMore} onClick={onLoadMore} /> : null}
    </div>
  );
}

export function LoadMoreButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  return (
    <div className="mt-4 flex justify-center">
      <Button
        variant="outline"
        size="sm"
        disabled={loading}
        onClick={onClick}
        aria-label={t`Load more`}
      >
        {loading ? <Spinner aria-label={t`Loading…`} /> : null}
        <Trans>Load more</Trans>
      </Button>
    </div>
  );
}

export function IndexPane({
  items,
  loadError,
  botsById,
  selectedId,
  onRequestDelete,
  nextCursor,
  loadingMore,
  onLoadMore,
  empty,
}: {
  items: ArtifactSummary[] | null;
  loadError: string | null;
  botsById: Map<string, Bot>;
  selectedId: string;
  onRequestDelete: (artifact: ArtifactSummary) => void;
  nextCursor: string | null;
  loadingMore: boolean;
  onLoadMore: () => void;
  empty: ReactNode;
}) {
  return (
    <aside className="flex w-[320px] shrink-0 flex-col overflow-y-auto border-e border-border">
      {items === null ? (
        <div className="grid flex-1 place-items-center p-6 text-center text-body text-muted-foreground/80">
          {loadError ?? <Spinner aria-label={t`Loading…`} />}
        </div>
      ) : items.length === 0 ? (
        empty
      ) : (
        <div className="flex flex-col divide-y divide-border">
          {items.map((item) => (
            <ArtifactRow
              key={item.id}
              artifact={item}
              bot={item.botId ? botsById.get(item.botId) : undefined}
              active={item.id === selectedId}
              onRequestDelete={onRequestDelete}
            />
          ))}
          {nextCursor ? (
            <div className="p-3">
              <LoadMoreButton loading={loadingMore} onClick={onLoadMore} />
            </div>
          ) : null}
        </div>
      )}
    </aside>
  );
}

type ArtifactSelection = { checked: boolean; onCheckedChange: (checked: boolean) => void };

/** In select mode a file is a checkbox row instead of a link to its preview. */
function ArtifactTile({
  artifact,
  selection,
  className,
  selectedClassName,
  children,
}: {
  artifact: ArtifactSummary;
  selection: ArtifactSelection | undefined;
  className: string;
  selectedClassName: string;
  children: (checkbox: ReactNode) => ReactNode;
}) {
  const { t } = useLingui();
  if (!selection) {
    return (
      <Link to={`/app/artifacts/${artifact.id}`} className={className}>
        {children(null)}
      </Link>
    );
  }
  return (
    <Label
      className={cn(
        className,
        "cursor-pointer items-stretch leading-normal font-normal text-foreground",
        selection.checked && selectedClassName,
      )}
    >
      {children(
        <Checkbox
          className="size-5 rounded-full border-muted-foreground/50"
          aria-label={t`Select ${artifact.name}`}
          checked={selection.checked}
          onCheckedChange={selection.onCheckedChange}
        />,
      )}
    </Label>
  );
}

function DeleteArtifactButton({
  artifact,
  className,
  onRequestDelete,
}: {
  artifact: ArtifactSummary;
  className: string;
  onRequestDelete: (artifact: ArtifactSummary) => void;
}) {
  const { t } = useLingui();
  return (
    <IconTooltip label={t`Delete ${artifact.name}`}>
      <Button
        variant="destructive-ghost"
        size="icon-sm"
        aria-label={t`Delete ${artifact.name}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onRequestDelete(artifact);
        }}
        className={cn(
          className,
          "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
        )}
      >
        <Trash2 strokeWidth={1.9} />
      </Button>
    </IconTooltip>
  );
}

function ArtifactCard({
  artifact,
  bot,
  selection,
  onRequestDelete,
}: {
  artifact: ArtifactSummary;
  bot: Bot | undefined;
  selection?: ArtifactSelection;
  onRequestDelete: (artifact: ArtifactSummary) => void;
}) {
  return (
    <div className="group relative">
      <ArtifactTile
        artifact={artifact}
        selection={selection}
        className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-4 text-foreground hover:bg-accent/40"
        selectedClassName="border-primary bg-primary/10 hover:bg-primary/10 dark:bg-primary/15 dark:hover:bg-primary/15"
      >
        {(checkbox) => (
          <>
            <div className="flex items-start justify-between">
              <span className="grid h-9 w-9 place-items-center rounded-md bg-accent text-accent-foreground">
                <ArtifactMimeIcon mimeType={artifact.mimeType} />
              </span>
              <div className="flex items-center gap-2">
                {artifact.versionCount > 1 ? (
                  <span className="rounded-md bg-muted px-2 py-1 text-caption font-semibold text-muted-foreground">
                    {`v${artifact.version}`}
                  </span>
                ) : null}
                <span className="rounded-md bg-muted px-2 py-1 text-caption font-semibold text-muted-foreground">
                  {artifactTypeLabel(artifact.mimeType)}
                </span>
                {checkbox}
              </div>
            </div>
            <div className="min-w-0">
              <div className="truncate text-body-lg font-semibold">{artifact.name}</div>
              {artifact.description ? (
                <div className="mt-1 line-clamp-2 text-body-sm leading-relaxed text-muted-foreground">
                  {artifact.description}
                </div>
              ) : null}
            </div>
            <div className="mt-auto flex items-center gap-2 text-label text-muted-foreground">
              {bot ? (
                <>
                  <BotAvatar
                    avatarSet={bot.avatarSet}
                    color={bot.color}
                    identity={bot.id}
                    size={20}
                    status={bot.status}
                  />
                  <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                </>
              ) : (
                <span className="flex-1" />
              )}
              <span className="shrink-0">{formatRelativeTime(artifact.createdAt)}</span>
            </div>
          </>
        )}
      </ArtifactTile>
      {selection ? null : (
        <DeleteArtifactButton
          artifact={artifact}
          onRequestDelete={onRequestDelete}
          className="absolute bottom-3 end-3 bg-card"
        />
      )}
    </div>
  );
}

function ArtifactRow({
  artifact,
  bot,
  active,
  selection,
  onRequestDelete,
}: {
  artifact: ArtifactSummary;
  bot: Bot | undefined;
  active?: boolean;
  selection?: ArtifactSelection;
  onRequestDelete: (artifact: ArtifactSummary) => void;
}) {
  return (
    <div className={`group relative ${active ? "bg-accent/60" : "hover:bg-accent/40"}`}>
      <ArtifactTile
        artifact={artifact}
        selection={selection}
        className="flex flex-col gap-1 px-4 py-3 pe-10"
        selectedClassName="bg-accent/60"
      >
        {(checkbox) => (
          <>
            {checkbox ? <span className="absolute end-4 top-3.5">{checkbox}</span> : null}
            <div className="flex items-center gap-2">
              <span className="grid h-6 w-6 shrink-0 place-items-center rounded-[7px] bg-accent text-accent-foreground">
                <ArtifactMimeIcon mimeType={artifact.mimeType} small />
              </span>
              <span className="min-w-0 flex-1 truncate text-body font-medium">{artifact.name}</span>
              {artifact.versionCount > 1 ? (
                <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-caption font-semibold text-muted-foreground">
                  {`v${artifact.version}`}
                </span>
              ) : null}
            </div>
            {artifact.description ? (
              <div className="ps-8 text-body-sm leading-snug text-muted-foreground">
                {artifact.description}
              </div>
            ) : null}
            <div className="flex items-center gap-1.5 ps-8 text-label text-muted-foreground">
              {bot ? (
                <>
                  <BotAvatar
                    avatarSet={bot.avatarSet}
                    color={bot.color}
                    identity={bot.id}
                    size={14}
                    status={bot.status}
                  />
                  <span className="me-1 max-w-[140px] truncate">{bot.name}</span>
                </>
              ) : null}
              <span>{formatRelativeTime(artifact.createdAt)}</span>
            </div>
          </>
        )}
      </ArtifactTile>
      {selection ? null : (
        <DeleteArtifactButton
          artifact={artifact}
          onRequestDelete={onRequestDelete}
          className="absolute inset-y-0 end-2 my-auto"
        />
      )}
    </div>
  );
}

function ArtifactMimeIcon({ mimeType, small }: { mimeType: string; small?: boolean }) {
  const size = small ? 12 : 16;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {mimeType === "text/html" ? (
        <>
          <polyline points="8 6 2 12 8 18" />
          <polyline points="16 6 22 12 16 18" />
        </>
      ) : isAttachmentModelMimeType(mimeType) ? (
        <>
          <path d="M12 2 3 7v10l9 5 9-5V7z" />
          <path d="m3 7 9 5 9-5M12 12v10" />
        </>
      ) : (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
        </>
      )}
    </svg>
  );
}
