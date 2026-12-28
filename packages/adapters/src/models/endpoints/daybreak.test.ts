import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { buildModelConnectPlaintext, modelCredentialDto } from "../model-connect.js";
import { keptModelSettings, parseModelSecret, serializeModelSecret } from "../model-secret.js";
import { resolveCodexCyberAccessProgram } from "./codex-model-fields.js";
import {
  daybreakForConnect,
  withCyberAccessProgram,
  withCyberAccessProgramPayload,
} from "./daybreak.js";

function codexModel(api: Api = "openai-codex-responses"): Model<Api> {
  return {
    id: "gpt-6.2-cyber",
    name: "GPT-6.2 Cyber",
    api,
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272_000,
    maxTokens: 128_000,
  };
}

describe("resolveCodexCyberAccessProgram", () => {
  it("always sends Daybreak for Daybreak-only models", () => {
    expect(resolveCodexCyberAccessProgram(["daybreak_red"], false)).toBe("daybreak_red");
    expect(resolveCodexCyberAccessProgram(["daybreak_blue"], false)).toBe("daybreak_blue");
    expect(resolveCodexCyberAccessProgram(["daybreak_red", "daybreak_blue"], false)).toBe(
      "daybreak_blue",
    );
  });

  it("sends Daybreak for dual-mode models only when enabled", () => {
    expect(resolveCodexCyberAccessProgram(["standard", "daybreak_blue"], false)).toBeUndefined();
    expect(resolveCodexCyberAccessProgram(["standard", "daybreak_blue"], true)).toBe(
      "daybreak_blue",
    );
  });

  it("omits access_programs when unsupported or unknown", () => {
    expect(resolveCodexCyberAccessProgram(["standard"], true)).toBeUndefined();
    expect(resolveCodexCyberAccessProgram([], true)).toBeUndefined();
    expect(resolveCodexCyberAccessProgram(undefined, true)).toBeUndefined();
  });
});

describe("daybreakForConnect and OAuth secret persistence", () => {
  const oauthPlaintext = serializeModelSecret({
    kind: "oauth",
    credential: {
      type: "oauth",
      access: "fake-access-token",
      refresh: "fake-refresh-token",
      expires: Date.now() + 3_600_000,
    },
  });

  it("refuses enabling Daybreak on non-ChatGPT providers", () => {
    expect(() => daybreakForConnect({ provider: "anthropic", daybreak: true })).toThrow(
      "Only ChatGPT connections support Daybreak.",
    );
    expect(daybreakForConnect({ provider: "openai-codex", daybreak: true })).toBe(true);
    expect(daybreakForConnect({ provider: "openai-codex", daybreak: false }, true)).toBeUndefined();
    expect(daybreakForConnect({ provider: "openai-codex" }, true)).toBe(true);
  });

  it("persists, preserves across refresh, and clears daybreak on OAuth secrets", () => {
    const enabled = buildModelConnectPlaintext(
      { provider: "openai-codex", credentialId: "cred-1", daybreak: true },
      oauthPlaintext,
    );
    const parsedEnabled = parseModelSecret(enabled);
    expect(parsedEnabled.kind === "oauth" && parsedEnabled.daybreak).toBe(true);
    expect(keptModelSettings(parsedEnabled)).toEqual({ daybreak: true });
    expect(
      modelCredentialDto({ id: "cred-1", provider: "openai-codex", label: "ChatGPT" }, enabled)
        .daybreak,
    ).toBe(true);

    const disabled = buildModelConnectPlaintext(
      { provider: "openai-codex", credentialId: "cred-1", daybreak: false },
      enabled,
    );
    const parsedDisabled = parseModelSecret(disabled);
    expect(parsedDisabled.kind === "oauth" && parsedDisabled.daybreak).toBeUndefined();
    expect(
      modelCredentialDto({ id: "cred-1", provider: "openai-codex", label: "ChatGPT" }, disabled)
        .daybreak,
    ).toBeUndefined();
  });
});

describe("withCyberAccessProgramPayload", () => {
  it("injects access_programs.cyber into Responses API request bodies and chains prior onPayload", async () => {
    const model = withCyberAccessProgram(codexModel(), { cyberAccessProgram: "daybreak_red" });
    const options = withCyberAccessProgramPayload<SimpleStreamOptions>(model, {
      onPayload: async (payload) => ({ ...(payload as Record<string, unknown>), extra: true }),
    });
    const result = await options.onPayload?.({ model: "gpt-6.2-cyber", input: [] }, model);
    expect(result).toEqual({
      model: "gpt-6.2-cyber",
      input: [],
      extra: true,
      access_programs: { cyber: "daybreak_red" },
    });
  });

  it("leaves non-Responses APIs untouched", () => {
    const model = withCyberAccessProgram(codexModel("anthropic-messages"), {
      cyberAccessProgram: "daybreak_blue",
    });
    const options = {};
    expect(withCyberAccessProgramPayload(model, options)).toBe(options);
  });
});
