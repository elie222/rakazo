import { useLingui } from "@lingui/react/macro";
import type { ConversationMode } from "@rakazo/contracts";
import { isEmptyBotMemory } from "@rakazo/contracts";
import { isServerUnreachable, shownOpenWork } from "@rakazo/core";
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

function reportableReadError(error: Error | null, hasVisibleItems: boolean): Error | null {
  return !hasVisibleItems && error && !isServerUnreachable(error) ? error : null;
}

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
  const tokens = useMobileTokens();
  const [allWork, setAllWork] = useState(false);
  const [expandedWork, setExpandedWork] = useState<string | null>(null);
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
        const item = await send("scratchpad/create", {
          botId,
          title: action.title,
          conversationMode,
        });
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
  // Passive reads stay quiet while offline or when cached items are already on screen; they
  // recover once the server answers again. Explicit adds, completes, and reopens still report.
  const readError =
    section === "work"
      ? reportableReadError(workQuery.error, work.length > 0)
      : ((isPrivate ? reportableReadError(memberDocsQuery.error, memberDocs.length > 0) : null) ??
        reportableReadError(docsQuery.error, docs.length > 0));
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
                <Pressable
                  style={{ flex: 1, flexDirection: "row", alignItems: "flex-start", gap: 4 }}
                  disabled={!item.notes}
                  accessibilityRole={item.notes ? "button" : undefined}
                  accessibilityState={
                    item.notes ? { expanded: expandedWork === item.id } : undefined
                  }
                  onPress={() => setExpandedWork(expandedWork === item.id ? null : item.id)}
                >
                  <View style={{ flex: 1 }}>
                    <Text
                      numberOfLines={item.notes && expandedWork !== item.id ? 2 : undefined}
                      style={{
                        color:
                          item.status === "parked" ? tokens.mutedForeground : tokens.foreground,
                        fontSize: 14,
                      }}
                    >
                      {item.title}
                    </Text>
                    {item.notes && expandedWork === item.id ? (
                      <Text style={{ color: tokens.mutedForeground, fontSize: 12, marginTop: 4 }}>
                        {item.notes}
                      </Text>
                    ) : null}
                  </View>
                  {item.notes ? (
                    <NativeSymbol
                      ios={expandedWork === item.id ? "chevron.up" : "chevron.down"}
                      android={expandedWork === item.id ? "chevron-up" : "chevron-down"}
                      size={14}
                      color={tokens.mutedForeground}
                    />
                  ) : null}
                </Pressable>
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
      <MemoryGroup
        label={t`Your private memory`}
        docs={memberDocs}
        first={section === "memory"}
        params={{ botId, scope: "member" }}
      />
      <MemoryGroup
        label={isPrivate ? t`Bot memory` : t`Memory`}
        docs={docs}
        first={section === "memory" && !memberDocs.length}
        params={{
          botId,
          ...(isPrivate ? { scope: "bot" } : {}),
          ...(isPrivate && !canEditBotMemory ? { readOnly: "1" } : {}),
        }}
      />
      {error ? <Text style={{ color: tokens.destructive, marginTop: 16 }}>{error}</Text> : null}
    </>
  );
}

/** A list of memory notes that opens each one, with the rest behind Show more. */
function MemoryGroup({
  label,
  docs,
  first,
  params,
}: {
  label: string;
  docs: ReadonlyArray<{ id: string; path: string }>;
  first: boolean;
  params: Record<string, string>;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const [all, setAll] = useState(false);
  if (!docs.length) return null;
  return (
    <View style={{ marginTop: first ? 0 : 24 }}>
      <SettingsGroup label={label}>
        {(all ? docs : docs.slice(0, 5)).map((doc) => (
          <SettingsRow
            key={doc.id}
            accessibilityRole="button"
            title={doc.path}
            chevron="right"
            onPress={() =>
              router.push({ pathname: "/memory-note", params: { id: doc.id, ...params } })
            }
          />
        ))}
        {!all && docs.length > 5 ? (
          <SettingsRow
            key="show-more"
            accessibilityRole="button"
            title={t`Show more`}
            dimmed
            onPress={() => setAll(true)}
          />
        ) : null}
      </SettingsGroup>
    </View>
  );
}
