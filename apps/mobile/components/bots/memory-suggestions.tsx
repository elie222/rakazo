import { useLingui } from "@lingui/react/macro";
import type { MemorySuggestion } from "@rakazo/contracts";
import { MEMORY_SUGGESTION_MAX_LENGTH } from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useMobileTokens } from "../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { MenuPickerMenu } from "../ui/menu-picker";
import { useTextEditDialog } from "./profile-edit-dialog";

type Review = { suggestionId: string; decision: "approve" | "reject"; content?: string };

/** Team learnings a private bot suggested: reviewers settle them, others see their own pending. */
export function MemorySuggestions({ botId }: { botId: string }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const read = rpcQuery("memory/suggestions", { botId });
  const query = useScreenQuery(read, { onForeground: false });
  const review = useSave({
    save: async (input: Review, send) => {
      await send("memory/reviewSuggestion", input);
      await writeSaved(queryClient, read.queryKey, (list) =>
        list
          ? {
              ...list,
              suggestions: list.suggestions.filter((item) => item.id !== input.suggestionId),
            }
          : list,
      );
      if (input.decision === "approve")
        await queryClient.invalidateQueries({
          queryKey: rpcQuery("memory/list", { botId, scope: "bot" }).queryKey,
        });
    },
  });
  const edit = useTextEditDialog(t`Edit`, MEMORY_SUGGESTION_MAX_LENGTH);
  const canReview = query.data?.canReview ?? false;
  const suggestions = query.data?.suggestions ?? [];
  const failure = review.error ?? (query.data ? null : query.error);

  function act(suggestion: MemorySuggestion, action: string) {
    if (review.pending) return;
    if (action === "edit") {
      edit.ask(suggestion.content, (content) => {
        if (content) review.run({ suggestionId: suggestion.id, decision: "approve", content });
      });
    } else if (action === "approve" || action === "reject") {
      review.run({ suggestionId: suggestion.id, decision: action });
    }
  }

  // The Android edit dialog stays open even if a refresh empties the list behind it.
  if (!suggestions.length && !failure) return edit.dialog;
  return (
    <View style={{ marginTop: 24 }}>
      <SettingsGroup label={t`Suggestions`}>
        {suggestions.map((suggestion) =>
          canReview ? (
            <MenuPickerMenu
              key={suggestion.id}
              label=""
              value=""
              disabled={review.pending}
              choices={[
                { key: "approve", label: t`Approve` },
                { key: "edit", label: t`Edit` },
                { key: "reject", label: t`Decline`, destructive: true },
              ]}
              onChange={(action) => act(suggestion, action)}
            >
              <View>
                <SettingsRow accessible accessibilityRole="button" title={suggestion.content} />
              </View>
            </MenuPickerMenu>
          ) : (
            <SettingsRow key={suggestion.id} title={suggestion.content} dimmed />
          ),
        )}
      </SettingsGroup>
      {edit.dialog}
      {failure ? (
        <Text style={{ color: tokens.destructive, marginTop: 16 }}>{errorText(failure)}</Text>
      ) : null}
    </View>
  );
}
