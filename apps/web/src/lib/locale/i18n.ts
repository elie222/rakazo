import { i18n } from "@lingui/core";
import { desktopBridge } from "../platform/desktop";
import { importChunk } from "../platform/preload-recovery";
import { applyUiDirection } from "./apply-ui-direction";
import type { UiLocale } from "./ui-locale";
import { persistUiLocale, resolveUiLocale } from "./ui-locale";

export { i18n };

type CatalogMessages = Parameters<typeof i18n.load>[1];
type CatalogModule = { messages: CatalogMessages };
type CatalogLoader = () => Promise<CatalogModule>;

const defaultCatalogLoaders: Record<UiLocale, CatalogLoader> = {
  en: () => import("@autobots/i18n/locales/en/messages.po") as Promise<CatalogModule>,
  de: () => import("@autobots/i18n/locales/de/messages.po") as Promise<CatalogModule>,
  ko: () => import("@autobots/i18n/locales/ko/messages.po") as Promise<CatalogModule>,
  tr: () => import("@autobots/i18n/locales/tr/messages.po") as Promise<CatalogModule>,
  hi: () => import("@autobots/i18n/locales/hi/messages.po") as Promise<CatalogModule>,
  "pt-BR": () => import("@autobots/i18n/locales/pt-BR/messages.po") as Promise<CatalogModule>,
  "zh-TW": () => import("@autobots/i18n/locales/zh-TW/messages.po") as Promise<CatalogModule>,
  "zh-CN": () => import("@autobots/i18n/locales/zh-CN/messages.po") as Promise<CatalogModule>,
  es: () => import("@autobots/i18n/locales/es/messages.po") as Promise<CatalogModule>,
  ru: () => import("@autobots/i18n/locales/ru/messages.po") as Promise<CatalogModule>,
  fr: () => import("@autobots/i18n/locales/fr/messages.po") as Promise<CatalogModule>,
  ar: () => import("@autobots/i18n/locales/ar/messages.po") as Promise<CatalogModule>,
  he: () => import("@autobots/i18n/locales/he/messages.po") as Promise<CatalogModule>,
  id: () => import("@autobots/i18n/locales/id/messages.po") as Promise<CatalogModule>,
  it: () => import("@autobots/i18n/locales/it/messages.po") as Promise<CatalogModule>,
  nl: () => import("@autobots/i18n/locales/nl/messages.po") as Promise<CatalogModule>,
  ja: () => import("@autobots/i18n/locales/ja/messages.po") as Promise<CatalogModule>,
  pl: () => import("@autobots/i18n/locales/pl/messages.po") as Promise<CatalogModule>,
  th: () => import("@autobots/i18n/locales/th/messages.po") as Promise<CatalogModule>,
  uk: () => import("@autobots/i18n/locales/uk/messages.po") as Promise<CatalogModule>,
  vi: () => import("@autobots/i18n/locales/vi/messages.po") as Promise<CatalogModule>,
};

let catalogLoaders: Record<UiLocale, CatalogLoader> = defaultCatalogLoaders;
let activeLocale: UiLocale | null = null;
let activationGeneration = 0;

/** Test-only: replace catalog loaders (restore with `null`). */
export function setCatalogLoadersForTests(loaders: Record<UiLocale, CatalogLoader> | null): void {
  catalogLoaders = loaders ?? defaultCatalogLoaders;
  activeLocale = null;
  activationGeneration = 0;
}

export function getActiveUiLocale(): UiLocale {
  return activeLocale ?? resolveUiLocale();
}

async function loadCatalog(locale: UiLocale): Promise<CatalogMessages> {
  const { messages } = await importChunk(catalogLoaders[locale]);
  return messages;
}

function activateLoaded(locale: UiLocale, messages: CatalogMessages): UiLocale {
  i18n.load(locale, messages);
  i18n.activate(locale);
  activeLocale = locale;
  applyUiDirection(locale);
  // The desktop app's own menus, dialogs and setup window follow the language chosen here.
  void desktopBridge()
    ?.locale?.set(locale)
    .catch(() => undefined);
  return locale;
}

/**
 * Load and activate a locale. Concurrent calls: only the latest selection wins.
 * If the preferred catalog fails, falls back to English (then empty English).
 */
export async function activateUiLocale(locale: UiLocale): Promise<UiLocale> {
  // Bump first so a later "already active" selection cancels in-flight loads.
  const generation = ++activationGeneration;
  const isCurrent = () => generation === activationGeneration;

  if (activeLocale === locale && i18n.locale === locale) return locale;

  try {
    const messages = await loadCatalog(locale);
    if (!isCurrent()) return getActiveUiLocale();
    return activateLoaded(locale, messages);
  } catch {
    if (!isCurrent()) return getActiveUiLocale();
    if (locale !== "en") {
      try {
        const messages = await loadCatalog("en");
        if (!isCurrent()) return getActiveUiLocale();
        return activateLoaded("en", messages);
      } catch {
        // Continue to empty English below.
      }
    }
    if (!isCurrent()) return getActiveUiLocale();
    return activateLoaded("en", {});
  }
}

/** Resolve preferred locale and load only that catalog. */
export async function bootstrapI18n(preferred: UiLocale = resolveUiLocale()): Promise<UiLocale> {
  return activateUiLocale(preferred);
}

export async function setUiLocale(locale: UiLocale): Promise<UiLocale> {
  persistUiLocale(locale);
  const activation = activateUiLocale(locale);
  const generation = activationGeneration;
  const activated = await activation;
  // Only rewrite storage on fallback when this call is still the latest selection.
  if (generation === activationGeneration && activated !== locale) {
    persistUiLocale(activated);
  }
  return activated;
}
