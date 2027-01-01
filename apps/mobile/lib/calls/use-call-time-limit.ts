import { useCountdown, useNow } from "@rakazo/chat-ui/hooks";
import { timeLimitLine } from "@rakazo/i18n/billing";

/** What a call UI says about the time left; `line` is null for a call without a limit. */
export function useCallTimeLimit(endsAt: string | undefined) {
  const countdown = useCountdown(endsAt);
  // Keeps the time left current until the countdown takes over.
  useNow(endsAt && countdown === null ? 30_000 : null);
  const line = timeLimitLine(
    countdown,
    endsAt ? Math.max(0, (Date.parse(endsAt) - Date.now()) / 1000) : undefined,
  );
  return { line, counting: countdown !== null };
}
