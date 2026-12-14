import { describe, expect, it } from "vitest";
import { containsRandomToken, looksLikeCredential } from "./credentials.js";
import { agentImportUncheckedByDefault, parseAgentImport } from "./index.js";

// Synthetic values, built from parts so no scanner mistakes this file for a leak.
const body = (length: number) => "Ab3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zA".repeat(4).slice(0, length);
const join = (...parts: string[]) => parts.join("");

describe("credential shapes", () => {
  it.each([
    ["OpenAI", join("sk", "-", body(40))],
    ["OpenAI project", join("sk", "-proj-", body(40))],
    ["Anthropic", join("sk", "-ant-api03-", body(60))],
    ["OpenRouter", join("sk", "-or-v1-", body(64).toLowerCase())],
    ["GitHub classic", join("gh", "p_", body(36))],
    ["GitHub OAuth", join("gh", "o_", body(36))],
    ["GitHub user", join("gh", "u_", body(36))],
    ["GitHub server", join("gh", "s_", body(36))],
    ["GitHub fine-grained", join("github", "_pat_", body(40))],
    ["Slack", join("xo", "xb-", "1234567890-", body(20))],
    ["AWS", join("AK", "IA", "ABCDEFGH23456789")],
    ["AWS temporary", join("AS", "IA", "ABCDEFGH23456789")],
    ["Google", join("AI", "za", body(35))],
    ["GitLab", join("gl", "pat-", body(20))],
    ["Hugging Face", join("h", "f_", body(34))],
    ["Stripe secret", join("sk", "_live_", body(24))],
    ["Stripe restricted", join("rk", "_live_", body(24))],
    ["webhook signing secret", join("wh", "sec_", body(32).toLowerCase())],
    ["server API", join("rk", "z_", body(24))],
    ["page-app", join("rk", "pa_", body(24))],
    ["private key", join("-----BEGIN ", "OPENSSH PRIVATE", " KEY-----\nAAAA\n")],
    ["bearer", join("Authorization: Bearer ", body(40))],
    ["lowercase bearer", join("authorization: bearer ", body(40))],
    ["uppercase bearer", join("AUTHORIZATION: BEARER ", body(40))],
    ["API-key header", `x-api-key: ${body(40)}`],
    // Fixed-prefix shapes need no digit: these tokens can be all letters.
    ["all-letter GitHub", join("gh", "p_", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ")],
    ["all-letter GitLab", join("gl", "pat-", "abcdefghijKLMNOPQRSTuv")],
    ["all-letter Hugging Face", join("h", "f_", "abcdefghijklmnopqrstuvwxyzABCDEF")],
    // Accepted: a long hyphenated word with a digit looks like a key. It only unticks an item.
    ["hyphenated word with a digit", "sk-learn-compatible-estimator-v2-docs"],
  ])("finds a %s key inside Markdown", (_, value) => {
    expect(looksLikeCredential(`Use this:\n\n\`${value}\`\n`)).toBe(true);
  });

  it.each([
    ["GitHub classic", join("gh", "p_", body(36))],
    ["GitHub fine-grained", join("github", "_pat_", body(40))],
    ["Slack", join("xo", "xb-", "1234567890-", body(20))],
    ["GitLab", join("gl", "pat-", body(20))],
    ["Hugging Face", join("h", "f_", body(34))],
    ["Stripe secret", join("sk", "_live_", body(24))],
    ["webhook signing secret", join("wh", "sec_", body(32).toLowerCase())],
    ["server API", join("rk", "z_", body(24))],
    ["page-app", join("rk", "pa_", body(24))],
  ])("finds a %s key inside underscore emphasis", (_, value) => {
    expect(looksLikeCredential(`Use _${value}_ to post it.`)).toBe(true);
  });

  it.each([
    "We trained it with sk-learn and scikit-learn pipelines.",
    "sk-learn-compatible-estimator-interface-docs",
    "A short id like sk-1 or sk-12345.",
    "Keep your API key in .env, never in a prompt. Rotate keys monthly.",
    "Set OPENAI_API_KEY=sk-... in your shell.",
    "sk-your-openrouter-key-goes-here",
    `sk-${"x".repeat(40)}`,
    "Send it as Authorization: Bearer <token>.",
    "The AKIA prefix marks AWS access keys.",
    "ghp_ tokens are GitHub's classic tokens.",
    "-----BEGIN PUBLIC KEY-----",
    "placeholder-openrouter-key",
  ])("ignores %s", (text) => {
    expect(looksLikeCredential(text)).toBe(false);
  });
});

it("finds AWS and Google keys next to an underscore", () => {
  expect(looksLikeCredential("_AKIAABCDEFGHIJKLMNOP_")).toBe(true);
  expect(looksLikeCredential(`KEY_AIza${"a1B2".repeat(8)}abc`)).toBe(true);
});

describe("bare random tokens", () => {
  it("finds the key a bot webhook mints, alone or inside text", () => {
    expect(containsRandomToken(body(43))).toBe(true);
    expect(containsRandomToken(`Post to it with ${body(43)} in the header.`)).toBe(true);
    expect(containsRandomToken(`https://example.com/hook?key=${body(43)}`)).toBe(true);
    expect(containsRandomToken(`WEBHOOK_KEY=${body(43)}`)).toBe(true);
  });

  it.each([
    "123e4567-e89b-12d3-a456-426614174000",
    "da39a3ee5e6b4b0d3255bfef95601890afd80709",
    "a-long-kebab-case-slug-with-no-capitals-2",
    "https://example.com/Ab3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zA/page",
  ])("ignores %s", (text) => {
    expect(containsRandomToken(text)).toBe(false);
  });
});

describe("imported items with key-looking text", () => {
  const key = join("sk", "-proj-", body(40));

  it("are flagged from a folder, unchanged", () => {
    const result = parseAgentImport([
      { path: "workspace/SOUL.md", content: "Calm.\n" },
      { path: "workspace/MEMORY.md", content: `Deploy key: ${key}\n` },
      {
        path: "workspace/skills/deploy/SKILL.md",
        content: `---\nname: deploy\ndescription: Ship it\n---\nUse ${key}.\n`,
      },
    ]);
    if ("error" in result) throw new Error(result.error);
    expect(result.instructions.map((item) => item.containsKey)).toEqual([undefined]);
    expect(result.memory.map((item) => [item.containsKey, item.content])).toEqual([
      [true, `Deploy key: ${key}\n`],
    ]);
    expect(result.skills.map((item) => item.containsKey)).toEqual([true]);
    // The match is never put in a title.
    expect(
      JSON.stringify([...result.memory, ...result.skills].map((item) => item.title)),
    ).not.toContain(key);
  });

  it("are flagged in another assistant's document", () => {
    const result = parseAgentImport([
      { path: "agent.md", content: `# Instructions\nAlways send ${key} with requests.\n` },
    ]);
    if ("error" in result) throw new Error(result.error);
    expect(result.source).toBe("document");
    expect(result.instructions.map((item) => item.containsKey)).toEqual([true]);
  });
});

it.each([
  ["provider-prefixed", `"X-Goog-Api-Key": "${body(40)}"`, true],
  ["underscore", `X_API_KEY: '${body(40)}'`, true],
  ["camel case", `"apiKey": "${body(40)}"`, true],
  ["Base64 with trailing punctuation", `X-ApiKey: ${body(15)}+/${body(14)}==.`, true],
  ["exclamation mark", `X-API-Key: ${body(40)}!`, true],
  ["question mark", `X-API-Key: ${body(40)}?`, true],
  ["closing parenthesis", `(X-API-Key: ${body(40)})`, true],
  ["wrapped JSON", `{\n  "X-API-Key":\n    "${body(40)}"\n}`, true],
  ["wrapped Markdown", `\`X-API-Key\`:\r\n  \`${body(20)}.${body(12)}\``, true],
  ["header after an empty header", `X-API-Key:\nX-API-Key: ${body(40)}`, true],
  ["bare variable-like token", "X-API-Key: DEPLOYMENT_API_KEY_FOR_REGION_2", true],
  ["variable reference", '"apiKey": "$DEPLOYMENT_API_KEY_FOR_REGION_2"', false],
  ["wrapped braced reference", `"apiKey":\r\n  "\${DEPLOYMENT_API_KEY_FOR_REGION_2}"`, false],
  ["HTTPS URL", "X-ApiKey: https://example.invalid/integrations/v2", false],
  ["URL with key-shaped scheme", `"X-ApiKey":\n  "${body(24)}://example.invalid/v2"`, false],
  ["email address", `X-ApiKey: ${body(24)}.example.invalid@example.invalid!`, false],
  ["question mark within a longer token", `X-API-Key: ${body(40)}?x=1`, false],
  ["prose", "Where should I put my API-key: see the v2 docs.", false],
  ["blank line before a token", `X-API-Key:\n\n${body(40)}`, false],
  ["metadata name", `metadataApiKey: ${body(40)}`, false],
  ["metadata description", `apiKeyDescription: ${body(40)}`, false],
])("sets the imported note's default selection for %s", (_, header, containsKey) => {
  const result = parseAgentImport([
    { path: "workspace/MEMORY.md", content: `Copied header:\n${header}\n` },
  ]);
  if ("error" in result) throw new Error(result.error);

  const [note] = result.memory;
  expect(note?.containsKey).toBe(containsKey ? true : undefined);
  expect(agentImportUncheckedByDefault(result)).toEqual(containsKey ? [note?.id] : []);
});

describe("a key only in a title", () => {
  const key = join("sk", "-proj-", body(40));

  it("flags a document memory whose heading is the key", () => {
    const result = parseAgentImport([
      { path: "agent.md", content: `# Instructions\nBe brief.\n\n# Memory\n## ${key}\nNotes.\n` },
    ]);
    if ("error" in result) throw new Error(result.error);
    expect(result.memory.map((item) => item.containsKey)).toEqual([true]);
  });
});
