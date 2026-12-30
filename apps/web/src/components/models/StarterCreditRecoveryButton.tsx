import { Trans } from "@lingui/react/macro";
import { useStarterCreditRecovery } from "@rakazo/chat-ui/hooks";
import { Button } from "@rakazo/ui-web";
import { analyticsSurface } from "../../lib/platform/desktop";
import { useSpaceRpc } from "../../lib/query/space-rpc";

export function StarterCreditRecoveryButton({
  onClick,
  className,
}: {
  onClick: () => void;
  className?: string;
}) {
  const rpc = useSpaceRpc();
  const clicked = useStarterCreditRecovery(analyticsSurface(), async (input) =>
    rpc.analytics.starterCreditRecovery(input),
  );
  return (
    <Button
      variant="text"
      className={className}
      onClick={() => {
        clicked();
        onClick();
      }}
    >
      <Trans>Try with Rakazo credits</Trans>
    </Button>
  );
}
