import { useLingui } from "@lingui/react/macro";
import type { Connection, ConnectionCatalogItem } from "@rakazo/contracts";
import {
  catalogItemKey,
  connectCatalogItem,
  isCatalogItemConnected,
  isGoogleOnboardingSlug,
  nextOnboardingApp,
  pickOnboardingApps,
  withAbort,
} from "@rakazo/core";
import { onboardingAppSubtitles } from "@rakazo/i18n/onboarding-apps";
import { typeScale } from "@rakazo/ui-tokens";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ConnectorIcon } from "../../../components/integrations/connector-icon";
import { NativeActionButton } from "../../../components/native/native-action-button";
import { NativeSymbol } from "../../../components/native/native-symbol";
import { ErrorText } from "../../../components/ui/error-text";
import { errorText } from "../../../lib/api/user-error";
import { captureSessionScope } from "../../../lib/api/verified-scope";
import { mobileTokens } from "../../../lib/appearance/appearance";
import { ConnectStopped } from "../../../lib/integrations/connect-stopped";
import { useSideInsets } from "../../../lib/layout/side-insets";
import { hapticSelection } from "../../../lib/native/haptics";
import { native, useMobileTokens, useThemedStyles } from "../../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../../lib/query/query";
import { useScreenQuery } from "../../../lib/query/screen-query";
import { closeSettingsSheet } from "../../../lib/settings/settings-sheet";

/**
 * Optional first-run step shown right after the signup survey when managed connectors exist.
 * Mirrors the web progressive CTA: Connect Gmail -> next app -> Continue.
 */
