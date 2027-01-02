import { createModelOAuthLogin, PiOAuthLogins } from "@rakazo/adapters";
import { describe, expect, it } from "vitest";
import { ModelOAuthEmulator } from "./model-oauth-emulator.js";

const actor = { userId: "user-1", spaceId: "space-1" };

function extractFormFields(html: string): URLSearchParams {
  const params = new URLSearchParams();
  for (const match of html.matchAll(
    /<input[^>]+type="hidden"[^>]+name="([^"]+)"[^>]+value="([^"]*)"/g,
  )) {
    params.set(match[1]!, match[2]!.replaceAll("&amp;", "&"));
  }
  return params;
}

describe("ModelOAuthEmulator", () => {
  it("completes the real Claude manual PKCE flow and rejects code replay", async () => {
    const emulator = new ModelOAuthEmulator();
    const logins = new PiOAuthLogins(createModelOAuthLogin({ fetch: emulator.fetch }));

    const started = await logins.begin({
      ...actor,
      provider: "anthropic",
      codePage: true,
      persist: async ({ credential, provider }) => ({ provider, access: credential.access }),
    });
    expect(started.mode).toBe("auth-url");
    expect(started.verificationUri.startsWith("https://claude.ai/oauth/authorize?")).toBe(true);

    // 1. Open authorize page in browser emulator.
    const authorizePage = await emulator.handleBrowserRequest(new Request(started.verificationUri));
    expect(authorizePage.status).toBe(200);
    const authorizeHtml = await authorizePage.text();
    expect(authorizeHtml).toContain("TEST EMULATOR");
    expect(authorizeHtml).toContain("claude-pro-test@synthetic.invalid");

    // 2. Click Authorize -> 303 redirect to platform.claude.com/oauth/code/callback.
    const form = extractFormFields(authorizeHtml);
    form.set("account_id", "syn-claude-max");
    form.set("decision", "approve");
    const decision = await emulator.handleBrowserRequest(
      new Request("https://claude.ai/oauth/authorize/decision", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      }),
    );
    expect(decision.status).toBe(303);
    const callbackUrl = decision.headers.get("location");
    expect(callbackUrl?.startsWith("https://platform.claude.com/oauth/code/callback?")).toBe(true);

    // 3. Load code callback page and read the copyable code#state value.
    const codePage = await emulator.handleBrowserRequest(new Request(callbackUrl!));
    expect(codePage.status).toBe(200);
    const codeHtml = await codePage.text();
    expect(codeHtml).toContain("claude-max-test@synthetic.invalid");
    const codeValue = /id="oauth-code"[^>]+value="([^"]+)"/.exec(codeHtml)?.[1];
    expect(codeValue).toMatch(/^syn_code_[^#]+#.+$/);

    // 4. Submit pasted code through PiOAuthLogins -> real PKCE S256 token exchange.
    await logins.submit(started.loginId, actor, codeValue!, async ({ credential, provider }) => ({
      provider,
      access: credential.access,
    }));

    let finished = await logins.finish(started.loginId, actor);
    for (let attempt = 0; attempt < 20 && finished.status === "pending"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      finished = await logins.finish(started.loginId, actor);
    }
    expect(finished).toMatchObject({
      status: "connected",
      provider: "anthropic",
      value: { provider: "anthropic" },
    });
    expect(emulator.stats.anthropicCodesIssued).toBe(1);
    expect(emulator.stats.anthropicExchanges).toBe(1);

    // 5. Replaying the exact same single-use code against the token endpoint must fail.
    const [rawCode, rawState] = codeValue!.split("#", 2);
    const replay = await emulator.fetch("https://platform.claude.com/v1/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
        code: rawCode,
        state: rawState,
        redirect_uri: "https://platform.claude.com/oauth/code/callback",
        code_verifier: rawState,
      }),
    });
    expect(replay.status).toBe(400);
    expect(emulator.stats.anthropicRejectedExchanges).toBe(1);
  });

  it("completes the real ChatGPT device-code flow via browser approval", async () => {
    const emulator = new ModelOAuthEmulator({ devicePollIntervalSeconds: 1 });
    const logins = new PiOAuthLogins(createModelOAuthLogin({ fetch: emulator.fetch }));

    const started = await logins.begin({
      ...actor,
      provider: "openai-codex",
      persist: async ({ credential, provider }) => ({
        provider,
        accountId: credential.accountId,
        access: credential.access,
      }),
    });
    expect(started.mode).toBe("device-code");
    if (started.mode !== "device-code") throw new Error("expected device-code");
    expect(started.verificationUri).toBe("https://auth.openai.com/codex/device");
    expect(started.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{5}$/);

    // Approve in the emulated device page.
    const devicePage = await emulator.handleBrowserRequest(new Request(started.verificationUri));
    expect(devicePage.status).toBe(200);
    expect(await devicePage.text()).toContain("TEST EMULATOR");

    const approved = await emulator.handleBrowserRequest(
      new Request("https://auth.openai.com/codex/device/decision", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          account_id: "syn-chatgpt-plus",
          user_code: started.userCode,
          decision: "approve",
        }).toString(),
      }),
    );
    expect(approved.status).toBe(200);
    expect(await approved.text()).toContain("Device approved");

    let finished = await logins.finish(started.loginId, actor);
    for (let attempt = 0; attempt < 60 && finished.status === "pending"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      finished = await logins.finish(started.loginId, actor);
    }
    expect(finished).toMatchObject({
      status: "connected",
      provider: "openai-codex",
      value: { provider: "openai-codex", accountId: "syn-chatgpt-plus" },
    });
    expect(emulator.stats.deviceCodesIssued).toBe(1);
    expect(emulator.stats.deviceExchanges).toBe(1);
  });

  it("blocks any real outbound host on emulator.fetch", async () => {
    const emulator = new ModelOAuthEmulator();
    await expect(
      emulator.fetch("https://example.com/oauth/token", { method: "POST" }),
    ).rejects.toThrow(/Unexpected OAuth provider request/);
  });
});
