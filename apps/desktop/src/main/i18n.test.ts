import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLocaleHandler,
  desktopDirection,
  desktopLocale,
  desktopMessages,
  errorDetail,
  resolveDesktopLocale,
  startDesktopLocale,
  t,
  withDetail,
} from "./i18n.js";
import { CATALOGS } from "./locale-catalogs.js";
import { ES_MESSAGES } from "./locales/es.js";
import { HE_MESSAGES } from "./locales/he.js";
import { PL_MESSAGES } from "./locales/pl.js";
import { SV_MESSAGES } from "./locales/sv.js";
import { TH_MESSAGES } from "./locales/th.js";
import { VI_MESSAGES } from "./locales/vi.js";
import { readUiLocale, writeUiLocale } from "./setup/setup-store.js";

const srcDir = path.resolve(import.meta.dirname, "..");
/** Product and vendor names the setup page shows as they are. */
const UNTRANSLATED = new Set([
  "Rakazo",
  "Rakazo Cloud",
  "Docker Desktop",
  "OrbStack",
  "Docker Engine",
  "https://rakazo.example.com",
]);

/** Literal `t("…")` ids; the formatter keeps every string double-quoted. */
function translationIds(source: string): string[] {
  return [...source.matchAll(/\bt\(\s*("(?:\\.|[^"\\])*")/g)].map(
    (match) => JSON.parse(match[1] ?? '""') as string,
  );
}

/** What setup.js translates in setup.html: its text and its title, aria-label and placeholder attributes. */
function setupPageStrings(): string[] {
  const html = readFileSync(path.join(srcDir, "setup-renderer/setup.html"), "utf8");
  const text = [...html.matchAll(/>([^<>]*)</g)].map((match) => match[1]?.trim() ?? "");
  const attributes = [...html.matchAll(/\s(?:title|aria-label|placeholder)="([^"]*)"/g)].map(
    (match) => match[1] ?? "",
  );
  return [...text, ...attributes].filter((value) => value !== "" && !UNTRANSLATED.has(value));
}

function placeholders(message: string): string[] {
  return [...message.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1] ?? "").sort();
}

/** The handler never reads its caller: `handleIpc` has already checked who is calling. */
const event = null;

afterEach(() => {
  startDesktopLocale(null, "en-US");
});

