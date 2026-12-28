import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { EmailEmulator } from "@rakazo/adapters";
import type { AccessDriver } from "./access.js";

export async function verifyRecovery(
  { click, has, shown, shot, send, wait }: AccessDriver,
  apiUrl: string,
  mail: EmailEmulator,
) {
  const link = async (pattern: RegExp) => {
    for (let i = 0; i < 100; i++) {
      for (const message of mail.sent.splice(0)) {
        const value = message.text.match(pattern)?.[0];
        if (value) {
          assert(new URL(value).origin === apiUrl);
          return value;
        }
      }
      await delay(20);
    }
    throw Error("Expected an emulated account email");
  };
  const fill = async (field: string, text: string, label: string) => {
    send({ field: `account-${field}`, text });
    await wait("account form", () => has(label));
  };
  await wait("server picker", () => has("Connect"));
  send({ field: "origin", text: apiUrl });
  await wait("server address", () => has("Connect"));
  await click("Connect", () => has("Create account"));
  await click("Create account", () => has("Back to sign in"));
  await fill("name", "Reader", "Create account");
  await fill("email", "reader@example.test", "Create account");
  await fill("password", "local-example-only", "Create account");
  await click("Create account", () => has("Verify email"));
  await shot("verify-email");
  const verification = /https?:\/\/\S+\/verify-email\?token=\S+/;
  await link(verification);
  await click("Resend verification email", () => shown("Check your email for a new link."));
  await fill("link", await link(verification), "Verify email");
  await click("Verify email", () => shown("Email verified"));
  await click("Back to sign in", () => has("Forgot password?"));
  await click("Forgot password?", () => has("Send password reset link"));
  await click("Send password reset link", () => has("Continue"));
  await fill("link", "https://elsewhere.example.test/reset-password?token=wrong", "Continue");
  await click("Continue", () => shown("Paste the original email link"));
  await fill("link", await link(/https?:\/\/\S+\/reset-password\/\S+/), "Continue");
  await click("Continue", () => has("Reset password"));
  await click("Switch appearance", () => has("Reset password"));
  await shot("reset-password");
  const password = "different-local-password";
  await fill("password", password, "Reset password");
  await fill("confirm", "mismatch", "Reset password");
  await click("Reset password", () => shown("Passwords do not match."));
  await fill("confirm", password, "Reset password");
  await click("Reset password", () => shown("Password updated"));
  await click("Back to sign in", () => has("Sign in"));
  await fill("password", password, "Sign in");
  await click("Sign in", () => shown("Create your first bot"));
}
