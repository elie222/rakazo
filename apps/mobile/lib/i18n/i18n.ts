import type { Messages } from "@lingui/core";
import { i18n } from "@lingui/core";
import { compileMessage } from "@lingui/message-utils/compileMessage";
import { messages as ar } from "@rakazo/i18n/locales/ar/messages.po";
import { messages as de } from "@rakazo/i18n/locales/de/messages.po";
import { messages as en } from "@rakazo/i18n/locales/en/messages.po";
import { messages as es } from "@rakazo/i18n/locales/es/messages.po";
import { messages as fr } from "@rakazo/i18n/locales/fr/messages.po";
import { messages as he } from "@rakazo/i18n/locales/he/messages.po";
import { messages as hi } from "@rakazo/i18n/locales/hi/messages.po";
import { messages as id } from "@rakazo/i18n/locales/id/messages.po";
import { messages as it } from "@rakazo/i18n/locales/it/messages.po";
import { messages as ja } from "@rakazo/i18n/locales/ja/messages.po";
import { messages as ko } from "@rakazo/i18n/locales/ko/messages.po";
import { messages as nl } from "@rakazo/i18n/locales/nl/messages.po";
import { messages as pl } from "@rakazo/i18n/locales/pl/messages.po";
import { messages as ptBR } from "@rakazo/i18n/locales/pt-BR/messages.po";
import { messages as ru } from "@rakazo/i18n/locales/ru/messages.po";
import { messages as th } from "@rakazo/i18n/locales/th/messages.po";
import { messages as tr } from "@rakazo/i18n/locales/tr/messages.po";
import { messages as uk } from "@rakazo/i18n/locales/uk/messages.po";
import { messages as vi } from "@rakazo/i18n/locales/vi/messages.po";
import { messages as zhCN } from "@rakazo/i18n/locales/zh-CN/messages.po";
import { messages as zhTW } from "@rakazo/i18n/locales/zh-TW/messages.po";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useSyncExternalStore } from "react";
import { installPluralRules } from "./plural-rules";
import type { UiLocale } from "./ui-locale";
import { htmlLangForLocale, resolveUiLocale, UI_LOCALE_STORAGE_KEY } from "./ui-locale";

const loadedCatalogs = new Set<UiLocale>(["en"]);

/**
 * Resolve each non-English catalog inside a branch so Metro's inlineRequires defers evaluating
 * unused locale modules and Lingui only loads the active language on cold start.
 */
function catalogFor(locale: UiLocale): Messages {
  switch (locale) {
    case "ar":
      return ar;
    case "de":
      return de;
    case "es":
      return es;
    case "fr":
      return fr;
    case "he":
      return he;
    case "hi":
      return hi;
    case "id":
      return id;
    case "it":
      return it;
    case "ja":
      return ja;
    case "ko":
      return ko;
    case "nl":
      return nl;
    case "pl":
      return pl;
    case "pt-BR":
      return ptBR;
    case "ru":
      return ru;
    case "th":
      return th;
    case "tr":
      return tr;
    case "uk":
      return uk;
    case "vi":
      return vi;
    case "zh-CN":
      return zhCN;
    case "zh-TW":
      return zhTW;
    case "en":
      return en;
  }
}

function ensureCatalogLoaded(locale: UiLocale): void {
  if (loadedCatalogs.has(locale)) return;
  i18n.load(locale, catalogFor(locale));
  loadedCatalogs.add(locale);
}

installPluralRules();
// Lingui compiles messages at runtime only outside production. Release builds need it too: a
// string the catalogs do not list yet falls back to its English source, which would otherwise show
// its placeholders ("{used} of {limit} used") instead of the values.
i18n.setMessagesCompiler(compileMessage);
i18n.load("en", en);
i18n.activate("en");

export { i18n };

let activeLocale: UiLocale = "en";
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveUiLocale(): UiLocale {
  return activeLocale;
}

type DeviceDateFormat = { region: string | null; hourCycle: "h12" | "h23" | null };

const NO_DEVICE_DATE_FORMAT: DeviceDateFormat = { region: null, hourCycle: null };
let deviceDateFormat = NO_DEVICE_DATE_FORMAT;

const SCRIPT_TAGS: Partial<Record<UiLocale, string>> = {
  "zh-CN": "zh-Hans-CN",
  "zh-TW": "zh-Hant-TW",
};
/** Every rendered date asks, and one lookup costs Android as much as building a formatter. */
const listedTags = new Map<string, boolean>();

function isListed(tag: string): boolean {
  let listed = listedTags.get(tag);
  if (listed === undefined) {
    listed = Intl.DateTimeFormat.supportedLocalesOf(tag).length > 0;
    listedTags.set(tag, listed);
  }
  return listed;
}

/**
 * The locale dates, times and numbers are formatted in: the app language written the way the
 * phone's region writes it, on the phone's 12- or 24-hour clock (`en-GB-u-hc-h23`).
 */
