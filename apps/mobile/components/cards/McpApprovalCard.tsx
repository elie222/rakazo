import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { errorCode, mcpAppLogo, mcpPresetLogo, mcpPresetSite } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import type { ViewProps } from "react-native";
import { Alert, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { signInToMcpServer } from "../../lib/integrations/mcp-oauth";
import { useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { PluginIcon } from "../integrations/plugin-icon";
import { NativeActionButton } from "../native/native-action-button";
import { ThreadCard } from "./ThreadCard";

const styles = StyleSheet.create({
  actions: { alignItems: "center", gap: 4 },
  header: { alignItems: "center", flexDirection: "row", gap: 12 },
  headline: { flex: 1, gap: 2 },
  summary: typeScale.secondary,
  title: typeScale.cardTitle,
});

export function McpApprovalCard({
  botId,
  threadId,
  messageId,
  block,
  accessibilityActions,
  onAccessibilityAction,
}: {
  botId: string;
  threadId?: string;
  messageId?: string;
  block: Extract<MessageBlock, { kind: "mcp_approval" }>;
  accessibilityActions?: ViewProps["accessibilityActions"];
  onAccessibilityAction?: ViewProps["onAccessibilityAction"];
}) {
  const { t } = useLingui();
  const readOnly = useThreadReadOnly();
  const tokens = useMobileTokens();
  const [localStatus, setLocalStatus] = useState<"pending" | "connected" | "dismissed">("pending");
  const signIn = useRef<AbortController | null>(null);
  const card = threadId && messageId ? { botId, threadId, messageId } : undefined;
  const answer = useSave({
    save: async (action: "approve" | "dismiss", send): Promise<typeof localStatus> => {
      const input = { botId, serverId: block.serverId, threadId, messageId };
      if (action === "dismiss") {
        await send("mcp/assignments/dismiss", input);
        return "dismissed";
      }
      if (block.needsOAuth) {
        if (!card) return "pending";
        const controller = new AbortController();
        signIn.current = controller;
        const result = await signInToMcpServer(
          send,
          block.serverId,
          block.endpoint ?? undefined,
          controller.signal,
          undefined,
          card,
        );
        if (controller.signal.aborted || result === "cancelled") return "pending";
      }
      await send("mcp/assignments/approve", input);
      return "connected";
    },
    onSaved: setLocalStatus,
    onFailed: (reason, action) => {
      const title =
        action === "approve" ? t`Could not approve this server` : t`Could not complete action`;
      const message = errorText(reason, t`Please try again.`);
      if (
        action === "approve" &&
        block.needsOAuth &&
        errorCode(reason) === MCP_OAUTH_CLIENT_REQUIRED
      ) {
        Alert.alert(title, message, [
          { text: t`Cancel`, style: "cancel" },
          {
            text: t`Open settings`,
            onPress: () => router.push({ pathname: "/mcp-server", params: { id: block.serverId } }),
          },
        ]);
      } else {
        Alert.alert(title, message);
      }
    },
  });
  useEffect(() => {
    if (block.status === "connected" || block.status === "dismissed") return;
    setLocalStatus((current) =>
      current === "connected" || current === "dismissed" ? "pending" : current,
    );
    return () => signIn.current?.abort();
  }, [block.status]);
  const status = block.status && block.status !== "pending" ? block.status : localStatus;
  const summary = block.endpoint ?? `stdio (${block.transport})`;

  function submit(action: "approve" | "dismiss") {
    if (!readOnly && status === "pending") answer.run(action);
  }

  return (
    <ThreadCard gap={8} accessibilityLabel={t`${ph({ name: block.name })} connection`}>
      <View style={styles.header}>
        <PluginIcon
          name={block.name}
          logo={mcpAppLogo(block.endpoint ?? null) ?? mcpPresetLogo(block.endpoint) ?? null}
          site={mcpPresetSite(block.endpoint) ?? block.endpoint}
          size={40}
        />
        <View style={styles.headline}>
          <Text
            accessibilityActions={accessibilityActions}
            onAccessibilityAction={onAccessibilityAction}
            style={[styles.title, { color: tokens.foreground }]}
          >
            {block.name}
          </Text>
          <Text style={[styles.summary, { color: tokens.mutedForeground }]}>{summary}</Text>
        </View>
        {status === "connected" ? (
          <Text style={{ color: tokens.success, ...typeScale.secondary }}>{t`Connected`}</Text>
        ) : status === "pending" && !readOnly ? (
          <View style={styles.actions}>
            <NativeActionButton
              label={t`Connect`}
              fill={false}
              busy={answer.pending}
              disabled={answer.pending || (block.needsOAuth && !card)}
              onPress={() => submit("approve")}
            />
            <NativeActionButton
              label={t`Not now`}
              fill={false}
              prominence="secondary"
              disabled={answer.pending}
              onPress={() => submit("dismiss")}
            />
          </View>
        ) : null}
      </View>
      {status === "dismissed" ? (
        <Text
          style={{ color: tokens.mutedForeground, ...typeScale.secondary }}
        >{t`Dismissed. Reconnect anytime from MCP settings.`}</Text>
      ) : null}
    </ThreadCard>
  );
}
