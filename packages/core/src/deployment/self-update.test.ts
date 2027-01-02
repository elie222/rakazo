import { describe, expect, it } from "vitest";
import {
  isOfficialRepoUrl,
  normalizeRepoUrl,
  normalizeUpdateBranch,
  OFFICIAL_REPO_URL,
  parseGitStatusPorcelain,
  repoIdentity,
} from "./self-update.js";

describe("normalizeRepoUrl", () => {
  it("accepts the official repository and https forks", () => {
    expect(normalizeRepoUrl(OFFICIAL_REPO_URL)).toEqual({
      url: "https://github.com/elie222/rakazo",
    });
    expect(normalizeRepoUrl("  https://github.com/me/rakazo.git/  ")).toEqual({
      url: "https://github.com/me/rakazo.git",
    });
    expect(normalizeRepoUrl("https://git.example.com:8443/team/rakazo.git")).toEqual({
      url: "https://git.example.com:8443/team/rakazo.git",
    });
  });

  it("accepts ssh remotes in both spellings", () => {
    expect(normalizeRepoUrl("git@github.com:me/rakazo.git")).toEqual({
      url: "git@github.com:me/rakazo.git",
    });
    expect(normalizeRepoUrl("ssh://git@github.com/me/rakazo.git")).toEqual({
      url: "ssh://git@github.com/me/rakazo.git",
    });
  });

  it("refuses transports and shapes that are not a git remote", () => {
    for (const input of [
      "",
      "   ",
      "http://github.com/me/rakazo",
      "git://github.com/me/rakazo",
      "file:///etc/passwd",
      "/srv/rakazo",
      "https://github.com",
      "https://github.com/onlyone",
      "https://github.com/me/../../etc",
      "https://user:secret@github.com/me/rakazo",
      "https://token@github.com/me/rakazo",
      "ssh://bad%0auser@github.com/me/rakazo",
      "https://github.com/me/rakazo?x=1",
      "https://github.com/me/rakazo#frag",
      "https://github.com/me/rak azo",
      "--upload-pack=touch /tmp/pwned",
      "-o ProxyCommand=id",
      `https://github.com/me/rakazo${"x".repeat(400)}`,
    ]) {
      expect(normalizeRepoUrl(input), input).toHaveProperty("error");
    }
  });

  it("rejects an embedded newline that could smuggle a second argument", () => {
    expect(normalizeRepoUrl("https://github.com/me/rakazo\n--exec=id")).toHaveProperty("error");
  });
});

describe("repoIdentity", () => {
  it("treats every spelling of the same remote as one repository", () => {
    const identity = "github.com/elie222/rakazo";
    expect(repoIdentity("https://github.com/elie222/rakazo")).toBe(identity);
    expect(repoIdentity("https://github.com/elie222/rakazo.git")).toBe(identity);
    expect(repoIdentity("https://github.com/elie222/rakazo.GIT")).toBe(identity);
    expect(repoIdentity("git@github.com:elie222/rakazo.git")).toBe(identity);
    expect(repoIdentity("ssh://git@github.com/Elie222/Rakazo")).toBe(identity);
    expect(repoIdentity("not a url")).toBeNull();
  });

  it("only calls the real upstream official", () => {
    expect(isOfficialRepoUrl("git@github.com:elie222/rakazo.git")).toBe(true);
    expect(isOfficialRepoUrl("https://github.com/rakazobot/rakazo.git")).toBe(true);
    expect(isOfficialRepoUrl("git@github.com:rakazobot/rakazo.git")).toBe(true);
    expect(isOfficialRepoUrl("https://github.com/attacker/rakazo")).toBe(false);
    expect(isOfficialRepoUrl("https://github.com/rakazobot/rakazo-fork")).toBe(false);
    expect(isOfficialRepoUrl("https://githubb.com/elie222/rakazo")).toBe(false);
  });
});

describe("normalizeUpdateBranch", () => {
  it("accepts ordinary branch names", () => {
    expect(normalizeUpdateBranch("  main  ")).toEqual({ branch: "main" });
    expect(normalizeUpdateBranch("release/1.2")).toEqual({ branch: "release/1.2" });
  });

  it("refuses names git would reject or that could be read as a flag", () => {
    for (const input of [
      "",
      "with space",
      "-f",
      "a..b",
      "tip@{1}",
      "bad~1",
      "x:y",
      ".hidden",
      "feature/.hidden",
      "feature//nested",
      "trailing.",
      "@",
      "/lead",
      "t/",
      "x.lock",
    ]) {
      expect(normalizeUpdateBranch(input), input).toHaveProperty("error");
    }
  });
});

describe("parseGitStatusPorcelain", () => {
  it("reports a clean tree for empty output", () => {
    expect(parseGitStatusPorcelain("")).toEqual({ clean: true, changed: [] });
    expect(parseGitStatusPorcelain("\n  \n")).toEqual({ clean: true, changed: [] });
  });

  it("lists tracked modifications", () => {
    expect(parseGitStatusPorcelain(" M apps/api/src/app.ts\nA  packages/core/src/x.ts\n")).toEqual({
      clean: false,
      changed: ["apps/api/src/app.ts", "packages/core/src/x.ts"],
    });
  });
});
