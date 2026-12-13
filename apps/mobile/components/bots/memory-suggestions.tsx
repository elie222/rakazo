import { useLingui } from "@lingui/react/macro";
import type { MemorySuggestion } from "@rakazo/contracts";
import { MEMORY_SUGGESTION_MAX_LENGTH } from "@rakazo/contracts";
import { Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useMemorySuggestions } from "../../lib/bots/memory-suggestions";
import { useMobileTokens } from "../../lib/native/native";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { MenuPickerMenu } from "../ui/menu-picker";
import { useTextEditDialog } from "./profile-edit-dialog";

/** Team learnings a private bot suggested: reviewers settle them, others see their own pending. */
export function MemorySuggestions({ botId }: { botId: string }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const { canReview, suggestions, failure, pending, review } = useMemorySuggestions(botId);
  const edit = useTextEditDialog(t`Edit suggestion`, MEMORY_SUGGESTION_MAX_LENGTH, t`Approve`);

  function act(suggestion: MemorySuggestion, action: string) {
    if (action === "edit") {
      edit.ask(suggestion.content, (content) => {
        if (content) review({ suggestionId: suggestion.id, decision: "approve", content });
      });
    } else if (action === "approve" || action === "reject") {
      review({ suggestionId: suggestion.id, decision: action });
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
              label={suggestion.content}
              value=""
              disabled={pending}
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
