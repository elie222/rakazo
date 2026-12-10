import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback } from "react";
import { StyleSheet } from "react-native";
import { BotTemplateIcon } from "../../components/bots/bot-template-icon";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { errorText } from "../../lib/api/user-error";
import { botTemplateCopy } from "../../lib/bots/bot-template-copy";
import { useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery } from "../../lib/query/query";

/** Ready-made bots; each one's page shows an example of what it sends. */
export default function BotTemplatesScreen() {
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const templates = useQuery(rpcQuery("bots/templates"), queryClient);
  const { refetch } = templates;
  const open = (id: string) => router.push({ pathname: "/bot-template", params: { id } });

  // A bot made from a template, or deleted since, changes what each one opens.
  useFocusEffect(
    useCallback(() => {
      void refetch();
    }, [refetch]),
  );

  return (
    <SettingsScreen contentContainerStyle={styles.content}>
      {templates.error && !templates.data ? (
        <LoadFailure
          message={errorText(templates.error, t`Could not load templates`)}
          onRetry={() => void refetch()}
        />
      ) : null}
      {templates.isPending ? <LoadingIndicator accessibilityLabel={t`Loading…`} /> : null}
      {templates.data?.length ? (
        <SettingsGroup>
          {templates.data.map((template) => {
            const { name, summary } = botTemplateCopy(template);
            return (
              <SettingsRow
                key={template.id}
                testID="bot-template-row"
                accessibilityRole="button"
                title={name}
                detail={summary}
                leading={<BotTemplateIcon id={template.id} />}
                chevron="right"
                onPress={() => open(template.id)}
              />
            );
          })}
        </SettingsGroup>
      ) : null}
    </SettingsScreen>
  );
}

function createStyles() {
  return StyleSheet.create({
    content: { padding: 16, gap: 14 },
  });
}
