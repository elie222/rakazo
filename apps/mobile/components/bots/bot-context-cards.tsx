import { useLingui } from "@lingui/react/macro";
import type { ConversationMode } from "@rakazo/contracts";
import { isEmptyBotMemory } from "@rakazo/contracts";
import { shownOpenWork } from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { native, useMobileTokens } from "../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { NativeSymbol } from "../native/native-symbol";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { useTextEditDialog } from "./profile-edit-dialog";

/** A bot's open work, or its memory notes; each shows only once it has something. */
export function BotContextCards({
  botId,
  section,
  conversationMode = "shared",
  canEditBotMemory = true,
}: {
  botId: string;
  section: "work" | "memory";
  conversationMode?: ConversationMode;
  canEditBotMemory?: boolean;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const tokens = useMobileTokens();
  const [allWork, setAllWork] = useState(false);
  const [allDocs, setAllDocs] = useState(false);
  const [allMemberDocs, setAllMemberDocs] = useState(false);
  const isPrivate = conversationMode === "private";
  // Read again on return, so an edited or deleted note shows its saved state.
  const workRead = rpcQuery("scratchpad/list", { botId });
  const workQuery = useScreenQuery(workRead, {
    enabled: section === "work",
    onForeground: false,
  });
  const memberDocsQuery = useScreenQuery(rpcQuery("memory/list", { botId, scope: "member" }), {
    enabled: section === "memory" && isPrivate,
    onForeground: false,
  });
  const docsQuery = useScreenQuery(rpcQuery("memory/list", { botId, scope: "bot" }), {
    enabled: section === "memory",
    onForeground: false,
  });
  const work = (section === "work" && workQuery.data) || [];
  // Parked work waits behind Show more, so what is still open leads the list.
  const shownWork = shownOpenWork(work, allWork);
  const memberDocs = useMemo(
    () => (section === "memory" && isPrivate ? (memberDocsQuery.data ?? []) : []),
    [section, isPrivate, memberDocsQuery.data],
  );
  const docs = useMemo(
    () =>
      (section === "memory" ? (docsQuery.data ?? []) : []).filter((doc) => !isEmptyBotMemory(doc)),
    [section, docsQuery.data],
  );
  const change = useSave({
    save: async (
      action:
        | { kind: "create"; title: string }
        | { kind: "complete"; itemId: string }
        | { kind: "reopen"; itemId: string },
      send,
    ) => {
      if (action.kind === "create") {
        const item = await send("scratchpad/create", { botId, title: action.title });
        await writeSaved(queryClient, workRead.queryKey, (items) => [item, ...(items ?? [])]);
      } else if (action.kind === "reopen") {
        const item = await send("scratchpad/update", { itemId: action.itemId, status: "open" });
        // Just updated, so it leads the list, as the server orders it.
        await writeSaved(queryClient, workRead.queryKey, (items) => [
          item,
          ...(items ?? []).filter((entry) => entry.id !== item.id),
        ]);
      } else {
        await send("scratchpad/update", { itemId: action.itemId, status: "done" });
        await writeSaved(queryClient, workRead.queryKey, (items) =>
          (items ?? []).filter((entry) => entry.id !== action.itemId),
        );
      }
    },
  });
  // A failed add or complete is not shown again on return, as the lists are read again then.
  const { reset } = change;
  useFocusEffect(useCallback(() => reset(), [reset]));
  const busy = change.pending;
  const readError =
    section === "work" ? workQuery.error : (memberDocsQuery.error ?? docsQuery.error);
  const failure = change.error ?? readError;
  const error = failure ? errorText(failure) : null;
  const addWork = useTextEditDialog(t`Add open work`, 200);
  function createWork(title: string) {
    if (title && !busy) change.run({ kind: "create", title });
  }
  const heading = { color: tokens.mutedForeground, fontSize: 12, fontWeight: "500" as const };
  const card = { backgroundColor: native.fill, borderRadius: 12, padding: 16, gap: 12 };
  return (
    <>
      {work.length ? (
        <View style={{ marginTop: 24 }}>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 8,
              paddingEnd: 16,
            }}
          >
            <Text accessibilityRole="header" style={heading}>
              {t`Open work`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t`Add open work`}
              style={{
                minHeight: 44,
                minWidth: 44,
                justifyContent: "center",
                alignItems: "flex-end",
              }}
              onPress={() => addWork.ask("", createWork)}
            >
              <NativeSymbol ios="plus" android="add" size={18} color={tokens.mutedForeground} />
            </Pressable>
          </View>
          <View style={card}>
            {shownWork.map((item) => (
              <View
                key={item.id}
                style={{ minHeight: 44, flexDirection: "row", gap: 12, alignItems: "center" }}
              >
                <Pressable
                  accessibilityLabel={`${t`Complete`} ${item.title}`}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: false }}
                  hitSlop={11}
                  style={{
                    width: 22,
                    minHeight: 22,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  disabled={busy}
                  onPress={() => change.run({ kind: "complete", itemId: item.id })}
                >
                  <NativeSymbol
                    ios="circle"
                    android="ellipse-outline"
                    size={22}
                    color={tokens.mutedForeground}
                  />
                </Pressable>
                <View style={{ flex: 1 }}>
                  <Text
                    style={{
                      color: item.status === "parked" ? tokens.mutedForeground : tokens.foreground,
                      fontSize: 14,
                    }}
                  >
                    {item.title}
                  </Text>
                  {item.notes ? (
                    <Text style={{ color: tokens.mutedForeground, fontSize: 12, marginTop: 4 }}>
                      {item.notes}
                    </Text>
                  ) : null}
                </View>
                {item.status === "parked" ? (
                  <Pressable
                    accessibilityLabel={`${t`Reopen`} ${item.title}`}
                    accessibilityRole="button"
                    hitSlop={11}
                    disabled={busy}
                    onPress={() => change.run({ kind: "reopen", itemId: item.id })}
                  >
                    <NativeSymbol
                      ios="arrow.uturn.backward"
                      android="arrow-undo-outline"
                      size={18}
                      color={tokens.mutedForeground}
                    />
                  </Pressable>
                ) : null}
              </View>
            ))}
            {work.length > shownWork.length ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setAllWork(true)}
                style={{ minHeight: 44, alignItems: "center", justifyContent: "center" }}
              >
                <Text style={{ color: tokens.mutedForeground }}>{t`Show more`}</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
      {addWork.dialog}
      {memberDocs.length ? (
        <View style={{ marginTop: section === "memory" ? 0 : 24 }}>
          <SettingsGroup label={t`Your private memory`}>
            {(allMemberDocs ? memberDocs : memberDocs.slice(0, 5)).map((doc) => (
              <SettingsRow
                key={doc.id}
                accessibilityRole="button"
                title={doc.path}
                chevron="right"
                onPress={() =>
                  router.push({
                    pathname: "/memory-note",
                    params: { id: doc.id, botId, scope: "member" },
                  })
                }
              />
            ))}
            {!allMemberDocs && memberDocs.length > 5 ? (
              <SettingsRow
                key="show-more-member"
                accessibilityRole="button"
                title={t`Show more`}
                dimmed
                onPress={() => setAllMemberDocs(true)}
              />
            ) : null}
          </SettingsGroup>
        </View>
      ) : null}
      {docs.length ? (
        <View style={{ marginTop: section === "memory" && !memberDocs.length ? 0 : 24 }}>
          <SettingsGroup label={isPrivate ? t`Bot memory` : t`Memory`}>
            {(allDocs ? docs : docs.slice(0, 5)).map((doc) => (
              <SettingsRow
                key={doc.id}
                accessibilityRole="button"
                title={doc.path}
                chevron="right"
                onPress={() =>
                  router.push({
                    pathname: "/memory-note",
                    params: {
                      id: doc.id,
                      botId,
                      ...(isPrivate ? { scope: "bot" } : {}),
                      ...(isPrivate && !canEditBotMemory ? { readOnly: "1" } : {}),
                    },
                  })
                }
              />
            ))}
            {!allDocs && docs.length > 5 ? (
              <SettingsRow
                key="show-more"
                accessibilityRole="button"
                title={t`Show more`}
                dimmed
                onPress={() => setAllDocs(true)}
              />
            ) : null}
          </SettingsGroup>
        </View>
      ) : null}
      {error ? <Text style={{ color: tokens.destructive, marginTop: 16 }}>{error}</Text> : null}
    </>
  );
}
