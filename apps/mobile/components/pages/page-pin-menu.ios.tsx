import { Host, Menu, Toggle } from "@expo/ui/swift-ui";
import {
  disabled,
  frame,
  labelStyle,
  menuActionDismissBehavior,
  tint,
} from "@expo/ui/swift-ui/modifiers";
import { t } from "@lingui/core/macro";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { HEADER_CONTROL_SIZE } from "../../lib/native/native-controls";
import type { PagePinMenuProps } from "./page-pin-menu";

export function PagePinMenu({ options, pending }: PagePinMenuProps) {
  const tokens = useMobileTokens();
  return (
    <Host matchContents colorScheme={useResolvedAppearance()} ignoreSafeArea="container">
      <Menu
        label={t`Pin page`}
        systemImage={options.some((option) => option.checked) ? "pin.fill" : "pin"}
        modifiers={[
          labelStyle("iconOnly"),
          tint(tokens.foreground),
          frame({ width: HEADER_CONTROL_SIZE, height: HEADER_CONTROL_SIZE }),
          menuActionDismissBehavior("disabled"),
        ]}
      >
        {options.map((option) => (
          <Toggle
            key={option.id}
            label={option.title}
            isOn={option.checked}
            onIsOnChange={option.onPress}
            modifiers={[disabled(pending)]}
          />
        ))}
      </Menu>
    </Host>
  );
}
