import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { AgentImportMemoryDestination, AgentImportPlan, Bot, Group } from "@rakazo/contracts";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  GROK_BOT_EXPORT_PATH,
} from "@rakazo/contracts";
import type { GrokBot, GrokBotGroup, ResolvedGrokBotGroup } from "@rakazo/core";
import {
  AGENT_IMPORT_NOT_FOUND,
  agentImportSelection,
  agentImportUncheckedByDefault,
  GROK_BOT_EXPORT_PROMPT,
  grokBotExportJson,
  importedInstructions,
  newClientId,
  parseGrokBotBundle,
  resolveGrokBotGroups,
  restoreGrokBotGroups,
} from "@rakazo/core";
import * as Clipboard from "expo-clipboard";
import { useRouter } from "expo-router";
import { useMemo, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeActionButton } from "../../components/native/native-action-button";
import { NativeSymbol } from "../../components/native/native-symbol";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSwitch,
  useStackedSettings,
} from "../../components/settings/settings-group";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import {
  grokExportErrorText,
  grokImportArchiveErrorText,
  isWithinGrokExportLimit,
  pickGrokBotExportFiles,
} from "../../lib/bots/grok-bot-import";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useMobileTokens, useThemedStyles } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { createSettingsPageStyles } from "../../lib/settings/settings-page-styles";
import { openFromSettingsSheet } from "../../lib/settings/settings-sheet";

type BotRow = {
  id: string;
  exportId?: string;
  name: string;
  content: string;
};

/**
 * Native Grok Bot migration flow for iOS and Android: pick a .zip or export file (or paste a
 * reply), review bots, explicit groups, and optional workspace files, then import into this space.
 */
