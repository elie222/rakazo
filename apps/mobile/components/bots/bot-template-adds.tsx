import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown, LinkFaviconsContext, RemoteImagesContext } from "@rakazo/chat-ui/native";
import type { BotTemplate } from "@rakazo/contracts";
import {
  botTemplateApps,
  botTemplateInstructionsText,
  botTemplateSkillText,
  formatCron,
} from "@rakazo/core";
import { cronLabels } from "@rakazo/i18n/cron";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { useUiLocale } from "../../lib/i18n/i18n";
import { useMobileTokens, useResolvedAppearance, useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery } from "../../lib/query/query";
import { ConnectorIcon } from "../integrations/connector-icon";
import { SkillSymbol } from "../integrations/skill-symbol";
import { NativeSymbol } from "../native/native-symbol";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";

type AddedRow = { key: string; title: string; detail: string; body: string; icon: ReactNode };

/** Everything a template adds, and the apps it asks for: what someone sees before creating it. */
export function BotTemplateAdds({
  name,
  template,
}: {
  name: string;
  template: Pick<BotTemplate, "description" | "instructions" | "skills" | "routines" | "apps">;
}) {
  const styles = useThemedStyles(createStyles);
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const { t } = useLingui();
  const locale = useUiLocale();
  const [expanded, setExpanded] = useState<string | null>(null);
  const catalog = useQuery(
    { ...rpcQuery("connections/catalog", {}), enabled: template.apps.length > 0 },
    queryClient,
  );
  const apps = botTemplateApps(template, catalog.data ?? []);
  const labels = cronLabels(locale);
  const rows: AddedRow[] = [
    {
      key: "bot",
      title: name,
      detail: t`Instructions`,
      body: botTemplateInstructionsText(template),
      icon: <NativeSymbol ios="text.alignleft" android="reader-outline" size={16} />,
    },
    ...template.skills.map((skill) => ({
      key: `skill:${skill.name}`,
      title: skill.name,
      detail: t`Skill`,
      body: botTemplateSkillText(skill),
      icon: <SkillSymbol size={16} />,
    })),
    ...template.routines.map((routine, index) => ({
      key: `routine:${index}`,
      title: routine.name,
      detail: t`${ph({ schedule: routine.crons.map((cron) => formatCron(cron, labels)).join(", ") })}, paused until you turn it on`,
      body: routine.prompt,
      icon: <NativeSymbol ios="clock" android="time-outline" size={16} />,
    })),
  ];

  return (
    <>
      <SettingsGroup label={t`Adds`}>
        {rows.flatMap((row) => {
          const open = expanded === row.key;
          return [
            <SettingsRow
              key={row.key}
              accessibilityRole="button"
              accessibilityState={{ expanded: open }}
              title={row.title}
              detail={row.detail}
              leading={row.icon}
              chevron={open ? "down" : "right"}
              onPress={() => setExpanded(open ? null : row.key)}
            />,
            ...(open
              ? [
                  <View key={`${row.key}:body`} style={styles.body}>
                    <LinkFaviconsContext.Provider value={null}>
                      <RemoteImagesContext.Provider value={false}>
                        <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
                          {row.body}
                        </ChatMarkdown>
                      </RemoteImagesContext.Provider>
                    </LinkFaviconsContext.Provider>
                  </View>,
                ]
              : []),
          ];
        })}
      </SettingsGroup>
      {apps.length ? (
        <SettingsGroup label={t`Works with`}>
          {apps.map((app) => (
            <SettingsRow
              key={app.slug}
              title={app.name}
              leading={<ConnectorIcon name={app.name} logo={app.logo} size={28} />}
              trailing={
                app.connected ? (
                  <View accessible accessibilityLabel={t`Connected`}>
                    <NativeSymbol
                      ios="checkmark.circle.fill"
                      android="checkmark-circle"
                      size={18}
                      color={tokens.success}
                    />
                  </View>
                ) : null
              }
            />
          ))}
        </SettingsGroup>
      ) : null}
    </>
  );
}

function createStyles() {
  return StyleSheet.create({
    body: { paddingHorizontal: 16, paddingBottom: 14, paddingTop: 10 },
  });
}
