import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type {
  AgentSkill,
  AgentSkillCatalogEntry,
  MemoryDocument,
  MemoryScope,
} from "@rakazo/contracts";
import {
  isDeletableMemoryDocument,
  isEmptyBotMemory,
  omittedMemoryKilobytes,
} from "@rakazo/contracts/bot-memory";
import { activeOrganizationForSpace, canShareWithOrganization } from "@rakazo/core";
import { fetchFresh, writeSaved } from "@rakazo/core/query";
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FieldLabel,
  FormActions,
  SectionHeading,
  Skeleton,
  Textarea,
} from "@rakazo/ui-web";
import { Tooltip, TooltipContent, TooltipTrigger } from "@rakazo/ui-web/components/ui/tooltip";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import {
  AvailabilityControl,
  AvailabilityLabel,
  reachesOtherSpaces,
  useOwnSpaces,
} from "../../components/integrations/space-availability";
import { downloadArtifactBytes } from "../../lib/pages/artifact-open";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { SpaceRpcProvider, useSpaceRpc } from "../../lib/query/space-rpc";
import { useOrganizations } from "../../lib/spaces/organizations";

const NO_DOCS: MemoryDocument[] = [];
const NO_SKILLS: AgentSkillCatalogEntry[] = [];

const fieldClass =
  "mt-2 w-full bg-background font-mono text-body-sm leading-relaxed md:text-body-sm";

function rowClass(open: boolean): string {
  return `h-auto w-full justify-start whitespace-normal px-2.5 py-2.5 text-start ${open ? "bg-muted" : ""}`;
}

/**
 * Bot memory. Skills belong to the person in a space, not to one bot, so they live in
 * the Skills dialog; memory shared across bots lives in the Memory settings overlay.
 */
export function KnowledgeSection({
  botId,
  privateChats = false,
  canEditBotMemory = true,
}: {
  botId: string;
  privateChats?: boolean;
  canEditBotMemory?: boolean;
}) {
  return (
    <>
      {privateChats ? (
        <MemoryDocumentList
          key={`${botId}-member`}
          input={{ botId, scope: "member" }}
          testId="bot-member-memory"
          label={<Trans>Your private memory</Trans>}
          compact
        />
      ) : null}
      <MemoryDocumentList
        key={botId}
        input={{ botId, scope: "bot" }}
        testId="bot-knowledge-memory"
        label={privateChats ? <Trans>Bot memory</Trans> : undefined}
        readOnly={!canEditBotMemory}
        compact
      />
    </>
  );
}

/**
 * Each Space's shared memory documents, in Settings › Memory. Notes are Space content, so every
 * Space keeps its own, under its name when there is more than one.
 */
export function SharedNotesSettings() {
  const spaces = useOwnSpaces();
  if (spaces.length === 0) return null;
  return (
    <section className="space-y-3" data-testid="space-memory-documents">
      <div>
        <SectionHeading variant="heading">
          <Trans>Shared notes</Trans>
        </SectionHeading>
        <p className="mt-1 text-body-sm text-muted-foreground">
          <Trans>Every bot in a space reads its notes and keeps them up to date.</Trans>
        </p>
      </div>
      {spaces.map((space) => (
        <SpaceRpcProvider key={space.id} spaceId={space.id}>
          <div className="space-y-2" data-testid={`space-memory-${space.id}`}>
            {spaces.length > 1 ? (
              <SectionHeading variant="label">{space.name}</SectionHeading>
            ) : null}
            <MemoryDocumentList input={{ scope: "user" }} testId="space-memory-list" />
          </div>
        </SpaceRpcProvider>
      ))}
    </section>
  );
}

type MemoryChange = { kind: "save" | "remove" | "download"; doc: MemoryDocument };

function isConflict(error: unknown): boolean {
  return error instanceof ORPCError && error.code === "CONFLICT";
}

