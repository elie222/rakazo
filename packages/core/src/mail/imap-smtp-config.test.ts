import { describe, expect, it } from "vitest";
import { buildReplyThreadHeaders, validateImapSmtpServerConfig } from "./imap-smtp-config.js";

describe("IMAP/SMTP helpers", () => {
  it("validates server host, port, TLS mode, and username", () => {
    expect(
      validateImapSmtpServerConfig({
        host: " imap.fastmail.com ",
        port: 993,
        tls: "TLS",
        username: " user@example.com ",
      }),
    ).toEqual({
      ok: true,
      config: {
        host: "imap.fastmail.com",
        port: 993,
        tls: "tls",
        username: "user@example.com",
      },
    });
    expect(
      validateImapSmtpServerConfig({
        host: "bad host",
        port: 993,
        tls: "tls",
        username: "user@example.com",
      }).ok,
    ).toBe(false);
    expect(
      validateImapSmtpServerConfig({
        host: "imap.example.com",
        port: 70_000,
        tls: "starttls",
        username: "user@example.com",
      }).ok,
    ).toBe(false);
    expect(
      validateImapSmtpServerConfig({
        host: "imap.example.com",
        port: 993,
        tls: "sslv3",
        username: "user@example.com",
      }).ok,
    ).toBe(false);
  });

  it("builds deduplicated In-Reply-To and References headers in thread order", () => {
    expect(
      buildReplyThreadHeaders({
        parentMessageId: "<m3@example.com>",
        parentReferences: "<m1@example.com> <m2@example.com> <m1@example.com>",
      }),
    ).toEqual({
      inReplyTo: "<m3@example.com>",
      references: "<m1@example.com> <m2@example.com> <m3@example.com>",
    });
    expect(buildReplyThreadHeaders({})).toEqual({});
  });
});
