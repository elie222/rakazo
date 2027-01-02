import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import type {
  ComposerMention,
  ComposerMentionBinding,
  ComposerMentionQuery,
  ComposerMentionRange,
  SlashActionId,
} from "@rakazo/core";
import {
  bindComposerMention,
  clampMentionHighlightIndex,
  composerMentionQuery,
  composerSlashOptions,
  composerSlashQuery,
  filterComposerMentionTargets,
  mentionChipKey,
  removeComposerSlashQuery,
} from "@rakazo/core";
import type { RefObject } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  readDraftSkills,
  subscribeDraftSkills,
  writeDraftSkills,
} from "../../../lib/composer/composer-draft";
import { slashActionLabel } from "./composer-mentions";

type Composition = { text: string; bindings: ComposerMentionBinding[] };

const noSkills: AgentSkillCatalogEntry[] = [];

/**
 * What typing `@` or `/` opens in the composer: the mention list, the slash list of skills and
 * actions, and the skills slash picks attach to the message.
 */
export function useComposerTriggers({
  draftKey,
  draft,
  mentionBindings,
  selectedMentions,
  mentionTargets,
  agentSkills,
  getField,
  pendingCaret,
  markEdited,
  commitComposition,
  onMentionOpen,
  onSlashOpen,
  onSlashAction,
  hiddenSlashActions,
}: {
  draftKey: string;
  draft: string;
  mentionBindings: ComposerMentionBinding[];
  selectedMentions: ComposerMention[];
  mentionTargets?: ComposerMention[];
  agentSkills?: AgentSkillCatalogEntry[];
  /** Read when a mention is picked, for the caret it completes at. */
  getField: () => HTMLTextAreaElement | null;
  pendingCaret: RefObject<ComposerMentionRange | null>;
  markEdited: () => void;
  commitComposition: (next: Composition) => void;
  onMentionOpen?: () => void;
  onSlashOpen?: () => void;
  onSlashAction?: (action: SlashActionId) => void;
  /** Actions the open chat does not support. */
  hiddenSlashActions?: readonly SlashActionId[];
}) {
  const [mentionQuery, setMentionQuery] = useState<string | null>(
    () =>
      composerMentionQuery(draft, draft.length, draft.length, mentionTargets, mentionBindings)
        ?.query ?? null,
  );
  const [mentionHighlightKey, setMentionHighlightKey] = useState<string | null>(null);
  // The range is kept, so a pick edits the query that opened the menu wherever the caret is now.
  const [slashQuery, setSlashQuery] = useState<ComposerMentionQuery | null>(() =>
    composerSlashQuery(draft, draft.length, draft.length, mentionBindings),
  );
  const [selectedSkills, setSelectedSkills] = useState(() => readDraftSkills(draftKey) ?? noSkills);
  // A send accepted after its chat was left drops the chips of the composer reopened there.
  useEffect(
    () =>
      subscribeDraftSkills(draftKey, () =>
        setSelectedSkills(readDraftSkills(draftKey) ?? noSkills),
      ),
    [draftKey],
  );
  const mentionListboxId = useId();
  const slashListboxId = useId();

  const knownMentions = useMemo(
    () =>
      selectedMentions.length
        ? [...(mentionTargets ?? []), ...selectedMentions]
        : (mentionTargets ?? []),
    [mentionTargets, selectedMentions],
  );

  const mentionOpenedRef = useRef(false);
  const onMentionOpenRef = useRef(onMentionOpen);
  onMentionOpenRef.current = onMentionOpen;

  function notifyMentionOpen() {
    if (mentionOpenedRef.current) return;
    mentionOpenedRef.current = true;
    onMentionOpenRef.current?.();
  }

  useEffect(() => {
    if (mentionQuery !== null) notifyMentionOpen();
  }, [mentionQuery]);

  function updatePickers(
    value: string,
    caret: number,
    end: number,
    bindings: ComposerMentionBinding[],
  ) {
    const nextMention =
      composerMentionQuery(value, caret, end, knownMentions, bindings)?.query ?? null;
    if (nextMention !== null) notifyMentionOpen();
    setMentionQuery(nextMention);
    updateSlashQuery(value, caret, end, bindings);
  }

  const slashLoadedRef = useRef(Boolean(agentSkills?.length));
  if (agentSkills?.length) slashLoadedRef.current = true;

  function updateSlashQuery(
    value: string,
    start: number,
    end: number,
    bindings: typeof mentionBindings,
  ) {
    const next = composerSlashQuery(value, start, end, bindings);
    // Load skills once on the first slash trigger (including mid-message); after that, only a
    // menu opened at the start refreshes skills so a path typed mid-sentence never refetches.
    if (next && !slashQuery && !slashLoadedRef.current) {
      slashLoadedRef.current = true;
      onSlashOpen?.();
    } else if (next?.start === 0 && slashQuery?.start !== 0) {
      onSlashOpen?.();
    }
    setSlashQuery(next);
  }

  function insertMention(mention: ComposerMention) {
    const field = getField();
    if (!field) return;
    const query = composerMentionQuery(
      draft,
      field.selectionStart,
      field.selectionEnd,
      knownMentions,
      mentionBindings,
    );
    if (!query || query.query !== mentionQuery) return;
    markEdited();
    const completion = bindComposerMention(draft, query, mention, mentionBindings);
    commitComposition({ text: completion.text, bindings: completion.bindings });
    setMentionQuery(null);
    setMentionHighlightKey(null);
    // Restore after React has committed the new controlled value.
    pendingCaret.current = { start: completion.caret, end: completion.caret };
  }

  /** Takes the `/query` out of the draft, keeping the words and mentions around it. */
  function removeSlashQuery(): boolean {
    if (!slashQuery) return false;
    markEdited();
    const removed = removeComposerSlashQuery(draft, slashQuery, mentionBindings);
    commitComposition({ text: removed.text, bindings: removed.bindings });
    setSlashQuery(null);
    pendingCaret.current = { start: removed.caret, end: removed.caret };
    return true;
  }

  /** Saves the chips with the chat's words. A send only empties the field until it is accepted. */
  function keepSkills(skills: AgentSkillCatalogEntry[]) {
    setSelectedSkills(skills);
    writeDraftSkills(draftKey, skills);
  }

  /** Takes the chips an accepted send carried out of the chat, leaving any picked since. */
  function forgetSentSkills(sent: AgentSkillCatalogEntry[]) {
    const kept = readDraftSkills(draftKey);
    if (kept)
      writeDraftSkills(
        draftKey,
        kept.filter((skill) => !sent.includes(skill)),
      );
  }

  function insertSkill(skill: AgentSkillCatalogEntry) {
    // A copy, so the same skill picked again is told apart from the one a send carried.
    if (removeSlashQuery()) keepSkills([...selectedSkills, { ...skill }]);
  }

  function runSlashAction(action: SlashActionId) {
    if (removeSlashQuery()) onSlashAction?.(action);
  }

  /** Removes one skill, or the last one picked when none is named. */
  function removeSkill(skill = selectedSkills.at(-1)) {
    markEdited();
    keepSkills(selectedSkills.filter((selected) => selected.id !== skill?.id));
  }

  const mentionOptions = useMemo(() => {
    if (mentionQuery === null || !mentionTargets?.length) return [];
    // Same matching as the mobile picker, so `everyone` also answers to @all and @所有人.
    return filterComposerMentionTargets(mentionTargets, mentionQuery);
  }, [mentionQuery, mentionTargets]);

  useEffect(() => {
    setMentionHighlightKey(null);
  }, [mentionQuery]);

  const activeMentionIndex = clampMentionHighlightIndex(
    mentionOptions.findIndex((mention) => mentionChipKey(mention) === mentionHighlightKey),
    mentionOptions.length,
  );
  const mentionPickerOpen = mentionOptions.length > 0;
  const activeMentionOptionId = mentionPickerOpen
    ? `${mentionListboxId}-option-${activeMentionIndex}`
    : undefined;

  const { skills: slashSkillOptions, actions: slashActionOptions } = useMemo(
    () =>
      slashQuery === null
        ? { skills: [], actions: [] }
        : composerSlashOptions(
            slashQuery,
            agentSkills ?? [],
            (action) => slashActionLabel(action.id),
            selectedSkills,
            hiddenSlashActions,
          ),
    [agentSkills, selectedSkills, hiddenSlashActions, slashQuery],
  );

  const showSlashPicker =
    slashQuery !== null &&
    mentionQuery === null &&
    (slashSkillOptions.length > 0 || slashActionOptions.length > 0);
  const slashOptionKeys = showSlashPicker
    ? [
        ...slashSkillOptions.map((skill) => `skill:${skill.id}`),
        ...slashActionOptions.map((action) => `action:${action.id}`),
      ]
    : [];
  const [slashHighlightKey, setSlashHighlightKey] = useState<string | null>(null);
  useEffect(() => setSlashHighlightKey(null), [slashQuery?.start, slashQuery?.query]);
  const activeSlashIndex = clampMentionHighlightIndex(
    slashOptionKeys.indexOf(slashHighlightKey ?? ""),
    slashOptionKeys.length,
  );
  const activeOptionId = mentionPickerOpen
    ? activeMentionOptionId
    : showSlashPicker
      ? `${slashListboxId}-option-${activeSlashIndex}`
      : undefined;

  function pickSlashOption(index: number) {
    const skill = slashSkillOptions[index];
    const action = slashActionOptions[index - slashSkillOptions.length];
    if (skill) insertSkill(skill);
    else if (action) runSlashAction(action.id);
  }

  return {
    knownMentions,
    setMentionQuery,
    setMentionHighlightKey,
    setSlashQuery,
    selectedSkills,
    setSelectedSkills,
    keepSkills,
    forgetSentSkills,
    updatePickers,
    updateSlashQuery,
    insertMention,
    insertSkill,
    runSlashAction,
    removeSkill,
    mentionListboxId,
    slashListboxId,
    mentionOptions,
    activeMentionIndex,
    mentionPickerOpen,
    activeMentionOptionId,
    slashSkillOptions,
    slashActionOptions,
    showSlashPicker,
    slashOptionKeys,
    setSlashHighlightKey,
    activeSlashIndex,
    activeOptionId,
    pickSlashOption,
  };
}
