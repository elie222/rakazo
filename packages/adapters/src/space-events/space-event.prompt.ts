import { escapePromptData } from "@rakazo/core";
import { formatUntrustedDeliveryPayload } from "../webhooks/untrusted-delivery.prompt.js";

export function formatSpaceEventPrompt(event: {
  senderName: string;
  event: string;
  data: unknown;
}): string {
  return formatUntrustedDeliveryPayload(
    `[Bot Event: ${event.event} from ${escapePromptData(JSON.stringify(event.senderName))}]`,
    event.data,
  );
}
