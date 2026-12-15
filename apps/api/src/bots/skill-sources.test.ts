import { previewSkillSource, skillStoreUrl } from "@rakazo/adapters";
import { buildSkillMd } from "@rakazo/core";
import { strToU8, zipSync } from "fflate";
import { expect, it, vi } from "vitest";

const content = buildSkillMd({
  name: "brief",
  description: "Summarize a report",
  body: "List the decisions.",
});
const zip = zipSync({
  "repo-abc/skills/brief/SKILL.md": strToU8(content),
  "repo-abc/skills/brief/script.sh": strToU8("ignored"),
  "repo-abc/other/SKILL.md": strToU8(content.replace("brief", "other")),
});
const response = (body: Uint8Array) => ({
  body,
  contentType: null,
  status: 200,
  url: "https://example.org",
});

it.each([
  [
    "https://github.com/team/guide/tree/main/skills",
    "https://api.github.com/repos/team/guide/zipball/main",
    1,
  ],
  [
    "https://gitlab.com/group/sub/guide/-/tree/main/skills",
    "https://gitlab.com/api/v4/projects/group%2Fsub%2Fguide/repository/archive.zip?sha=main",
    0,
  ],
  [
    "https://git.example.org/group/guide/-/tree/release/skills",
    "https://git.example.org/api/v4/projects/group%2Fguide/repository/archive.zip?sha=release",
    0,
  ],
] as const)("previews only the requested folder in %s", async (url, endpoint, maxRedirects) => {
  const fetchBytes = vi.fn(async () => response(zip));
  const skills = await previewSkillSource({ url, token: "test-token" }, undefined, fetchBytes);
  expect(skills).toEqual([{ name: "brief", description: "Summarize a report", content }]);
  expect(fetchBytes).toHaveBeenCalledWith(
    endpoint,
    expect.objectContaining({
      headers: expect.objectContaining({ authorization: "Bearer test-token" }),
      maxRedirects,
      allowedPorts: [443],
    }),
  );
});

it("reads a private store without following links from the catalog", async () => {
  const fetchBytes = vi.fn(async () =>
    response(strToU8(JSON.stringify({ skills: [{ content, url: "https://example.net" }] }))),
  );
  const skills = await previewSkillSource(
    { url: "https://example.org/store", token: "example-token" },
    undefined,
    fetchBytes,
  );
  expect(skills[0]?.content).toBe(content);
  expect(fetchBytes).toHaveBeenCalledTimes(1);
});

it("imports only skill documents and rejects invalid paths and duplicate names", async () => {
  const preview = (bytes: Uint8Array) =>
    previewSkillSource({ archive: Buffer.from(bytes).toString("base64") });
  expect((await preview(zip)).map((s) => s.name)).toEqual(["brief", "other"]);
  await expect(preview(zipSync({ "../SKILL.md": strToU8(content) }))).rejects.toThrow();
  await expect(
    preview(zipSync({ "SKILL.md": strToU8(content), "a/SKILL.md": strToU8(content) })),
  ).rejects.toThrow("Duplicate");
  await expect(
    preview(zipSync({ "SKILL.md": strToU8(content + "a".repeat(400001)) })),
  ).rejects.toThrow();
});

it("rejects a catalog that echoes a private token into a skill", async () => {
  const token = "fixture-echo";
  await expect(
    previewSkillSource({ url: "https://example.org/store", token }, undefined, async () =>
      response(strToU8(JSON.stringify({ skills: [{ content: content + token }] }))),
    ),
  ).rejects.toThrow("Remove credentials");
});

it("keeps credentials out of bookmarks and source errors", async () => {
  for (const url of [
    "https://127.0.0.1/store",
    "http://example.org",
    "https://user:pass@example.org",
    "https://example.org/?token=test",
    "https://example.org/#secret",
  ])
    expect(() => skillStoreUrl(url)).toThrow();
  await expect(
    previewSkillSource({ url: "https://example.org", token: "test-token" }, undefined, async () => {
      throw new Error("test-token");
    }),
  ).rejects.toThrow(/^Could not read the skill source\./);
});

it.each(["github.com/team/repo/tree", "gitlab.com/team/repo/-/tree"])(
  "decodes folder names once for %s",
  async (path) => {
    const bytes = zipSync({ "repo/Team café/SKILL.md": strToU8(content) });
    const read = (folder: string) =>
      previewSkillSource({ url: `https://${path}/main/${folder}` }, undefined, async () =>
        response(bytes),
      );
    expect(await read("Team%20caf%C3%A9")).toMatchObject([{ content }]);
    await expect(read("Team%2Fcaf%C3%A9")).rejects.toThrow();
  },
);
it("rejects NUL characters decoded from YAML before previewing", async () => {
  const archive = zipSync({
    "SKILL.md": strToU8('---\nname: "bad\\0name"\ndescription: Test\n---\nBody'),
  });
  await expect(
    previewSkillSource({ archive: Buffer.from(archive).toString("base64") }),
  ).rejects.toThrow("frontmatter");
});

it.each(["tree", "raw", "archive"])(
  "keeps a nested GitLab %s marker inside the selected folder",
  async (marker) => {
    const body = zipSync({
      [`repo/a/-/${marker}/b/SKILL.md`]: strToU8(content),
      "repo/a/SKILL.md": strToU8(content),
    });
    const skills = await previewSkillSource(
      { url: `https://gitlab.com/team/repo/-/tree/main/a/-/${marker}/b` },
      undefined,
      async () => response(body),
    );
    expect(skills).toMatchObject([{ content }]);
  },
);

it("reads a GitLab raw catalog directly and reports temporary outages separately", async () => {
  const url = "https://gitlab.com/team/repo/-/raw/main/catalog.json";
  const skills = await previewSkillSource({ url }, undefined, async (target) => {
    expect(target).toBe(url);
    return response(strToU8(JSON.stringify({ skills: [{ content }] })));
  });
  expect(skills).toMatchObject([{ content }]);
  await expect(
    previewSkillSource({ url }, undefined, async () => {
      throw new DOMException("timeout", "TimeoutError");
    }),
  ).rejects.toMatchObject({ kind: "SERVICE_UNAVAILABLE" });
});

it("checks decoded bookmark paths and decoded preview metadata for tokens", async () => {
  const encoded = `%67hp_${"A".repeat(36)}`;
  expect(() =>
    skillStoreUrl(`https://example.org/catalog/${"aB3cD4".repeat(7)}/index.json`),
  ).toThrow();
  expect(() => skillStoreUrl(`https://example.org/${encoded}`)).toThrow();
  const token = "example:token";
  const escaped = '---\nname: brief\ndescription: "example\\x3atoken"\n---\nBody';
  await expect(
    previewSkillSource({ url: "https://example.org/catalog", token }, undefined, async () =>
      response(strToU8(JSON.stringify({ skills: [{ content: escaped }] }))),
    ),
  ).rejects.toThrow("Remove credentials");
});

it.each(["github.com/team/guide/tree", "gitlab.com/team/guide/-/tree"])(
  "handles encoded single-segment refs for %s",
  async (path) => {
    const fetchBytes = vi.fn(async () => response(zip));
    await previewSkillSource({ url: `https://${path}/caf%C3%A9@v1/skills` }, undefined, fetchBytes);
    expect(fetchBytes).toHaveBeenCalledWith(
      expect.stringContaining("caf%C3%A9%40v1"),
      expect.anything(),
    );
  },
);
