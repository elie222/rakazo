import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { MemoryDocument } from "@rakazo/contracts";
import { isDeletableMemoryDocument } from "@rakazo/contracts/bot-memory";
import { fetchFresh, writeSaved } from "@rakazo/core/query";
import { Button, FormActions, SectionHeading, Skeleton, Textarea } from "@rakazo/ui-web";
import { Tooltip, TooltipContent, TooltipTrigger } from "@rakazo/ui-web/components/ui/tooltip";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useOwnSpaces } from "../../components/integrations/space-availability";
import { Notice } from "../../components/Notice";
import { SettingsPageHeader } from "../../components/settings/SettingsPageHeader";
import {
  SettingsCard,
  SettingsGroup,
  SettingsListRow,
} from "../../components/settings/SettingsRows";
import { downloadArtifactBytes } from "../../lib/pages/artifact-open";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";

const NO_DOCS: MemoryDocument[] = [];

type MemoryChange = { kind: "save" | "remove" | "download"; doc: MemoryDocument };

function isConflict(error: unknown): boolean {
  return error instanceof ORPCError && error.code === "CONFLICT";
}

const PREVIEW_MAX_LENGTH = 160;
const PREVIEW_SCAN_LIMIT = 4096;

/** Turns an internal memory path like `MEMORY.md` into a plain user-facing title. */
export function memoryDocumentLabel(
  path: string,
  labels: { main: string; archive: string },
  allPaths?: readonly string[],
): string {
  const baseTitle = (value: string) =>
    value === "MEMORY.md"
      ? labels.main
      : value === "ARCHIVE.md"
        ? labels.archive
        : value.replace(/\.md$/i, "");
  const base = baseTitle(path);
  if (!allPaths) return base;
  const collides = allPaths.some((other) => other !== path && baseTitle(other) === base);
  return collides ? path : base;
}

/** A note's label in a list row. A long folder is cut before the note's own name is. */
export function MemoryDocumentName({ label, className }: { label: string; className: string }) {
  const cut = label.lastIndexOf("/");
  const inFolder = cut > 0;
  return (
    <span className={`flex w-fit max-w-full ${className}`} dir={inFolder ? "ltr" : "auto"}>
      {inFolder ? (
        <span className="truncate text-muted-foreground">{label.slice(0, cut)}</span>
      ) : null}
      <span className="max-w-full shrink-0 truncate">
        {inFolder ? "/" : null}
        <bdi>{inFolder ? label.slice(cut + 1) : label}</bdi>
      </span>
    </span>
  );
}

/** One-line plain preview of a note, skipping leading markdown headings within a bounded prefix. */
function memoryPreviewLine(content: string): string | null {
  const scanLimit = Math.min(content.length, PREVIEW_SCAN_LIMIT);
  let start = 0;
  while (start < scanLimit) {
    const end = content.indexOf("\n", start);
    const sliceEnd = end === -1 ? scanLimit : Math.min(end, scanLimit);
    const line = content.slice(start, Math.min(sliceEnd, start + PREVIEW_MAX_LENGTH + 64)).trim();
    if (line && !line.startsWith("#")) {
      return line.length > PREVIEW_MAX_LENGTH
        ? `${line.slice(0, PREVIEW_MAX_LENGTH).trimEnd()}…`
        : line;
    }
    if (end === -1) break;
    start = end + 1;
  }
  return null;
}

type MemoryListQueryOptions = ReturnType<
  ReturnType<typeof useSpaceQueries>["memory"]["list"]["queryOptions"]
>;

