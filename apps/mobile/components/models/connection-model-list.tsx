import { useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type { ConnectionModel } from "@rakazo/core";
import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { ListSearchInput } from "../ui/list-search-input";

/** A large catalog has hundreds of models, and this list renders inside a scroll view. */
const FIRST_MODELS = 20;

/** Every model a connection runs; each opens its own settings. */
export function ConnectionModelList({
  models,
  onOpen,
}: {
  models: ConnectionModel[];
  onOpen: (modelId: string) => void;
}) {
  const { t } = useLingui();
  const search = useListSearch(models, {
    text: (model) => `${model.label} ${model.id}`,
    id: (model) => model.id,
  });
  const [showAll, setShowAll] = useState(false);
  const rows = showAll || search.query ? search.visible : search.visible.slice(0, FIRST_MODELS);
  const noMatches = models.length > 0 && search.visible.length === 0;
  const noMatchesMessage = t`No matching models`;
  // The search field keeps focus, so tell screen readers once when the results run out.
  useEffect(() => {
    if (noMatches) AccessibilityInfo.announceForAccessibility(noMatchesMessage);
  }, [noMatches, noMatchesMessage]);
  if (models.length === 0) return null;
  return (
    <>
      {search.showSearch ? (
        <ListSearchInput query={search.query} setQuery={search.setQuery} />
      ) : null}
      <SettingsGroup accessibilityLabel={t`Models`} label={t`Models`}>
        {rows.map((model) => (
          <SettingsRow
            key={model.id}
            accessibilityRole="button"
            title={model.label}
            chevron="right"
            onPress={() => onOpen(model.id)}
          />
        ))}
        {rows.length < search.visible.length ? (
          <SettingsRow title={t`Show more`} onPress={() => setShowAll(true)} />
        ) : null}
        {noMatches ? <SettingsRow title={noMatchesMessage} dimmed /> : null}
      </SettingsGroup>
    </>
  );
}
