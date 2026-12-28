import { useComputerTimeLimit } from "@rakazo/chat-ui/hooks";
import { timeLimitLine } from "@rakazo/i18n/billing";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback } from "react";
import { Text } from "react-native";
import { computerUpdates } from "../../lib/computers/computer-updates";
import { useMobileTokens } from "../../lib/native/native";

/** How long a stopped computer's credits allow, or the countdown before a running one stops. */
export function ComputerTimeLimit({
  status,
  refresh,
}: {
  status: { endsAt?: string; availableSeconds?: number } | null;
  refresh: () => Promise<unknown>;
}) {
  const tokens = useMobileTokens();
  const reread = useCallback(
    () => void bestEffort("refresh computer time limit", refresh()),
    [refresh],
  );
  const { countdown, availableSeconds } = useComputerTimeLimit(
    status ?? undefined,
    reread,
    computerUpdates,
  );
  const line = timeLimitLine(countdown, availableSeconds);
  if (!line) return null;
  return (
    <Text
      accessibilityRole={countdown === null ? "text" : "timer"}
      style={{
        marginTop: 8,
        color: countdown === null ? tokens.mutedForeground : tokens.warning,
        fontVariant: ["tabular-nums"],
      }}
    >
      {line}
    </Text>
  );
}
