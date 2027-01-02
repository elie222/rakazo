import { useLingui } from "@lingui/react/macro";
import type { AccountChatPreferencesPatch } from "@rakazo/contracts";
import { canCreateAvatarDesigner } from "@rakazo/contracts";
import { APP_LOCALE_LABELS, avatarDesignerRequest } from "@rakazo/core";
import { appIconLabel } from "@rakazo/i18n/app-icon";
import { avatarRequestText } from "@rakazo/i18n/avatar-label";
import { serverAdminCopy } from "@rakazo/i18n/server-admin";
import { isUiThemeId } from "@rakazo/ui-tokens";
import { defaultCustomTheme } from "@rakazo/ui-tokens/custom-theme";
import * as Clipboard from "expo-clipboard";
import * as Notifications from "expo-notifications";
import { useFocusEffect, useIsFocused, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert, AppState, Platform, Text, View } from "react-native";
import { AvatarPackPicker } from "../../components/bots/avatar-pack-picker";
import { supportsComposerHardwareEnter } from "../../components/composer/composer-keyboard";
import { NativeSegmentedControl } from "../../components/native/native-segmented-control";
import {
  SettingsGroup,
  SettingsLabel,
  SettingsRow,
  SettingsSwitch,
} from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { ThemePicker } from "../../components/settings/theme-picker";
import { currentApiBase, selectedSpaceId, subscribeSpaceSelection } from "../../lib/api/api";
import type { MobileMe } from "../../lib/api/mobile-types";
import { useLiveStream } from "../../lib/api/roster-signals";
import { loadSessionToken } from "../../lib/api/session";
import { errorText } from "../../lib/api/user-error";
import { appIconRead } from "../../lib/appearance/app-icon";
import {
  getCachedAppearancePreference,
  setAppearancePreference,
} from "../../lib/appearance/appearance";
import {
  getCachedThemePreference,
  hasSavedCustomTheme,
  setCustomTheme,
  setThemePreference,
} from "../../lib/appearance/ui-theme";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import {
  setComposerEnterToSendPreference,
  useComposerHardwareEnterPreference,
} from "../../lib/composer/composer-enter-to-send-preference";
import {
  getCachedComposerModelPicker,
  setComposerModelPicker,
  subscribeComposerModelPicker,
} from "../../lib/composer/composer-model-picker-preference";
import { useUiLocale } from "../../lib/i18n/i18n";
import {
  getHapticsEnabled,
  loadHapticsPreference,
  setHapticsEnabled,
  subscribeHaptics,
} from "../../lib/native/haptics";
import { useThemedStyles } from "../../lib/native/native";
import type { LiveNotificationSettings } from "../../lib/notifications/live-notifications";
import {
  canPostPromotedNotifications,
  DEFAULT_LIVE_NOTIFICATION_SETTINGS,
  getLiveNotificationSettings,
  hasLiveUpdateSettings,
  openLiveNotificationSettings,
  openPromotedNotificationSettings,
  setLiveNotificationSettings,
} from "../../lib/notifications/live-notifications";
import { registerPushToken } from "../../lib/notifications/push";
import {
  getCachedRemoteImagesEnabled,
  setRemoteImagesPreference,
  subscribeRemoteImages,
} from "../../lib/preferences/remote-images-preference";
import {
  getCachedResponseStreamingEnabled,
  setResponseStreamingPreference,
  subscribeResponseStreaming,
} from "../../lib/preferences/response-streaming";
import { splitReplyBubbles, useSplitReplyBubbles } from "../../lib/preferences/split-reply-bubbles";
import { accountRpcQuery, queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { createQueuedSave } from "../../lib/query/queued-save";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { createSettingsPageStyles } from "../../lib/settings/settings-page-styles";
import { openFromSettingsSheet } from "../../lib/settings/settings-sheet";
import { useOrganizations } from "../../lib/spaces/organizations";

let hapticsSaveVersion = 0;

export default function General() {
  const { t } = useLingui();
  const navigation = useNavigation();
  const locale = useUiLocale();
  const router = useRouter();
  const styles = useThemedStyles(createSettingsPageStyles);
  // Read on every visit, so a failed read retries when the page is shown again.
  const organizations = useOrganizations().data?.organizations;
  const meRead = accountRpcQuery("me");
  const { data: me, isLoading: loadingAccount } = useScreenQuery(meRead);
  const admin = me?.serverAdminSetup && serverAdminCopy(me.serverAdminSetup, me.email);
  useLiveStream(useIsFocused());
  const spaceId = useSyncExternalStore(subscribeSpaceSelection, selectedSpaceId);
  const generation = useScreenQuery(
    rpcQuery("botAvatars/generation", undefined, spaceId ?? undefined),
  );
  const designer = useSave({
    target: spaceId ? { scope: "space", spaceId } : undefined,
    save: (userId: string, send) => {
      const apiBase = currentApiBase();
      return avatarDesignerRequest(
        [apiBase, userId, spaceId],
        avatarRequestText(),
        (input) => send("botAvatars/createDesigner", input),
        (threadKey) => readComposerDraft({ apiBase, userId, threadKey }).text,
        (threadKey, text) => writeComposerDraft({ apiBase, userId, threadKey }, text, []),
      );
    },
    onSaved: ({ bot, draftSaved }) => {
      if (!navigation.isFocused()) return;
      if (!draftSaved) Alert.alert(t`This draft will be lost if you restart the app.`);
      openFromSettingsSheet(router, {
        pathname: "/thread",
        params: { botId: bot.id, threadId: bot.threadId },
      });
    },
    onFailed: (error) => {
      if (navigation.isFocused())
        Alert.alert(errorText(error, t`Couldn't start generating avatars`));
    },
  });
  const botStyle = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (botAvatarSet: NonNullable<MobileMe["botAvatarSet"]>, send) => {
      // The answer is the account as saved, so the picker keeps it if the read after it fails.
      queryClient.setQueryData(meRead.queryKey, await send("preferences/update", { botAvatarSet }));
    },
    stale: [meRead.queryKey],
    onFailed: () => Alert.alert(t`Couldn't update bot style`),
  });
  const chatSave = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (chatPreferences: AccountChatPreferencesPatch, send) => {
      queryClient.setQueryData(
        meRead.queryKey,
        await send("preferences/update", { chatPreferences }),
      );
    },
    stale: [meRead.queryKey],
    onFailed: () => Alert.alert(t`Could not save`),
  });
  const { data: appIcon } = useScreenQuery(appIconRead);
  const appearance = getCachedAppearancePreference();
  const theme = getCachedThemePreference();
  const enterToSend = useComposerHardwareEnterPreference();
  const chatSaveDisabled = loadingAccount || chatSave.pending;
  const splitReplies = useSplitReplyBubbles();
  const deviceStreamReplies = useSyncExternalStore(
    subscribeResponseStreaming,
    getCachedResponseStreamingEnabled,
    () => false,
  );
  const loadRemoteImages = useSyncExternalStore(
    subscribeRemoteImages,
    getCachedRemoteImagesEnabled,
    () => false,
  );
  const deviceModelPicker = useSyncExternalStore(
    subscribeComposerModelPicker,
    getCachedComposerModelPicker,
    () => false,
  );
  const hapticsEnabled = useSyncExternalStore(
    subscribeHaptics,
    getHapticsEnabled,
    getHapticsEnabled,
  );
  const [notifications, setNotifications] = useState<LiveNotificationSettings>(
    DEFAULT_LIVE_NOTIFICATION_SETTINGS,
  );
  const [notificationsReady, setNotificationsReady] = useState(Platform.OS !== "android");
  const liveRequested = useRef(notifications.liveConnection);
  const notificationQueue = useRef<ReturnType<
    typeof createQueuedSave<LiveNotificationSettings>
  > | null>(null);
  const [notificationPermission, setNotificationPermission] = useState<string | null>(null);
  const [notificationError, setNotificationError] = useState<string | null>(null);

  function updateHaptics(value: boolean) {
    const version = ++hapticsSaveVersion;
    const isCurrent = () => version === hapticsSaveVersion && getHapticsEnabled() === value;
    void setHapticsEnabled(value).catch(() => {
      if (!isCurrent()) return;
      Alert.alert(t`Haptics`, t`Could not save`, [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Retry`,
          onPress: () => {
            if (isCurrent()) updateHaptics(value);
          },
        },
      ]);
    });
  }

  useEffect(() => {
    if (Platform.OS === "android") {
      void getLiveNotificationSettings()
        .then(setNotifications)
        .catch(() => undefined)
        .finally(() => setNotificationsReady(true));
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadHapticsPreference();
    }, []),
  );

  // Granting notifications in system settings leaves this screen mounted, so the
  // row would keep saying blocked until the app comes back to the foreground.
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android") return;
      let active = true;
      const read = () => {
        void Notifications.getPermissionsAsync()
          .then((permission) => {
            if (active) setNotificationPermission(permission.status);
          })
          .catch(() => undefined);
      };
      read();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") read();
      });
      return () => {
        active = false;
        subscription.remove();
      };
    }, []),
  );

  function updateNotifications(next: LiveNotificationSettings) {
    notificationQueue.current ??= createQueuedSave(notifications, {
      onChange: (settings) => {
        liveRequested.current = settings.liveConnection;
        setNotifications(settings);
      },
      equals: (a, b) =>
        a.liveConnection === b.liveConnection &&
        a.messages === b.messages &&
        a.scheduledTasks === b.scheduledTasks &&
        a.needsAttention === b.needsAttention,
      save: async (settings) => {
        await setLiveNotificationSettings(
          settings,
          currentApiBase(),
          await loadSessionToken(),
          selectedSpaceId() ?? "",
        );
      },
      onSaved: async (settings) => {
        if (
          settings.liveConnection &&
          !(await canPostPromotedNotifications()) &&
          liveRequested.current
        ) {
          await openPromotedNotificationSettings();
        }
        await registerPushToken();
        setNotificationError(null);
      },
      onError: (cause) => setNotificationError(errorText(cause, t`Could not update notifications`)),
    });
    setNotificationError(null);
    notificationQueue.current.update(next);
  }

  const soundSwitch =
    me?.chatPreferences?.notificationSounds === undefined ? null : (
      <SettingsSwitch
        label={t`Notification sounds`}
        value={me.chatPreferences.notificationSounds}
        disabled={chatSaveDisabled}
        onChange={(notificationSounds) => chatSave.run({ notificationSounds })}
      />
    );

  function updateBotStyle(botAvatarSet: MobileMe["botAvatarSet"] | "") {
    if (me && botAvatarSet) botStyle.run(botAvatarSet);
  }

  return (
    <SettingsScreen>
      <View accessibilityLabel={t`Appearance`} style={styles.section}>
        <SettingsLabel>{t`Appearance`}</SettingsLabel>
        <NativeSegmentedControl
          accessibilityLabel={t`Appearance`}
          onChange={(value) => void setAppearancePreference(value)}
          options={[
            { value: "system", label: t`System` },
            { value: "light", label: t`Light` },
            { value: "dark", label: t`Dark` },
          ]}
          value={appearance}
        />
      </View>

      <SettingsGroup>
        {me ? (
          <View style={{ paddingHorizontal: 16, paddingVertical: 4 }}>
            <AvatarPackPicker
              label={t`Bot style`}
              disabled={botStyle.pending || designer.pending}
              onCustom={
                canCreateAvatarDesigner(generation.data) ? () => designer.run(me.userId) : undefined
              }
              onChange={updateBotStyle}
              value={botStyle.pending ? botStyle.input : me.botAvatarSet}
            />
          </View>
        ) : null}
        <View style={{ paddingHorizontal: 16, paddingVertical: 4 }}>
          <ThemePicker
            label={t`Theme`}
            value={theme}
            onChange={(next) => void setThemePreference(next)}
            onCustom={() => {
              if (!hasSavedCustomTheme() && isUiThemeId(theme)) {
                void setCustomTheme(defaultCustomTheme(theme));
              }
              void setThemePreference("custom");
              router.push("/appearance/custom-theme");
            }}
          />
        </View>
      </SettingsGroup>

      {admin ? (
        <SettingsGroup>
          <SettingsRow
            title={admin.title}
            detail={admin.detail}
            onPress={
              admin.command
                ? () => {
                    const command = admin.command;
                    if (!command) return;
                    Alert.alert(admin.action, [admin.instructions, command].join("\n\n"), [
                      { text: t`Cancel`, style: "cancel" },
                      {
                        text: t`Copy command`,
                        onPress: () =>
                          void Clipboard.setStringAsync(command).catch(() =>
                            Alert.alert(t`Couldn't copy command`),
                          ),
                      },
                    ]);
                  }
                : undefined
            }
            chevron={admin.command ? "right" : undefined}
          />
        </SettingsGroup>
      ) : null}
      <SettingsGroup>
        <SettingsRow
          accessibilityRole="button"
          accessibilityLabel={t`Language`}
          accessibilityValue={{ text: APP_LOCALE_LABELS[locale] }}
          chevron="right"
          onPress={() => router.push("/language")}
          title={t`Language`}
          value={APP_LOCALE_LABELS[locale]}
        />
        {appIcon?.supported ? (
          <SettingsRow
            accessibilityRole="button"
            accessibilityLabel={t`App icon`}
            accessibilityValue={{ text: appIconLabel(appIcon.icon) }}
            chevron="right"
            onPress={() => router.push("/app-icon")}
            title={t`App icon`}
            value={appIconLabel(appIcon.icon)}
          />
        ) : null}
        <SettingsSwitch label={t`Haptics`} value={hapticsEnabled} onChange={updateHaptics} />
      </SettingsGroup>

      {Platform.OS === "android" ? (
        <SettingsGroup accessibilityLabel={t`Notifications`} label={t`Notifications`}>
          {notificationPermission === "denied" ? (
            <SettingsRow
              accessibilityRole="button"
              detail={t`Android blocked notifications.`}
              onPress={() => void openLiveNotificationSettings()}
              title={t`Notifications`}
            />
          ) : null}
          <SettingsSwitch
            label={t`Live working status`}
            value={notifications.liveConnection}
            disabled={!notificationsReady}
            onChange={(liveConnection) =>
              void updateNotifications({ ...notifications, liveConnection })
            }
          />
          <SettingsSwitch
            label={t`Agent messages`}
            detail={t`Replies and completed work`}
            value={notifications.messages}
            disabled={!notificationsReady}
            onChange={(messages) => void updateNotifications({ ...notifications, messages })}
          />
          <SettingsSwitch
            label={t`Scheduled tasks`}
            value={notifications.scheduledTasks}
            disabled={!notificationsReady}
            onChange={(scheduledTasks) =>
              void updateNotifications({ ...notifications, scheduledTasks })
            }
          />
          <SettingsSwitch
            label={t`Needs attention`}
            detail={t`Questions, approvals, takeover`}
            value={notifications.needsAttention}
            disabled={!notificationsReady}
            onChange={(needsAttention) =>
              void updateNotifications({ ...notifications, needsAttention })
            }
          />
          {soundSwitch}
          {hasLiveUpdateSettings() ? (
            <SettingsRow
              accessibilityRole="button"
              onPress={() => void openPromotedNotificationSettings()}
              title={t`Live update settings`}
            />
          ) : null}
          <SettingsRow
            accessibilityRole="button"
            onPress={() => void openLiveNotificationSettings()}
            title={t`Notification settings`}
          />
          {notificationError ? <Text style={styles.error}>{notificationError}</Text> : null}
        </SettingsGroup>
      ) : soundSwitch ? (
        <SettingsGroup accessibilityLabel={t`Notifications`} label={t`Notifications`}>
          {soundSwitch}
        </SettingsGroup>
      ) : null}

      {organizations &&
      organizations.length > 1 &&
      me?.chatPreferences?.unifiedInbox !== undefined ? (
        <SettingsGroup label={t`Inbox`}>
          <SettingsSwitch
            label={t`Unified inbox`}
            value={me.chatPreferences.unifiedInbox}
            disabled={chatSaveDisabled}
            onChange={(unifiedInbox) => chatSave.run({ unifiedInbox })}
          />
        </SettingsGroup>
      ) : null}
      <SettingsGroup>
        {me?.chatPreferences?.shortReplies !== undefined ? (
          <SettingsSwitch
            label={t`Short replies in new chats`}
            value={me.chatPreferences.shortReplies}
            disabled={chatSaveDisabled}
            onChange={(shortReplies) => chatSave.run({ shortReplies })}
          />
        ) : null}
        <SettingsSwitch
          label={t`Stream replies`}
          value={me?.chatPreferences?.streamReplies ?? deviceStreamReplies}
          disabled={chatSaveDisabled}
          onChange={(checked) => {
            if (me?.chatPreferences) chatSave.run({ streamReplies: checked });
            else void setResponseStreamingPreference(checked ? "on" : "off");
          }}
        />
        <SettingsSwitch
          label={t`Split bot replies into bubbles`}
          value={splitReplies}
          onChange={(checked) => void splitReplyBubbles.set(checked)}
        />
        <SettingsSwitch
          label={t`Model picker in chat`}
          value={me?.chatPreferences?.composerModelPicker ?? deviceModelPicker}
          disabled={chatSaveDisabled}
          onChange={(checked) => {
            if (me?.chatPreferences) chatSave.run({ composerModelPicker: checked });
            else void setComposerModelPicker(checked);
          }}
        />
        {supportsComposerHardwareEnter ? (
          <SettingsSwitch
            label={t`Send with Enter`}
            detail={t`Hardware keyboard`}
            value={enterToSend}
            onChange={(checked) => void setComposerEnterToSendPreference(checked)}
          />
        ) : null}
        <SettingsSwitch
          label={t`Load web images automatically`}
          value={loadRemoteImages}
          onChange={(checked) => void setRemoteImagesPreference(checked ? "on" : "off")}
        />
        {me?.chatPreferences?.openLinksWithoutPrompt === undefined ? null : (
          <SettingsSwitch
            label={t`Open links without asking`}
            detail={t`A link from a bot can lead somewhere other than it shows.`}
            value={me.chatPreferences.openLinksWithoutPrompt}
            disabled={chatSaveDisabled}
            onChange={(openLinksWithoutPrompt) => chatSave.run({ openLinksWithoutPrompt })}
          />
        )}
        <SettingsRow
          accessibilityRole="button"
          chevron="right"
          onPress={() => router.push("/agent-import")}
          title={t`Import an agent`}
        />
        <SettingsRow
          accessibilityRole="button"
          chevron="right"
          onPress={() => router.push("/ai-data-sharing")}
          title={t`AI data sharing`}
        />
      </SettingsGroup>
    </SettingsScreen>
  );
}
