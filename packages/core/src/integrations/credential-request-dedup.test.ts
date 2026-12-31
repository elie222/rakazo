import { describe, expect, it } from "vitest";
import {
  findExistingOriginAccess,
  pendingCredentialRequestKey,
  shouldCreatePendingCredentialRequest,
} from "./credential-request-dedup.js";

describe("credential request dedup helpers", () => {
  it("detects existing saved logins or connected apps by normalized origin", () => {
    expect(
      findExistingOriginAccess({
        origin: "https://app.example.com/settings",
        savedLoginOrigins: ["https://app.example.com"],
      }),
    ).toEqual({ kind: "saved_login", origin: "https://app.example.com" });

    expect(
      findExistingOriginAccess({
        origin: "https://mail.example.com/inbox",
        connectedAppOrigins: ["https://mail.example.com/"],
      }),
    ).toEqual({ kind: "connected_app", origin: "https://mail.example.com" });

    expect(
      findExistingOriginAccess({
        origin: "https://new.example.com",
        savedLoginOrigins: ["https://app.example.com"],
      }),
    ).toBeNull();
  });

  it("deduplicates pending requests per normalized service and account", () => {
    const key = pendingCredentialRequestKey({
      service: "https://app.example.com/login",
      account: " Admin@Example.com ",
    });
    expect(key).toBe("https://app.example.com::admin@example.com");
    expect(
      shouldCreatePendingCredentialRequest({
        pendingKeys: new Set([key]),
        service: "https://app.example.com",
        account: "admin@example.com",
      }),
    ).toBe(false);
    expect(
      shouldCreatePendingCredentialRequest({
        pendingKeys: new Set([key]),
        service: "https://app.example.com",
        account: "other@example.com",
      }),
    ).toBe(true);
  });
});
