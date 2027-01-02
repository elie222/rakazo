import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractFromFileWithBabel, getCatalogs } from "@lingui/cli/api";
import { getConfig } from "@lingui/conf";
import { formatter } from "@lingui/format-po";

const root = fileURLToPath(new URL("../../", import.meta.url));
const rootRequire = createRequire(path.join(root, "package.json"));
for (const folder of [".", "apps/web"]) {
  test(`translation discovery excludes tests from ${folder}`, async () => {
    const previous = process.cwd();
    process.chdir(path.join(root, folder));
    try {
      const catalogs = await getCatalogs(
        getConfig({ configPath: path.join(root, "lingui.config.ts") }),
      );
      const sources = catalogs
        .flatMap((catalog) => catalog.sourcePaths)
        .map((file) => file.replaceAll("\\", "/"));
      assert(sources.some((file) => file.endsWith("/apps/mobile/lib/i18n/i18n.ts")));
      assert(sources.some((file) => file.includes("/apps/web/src/")));
      assert(
        sources.some((file) =>
          file.endsWith("/packages/adapters/src/models/model-provider-registry.ts"),
        ),
      );
      assert.equal(
        sources.filter((file) => /\.test\.|\/node_modules\/|\/locales\//.test(file)).length,
        0,
        "Only production source files belong in translation discovery",
      );
    } finally {
      process.chdir(previous);
    }
  });
}

test("subscription descriptors retain existing translation keys", async () => {
  const filename = path.join(root, "packages/adapters/src/models/model-provider-registry.ts");
  const workflow = readFileSync(
    path.join(root, ".github/workflows/translation-catalogs.yml"),
    "utf8",
  );
  assert(workflow.includes("- packages/adapters/src/models/model-provider-registry.ts"));
  const messages = [];
  await extractFromFileWithBabel(
    filename,
    readFileSync(filename, "utf8"),
    (message) => messages.push(message),
    { linguiConfig: getConfig({ configPath: path.join(root, "lingui.config.ts") }) },
    { plugins: ["typescript"] },
  );
  assert(
    messages.some(
      (message) => message.id === "XrwIDk" && message.message === "ChatGPT subscription",
    ),
  );
  assert(
    messages.some(
      (message) => message.id === "oCbawp" && message.message === "Claude subscription",
    ),
  );
  for (const { id, message, context } of messages) {
    const po = await formatter().serialize(
      { [id]: { message, context, translation: message } },
      { locale: "de", sourceLocale: "en", filename: "messages.po", existing: undefined },
    );
    assert(
      !po.includes("js-lingui-explicit-id"),
      "Subscription descriptor IDs must match Lingui's generated message IDs",
    );
  }
});

test("explicit message IDs resolve to English text before catalog sync", async () => {
  const linguiConfig = getConfig({ configPath: path.join(root, "lingui.config.ts") });
  const catalogs = await getCatalogs(linguiConfig);
  const fmt = formatter({ lineNumbers: false });
  const enCatalog = await fmt.parse(
    readFileSync(path.join(root, "packages/i18n/locales/en/messages.po"), "utf8"),
  );
  const unresolved = [];
  for (const catalog of catalogs) {
    for (const filename of catalog.sourcePaths) {
      const source = readFileSync(filename, "utf8");
      if (!/\/\* i18n \*\/|\bid\s*[:=]/.test(source)) continue;
      const messages = [];
      await extractFromFileWithBabel(
        filename,
        source,
        (message) => messages.push(message),
        { linguiConfig },
        { plugins: ["typescript", "jsx"] },
      );
      for (const { id, message, context } of messages) {
        if (!message || id === message || enCatalog[id]?.translation) continue;
        const po = await fmt.serialize(
          { [id]: { message, context, translation: message } },
          { locale: "de", sourceLocale: "en", filename: "messages.po", existing: undefined },
        );
        if (po.includes("js-lingui-explicit-id")) {
          unresolved.push(`${path.relative(root, filename)}: id="${id}" message="${message}"`);
        }
      }
    }
  }
  assert.deepEqual(
    unresolved,
    [],
    "Explicit IDs not yet in packages/i18n/locales/en/messages.po render their raw id in production builds because lingui extract-template does not carry a fallback message for js-lingui-explicit-id. Use id === message or Lingui's generated message ID instead.",
  );
});

test("native macro transform IDs match Lingui extraction", async () => {
  const linguiConfig = getConfig({ configPath: path.join(root, "lingui.config.ts") });
  const catalogs = await getCatalogs(linguiConfig);
  const vitePluginPath = rootRequire.resolve("@lingui/vite-plugin");
  const nativeToolsPath = createRequire(vitePluginPath).resolve("@lingui/native-tools");
  const { transform } = await import(pathToFileURL(nativeToolsPath).href);
  const macroRe = /from ['"]@lingui\/(?:core|react)\/macro['"]/;
  const mismatches = [];
  for (const catalog of catalogs) {
    for (const filename of catalog.sourcePaths) {
      if (filename.replaceAll("\\", "/").includes("/apps/mobile/")) continue;
      const source = readFileSync(filename, "utf8");
      if (!macroRe.test(source)) continue;
      const transformed = await transform(source, path.basename(filename), {
        macro: { descriptorFields: "all" },
      });
      const nativeIds = new Map();
      for (const match of transformed.code.matchAll(
        /\/\*\s*i18n\s*\*\/\s*\{\s*id:\s*"([^"]+)"(?:,\s*message:\s*("(?:[^"\\]|\\.)*"))?/g,
      )) {
        nativeIds.set(match[1], match[2] ?? "");
      }
      if (nativeIds.size === 0) continue;
      const extracted = new Set();
      await extractFromFileWithBabel(
        filename,
        source,
        (message) => extracted.add(message.id),
        { linguiConfig },
        { plugins: ["typescript", "jsx"] },
      );
      for (const [id, message] of nativeIds) {
        if (!extracted.has(id)) {
          mismatches.push(`${path.relative(root, filename)}: id="${id}" message=${message}`);
        }
      }
    }
  }
  assert.deepEqual(
    mismatches,
    [],
    "Every message ID emitted by @lingui/vite-plugin's native macro transform must be extracted by Lingui, or production builds (descriptorFields: 'id-only') will render the raw ID.",
  );
});

function findPluralBranchPlaceholderGaps(message) {
  const gaps = [];
  const tokenRe = /\{(\w+)(?:\}|,\s*(?:plural|select|selectordinal)\b)|(<\/?\d+\/?>)/g;
  const collectTokens = (text) => {
    const out = new Set();
    for (const match of text.matchAll(tokenRe)) {
      out.add(match[1] ? `{${match[1]}}` : match[2]);
    }
    return out;
  };
  for (const header of message.matchAll(/\{\w+,\s*(?:plural|selectordinal)\s*,/g)) {
    const branches = new Map();
    let i = header.index + header[0].length;
    const offsetMatch = /^\s*offset:\d+/.exec(message.slice(i));
    if (offsetMatch) i += offsetMatch[0].length;
    while (i < message.length) {
      while (i < message.length && /\s/.test(message[i])) i++;
      if (message[i] === "}") break;
      const keyMatch = /^([=\w]+)\s*\{/.exec(message.slice(i));
      if (!keyMatch) break;
      i += keyMatch[0].length;
      const start = i;
      let depth = 1;
      while (i < message.length && depth > 0) {
        if (message[i] === "{") depth++;
        else if (message[i] === "}") depth--;
        i++;
      }
      branches.set(keyMatch[1], message.slice(start, i - 1));
    }
    const other = branches.get("other");
    if (other === undefined) continue;
    const otherTokens = collectTokens(other);
    const missing = new Set();
    for (const [name, body] of branches) {
      if (name === "other") continue;
      for (const token of collectTokens(body)) {
        if (!otherTokens.has(token)) missing.add(token);
      }
    }
    if (missing.size > 0) gaps.push([...missing].sort().join(", "));
  }
  return gaps;
}

test("findPluralBranchPlaceholderGaps catches branch-only placeholders and allows shared ones", () => {
  assert.deepEqual(
    findPluralBranchPlaceholderGaps("{0, plural, one {{1} credit} other {{2} credits}}"),
    ["{1}"],
  );
  assert.deepEqual(
    findPluralBranchPlaceholderGaps(
      "{0, plural, one {{formatted} credit} other {{formatted} credits}}",
    ),
    [],
  );
  assert.deepEqual(
    findPluralBranchPlaceholderGaps("{0, plural, =0 {No items} one {# item} other {# items}}"),
    [],
  );
});

test("plural messages keep every branch placeholder in the other branch", async () => {
  const linguiConfig = getConfig({ configPath: path.join(root, "lingui.config.ts") });
  const catalogs = await getCatalogs(linguiConfig);
  const violations = [];
  for (const catalog of catalogs) {
    for (const filename of catalog.sourcePaths) {
      const source = readFileSync(filename, "utf8");
      if (!/\bplural\b|\bPlural\b|selectordinal/.test(source)) continue;
      const messages = [];
      await extractFromFileWithBabel(
        filename,
        source,
        (message) => messages.push(message),
        { linguiConfig },
        { plugins: ["typescript", "jsx"] },
      );
      for (const { message } of messages) {
        if (!message) continue;
        for (const missing of findPluralBranchPlaceholderGaps(message)) {
          violations.push(
            `${path.relative(root, filename)}: ${message} (missing from other: ${missing})`,
          );
        }
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    'Every placeholder or tag in a plural branch must also appear in the "other" branch; locales with only an "other" plural form (ja, ko, zh, etc.) drop other branches, so catalog-gaps.ts rejects translations with branch-only placeholders. Bind formatted values to one shared variable before plural(...) or use "#".',
  );
});
