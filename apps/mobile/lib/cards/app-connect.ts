import { t } from "@lingui/core/macro";
import type { MessageBlock } from "@rakazo/contracts";

export type AppConnectBlock = Extract<MessageBlock, { kind: "app_connect" }>;

export function appConnectPresentation(block: AppConnectBlock, busy = false) {
  const connected = block.status === "connected";
  return {
    title: block.name,
    description: block.description,
    showAuthorize: !connected,
    actionLabel: connected ? t`Connected` : busy ? t`Waiting…` : t`Connect`,
    connected,
  };
}

export function accountChoice(app: string, existingName: string | undefined, draft: string | null) {
  if (draft !== null) return { kind: "add" } as const;
  if (existingName === undefined) return { kind: "signIn" } as const;
  const name = existingName.trim();
  return {
    kind: "reuse",
    label: name && name.toLowerCase() !== app.trim().toLowerCase() ? name : undefined,
  } as const;
}