export default function AgentImportScreen() {
  const { t } = useLingui();
  const router = useRouter();
  const sideInsets = useSideInsets();
  const tokens = useMobileTokens();
  const pageStyles = useThemedStyles(createSettingsPageStyles);
  const styles = useThemedStyles(createStyles);
  const stacked = useStackedSettings();

  const [copied, setCopied] = useState(false);
  useTimeout(() => setCopied(false), copied ? 2000 : null);
  const [showPaste, setShowPaste] = useState(false);
  const [reply, setReply] = useState("");
  const [readingFiles, setReadingFiles] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [grokBots, setGrokBots] = useState<GrokBot[]>([]);
  const [grokGroups, setGrokGroups] = useState<GrokBotGroup[]>([]);
  const [unpickedBots, setUnpickedBots] = useState<Set<string>>(() => new Set());
  const [createdBots, setCreatedBots] = useState<Map<string, Bot>>(() => new Map());
  const [botReasons, setBotReasons] = useState<Map<string, string>>(() => new Map());
  const [unpickedGroups, setUnpickedGroups] = useState<Set<string>>(() => new Set());
  const [createdGroups, setCreatedGroups] = useState<Map<string, Group>>(() => new Map());
  const [groupReasons, setGroupReasons] = useState<Map<string, string>>(() => new Map());
  const importKeys = useRef(new Map<string, string>());

  const [reviewRowId, setReviewRowId] = useState<string | null>(null);
  const [reviewFileContent, setReviewFileContent] = useState<string | null>(null);
  const [plan, setPlan] = useState<AgentImportPlan | null>(null);
  const [botName, setBotName] = useState("");
  const [botDescription, setBotDescription] = useState("");
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set());
  const [destinations] = useState<Record<string, AgentImportMemoryDestination>>({});
  const [expandedItem, setExpandedItem] = useState<string | null>(null);

  const botRows: BotRow[] = useMemo(
    () =>
      grokBots.map((bot) => {
        const content = grokBotExportJson(bot);
        return { id: content, exportId: bot.exportId, name: bot.name, content };
      }),
    [grokBots],
  );

  const botNameByRowId = useMemo(
    () => new Map(botRows.map((row) => [row.id, row.name])),
    [botRows],
  );

  const previewGroups: ResolvedGrokBotGroup[] = useMemo(() => {
    if (grokGroups.length === 0) return [];
    const available = new Map<string, { id: string; name: string }>();
    for (const row of botRows) {
      if (
        createdBots.has(row.id) ||
        (!unpickedBots.has(row.id) && isWithinGrokExportLimit(row.content))
      ) {
        available.set(row.id, { id: row.id, name: row.name });
      }
    }
    return resolveGrokBotGroups(grokGroups, botRows, available);
  }, [grokGroups, botRows, createdBots, unpickedBots]);

  function keyFor(id: string): string {
    const known = importKeys.current.get(id);
    if (known) return known;
    const key = newClientId();
    importKeys.current.set(id, key);
    return key;
  }

  function resetBatch() {
    importKeys.current.clear();
    setGrokBots([]);
    setGrokGroups([]);
    setUnpickedBots(new Set());
    setCreatedBots(new Map());
    setBotReasons(new Map());
    setUnpickedGroups(new Set());
    setCreatedGroups(new Map());
    setGroupReasons(new Map());
  }

  function openBot(bot: Bot) {
    openFromSettingsSheet(router, { pathname: "/thread", params: { botId: bot.id } });
  }

  const previewSave = useSave({
    save: (row: BotRow, send) =>
      send("bots/importPreview", {
        files: [{ path: GROK_BOT_EXPORT_PATH, content: row.content }],
        includeSecrets: false,
        skillFiles: {},
      }),
    onSaved: (preview, row) => {
      setReviewRowId(row.id);
      setReviewFileContent(row.content);
      setPlan(preview);
      setBotName(preview.suggestedName);
      setBotDescription(preview.suggestedDescription);
      setUnchecked(new Set(agentImportUncheckedByDefault(preview)));
      setExpandedItem(null);
    },
    onFailed: (err) => {
      const msg = err instanceof Error ? err.message : "";
      setError(
        msg === AGENT_IMPORT_NOT_FOUND
          ? grokExportErrorText("not_export")
          : (grokImportArchiveErrorText(err) ?? errorText(err, t`Could not read these files`)),
      );
    },
  });

  const createSave = useSave({
    save: (
      request: {
        rowId: string;
        content: string;
        name: string;
        description: string;
        selection: ReturnType<typeof agentImportSelection>;
      },
      send,
    ) =>
      send("bots/importCreate", {
        importKey: keyFor(request.rowId),
        files: [{ path: GROK_BOT_EXPORT_PATH, content: request.content }],
        includeSecrets: false,
        skillFiles: {},
        name: request.name,
        description: request.description,
        computerMode: "team",
        selection: request.selection,
      }),
    onSaved: (created, request) => {
      const inBatch = botRows.some((row) => row.id === request.rowId);
      const remainingBots = botRows.some(
        (row) => row.id !== request.rowId && !createdBots.has(row.id),
      );
      const remainingGroups = grokGroups.length > createdGroups.size;
      if (inBatch && (remainingBots || remainingGroups)) {
        setCreatedBots((current) => new Map(current).set(request.rowId, created));
        setBotReasons((current) => {
          const next = new Map(current);
          next.delete(request.rowId);
          return next;
        });
        setPlan(null);
        setReviewRowId(null);
        setReviewFileContent(null);
      } else {
        openBot(created);
      }
    },
    onFailed: (err) => {
      setError(grokImportArchiveErrorText(err) ?? errorText(err, t`Could not create bot`));
    },
  });

  const batchSave = useSave({
    save: async (
      request: {
        pickedBots: BotRow[];
        sendableBots: BotRow[];
        pickedGroupKeys: Set<string>;
      },
      send,
    ) => {
      const botResults = request.sendableBots.length
        ? await send("bots/importMany", {
            agents: request.sendableBots.map((row) => ({
              importKey: keyFor(row.id),
              files: [{ path: GROK_BOT_EXPORT_PATH, content: row.content }],
            })),
          })
        : [];
      const nextCreatedBots = new Map(createdBots);
      botResults.forEach((result, index) => {
        if ("bot" in result) nextCreatedBots.set(request.sendableBots[index]!.id, result.bot);
      });
      if (grokGroups.length === 0 || request.pickedGroupKeys.size === 0) {
        return {
          botResults,
          groupOutcome: {
            resolvedGroups: [] as ResolvedGrokBotGroup[],
            createdGroups: new Map<string, Group>(),
            failedGroups: new Map<
              string,
              {
                kind: "too_few" | "too_many" | "rpc";
                result?: { error: string; data?: Record<string, unknown> };
              }
            >(),
            hadPartialGroup: false,
          },
          groupError: undefined as unknown,
        };
      }
      const createdSummary = new Map(
        [...nextCreatedBots.entries()].map(([rowId, bot]) => [
          rowId,
          { id: bot.id, name: bot.name },
        ]),
      );
      try {
        const groupOutcome = await restoreGrokBotGroups({
          groups: grokGroups,
          bots: botRows,
          createdBots: createdSummary,
          existingCreatedGroups: createdGroups,
          selectedGroupKeys: request.pickedGroupKeys,
          importGroups: (chunk) => send("bots/importGroups", { groups: chunk }),
        });
        return { botResults, groupOutcome, groupError: undefined as unknown };
      } catch (groupError) {
        return {
          botResults,
          groupOutcome: {
            resolvedGroups: [] as ResolvedGrokBotGroup[],
            createdGroups: new Map<string, Group>(),
            failedGroups: new Map<
              string,
              {
                kind: "too_few" | "too_many" | "rpc";
                result?: { error: string; data?: Record<string, unknown> };
              }
            >(),
            hadPartialGroup: false,
          },
          groupError,
        };
      }
    },
    onSaved: ({ botResults, groupOutcome, groupError }, request) => {
      const nextCreatedBots = new Map(createdBots);
      const nextBotReasons = new Map(botReasons);
      for (const row of request.pickedBots) {
        if (!isWithinGrokExportLimit(row.content)) {
          nextBotReasons.set(row.id, grokExportErrorText("too_large"));
        }
      }
      botResults.forEach((result, index) => {
        const row = request.sendableBots[index]!;
        if ("bot" in result) {
          nextCreatedBots.set(row.id, result.bot);
          nextBotReasons.delete(row.id);
        } else {
          nextBotReasons.set(
            row.id,
            result.error === AGENT_IMPORT_NOT_FOUND
              ? grokExportErrorText("not_export")
              : (grokImportArchiveErrorText(result) ?? result.error),
          );
        }
      });

      const nextCreatedGroups = new Map(createdGroups);
      const nextGroupReasons = new Map(groupReasons);
      for (const [key, group] of groupOutcome.createdGroups) {
        nextCreatedGroups.set(key, group);
        nextGroupReasons.delete(key);
      }
      for (const [key, failure] of groupOutcome.failedGroups) {
        if (failure.kind === "too_few")
          nextGroupReasons.set(key, t`Needs at least 2 imported bots.`);
        else if (failure.kind === "too_many")
          nextGroupReasons.set(key, t`Groups can have at most 10 bots.`);
        else if (failure.result) {
          nextGroupReasons.set(
            key,
            grokImportArchiveErrorText(failure.result) ?? failure.result.error,
          );
        }
      }
      setCreatedBots(nextCreatedBots);
      setBotReasons(nextBotReasons);
      setCreatedGroups(nextCreatedGroups);
      setGroupReasons(nextGroupReasons);

      if (groupError) {
        setError(
          grokImportArchiveErrorText(groupError) ?? errorText(groupError, t`Could not create bots`),
        );
        return;
      }
      const firstMade = botRows.map((row) => nextCreatedBots.get(row.id)).find(Boolean);
      if (
        firstMade &&
        nextBotReasons.size === 0 &&
        nextGroupReasons.size === 0 &&
        !groupOutcome.hadPartialGroup
      ) {
        openBot(firstMade);
      }
    },
    onFailed: (err) => {
      setError(grokImportArchiveErrorText(err) ?? errorText(err, t`Could not create bots`));
    },
  });

  const active = readingFiles || previewSave.pending || createSave.pending || batchSave.pending;

  async function copyPrompt() {
    await Clipboard.setStringAsync(GROK_BOT_EXPORT_PROMPT);
    setCopied(true);
  }

  function openReview(row: BotRow) {
    if (!isWithinGrokExportLimit(row.content)) {
      setError(grokExportErrorText("too_large"));
      return;
    }
    setError(null);
    previewSave.run(row);
  }

  function loadBundle(bots: GrokBot[], groups: GrokBotGroup[]) {
    resetBatch();
    const [only] = bots;
    if (only && bots.length === 1 && groups.length === 0) {
      const content = grokBotExportJson(only);
      openReview({ id: content, exportId: only.exportId, name: only.name, content });
      return;
    }
    setGrokBots(bots);
    setGrokGroups(groups);
  }

  async function chooseFiles() {
    setError(null);
    setReadingFiles(true);
    try {
      const bundle = await pickGrokBotExportFiles();
      if (bundle) loadBundle(bundle.bots, bundle.groups);
    } catch (err) {
      setError(grokImportArchiveErrorText(err) ?? errorText(err, t`Could not read these files`));
    } finally {
      setReadingFiles(false);
    }
  }

  function continueFromReply() {
    setError(null);
    try {
      const bundle = parseGrokBotBundle(reply);
      loadBundle(bundle.bots, bundle.groups);
    } catch (err) {
      setError(grokImportArchiveErrorText(err) ?? errorText(err, t`Could not read these files`));
    }
  }

  function togglePlanItem(id: string, checked: boolean) {
    setUnchecked((current) => {
      const next = new Set(current);
      if (checked) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function createSingleBot() {
    if (!plan || !reviewFileContent || !reviewRowId || active) return;
    const trimmedName = botName.trim();
    if (!trimmedName) return;
    setError(null);
    createSave.run({
      rowId: reviewRowId,
      content: reviewFileContent,
      name: trimmedName,
      description: botDescription.trim().slice(0, BOT_DESCRIPTION_MAX_LENGTH),
      selection: agentImportSelection(plan, {
        unchecked,
        destinations,
        modelUsable: plan.model?.status === "ready",
      }),
    });
  }

  function importSelectedBatch() {
    if (active) return;
    const pickedBots = botRows.filter(
      (row) => !unpickedBots.has(row.id) && !createdBots.has(row.id),
    );
    const sendableBots = pickedBots.filter((row) => isWithinGrokExportLimit(row.content));
    const pickedGroupKeys = new Set(
      previewGroups
        .filter(
          (group) =>
            group.status === "ready" &&
            !unpickedGroups.has(group.key) &&
            !createdGroups.has(group.key),
        )
        .map((group) => group.key),
    );
    if (pickedBots.length === 0 && pickedGroupKeys.size === 0) return;
    if (sendableBots.length === 0 && pickedGroupKeys.size === 0) {
      setBotReasons((current) => {
        const next = new Map(current);
        for (const row of pickedBots) {
          next.set(row.id, grokExportErrorText("too_large"));
        }
        return next;
      });
      return;
    }
    setError(null);
    batchSave.run({ pickedBots, sendableBots, pickedGroupKeys });
  }

  function groupNote(group: ResolvedGrokBotGroup): string | undefined {
    if (group.status === "too_few_members") return t`Needs at least 2 imported bots.`;
    if (group.status === "too_many_members") return t`Groups can have at most 10 bots.`;
    const omitted = [...group.notImportedNames, ...group.missingMembers, ...group.ambiguousMembers];
    if (omitted.length === 0) return undefined;
    return t`Without ${ph({ names: omitted.join(", ") })}`;
  }

  function formatBytes(bytes: number): string {
    return bytes < 1024 ? t`${bytes} B` : t`${(bytes / 1024).toFixed(1)} KB`;
  }

  const selectedInstructions = plan?.instructions.filter((item) => !unchecked.has(item.id)) ?? [];
  const instructionsTooLong =
    plan !== null &&
    importedInstructions(plan.source, selectedInstructions).length > BOT_INSTRUCTIONS_MAX_LENGTH;

  if (plan) {
    const canCreate = Boolean(botName.trim()) && !instructionsTooLong && !active;
    const renderToggleRow = (
      id: string,
      title: string,
      content: string,
      detail?: string,
      disabled = false,
    ) => {
      const isExpanded = expandedItem === id;
      return (
        <View key={id}>
          <SettingsSwitch
            label={title}
            detail={detail}
            value={!disabled && !unchecked.has(id)}
            disabled={disabled || active}
            onChange={(checked) => togglePlanItem(id, checked)}
          />
          <SettingsRow
            accessibilityRole="button"
            title={isExpanded ? t`Hide preview` : t`Preview`}
            chevron={isExpanded ? undefined : "right"}
            onPress={() => setExpandedItem(isExpanded ? null : id)}
          />
          {isExpanded ? (
            <View style={styles.previewBox}>
              <Text style={styles.previewText} selectable>
                {content}
              </Text>
            </View>
          ) : null}
        </View>
      );
    };

    return (
      <SafeAreaView edges={["bottom"]} style={pageStyles.screen}>
        <ScrollView
          style={sideInsets}
          contentContainerStyle={[pageStyles.content, stacked && pageStyles.compactContent]}
          contentInsetAdjustmentBehavior="automatic"
        >
          {error ? <Text style={pageStyles.error}>{error}</Text> : null}

          <SettingsGroup label={t`Name`}>
            <View style={styles.inputWrap}>
              <TextInput
                accessibilityLabel={t`Name`}
                maxLength={BOT_NAME_MAX_LENGTH}
                placeholder={t`Name this bot`}
                placeholderTextColor={tokens.mutedForeground}
                style={styles.nameInput}
                value={botName}
                onChangeText={setBotName}
              />
            </View>
          </SettingsGroup>

          {plan.instructions.length > 0 ? (
            <SettingsGroup label={t`Instructions`}>
              {plan.instructions.map((entry) =>
                renderToggleRow(
                  entry.id,
                  entry.title,
                  entry.content,
                  entry.containsKey ? t`Looks like it contains a key` : undefined,
                ),
              )}
            </SettingsGroup>
          ) : null}
          {instructionsTooLong ? (
            <Text style={pageStyles.error}>{t`Instructions are too long. Untick some files.`}</Text>
          ) : null}

          {plan.memory.length > 0 ? (
            <SettingsGroup label={t`Memory`}>
              {plan.memory.map((entry) =>
                renderToggleRow(
                  entry.id,
                  entry.title,
                  entry.content,
                  entry.containsKey ? t`Looks like it contains a key` : undefined,
                ),
              )}
            </SettingsGroup>
          ) : null}

          {plan.skills.length > 0 ? (
            <SettingsGroup label={t`Skills`}>
              {plan.skills.map((entry) =>
                renderToggleRow(
                  entry.id,
                  entry.name === entry.title
                    ? entry.title
                    : t`${entry.title}, saved as ${entry.name}`,
                  entry.content,
                  entry.description || undefined,
                  entry.status.kind === "unsupported",
                ),
              )}
            </SettingsGroup>
          ) : null}

          {plan.mcpServers.length > 0 ? (
            <SettingsGroup label={t`MCP servers`}>
              {plan.mcpServers.map((entry) =>
                renderToggleRow(
                  entry.id,
                  entry.name === entry.title
                    ? entry.title
                    : t`${entry.title}, saved as ${entry.name}`,
                  entry.content,
                  undefined,
                  entry.status.kind === "unsupported",
                ),
              )}
            </SettingsGroup>
          ) : null}

          {plan.routines.length > 0 ? (
            <SettingsGroup label={t`Routines`}>
              {plan.routines.map((entry) =>
                renderToggleRow(
                  entry.id,
                  entry.title,
                  entry.content,
                  t`Paused until you turn it on`,
                ),
              )}
            </SettingsGroup>
          ) : null}

          {(plan.workspaceFiles?.length ?? 0) > 0 ? (
            <SettingsGroup label={t`Workspace files`}>
              {(plan.workspaceFiles ?? []).map((entry) =>
                renderToggleRow(entry.id, entry.title, entry.content, formatBytes(entry.size)),
              )}
            </SettingsGroup>
          ) : null}

          {plan.skipped.length > 0 ? (
            <SettingsGroup label={t`Not imported`}>
              {plan.skipped.map((entry, index) => (
                <SettingsRow
                  key={`${index}:${entry.path}`}
                  title={entry.path}
                  detail={
                    entry.reason === "contains_key"
                      ? t`Looks like it contains a key`
                      : t`Not supported in Rakazo`
                  }
                />
              ))}
            </SettingsGroup>
          ) : null}

          <View style={styles.actions}>
            <NativeActionButton
              disabled={!canCreate}
              label={createSave.pending ? t`Creating…` : t`Create`}
              onPress={createSingleBot}
            />
            {botRows.length > 0 ? (
              <NativeActionButton
                disabled={active}
                label={t`Back to list`}
                prominence="secondary"
                onPress={() => {
                  setPlan(null);
                  setReviewRowId(null);
                  setReviewFileContent(null);
                }}
              />
            ) : null}
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  if (botRows.length > 0) {
    const pickedBotsCount = botRows.filter(
      (row) => !unpickedBots.has(row.id) && !createdBots.has(row.id),
    ).length;
    const pickedGroupsCount = previewGroups.filter(
      (group) =>
        group.status === "ready" && !unpickedGroups.has(group.key) && !createdGroups.has(group.key),
    ).length;
    const firstCreated = botRows.map((row) => createdBots.get(row.id)).find(Boolean);
    const canImport = pickedBotsCount > 0 || pickedGroupsCount > 0;

    return (
      <SafeAreaView edges={["bottom"]} style={pageStyles.screen}>
        <ScrollView
          style={sideInsets}
          contentContainerStyle={[pageStyles.content, stacked && pageStyles.compactContent]}
          contentInsetAdjustmentBehavior="automatic"
        >
          {error ? <Text style={pageStyles.error}>{error}</Text> : null}

          <SettingsGroup label={t`Bots`}>
            {botRows.map((row) => {
              const done = createdBots.has(row.id);
              const reason = botReasons.get(row.id);
              return (
                <View key={row.id}>
                  {done ? (
                    <SettingsRow
                      leading={
                        <NativeSymbol
                          ios="checkmark.circle.fill"
                          android="checkmark-circle"
                          color={tokens.foreground}
                        />
                      }
                      title={row.name}
                      value={t`Imported`}
                    />
                  ) : (
                    <>
                      <SettingsSwitch
                        label={row.name}
                        detail={reason}
                        value={!unpickedBots.has(row.id)}
                        disabled={active}
                        onChange={(checked) =>
                          setUnpickedBots((current) => {
                            const next = new Set(current);
                            if (checked) next.delete(row.id);
                            else next.add(row.id);
                            return next;
                          })
                        }
                      />
                      <SettingsRow
                        accessibilityRole="button"
                        chevron="right"
                        disabled={active}
                        title={t`Review ${row.name}`}
                        onPress={() => openReview(row)}
                      />
                    </>
                  )}
                </View>
              );
            })}
          </SettingsGroup>

          {previewGroups.length > 0 ? (
            <SettingsGroup label={t`Groups`}>
              {previewGroups.map((group) => {
                const createdGroup = createdGroups.get(group.key);
                const done = createdGroup !== undefined;
                const reason = groupReasons.get(group.key);
                const memberNames = createdGroup
                  ? createdGroup.members.map((member) => member.name).join(", ")
                  : group.importedBotIds
                      .map((rowId) => botNameByRowId.get(rowId))
                      .filter(Boolean)
                      .join(", ");
                const note = reason ?? groupNote(group);
                const detail = [memberNames, note].filter(Boolean).join("\n");
                if (done) {
                  return (
                    <SettingsRow
                      key={group.key}
                      leading={
                        <NativeSymbol
                          ios="checkmark.circle.fill"
                          android="checkmark-circle"
                          color={tokens.foreground}
                        />
                      }
                      title={group.name}
                      detail={detail || undefined}
                      value={t`Imported`}
                    />
                  );
                }
                const selectable = group.status === "ready";
                return (
                  <SettingsSwitch
                    key={group.key}
                    label={group.name}
                    detail={detail || undefined}
                    value={selectable && !unpickedGroups.has(group.key)}
                    disabled={active || !selectable}
                    onChange={(checked) =>
                      setUnpickedGroups((current) => {
                        const next = new Set(current);
                        if (checked) next.delete(group.key);
                        else next.add(group.key);
                        return next;
                      })
                    }
                  />
                );
              })}
            </SettingsGroup>
          ) : null}

          <View style={styles.actions}>
            {canImport ? (
              <NativeActionButton
                disabled={active}
                label={
                  batchSave.pending
                    ? t`Importing…`
                    : pickedBotsCount > 0
                      ? t`Import (${pickedBotsCount})`
                      : t`Restore groups (${pickedGroupsCount})`
                }
                onPress={importSelectedBatch}
              />
            ) : null}
            {firstCreated ? (
              <NativeActionButton
                disabled={active}
                label={t`Done`}
                prominence={canImport ? "secondary" : "primary"}
                onPress={() => openBot(firstCreated)}
              />
            ) : null}
            <NativeActionButton
              disabled={active}
              label={t`Choose another file`}
              prominence="secondary"
              onPress={() => {
                resetBatch();
                setError(null);
              }}
            />
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView edges={["bottom"]} style={pageStyles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={[pageStyles.content, stacked && pageStyles.compactContent]}
        contentInsetAdjustmentBehavior="automatic"
      >
        {error ? <Text style={pageStyles.error}>{error}</Text> : null}

        <SettingsGroup label={t`Grok Bot`}>
          <SettingsRow
            accessibilityRole="button"
            leading={
              <NativeSymbol
                ios={copied ? "checkmark" : "doc.on.doc"}
                android={copied ? "checkmark" : "copy-outline"}
                color={tokens.mutedForeground}
              />
            }
            title={copied ? t`Prompt copied` : t`Copy export prompt`}
            onPress={() => void copyPrompt()}
          />
          <SettingsRow
            accessibilityRole="button"
            chevron="right"
            disabled={active}
            leading={
              <NativeSymbol
                ios="doc.zipper"
                android="archive-outline"
                color={tokens.mutedForeground}
              />
            }
            title={t`Choose .zip or export file`}
            onPress={() => void chooseFiles()}
          />
          <SettingsRow
            accessibilityRole="button"
            chevron={showPaste ? undefined : "right"}
            disabled={active}
            leading={
              <NativeSymbol
                ios="doc.on.clipboard"
                android="clipboard-outline"
                color={tokens.mutedForeground}
              />
            }
            title={t`Paste reply`}
            onPress={() => setShowPaste((open) => !open)}
          />
        </SettingsGroup>

        {showPaste ? (
          <SettingsGroup>
            <View style={styles.inputWrap}>
              <TextInput
                accessibilityLabel={t`Paste the reply`}
                multiline
                placeholder={t`Paste the reply`}
                placeholderTextColor={tokens.mutedForeground}
                style={styles.replyInput}
                textAlignVertical="top"
                value={reply}
                onChangeText={setReply}
              />
            </View>
          </SettingsGroup>
        ) : null}

        {showPaste ? (
          <View style={styles.actions}>
            <NativeActionButton
              disabled={!reply.trim() || active}
              label={previewSave.pending ? t`Loading…` : t`Continue`}
              onPress={continueFromReply}
            />
          </View>
        ) : null}

        {active ? (
          <View style={styles.loading}>
            <ActivityIndicator color={tokens.mutedForeground} accessibilityLabel={t`Loading…`} />
          </View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const createStyles = () => {
  const tokens = mobileTokens();
  return StyleSheet.create({
    inputWrap: {
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    nameInput: {
      color: tokens.foreground,
      fontSize: 16,
    },
    replyInput: {
      color: tokens.foreground,
      fontSize: 14,
      minHeight: 120,
    },
    previewBox: {
      backgroundColor: tokens.muted,
      borderRadius: 8,
      marginHorizontal: 16,
      marginBottom: 12,
      padding: 12,
    },
    previewText: {
      color: tokens.foreground,
      fontFamily: "Menlo",
      fontSize: 12,
    },
    actions: {
      gap: 10,
      marginTop: 4,
    },
    loading: {
      alignItems: "center",
      paddingVertical: 16,
    },
  });
};
