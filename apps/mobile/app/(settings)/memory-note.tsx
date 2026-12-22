import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { MemoryDocument } from "@rakazo/contracts";
import { isDeletableMemoryDocument } from "@rakazo/contracts";
import { fetchFresh } from "@rakazo/core/query";
import { useLocalSearchParams, usePreventRemove, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, StyleSheet, Text, TextInput } from "react-native";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { formRead, queryClient, rpcQuery, taggedQueryKey, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

/** One memory note: a bot's when opened with its id, otherwise one shared by the space's bots. */
export default function MemoryNoteScreen() {
  const params = useLocalSearchParams<NoteParams>();
  return (
    <MemoryNoteEditor key={JSON.stringify([params.botId, params.scope, params.id])} {...params} />
  );
}

type NoteParams = {
  id: string;
  botId?: string;
  scope?: string;
  readOnly?: string;
};

function MemoryNoteEditor(params: NoteParams) {
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const { t } = useLingui();
  const [note, setNote] = useState<MemoryDocument | null>(null);
  const [draft, setDraft] = useState("");
  const [gone, setGone] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [savedDraft, setSavedDraft] = useState<string | null>(null);
  const closing = deleted || savedDraft === draft;
  const [discarding, setDiscarding] = useState(false);
  const { id, botId, scope, readOnly } = params;
  const queryScope = botId ? (scope === "member" ? "member" : "bot") : "user";
  const locked = readOnly === "1";

  // There is no single-note read, so find the note in its bot's, member's or the space's list.
  const botList = formRead(
    rpcQuery("memory/list", botId ? { botId, scope: queryScope } : { scope: "user" }),
  );
  // Each note reads the list afresh: another note's read is not this one as it is now.
  const listRead = {
    ...botList,
    queryKey: taggedQueryKey<Awaited<ReturnType<typeof botList.queryFn>>>([
      ...botList.queryKey,
      id,
    ]),
  };
  const listQuery = useScreenQuery(listRead, { onForeground: false });
  const { refetch } = listQuery;
  // Only what this visit read: a copy an earlier one left is not the note as it is now.
  const listed =
    listQuery.isFetchedAfterMount && listQuery.status === "success" ? listQuery.data : undefined;

  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!listed || loaded) return;
    const found = listed.find((doc) => doc.id === id);
    setLoaded(true);
    if (!found) return setGone(true);
    setNote(found);
    setDraft(found.content);
  }, [listed, loaded, id]);

  const saving = useSave({
    save: async (
      input: { documentId: string; content: string; expectedRevision?: number },
      send,
    ): Promise<
      { kind: "saved"; note: MemoryDocument } | { kind: "changed"; latest?: MemoryDocument }
    > => {
      try {
        return { kind: "saved", note: await send("memory/update", input) };
      } catch (reason) {
        if (errorCode(reason) === "NOT_FOUND") return { kind: "changed" };
        if (errorCode(reason) !== "CONFLICT") throw reason;
        const latest = await fetchFresh(queryClient, listRead).catch(() => {
          throw new Error(t`Could not save`);
        });
        return { kind: "changed", latest: latest.find((doc) => doc.id === input.documentId) };
      }
    },
    onSaved: (outcome, input) => {
      if (outcome.kind === "saved") {
        setNote(outcome.note);
        setSavedDraft(input.content);
      } else if (!outcome.latest) setGone(true);
      else offerLatest(outcome.latest);
    },
  });
  const removal = useSave({
    save: async (documentId: string, send) => {
      // Already deleted elsewhere: the outcome asked for.
      await send("memory/remove", { documentId }).catch((reason: unknown) => {
        if (errorCode(reason) !== "NOT_FOUND") throw reason;
      });
    },
    onSaved: () => setDeleted(true),
    closesScreen: true,
  });
  const busy = saving.pending || removal.pending;
  const loadFailed = Boolean(listQuery.error) && !listQuery.isFetching && !note && !gone;
  const state = gone ? "gone" : note ? "ready" : loadFailed ? "failed" : "loading";
  const error = loadFailed
    ? errorText(listQuery.error, t`Could not load memory`)
    : saving.error
      ? errorText(saving.error, t`Could not save`)
      : removal.error
        ? errorText(removal.error, t`Could not delete note`)
        : null;

  useEffect(() => {
    if (closing) router.back();
  }, [closing, router]);

  const dirty = Boolean(note) && draft !== note?.content;
  // A note deleted elsewhere keeps its draft on screen, read-only, with nothing left to save,
  // and leaving still asks before the draft is lost.
  const writable = state === "ready" && !busy && !closing && !locked;
  usePreventRemove(dirty && !closing && !discarding, ({ repeat }) => {
    // A save in flight decides the outcome; discarding now could not stop it.
    if (busy) return;
    Alert.alert(t`Discard changes?`, undefined, [
      { text: t`Cancel`, style: "cancel" },
      {
        text: t`Discard`,
        style: "destructive",
        onPress: () => {
          setDiscarding(true);
          repeat();
        },
      },
    ]);
  });

  function offerLatest(found: MemoryDocument) {
    // The edit stays in the editor until its author picks which version wins.
    Alert.alert(t`This note changed`, undefined, [
      { text: t`Cancel`, style: "cancel" },
      {
        text: t`Use latest`,
        onPress: () => {
          setNote(found);
          setDraft(found.content);
        },
      },
      {
        text: t`Save mine`,
        style: "destructive",
        onPress: () => save(found.revision),
      },
    ]);
  }

  function save(expectedRevision = note?.revision) {
    if (!note) return;
    removal.reset();
    saving.run({ documentId: note.id, content: draft, expectedRevision });
  }

  function confirmDelete() {
    if (!note) return;
    Alert.alert(t`Delete ${ph({ name: note.path })}?`, undefined, [
      { text: t`Cancel`, style: "cancel" },
      {
        text: t`Delete`,
        style: "destructive",
        onPress: () => {
          saving.reset();
          removal.run(note.id);
        },
      },
    ]);
  }

  useScreenHeader({
    title: note?.path ?? "",
    action:
      !note || state === "gone" || locked
        ? null
        : { label: t`Save`, disabled: !(dirty && writable), onPress: () => save() },
  });

  return (
    <SettingsScreen contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {state === "loading" ? <LoadingIndicator accessibilityLabel={t`Loading…`} /> : null}
      {note ? (
        <TextInput
          value={draft}
          onChangeText={(value) => {
            setSavedDraft(null);
            setDraft(value);
          }}
          accessibilityLabel={note.path}
          editable={writable}
          multiline
          textAlignVertical="top"
          style={styles.editor}
        />
      ) : null}
      {state === "gone" ? (
        <Text style={styles.secondary}>{t`This note no longer exists`}</Text>
      ) : null}
      {state === "failed" && error ? (
        <LoadFailure message={error} onRetry={() => void refetch()} />
      ) : error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {note && state !== "gone" && !locked && isDeletableMemoryDocument(note.path) ? (
        <SettingsGroup>
          <SettingsRow
            accessibilityRole="button"
            destructive
            disabled={busy || closing}
            onPress={confirmDelete}
            title={t`Delete`}
          />
        </SettingsGroup>
      ) : null}
    </SettingsScreen>
  );
}

function createStyles() {
  return StyleSheet.create({
    content: { padding: 16, gap: 14 },
    editor: {
      minHeight: 320,
      borderRadius: 12,
      backgroundColor: native.fill,
      color: native.label,
      padding: 14,
      fontSize: 15,
      lineHeight: 21,
    },
    secondary: { color: native.secondaryLabel, fontSize: 15 },
    error: { color: mobileTokens().destructive, fontSize: 13 },
  });
}
