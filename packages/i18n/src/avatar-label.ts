import { i18n } from "@lingui/core";
import type { BotAvatarSet } from "@rakazo/contracts";
import { BotAvatarSetSchema } from "@rakazo/contracts";
import { avatarMessage } from "./avatar-messages.js";
import { avatarSetRequest } from "./avatar-set-request.prompt.js";

export function avatarPackOptions(
  value: BotAvatarSet | undefined,
  onChange: (set: BotAvatarSet) => void,
) {
  const choices = BotAvatarSetSchema.options.map((key) => ({ key, label: avatarLabel(key) }));
  return {
    choices,
    value: value ?? "",
    label: avatarLabel(value ?? "organic"),
    select(key: string) {
      const next = choices.find((choice) => choice.key === key);
      if (next && next.key !== value) onChange(next.key);
    },
  };
}

export function avatarLabel(key: string, group?: string) {
  return translated(avatarMessage(key, group));
}

export function wardrobeSummaryLabel(set: BotAvatarSet) {
  return avatarLabel(set === "birds" ? "outfit" : "accessories");
}

export function avatarRequestText() {
  return translated(avatarSetRequest);
}

function translated(message: { id: string; message: string }) {
  return i18n.locale ? i18n._(message) : message.message;
}
