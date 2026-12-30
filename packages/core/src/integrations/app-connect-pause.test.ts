import { describe, expect, it } from "vitest";
import {
  resolveReplyDuringPendingAppConnect,
  shouldPauseForAppAuthFailure,
} from "./app-connect-pause.js";

describe("app connect pause helpers", () => {
  it("pauses only once per app for single calls rejected before execution", () => {
    expect(
      shouldPauseForAppAuthFailure({
        appKey: "gmail",
        toolName: "gmail_send_email",
        rejectedBeforeExecution: true,
        cardedAppKeys: new Set(),
      }),
    ).toBe(true);

    expect(
      shouldPauseForAppAuthFailure({
        appKey: "gmail",
        toolName: "gmail_send_email",
        rejectedBeforeExecution: false,
        cardedAppKeys: new Set(),
      }),
    ).toBe(false);

    expect(
      shouldPauseForAppAuthFailure({
        appKey: "gmail",
        toolName: "COMPOSIO_MULTI_EXECUTE_TOOL",
        rejectedBeforeExecution: true,
        cardedAppKeys: new Set(),
      }),
    ).toBe(false);

    expect(
      shouldPauseForAppAuthFailure({
        appKey: "Gmail",
        toolName: "gmail_list_messages",
        rejectedBeforeExecution: true,
        cardedAppKeys: new Set(["gmail"]),
      }),
    ).toBe(false);
  });

  it("resumes on a typed reply only if the app is already connected", () => {
    expect(resolveReplyDuringPendingAppConnect({ appConnected: true })).toBe("resume");
    expect(resolveReplyDuringPendingAppConnect({ appConnected: false })).toBe("retire");
  });
});
