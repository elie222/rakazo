import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Bot,
  BotAvatarSet,
  ComputerMode,
  ConversationMode,
  ModelCatalogEntry,
  ReplyMode,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  BOT_NAME_MAX_LENGTH,
  botAllowsUserComputer,
  isBuiltinToolName,
  isUserComputerToolName,
  resolveBotAvatarSet,
  withBotUserComputer,
} from "@rakazo/contracts";
import { botModelKey, botModelState, composerDraftKey } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { routineModels } from "@rakazo/i18n/routine-model";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  SectionHeading,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, MoreHorizontal, Plus, X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { Suspense, useEffect, useId, useRef, useState } from "react";
import { BotEmailSettings } from "../../../components/BotEmailAddressField";
import { ComputerAwake } from "../../../components/computers/ComputerAwake";
import { ComputerHomeVersions } from "../../../components/computers/ComputerHomeVersions";
import { ComputerTimeLimit } from "../../../components/computers/ComputerTimeLimit";
import { ErrorBoundary, lazyOverlay, SectionLoadFailed } from "../../../components/ErrorBoundary";
import { PagesList } from "../../../components/pages/PagesList";
import { botProfilePatch } from "../../../lib/bots/bot-profile-patch";
import { offerComposerText } from "../../../lib/composer/composer-draft";
import { lazyComponent } from "../../../lib/platform/preload-recovery";
import { useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import { useMemberLimits } from "../../../lib/spaces/space-policy";
import { ROUTINE_PREVIEW_COUNT, RoutineList } from "../../routines/RoutineList";
import { PanelHeader } from "../panel-header";
import { AvatarStudioPopover } from "./avatar-studio-popover";
import { BotAccessSection } from "./bot-access-section";
import {
  ConversationModeRow,
  DescriptionGroup,
  ModelRow,
  PanelSection,
  PermissionsGroup,
  SettingsCard,
  SwitchRow,
  ToolsGroup,
  VoiceRow,
} from "./bot-settings-sections";
import { BotSkillsRow } from "./bot-skills-row";
import { BrowserRoutingSetting } from "./browser-routing-setting";
import { InlineProfileField } from "./inline-profile-field";
import { InstructionSettings } from "./instruction-settings";
import { MeetingSpeechSettings } from "./meeting-speech-settings";
import { MemorySuggestionsSection } from "./memory-suggestions-section";
import { useMemberNotify } from "./use-member-notify";

const ScratchpadSection = lazyComponent(() =>
  import("../../space/ScratchpadSection").then((module) => module.ScratchpadSection),
);

const KnowledgeSection = lazyComponent(() =>
  import("../../space/KnowledgeSection").then((module) => module.KnowledgeSection),
);
const ShareBotTemplateDialog = lazyOverlay(() =>
  import("../../../components/bot-templates/share-bot-template-dialog").then(
    (module) => module.ShareBotTemplateDialog,
  ),
);

/** The fields saved together as soon as one changes, in the order their saved snapshot keeps them. */
function advancedValues(bot: Bot) {
  return [
    botModelKey(bot),
    bot.thinkingLevel ?? "",
    bot.computerMode,
    bot.autoSpeak,
    bot.voiceId ?? "",
  ] as const;
}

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
  onConnectProvider,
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
    isPrimary?: boolean;
    proactiveEnabled?: boolean;
    replyMode?: ReplyMode;
    conversationMode?: ConversationMode;
    voiceId?: string | null;
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: ThinkingLevel | null;
    disabledBuiltinTools?: string[];
    allSkills?: boolean;
    allowedSkillIds?: string[];
  }) => Promise<Bot | void>;
  onExport: () => Promise<void>;
  onClear: () => void;
  /** Opens Settings → Models directly on a local CLI provider's setup form. */
  onConnectProvider?: (provider: string) => void;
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
  const savedNameRef = useRef(bot.name);
  const [description, setDescription] = useState(bot.description);
  // A roster refresh can skip replacing bots while a reorder is in flight, so
  // this prop keeps the description from when the panel opened. Later saves
  // compare against the description last saved here; otherwise a model or
  // voice change treats that stale text as an edit and overwrites instructions.
  const savedDescriptionRef = useRef(bot.description ?? "");
  const [color, setColor] = useState(bot.color);
  const [avatarSet, setAvatarSet] = useState(() => resolveBotAvatarSet(bot.avatarSet));
  const [notifyOnFinish, setNotifyOnFinish] = useState(bot.notifyOnFinish ?? true);
  const acceptedAutomatic = useRef({
    color: bot.color,
    avatarSet: resolveBotAvatarSet(bot.avatarSet),
    notifyOnFinish: bot.notifyOnFinish ?? true,
  });
  const automaticRevision = useRef({ color: 0, avatarSet: 0, notifyOnFinish: 0 });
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
  const [replyMode, setReplyMode] = useState(bot.replyMode);
  useEffect(() => setReplyMode(bot.replyMode), [bot.replyMode]);
  const [conversationMode, setConversationMode] = useState(bot.conversationMode);
  useEffect(() => setConversationMode(bot.conversationMode), [bot.conversationMode]);
  // A setting this panel no longer offers still shows while the bot has it changed from the
  // default, so it can be put back. Decided once, so the row stays to undo a change.
  const changedNow = {
    readAloud: bot.autoSpeak || Boolean(bot.voiceId),
    dailyCheckIns: bot.dailyCheckIns === false,
    crossSpaceCommunication: bot.crossSpaceCommunication === false,
    tools: (bot.disabledBuiltinTools ?? []).some((name) => !isUserComputerToolName(name)),
  };
  // Once shown, a row stays, so newer bot data can reveal one but never hide one mid-edit.
  const [changedBefore, setChangedBefore] = useState(changedNow);
  const changed = {
    readAloud: changedBefore.readAloud || changedNow.readAloud,
    dailyCheckIns: changedBefore.dailyCheckIns || changedNow.dailyCheckIns,
    crossSpaceCommunication:
      changedBefore.crossSpaceCommunication || changedNow.crossSpaceCommunication,
    tools: changedBefore.tools || changedNow.tools,
  };
  if (
    Object.entries(changed).some(([key, on]) => on !== changedBefore[key as keyof typeof changed])
  )
    setChangedBefore(changed);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  useEffect(() => {
    if (!settingsOpen || !modelFocusPending.current) return;
    modelFocusPending.current = false;
    modelRef.current?.scrollIntoView?.({ block: "nearest" });
    modelRef.current?.querySelector<HTMLElement>('[id$="-model"]')?.focus();
  }, [settingsOpen, view, focusModel]);
  const [claimingEmail, setClaimingEmail] = useState(false);
  const [voiceId, setVoiceId] = useState(bot.voiceId ?? "");
  const [modelKey, setModelKey] = useState(botModelKey(bot));
  const [thinkingLevel, setThinkingLevel] = useState(bot.thinkingLevel ?? "");
  const [disabledBuiltinTools, setDisabledBuiltinTools] = useState<string[]>(
    bot.disabledBuiltinTools ?? [],
  );
  const otherDisabledTools = disabledBuiltinTools.filter((name) => !isUserComputerToolName(name));
  const allowsUserComputer = botAllowsUserComputer(disabledBuiltinTools);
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
  const catalog = (catalogQuery.data ?? NO_CATALOG).map(localizeModelEntry);
  const me = meQuery.data ?? null;
  // A failed catalog load must not clear an existing thinkingLevel override on save.
  const modelMetaReady =
    credentialsQuery.data !== undefined &&
    catalogQuery.data !== undefined &&
    meQuery.data !== undefined;
  const [saving, setSaving] = useState(false);
  const [savedAdvanced, setSavedAdvanced] = useState(() => JSON.stringify(advancedValues(bot)));
  const advancedSnapshot = JSON.stringify([
    modelKey,
    thinkingLevel,
    computerMode,
    autoSpeak,
    voiceId,
  ]);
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
        isPrimary?: boolean;
        proactiveEnabled?: boolean;
        replyMode?: ReplyMode;
        conversationMode?: ConversationMode;
        disabledBuiltinTools?: string[];
        baseDisabledBuiltinTools?: string[];
        allSkills?: boolean;
        allowedSkillIds?: string[];
      },
      revisions?: { color: number; avatarSet: number; notifyOnFinish: number },
    ) => Promise<void>
  >(async () => undefined);
  // The panel can open on a cached bot, and the bot can change elsewhere while it is open. Every
  // field not edited since follows. During a save the bot can still hold what that save replaces,
  // so this waits for it to finish.
  const latest = advancedValues(bot);
  const botValues = JSON.stringify([bot.name, bot.description, bot.color, bot.avatarSet, latest]);
  const shownValuesRef = useRef(botValues);
  useEffect(() => {
    if (saving || botValues === shownValuesRef.current) return;
    shownValuesRef.current = botValues;
    if (name.trim() === savedNameRef.current.trim()) setName(bot.name);
    savedNameRef.current = bot.name;
    if (description.trim() === savedDescriptionRef.current) setDescription(bot.description);
    savedDescriptionRef.current = bot.description ?? "";
    const accepted = acceptedAutomatic.current;
    const nextNotify = bot.notifyOnFinish ?? true;
    if (color === accepted.color) setColor(bot.color);
    const nextAvatarSet = resolveBotAvatarSet(bot.avatarSet);
    if (avatarSet === accepted.avatarSet) setAvatarSet(nextAvatarSet);
    if (notifyOnFinish === accepted.notifyOnFinish) setNotifyOnFinish(nextNotify);
    acceptedAutomatic.current = {
      color: bot.color,
      avatarSet: nextAvatarSet,
      notifyOnFinish: nextNotify,
    };
    const saved = JSON.parse(savedAdvanced) as unknown[];
    if (modelKey === saved[0]) setModelKey(latest[0]);
    if (thinkingLevel === saved[1]) setThinkingLevel(latest[1]);
    if (computerMode === saved[2]) setComputerMode(latest[2]);
    if (autoSpeak === saved[3]) setAutoSpeak(latest[3]);
    if (voiceId === saved[4]) setVoiceId(latest[4]);
    setSavedAdvanced(JSON.stringify(latest));
  }, [botValues, saving]);
  const { applyPending: applyPendingMemberNotify, reconcileRef: reconcileMemberNotifyRef } =
    useMemberNotify({
      bot,
      accepted: acceptedAutomatic,
      pendingSaves: pendingSavesRef,
      revisions: automaticRevision,
      setNotifyOnFinish,
    });

  const {
    selectedModel,
    shownKey,
    choices: modelChoices,
    connectableCliProviders,
    thinkingLevels: thinkingOptions,
    defaultThinkingLevel,
    pickedModelKey,
    savedThinkingLevel,
  } = botModelState({ credentials, catalog, me, modelKey });
  const lockedModel = useMemberLimits().model;
  const models = routineModels({
    bot,
    me,
    credentials: credentialsQuery.data,
    catalog: catalogQuery.data,
    locked: lockedModel,
  });
  const lockedModelLabel = lockedModel
    ? (catalog.find(
        (entry) => entry.provider === lockedModel.provider && entry.id === lockedModel.modelId,
      )?.label ?? lockedModel.modelId)
    : undefined;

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
      isPrimary?: boolean;
      proactiveEnabled?: boolean;
      replyMode?: ReplyMode;
      conversationMode?: ConversationMode;
      disabledBuiltinTools?: string[];
      baseDisabledBuiltinTools?: string[];
      allSkills?: boolean;
      allowedSkillIds?: string[];
    },
    revisions?: { color: number; avatarSet: number; notifyOnFinish: number },
  ) {
    // A newer toggle already queued owns the switch, so an older answer leaves it alone.
    const notifyIsLatest = () =>
      revisions === undefined ||
      revisions.notifyOnFinish === automaticRevision.current.notifyOnFinish;
    try {
      setSaving(true);
      setError(null);
      if (
        patchOverrides?.crossSpaceCommunication !== undefined ||
        patchOverrides?.isPrimary !== undefined ||
        patchOverrides?.proactiveEnabled !== undefined ||
        patchOverrides?.dailyCheckIns !== undefined ||
        patchOverrides?.fleetManagement !== undefined ||
        patchOverrides?.replyMode !== undefined ||
        patchOverrides?.conversationMode !== undefined ||
        patchOverrides?.allSkills !== undefined ||
        patchOverrides?.allowedSkillIds !== undefined
      ) {
        await onSave(patchOverrides);
        return;
      }
      const selected = selectedModel;
      const nextName = (patchOverrides?.name !== undefined ? patchOverrides.name : name).trim();
      const nextDescription = (
        patchOverrides?.description !== undefined ? patchOverrides.description : description
      ).trim();
      const nextColor = patchOverrides?.color !== undefined ? patchOverrides.color : color;
      const nextAvatarSet = patchOverrides?.avatarSet ?? avatarSet;
      const nextNotify =
        patchOverrides?.notifyOnFinish !== undefined
          ? patchOverrides.notifyOnFinish
          : notifyOnFinish;

      if (nextName) setName(nextName);
      setDescription(nextDescription);
      // A mute is the member's own, so the request carries nothing else: a full update would
      // rewrite the shared bot and refresh every client's roster for a private switch.
      if (
        patchOverrides?.notifyOnFinish !== undefined &&
        Object.keys(patchOverrides).length === 1 &&
        advancedSnapshot === savedAdvanced &&
        nextDescription === savedDescriptionRef.current &&
        nextColor === acceptedAutomatic.current.color &&
        nextAvatarSet === acceptedAutomatic.current.avatarSet &&
        (!nextName || nextName === savedNameRef.current.trim())
      ) {
        // The server answers with what it holds, which a concurrent change can differ from.
        const saved = await onSave({ notifyOnFinish: nextNotify });
        const effective = saved ? saved.notifyOnFinish : nextNotify;
        acceptedAutomatic.current = { ...acceptedAutomatic.current, notifyOnFinish: effective };
        if (notifyIsLatest()) setNotifyOnFinish(effective);
        return;
      }
      const held = JSON.parse(savedAdvanced) as ReturnType<typeof advancedValues>;
      // A model the Space locks is not the bot's to change.
      const modelChanged = !lockedModel && modelKey !== held[0];
      const thinkingChanged =
        !lockedModel && thinkingOptions.length > 0 && thinkingLevel !== held[1];
      const level = (thinkingOptions.length ? thinkingLevel || null : null) as ThinkingLevel | null;
      // Only what changed here goes out, so a setting changed elsewhere is not put back.
      const patch = {
        ...(nextName && nextName !== savedNameRef.current.trim() ? { name: nextName } : {}),
        ...botProfilePatch(savedDescriptionRef.current, nextDescription),
        // Unchanged color stays off the wire so a legacy named value cannot fail a name save.
        ...(nextColor !== acceptedAutomatic.current.color ? { color: nextColor } : {}),
        ...(patchOverrides?.avatarSet !== undefined ||
        nextAvatarSet !== acceptedAutomatic.current.avatarSet
          ? { avatarSet: nextAvatarSet }
          : {}),
        // The member's own mute, which the chat menu also sets: only this save's own toggle is
        // sent, never a value another queued action left on screen.
        ...(patchOverrides?.notifyOnFinish !== undefined &&
        nextNotify !== acceptedAutomatic.current.notifyOnFinish
          ? { notifyOnFinish: nextNotify }
          : {}),
        ...(computerMode !== held[2] ? { computerMode } : {}),
        ...(autoSpeak !== held[3] ? { autoSpeak } : {}),
        ...(voiceId !== held[4] ? { voiceId: voiceId || null } : {}),
        ...(modelChanged
          ? {
              modelProvider: selected?.provider ?? null,
              modelId: selected?.modelId ?? null,
              modelCredentialId: selected?.credentialId ?? null,
            }
          : {}),
        ...(modelMetaReady && (modelChanged || thinkingChanged) ? { thinkingLevel: level } : {}),
      };
      const requestedTools = patchOverrides?.disabledBuiltinTools;
      const baseTools = patchOverrides?.baseDisabledBuiltinTools ?? [];
      let saved: Awaited<ReturnType<typeof onSave>>;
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
        saved = await onSave({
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
      const sentNotify = patchOverrides?.notifyOnFinish !== undefined;
      const effectiveNotify = saved ? saved.notifyOnFinish : nextNotify;
      acceptedAutomatic.current = {
        color: nextColor,
        avatarSet: nextAvatarSet,
        // Only a save that sent the switch makes the shown value the server's.
        notifyOnFinish: sentNotify ? effectiveNotify : acceptedAutomatic.current.notifyOnFinish,
      };
      if (sentNotify && notifyIsLatest()) setNotifyOnFinish(effectiveNotify);
      if (nextName) savedNameRef.current = nextName;
      savedDescriptionRef.current = nextDescription;
      setSavedAdvanced(JSON.stringify([modelKey, thinkingLevel, computerMode, autoSpeak, voiceId]));
    } catch (err) {
      if (
        patchOverrides?.color !== undefined &&
        revisions?.color === automaticRevision.current.color
      )
        setColor(acceptedAutomatic.current.color);
      if (
        patchOverrides?.avatarSet !== undefined &&
        revisions?.avatarSet === automaticRevision.current.avatarSet
      )
        setAvatarSet(acceptedAutomatic.current.avatarSet);
      if (
        patchOverrides?.notifyOnFinish !== undefined &&
        revisions?.notifyOnFinish === automaticRevision.current.notifyOnFinish
      )
        setNotifyOnFinish(acceptedAutomatic.current.notifyOnFinish);
      if (patchOverrides?.crossSpaceCommunication !== undefined)
        setCrossSpaceCommunication(!patchOverrides.crossSpaceCommunication);
      if (patchOverrides?.dailyCheckIns !== undefined)
        setDailyCheckIns(!patchOverrides.dailyCheckIns);
      if (patchOverrides?.fleetManagement !== undefined)
        setFleetManagement(!patchOverrides.fleetManagement);
      if (patchOverrides?.replyMode !== undefined)
        setReplyMode(patchOverrides.replyMode === "messages" ? "chat" : "messages");
      if (patchOverrides?.conversationMode !== undefined)
        setConversationMode(patchOverrides.conversationMode === "private" ? "shared" : "private");
      // A refused model, computer or voice change goes back to what the server still holds.
      if (!patchOverrides) {
        const saved = JSON.parse(savedAdvanced) as ReturnType<typeof advancedValues>;
        setModelKey(saved[0]);
        setThinkingLevel(saved[1]);
        setComputerMode(saved[2]);
        setAutoSpeak(saved[3]);
        setVoiceId(saved[4]);
      }
      setError(errorText(err, t`Could not save`));
      // The skills row holds its own choice and undoes it when this rejects.
      if (patchOverrides?.allSkills !== undefined) throw err;
    } finally {
      pendingSavesRef.current -= 1;
      if (pendingSavesRef.current === 0) {
        setDisabledBuiltinTools([...persistedDisabledToolsRef.current]);
        // A mute that arrived while this save ran is newer than what it wrote.
        applyPendingMemberNotify();
        // The queue is empty now, so a mute the chat menu or another device made lands too.
        if (patchOverrides?.notifyOnFinish === undefined) reconcileMemberNotifyRef.current();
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
    isPrimary?: boolean;
    proactiveEnabled?: boolean;
    replyMode?: ReplyMode;
    conversationMode?: ConversationMode;
    disabledBuiltinTools?: string[];
    allSkills?: boolean;
    allowedSkillIds?: string[];
  }) {
    // Serialize auto-saves so an older in-flight request cannot
    // finish after a newer one and clobber fields. Always call through a ref so
    // queued work reads the latest field values, not a stale render closure.
    pendingSavesRef.current += 1;
    if (patchOverrides?.color !== undefined) automaticRevision.current.color += 1;
    if (patchOverrides?.avatarSet !== undefined) automaticRevision.current.avatarSet += 1;
    if (patchOverrides?.notifyOnFinish !== undefined) automaticRevision.current.notifyOnFinish += 1;
    const revisions = { ...automaticRevision.current };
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

  // The model, thinking level, computer and voice save as soon as one of them changes.
  useEffect(() => {
    if (advancedSnapshot !== savedAdvanced) void enqueueSave();
  }, [advancedSnapshot]);

  const email = useQuery(queries.bots.emailAddress.queryOptions({ input: { botId: bot.id } })).data;
  const [unlinking, setUnlinking] = useState<string | null>(null);
  const canGenerateAvatar = useQuery(queries.botAvatars.generation.queryOptions()).data?.available;
  const askForPictures = () => {
    offerComposerText(
      composerDraftKey({ botId: bot.id }),
      t`Make four options for your profile picture, all at once, and show them to me. Base them on what you do. When I pick one, set it as your picture.`,
    );
    onClose?.();
  };
  const routineCount = routines?.routines.length ?? 0;
  const headerButtons = (
    <Button variant="floating" size="icon-lg" aria-label={t`Close panel`} onClick={onClose}>
      <X className="size-4.5" strokeWidth={1.75} />
    </Button>
  );

  const canEdit = bot.canEdit ?? true;
  const canManageAccess = bot.canManageAccess ?? false;
  return (
    <div data-testid="bot-settings">
      {view !== "settings" ? (
        <PanelHeader>
          <Button
            variant="floating"
            size="icon-lg"
            aria-label={t`Back`}
            onClick={() => onViewChange?.("settings")}
          >
            <ChevronLeft className="size-4.5 rtl:rotate-180" strokeWidth={1.75} />
          </Button>
          <div className="text-body-lg font-medium text-foreground">
            {view === "routines" ? <Trans>Routines</Trans> : <Trans>Pages</Trans>}
          </div>
          {headerButtons}
        </PanelHeader>
      ) : null}
      {view === "routines" && routines ? <RoutineList {...routines} models={models} /> : null}
      {view === "pages" ? <PagesList botId={bot.id} /> : null}
      {/* Stays mounted so drafts and the open sections survive a visit to a whole list. */}
      <div hidden={view !== "settings"}>
        <PanelHeader actionsOnly>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="floating" size="icon-lg" aria-label={t`More actions`} />}
            >
              <MoreHorizontal className="size-4.5" strokeWidth={1.75} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {email?.address ? (
                <DropdownMenuItem onClick={() => setUnlinking(email.address)}>
                  <Trans>Unlink email address</Trans>
                </DropdownMenuItem>
              ) : null}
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
              {me?.templateSharingEnabled && bot.ownerId === me.userId ? (
                <DropdownMenuItem onClick={() => setSharing(true)}>
                  <Trans>Share as template</Trans>
                </DropdownMenuItem>
              ) : null}
              {canEdit || bot.conversationMode === "private" ? (
                <DropdownMenuItem variant="destructive" onClick={onClear}>
                  <Trans>Clear conversation</Trans>
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
          {headerButtons}
        </PanelHeader>
        <div
          data-testid="bot-profile-header"
          className="flex flex-col items-center pb-5 text-center"
        >
          <div className="flex justify-center pb-4">
            <AvatarStudioPopover
              isPrimary={bot.isPrimary}
              value={color}
              name={name}
              identity={bot.id}
              status={bot.status}
              size={76}
              onGenerate={canGenerateAvatar ? askForPictures : undefined}
              avatarSet={avatarSet}
              disabled={!canEdit}
              onChange={(newColor, nextAvatarSet) => {
                setColor(newColor);
                if (nextAvatarSet !== undefined) setAvatarSet(nextAvatarSet);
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
            disabled={!canEdit}
            onCommit={(value) => {
              if (!value.trim()) return;
              setName(value.trim());
              void enqueueSave({ name: value });
            }}
          />
          {email && (email.address || claimingEmail) ? (
            <BotEmailSettings
              bot={{ id: bot.id, name }}
              email={email}
              unlinking={unlinking}
              onClose={() => {
                setUnlinking(null);
                setClaimingEmail(false);
              }}
            />
          ) : null}
        </div>
        <div className="space-y-6">
          {computer ? (
            <PanelSection label={<Trans>Computer</Trans>}>
              {computer}
              <ComputerTimeLimit botId={bot.id} />
            </PanelSection>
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
                routineCount > 0 && canEdit ? (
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
              <RoutineList {...routines} models={models} preview />
            </PanelSection>
          ) : null}
          <PagesList botId={bot.id} preview={{ onOpenAll: () => onViewChange?.("pages") }} />
        </div>
        <ErrorBoundary fallback={<SectionLoadFailed />}>
          <Suspense fallback={null}>
            <ScratchpadSection botId={bot.id} conversationMode={bot.conversationMode} />
          </Suspense>
        </ErrorBoundary>
        <MemorySuggestionsSection key={bot.id} botId={bot.id} />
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
                locked={lockedModelLabel}
                choices={modelChoices}
                connectProviders={connectableCliProviders}
                onConnectProvider={onConnectProvider}
                value={shownKey}
                onModelChange={(key) => {
                  const picked = pickedModelKey(key);
                  if (picked === undefined) return;
                  setModelKey(picked);
                  setThinkingLevel("");
                }}
                thinkingOptions={thinkingOptions}
                thinkingLevel={(thinkingLevel || defaultThinkingLevel) as ThinkingLevel}
                onThinkingLevelChange={(level) =>
                  setThinkingLevel(savedThinkingLevel(level as ThinkingLevel) ?? "")
                }
                disabled={saving || !canEdit}
              />
              <SwitchRow
                id={`${ids}-notify-finish`}
                label={<Trans>Notifications</Trans>}
                checked={notifyOnFinish}
                // Each member's own mute: a member who cannot edit the bot still sets it, and a
                // toggle during a save queues behind it.
                onChange={(checked) => {
                  setNotifyOnFinish(checked);
                  void enqueueSave({ notifyOnFinish: checked });
                }}
              />
              <SwitchRow
                id={`${ids}-own-computer`}
                label={<Trans>Own computer</Trans>}
                checked={computerMode === "dedicated"}
                disabled={saving || !canEdit || bot.access === "selected"}
                onChange={(checked) => setComputerMode(checked ? "dedicated" : "team")}
              />
              {/* Read only once the settings are open: listing versions reads object storage. */}
              {settingsOpen && canEdit ? <ComputerAwake botId={bot.id} /> : null}
              {settingsOpen ? <ComputerHomeVersions botId={bot.id} /> : null}
              {settingsOpen ? <BrowserRoutingSetting key={bot.id} botId={bot.id} /> : null}
              {changed.readAloud ? (
                <SwitchRow
                  id={`${ids}-auto-speak`}
                  label={<Trans>Read replies aloud</Trans>}
                  checked={autoSpeak}
                  disabled={saving || !canEdit}
                  onChange={setAutoSpeak}
                />
              ) : null}
              {changed.readAloud && voices?.length ? (
                <VoiceRow
                  ids={ids}
                  voices={voices}
                  voiceId={voiceId}
                  disabled={saving || !canEdit}
                  onVoiceIdChange={setVoiceId}
                />
              ) : null}
              <SwitchRow
                id={`${ids}-brief-updates`}
                label={<Trans>Reply in short texts</Trans>}
                checked={replyMode === "messages"}
                disabled={saving || !canEdit}
                onChange={(checked) => {
                  const next = checked ? "messages" : "chat";
                  setReplyMode(next);
                  void enqueueSave({ replyMode: next });
                }}
              />
              {settingsOpen ? (
                <BotSkillsRow
                  ids={ids}
                  bot={bot}
                  disabled={saving || !canEdit}
                  onSave={enqueueSave}
                />
              ) : null}
              {/* Multi-member conversation mode only matters once more than one person is in the space. */}
              {(bot.spaceShared ?? true) &&
              (bot.canChangeConversationMode || conversationMode === "private") ? (
                <ConversationModeRow
                  ids={ids}
                  mode={conversationMode}
                  disabled={saving || !bot.canChangeConversationMode}
                  onModeChange={(next) => {
                    setConversationMode(next);
                    void enqueueSave({ conversationMode: next });
                  }}
                />
              ) : null}
            </SettingsCard>
            <PermissionsGroup
              ids={ids}
              allowsUserComputer={allowsUserComputer}
              onAllowsUserComputerChange={(checked) => {
                const next = withBotUserComputer(disabledBuiltinTools, checked);
                setDisabledBuiltinTools(next);
                void enqueueSave({ disabledBuiltinTools: next });
              }}
              dailyCheckIns={dailyCheckIns}
              canBePrimary={bot.canBePrimary}
              isPrimary={bot.isPrimary}
              proactiveEnabled={bot.proactiveEnabled}
              onPrimaryChange={(isPrimary) => void enqueueSave({ isPrimary })}
              onProactiveChange={(proactiveEnabled) => void enqueueSave({ proactiveEnabled })}
              showDailyCheckIns={conversationMode === "shared" && changed.dailyCheckIns}
              onDailyCheckInsChange={(checked) => {
                setDailyCheckIns(checked);
                void enqueueSave({ dailyCheckIns: checked });
              }}
              crossSpaceCommunication={crossSpaceCommunication}
              showCrossSpaceCommunication={changed.crossSpaceCommunication}
              onCrossSpaceCommunicationChange={(checked) => {
                setCrossSpaceCommunication(checked);
                void enqueueSave({ crossSpaceCommunication: checked });
              }}
              fleetManagement={fleetManagement}
              onFleetManagementChange={(checked) => {
                setFleetManagement(checked);
                void enqueueSave({ fleetManagement: checked });
              }}
              disabled={saving || !canEdit}
            />
            {settingsOpen ? <MeetingSpeechSettings botId={bot.id} canEdit={canEdit} /> : null}
            {canManageAccess &&
            settingsOpen &&
            ((bot.spaceShared ?? true) || bot.access === "selected") ? (
              <BotAccessSection
                botId={bot.id}
                refreshKey={`${bot.computerMode ?? ""}:${bot.updatedAt}`}
                privateChats={bot.conversationMode === "private"}
              />
            ) : null}
            <InstructionSettings key={bot.id} bot={bot} canEdit={canEdit} />
            <ErrorBoundary fallback={<SectionLoadFailed />}>
              <Suspense fallback={null}>
                <KnowledgeSection
                  botId={bot.id}
                  privateChats={bot.conversationMode === "private"}
                  canEditBotMemory={canEdit}
                />
              </Suspense>
            </ErrorBoundary>
            <DescriptionGroup
              ids={ids}
              description={description}
              onDescriptionChange={setDescription}
              onCommit={() => void enqueueSave()}
              disabled={!canEdit}
            />
            {changed.tools ? (
              <ToolsGroup
                ids={ids}
                disabledBuiltinTools={otherDisabledTools}
                disabled={!canEdit}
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
      {sharing ? (
        <Suspense fallback={null}>
          <ShareBotTemplateDialog botId={bot.id} onClose={() => setSharing(false)} />
        </Suspense>
      ) : null}
    </div>
  );
}

const NO_CREDENTIALS: never[] = [];
const NO_CATALOG: ModelCatalogEntry[] = [];

function sameStringList(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}
