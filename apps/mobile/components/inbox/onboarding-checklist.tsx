import { useLingui } from "@lingui/react/macro";
import type {
  OnboardingChecklist as OnboardingChecklistData,
  OnboardingChecklistStepId,
} from "@rakazo/contracts";
import { DOWNLOAD_URL, summarizeOnboardingChecklist } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { typeScale } from "@rakazo/ui-tokens";
import { useQuery } from "@tanstack/react-query";
import { useFocusEffect, useGlobalSearchParams, usePathname } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useRef, useState } from "react";
import { Linking, Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { currentApiBase } from "../../lib/api/api";
import { mobileTokens } from "../../lib/appearance/appearance";
import { trackOnboardingChecklist } from "../../lib/native/analytics-surface";
import { hapticSelection } from "../../lib/native/haptics";
import { native, useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery } from "../../lib/query/query";
import { NativeSymbol } from "../native/native-symbol";

const STORAGE_KEY = "rakazo.onboarding-checklist";
const RING_SIZE = 22;
const RING_STROKE = 2.4;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

type ChecklistPrefs = {
  dismissed: boolean;
  expanded: boolean;
};

type StoredChecklistMap = Record<string, ChecklistPrefs>;

let saving: Promise<void> = Promise.resolve();
let loading: Promise<StoredChecklistMap> | null = null;
let memoryMap: StoredChecklistMap = {};
let memoryLoaded = false;

function prefsKey(userId: string): string {
  return `${currentApiBase()}\n${userId}`;
}

function loadChecklistMap(): Promise<StoredChecklistMap> {
  if (loading) return loading;
  loading = (async () => {
    await saving;
    try {
      const raw = await SecureStore.getItemAsync(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const map: StoredChecklistMap = {};
      // Support legacy single-account shape `{ userId, dismissed, expanded }`.
      const legacy = parsed as Partial<{ userId: unknown; dismissed: unknown; expanded: unknown }>;
      if (typeof legacy.userId === "string") {
        map[legacy.userId] = {
          dismissed: Boolean(legacy.dismissed),
          expanded: Boolean(legacy.expanded),
        };
        return map;
      }
      for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== "object") continue;
        const entry = value as Partial<ChecklistPrefs>;
        map[id] = { dismissed: Boolean(entry.dismissed), expanded: Boolean(entry.expanded) };
      }
      return map;
    } catch {
      return {};
    } finally {
      loading = null;
    }
  })();
  return loading;
}

function saveChecklistPrefs(userId: string, prefs: ChecklistPrefs): StoredChecklistMap {
  memoryMap = { ...memoryMap, [prefsKey(userId)]: prefs };
  memoryLoaded = true;
  const value = JSON.stringify(memoryMap);
  saving = saving.then(() =>
    bestEffort("save onboarding checklist state", SecureStore.setItemAsync(STORAGE_KEY, value)),
  );
  return memoryMap;
}

type OnboardingChecklistState = {
  visible: boolean;
  data: OnboardingChecklistData | undefined;
  expanded: boolean;
  layoutKey: string | undefined;
  refresh: () => Promise<void>;
  toggleExpanded: () => void;
  dismiss: () => void;
};

