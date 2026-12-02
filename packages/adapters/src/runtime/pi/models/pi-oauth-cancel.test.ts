import { expect, it, vi } from "vitest";
import { PiOAuthLogins } from "./pi-oauth.js";

it.each([
  { action: "cancelled", shareSessionSignal: false },
  { action: "cancelled", shareSessionSignal: true },
  { action: "left", shareSessionSignal: false },
  { action: "left", shareSessionSignal: true },
] as const)(
  "ends manual-code sign-in after provider cleanup ($action, shared signal: $shareSessionSignal)",
  async ({ action, shareSessionSignal }) => {
    const providerCleanup = vi.fn();
    const promptRejected = vi.fn();
    const persist = vi.fn(async () => "saved");
    const logins = new PiOAuthLogins<string>(async (_provider, _type, interaction) => {
      interaction.notify({ type: "auth_url", url: "https://claude.ai/oauth/authorize?fixture=1" });
      // A CLI can already be listening for cancellation to stop its child process.
      interaction.signal?.addEventListener("abort", providerCleanup, { once: true });
      try {
        await interaction.prompt({
          type: "manual_code",
          message: "Paste code",
          ...(shareSessionSignal && interaction.signal ? { signal: interaction.signal } : {}),
        });
      } catch (error) {
        promptRejected(error);
        throw error;
      }
      throw new Error("The prompt must not resolve after cancellation");
    });
    const actor = { userId: "owner", spaceId: "space" };
    const started = await logins.begin({ ...actor, provider: "anthropic", persist });

    // Unlike device-code approval, a manual-code prompt cannot finish after the app leaves.
    await logins.cancel(started.loginId, actor, action);
    await vi.waitFor(() => {
      expect(promptRejected).toHaveBeenCalledExactlyOnceWith(new Error("Sign-in cancelled."));
    });

    expect(providerCleanup).toHaveBeenCalledTimes(1);
    expect(persist).not.toHaveBeenCalled();
  },
);
