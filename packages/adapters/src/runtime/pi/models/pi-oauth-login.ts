import type { AuthInteraction, Credential } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createManualAnthropicOAuthLogin } from "./pi-anthropic-oauth.js";
import { createChatGptDeviceCodeLogin } from "./pi-chatgpt-device-code.js";
import { CHATGPT_OAUTH_PROVIDER } from "./pi-oauth.js";

const ANTHROPIC_OAUTH_PROVIDER = "anthropic";

/**
 * Subscription sign-in runner with an optional custom `fetch`, used in tests to direct
 * provider OAuth traffic to a local emulator without altering production defaults.
 */
export function createModelOAuthLogin(options: { fetch?: typeof fetch } = {}) {
  return (
    providerId: string,
    type: "oauth",
    interaction: AuthInteraction,
    loginOptions: { codePage?: boolean; verifier?: string } = {},
  ): Promise<Credential> => {
    if (providerId === ANTHROPIC_OAUTH_PROVIDER) {
      const { verifier } = loginOptions;
      return createManualAnthropicOAuthLogin({
        fetch: options.fetch,
        codePage: loginOptions.codePage,
        ...(verifier ? { createVerifier: () => verifier } : {}),
      })(interaction);
    }
    if (providerId === CHATGPT_OAUTH_PROVIDER) {
      return createChatGptDeviceCodeLogin({ fetch: options.fetch })(interaction);
    }
    return builtinModels().login(providerId, type, interaction);
  };
}