export function dateLocaleForUi(locale: UiLocale = activeLocale): string {
  const language = htmlLangForLocale(locale);
  const { region, hourCycle } = deviceDateFormat;
  // A language that names its own region (zh-TW, pt-BR) keeps it: there the region picks the wording.
  let base = language;
  if (!language.includes("-")) {
    if (region) base = `${language}-${region}`;
    else if (locale === "en") base = "en-US";
  }
  // Hermes on Android formats a tag Android does not list (ar-US, zh-CN) in the phone's language,
  // although it has the app's: drop the region, or name the Chinese script.
  if (!isListed(base)) base = SCRIPT_TAGS[locale] ?? locale;
  return hourCycle ? `${base}-u-hc-${hourCycle}` : base;
}

export function useDateLocale(): string {
  return useSyncExternalStore(subscribeI18n, dateLocaleForUi, dateLocaleForUi);
}

export async function refreshDeviceDateFormat(): Promise<void> {
  const format = await bestEffort(
    "read device date format",
    import("expo-localization").then(({ getLocales, getCalendars }): DeviceDateFormat => {
      const region = getLocales()[0]?.regionCode;
      const uses24hourClock = getCalendars()[0]?.uses24hourClock;
      return {
        region: region && /^([A-Z]{2}|\d{3})$/.test(region) ? region : null,
        hourCycle: uses24hourClock === true ? "h23" : uses24hourClock === false ? "h12" : null,
      };
    }),
  );
  if (format) updateDeviceDateFormat(format);
}

function updateDeviceDateFormat(format: DeviceDateFormat): void {
  if (format.region === deviceDateFormat.region && format.hourCycle === deviceDateFormat.hourCycle)
    return;
  deviceDateFormat = format;
  emit();
}

/** Test-only: set the phone's date preferences without native modules. */
export function setDeviceDateFormatForTests(format: Partial<DeviceDateFormat>): void {
  updateDeviceDateFormat({ ...NO_DEVICE_DATE_FORMAT, ...format });
}

/** The app language, re-rendering when it changes. Strings come from Lingui's `useLingui`. */
export function useUiLocale(): UiLocale {
  return useSyncExternalStore(subscribeI18n, getActiveUiLocale, getActiveUiLocale);
}

export function activateUiLocale(locale: UiLocale): UiLocale {
  ensureCatalogLoaded(locale);
  activeLocale = locale;
  i18n.activate(locale);
  emit();
  return locale;
}

async function applyDirection(locale: UiLocale): Promise<void> {
  try {
    // Direction follows the active UI locale only (all supported locales are LTR), never the
    // device language. Applying device RTL here would fight this and reload-loop.
    const { applyMobileUiDirection } = await import("./ui-direction");
    applyMobileUiDirection(htmlLangForLocale(locale));
  } catch {
    // Tests and some hosts have no native direction APIs.
  }
}

/** The device's preferred language (`es-CL`), from Expo where it loads, else from Intl. */
export async function deviceLanguage(): Promise<string | null> {
  // Lazy: nearly every module imports i18n, including ones evaluated without native modules.
  try {
    const localization = await import("expo-localization");
    const tag = localization.getLocales()[0]?.languageTag;
    if (typeof tag === "string" && tag) return tag;
  } catch {
    // Keep Intl fallback.
  }
  try {
    const IntlRef = globalThis.Intl;
    return IntlRef?.DateTimeFormat().resolvedOptions().locale || null;
  } catch {
    return null;
  }
}

export async function bootstrapI18n(): Promise<UiLocale> {
  // Lazy: nearly every module imports i18n, including ones evaluated without native modules.
  const [stored, device] = await Promise.all([
    bestEffort(
      "load saved UI locale",
      import("expo-secure-store").then((SecureStore) =>
        SecureStore.getItemAsync(UI_LOCALE_STORAGE_KEY),
      ),
    ),
    deviceLanguage(),
    refreshDeviceDateFormat(),
  ]);
  const envDefault =
    typeof process !== "undefined" && typeof process.env.EXPO_PUBLIC_DEFAULT_UI_LOCALE === "string"
      ? process.env.EXPO_PUBLIC_DEFAULT_UI_LOCALE
      : null;
  const locale = resolveUiLocale({
    stored: stored ?? null,
    envDefault,
    deviceLanguage: device,
  });
  activateUiLocale(locale);
  await applyDirection(locale);
  return locale;
}

export async function persistUiLocale(locale: UiLocale): Promise<void> {
  try {
    const SecureStore = await import("expo-secure-store");
    await SecureStore.setItemAsync(UI_LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore SecureStore failures; in-memory locale still applies.
  }
}

/** Serialize SecureStore writes so rapid picker taps apply in order (last wins). */
let uiLocaleWriteChain: Promise<void> = Promise.resolve();

export async function setUiLocale(locale: UiLocale): Promise<UiLocale> {
  const write = uiLocaleWriteChain.then(async () => {
    await persistUiLocale(locale);
    activateUiLocale(locale);
    await applyDirection(locale);
    return locale;
  });
  uiLocaleWriteChain = write.then(
    () => undefined,
    () => undefined,
  );
  return write;
}

/** Test-only: set the in-memory locale without I/O. */
export function resetI18nForTests(locale: UiLocale = "en"): void {
  ensureCatalogLoaded(locale);
  activeLocale = locale;
  deviceDateFormat = NO_DEVICE_DATE_FORMAT;
  i18n.activate(locale);
  uiLocaleWriteChain = Promise.resolve();
  emit();
}
