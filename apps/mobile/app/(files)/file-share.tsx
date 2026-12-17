import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { fileShareSelection } from "@rakazo/contracts";
import * as Clipboard from "expo-clipboard";
import { useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useState } from "react";
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { NativeSymbol } from "../../components/native/native-symbol";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { errorText } from "../../lib/api/user-error";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useMobileTokens } from "../../lib/native/native";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

/**
 * Who can download a file, in the platform's own sheet: Only this space or Anyone with the link,
 * and once the link is on, Copy link, Share and Open in browser.
 */
export default function FileShareScreen() {
  const { artifactId = "", name = "" } = useLocalSearchParams<{
    artifactId?: string;
    name?: string;
  }>();
  const { t } = useLingui();
  const sideInsets = useSideInsets();
  const tokens = useMobileTokens();
  const [copied, setCopied] = useState(false);
  const [linkProblem, setLinkProblem] = useState<string | null>(null);
  const read = rpcQuery("artifacts/share", { artifactId });
  const share = useScreenQuery(read, { enabled: Boolean(artifactId) });
  const save = useSave({
    save: (shared: boolean, send) => send("artifacts/setShare", { artifactId, shared }),
    stale: [read.queryKey],
  });

  if (!share.data) {
    return (
      <View style={[styles.center, sideInsets]}>
        {share.error ? (
          <Text style={[styles.error, { color: tokens.destructive }]}>
            {errorText(share.error, t`Could not load this file.`)}
          </Text>
        ) : (
          <ActivityIndicator color={tokens.mutedForeground} />
        )}
      </View>
    );
  }
  const link = share.data.shareUrl;
  const unreadable = share.data.unreadable && !link;
  const { shared: shown, canChoose } = fileShareSelection(link, save, unreadable);
  const choose = (shared: boolean) => {
    if (!canChoose(shared)) return;
    // Turning the link on again issues a new one, which has not been copied.
    setCopied(false);
    setLinkProblem(null);
    save.run(shared);
  };
  const problem = save.error
    ? t`Could not change who can download this file. Try again.`
    : share.error
      ? errorText(share.error, t`Could not load this file.`)
      : linkProblem;
  const check = (value: boolean) =>
    shown === value ? (
      <NativeSymbol ios="checkmark" android="checkmark" size={16} color={tokens.foreground} />
    ) : null;
  return (
    <ScrollView
      style={sideInsets}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.content}
    >
      <Text numberOfLines={1} style={[styles.heading, { color: tokens.foreground }]}>
        {t`Share “${ph({ name })}”`}
      </Text>
      <SettingsGroup label={t`Who can download`}>
        <SettingsRow
          key="private"
          accessibilityRole="radio"
          accessibilityState={{ checked: !shown }}
          disabled={save.pending}
          title={t`Only this space`}
          leading={
            <NativeSymbol
              ios="lock"
              android="lock-closed-outline"
              size={18}
              color={tokens.foreground}
            />
          }
          trailing={check(false)}
          onPress={() => choose(false)}
        />
        <SettingsRow
          key="link"
          accessibilityRole="radio"
          accessibilityState={{ checked: shown }}
          disabled={save.pending}
          title={t`Anyone with the link`}
          detail={unreadable ? t`The link can't be shown` : t`No sign-in needed`}
          leading={
            <NativeSymbol ios="globe" android="globe-outline" size={18} color={tokens.foreground} />
          }
          trailing={check(true)}
          onPress={() => choose(true)}
        />
      </SettingsGroup>
      {problem ? (
        <Text accessibilityRole="alert" style={[styles.error, { color: tokens.destructive }]}>
          {problem}
        </Text>
      ) : null}
      {link && !save.pending && !share.error ? (
        <SettingsGroup>
          <SettingsRow
            key="copy"
            accessibilityRole="button"
            title={t`Copy link`}
            leading={
              <NativeSymbol
                ios={copied ? "checkmark" : "doc.on.doc"}
                android={copied ? "checkmark" : "copy-outline"}
                size={18}
                color={tokens.foreground}
              />
            }
            onPress={() => {
              setLinkProblem(null);
              void Clipboard.setStringAsync(link).then(
                () => setCopied(true),
                () => setLinkProblem(t`Could not copy the link.`),
              );
            }}
          />
          <SettingsRow
            key="share"
            accessibilityRole="button"
            title={t`Share`}
            leading={
              <NativeSymbol
                ios="square.and.arrow.up"
                android="share-outline"
                size={18}
                color={tokens.foreground}
              />
            }
            onPress={() => {
              setLinkProblem(null);
              void Share.share(Platform.OS === "ios" ? { url: link } : { message: link }).catch(
                () => setLinkProblem(t`Something went wrong. Try again.`),
              );
            }}
          />
          <SettingsRow
            key="open"
            accessibilityRole="button"
            title={t`Open in browser`}
            leading={
              <NativeSymbol
                ios="arrow.up.right"
                android="open-outline"
                size={18}
                color={tokens.foreground}
              />
            }
            onPress={() => {
              setLinkProblem(null);
              void WebBrowser.openBrowserAsync(link).catch(() =>
                setLinkProblem(t`Something went wrong. Try again.`),
              );
            }}
          />
        </SettingsGroup>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  content: { paddingTop: 16, paddingBottom: 24 },
  heading: {
    paddingHorizontal: 20,
    paddingBottom: 4,
    fontSize: 16,
    lineHeight: 22,
    fontWeight: "500",
    letterSpacing: -0.44,
  },
  error: { paddingHorizontal: 20, fontSize: 12, lineHeight: 16 },
});