export default function OnboardingApps() {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const styles = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const sideInsets = useSideInsets();
  const subtitles = onboardingAppSubtitles();

  const catalogRead = rpcQuery("connections/catalog");
  const connectionsRead = rpcQuery("connections/list");
  const catalogQuery = useScreenQuery(catalogRead);
  const connectionsQuery = useScreenQuery(connectionsRead);

  const catalog = catalogQuery.data ?? [];
  const connections = connectionsQuery.data ?? [];
  const featured = useMemo(() => pickOnboardingApps(catalog, connections), [catalog, connections]);
  const nextApp = useMemo(() => nextOnboardingApp(featured), [featured]);
  const connectedItems = useMemo(
    () => catalog.filter((item) => isCatalogItemConnected(connections, item)),
    [catalog, connections],
  );

  const [connectingKey, setConnectingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef<AbortController | null>(null);
  // Another app tapped while a sign-in is still waiting starts once that one stops, if the sheet
  // still shows the Space and session it was tapped in.
  const nextRef = useRef<{ item: ConnectionCatalogItem; isCurrent: () => boolean } | null>(null);

  useEffect(() => {
    return () => attemptRef.current?.abort();
  }, []);

  // If the catalog finished loading with no featured apps, leave the sheet quietly.
  useEffect(() => {
    if (!catalogQuery.isPending && featured.length === 0) {
      closeSettingsSheet();
    }
  }, [catalogQuery.isPending, featured.length]);

  const connect = useSave({
    save: async (item: ConnectionCatalogItem, send) => {
      const key = catalogItemKey(item);
      hapticSelection();
      attemptRef.current?.abort();
      const controller = new AbortController();
      attemptRef.current = controller;
      setConnectingKey(key);
      setError(null);
      try {
        // A read still on its way must not hold up the app tapped next.
        const result = await withAbort(
          connectCatalogItem(item, connections, {
            begin: (input) => send("connections/begin", input),
            complete: (input) => send("connections/complete", input),
            openUrl: (url) => Linking.openURL(url),
            signal: controller.signal,
            isCurrent: captureSessionScope(),
          }),
          controller.signal,
        );
        if (result.status === "aborted") throw new ConnectStopped();
        if (result.status === "connected" && result.row) {
          const row: Connection = result.row;
          queryClient.setQueryData(connectionsRead.queryKey, (rows = []) => [
            ...rows.filter((entry) => entry.id !== row.id),
            row,
          ]);
        }
        return result.status;
      } catch (reason) {
        if (controller.signal.aborted) throw new ConnectStopped();
        throw reason;
      } finally {
        if (attemptRef.current === controller) {
          attemptRef.current = null;
          setConnectingKey(null);
        }
      }
    },
    stale: [connectionsRead.queryKey, catalogRead.queryKey],
    onSaved: (status, item) => {
      if (status === "pending") {
        Alert.alert(
          t`Connection pending`,
          t`Finish signing in to ${item.name} in the browser, then try again or continue.`,
        );
      }
      startNext();
    },
    onFailed: (err, item) => {
      if (!(err instanceof ConnectStopped)) {
        setError(errorText(err, t`Could not connect ${item.name}`));
      }
      startNext();
    },
  });

  function startNext() {
    const next = nextRef.current;
    nextRef.current = null;
    if (next?.isCurrent()) connect.run(next.item);
  }

  function choose(item: ConnectionCatalogItem) {
    if (!connect.pending) {
      connect.run(item);
      return;
    }
    const key = catalogItemKey(item);
    if (key === connectingKey) return;
    nextRef.current = { item, isCurrent: captureSessionScope() };
    attemptRef.current?.abort();
    setConnectingKey(key);
  }

  function finish() {
    nextRef.current = null;
    attemptRef.current?.abort();
    closeSettingsSheet();
  }

  const connectingNext = Boolean(nextApp && connectingKey === catalogItemKey(nextApp.item));
  const showGoogleHint = Boolean(nextApp && isGoogleOnboardingSlug(nextApp.slug));

  return (
    <View style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={[
          styles.content,
          { paddingTop: Math.max(insets.top + 24, 36), paddingBottom: 24 },
        ]}
      >
        <Text style={styles.title}>{t`Connect your apps`}</Text>

        <View style={styles.list}>
          {featured.map((entry) => {
            const key = catalogItemKey(entry.item);
            const isConnecting = connectingKey === key;
            return (
              <Pressable
                key={key}
                accessibilityRole="button"
                accessibilityState={{ disabled: entry.connected || isConnecting }}
                disabled={entry.connected || isConnecting}
                onPress={() => choose(entry.item)}
                style={({ pressed }) => [
                  styles.row,
                  entry.connected && styles.rowConnected,
                  pressed && !entry.connected && styles.rowPressed,
                ]}
              >
                <ConnectorIcon name={entry.item.name} logo={entry.item.logo} size={36} />
                <View style={styles.rowText}>
                  <Text numberOfLines={1} style={styles.rowTitle}>
                    {entry.item.name}
                  </Text>
                  <Text numberOfLines={1} style={styles.rowSub}>
                    {subtitles[entry.slug]}
                  </Text>
                </View>
                {entry.connected ? (
                  <View style={styles.connectedBadge}>
                    <NativeSymbol
                      ios="checkmark"
                      android="checkmark"
                      size={14}
                      color={tokens.success}
                    />
                    <Text style={styles.connectedText}>{t`Connected`}</Text>
                  </View>
                ) : isConnecting ? (
                  <ActivityIndicator size="small" color={tokens.mutedForeground} />
                ) : (
                  <NativeSymbol ios="plus" android="add" size={16} color={tokens.mutedForeground} />
                )}
              </Pressable>
            );
          })}
        </View>

        {error ? <ErrorText style={styles.error}>{error}</ErrorText> : null}
      </ScrollView>

      <View
        style={[styles.footer, sideInsets, { paddingBottom: Math.max(insets.bottom + 12, 20) }]}
      >
        {showGoogleHint ? (
          <Text style={styles.hint}>{t`When Google asks, check “Select all”.`}</Text>
        ) : null}
        {nextApp ? (
          <>
            <NativeActionButton
              label={t`Connect ${nextApp.item.name}`}
              prominence="primary"
              busy={connectingNext}
              onPress={() => choose(nextApp.item)}
            />
            <NativeActionButton
              label={connectedItems.length > 0 ? t`Continue` : t`Not now`}
              prominence="secondary"
              onPress={finish}
            />
          </>
        ) : (
          <NativeActionButton label={t`Continue`} prominence="primary" onPress={finish} />
        )}
      </View>
    </View>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: tokens.background,
    },
    content: {
      paddingHorizontal: 20,
    },
    title: {
      ...typeScale.title,
      color: native.label,
    },
    list: {
      marginTop: 20,
      gap: 10,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderRadius: 14,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: tokens.border,
      backgroundColor: tokens.card,
    },
    rowConnected: {
      borderColor: tokens.success,
    },
    rowPressed: {
      opacity: 0.85,
    },
    rowText: {
      flex: 1,
      minWidth: 0,
    },
    rowTitle: {
      ...typeScale.body,
      fontWeight: "500",
      color: native.label,
    },
    rowSub: {
      marginTop: 1,
      ...typeScale.footnote,
      color: tokens.mutedForeground,
    },
    connectedBadge: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
    },
    connectedText: {
      ...typeScale.footnote,
      fontWeight: "500",
      color: tokens.success,
    },
    error: {
      marginTop: 14,
    },
    footer: {
      paddingHorizontal: 20,
      paddingTop: 12,
      gap: 10,
    },
    hint: {
      textAlign: "center",
      ...typeScale.footnote,
      color: tokens.mutedForeground,
      marginBottom: 2,
    },
  });
}
