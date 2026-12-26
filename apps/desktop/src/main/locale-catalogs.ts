import { AR_MESSAGES } from "./locales/ar.js";
import { DE_MESSAGES } from "./locales/de.js";
import { ES_MESSAGES } from "./locales/es.js";
import { FR_MESSAGES } from "./locales/fr.js";
import { HE_MESSAGES } from "./locales/he.js";
import { HI_MESSAGES } from "./locales/hi.js";
import { ID_MESSAGES } from "./locales/id.js";
import { IT_MESSAGES } from "./locales/it.js";
import { JA_MESSAGES } from "./locales/ja.js";
import { KO_MESSAGES } from "./locales/ko.js";
import { NL_MESSAGES } from "./locales/nl.js";
import { PL_MESSAGES } from "./locales/pl.js";
import { PT_BR_MESSAGES } from "./locales/pt-BR.js";
import { RU_MESSAGES } from "./locales/ru.js";
import { SV_MESSAGES } from "./locales/sv.js";
import { TH_MESSAGES } from "./locales/th.js";
import { TR_MESSAGES } from "./locales/tr.js";
import { UK_MESSAGES } from "./locales/uk.js";
import { VI_MESSAGES } from "./locales/vi.js";
import { ZH_CN_MESSAGES } from "./locales/zh-CN.js";
import { ZH_TW_MESSAGES } from "./locales/zh-TW.js";

// The desktop build replaces these exports with a loader for the packaged JSON files.
export const CATALOGS = {
  ar: AR_MESSAGES,
  de: DE_MESSAGES,
  es: ES_MESSAGES,
  fr: FR_MESSAGES,
  he: HE_MESSAGES,
  hi: HI_MESSAGES,
  id: ID_MESSAGES,
  it: IT_MESSAGES,
  ja: JA_MESSAGES,
  ko: KO_MESSAGES,
  nl: NL_MESSAGES,
  pl: PL_MESSAGES,
  "pt-BR": PT_BR_MESSAGES,
  ru: RU_MESSAGES,
  sv: SV_MESSAGES,
  th: TH_MESSAGES,
  tr: TR_MESSAGES,
  uk: UK_MESSAGES,
  vi: VI_MESSAGES,
  "zh-CN": ZH_CN_MESSAGES,
  "zh-TW": ZH_TW_MESSAGES,
} as const satisfies Record<string, DesktopMessages>;

export type DesktopMessages = Readonly<Record<string, string>>;
export type DesktopCatalogTag = keyof typeof CATALOGS;
export const desktopCatalogTags = Object.keys(CATALOGS) as DesktopCatalogTag[];

export function loadDesktopCatalog(locale: DesktopCatalogTag): DesktopMessages | undefined {
  return CATALOGS[locale];
}
