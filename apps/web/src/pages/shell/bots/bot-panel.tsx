import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Bot,
  BotAvatarSet,
  ComputerMode,
  ModelCatalogEntry,
  ThinkingLevel,
} from "@rakazo/contracts";
import { BOT_NAME_MAX_LENGTH, isBuiltinToolName, resolveBotAvatarSet } from "@rakazo/contracts";
import { botModelState, modelOptionKey } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  SectionHeading,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, MoreHorizontal, Plus, X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Suspense, useEffect, useId, useRef, useState } from "react";
import { BotEmailAddressField } from "../../../components/BotEmailAddressField";
import { ComputerHomeVersions } from "../../../components/computers/ComputerHomeVersions";
import { ErrorBoundary, SectionLoadFailed } from "../../../components/ErrorBoundary";
import { PagesList } from "../../../components/pages/PagesList";
import { botProfilePatch } from "../../../lib/bots/bot-profile-patch";
import { lazyComponent } from "../../../lib/platform/preload-recovery";
import { useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import { ROUTINE_PREVIEW_COUNT, RoutineList } from "../../routines/RoutineList";
import { AvatarStudioPopover } from "./avatar-studio-popover";
import type { BotDraft, BotFieldValues, DraftField } from "./bot-panel-draft";
import {
  advancedFields,
  botDraft,
  botFieldValues,
  draftFields,
  sameStringList,
  savedAfter,
  settleSent,
  zeroRevisions,
} from "./bot-panel-draft";
import {
  DescriptionGroup,
  ModelRow,
  PanelSection,
  SettingsCard,
  SwitchRow,
  ToolsGroup,
  VoiceRow,
} from "./bot-settings-sections";
import { InstructionSettings } from "./instruction-settings";

const ScratchpadSection = lazyComponent(() =>
  import("../../space/ScratchpadSection").then((module) => module.ScratchpadSection),
);

const KnowledgeSection = lazyComponent(() =>
  import("../../space/KnowledgeSection").then((module) => module.KnowledgeSection),
);

/** The panel itself, or one of its whole lists. */
export type BotPanelView = "settings" | "routines" | "pages";

/**
 * A bot's panel: its profile, then its computer, routines and pages, then its settings, with the
 * rarely changed ones folded away.
 */
export function BotSettings({
  bot,
  view = "settings",
  onViewChange,
  onClose,
  computer,
  routines,
  onSave,
  onExport,
  onClear,
  focusModel = 0,
}: {
  bot: Bot;
  view?: BotPanelView;
  onViewChange?: (view: BotPanelView) => void;
  onClose?: () => void;
  computer?: ReactNode;
  routines?: Omit<ComponentProps<typeof RoutineList>, "preview">;
  focusModel?: number;
  onSave: (patch: {
    name?: string;
    description?: string;
    instructions?: string;
    color?: string;
    avatarSet?: BotAvatarSet;
    notifyOnFinish?: boolean;
    computerMode?: ComputerMode;
    autoSpeak?: boolean;
    fleetManagement?: boolean;
    crossSpaceCommunication?: boolean;
    dailyCheckIns?: boolean;
    voiceId?: string | null;
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: ThinkingLevel | null;
    disabledBuiltinTools?: string[];
  }) => Promise<void>;
  onExport: () => Promise<void>;
  onClear: () => void;
}) {
  const { t } = useLingui();
  const ids = useId();
  const modelRef = useRef<HTMLDivElement>(null);
  // A model deep link opens Settings, then focuses the model once Settings is shown: a control
  // inside a hidden section cannot take focus.
  const modelFocusPending = useRef(false);
  useEffect(() => {
    if (focusModel && view === "settings") {
      modelFocusPending.current = true;
      setSettingsOpen(true);
    }
  }, [view, focusModel]);
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState(bot.description);
  const [color, setColor] = useState(bot.color);
  const [avatarSet, setAvatarSet] = useState(() => resolveBotAvatarSet(bot.avatarSet));
  const [notifyOnFinish, setNotifyOnFinish] = useState(bot.notifyOnFinish ?? true);
  const [computerMode, setComputerMode] = useState(bot.computerMode);
  const [autoSpeak, setAutoSpeak] = useState(bot.autoSpeak);
  const [crossSpaceCommunication, setCrossSpaceCommunication] = useState(
    bot.crossSpaceCommunication ?? true,
  );
  useEffect(
    () => setCrossSpaceCommunication(bot.crossSpaceCommunication ?? true),
    [bot.crossSpaceCommunication],
  );
  const [dailyCheckIns, setDailyCheckIns] = useState(bot.dailyCheckIns ?? true);
  useEffect(() => setDailyCheckIns(bot.dailyCheckIns ?? true), [bot.dailyCheckIns]);
  const [fleetManagement, setFleetManagement] = useState(bot.fleetManagement);
  useEffect(() => setFleetManagement(bot.fleetManagement), [bot.fleetManagement]);
  // A setting this panel no longer offers still shows while the bot has it changed from the
  // default, so it can be put back. Decided once, so the row stays to undo a change.
  const changedNow = {
    readAloud: bot.autoSpeak || Boolean(bot.voiceId),
    dailyCheckIns: bot.dailyCheckIns === false,
    crossSpaceCommunication: bot.crossSpaceCommunication === false,
    fleetManagement: !bot.fleetManagement,
    tools: (bot.disabledBuiltinTools ?? []).length > 0,
  };
  // Once shown, a row stays, so newer bot data can reveal one but never hide one mid-edit.
  const [changedBefore, setChangedBefore] = useState(changedNow);
  const changed = {
    readAloud: changedBefore.readAloud || changedNow.readAloud,
    dailyCheckIns: changedBefore.dailyCheckIns || changedNow.dailyCheckIns,
    crossSpaceCommunication:
      changedBefore.crossSpaceCommunication || changedNow.crossSpaceCommunication,
    fleetManagement: changedBefore.fleetManagement || changedNow.fleetManagement,
    tools: changedBefore.tools || changedNow.tools,
  };
  if (
    Object.entries(changed).some(([key, on]) => on !== changedBefore[key as keyof typeof changed])
  )
    setChangedBefore(changed);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => {
    if (!settingsOpen || !modelFocusPending.current) return;
    modelFocusPending.current = false;
    modelRef.current?.scrollIntoView?.({ block: "nearest" });
    modelRef.current?.querySelector<HTMLElement>('[id$="-model"]')?.focus();
  }, [settingsOpen, view, focusModel]);
  const [claimingEmail, setClaimingEmail] = useState(false);
  const [voiceId, setVoiceId] = useState(bot.voiceId ?? "");
  const [modelKey, setModelKey] = useState(
    bot.modelProvider && bot.modelId ? modelOptionKey(bot.modelProvider, bot.modelId) : "",
  );
  const [thinkingLevel, setThinkingLevel] = useState(bot.thinkingLevel ?? "");
  // Drafts live in a ref beside the state that renders them: a queued save
  // reads the latest edit and reconciled values before React repaints them.
  const nextRevRef = useRef(0);
  const draftRef = useRef(botDraft(botFieldValues(bot)));
  // The newest draft revision of each field that no local edit has left behind:
  // a value the server sent, one a save confirmed, or the untouched start. A
  // field whose revision sits past it holds an edit no save has settled yet.
  const confirmedRevRef = useRef(zeroRevisions());
  // The newest revision of each field a queued save already carries.
  const scheduledRevRef = useRef(zeroRevisions());
  // The values the server last confirmed. A newer bot copy replaces the whole
  // baseline; a settled save advances the fields it sent.
  const baselineRef = useRef(botFieldValues(bot));
  const draftSetters: { [K in DraftField]: (value: BotFieldValues[K]) => void } = {
    name: setName,
    description: setDescription,
    color: setColor,
    avatarSet: setAvatarSet,
    notifyOnFinish: setNotifyOnFinish,
    modelKey: setModelKey,
    thinkingLevel: setThinkingLevel,
    computerMode: setComputerMode,
    autoSpeak: setAutoSpeak,
    voiceId: setVoiceId,
  };
  /** Records a field's next value; restating the held value is not an edit. */
  function writeDraft<K extends DraftField>(field: K, value: BotFieldValues[K]) {
    if (draftRef.current[field].value === value) return;
    nextRevRef.current += 1;
    draftRef.current[field] = { value, rev: nextRevRef.current } as BotDraft[K];
    draftSetters[field](value);
  }
  /** Records a deliberate pick of the draft's own value, still counting as an edit. */
  function writeChosenDraft<K extends DraftField>(field: K, value: BotFieldValues[K]) {
    nextRevRef.current += 1;
    draftRef.current[field] = { value, rev: nextRevRef.current } as BotDraft[K];
    draftSetters[field](value);
  }
  /**
   * Records a value the server already holds (a copy's, a settled save's, a
   * refusal's rollback) and keeps its revision confirmed, so later copies can
   * still follow the field.
   */
  function writeConfirmedDraft<K extends DraftField>(field: K, value: BotFieldValues[K]) {
    writeDraft(field, value);
    confirmedRevRef.current[field] = draftRef.current[field].rev;
  }
  const [disabledBuiltinTools, setDisabledBuiltinTools] = useState<string[]>(
    bot.disabledBuiltinTools ?? [],
  );
  // The list on screen is updated before the save returns. This stays on the
  // last list the server accepted so a rejection can undo that preview.
  const persistedDisabledToolsRef = useRef(disabledBuiltinTools);
  const serverDisabledToolsRef = useRef(disabledBuiltinTools);
  const pendingSavesRef = useRef(0);
  useEffect(() => {
    const next = bot.disabledBuiltinTools ?? [];
    if (serverDisabledToolsRef.current === next) return;
    serverDisabledToolsRef.current = next;
    persistedDisabledToolsRef.current = next;
    if (pendingSavesRef.current === 0) setDisabledBuiltinTools(next);
  }, [bot.disabledBuiltinTools]);
  // Shared with the model and voice settings, so a revisit paints at once and refreshes behind.
  const queries = useSpaceQueries();
  const refresh = { refetchOnMount: "always" } as const;
  const voices = useQuery({ ...queries.voice.voices.queryOptions({ input: {} }), ...refresh }).data;
  const credentialsQuery = useQuery({ ...queries.models.credentials.queryOptions(), ...refresh });
  const catalogQuery = useQuery({ ...queries.models.list.queryOptions(), ...refresh });
  const meQuery = useQuery({ ...queries.me.queryOptions(), ...refresh });
  const credentials = credentialsQuery.data ?? NO_CREDENTIALS;
  const catalog = catalogQuery.data ?? NO_CATALOG;
  const me = meQuery.data ?? null;
  // A failed catalog load must not clear an existing thinkingLevel override on save.
  const modelMetaReady =
    credentialsQuery.data !== undefined &&
    catalogQuery.data !== undefined &&
    meQuery.data !== undefined;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveQueueRef = useRef(Promise.resolve());
  const executeSaveRef = useRef<
    (
      patchOverrides?: {
        name?: string;
        description?: string;
        color?: string;
        avatarSet?: BotAvatarSet;
        notifyOnFinish?: boolean;
        fleetManagement?: boolean;
        crossSpaceCommunication?: boolean;
        dailyCheckIns?: boolean;
        disabledBuiltinTools?: string[];
        baseDisabledBuiltinTools?: string[];
      },
      revisions?: { name?: number; color?: number; avatarSet?: number; notifyOnFinish?: number },
    ) => Promise<void>
  >(async () => undefined);
  // The panel can open on a cached bot. When a newer copy arrives, every field
  // without a pending local edit follows it, so a later save does not send the
  // replaced values back over it. An edit still waiting for its save keeps the
  // field, even when it happens to hold the older value: a reset picked by hand
  // must not look like an untouched field. A copy that is not newer (a roster
  // read from before a save) is ignored.
  const shownBotRef = useRef(bot);
  function reconcileBot(next: Bot) {
    if (!savedAfter(next, shownBotRef.current)) return;
    const latest = botFieldValues(next);
    shownBotRef.current = next;
    for (const field of draftFields) {
      if (draftRef.current[field].rev > confirmedRevRef.current[field]) continue;
      writeConfirmedDraft(field, latest[field]);
    }
    baselineRef.current = latest;
  }
  // Runs from this effect and again just before a save builds its patch,
  // whichever notices the newer copy first.
  useEffect(() => {
    reconcileBot(bot);
  }, [bot]);

  const {
    selectedModel,
    shownKey,
    choices: modelChoices,
    thinkingLevels: thinkingOptions,
    defaultThinkingLevel,
    savedModelKey,
    savedThinkingLevel,
  } = botModelState({
    credentials,
    catalog: catalog.map(localizeModelEntry),
    me,
    modelKey,
  });

  async function executeSave(
    patchOverrides?: {
      name?: string;
      description?: string;
      color?: string;
      avatarSet?: BotAvatarSet;
      notifyOnFinish?: boolean;
      fleetManagement?: boolean;
      crossSpaceCommunication?: boolean;
      dailyCheckIns?: boolean;
      disabledBuiltinTools?: string[];
      baseDisabledBuiltinTools?: string[];
    },
    revisions?: { name?: number; color?: number; avatarSet?: number; notifyOnFinish?: number },
  ) {
    // The edit generation each submitted field had at submit time, so the
    // settled save reconciles only fields the user has not edited again since.
    const sentRevisions: Partial<Record<DraftField, number>> = {};
    const scheduled = scheduledRevRef.current;
    try {
      setSaving(true);
      setError(null);
      if (patchOverrides?.crossSpaceCommunication !== undefined) {
        await onSave({ crossSpaceCommunication: patchOverrides.crossSpaceCommunication });
        return;
      }
      if (patchOverrides?.dailyCheckIns !== undefined) {
        await onSave({ dailyCheckIns: patchOverrides.dailyCheckIns });
        return;
      }
      if (patchOverrides?.fleetManagement !== undefined) {
        await onSave({ fleetManagement: patchOverrides.fleetManagement });
        return;
      }
      // Adopt a newer copy React has not reconciled yet, then read the draft
      // and the baseline synchronously: a queued save builds its patch from
      // settled values even before the next render paints them.
      reconcileBot(bot);
      const drafts = draftRef.current;
      const baseline = baselineRef.current;
      // The copy this save started from: whether a newer one lands while it runs
      // decides how the settled save meets it.
      const startShown = shownBotRef.current;
      const selected = selectedModel;
      const nextName = (
        patchOverrides?.name !== undefined ? patchOverrides.name : drafts.name.value
      ).trim();
      const nextDescription = (
        patchOverrides?.description !== undefined
          ? patchOverrides.description
          : drafts.description.value
      ).trim();
      const nextColor =
        patchOverrides?.color !== undefined ? patchOverrides.color : drafts.color.value;
      const nextAvatarSet = patchOverrides?.avatarSet ?? drafts.avatarSet.value;
      const nextNotify =
        patchOverrides?.notifyOnFinish !== undefined
          ? patchOverrides.notifyOnFinish
          : drafts.notifyOnFinish.value;
      // A rename queued behind this save keeps the field until its own save runs.
      const nameRev = revisions?.name ?? drafts.name.rev;
      if (nextName && drafts.name.rev === nameRev) {
        setName(nextName);
        drafts.name.value = nextName;
      }
      setDescription(nextDescription);
      drafts.description.value = nextDescription;
      // The values the panel last got from the server, so a save carries a field only when it
      // moved: resending the rest could put a stale copy over a setting another window saved.
      const modelChanged = drafts.modelKey.value !== baseline.modelKey;
      const thinkingChanged = drafts.thinkingLevel.value !== baseline.thinkingLevel;
      const patch = {
        ...(nextName && nextName !== baseline.name.trim() ? { name: nextName } : {}),
        // Keep untouched profile fields off the wire.
        ...botProfilePatch(baseline.description, nextDescription),
        // Unchanged color stays off the wire so a legacy named value cannot fail a name save.
        ...(nextColor !== baseline.color ? { color: nextColor } : {}),
        ...(patchOverrides?.avatarSet !== undefined || nextAvatarSet !== baseline.avatarSet
          ? { avatarSet: nextAvatarSet }
          : {}),
        ...(nextNotify !== baseline.notifyOnFinish ? { notifyOnFinish: nextNotify } : {}),
        // Provider and id travel together (the contract rejects half a pair), so they share the
        // model-key test; a pick of the Space default carries null for both.
        ...(modelChanged
          ? { modelProvider: selected?.provider ?? null, modelId: selected?.modelId ?? null }
          : {}),
        // A model change always carries the level this panel holds for the new
        // model, even when it did not move: a level left unsent would let the
        // old model's stored override follow it onto the new one. It travels on
        // a level change too once the catalog names the levels; while that
        // request still runs, a model pick resets the stored level instead of
        // leaving the old model's override in place.
        ...(modelChanged || (modelMetaReady && thinkingChanged)
          ? {
              thinkingLevel: thinkingOptions.length
                ? ((drafts.thinkingLevel.value || null) as ThinkingLevel | null)
                : null,
            }
          : {}),
        ...(drafts.computerMode.value !== baseline.computerMode
          ? { computerMode: drafts.computerMode.value }
          : {}),
        ...(drafts.autoSpeak.value !== baseline.autoSpeak
          ? { autoSpeak: drafts.autoSpeak.value }
          : {}),
        ...(drafts.voiceId.value !== baseline.voiceId
          ? { voiceId: drafts.voiceId.value || null }
          : {}),
      };
      // A level the picked model cannot represent is saved as none; the draft
      // drops it too, so it agrees with what the server is about to hold. This
      // save already sends the clamped revision, so it must not queue again.
      if (patch.thinkingLevel === null && drafts.thinkingLevel.value !== "") {
        writeDraft("thinkingLevel", "");
        scheduled.thinkingLevel = Math.max(scheduled.thinkingLevel, drafts.thinkingLevel.rev);
      }
      // What this save submits, in the shapes the panel holds, read while the
      // patch is built: override fields come from the override, the rest the
      // same draft reads that built the patch. The settled save advances the
      // baseline to what was sent, never to what a later edit queued behind it.
      const sentValues: BotFieldValues = {
        name: nextName,
        description: patch.description ?? nextDescription,
        color: nextColor,
        avatarSet: nextAvatarSet,
        notifyOnFinish: nextNotify,
        modelKey: drafts.modelKey.value,
        thinkingLevel: patch.thinkingLevel ?? drafts.thinkingLevel.value,
        computerMode: drafts.computerMode.value,
        autoSpeak: drafts.autoSpeak.value,
        voiceId: drafts.voiceId.value,
      };
      const submitted = (field: DraftField) =>
        field === "modelKey"
          ? patch.modelProvider !== undefined
          : patch[field as Exclude<DraftField, "modelKey">] !== undefined;
      // The edit generation each field's save answers for: an overridden
      // field's is fixed at enqueue time, so a toggle or a rename queued
      // behind this save keeps its own newer generation; the rest read the
      // patch's draft.
      const answerableRev = (field: DraftField) =>
        field === "name" || field === "color" || field === "avatarSet" || field === "notifyOnFinish"
          ? (revisions?.[field] ?? drafts[field].rev)
          : drafts[field].rev;
      const submittedFields: DraftField[] = [];
      for (const field of draftFields) {
        if (!submitted(field)) continue;
        submittedFields.push(field);
        sentRevisions[field] = answerableRev(field);
      }
      // Whether this save's value for a field already is what the server
      // holds, mirroring the patch's send conditions: name and description
      // compare trimmed, the rest as the panel holds them.
      const matchesBaseline = (field: DraftField) =>
        field === "name"
          ? sentValues.name === baseline.name.trim()
          : field === "description"
            ? sentValues.description === baseline.description.trim()
            : sentValues[field] === baseline[field];
      // A field the patch leaves off the wire because the value it would send already
      // equals the baseline is a finished no-op: an edit put back, or a field never
      // moved. Confirming its revision lets later copies follow the field again;
      // left unconfirmed, a restored draft would stay frozen while copies move on,
      // until the next save wrote it over them. An overridden field confirms the
      // generation fixed at enqueue time, never the live draft's, so a newer toggle
      // queued behind this save stays pending and a copy landing before its own save
      // cannot adopt itself over it. This runs before the request: no edit can have
      // moved a draft revision since the patch read them, and a copy landing mid-save
      // then meets a confirmed draft and is adopted instead of racing the next save.
      for (const field of draftFields) {
        if (submitted(field) || !matchesBaseline(field)) continue;
        confirmedRevRef.current[field] = Math.max(
          confirmedRevRef.current[field],
          answerableRev(field),
        );
      }
      if (Object.keys(patch).length === 0 && patchOverrides?.disabledBuiltinTools === undefined)
        return;
      const requestedTools = patchOverrides?.disabledBuiltinTools;
      const baseTools = patchOverrides?.baseDisabledBuiltinTools ?? [];
      // Preserve this edit's additions/removals against any refreshed server list.
      // Retry if a refresh arrives while the request is in flight.
      for (;;) {
        const serverTools = serverDisabledToolsRef.current;
        const nextTools =
          requestedTools === undefined
            ? undefined
            : [
                ...persistedDisabledToolsRef.current.filter(
                  (name) => !baseTools.includes(name) || requestedTools.includes(name),
                ),
                ...requestedTools.filter(
                  (name) =>
                    !baseTools.includes(name) && !persistedDisabledToolsRef.current.includes(name),
                ),
              ];
        // Unrelated saves omit the list, preserving changes from other sessions.
        await onSave({
          ...patch,
          ...(nextTools !== undefined ? { disabledBuiltinTools: nextTools } : {}),
        });
        if (nextTools === undefined) break;
        if (
          serverTools !== serverDisabledToolsRef.current &&
          !sameStringList(nextTools, serverDisabledToolsRef.current)
        )
          continue;
        persistedDisabledToolsRef.current = nextTools;
        break;
      }
      // The fields this save sent are confirmed now, whatever the outcome for
      // the copy the panel shows.
      for (const field of submittedFields)
        confirmedRevRef.current[field] = Math.max(
          confirmedRevRef.current[field],
          sentRevisions[field] ?? 0,
        );
      // When a newer bot arrived while this save ran, it already owns the
      // baseline: the settled save keeps it and only pulls the fields it sent
      // forward to it, and only where no newer edit is pending. An edited draft
      // waits for the queued save that carries it. Otherwise what this save
      // sent is what the server now holds, and it becomes the baseline for
      // those fields only, read from what was sent, never from the live draft,
      // which a pick made during the save may already have moved on.
      const latest = shownBotRef.current;
      if (latest !== startShown) {
        baselineRef.current = botFieldValues(latest);
        for (const field of submittedFields) {
          if (draftRef.current[field].rev <= confirmedRevRef.current[field])
            writeConfirmedDraft(field, baselineRef.current[field]);
        }
      } else {
        const settled = { ...baselineRef.current };
        for (const field of submittedFields) settleSent(settled, field, sentValues[field]);
        baselineRef.current = settled;
      }
    } catch (err) {
      // A refused save puts back what the server still holds, for every field
      // it sent that no newer edit has replaced since. The rolled-back revision
      // counts as confirmed again, so later copies can follow the field.
      const rollback = (field: DraftField) => {
        const sentRev = sentRevisions[field];
        if (sentRev === undefined || draftRef.current[field].rev > sentRev) return;
        writeConfirmedDraft(field, baselineRef.current[field]);
      };
      if (patchOverrides?.name !== undefined) rollback("name");
      if (patchOverrides?.color !== undefined) rollback("color");
      if (patchOverrides?.avatarSet !== undefined) rollback("avatarSet");
      if (patchOverrides?.notifyOnFinish !== undefined) rollback("notifyOnFinish");
      if (patchOverrides?.crossSpaceCommunication !== undefined)
        setCrossSpaceCommunication(!patchOverrides.crossSpaceCommunication);
      if (patchOverrides?.dailyCheckIns !== undefined)
        setDailyCheckIns(!patchOverrides.dailyCheckIns);
      if (patchOverrides?.fleetManagement !== undefined)
        setFleetManagement(!patchOverrides.fleetManagement);
      // A refused model, computer or voice change goes back to what the server still holds.
      if (!patchOverrides) for (const field of advancedFields) rollback(field);
      setError(errorText(err, t`Could not save`));
    } finally {
      pendingSavesRef.current -= 1;
      if (pendingSavesRef.current === 0) {
        setDisabledBuiltinTools([...persistedDisabledToolsRef.current]);
      }
      setSaving(pendingSavesRef.current > 0);
    }
  }
  executeSaveRef.current = executeSave;

  function disableBuiltinTool(raw: string) {
    const name = raw.trim();
    if (!name) return;
    if (!isBuiltinToolName(name)) return;
    setError(null);
    if (disabledBuiltinTools.includes(name)) return;
    const next = [...disabledBuiltinTools, name];
    setDisabledBuiltinTools(next);
    void enqueueSave({ disabledBuiltinTools: next });
  }

  function enqueueSave(patchOverrides?: {
    name?: string;
    description?: string;
    color?: string;
    avatarSet?: BotAvatarSet;
    notifyOnFinish?: boolean;
    fleetManagement?: boolean;
    crossSpaceCommunication?: boolean;
    dailyCheckIns?: boolean;
    disabledBuiltinTools?: string[];
  }) {
    // Serialize full-object auto-saves so an older in-flight request cannot
    // finish after a newer one; queued work reads the ref's latest values.
    pendingSavesRef.current += 1;
    // An overridden field's edit generation is fixed here, at enqueue time: a
    // second toggle or rename behind this save cannot undo the first on failure.
    const revisions = {
      ...(patchOverrides?.name !== undefined ? { name: draftRef.current.name.rev } : {}),
      ...(patchOverrides?.color !== undefined ? { color: draftRef.current.color.rev } : {}),
      ...(patchOverrides?.avatarSet !== undefined
        ? { avatarSet: draftRef.current.avatarSet.rev }
        : {}),
      ...(patchOverrides?.notifyOnFinish !== undefined
        ? { notifyOnFinish: draftRef.current.notifyOnFinish.rev }
        : {}),
    };
    const queuedPatch =
      patchOverrides?.disabledBuiltinTools === undefined
        ? patchOverrides
        : {
            ...patchOverrides,
            baseDisabledBuiltinTools: [...persistedDisabledToolsRef.current],
          };
    saveQueueRef.current = saveQueueRef.current
      .catch(() => undefined)
      .then(() => executeSaveRef.current(queuedPatch, revisions));
    return saveQueueRef.current;
  }

  // The model, thinking level, computer and voice save as soon as one of them
  // changes, and a level picked before the metadata lands waits for it.
  // Scheduling reads unconfirmed edit revisions, not values: an edit put back
  // while its save runs is still unsettled; only writeConfirmedDraft clears a
  // revision, and one a queued save carries never queues again.
  useEffect(() => {
    const draft = draftRef.current;
    const confirmed = confirmedRevRef.current;
    const scheduled = scheduledRevRef.current;
    const ready = (field: DraftField) => field !== "thinkingLevel" || modelMetaReady;
    const needsSave = (field: DraftField) =>
      ready(field) && draft[field].rev > confirmed[field] && draft[field].rev > scheduled[field];
    if (!advancedFields.some(needsSave)) return;
    for (const field of advancedFields)
      if (ready(field)) scheduled[field] = Math.max(scheduled[field], draft[field].rev);
    void enqueueSave();
  }, [modelKey, thinkingLevel, computerMode, autoSpeak, voiceId, modelMetaReady]);

  const email = useQuery(queries.bots.emailAddress.queryOptions({ input: { botId: bot.id } })).data;
  const routineCount = routines?.routines.length ?? 0;
  const headerButtons = (
    <Button variant="floating" size="icon" aria-label={t`Close panel`} onClick={onClose}>
      <X className="size-4.5" strokeWidth={1.75} />
    </Button>
  );

  return (
    <div data-testid="bot-settings">
      {view !== "settings" ? (
        <div className="mb-4 flex items-center justify-between">
          <Button
            variant="floating"
            size="icon"
            aria-label={t`Back`}
            onClick={() => onViewChange?.("settings")}
          >
            <ChevronLeft className="size-4.5 rtl:rotate-180" strokeWidth={1.75} />
          </Button>
          <div className="text-body-lg font-medium text-foreground">
            {view === "routines" ? <Trans>Routines</Trans> : <Trans>Pages</Trans>}
          </div>
          {headerButtons}
        </div>
      ) : null}
      {view === "routines" && routines ? <RoutineList {...routines} /> : null}
      {view === "pages" ? <PagesList botId={bot.id} /> : null}
      {/* Stays mounted so drafts and the open sections survive a visit to a whole list. */}
      <div hidden={view !== "settings"}>
        <div className="mb-4 flex items-center justify-end gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="floating" size="icon" aria-label={t`More actions`} />}
            >
              <MoreHorizontal className="size-4.5" strokeWidth={1.75} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {email && !email.address && !claimingEmail ? (
                <DropdownMenuItem onClick={() => setClaimingEmail(true)}>
                  <Trans>Get an email address</Trans>
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                onClick={() => {
                  setError(null);
                  onExport().catch((err: unknown) => setError(errorText(err)));
                }}
              >
                <Trans>Export</Trans>
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={onClear}>
                <Trans>Clear conversation</Trans>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {headerButtons}
        </div>
        <div
          data-testid="bot-profile-header"
          className="flex flex-col items-center pb-5 text-center"
        >
          <div className="flex justify-center pb-4">
            <AvatarStudioPopover
              value={color}
              identity={bot.id}
              status={bot.status}
              size={76}
              avatarSet={avatarSet}
              onChange={(newColor, nextAvatarSet) => {
                writeDraft("color", newColor);
                if (nextAvatarSet !== undefined) writeDraft("avatarSet", nextAvatarSet);
                void enqueueSave({
                  color: newColor,
                  ...(nextAvatarSet !== undefined ? { avatarSet: nextAvatarSet } : {}),
                });
              }}
            />
          </div>
          <InlineProfileField
            label={t`Name`}
            editLabel={t`Edit name`}
            value={name}
            maxLength={BOT_NAME_MAX_LENGTH}
            className="text-heading2 font-semibold"
            onCommit={(value) => {
              if (!value.trim()) return;
              writeDraft("name", value.trim());
              void enqueueSave({ name: value });
            }}
          />
          {email && (email.address || claimingEmail) ? (
            <div data-testid="bot-email" className="mt-2 w-full max-w-sm text-left">
              <BotEmailAddressField
                bot={{ id: bot.id, name }}
                domain={email.domain}
                address={email.address}
              />
            </div>
          ) : null}
        </div>
        <div className="space-y-6">
          {computer ? (
            <PanelSection label={<Trans>Computer</Trans>}>{computer}</PanelSection>
          ) : null}
          {routines ? (
            <PanelSection
              label={
                routineCount > ROUTINE_PREVIEW_COUNT ? (
                  <button
                    type="button"
                    onClick={() => onViewChange?.("routines")}
                    className="flex items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Trans>Routines</Trans>
                    <ChevronRight aria-hidden="true" className="size-3.5 rtl:rotate-180" />
                  </button>
                ) : (
                  <Trans>Routines</Trans>
                )
              }
              action={
                routineCount > 0 ? (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    data-testid="routine-create-button"
                    aria-label={t`Create routine`}
                    onClick={routines.onCreate}
                  >
                    <Plus className="size-4" />
                  </Button>
                ) : null
              }
            >
              <RoutineList {...routines} preview />
            </PanelSection>
          ) : null}
          <PagesList botId={bot.id} preview={{ onOpenAll: () => onViewChange?.("pages") }} />
        </div>
        <ErrorBoundary fallback={<SectionLoadFailed />}>
          <Suspense fallback={null}>
            <ScratchpadSection botId={bot.id} />
          </Suspense>
        </ErrorBoundary>
        <div className="mt-6" data-testid="bot-settings-advanced">
          <SectionHeading variant="label" className="flex min-h-6 items-center">
            <button
              type="button"
              aria-expanded={settingsOpen}
              aria-controls={`${ids}-settings`}
              onClick={() => setSettingsOpen((open) => !open)}
              className="-my-2 flex min-h-10 w-full items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Trans>Settings</Trans>
              <ChevronDown
                aria-hidden="true"
                className={`size-3.5 transition-transform ${settingsOpen ? "rotate-180" : ""}`}
              />
            </button>
          </SectionHeading>
          {/* Stays mounted so an instructions or description draft survives folding it away. */}
          <div id={`${ids}-settings`} hidden={!settingsOpen} className="space-y-6 pt-2">
            <SettingsCard>
              <ModelRow
                ids={ids}
                containerRef={modelRef}
                choices={modelChoices}
                value={shownKey}
                onModelChange={(key) => {
                  // Re-picking the shown model is not an edit. A new model
                  // starts without a stored level, and the reset stays an
                  // edit even when none was stored, so a copy cannot refill it.
                  if (draftRef.current.modelKey.value === savedModelKey(key)) return;
                  writeDraft("modelKey", savedModelKey(key));
                  writeChosenDraft("thinkingLevel", "");
                }}
                thinkingOptions={thinkingOptions}
                thinkingLevel={(thinkingLevel || defaultThinkingLevel) as ThinkingLevel}
                onThinkingLevelChange={(level) =>
                  writeDraft("thinkingLevel", savedThinkingLevel(level as ThinkingLevel) ?? "")
                }
              />
              <SwitchRow
                id={`${ids}-notify-finish`}
                label={<Trans>Notifications</Trans>}
                checked={notifyOnFinish}
                onChange={(checked) => {
                  writeDraft("notifyOnFinish", checked);
                  void enqueueSave({ notifyOnFinish: checked });
                }}
              />
              <SwitchRow
                id={`${ids}-own-computer`}
                label={<Trans>Own computer</Trans>}
                checked={computerMode === "dedicated"}
                disabled={saving}
                onChange={(checked) => writeDraft("computerMode", checked ? "dedicated" : "team")}
              />
              {/* Read only once the settings are open: listing versions reads object storage. */}
              {settingsOpen ? <ComputerHomeVersions botId={bot.id} /> : null}
              {changed.readAloud ? (
                <SwitchRow
                  id={`${ids}-auto-speak`}
                  label={<Trans>Read replies aloud</Trans>}
                  checked={autoSpeak}
                  onChange={(checked) => writeDraft("autoSpeak", checked)}
                />
              ) : null}
              {changed.readAloud && voices?.length ? (
                <VoiceRow
                  ids={ids}
                  voices={voices}
                  voiceId={voiceId}
                  onVoiceIdChange={(voiceId) => writeDraft("voiceId", voiceId)}
                />
              ) : null}
              {changed.dailyCheckIns ? (
                <SwitchRow
                  id={`${ids}-daily-check-ins`}
                  label={<Trans>Daily check-ins on unfinished work</Trans>}
                  checked={dailyCheckIns}
                  disabled={saving}
                  onChange={(checked) => {
                    setDailyCheckIns(checked);
                    void enqueueSave({ dailyCheckIns: checked });
                  }}
                />
              ) : null}
              {changed.crossSpaceCommunication ? (
                <SwitchRow
                  id={`${ids}-cross-space`}
                  label={<Trans>Allow cross-space bot communication</Trans>}
                  checked={crossSpaceCommunication}
                  disabled={saving}
                  onChange={(checked) => {
                    setCrossSpaceCommunication(checked);
                    void enqueueSave({ crossSpaceCommunication: checked });
                  }}
                />
              ) : null}
              {changed.fleetManagement ? (
                <SwitchRow
                  id={`${ids}-fleet-management`}
                  label={<Trans>Manage other bots</Trans>}
                  checked={fleetManagement}
                  disabled={saving}
                  onChange={(checked) => {
                    setFleetManagement(checked);
                    void enqueueSave({ fleetManagement: checked });
                  }}
                />
              ) : null}
            </SettingsCard>
            <InstructionSettings key={bot.id} bot={bot} />
            <ErrorBoundary fallback={<SectionLoadFailed />}>
              <Suspense fallback={null}>
                <KnowledgeSection botId={bot.id} />
              </Suspense>
            </ErrorBoundary>
            <DescriptionGroup
              ids={ids}
              description={description}
              onDescriptionChange={(value) => writeDraft("description", value)}
              onCommit={() => void enqueueSave()}
            />
            {changed.tools ? (
              <ToolsGroup
                ids={ids}
                disabledBuiltinTools={disabledBuiltinTools}
                onDisable={disableBuiltinTool}
                onEnable={(toolName) => {
                  const next = disabledBuiltinTools.filter((entry) => entry !== toolName);
                  setDisabledBuiltinTools(next);
                  void enqueueSave({ disabledBuiltinTools: next });
                }}
              />
            ) : null}
          </div>
        </div>
        {error ? <p className="mt-2 text-body-sm text-destructive">{error}</p> : null}
      </div>
    </div>
  );
}

const NO_CREDENTIALS: never[] = [];
const NO_CATALOG: ModelCatalogEntry[] = [];

function InlineProfileField({
  label,
  editLabel,
  value,
  maxLength,
  className,
  onCommit,
}: {
  label: string;
  editLabel: string;
  value: string;
  maxLength: number;
  className: string;
  onCommit: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const cancelled = useRef(false);
  function commit() {
    if (cancelled.current) return;
    setEditing(false);
    if (draft.trim() !== value.trim()) onCommit(draft);
  }
  return editing ? (
    <Input
      autoFocus
      aria-label={label}
      value={draft}
      maxLength={maxLength}
      className={`h-auto border-transparent bg-transparent p-0 text-center shadow-none ${className}`}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        }
        if (event.key === "Escape") {
          cancelled.current = true;
          setEditing(false);
        }
      }}
    />
  ) : (
    <button
      type="button"
      aria-label={editLabel}
      className={`min-w-0 max-w-full cursor-text break-words rounded px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring ${className}`}
      onClick={() => {
        cancelled.current = false;
        setDraft(value);
        setEditing(true);
      }}
    >
      {value}
    </button>
  );
}
