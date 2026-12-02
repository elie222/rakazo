import { describe, expect, it } from "vitest";
import { buildModelConnectPlaintext } from "./model-connect.js";
import { keptModelSettings, parseModelSecret, serializeModelSecret } from "./model-secret.js";

describe("hidden models on a connection", () => {
  it("keeps an API key's hidden models through a save and a reload", () => {
    const secret = parseModelSecret("fake-key");
    expect(secret.kind).toBe("api_key");
    const saved = serializeModelSecret({ ...secret, hiddenModelIds: ["old-model"] });
    expect(parseModelSecret(saved)).toMatchObject({ hiddenModelIds: ["old-model"] });
    expect(serializeModelSecret({ ...secret, hiddenModelIds: [] })).toBe("fake-key");
  });

  it("keeps hidden models when the connection's key is replaced", () => {
    const saved = serializeModelSecret({
      kind: "api_key",
      key: "fake-key-one",
      hiddenModelIds: ["old-model"],
    });
    const replaced = buildModelConnectPlaintext(
      { provider: "anthropic", modelId: "fixture-model", apiKey: "fake-key-two" },
      saved,
    );
    expect(parseModelSecret(replaced)).toMatchObject({
      key: "fake-key-two",
      hiddenModelIds: ["old-model"],
    });
  });

  it("keeps a sign-in's hidden models when its tokens are replaced", () => {
    const signedIn = parseModelSecret(
      JSON.stringify({
        kind: "oauth",
        credential: { type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: 1 },
        maxTokens: 1000,
      }),
    );
    expect(signedIn.kind).toBe("oauth");
    const saved = parseModelSecret(
      serializeModelSecret({ ...signedIn, hiddenModelIds: ["old-model"] }),
    );
    expect(keptModelSettings(saved)).toEqual({ maxTokens: 1000, hiddenModelIds: ["old-model"] });
  });
});
