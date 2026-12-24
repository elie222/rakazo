import { useLingui } from "@lingui/react/macro";
import { formatTimeSeparator } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { Text } from "react-native";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useMobileTokens } from "../../lib/native/native";

export function TimeSeparator({ createdAt }: { createdAt?: string }) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const tokens = useMobileTokens();
  if (!createdAt) return null;
  return (
    <Text
      accessibilityRole="header"
      selectable={false}
      style={{
        color: tokens.faintForeground,
        ...typeScale.caption,
        textAlign: "center",
        marginVertical: 12,
      }}
    >
      {formatTimeSeparator(createdAt, dateLocale, {
        today: t`Today`,
        yesterday: t`Yesterday`,
      })}
    </Text>
  );
}
