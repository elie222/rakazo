import { useLingui } from "@lingui/react/macro";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ModelPickerList } from "../../components/models/model-picker-list";
import { SettingsFooter } from "../../components/settings/settings-group";
import { selectPickerModel, useModelPickerRequest } from "../../lib/models/model-picker-selection";
import { useScreenHeader } from "../../lib/navigation/screen-header";

export default function SettingsModelPickerScreen() {
  const { requestId = "" } = useLocalSearchParams<{ requestId?: string }>();
  const router = useRouter();
  const { t } = useLingui();
  const request = useModelPickerRequest(requestId);
  useScreenHeader({ title: request?.title ?? t`Model` });
  return (
    <ModelPickerList
      latestOnly
      choices={request?.choices ?? []}
      connectChoices={request?.connectChoices}
      selectedKey={request?.selectedKey ?? ""}
      providerLabel={request?.providerLabel}
      rootTitle={request?.title}
      header={
        request?.connectionNotice ? (
          <SettingsFooter>{request.connectionNotice}</SettingsFooter>
        ) : undefined
      }
      emptyMessage={request?.emptyMessage}
      error={request ? null : t`Could not load model settings`}
      onSelect={(choice) => {
        const next = selectPickerModel(requestId, choice.key);
        if (next === true) router.back();
        else if (next) router.replace(next);
      }}
    />
  );
}
