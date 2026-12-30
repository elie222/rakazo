import { describe, expect, it, vi } from "vitest";
import {
  canonicalizeInfisicalFolder,
  formatInfisicalReference,
  isInfisicalFolderAllowed,
  isInfisicalReference,
  parseInfisicalReference,
  parseInfisicalReferenceFolders,
  readInfisicalReference,
  validateInfisicalReferenceKey,
} from "./infisical-reference.js";

describe("canonicalizeInfisicalFolder", () => {
  it("normalizes duplicate and trailing slashes while preserving root", () => {
    expect(canonicalizeInfisicalFolder("/")).toBe("/");
    expect(canonicalizeInfisicalFolder("///")).toBe("/");
    expect(canonicalizeInfisicalFolder("/apps/git/")).toBe("/apps/git");
    expect(canonicalizeInfisicalFolder("/apps//git///prod/")).toBe("/apps/git/prod");
  });

  it("rejects relative paths, traversal segments, backslashes, and null bytes", () => {
    expect(canonicalizeInfisicalFolder("")).toBeNull();
    expect(canonicalizeInfisicalFolder("apps/git")).toBeNull();
    expect(canonicalizeInfisicalFolder("/apps/../other")).toBeNull();
    expect(canonicalizeInfisicalFolder("/apps/./git")).toBeNull();
    expect(canonicalizeInfisicalFolder("/apps\\git")).toBeNull();
    expect(canonicalizeInfisicalFolder("/apps/git\0")).toBeNull();
    expect(canonicalizeInfisicalFolder(" /apps/git")).toBeNull();
    expect(canonicalizeInfisicalFolder("/apps/ git")).toBeNull();
  });
});

describe("parseInfisicalReferenceFolders", () => {
  it("parses and deduplicates canonical folders", () => {
    expect(parseInfisicalReferenceFolders(undefined)).toEqual([]);
    expect(parseInfisicalReferenceFolders("  ")).toEqual([]);
    expect(parseInfisicalReferenceFolders("/apps/git/, /apps/home, /apps/git")).toEqual([
      "/apps/git",
      "/apps/home",
    ]);
  });

  it("throws on invalid entries", () => {
    expect(() => parseInfisicalReferenceFolders("/apps/git, ../secrets")).toThrow();
    expect(() => parseInfisicalReferenceFolders("relative/path")).toThrow();
  });
});

describe("isInfisicalFolderAllowed", () => {
  it("enforces strict segment boundaries", () => {
    const allowed = ["/apps/git", "/apps/home"];
    expect(isInfisicalFolderAllowed("/apps/git", allowed)).toBe(true);
    expect(isInfisicalFolderAllowed("/apps/git/", allowed)).toBe(true);
    expect(isInfisicalFolderAllowed("/apps/git/ci", allowed)).toBe(true);
    expect(isInfisicalFolderAllowed("/apps/github", allowed)).toBe(false);
    expect(isInfisicalFolderAllowed("/apps/git/../other", allowed)).toBe(false);
    expect(isInfisicalFolderAllowed("/apps/git", [])).toBe(false);
  });

  it("allows nested folders under root allowlist", () => {
    expect(isInfisicalFolderAllowed("/apps/git", ["/"])).toBe(true);
  });
});

describe("reference encoding and validation", () => {
  it("round-trips valid references with a read-only prefix", () => {
    const ref = formatInfisicalReference("/apps/git/", "GITHUB_TOKEN");
    expect(isInfisicalReference(ref)).toBe(true);
    expect(ref.startsWith("infisical-ref:v1:")).toBe(true);
    expect(parseInfisicalReference(ref)).toEqual({
      folder: "/apps/git",
      key: "GITHUB_TOKEN",
    });
  });

  it("rejects owned infisical:v1: secrets and malformed references", () => {
    expect(isInfisicalReference("infisical:v1:abc")).toBe(false);
    expect(parseInfisicalReference("infisical:v1:abc")).toBeNull();
    expect(parseInfisicalReference("infisical-ref:v1:only-folder")).toBeNull();
    expect(parseInfisicalReference("infisical-ref:v1:%2Fapps%2Fgit:bad/key")).toBeNull();
    expect(parseInfisicalReference("infisical-ref:v1:%2F..%2Fetc:TOKEN")).toBeNull();
    expect(validateInfisicalReferenceKey("GITHUB_TOKEN")).toBe(true);
    expect(validateInfisicalReferenceKey("../TOKEN")).toBe(false);
    expect(validateInfisicalReferenceKey("BAD KEY")).toBe(false);
  });
});

describe("readInfisicalReference", () => {
  it("reads an allowed key with a GET request only", async () => {
    const ref = formatInfisicalReference("/apps/git", "GITHUB_TOKEN");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ secret: { secretValue: "ghp_test_value" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await readInfisicalReference({
      ref,
      baseUrl: "https://infisical.example.com/",
      accessToken: "tok_readonly",
      projectId: "proj-1",
      environment: "prod",
      allowedFolders: ["/apps/git"],
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({ ok: true, value: "ghp_test_value" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("GET");
    expect(url).toBe(
      "https://infisical.example.com/api/v4/secrets/GITHUB_TOKEN?workspaceId=proj-1&environment=prod&secretPath=%2Fapps%2Fgit",
    );
  });

  it("denies folders outside the allowlist without making a network request", async () => {
    const ref = formatInfisicalReference("/apps/github", "GITHUB_TOKEN");
    const fetchMock = vi.fn();

    const result = await readInfisicalReference({
      ref,
      baseUrl: "https://infisical.example.com",
      accessToken: "tok_readonly",
      projectId: "proj-1",
      environment: "prod",
      allowedFolders: ["/apps/git"],
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("folder_not_allowed");
      expect(result.diagnostic).not.toContain("tok_readonly");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns redacted diagnostics for 404 and upstream errors", async () => {
    const ref = formatInfisicalReference("/apps/git", "MISSING_TOKEN");
    const notFound = await readInfisicalReference({
      ref,
      baseUrl: "https://infisical.example.com",
      accessToken: "tok_readonly",
      projectId: "proj-1",
      environment: "prod",
      allowedFolders: ["/apps/git"],
      fetch: vi
        .fn()
        .mockResolvedValue(new Response("", { status: 404 })) as unknown as typeof fetch,
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.reason).toBe("not_found");
      expect(notFound.diagnostic).not.toContain("tok_readonly");
    }

    const denied = await readInfisicalReference({
      ref,
      baseUrl: "https://infisical.example.com",
      accessToken: "tok_readonly",
      projectId: "proj-1",
      environment: "prod",
      allowedFolders: ["/apps/git"],
      fetch: vi
        .fn()
        .mockResolvedValue(new Response("", { status: 403 })) as unknown as typeof fetch,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.reason).toBe("unavailable");
      expect(denied.diagnostic).toContain("403");
      expect(denied.diagnostic).not.toContain("tok_readonly");
    }
  });
});
