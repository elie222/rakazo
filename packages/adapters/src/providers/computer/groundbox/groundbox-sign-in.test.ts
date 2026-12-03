import { expect, it } from "vitest";
import {
  computerSignInClient,
  computerSignInUrl,
} from "../../../computers/sign-in/computer-sign-in.js";
import { groundboxComputer } from "./groundbox-computer.js";

it("offers sign-in once the deployment sets its public Groundbox app, with no secret", () => {
  expect(computerSignInClient("groundbox", {})).toBeUndefined();
  const client = computerSignInClient("groundbox", { groundboxOAuthClientId: "gbc_fake" });
  expect(client).toMatchObject({ provider: "groundbox", clientId: "gbc_fake" });
  expect(client).not.toHaveProperty("clientSecret");
});

it("asks Groundbox only for the sandbox scopes, with PKCE", () => {
  const client = computerSignInClient("groundbox", { groundboxOAuthClientId: "gbc_fake" })!;
  const url = new URL(
    computerSignInUrl(client, {
      userId: "user-1",
      redirectUri: "https://rakazo.example/computers/sign-in/callback",
      key: "fake-state-key",
    }),
  );
  expect(url.origin + url.pathname).toBe("https://api.groundbox.dev/oauth/authorize");
  expect(url.searchParams.get("client_id")).toBe("gbc_fake");
  expect(url.searchParams.get("scope")).toBe("sandboxes:read sandboxes:write");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
});

it("uses the signed-in key in place of the API key", async () => {
  const provider = await groundboxComputer.create({ accessToken: async () => "gbx_signed_in" });
  expect(provider).toBeDefined();
});