/** Shared save, delete, download, and conflict-handling mutation for memory documents. */
export function useMemoryDocumentActions({
  list,
  extraStaleKeys = [],
  getDraft,
  getExpectedRevision,
  onSaved,
  onConflict,
}: {
  list: MemoryListQueryOptions;
  extraStaleKeys?: readonly (readonly unknown[])[];
  getDraft: () => string;
  getExpectedRevision: () => number | undefined;
  onSaved: (saved: MemoryDocument | null, input: MemoryChange) => void;
  onConflict: () => void;
}) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const change = useSave({
    save: async ({ kind, doc }: MemoryChange, rpc): Promise<MemoryDocument | null> => {
      if (kind === "download") {
        const latest = (await fetchFresh(queryClient, list)).find((entry) => entry.id === doc.id);
        if (!latest) throw new Error("Document unavailable");
        downloadArtifactBytes(
          latest.path.split("/").at(-1) ?? latest.path,
          "text/markdown",
          new TextEncoder().encode(latest.content),
        );
        return null;
      }
      if (kind === "remove") {
        await rpc.memory.remove({ documentId: doc.id });
        await writeSaved(queryClient, list.queryKey, (current) =>
          (current ?? []).filter((entry) => entry.id !== doc.id),
        );
        return null;
      }
      const updated = await rpc.memory.update({
        documentId: doc.id,
        content: getDraft(),
        expectedRevision: getExpectedRevision(),
      });
      await writeSaved(queryClient, list.queryKey, (current) =>
        (current ?? []).map((entry) => (entry.id === updated.id ? updated : entry)),
      );
      return updated;
    },
    stale: ({ kind }) => (kind === "download" ? [] : [list.queryKey, ...extraStaleKeys]),
    onSaved,
    onFailed: async (failure, { kind }) => {
      if (kind !== "save" || !isConflict(failure)) return;
      onConflict();
      try {
        await fetchFresh(queryClient, list);
      } catch {
        // Keep the draft and conflict state even if refreshing fails.
      }
    },
  });

  const actionError =
    change.error && !(change.input?.kind === "save" && isConflict(change.error))
      ? change.input?.kind === "remove"
        ? t`Could not remove`
        : change.input?.kind === "save"
          ? t`Could not save`
          : t`Could not load`
      : null;

  return { change, busy: change.pending, actionError };
}

/**
 * Each Space's shared memory, in Settings › Memory. Shown under a persistent "Shared memory"
 * heading + subtitle as clickable muted cards that open the editor in place.
 */
export function SharedNotesSettings({
  onOpenSpace,
}: {
  onOpenSpace?: (space: { id: string; name: string }) => void;
}) {
  const { t } = useLingui();
  const spaces = useOwnSpaces();
  if (spaces.length === 0) return null;
  const singleSpace = spaces.length === 1;
  return (
    <section className="space-y-3" data-testid="space-memory-documents">
      <div>
        <SectionHeading variant="heading">
          <Trans>Shared memory</Trans>
        </SectionHeading>
        <p className="mt-1 text-body-sm text-muted-foreground">
          {singleSpace ? (
            <Trans>Every bot reads this memory and keeps it up to date.</Trans>
          ) : (
            <Trans>Every bot in a space reads its memory and keeps it up to date.</Trans>
          )}
        </p>
      </div>
      <SettingsGroup>
        {spaces.map((space) => (
          <SpaceRpcProvider key={space.id} spaceId={space.id}>
            <SharedNotesSpaceRow
              space={space}
              label={singleSpace ? t`Memory` : space.name}
              onOpen={() =>
                onOpenSpace?.(singleSpace ? { ...space, name: t`Shared memory` } : space)
              }
            />
          </SpaceRpcProvider>
        ))}
      </SettingsGroup>
    </section>
  );
}

