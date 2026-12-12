import {
  CONNECTOR_AUTH_UNAVAILABLE,
  MCP_OAUTH_CLIENT_REQUIRED,
  textedCodeConflictCode,
} from "@rakazo/contracts";
import { MODEL_IMAGE_INPUT_ERROR } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { authErrorText, errorText } from "./user-error.js";

describe("authErrorText", () => {
  it("asks for a valid email when the server rejects its format", () => {
    expect(authErrorText({ code: "INVALID_EMAIL" }, "Fallback")).toBe("Enter a valid email");
  });

  it("maps PASSWORD_AUTH_DISABLED before the server message", () => {
    expect(
      authErrorText({ code: "PASSWORD_AUTH_DISABLED", message: "Server message" }, "Fallback"),
    ).toBe("Password sign-in is turned off on this server");
  });

  it("maps email code failures", () => {
    expect(authErrorText({ code: "INVALID_OTP", message: "Invalid OTP" }, "Fallback")).toBe(
      "Invalid code",
    );
    for (const code of ["OTP_EXPIRED", "TOO_MANY_ATTEMPTS"]) {
      expect(authErrorText({ code, message: "Server message" }, "Fallback")).toBe(
        "Request a new code",
      );
    }
  });

  it("replaces Better Auth's raw too-long password message with the limit", () => {
    expect(
      authErrorText({ code: "PASSWORD_TOO_LONG", message: "Password too long" }, "Fallback"),
    ).toBe("Password must be 128 characters or fewer");
  });

  it("says when a deactivated account tries to sign in", () => {
    expect(authErrorText({ code: "ACCOUNT_DEACTIVATED" }, "Fallback")).toBe(
      "This account is deactivated",
    );
  });

  it("keeps messages from older servers", () => {
    expect(authErrorText({ message: "Registration is closed" }, "Fallback")).toBe(
      "Registration is closed",
    );
  });
});

it("recognizes image compatibility errors from old clients and new servers", () => {
  expect(errorText(new Error(MODEL_IMAGE_INPUT_ERROR))).toBe(MODEL_IMAGE_INPUT_ERROR);
  expect(errorText(`  ${MODEL_IMAGE_INPUT_ERROR}  `)).toBe(MODEL_IMAGE_INPUT_ERROR);
});

it("shows copy for an app whose auth is not set up, never the provider response", () => {
  const error = Object.assign(new Error('400 {"error":{"slug":"ToolRouterV2_NoManagedAuth"}}'), {
    code: CONNECTOR_AUTH_UNAVAILABLE,
  });
  expect(errorText(error, "Could not connect")).toBe(
    "This app needs its own sign-in setup to connect.",
  );
});

it("asks for an OAuth client ID when the server cannot register one", () => {
  const error = Object.assign(new Error("Incompatible auth server"), {
    code: MCP_OAUTH_CLIENT_REQUIRED,
  });
  expect(errorText(error, "Could not sign in")).toBe("Needs an OAuth client ID");
});

it("says why a texted code could not be used, not that the card stopped waiting", () => {
  const refused = (reason: Parameters<typeof textedCodeConflictCode>[0]) =>
    errorText(
      Object.assign(new Error("This card is no longer waiting for a code"), {
        code: textedCodeConflictCode(reason),
      }),
    );
  expect(refused("rate")).toBe(
    "Texted codes are typed at most 6 times an hour. Type this code yourself.",
  );
  expect(refused("disabled")).toBe("Texted codes are switched off. Type this code yourself.");
  expect(refused("gate")).toBe("This code can no longer be typed for you. Type it yourself.");
  expect(refused("taken")).toBe("This card is no longer waiting for a code.");
});
