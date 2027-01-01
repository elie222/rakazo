import type { Bot, Me } from "@rakazo/contracts";
import type { Dispatch, SetStateAction } from "react";
import { ComputerUpdateProgress } from "../../components/computers/ComputerUpdateProgress";
import { HostComputerPrompt } from "./host-computer-prompt";
import { TimezonePrompt, withSavedTimezone } from "./timezone-prompt";

export function ShellPrompts({
  active,
  userId,
  roster: { bootstrapMe, setBootstrapMe },
  refreshThread,
}: {
  active: Bot | undefined;
  userId: string | undefined;
  roster: {
    bootstrapMe: Me | null | undefined;
    setBootstrapMe: Dispatch<SetStateAction<Me | null | undefined>>;
  };
  refreshThread: (botId: string) => Promise<unknown>;
}) {
  return (
    <>
      <ComputerUpdateProgress onCompleted={() => active && void refreshThread(active.id)} />
      {bootstrapMe !== undefined && (
        <HostComputerPrompt initialMe={bootstrapMe ?? undefined} onMeUpdated={setBootstrapMe} />
      )}
      {userId && bootstrapMe && (
        <TimezonePrompt
          key={userId}
          userId={userId}
          timezone={bootstrapMe.timezone}
          onSaved={(me, adopted) => setBootstrapMe((prev) => withSavedTimezone(prev, me, adopted))}
        />
      )}
    </>
  );
}