export function useOnboardingChecklist({
  userId,
  enabled,
}: {
  userId: string | undefined;
  enabled: boolean;
}): OnboardingChecklistState {
  const [prefsMap, setPrefsMap] = useState<StoredChecklistMap>(() => memoryMap);
  const [loaded, setLoaded] = useState(() => memoryLoaded);

  useEffect(() => {
    if (memoryLoaded) return;
    let active = true;
    void loadChecklistMap().then((map) => {
      // Preserve any preference saved while the initial read was in flight.
      memoryMap = { ...map, ...memoryMap };
      memoryLoaded = true;
      if (!active) return;
      setPrefsMap(memoryMap);
      setLoaded(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const userPrefs = userId ? (prefsMap[prefsKey(userId)] ?? prefsMap[userId]) : undefined;
  const dismissed = Boolean(userPrefs?.dismissed);
  const expanded = Boolean(userPrefs?.expanded);
  const queryEnabled = Boolean(userId && enabled && loaded && !dismissed);

  const checklistRead = rpcQuery("onboarding/checklist");
  const checklist = useQuery(
    {
      ...checklistRead,
      enabled: queryEnabled,
      staleTime: 30_000,
    },
    queryClient,
  );
  const { refetch } = checklist;
  const refetchIfStale = useCallback(() => {
    const state = queryClient.getQueryState(checklistRead.queryKey);
    if (
      state?.data !== undefined &&
      !state.isInvalidated &&
      Date.now() - state.dataUpdatedAt < 30_000
    ) {
      return;
    }
    void refetch();
  }, [checklistRead.queryKey, refetch]);

  // Refresh whenever the inbox returns to focus so milestones completed in chat,
  // integrations, routines or new-bot check off without hammering the server on rapid bounces.
  useFocusEffect(
    useCallback(() => {
      if (!queryEnabled) return;
      refetchIfStale();
    }, [queryEnabled, refetchIfStale]),
  );

  // In split view the inbox stays mounted beside the active route, so route or bot
  // switches in the adjacent pane also refresh checklist progress when stale.
  const pathname = usePathname();
  const { botId } = useGlobalSearchParams<{ botId?: string }>();
  const routeKey = `${pathname}:${typeof botId === "string" ? botId : ""}`;
  const previousRouteKey = useRef(routeKey);
  useEffect(() => {
    if (previousRouteKey.current !== routeKey) {
      previousRouteKey.current = routeKey;
      if (queryEnabled) refetchIfStale();
    }
  }, [routeKey, queryEnabled, refetchIfStale]);

  const refresh = useCallback(async () => {
    if (!queryEnabled) return;
    await refetch();
  }, [queryEnabled, refetch]);

  const data = checklist.data;
  const visible = Boolean(queryEnabled && data?.eligible && data.steps.length > 0);
  const viewedUserRef = useRef<string | null>(null);
  useEffect(() => {
    if (!visible || !userId || viewedUserRef.current === userId) return;
    viewedUserRef.current = userId;
    trackOnboardingChecklist("viewed");
  }, [visible, userId]);
  const layoutKey = visible
    ? `${expanded ? "open" : "closed"}:${data?.steps.length ?? 0}`
    : undefined;

  const dismiss = useCallback(() => {
    if (!userId) return;
    hapticSelection();
    setPrefsMap(saveChecklistPrefs(userId, { dismissed: true, expanded }));
    trackOnboardingChecklist("dismissed");
  }, [userId, expanded]);

  const toggleExpanded = useCallback(() => {
    if (!userId) return;
    hapticSelection();
    const nextExpanded = !expanded;
    setPrefsMap(saveChecklistPrefs(userId, { dismissed: false, expanded: nextExpanded }));
    trackOnboardingChecklist(nextExpanded ? "expanded" : "collapsed");
  }, [userId, expanded]);

  return { visible, data, expanded, layoutKey, refresh, toggleExpanded, dismiss };
}

export function OnboardingChecklist({
  checklist,
  onWriteMessage,
  onOpenIntegrations,
  onOpenRoutines,
  onCreateBot,
}: {
  checklist: OnboardingChecklistState;
  onWriteMessage: () => void;
  onOpenIntegrations: () => void;
  onOpenRoutines: () => void;
  onCreateBot: () => void;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const styles = useThemedStyles(createStyles);

  const { visible, data, expanded, toggleExpanded, dismiss } = checklist;
  if (!visible || !data) return null;

  const { completedCount, totalCount, allDone, progress, nextStep } = summarizeOnboardingChecklist(
    data.steps,
  );
  const dashOffset = RING_CIRCUMFERENCE * (1 - progress);

  const labels: Record<OnboardingChecklistStepId, string> = {
    first_message: t`Write a message`,
    connect_app: t`Connect an app`,
    create_routine: t`Create a routine`,
    second_bot: t`Create a second bot`,
    get_app: t`Get desktop app`,
  };

  function handleStepPress(stepId: OnboardingChecklistStepId) {
    hapticSelection();
    trackOnboardingChecklist("step_clicked", stepId);
    if (stepId === "first_message") onWriteMessage();
    else if (stepId === "connect_app") onOpenIntegrations();
    else if (stepId === "create_routine") onOpenRoutines();
    else if (stepId === "second_bot") onCreateBot();
    else if (stepId === "get_app") void Linking.openURL(DOWNLOAD_URL);
  }

  const headerTitle = nextStep ? labels[nextStep.id] : t`All set`;

  return (
    <View style={styles.container} testID="onboarding-checklist">
      <View style={styles.card}>
        <View style={styles.header}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={toggleExpanded}
            style={({ pressed }) => [styles.toggleButton, pressed && styles.pressed]}
          >
            <View style={styles.ringWrap}>
              {allDone ? (
                <View style={[styles.checkCircle, styles.checkCircleDone]}>
                  <NativeSymbol
                    ios="checkmark"
                    android="checkmark"
                    size={11}
                    weight="bold"
                    color={tokens.background}
                  />
                </View>
              ) : (
                <Svg width={RING_SIZE} height={RING_SIZE}>
                  <Circle
                    cx={RING_SIZE / 2}
                    cy={RING_SIZE / 2}
                    r={RING_RADIUS}
                    stroke={tokens.border}
                    strokeWidth={RING_STROKE}
                    fill="none"
                  />
                  {completedCount > 0 ? (
                    <Circle
                      cx={RING_SIZE / 2}
                      cy={RING_SIZE / 2}
                      r={RING_RADIUS}
                      stroke={tokens.foreground}
                      strokeWidth={RING_STROKE}
                      strokeDasharray={RING_CIRCUMFERENCE}
                      strokeDashoffset={dashOffset}
                      strokeLinecap="round"
                      rotation={-90}
                      origin={`${RING_SIZE / 2}, ${RING_SIZE / 2}`}
                      fill="none"
                    />
                  ) : null}
                </Svg>
              )}
            </View>

            <View style={styles.headerCopy}>
              <Text numberOfLines={1} style={styles.title}>
                {headerTitle}
              </Text>
              <View style={styles.subtitleRow}>
                {!allDone ? (
                  <Text numberOfLines={1} style={styles.subtitle}>
                    {t`Get started`}
                  </Text>
                ) : null}
                <Text style={styles.subtitle}>
                  {completedCount}/{totalCount}
                </Text>
              </View>
            </View>

            {!expanded && nextStep && nextStep.rewardCents > 0 ? (
              <Text style={styles.reward}>{t`+${nextStep.rewardCents} credits`}</Text>
            ) : null}

            <NativeSymbol
              ios={expanded ? "chevron.up" : "chevron.down"}
              android={expanded ? "chevron-up" : "chevron-down"}
              size={13}
              color={native.secondaryLabel}
            />
          </Pressable>

          {expanded ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t`Dismiss`}
              hitSlop={8}
              onPress={dismiss}
              style={({ pressed }) => [styles.dismissButton, pressed && styles.pressed]}
            >
              <NativeSymbol ios="xmark" android="close" size={13} color={native.secondaryLabel} />
            </Pressable>
          ) : null}
        </View>

        {expanded ? (
          <View style={styles.steps}>
            {data.steps.map((step) => (
              <Pressable
                key={step.id}
                accessibilityRole="button"
                accessibilityState={{ disabled: step.completed }}
                disabled={step.completed}
                onPress={() => handleStepPress(step.id)}
                style={({ pressed }) => [
                  styles.stepRow,
                  !step.completed && pressed && styles.stepRowPressed,
                ]}
              >
                <View
                  style={[
                    styles.checkCircle,
                    step.completed ? styles.checkCircleDone : styles.checkCircleTodo,
                  ]}
                >
                  {step.completed ? (
                    <NativeSymbol
                      ios="checkmark"
                      android="checkmark"
                      size={11}
                      weight="bold"
                      color={tokens.background}
                    />
                  ) : null}
                </View>
                <Text
                  numberOfLines={1}
                  style={[styles.stepLabel, step.completed && styles.stepLabelDone]}
                >
                  {labels[step.id]}
                </Text>
                {step.rewardCents > 0 ? (
                  <Text style={[styles.reward, step.completed && styles.rewardDone]}>
                    {t`+${step.rewardCents} credits`}
                  </Text>
                ) : null}
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    container: {
      backgroundColor: native.page,
      paddingHorizontal: 16,
      paddingTop: 4,
      paddingBottom: 8,
    },
    card: {
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 14,
      backgroundColor: native.groupedCell,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    toggleButton: {
      flex: 1,
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
    },
    ringWrap: {
      width: RING_SIZE,
      height: RING_SIZE,
      alignItems: "center",
      justifyContent: "center",
    },
    headerCopy: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    title: {
      ...typeScale.secondary,
      fontWeight: "600",
      color: native.label,
    },
    subtitleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    subtitle: {
      ...typeScale.caption,
      color: native.secondaryLabel,
      fontVariant: ["tabular-nums"],
    },
    dismissButton: {
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: "center",
      justifyContent: "center",
      marginRight: -4,
    },
    pressed: {
      opacity: 0.6,
    },
    steps: {
      marginTop: 10,
      paddingTop: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: native.separator,
      gap: 2,
    },
    stepRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      marginHorizontal: -6,
      paddingHorizontal: 6,
      paddingVertical: 8,
      borderRadius: 9,
    },
    stepRowPressed: {
      backgroundColor: native.fillPressed,
    },
    checkCircle: {
      width: 18,
      height: 18,
      borderRadius: 9,
      alignItems: "center",
      justifyContent: "center",
    },
    checkCircleTodo: {
      borderWidth: 1.5,
      borderColor: native.tertiaryLabel,
    },
    checkCircleDone: {
      backgroundColor: tokens.success,
    },
    stepLabel: {
      flex: 1,
      minWidth: 0,
      ...typeScale.secondary,
      color: native.label,
    },
    stepLabelDone: {
      color: native.secondaryLabel,
      textDecorationLine: "line-through",
    },
    reward: {
      ...typeScale.secondary,
      color: native.secondaryLabel,
      fontVariant: ["tabular-nums"],
    },
    rewardDone: {
      color: tokens.success,
      fontWeight: "500",
    },
  });
}
