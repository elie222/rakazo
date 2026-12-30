import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown, LinkFaviconsContext, RemoteImagesContext } from "@rakazo/chat-ui/native";
import type { Bot, BotTemplateListing } from "@rakazo/contracts";
import { isBotTemplateChanged } from "@rakazo/contracts";
import { botTemplateCopy } from "@rakazo/i18n/bot-template-copy";
import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { Alert, StyleSheet, Text, View } from "react-native";
import { BotTemplateAdds } from "../../components/bots/bot-template-adds";
import { BotTemplateIcon } from "../../components/bots/bot-template-icon";
import { NativeActionButton } from "../../components/native/native-action-button";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { errorText } from "../../lib/api/user-error";
import {
  native,
  useMobileTokens,
  useResolvedAppearance,
  useThemedStyles,
} from "../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import type { SearchInboxSession } from "../../lib/search/search-inbox";
import { addToSearchInbox, searchInboxSession } from "../../lib/search/search-inbox";
import { openFromSettingsSheet } from "../../lib/settings/settings-sheet";

/** One template: what it sends, what it adds, and the apps it works with. */
export default function BotTemplateScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const templates = useQuery(rpcQuery("bots/templates"), queryClient);
  const template = templates.data?.find((item) => item.id === id);

  return (
    <SettingsScreen contentContainerStyle={styles.content}>
      {template ? (
        <TemplateDetail template={template} onChanged={() => void templates.refetch()} />
      ) : templates.isPending ? (
        <LoadingIndicator accessibilityLabel={t`Loading…`} />
      ) : templates.isError ? (
        <LoadFailure
          message={errorText(templates.error, t`Could not load templates`)}
          onRetry={() => void templates.refetch()}
        />
      ) : (
        <Text style={styles.secondary}>{t`This template is no longer available.`}</Text>
      )}
    </SettingsScreen>
  );
}

function TemplateDetail({
  template,
  onChanged,
}: {
  template: BotTemplateListing;
  onChanged: () => void;
}) {
  const router = useRouter();
  const navigation = useNavigation();
  const styles = useThemedStyles(createStyles);
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const { t } = useLingui();
  const { name, summary, sample } = botTemplateCopy(template);
  const { botId } = template;

  function openBot(bot: Pick<Bot, "id" | "name">) {
    // The chat is not a settings page, so it opens on the root stack once the sheet closes.
    openFromSettingsSheet(router, {
      pathname: "/thread",
      params: { botId: bot.id, name: bot.name },
    });
  }

  const open = useSave({
    save: async (
      { existingId }: { existingId: string | null; askedIn: SearchInboxSession },
      send,
    ) =>
      existingId
        ? queryClient.fetchQuery({ ...rpcQuery("bots/get", { botId: existingId }), staleTime: 0 })
        : (
            await send("bots/createFromTemplate", {
              templateId: template.id,
              version: template.version,
              name,
            })
          ).bot,
    onSaved: (bot, { askedIn }) => {
      // An answer that lands once the screen is covered doesn't open its bot from elsewhere.
      if (!navigation.isFocused()) return;
      addToSearchInbox({ kind: "bot", bot }, askedIn);
      openBot(bot);
    },
    onFailed: (cause, { existingId }) => {
      if (!navigation.isFocused()) return;
      if (existingId) {
        Alert.alert(t`Could not load bot`, errorText(cause, t`Try again.`));
        // The listed bot may have been deleted since the template opened.
        onChanged();
      } else if (isBotTemplateChanged(cause)) {
        Alert.alert(t`This template was just updated. Check it again.`);
        onChanged();
      } else Alert.alert(t`Could not create the bot`, errorText(cause, t`Try again.`));
    },
  });

  return (
    <>
      <View style={styles.header}>
        <BotTemplateIcon id={template.id} size={56} />
        <View style={styles.grow}>
          <Text accessibilityRole="header" style={styles.name}>
            {name}
          </Text>
          <Text style={styles.secondary}>{summary}</Text>
          {template.community ? (
            <Text style={styles.secondary}>{t`Shared on this server`}</Text>
          ) : null}
        </View>
      </View>
      <NativeActionButton
        label={botId ? t`Open` : t`Create bot`}
        busy={open.pending}
        onPress={() => open.run({ existingId: botId, askedIn: searchInboxSession() })}
      />
      {sample ? (
        <View style={styles.sample}>
          <LinkFaviconsContext.Provider value={null}>
            <RemoteImagesContext.Provider value={false}>
              <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
                {sample}
              </ChatMarkdown>
            </RemoteImagesContext.Provider>
          </LinkFaviconsContext.Provider>
        </View>
      ) : null}
      <BotTemplateAdds name={name} template={template} />
    </>
  );
}

function createStyles() {
  return StyleSheet.create({
    content: { padding: 20, gap: 20 },
    header: { flexDirection: "row", alignItems: "center", gap: 14 },
    grow: { flex: 1, gap: 2, minWidth: 0 },
    name: { color: native.label, fontSize: 22, fontWeight: "600" },
    secondary: { color: native.secondaryLabel, fontSize: 15 },
    sample: {
      paddingHorizontal: 16,
      paddingVertical: 12,
      borderRadius: 16,
      borderCurve: "continuous",
      backgroundColor: native.groupedCell,
    },
  });
}