function SharedNotesSpaceRow({
  space,
  label,
  onOpen,
}: {
  space: { id: string; name: string };
  label: string;
  onOpen: () => void;
}) {
  const queries = useSpaceQueries();
  const list = queries.memory.list.queryOptions({ input: { scope: "user" } });
  const listQuery = useQuery({ ...list, refetchOnMount: "always" });
  const docs = listQuery.data ?? NO_DOCS;
  const primary = docs.find((doc) => doc.path === "MEMORY.md") ?? docs[0];
  let preview: string | null = primary ? memoryPreviewLine(primary.content) : null;
  if (!preview) {
    for (const doc of docs) {
      if (doc.id === primary?.id) continue;
      preview = memoryPreviewLine(doc.content);
      if (preview) break;
    }
  }

  return (
    <SettingsListRow
      label={
        <div className="min-w-0">
          <div
            className="w-fit max-w-full truncate text-body font-medium text-foreground"
            dir="auto"
          >
            {label}
          </div>
          {listQuery.isPending ? (
            <Skeleton className="mt-1.5 h-4 w-48" />
          ) : (
            <p
              className="mt-0.5 w-fit max-w-full truncate text-body-sm text-muted-foreground"
              dir="auto"
            >
              {listQuery.isError && docs.length === 0 ? (
                <Trans>Could not load</Trans>
              ) : (
                (preview ?? <Trans>Nothing remembered yet</Trans>)
              )}
            </p>
          )}
        </div>
      }
      labelTestId={`space-memory-${space.id}`}
      onClick={onOpen}
      className="min-h-14 gap-4 px-4 py-3 last:rounded-b-xl"
    >
      {docs.length > 1 ? (
        <span className="shrink-0 text-body-sm text-muted-foreground">
          <Plural value={docs.length} one="# memory" other="# memories" />
        </span>
      ) : null}
    </SettingsListRow>
  );
}

/**
 * Drill-in page for one Space's shared notes inside Settings › Memory. Opens directly into the
 * editor when a Space has a single note, or lists its notes when there are several.
 */