describe("desktop language", () => {
  it.each([
    ["es", "en-US", "es"],
    ["en", "es-CL", "en"],
    [null, "es-419", "es"],
    [null, "es_ES", "es"],
    ["pl", "en-US", "pl"],
    [null, "pl-PL", "pl"],
    ["th", "en-US", "th"],
    [null, "th-TH", "th"],
    ["vi", "en-US", "vi"],
    [null, "vi-VN", "vi"],
    ["it", "en-US", "it"],
    [null, "it-IT", "it"],
    ["sv", "en-US", "sv"],
    [null, "sv-SE", "sv"],
    // A language the desktop has no catalog for reads English.
    ["fi", "es-CL", "en"],
    [null, "fi-FI", "en"],
    [null, undefined, "en"],
  ] as const)("resolves reported %s on a %s system to %s", (reported, system, expected) => {
    expect(resolveDesktopLocale(reported, system)).toBe(expected);
  });

  it("starts in the saved language, ignoring a saved value that is not a language tag", () => {
    expect(startDesktopLocale("es-MX", "en-US")).toBe("es");
    expect(t("Check for Updates…")).toBe("Buscar actualizaciones…");
    expect(t("Rakazo {version} is ready to install.", { version: "1.2.0" })).toBe(
      "Rakazo 1.2.0 está listo para instalarse.",
    );
    expect(desktopMessages()).toBe(ES_MESSAGES);

    expect(startDesktopLocale("es; rm -rf /", "en-US")).toBe("en");
    expect(t("Check for Updates…")).toBe("Check for Updates…");
    expect(desktopMessages()).toEqual({});
  });

  it("uses the Polish catalog at startup and interpolates native messages", () => {
    expect(startDesktopLocale("pl-PL", "en-US")).toBe("pl");
    expect(desktopMessages()).toBe(PL_MESSAGES);
    expect(t("Check for Updates…")).toBe("Sprawdź aktualizacje…");
    expect(t("Rakazo {version} is ready to install.", { version: "1.2.0" })).toBe(
      "Rakazo 1.2.0 jest gotowe do zainstalowania.",
    );
  });

  it("uses the Swedish catalog at startup and interpolates native messages", () => {
    expect(startDesktopLocale("sv-SE", "en-US")).toBe("sv");
    expect(desktopMessages()).toBe(SV_MESSAGES);
    expect(t("Check for Updates…")).toBe("Sök efter uppdateringar…");
    expect(t("Rakazo {version} is ready to install.", { version: "1.2.0" })).toBe(
      "Rakazo 1.2.0 är redo att installeras.",
    );
  });

  it("uses the Thai catalog at startup and interpolates native messages", () => {
    expect(startDesktopLocale("th-TH", "en-US")).toBe("th");
    expect(desktopMessages()).toBe(TH_MESSAGES);
    expect(t("Check for Updates…")).toBe("ตรวจสอบการอัปเดต…");
    expect(t("Rakazo {version} is ready to install.", { version: "1.2.0" })).toBe(
      "Rakazo 1.2.0 พร้อมติดตั้งแล้ว",
    );
  });

  it("uses the Vietnamese catalog at startup and interpolates native messages", () => {
    expect(startDesktopLocale("vi-VN", "en-US")).toBe("vi");
    expect(desktopMessages()).toBe(VI_MESSAGES);
    expect(t("Check for Updates…")).toBe("Kiểm tra cập nhật…");
    expect(t("Rakazo {version} is ready to install.", { version: "1.2.0" })).toBe(
      "Rakazo 1.2.0 đã sẵn sàng để cài.",
    );
  });

  it("uses Hebrew text and rtl when that catalog loads", () => {
    expect(startDesktopLocale("he", "en-US")).toBe("he");
    expect(desktopDirection()).toBe("rtl");
    expect(desktopMessages()).toBe(HE_MESSAGES);
    expect(t("Check for Updates…")).toBe("בדיקת עדכונים…");
  });

  it("saves a language the app window reports and rebuilds the menus when it changes", async () => {
    startDesktopLocale(null, "en-US");
    const save = vi.fn(async () => undefined);
    const onChange = vi.fn();
    const handle = createLocaleHandler(save, onChange);

    await handle(event, "es");
    expect(desktopLocale()).toBe("es");
    expect(save).toHaveBeenLastCalledWith("es");
    expect(onChange).toHaveBeenCalledTimes(1);

    // Another regional Spanish is still Spanish: saved for the next launch, menus unchanged.
    await handle(event, "es-MX");
    expect(save).toHaveBeenLastCalledWith("es-MX");
    expect(onChange).toHaveBeenCalledTimes(1);

    // Every launch reports again; an unchanged language writes nothing.
    await handle(event, "es-MX");
    expect(save).toHaveBeenCalledTimes(2);

    await handle(event, "fi");
    expect(desktopLocale()).toBe("en");
    expect(save).toHaveBeenLastCalledWith("fi");
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("refuses reports that are not language tags", async () => {
    startDesktopLocale(null, "en-US");
    const save = vi.fn(async () => undefined);
    const onChange = vi.fn();
    const handle = createLocaleHandler(save, onChange);

    for (const value of [3, null, {}, "", "e", "es-", "../es", "es\nde", "x".repeat(36), "es;de"])
      await handle(event, value);

    expect(save).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(desktopLocale()).toBe("en");
  });

  it("keeps error messages English for reports and shows their translated detail", () => {
    startDesktopLocale("es", undefined);
    const error = withDetail(new Error("Page failed to load."), t("Page failed to load."));
    expect(error.message).toBe("Page failed to load.");
    expect(errorDetail(error)).toBe(ES_MESSAGES["Page failed to load."]);
    expect(errorDetail(new Error("plain"))).toBeUndefined();
    expect(errorDetail(null)).toBeUndefined();
  });

  it("keeps the last report when an earlier save finishes later", async () => {
    startDesktopLocale(null, "en-US");
    const saved: string[] = [];
    const firstWrite = deferred();
    const save = vi.fn(async (locale: string) => {
      if (locale === "es") await firstWrite.promise;
      saved.push(locale);
    });
    const handle = createLocaleHandler(save, () => undefined);

    const first = handle(event, "es");
    await vi.waitFor(() => expect(save).toHaveBeenCalledWith("es"));
    const second = handle(event, "en");
    firstWrite.resolve();
    await Promise.all([first, second]);

    expect(saved).toEqual(["es", "en"]);
    expect(desktopLocale()).toBe("en");
  });

  it("saves the same language again after a failed save", async () => {
    startDesktopLocale(null, "en-US");
    const save = vi
      .fn(async (_locale: string) => undefined)
      .mockRejectedValueOnce(new Error("disk full"));
    const handle = createLocaleHandler(save, () => undefined);

    await handle(event, "es");
    await handle(event, "es");

    expect(save).toHaveBeenCalledTimes(2);
  });

  it("skips writing a report a later one already replaced", async () => {
    startDesktopLocale(null, "en-US");
    const save = vi.fn(async (_locale: string) => undefined);
    const handle = createLocaleHandler(save, () => undefined);

    await Promise.all(["es", "en", "es", "en"].map((locale) => handle(event, locale)));

    expect(save).not.toHaveBeenCalledWith("es");
    expect(save).toHaveBeenLastCalledWith("en");
  });

  it.each(["es-AR", "pl-PL"])(
    "opens the next launch in the reported language %s",
    async (locale) => {
      const userData = await mkdtemp(path.join(tmpdir(), "rakazo-locale-"));
      try {
        await expect(readUiLocale(userData)).resolves.toBeNull();
        const handle = createLocaleHandler(
          (locale) => writeUiLocale(userData, locale),
          () => undefined,
        );
        startDesktopLocale(await readUiLocale(userData), "en-US");
        await handle(event, locale);

        startDesktopLocale(null, "en-US");
        expect(startDesktopLocale(await readUiLocale(userData), "en-US")).toBe(
          locale.split("-")[0],
        );
      } finally {
        await rm(userData, { recursive: true, force: true });
      }
    },
  );
});

describe.each(Object.entries(CATALOGS))(
  "%s catalog",
  (_locale, catalog: Readonly<Record<string, string>>) => {
    it("keeps every placeholder and leaves no entry empty", () => {
      const empty = Object.entries(catalog).filter(([, value]) => !value.trim());
      const mismatched = Object.entries(catalog).filter(
        ([id, value]) => JSON.stringify(placeholders(id)) !== JSON.stringify(placeholders(value)),
      );
      expect(empty).toEqual([]);
      expect(mismatched).toEqual([]);
    });

    it("translates every desktop t() id and setup page string, and nothing else", () => {
      const ids = new Set(setupPageStrings());
      for (const file of readdirSync(srcDir, { recursive: true, encoding: "utf8" })) {
        if (!/\.(ts|js|cjs)$/.test(file) || file.endsWith(".test.ts")) continue;
        if (file.includes("locales")) continue;
        for (const id of translationIds(readFileSync(path.join(srcDir, file), "utf8"))) ids.add(id);
      }
      const missing = [...ids].filter((id) => !catalog[id]?.trim()).sort();
      const unused = Object.keys(catalog)
        .filter((id) => !ids.has(id))
        .sort();
      expect(missing).toEqual([]);
      expect(unused).toEqual([]);
    });
  },
);
