import { t } from "@lingui/core/macro";
import type { MessageBlock } from "@rakazo/contracts";

export type AppConnectBlock = Extract<MessageBlock, { kind: "app_connect" }>;

export function appConnectPresentation(block: AppConnectBlock, busy = false) {
  const connected = block.status === "connected";
  const dismissed = block.status === "dismissed";
  return {
    title: block.name,
    description: block.description,
    showAuthorize: !connected && !dismissed,
    actionLabel: connected
      ? t`Connected`
      : dismissed
        ? t`Dismissed`
        : busy
          ? t`Waiting…`
          : t`Connect`,
    connected,
    dismissed,
  };
}
