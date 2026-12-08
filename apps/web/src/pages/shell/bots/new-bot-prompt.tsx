import { Trans } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { Plus } from "lucide-react";
import { useMemberLimits } from "../../../lib/spaces/space-policy";

/** The one action in a Space without bots. */
export function NewBotPrompt({ onCreate }: { onCreate: () => void }) {
  const { botsLocked } = useMemberLimits();
  return (
    <div className="grid flex-1 place-items-center">
      <Button disabled={botsLocked} onClick={onCreate}>
        <Plus size={16} aria-hidden="true" />
        <Trans>New bot</Trans>
      </Button>
    </div>
  );
}
