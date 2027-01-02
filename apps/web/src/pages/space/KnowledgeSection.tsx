import { Trans, useLingui } from "@lingui/react/macro";
import { saveDraft, useSavedDraft } from "@rakazo/chat-ui/saved-draft";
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
import { activeOrganizationForSpace, canShareWithOrganization, sortOwnSkills } from "@rakazo/core";
import { fetchFresh } from "@rakazo/core/query";
import { skillEditorName } from "@rakazo/i18n/skill-editor";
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
import { ChevronRight, Download, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import {
  AvailabilityControl,
  AvailabilityLabel,
  reachesOtherSpaces,
  useOwnSpaces,
} from "../../components/integrations/space-availability";
import { Notice } from "../../components/Notice";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { useOrganizations } from "../../lib/spaces/organizations";
import {
  MemoryDocumentName,
  memoryDocumentLabel,
  useMemoryDocumentActions,
} from "../settings/SharedNotesSettings";
import { SkillHistory } from "./SkillHistory";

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
  const [loaded, setLoaded] = useState<MemoryDocument | null>(null);
  const [draft, setDraft] = useState("");
  const [conflicted, setConflicted] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const { change, busy, actionError } = useMemoryDocumentActions({
    list,
    extraStaleKeys: budgetOptions ? [budgetOptions.queryKey] : [],
    getDraft: () => draft,
    getExpectedRevision: () => loaded?.revision,
    onSaved: (_saved, { kind }) => {
      if (kind !== "download") closeDoc();
    },
    onConflict: () => {
      setConfirmingDelete(false);
      setConflicted(true);
    },
  });
  const error = actionError ?? (listQuery.isError ? t`Could not load` : null);

  const latest = loaded && docs.find((doc) => doc.id === loaded.id);
  if (loaded && latest && latest.revision !== loaded.revision && !conflicted) {
    setConfirmingDelete(false);
    if (draft === loaded.content) {
      setLoaded(latest);
      setDraft(latest.content);
    } else {
      setConflicted(true);
    }
  }

  function openDoc(doc: MemoryDocument) {
    setLoaded(doc);
    setConflicted(false);
    setDraft(doc.content);
    change.reset();
    setConfirmingDelete(false);
  }

  function closeDoc() {
    setLoaded(null);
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
      <div data-testid={testId} className="overflow-hidden rounded-xl bg-muted/50">
        {error ? <div className="px-4 pt-3 pb-1 text-body-sm text-destructive">{error}</div> : null}
        {kb > 0 ? (
          <p
            className="px-4 pt-3 pb-1 text-body-sm text-muted-foreground"
            data-testid="memory-budget-note"
          >
            {t`About ${kb} KB of memory no longer reaches the bot.`}
          </p>
        ) : null}
        {conflicted ? (
          <div className="px-4 pt-3 pb-1 text-body-sm text-destructive">
            <Trans>Document changed. Reopen to edit the latest version.</Trans>
          </div>
        ) : null}
        {loading ? (
          <div className="p-4">
            <Skeleton className="h-9 w-full" />
          </div>
        ) : null}
        {!compact && !loading && docs.length === 0 && !error ? (
          <div className="px-4 py-3 text-body-sm text-muted-foreground">
            <Trans>Nothing remembered yet</Trans>
          </div>
        ) : null}
        <div>
          {(compact && !showAll ? docs.slice(0, 5) : docs).map((doc) => {
            const isOpen = loaded?.id === doc.id;
            const title = memoryDocumentLabel(
              doc.path,
              {
                main: t`Main memory`,
                archive: t`Archive`,
              },
              docs.map((entry) => entry.path),
            );
            return (
              <div key={doc.id} className="border-b border-border last:border-0">
                <div className="flex items-center gap-2 pe-2 transition-colors duration-150 hover:bg-accent/50">
                  <button
                    type="button"
                    disabled={busy}
                    aria-expanded={isOpen}
                    onClick={() => (isOpen ? closeDoc() : openDoc(doc))}
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2 py-2.5 ps-4 pe-2 text-start outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
                  >
                    <ChevronRight
                      className={`size-4 shrink-0 text-muted-foreground transition-transform duration-150 rtl:rotate-180 ${isOpen ? "rotate-90 rtl:rotate-90" : ""}`}
                      aria-hidden
                    />
                    <MemoryDocumentName
                      label={title}
                      className="min-w-0 text-body font-normal text-foreground"
                    />
                  </button>
                  <Tooltip>
                    <TooltipTrigger
                      render={<Button variant="ghost" size="icon" disabled={busy} />}
                      aria-label={t`Download`}
                      onClick={() => change.run({ kind: "download", doc })}
                    >
                      <Download className="size-4" />
                    </TooltipTrigger>
                    <TooltipContent>
                      <Trans>Download</Trans>
                    </TooltipContent>
                  </Tooltip>
                </div>
                {isOpen ? (
                  <div className="px-4 pb-4 pt-1">
                    <Textarea
                      aria-label={title}
                      disabled={busy}
                      readOnly={readOnly}
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      rows={Math.min(16, Math.max(4, draft.split("\n").length + 1))}
                      className="w-full bg-background font-mono text-body-sm leading-relaxed md:text-body-sm"
                      dir="auto"
                    />
                    {readOnly ? null : (
                      <FormActions
                        className="mt-3"
                        destructive={
                          isDeletableMemoryDocument(doc.path) ? (
                            <Button
                              variant="ghost"
                              type="button"
                              disabled={busy || conflicted}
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
            );
          })}
        </div>
        {compact && docs.length > 5 && !showAll ? (
          <div className="px-2 py-1">
            <Button
              variant="ghost"
              size="sm"
              className="w-full text-muted-foreground"
              onClick={() => setShowAll(true)}
            >
              <Trans>Show more</Trans>
            </Button>
          </div>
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
export function AgentSkills({
  onCreateWithChat,
  hideCreateButton = false,
  hasExternalSkills = false,
  createRequest = 0,
}: {
  onCreateWithChat?: () => void;
  hideCreateButton?: boolean;
  hasExternalSkills?: boolean;
  /** Incrementing this opens the inline new-skill editor when controlled by a parent menu. */
  createRequest?: number;
} = {}) {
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
  const skills = sortOwnSkills(listQuery.data ?? NO_SKILLS);
  const loading = listQuery.isPending;
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const readSkill = (skillId: string) =>
    queries.agentSkills.get.queryOptions({ input: { skillId } });
  const skillQuery = useQuery({ ...readSkill(openId ?? ""), enabled: openId !== null });
  const open = (openId !== null && skillQuery.data) || null;
  const lastEdit = useQuery({
    ...queries.agentSkills.lastEdit.queryOptions({ input: { skillId: openId ?? "" } }),
    enabled: Boolean(open && !open.readOnly),
    staleTime: 0,
  }).data;
  const editor = lastEdit && skillEditorName(lastEdit);
  const [historyOpen, setHistoryOpen] = useState(false);
  const draft = useSavedDraft(creating ? NEW_SKILL_TEMPLATE : (open?.content ?? ""));
  const [busy, setBusy] = useState(false);
  const [actionError, setError] = useState<string | null>(null);
  const conflict = draft.conflict && !busy;
  const error =
    (conflict ? null : actionError) ??
    (skillQuery.isError ? t`Could not load skill` : listQuery.isError ? t`Could not load` : null);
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

  const handledCreateRequest = useRef(createRequest);
  const editorStateRef = useRef({ busy, creating, open: Boolean(open) });
  editorStateRef.current = { busy, creating, open: Boolean(open) };
  const discard = useRef(draft.discard);
  discard.current = draft.discard;

  useEffect(() => {
    if (createRequest <= handledCreateRequest.current) return;
    handledCreateRequest.current = createRequest;
    const state = editorStateRef.current;
    if (state.busy || state.creating || state.open) return;
    selection.current += 1;
    setOpenId(null);
    setForOrganization(false);
    setCreating(true);
    setConfirmingDelete(false);
    discard.current();
    setError(null);
  }, [createRequest]);

  async function openSkill(entry: AgentSkillCatalogEntry) {
    if (busy) return;
    const current = ++selection.current;
    setCreating(false);
    setConfirmingDelete(false);
    setError(null);
    try {
      await fetchFresh(queryClient, readSkill(entry.id));
      // A slower response must not clobber a newer selection or a fresh draft.
      if (current !== selection.current) return;
      setOpenId(entry.id);
      setHistoryOpen(false);
      draft.discard();
    } catch {
      if (current !== selection.current) return;
      setError(t`Could not load skill`);
    }
  }

  async function closeHistory() {
    setHistoryOpen(false);
    setBusy(true);
    setError(null);
    const { isError } = await skillQuery.refetch();
    // Without unsaved text to keep, do not leave text that may be out of date open for editing.
    if (isError && !draft.touched) {
      setError(t`Could not load skill`);
      setOpenId(null);
    }
    setBusy(false);
  }

  function settle(choose: () => void) {
    setError(null);
    choose();
  }

  async function save() {
    if (busy || !draft.text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (creating) {
        await rpc.agentSkills.create({
          content: draft.text,
          ...(forOrganization ? { organization: true } : {}),
        });
      } else if (open) {
        // The newer text it reads after a refusal also shows what to settle.
        await saveDraft(
          draft.startedFrom,
          () =>
            rpc.agentSkills.update({
              skillId: open.id,
              content: draft.text,
              expectedContent: draft.startedFrom,
            }),
          async () => (await skillQuery.refetch()).data?.content,
        );
      }
      setOpenId(null);
      setCreating(false);
      setConfirmingDelete(false);
      try {
        await refresh();
      } catch {
        setError(t`Could not load`);
      }
    } catch (err) {
      setError(errorText(err, t`Could not save skill`));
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
      if (openId === skillId) {
        setOpenId(null);
        setConfirmingDelete(false);
      }
      try {
        await refresh();
      } catch {
        setError(t`Could not load`);
      }
    } catch (err) {
      setError(errorText(err, t`Could not delete skill`));
    } finally {
      setBusy(false);
    }
  }

  const editorOpen = creating || open;
  if (open && historyOpen)
    return <SkillHistory key={open.id} skillId={open.id} onBack={() => void closeHistory()} />;
  return (
    <div data-testid="bot-knowledge-skills">
      {error ? <div className="px-2.5 pb-2 text-body-sm text-destructive">{error}</div> : null}
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {!loading && skills.length === 0 && !hasExternalSkills && !editorOpen && !error ? (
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
              <span
                className="mt-0.5 block w-fit max-w-full truncate text-body-sm text-muted-foreground"
                dir="auto"
              >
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
                        setOpenId(null);
                        return;
                      }
                      await skillQuery.refetch();
                    }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
          <Textarea
            aria-label="SKILL.md"
            disabled={busy}
            value={draft.text}
            onChange={(event) => draft.type(event.target.value)}
            rows={Math.min(20, Math.max(8, draft.text.split("\n").length + 1))}
            readOnly={Boolean(open?.readOnly)}
            className={fieldClass}
            dir="auto"
          />
          {conflict ? (
            <Notice tone="warning" className="mt-2">
              <div className="space-y-2">
                <span>
                  <Trans>This skill has a newer version. Saving your text replaces it.</Trans>
                </span>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    size="xs"
                    type="button"
                    onClick={() => settle(draft.keep)}
                  >
                    <Trans>Keep my text</Trans>
                  </Button>
                  <Button
                    variant="outline"
                    size="xs"
                    type="button"
                    onClick={() => settle(draft.discard)}
                  >
                    <Trans>Use newer version</Trans>
                  </Button>
                </div>
              </div>
            </Notice>
          ) : null}
          {open && !open.readOnly ? (
            <Button
              variant="text"
              size="sm"
              type="button"
              className="mt-2 max-w-full px-0"
              disabled={busy}
              onClick={() => setHistoryOpen(true)}
            >
              <span className="truncate">
                {editor ? <Trans>Edited by {editor}</Trans> : <Trans>See edit history</Trans>}
              </span>
              <ChevronRight className="rtl:rotate-180" />
            </Button>
          ) : null}
          <FormActions
            className="mt-3"
            destructive={
              open && (!open.readOnly || open.source === "builtin") ? (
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
                    open.source === "builtin" ? (
                      <Trans>Confirm removal</Trans>
                    ) : reachesOtherSpaces(open.availability, spaceCount) ? (
                      <Trans>Remove from every space?</Trans>
                    ) : (
                      <Trans>Confirm delete</Trans>
                    )
                  ) : open.source === "builtin" ? (
                    <Trans>Remove</Trans>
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
                setOpenId(null);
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
                disabled={busy || conflict || !draft.text.trim() || (!creating && !draft.touched)}
                onClick={() => void save()}
              >
                <Trans>Save</Trans>
              </Button>
            ) : null}
          </FormActions>
        </div>
      ) : hideCreateButton ? null : (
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
            setOpenId(null);
            setForOrganization(false);
            setCreating(true);
            setConfirmingDelete(false);
            draft.discard();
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
