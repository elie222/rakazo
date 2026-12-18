import { describe, expect, it } from "vitest";
import { attachmentDisposition, safeDownloadName, sharedFileHeaders } from "./file-download.js";

describe("safeDownloadName", () => {
  it("removes paths, control and direction-overriding characters", () => {
    expect(safeDownloadName("../../etc/passwd")).toBe("_.._etc_passwd");
    expect(safeDownloadName("a\r\nb\u0000.txt")).toBe("ab.txt");
    expect(safeDownloadName("invoice‮txt.exe")).toBe("invoicetxt.exe");
    expect(safeDownloadName('say "hi"; rm.txt')).toBe("say _hi__ rm.txt");
  });

  it("never starts with a dot or ends hidden, and has a fallback", () => {
    expect(safeDownloadName(".htaccess")).toBe("htaccess");
    expect(safeDownloadName("  ...  ")).toBe("download");
    expect(safeDownloadName("")).toBe("download");
    expect(safeDownloadName("CON.txt")).toBe("_CON.txt");
  });

  it("shortens a long name but keeps its extension", () => {
    const name = safeDownloadName(`${"a".repeat(400)}.pdf`);
    expect(name.length).toBeLessThanOrEqual(150);
    expect(name.endsWith(".pdf")).toBe(true);
  });
});

describe("attachmentDisposition", () => {
  it("is always an attachment with an ASCII fallback and the UTF-8 name", () => {
    const header = attachmentDisposition('Résumé "final".html');
    expect(header.startsWith("attachment; ")).toBe(true);
    expect(header).toContain('filename="R_sum_ _final_.html"');
    expect(header).toContain("filename*=UTF-8''R%C3%A9sum%C3%A9%20_final_.html");
  });
});

describe("sharedFileHeaders", () => {
  it("serves opaque bytes that cannot run on the app's origin", () => {
    const headers = sharedFileHeaders({ name: "page.svg", size: 12 });
    expect(headers["content-type"]).toBe("application/octet-stream");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["content-security-policy"]).toContain("sandbox");
    expect(headers["content-security-policy"]).toContain("default-src 'none'");
    expect(headers["content-disposition"]).toMatch(/^attachment;/);
    expect(headers["content-length"]).toBe("12");
    expect(headers["cache-control"]).toContain("no-store");
  });
});
