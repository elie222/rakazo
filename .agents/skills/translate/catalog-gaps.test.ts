import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyTranslations,
  catalogLocales,
  findMismatches,
  listGaps,
  translationsOf,
} from "./catalog-gaps.ts";

const LOCALES = fileURLToPath(new URL("../../../packages/i18n/locales", import.meta.url));

const po = `msgid ""
msgstr ""
"Language: de\\n"

#: src/a.tsx
msgid "Save"
msgstr "Speichern"

#. placeholder {0}: files.length
#: src/b.tsx
msgid "{0, plural, one {# file} other {# files}}"
msgstr ""

msgctxt "verb"
msgid "Run"
msgstr ""

#: src/c.tsx
msgid "Open <0>{name}</0>"
msgstr ""

#: src/d.ts
msgid "**Today**\\n"
"- {count} new"
msgstr "**Heute**\\n"
"- {count} neu"

#: src/e.ts
msgid "**Inbox**\\n"
"- {count} new"
msgstr ""
`;

const sourceTranslations = translationsOf(po);
const explicitSource = `#. js-lingui-explicit-id
msgctxt "billing"
msgid "example-id"
msgstr "Trial ends {day}"
`;

describe("catalog gaps", () => {
  it("lists only empty entries, keyed by context and id", () => {
    expect(listGaps(po).map((gap) => gap.key)).toEqual([
      "{0, plural, one {# file} other {# files}}",
      "verb\u0004Run",
      "Open <0>{name}</0>",
      "**Inbox**\n- {count} new",
    ]);
    expect(listGaps(po)[0]?.notes).toEqual(["#. placeholder {0}: files.length", "#: src/b.tsx"]);
  });

  it("fills empty entries and never overwrites a translation", () => {
    const { po: filled, filled: count } = applyTranslations(po, {
      Save: "Sichern",
      "verb\u0004Run": "Ausführen",
      "Open <0>{name}</0>": "<0>{name}</0> öffnen",
      Unknown: "x",
    });
    expect(count).toBe(2);
    expect(filled).toContain('msgid "Save"\nmsgstr "Speichern"');
    expect(filled).toContain('msgctxt "verb"\nmsgid "Run"\nmsgstr "Ausführen"');
    expect(filled).toContain('msgstr "<0>{name}</0> öffnen"');
    expect(listGaps(filled)).toHaveLength(2);
    expect(applyTranslations(po, {}).po).toBe(po);
  });

  it("fills one catalog's gaps from another's translations", () => {
    const other = po
      .replace('msgid "Save"\nmsgstr "Speichern"', 'msgid "Save"\nmsgstr "Sichern"')
      .replace('msgid "Run"\nmsgstr ""', 'msgid "Run"\nmsgstr "Ausführen"');
    expect(translationsOf(other)).toMatchObject({ Save: "Sichern", "verb\u0004Run": "Ausführen" });
    const { po: merged } = applyTranslations(po, translationsOf(other));
    expect(merged).toContain('msgid "Save"\nmsgstr "Speichern"');
    expect(merged).toContain('msgid "Run"\nmsgstr "Ausführen"');
  });

  it("reads multi-line entries whole and fills them in place", () => {
    const { po: filled } = applyTranslations(po, {
      "**Inbox**\n- {count} new": "**Posteingang**\n- {count} neu",
    });
    expect(filled).toContain(
      'msgid "**Inbox**\\n"\n"- {count} new"\nmsgstr "**Posteingang**\\n"\n"- {count} neu"',
    );
    expect(filled).toContain('msgstr "**Heute**\\n"\n"- {count} neu"');
    expect(findMismatches(filled, sourceTranslations)).toEqual([]);
    expect(
      findMismatches(filled.replace('"- {count} neu"', '"- neu"'), sourceTranslations),
    ).toHaveLength(1);
  });

  it("writes every real translation back exactly as Lingui formats it", () => {
    for (const locale of catalogLocales(LOCALES)) {
      const catalog = readFileSync(join(LOCALES, locale, "messages.po"), "utf8");
      const blanked = catalog
        .split("\n\n")
        .map((block, index) =>
          index ? block.replace(/^msgstr ".*"(\n".*")*$/m, 'msgstr ""') : block,
        )
        .join("\n\n");
      expect(applyTranslations(blanked, translationsOf(catalog)).po, locale).toBe(catalog);
    }
  });

  it("flags translations that drop or rename a placeholder or tag", () => {
    const { po: filled } = applyTranslations(po, {
      "{0, plural, one {# file} other {# files}}":
        "{count, plural, one {# Datei} other {# Dateien}}",
      "Open <0>{name}</0>": "{name} öffnen",
    });
    expect(findMismatches(filled, sourceTranslations)).toHaveLength(2);
    const { po: noCount } = applyTranslations(po, {
      "{0, plural, one {# file} other {# files}}": "{0, plural, one {eine Datei} other {Dateien}}",
    });
    expect(findMismatches(noCount, sourceTranslations)).toHaveLength(1);
    const { po: good } = applyTranslations(po, {
      "{0, plural, one {# file} other {# files}}": "{0, plural, one {# Datei} other {# Dateien}}",
    });
    expect(findMismatches(good, sourceTranslations)).toEqual([]);
  });

  it("given the English catalog, skips translations that break a placeholder", () => {
    const {
      po: filled,
      filled: count,
      rejected,
    } = applyTranslations(
      po,
      {
        "Open <0>{name}</0>": "{name} öffnen",
        "verb\u0004Run": "Ausführen",
      },
      sourceTranslations,
    );
    expect([count, rejected]).toEqual([1, 1]);
    expect(filled).toContain('msgid "Open <0>{name}</0>"\nmsgstr ""');
  });

  it("lists an explicit id's English text from the English catalog", () => {
    const blank = explicitSource.replace("Trial ends {day}", "");
    expect(listGaps(blank, translationsOf(explicitSource))[0]?.english).toBe("Trial ends {day}");
  });

  it("checks an explicit id against the English source text", () => {
    const translated = explicitSource.replace("Trial ends {day}", "Testphase endet am {day}");
    expect(findMismatches(translated, translationsOf(explicitSource))).toEqual([]);
  });

  it("flags a missing placeholder in an explicit-id translation", () => {
    const translated = explicitSource.replace("Trial ends {day}", "Testphase endet");
    expect(findMismatches(translated, translationsOf(explicitSource))).toHaveLength(1);
  });

  it("reports an explicit id missing from the English catalog", () => {
    expect(findMismatches(explicitSource, sourceTranslations)).toEqual([
      '"explicit-id:billing\\u0004example-id" has no source text in the English catalog',
    ]);
  });
});
