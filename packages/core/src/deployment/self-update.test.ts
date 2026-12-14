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
      url: "https://github.com/sahilsaini432/autobots",
    });
    expect(normalizeRepoUrl("  https://github.com/me/autobots.git/  ")).toEqual({
      url: "https://github.com/me/autobots.git",
    });
    expect(normalizeRepoUrl("https://git.example.com:8443/team/autobots.git")).toEqual({
      url: "https://git.example.com:8443/team/autobots.git",
    });
  });

  it("accepts ssh remotes in both spellings", () => {
    expect(normalizeRepoUrl("git@github.com:me/autobots.git")).toEqual({
      url: "git@github.com:me/autobots.git",
    });
    expect(normalizeRepoUrl("ssh://git@github.com/me/autobots.git")).toEqual({
      url: "ssh://git@github.com/me/autobots.git",
    });
  });

  it("refuses transports and shapes that are not a git remote", () => {
    for (const input of [
      "",
      "   ",
      "http://github.com/me/autobots",
      "git://github.com/me/autobots",
      "file:///etc/passwd",
      "/srv/autobots",
      "https://github.com",
      "https://github.com/onlyone",
      "https://github.com/me/../../etc",
      "https://user:secret@github.com/me/autobots",
      "https://token@github.com/me/autobots",
      "ssh://bad%0auser@github.com/me/autobots",
      "https://github.com/me/autobots?x=1",
      "https://github.com/me/autobots#frag",
      "https://github.com/me/rak azo",
      "--upload-pack=touch /tmp/pwned",
      "-o ProxyCommand=id",
      `https://github.com/me/autobots${"x".repeat(400)}`,
    ]) {
      expect(normalizeRepoUrl(input), input).toHaveProperty("error");
    }
  });

  it("rejects an embedded newline that could smuggle a second argument", () => {
    expect(normalizeRepoUrl("https://github.com/me/autobots\n--exec=id")).toHaveProperty("error");
  });
});

describe("repoIdentity", () => {
  it("treats every spelling of the same remote as one repository", () => {
    const identity = "github.com/sahilsaini432/autobots";
    expect(repoIdentity("https://github.com/sahilsaini432/autobots")).toBe(identity);
    expect(repoIdentity("https://github.com/sahilsaini432/autobots.git")).toBe(identity);
    expect(repoIdentity("git@github.com:sahilsaini432/autobots.git")).toBe(identity);
    expect(repoIdentity("ssh://git@github.com/Sahilsaini432/Autobots")).toBe(identity);
    expect(repoIdentity("not a url")).toBeNull();
  });

  it("only calls the real upstream official", () => {
    expect(isOfficialRepoUrl("git@github.com:sahilsaini432/autobots.git")).toBe(true);
    expect(isOfficialRepoUrl("https://github.com/autobotsbot/autobots.git")).toBe(true);
    expect(isOfficialRepoUrl("git@github.com:autobotsbot/autobots.git")).toBe(true);
    expect(isOfficialRepoUrl("https://github.com/attacker/autobots")).toBe(false);
    expect(isOfficialRepoUrl("https://github.com/autobotsbot/autobots-fork")).toBe(false);
    expect(isOfficialRepoUrl("https://githubb.com/sahilsaini432/autobots")).toBe(false);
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
