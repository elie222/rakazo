import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ModelConnectInput } from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { CHATGPT_OAUTH_PROVIDER } from "../../runtime/pi/models/pi-oauth.js";
import type { CyberAccessProgram } from "./codex-model-fields.js";
import { withMergedPayloadField } from "./payload-options.js";

const CYBER_ACCESS_APIS = new Set(["openai-codex-responses", "openai-responses"]);

/**
 * The Daybreak flag a saved connection should carry. Omitted keeps the stored value;
 * an explicit false clears it. Turning it on for a non-ChatGPT provider is refused.
 */
export function daybreakForConnect(
  input: Pick<ModelConnectInput, "provider" | "daybreak">,
  previous?: boolean,
): true | undefined {
  const requested = input.daybreak ?? previous;
  if (requested !== true) return undefined;
  if (canonicalPiProviderId(input.provider) !== CHATGPT_OAUTH_PROVIDER) {
    if (input.daybreak === true) {
      throw new ClientError(
        "BAD_REQUEST",
        "Only ChatGPT connections support Daybreak.",
        "DAYBREAK_UNSUPPORTED",
      );
    }
    return undefined;
  }
  return true;
}

/** Attach the resolved cyber access program to a Responses-API model for payload injection. */
export function withCyberAccessProgram<T extends Model<Api>>(
  model: T,
  config: { cyberAccessProgram?: CyberAccessProgram },
): T {
  if (!config.cyberAccessProgram || !CYBER_ACCESS_APIS.has(model.api)) return model;
  const compat = (model.compat ?? {}) as Record<string, unknown>;
  return {
    ...model,
    compat: { ...compat, cyberAccessProgram: config.cyberAccessProgram },
  } as T;
}

/** Inject `access_programs.cyber` into OpenAI Responses / Codex request bodies when set. */
export function withCyberAccessProgramPayload<O extends SimpleStreamOptions>(
  model: Pick<Model<Api>, "api" | "compat">,
  options: O,
): O {
  if (!CYBER_ACCESS_APIS.has(model.api)) return options;
  const program = (model.compat as { cyberAccessProgram?: CyberAccessProgram } | undefined)
    ?.cyberAccessProgram;
  if (!program) return options;
  return withMergedPayloadField(options, "access_programs", { cyber: program });
}