export function SpaceSharedNotesPage({
  space,
  onBack,
  onBusyChange,
}: {
  space: { id: string; name: string };
  onBack: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  return (
    <SpaceRpcProvider spaceId={space.id}>
      <SpaceSharedNotesPageContent space={space} onBack={onBack} onBusyChange={onBusyChange} />
    </SpaceRpcProvider>
  );
}

function SpaceSharedNotesPageContent({
  space,
  onBack,
  onBusyChange,
}: {
  space: { id: string; name: string };
  onBack: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const list = queries.memory.list.queryOptions({ input: { scope: "user" } });
  const listQuery = useQuery({ ...list, refetchOnMount: "always" });
  const docs = listQuery.data ?? NO_DOCS;
  const labels = { main: t`Main memory`, archive: t`Archive` };

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editedDocId, setEditedDocId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [loadedContent, setLoadedContent] = useState("");
  const [loadedRevision, setLoadedRevision] = useState<number | undefined>();
  const [conflicted, setConflicted] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  // Latch a lone document into selectedId so a background refresh adding a second document
  // does not yank the user out of an active draft back to the list.
  if (selectedId === null && docs.length === 1 && docs[0]) {
    setSelectedId(docs[0].id);
  }

  // Never fall back to another document when a selected document disappears mid-edit.
  const activeDoc =
    selectedId !== null
      ? (docs.find((doc) => doc.id === selectedId) ?? null)
      : docs.length === 1
        ? (docs[0] ?? null)
        : null;
  const showingList = docs.length > 1 && !activeDoc;

  if (activeDoc && editedDocId !== activeDoc.id) {
    setEditedDocId(activeDoc.id);
    setLoadedRevision(activeDoc.revision);
    setLoadedContent(activeDoc.content);
    setDraft(activeDoc.content);
    setConflicted(false);
    setConfirmingDelete(false);
  } else if (
    activeDoc &&
    editedDocId === activeDoc.id &&
    activeDoc.revision !== loadedRevision &&
    draft === loadedContent &&
    !conflicted
  ) {
    // Sync a newer revision from mount refetch when the user has not edited the draft yet.
    setLoadedRevision(activeDoc.revision);
    setLoadedContent(activeDoc.content);
    setDraft(activeDoc.content);
  }

  const { change, busy, actionError } = useMemoryDocumentActions({
    list,
    getDraft: () => draft,
    getExpectedRevision: () => loadedRevision,
    onSaved: (saved, { kind, doc }) => {
      if (kind === "save" && saved && editedDocId === saved.id) {
        setLoadedRevision(saved.revision);
        setLoadedContent(saved.content);
        setConflicted(false);
        setConfirmingDelete(false);
      } else if (kind === "remove") {
        if (selectedId === doc.id) setSelectedId(null);
        if (editedDocId === doc.id) setEditedDocId(null);
        setConfirmingDelete(false);
      }
    },
    onConflict: () => setConflicted(true),
  });

  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  const error = actionError ?? (listQuery.isError ? t`Could not load` : null);

  function handleBack() {
    if (busy) return;
    if (docs.length > 1 && activeDoc) {
      setSelectedId(null);
      setEditedDocId(null);
      setConflicted(false);
      setConfirmingDelete(false);
      change.reset();
      return;
    }
    onBack();
  }

  function remove(doc: MemoryDocument) {
    if (confirmingDelete) change.run({ kind: "remove", doc });
    else setConfirmingDelete(true);
  }

  const allPaths = docs.map((doc) => doc.path);
  const pageTitle =
    docs.length > 1 && activeDoc
      ? memoryDocumentLabel(activeDoc.path, labels, allPaths)
      : space.name;
  const pageSubtitle =
    docs.length > 1 && activeDoc ? (
      space.name
    ) : space.name === t`Shared memory` ? undefined : (
      <Trans>Shared memory</Trans>
    );

  return (
    <section className="space-y-6" data-testid="space-memory-documents">
      <SettingsPageHeader
        title={pageTitle}
        subtitle={pageSubtitle}
        onBack={handleBack}
        trailing={
          activeDoc ? (
            <Tooltip>
              <TooltipTrigger
                render={<Button variant="ghost" size="icon" disabled={busy} />}
                aria-label={t`Download`}
                onClick={() => change.run({ kind: "download", doc: activeDoc })}
              >
                <Download className="size-4" />
              </TooltipTrigger>
              <TooltipContent>
                <Trans>Download</Trans>
              </TooltipContent>
            </Tooltip>
          ) : null
        }
      />

      {error ? <Notice tone="error">{error}</Notice> : null}
      {conflicted ? (
        <Notice tone="error">
          <Trans>Document changed. Reopen to edit the latest version.</Trans>
        </Notice>
      ) : null}

      {listQuery.isPending ? (
        <SettingsCard>
          <Skeleton className="h-24 w-full" />
        </SettingsCard>
      ) : showingList ? (
        <SettingsGroup>
          {docs.map((doc) => {
            const preview = memoryPreviewLine(doc.content);
            return (
              <SettingsListRow
                key={doc.id}
                disabled={busy}
                onClick={() => setSelectedId(doc.id)}
                className="min-h-14 gap-4 px-4 py-3 last:rounded-b-xl disabled:pointer-events-none disabled:opacity-50"
                label={
                  <div className="min-w-0">
                    <MemoryDocumentName
                      label={memoryDocumentLabel(doc.path, labels, allPaths)}
                      className="text-body font-medium text-foreground"
                    />
                    <p
                      className="mt-0.5 w-fit max-w-full truncate text-body-sm text-muted-foreground"
                      dir="auto"
                    >
                      {preview ?? <Trans>Nothing remembered yet</Trans>}
                    </p>
                  </div>
                }
              />
            );
          })}
        </SettingsGroup>
      ) : !activeDoc ? (
        error ? null : (
          <SettingsCard>
            <p className="text-body-sm text-muted-foreground">
              <Trans>Nothing remembered yet</Trans>
            </p>
          </SettingsCard>
        )
      ) : (
        <div>
          <Textarea
            key={activeDoc.id}
            aria-label={pageTitle}
            autoFocus={docs.length > 1}
            disabled={busy}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={Math.min(18, Math.max(6, draft.split("\n").length + 2))}
            className="w-full bg-background text-body leading-relaxed"
            dir="auto"
          />
          <FormActions
            className="mt-4"
            destructive={
              isDeletableMemoryDocument(activeDoc.path) ? (
                <Button
                  variant="destructive-secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => remove(activeDoc)}
                >
                  <Trash2 data-icon="inline-start" />
                  {confirmingDelete ? <Trans>Confirm delete</Trans> : <Trans>Delete</Trans>}
                </Button>
              ) : null
            }
          >
            <Button
              variant="secondary"
              type="button"
              disabled={busy || conflicted || draft === activeDoc.content}
              onClick={() => change.run({ kind: "save", doc: activeDoc })}
            >
              <Trans>Save</Trans>
            </Button>
          </FormActions>
        </div>
      )}
    </section>
  );
}
