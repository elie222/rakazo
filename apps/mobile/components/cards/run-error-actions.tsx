import { useLingui } from "@lingui/react/macro";
import { NativeActionButton } from "../native/native-action-button";

export type RunErrorRecoveryActionsProps = {
  action?: { label: string; onPress: () => void } | null;
  retry?: { onPress: () => void; busy: boolean } | null;
};

export function RunErrorRecoveryActions({ action, retry }: RunErrorRecoveryActionsProps) {
  const { t } = useLingui();
  if (!retry) return action ? <RunErrorAction {...action} /> : null;
  return (
    <>
      <RunErrorAction label={t`Try again`} {...retry} />
      {action ? <RunErrorTextAction {...action} /> : null}
    </>
  );
}

/** The primary action fills its card row so single-button recovery matches native iOS cards. */
function RunErrorAction({
  label,
  onPress,
  busy,
}: {
  label: string;
  onPress: () => void;
  busy?: boolean;
}) {
  return (
    <NativeActionButton label={label} onPress={onPress} prominence="primary" fill busy={busy} />
  );
}

export function RunErrorTextAction({ label, onPress }: { label: string; onPress: () => void }) {
  return <NativeActionButton variant="text" label={label} onPress={onPress} fill={false} />;
}
