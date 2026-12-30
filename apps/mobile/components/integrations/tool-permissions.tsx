import { useLingui } from "@lingui/react/macro";
import type { AppPermissionTool, AppToolPermissionChange } from "@rakazo/core";
import { appToolPermissions } from "@rakazo/i18n/approval-action";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useThemedStyles } from "../../lib/native/native";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ErrorText } from "../ui/error-text";
import { MenuPicker } from "../ui/menu-picker";
import { Chevron } from "../ui/row-accessories";
import { createIntegrationsStyles } from "./integrations-styles";

export function ToolPermissions({
  tools,
  slug,
  compact = false,
}: {
  tools: AppPermissionTool[];
  slug: string;
  compact?: boolean;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createIntegrationsStyles);
  const [open, setOpen] = useState({ reads: false, other: false });
  const permissionsRead = rpcQuery("approvalRules/effective", {});
  const permissions = useScreenQuery(permissionsRead);
  const snapshot = permissions.data;
  const { options, groups, compactTools, toolInfo, save, onFailed } = appToolPermissions(
    permissions,
    tools,
    slug,
  );
  const change = useSave({
    save: (selection: AppToolPermissionChange, send) =>
      save(selection, {
        remove: (input) => send("approvalRules/remove", input),
        set: (input) => send("approvalRules/set", input),
      }),
    stale: [permissionsRead.queryKey, rpcQuery("approvalRules/list", {}).queryKey],
    onFailed,
  });
  const loadError = permissions.error;
  const disabled = !snapshot || permissions.isFetching || Boolean(loadError) || change.pending;
  const choices = options.map(({ value, ...option }) => ({ key: value, ...option }));
  const failure = change.error ?? loadError;

  const renderTool = (tool: AppPermissionTool) => {
    const { key, label, description, value } = toolInfo(tool);
    return (
      <View key={key ?? tool.name} style={styles.toolsToggle}>
        <View style={styles.toolSummary}>
          <Text style={styles.toolName}>{label}</Text>
          {!compact && description ? (
            <Text numberOfLines={2} style={styles.secondary}>
              {description}
            </Text>
          ) : null}
        </View>
        {key ? (
          <View style={styles.toolPicker}>
            <MenuPicker
              label={label}
              menuTitle={compact ? description || undefined : undefined}
              choices={choices}
              value={value}
              disabled={disabled}
              plain
              showLabel={false}
              onChange={(value) => {
                const choice = choices.find((entry) => entry.key === value);
                if (choice && !choice.disabled) change.run({ key, permission: choice.key });
              }}
            />
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View style={!compact && styles.card}>
      {!compact ? <Text style={styles.section}>{t`Tool permissions`}</Text> : null}
      {!compact && (open.reads || open.other) ? (
        <Text style={styles.secondary}>{t`Other approval rules still apply.`}</Text>
      ) : null}
      {snapshot?.mode === "never" ? (
        <Text style={styles.secondary}>{t`Only Block rules apply in Never ask.`}</Text>
      ) : null}
      {compact
        ? compactTools.map(renderTool)
        : groups.map(({ key: group, title, tools }) => {
            return (
              <View key={group}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: open[group] }}
                  onPress={() => setOpen((current) => ({ ...current, [group]: !current[group] }))}
                  style={styles.toolsToggle}
                >
                  <Text style={styles.title}>{title}</Text>
                  <Chevron expanded={open[group]} />
                </Pressable>
                {open[group] ? <View style={styles.toolsBody}>{tools.map(renderTool)}</View> : null}
              </View>
            );
          })}
      {failure ? (
        <ErrorText>
          {errorText(
            failure,
            change.error ? t`Could not save permission` : t`Could not load permissions`,
          )}
        </ErrorText>
      ) : null}
    </View>
  );
}