function MemoryDocumentList({
  input,
  testId,
  label,
  compact = false,
  readOnly = false,
}: {
  input: { botId?: string; scope: MemoryScope };
  testId: string;
  label?: ReactNode;
  compact?: boolean;
  readOnly?: boolean;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const list = queries.memory.list.queryOptions({ input });
  // Bots write memory as they run, so every open refreshes behind the cached list.
  const listQuery = useQuery({ ...list, refetchOnMount: "always" });
  const docs = listQuery.data ?? NO_DOCS;
  const loading = listQuery.isPending;
  const budgetInput = input.scope === "bot" && input.botId ? { botId: input.botId } : null;
  const budgetOptions = budgetInput
    ? queries.memory.budget.queryOptions({ input: budgetInput })
    : null;
  const budgetQuery = useQuery(
    budgetOptions ?? { queryKey: ["memory-budget", "none"], queryFn: skipToken },
  );
  const budget = budgetInput && budgetQuery.data ? budgetQuery.data : null;
  const kb = budget ? omittedMemoryKilobytes(budget) : 0;
  const [showAll, setShowAll] = useState(false);
  // Once shown, memory stays visible while the panel is open, even if emptied.
  const [memoryShown, setMemoryShown] = useState(false);
  const memoryVisible = memoryShown || docs.some((doc) => !isEmptyBotMemory(doc));
  if (memoryVisible && !memoryShown) setMemoryShown(true);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [loadedRevision, setLoadedRevision] = useState<number | undefined>();
  const [conflicted, setConflicted] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const change = useSave({
    save: async ({ kind, doc }: MemoryChange, rpc) => {
      if (kind === "download") {
        const latest = (await fetchFresh(queryClient, list)).find((entry) => entry.id === doc.id);
        if (!latest) throw new Error("Document unavailable");
        downloadArtifactBytes(
          latest.path.split("/").at(-1) ?? latest.path,
          "text/markdown",
          new TextEncoder().encode(latest.content),
        );
        return;
      }
      if (kind === "remove") {
        await rpc.memory.remove({ documentId: doc.id });
        await setDocs((current) => current.filter((entry) => entry.id !== doc.id));
        return;
      }
      const updated = await rpc.memory.update({
        documentId: doc.id,
        content: draft,
        expectedRevision: loadedRevision,
      });
      await setDocs((current) =>
        current.map((entry) => (entry.id === updated.id ? updated : entry)),
      );
    },
    stale: ({ kind }) =>
      kind === "download"
        ? []
        : [list.queryKey, ...(budgetOptions ? [budgetOptions.queryKey] : [])],
    onSaved: (_saved, { kind }) => {
      if (kind !== "download") closeDoc();
    },
    onFailed: async (failure, { kind }) => {
      if (kind !== "save" || !isConflict(failure)) return;
      setConflicted(true);
      try {
        await fetchFresh(queryClient, list);
      } catch {
        // Keep the draft and conflict state even if refreshing fails.
      }
    },
  });
  const busy = change.pending;
  const actionError =
    change.error && !(change.input?.kind === "save" && isConflict(change.error))
      ? change.input?.kind === "remove"
        ? t`Could not remove`
        : change.input?.kind === "save"
          ? t`Could not save`
          : t`Could not load`
      : null;
  const error = actionError ?? (listQuery.isError ? t`Could not load` : null);

  /** What the save confirmed shows at once, even when the list cannot be read again. */
  function setDocs(update: (current: MemoryDocument[]) => MemoryDocument[]) {
    return writeSaved(queryClient, list.queryKey, (current) => update(current ?? []));
  }

  function openDoc(doc: MemoryDocument) {
    setLoadedRevision(doc.revision);
    setConflicted(false);
    setOpenId(doc.id);
    setDraft(doc.content);
    change.reset();
    setConfirmingDelete(false);
  }

  function closeDoc() {
    setOpenId(null);
    setConflicted(false);
    setConfirmingDelete(false);
  }

  function remove(doc: MemoryDocument) {
    if (confirmingDelete) change.run({ kind: "remove", doc });
    else setConfirmingDelete(true);
  }

  if (compact && !memoryVisible && !error) return null;
  return (
    <section className={compact ? "mt-6" : undefined}>
      {compact ? (
        <SectionHeading variant="label" className="mb-2">
          {label ?? <Trans>Memory</Trans>}
        </SectionHeading>
      ) : null}
      <div
        data-testid={testId}
        className={compact ? "rounded-xl bg-muted/50 p-4" : "rounded-xl bg-muted/50 px-4 py-1.5"}
      >
        {error ? <div className="pb-2 text-body-sm text-destructive">{error}</div> : null}
        {kb > 0 ? (
          <p className="pb-2 text-body-sm text-muted-foreground" data-testid="memory-budget-note">
            {t`About ${kb} KB of memory no longer reaches the bot.`}
          </p>
        ) : null}
        {conflicted ? (
          <div className="pb-2 text-body-sm text-destructive">
            <Trans>Document changed. Reopen to edit the latest version.</Trans>
          </div>
        ) : null}
        {loading ? <Skeleton className="h-10 w-full" /> : null}
        {!compact && !loading && docs.length === 0 && !error ? (
          <div className="py-1 text-body-sm text-muted-foreground">
            <Trans>Nothing remembered yet</Trans>
          </div>
        ) : null}
        <div>
          {(compact && !showAll ? docs.slice(0, 5) : docs).map((doc) => (
            <div key={doc.id} className="border-b border-border last:border-0">
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => (openId === doc.id ? closeDoc() : openDoc(doc))}
                  className="-ms-2 h-auto min-w-0 flex-1 justify-start whitespace-normal px-2 py-2.5 text-start"
                >
                  <span
                    className="min-w-0 truncate text-body font-normal text-foreground"
                    dir="auto"
                  >
                    {doc.path}
                  </span>
                </Button>
                <Tooltip>
                  <TooltipTrigger
                    render={<Button variant="ghost" size="icon" />}
                    aria-label={t`Download`}
                    disabled={busy}
                    onClick={() => change.run({ kind: "download", doc })}
                  >
                    <Download className="size-4" />
                  </TooltipTrigger>
                  <TooltipContent>
                    <Trans>Download</Trans>
                  </TooltipContent>
                </Tooltip>
              </div>
              {openId === doc.id ? (
                <div className="pb-2">
                  <Textarea
                    aria-label={doc.path}
                    disabled={busy}
                    readOnly={readOnly}
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    rows={Math.min(16, Math.max(4, draft.split("\n").length + 1))}
                    className={fieldClass}
                    dir="auto"
                  />
                  {readOnly ? null : (
                    <FormActions
                      className="mt-2"
                      destructive={
                        isDeletableMemoryDocument(doc.path) ? (
                          <Button
                            variant="ghost"
                            type="button"
                            disabled={busy}
                            onClick={() => remove(doc)}
                            size="sm"
                            className="text-destructive"
                          >
                            {confirmingDelete ? (
                              <Trans>Confirm delete</Trans>
                            ) : (
                              <Trans>Delete</Trans>
                            )}
                          </Button>
                        ) : null
                      }
                    >
                      <Button
                        variant="ghost"
                        type="button"
                        disabled={busy}
                        onClick={closeDoc}
                        size="sm"
                      >
                        <Trans>Cancel</Trans>
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        disabled={busy || conflicted || draft === doc.content}
                        onClick={() => change.run({ kind: "save", doc })}
                      >
                        <Trans>Save</Trans>
                      </Button>
                    </FormActions>
                  )}
                </div>
              ) : null}
            </div>
          ))}
        </div>
        {compact && docs.length > 5 && !showAll ? (
          <Button
            variant="ghost"
            size="sm"
            className="w-full text-muted-foreground"
            onClick={() => setShowAll(true)}
          >
            <Trans>Show more</Trans>
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function SkillSourceBadge({ source }: { source: AgentSkillCatalogEntry["source"] }) {
  if (source !== "builtin" && source !== "plugin") return null;
  return (
    <Badge
      variant="secondary"
      className="rounded-full px-1.5 py-0 text-caption font-normal text-muted-foreground"
    >
      {source === "builtin" ? <Trans>Built-in</Trans> : <Trans>Plugin</Trans>}
    </Badge>
  );
}

const NEW_SKILL_TEMPLATE = `---
name: my-skill
description: What this skill does and when the agent should use it.
---

Steps the agent should follow.
`;

/** Your own skills in this space, plus the built-in ones; plugin skills are listed by plugin. */
export function AgentSkills({ onCreateWithChat }: { onCreateWithChat?: () => void } = {}) {
  const organizationList = useOrganizations();
  const canShare = canShareWithOrganization(activeOrganizationForSpace(organizationList));
  const organizationScopeId = useId();
  const [forOrganization, setForOrganization] = useState(false);

  const rpc = useSpaceRpc();
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  // The same list the composer offers as skill mentions, so a change here shows there at once.
  const list = queries.agentSkills.list.queryOptions();
  const listQuery = useQuery({ ...list, refetchOnMount: "always" });
  const skills = (listQuery.data ?? NO_SKILLS).filter((skill) => skill.source !== "plugin");
  const loading = listQuery.isPending;
  const [open, setOpen] = useState<AgentSkill | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? (listQuery.isError ? t`Could not load` : null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const selection = useRef(0);
  const spaceCount = useOwnSpaces().length;

  async function refresh() {
    return fetchFresh(queryClient, list);
  }

  useEffect(
    () => () => {
      selection.current += 1;
    },
    [],
  );

  async function openSkill(entry: AgentSkillCatalogEntry) {
    if (busy) return;
    const current = ++selection.current;
    setCreating(false);
    setConfirmingDelete(false);
    setError(null);
    try {
      const skill = await rpc.agentSkills.get({ skillId: entry.id });
      // A slower response must not clobber a newer selection or a fresh draft.
      if (current !== selection.current) return;
      setOpen(skill);
      setDraft(skill.content);
    } catch {
      if (current !== selection.current) return;
      setError(t`Could not load skill`);
    }
  }

  async function save() {
    if (busy || !draft.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (creating) {
        await rpc.agentSkills.create({
          content: draft,
          ...(forOrganization ? { organization: true } : {}),
        });
      } else if (open) {
        await rpc.agentSkills.update({ skillId: open.id, content: draft });
      }
      setOpen(null);
      setCreating(false);
      setConfirmingDelete(false);
      try {
        await refresh();
      } catch {
        setError(t`Could not load`);
      }
    } catch {
      setError(t`Could not save skill`);
    } finally {
      setBusy(false);
    }
  }

  async function remove(skill: AgentSkill) {
    if (busy) return;
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    const skillId = skill.id;
    setBusy(true);
    setError(null);
    try {
      await rpc.agentSkills.remove({ skillId });
      if (open?.id === skillId) {
        setOpen(null);
        setConfirmingDelete(false);
      }
      try {
        await refresh();
      } catch {
        setError(t`Could not load`);
      }
    } catch {
      setError(t`Could not delete skill`);
    } finally {
      setBusy(false);
    }
  }

  const editorOpen = creating || open;
  return (
    <div data-testid="bot-knowledge-skills">
      {error ? <div className="px-2.5 pb-2 text-body-sm text-destructive">{error}</div> : null}
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {!loading && skills.length === 0 && !editorOpen && !error ? (
        <div className="px-2.5 py-1 text-body text-muted-foreground">
          <Trans>No skills yet</Trans>
        </div>
      ) : null}
      {!editorOpen
        ? skills.map((entry) => (
            <Button
              variant="ghost"
              key={entry.id}
              type="button"
              disabled={busy}
              onClick={() => void openSkill(entry)}
              className={`${rowClass(false)} -mx-2.5 w-[calc(100%+1.25rem)] block`}
            >
              <span className="flex w-full items-center justify-between gap-3">
                <span className="min-w-0 truncate text-body font-normal text-foreground" dir="auto">
                  {entry.name}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <AvailabilityLabel availability={entry.availability} />
                  {entry.organization ? (
                    <Trans>Organization</Trans>
                  ) : (
                    <SkillSourceBadge source={entry.source} />
                  )}
                </span>
              </span>
              <span className="mt-0.5 block truncate text-body-sm text-muted-foreground" dir="auto">
                {entry.description}
              </span>
            </Button>
          ))
        : null}
      {creating && (canShare || forOrganization) ? (
        <Field orientation="horizontal" className="mb-3">
          <Checkbox
            id={organizationScopeId}
            checked={forOrganization}
            onCheckedChange={setForOrganization}
            disabled={busy}
          />
          <FieldLabel htmlFor={organizationScopeId}>
            <Trans>Share with organization</Trans>
          </FieldLabel>
        </Field>
      ) : null}
      {editorOpen ? (
        <div className="pb-2">
          {open ? (
            <div className="flex min-h-7 items-center gap-2">
              <div className="min-w-0 truncate text-body font-normal text-foreground" dir="auto">
                {open.name}
              </div>
              {open.organization ? (
                <Trans>Organization</Trans>
              ) : (
                <SkillSourceBadge source={open.source} />
              )}
              {open.source === "user" && !open.organization ? (
                <div className="ms-auto">
                  <AvailabilityControl
                    kind="skill"
                    id={open.id}
                    availability={open.availability}
                    onChanged={async () => {
                      // Another skill may have been opened while this was saving; leave it alone.
                      const opened = selection.current;
                      // Narrowed away from this space, the skill can no longer be read here.
                      const here = (await refresh()).some((entry) => entry.id === open.id);
                      if (selection.current !== opened) return;
                      if (!here) {
                        selection.current += 1;
                        setOpen(null);
                        return;
                      }
                      const fresh = await rpc.agentSkills.get({ skillId: open.id });
                      if (selection.current === opened) setOpen(fresh);
                    }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
          <Textarea
            aria-label="SKILL.md"
            disabled={busy}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={Math.min(20, Math.max(8, draft.split("\n").length + 1))}
            readOnly={Boolean(open?.readOnly)}
            className={fieldClass}
            dir="auto"
          />
          <FormActions
            className="mt-3"
            destructive={
              open && !open.readOnly ? (
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  disabled={busy}
                  onClick={() => void remove(open)}
                  className={
                    confirmingDelete ? "bg-destructive/10 text-destructive" : "text-destructive"
                  }
                >
                  {confirmingDelete ? (
                    reachesOtherSpaces(open.availability, spaceCount) ? (
                      <Trans>Remove from every space?</Trans>
                    ) : (
                      <Trans>Confirm delete</Trans>
                    )
                  ) : (
                    <Trans>Delete</Trans>
                  )}
                </Button>
              ) : null
            }
          >
            <Button
              variant="ghost"
              size="sm"
              type="button"
              disabled={busy}
              onClick={() => {
                selection.current += 1;
                setOpen(null);
                setCreating(false);
                setConfirmingDelete(false);
              }}
              className="text-muted-foreground"
            >
              {open?.readOnly ? <Trans>Close</Trans> : <Trans>Cancel</Trans>}
            </Button>
            {!open?.readOnly ? (
              <Button
                variant="secondary"
                size="sm"
                type="button"
                disabled={busy || !draft.trim() || (!creating && draft === open?.content)}
                onClick={() => void save()}
              >
                <Trans>Save</Trans>
              </Button>
            ) : null}
          </FormActions>
        </div>
      ) : (
        <Button
          variant="ghost"
          type="button"
          disabled={busy}
          onClick={() => {
            if (onCreateWithChat) {
              onCreateWithChat();
              return;
            }
            selection.current += 1;
            setOpen(null);
            setForOrganization(false);
            setCreating(true);
            setConfirmingDelete(false);
            setDraft(NEW_SKILL_TEMPLATE);
            setError(null);
          }}
          className="-mx-2.5 mt-2 h-auto min-h-11 w-[calc(100%+1.25rem)] justify-between px-2.5 py-2.5 text-body font-normal text-foreground"
        >
          <Trans>New skill</Trans>
          <Plus aria-hidden="true" className="size-4 text-muted-foreground" />
        </Button>
      )}
    </div>
  );
}
