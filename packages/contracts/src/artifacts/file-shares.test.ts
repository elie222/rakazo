import { describe, expect, it } from "vitest";
import { fileShareSelection, fileShareToken, fileShareUrl } from "./file-shares.js";

describe("file share links", () => {
  const token = "A".repeat(43);

  it("puts the token before a plain file name", () => {
    expect(fileShareUrl("https://app.example.test", "Q3 Report (final).PDF", token)).toBe(
      `https://app.example.test/api/v1/files/shared/${token}/q3-report-final-.pdf`,
    );
    expect(fileShareUrl("https://app.example.test", "日本語", token)).toBe(
      `https://app.example.test/api/v1/files/shared/${token}`,
    );
    expect(fileShareUrl("https://app.example.test", `--..${"a".repeat(78)}---.txt`, token)).toBe(
      `https://app.example.test/api/v1/files/shared/${token}/${"a".repeat(78)}`,
    );
    expect(fileShareUrl("https://app.example.test", `${"-".repeat(50_000)}report.txt`, token)).toBe(
      `https://app.example.test/api/v1/files/shared/${token}/report.txt`,
    );
  });

  it("accepts only a whole token", () => {
    expect(fileShareToken(token)).toBe(token);
    expect(fileShareToken(`x${token}`)).toBeNull();
    expect(fileShareToken("short")).toBeNull();
    expect(fileShareToken(`${"A".repeat(42)}.`)).toBeNull();
  });

  it("derives shared toggle state and guards pending or redundant choices", () => {
    const idlePrivate = fileShareSelection(null, { pending: false });
    expect(idlePrivate.shared).toBe(false);
    expect(idlePrivate.canChoose(true)).toBe(true);
    expect(idlePrivate.canChoose(false)).toBe(false);

    const pendingOn = fileShareSelection(null, { pending: true, input: true });
    expect(pendingOn.shared).toBe(true);
    expect(pendingOn.canChoose(true)).toBe(false);
    expect(pendingOn.canChoose(false)).toBe(false);

    const idleShared = fileShareSelection(`https://app.example.test/${token}`, { pending: false });
    expect(idleShared.shared).toBe(true);
    expect(idleShared.canChoose(false)).toBe(true);
    expect(idleShared.canChoose(true)).toBe(false);

    const pendingOff = fileShareSelection(`https://app.example.test/${token}`, {
      pending: true,
      input: false,
    });
    expect(pendingOff.shared).toBe(false);
    expect(pendingOff.canChoose(true)).toBe(false);

    const unreadable = fileShareSelection(null, { pending: false }, true);
    expect(unreadable.shared).toBe(true);
    expect(unreadable.canChoose(false)).toBe(true);
    expect(unreadable.canChoose(true)).toBe(false);
  });
});
