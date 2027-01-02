import { useLingui } from "@lingui/react/macro";
import { Stack, useNavigation } from "expo-router";
import { HeaderBackButton } from "expo-router/react-navigation";
import { useEffect } from "react";
import { Platform } from "react-native";
import { floatingHeaderOptions, glassHeaderOptions } from "../../components/native/glass-title";
import { native, useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { registerSettingsSheet, settingsSheetCloser } from "../../lib/settings/settings-sheet";

/** Settings pages share one stack, which the root layout presents as a sheet on iOS. */
export default function SettingsLayout() {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const resolved = useResolvedAppearance();
  const sheet = useNavigation();
  const close = settingsSheetCloser(sheet);

  useEffect(() => registerSettingsSheet(settingsSheetCloser(sheet)), [sheet]);

  return (
    <Stack
      screenOptions={({ navigation, route }) => ({
        headerStyle: { backgroundColor: tokens.background },
        ...floatingHeaderOptions(),
        headerTintColor: tokens.foreground,
        headerShadowVisible: false,
        headerBackButtonDisplayMode: "minimal",
        statusBarStyle: resolved === "light" ? "dark" : "light",
        contentStyle: { backgroundColor: String(native.page) },
        // The first page closes the sheet, or returns Home when opened by a cold deep link.
        // The inner stack has no native back arrow on its first page.
        ...(navigation.getState().routes[0]?.key === route.key
          ? Platform.OS === "ios"
            ? {
                unstable_headerLeftItems: () => [
                  {
                    type: "button" as const,
                    label: t`Dismiss`,
                    icon: { type: "sfSymbol" as const, name: "xmark" as const },
                    onPress: close,
                  },
                ],
              }
            : {
                headerBackVisible: false,
                headerLeft: ({ tintColor }) => (
                  <HeaderBackButton
                    accessibilityLabel={t`Back`}
                    displayMode="minimal"
                    tintColor={tintColor}
                    onPress={close}
                  />
                ),
              }
          : null),
      })}
    >
      <Stack.Screen
        name="account"
        options={{
          ...glassHeaderOptions(t`Settings`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="general"
        options={{
          ...glassHeaderOptions(t`General`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="profile"
        options={{
          ...glassHeaderOptions(t`Account`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen name="ai-data-sharing" options={glassHeaderOptions(t`AI data sharing`)} />
      <Stack.Screen
        name="agent-import"
        options={{
          ...glassHeaderOptions(t`Import an agent`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen name="archived-bots" options={{ title: t`Archived` }} />
      <Stack.Screen name="change-password" options={{ title: t`Change password` }} />
      <Stack.Screen
        name="feedback/index"
        options={{
          ...glassHeaderOptions(t`Send feedback`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen name="signup-survey" options={{ headerShown: false }} />
      <Stack.Screen name="onboarding/apps" options={{ headerShown: false }} />
      <Stack.Screen name="language" options={glassHeaderOptions(t`Language`)} />
      <Stack.Screen
        name="appearance/custom-theme"
        options={{
          ...glassHeaderOptions(t`Custom theme`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen name="app-icon" options={glassHeaderOptions(t`App icon`)} />
      <Stack.Screen name="model-picker" options={glassHeaderOptions(t`Model`)} />
      <Stack.Screen name="model-connection" options={glassHeaderOptions(t`Model`)} />
      <Stack.Screen name="model-settings" options={glassHeaderOptions(t`Model`)} />
      <Stack.Screen name="billing" options={glassHeaderOptions(t`Billing`)} />
      <Stack.Screen
        name="computers"
        options={{
          ...glassHeaderOptions(t`Computers`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen name="this-phone" options={glassHeaderOptions(t`This phone`)} />
      <Stack.Screen name="models" options={glassHeaderOptions(t`Models`)} />
      <Stack.Screen name="voice" options={glassHeaderOptions(t`Voice`)} />
      <Stack.Screen name="wallet" options={glassHeaderOptions(t`Wallet`)} />
      <Stack.Screen name="spending-limit" options={glassHeaderOptions(t`Spending limit`)} />
      <Stack.Screen
        name="approvals"
        options={{
          ...glassHeaderOptions(t`Rules`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="approval-rule-add"
        options={{
          ...glassHeaderOptions(t`Add rule`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="vault"
        options={{
          ...glassHeaderOptions(t`Vault`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="space"
        // Named after the Space it opened from.
        options={({ route }) => ({
          ...glassHeaderOptions((route.params as { name?: string } | undefined)?.name ?? t`Space`),
          contentStyle: { backgroundColor: native.groupedPage },
        })}
      />
      <Stack.Screen
        name="spaces"
        options={{
          ...glassHeaderOptions(t`Spaces`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="organization/index"
        options={{
          ...glassHeaderOptions(t`Organization`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="organization/members"
        options={{
          ...glassHeaderOptions(t`Members`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="organization/activity"
        options={{
          ...glassHeaderOptions(t`Activity log`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="organization/models"
        options={{
          ...glassHeaderOptions(t`Models`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen
        name="organization/integrations"
        options={{
          ...glassHeaderOptions(t`Integrations`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen name="messaging" options={glassHeaderOptions(t`Messaging`)} />
      <Stack.Screen
        name="labs"
        options={{
          ...glassHeaderOptions(t`Labs`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen name="team-conversation" />
      <Stack.Screen name="integrations" options={glassHeaderOptions(t`Integrations`)} />
      <Stack.Screen name="skills" options={glassHeaderOptions(t`Skills`)} />
      <Stack.Screen name="bot-templates" options={glassHeaderOptions(t`Bot templates`)} />
      <Stack.Screen
        name="bot-templates/share"
        options={{
          ...glassHeaderOptions(t`Share as template`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      {/* The template's name heads the page itself. */}
      <Stack.Screen
        name="bot-template"
        options={{
          ...glassHeaderOptions(""),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      {/* Titled by the screen once the skill loads. */}
      <Stack.Screen name="skill" options={glassHeaderOptions("")} />
      <Stack.Screen name="skill/changes" options={glassHeaderOptions(t`Changes`)} />
      <Stack.Screen
        name="memory"
        options={{
          ...glassHeaderOptions(t`Memory`),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      {/* Titled by the screen once the note loads. */}
      <Stack.Screen name="memory-note" options={glassHeaderOptions("")} />
      <Stack.Screen
        name="plugin"
        // Named after the plugin it opened.
        options={({ route }) =>
          glassHeaderOptions((route.params as { name?: string } | undefined)?.name ?? "")
        }
      />
      {/* Titled by the screen once the server loads. */}
      <Stack.Screen
        name="mcp-server"
        options={{
          ...glassHeaderOptions(""),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      {/* Titled by the screen once the source loads. */}
      <Stack.Screen
        name="tool-source"
        options={{
          ...glassHeaderOptions(""),
          contentStyle: { backgroundColor: native.groupedPage },
        }}
      />
      <Stack.Screen name="integration-setup" options={glassHeaderOptions(t`Server integrations`)} />
    </Stack>
  );
}
