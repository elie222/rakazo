import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { ComputerSize, ComputerSizeSetting } from "@rakazo/contracts";
import {
  applySavedComputerSize,
  computerSizeOptions,
  pickComputerSize,
  SAME_AS_ACCOUNT_SIZE,
} from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { computerSizeLabel } from "@rakazo/i18n/computer-usage";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Alert } from "react-native";
import { selectedSpaceId } from "../../lib/api/api";
import { usePurchasesAllowed } from "../../lib/billing/store-billing";
import { queryClient, targetRpcQuery, useSave } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { SettingsRow } from "../settings/settings-group";

/** The size the account's bots' computers start at, or the Space's own over it. */
export function computerSizeRead(target: SettingsTarget) {
  return targetRpcQuery(target, "cloudComputers/size/get", { scope: target.scope });
}

/** "Computer size", for the account or a Space, which follows the account until changed. */
export function ComputerSizeRow({
  target,
  setting,
}: {
  target: SettingsTarget;
  setting: ComputerSizeSetting;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const read = computerSizeRead(target);
  const [changed, setChanged] = useState(false);
  const purchasesAllowed = usePurchasesAllowed();
  const resize = useSave({
    target,
    stale: [read.queryKey],
    save: async (size: ComputerSize | null, send) => {
      const saved = await send("cloudComputers/size/set", { scope: target.scope, size });
      await writeSaved(queryClient, read.queryKey, (current) =>
        applySavedComputerSize(current, size),
      );
      return saved;
    },
    onSaved: () => setChanged(true),
    onFailed: () => Alert.alert(t`Could not change computer size`),
  });
  const shown = resize.pending ? (resize.input ?? null) : setting.size;
  const sameAsYours = t`Same as yours`;

  function choose(id: string) {
    const pick = pickComputerSize(id, setting);
    if (pick.kind === "unchanged") return;
    if (pick.kind === "upgrade") {
      // Billing opens on the selected Space, so another Space's plan is only named.
      const canUpgrade =
        purchasesAllowed && (target.scope === "account" || target.spaceId === selectedSpaceId());
      Alert.alert(
        t`Your plan does not include this size.`,
        undefined,
        canUpgrade
          ? [
              { text: t`Cancel`, style: "cancel" },
              { text: t`Upgrade`, onPress: () => router.push("/billing") },
            ]
          : undefined,
      );
      return;
    }
    setChanged(false);
    resize.run(pick.size);
  }

  const row = (
    <SettingsRow
      title={t`Computer size`}
      value={shown ? computerSizeLabel(shown) : sameAsYours}
      detail={changed ? t`Applies on next start.` : undefined}
      chevron={setting.canManage ? "down" : undefined}
      disabled={resize.pending}
    />
  );
  if (!setting.canManage) return row;
  const options = computerSizeOptions(target.scope).map((id) => ({
    id,
    title: id === SAME_AS_ACCOUNT_SIZE ? sameAsYours : computerSizeLabel(id),
  }));
  return (
    <MenuView
      actions={options.map(({ id, title }) => ({
        id,
        title,
        state: id === (shown ?? SAME_AS_ACCOUNT_SIZE) ? ("on" as const) : ("off" as const),
        attributes: { disabled: resize.pending },
      }))}
      onPressAction={({ nativeEvent }) => choose(nativeEvent.event)}
    >
      {row}
    </MenuView>
  );
}
