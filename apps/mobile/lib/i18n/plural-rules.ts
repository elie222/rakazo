import { polishPluralCategory } from "@autobots/core";

/** The plural category of a whole number, for the languages mobile ships. */
export function pluralCategory(locale: string, count: number): Intl.LDMLPluralRule {
  const language = locale.split("-")[0];
  if (
    language === "zh" ||
    language === "id" ||
    language === "ja" ||
    language === "ko" ||
    language === "th" ||
    language === "vi"
  )
    return "other";
  // French, Portuguese and Hindi read 0 as singular.
  if (language === "fr" || language === "pt" || language === "hi")
    return count <= 1 ? "one" : "other";
  if (language === "he") return count === 1 ? "one" : count === 2 ? "two" : "other";
  if (language === "ar") {
    if (count === 0) return "zero";
    if (count === 1) return "one";
    if (count === 2) return "two";
    const mod100 = count % 100;
    if (mod100 >= 3 && mod100 <= 10) return "few";
    if (mod100 >= 11) return "many";
    return "other";
  }
  if (language === "pl") return polishPluralCategory(count);
  if (language === "ru" || language === "uk") {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 === 1 && mod100 !== 11) return "one";
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "few";
    return "many";
  }
  return count === 1 ? "one" : "other";
}

/**
 * Hermes ships without Intl.PluralRules, which Lingui uses to pick a plural form. Only cardinal
 * whole-number rules are filled in; any other count reads as "other".
 */
export function installPluralRules(): void {
  if (typeof Intl.PluralRules === "function") return;
  class PluralRules {
    readonly #locale: string;
    readonly #ordinal: boolean;
    constructor(locales?: string | readonly string[], options?: { type?: string }) {
      this.#locale = (Array.isArray(locales) ? locales[0] : locales) ?? "en";
      this.#ordinal = options?.type === "ordinal";
    }
    select(count: number): Intl.LDMLPluralRule {
      if (this.#ordinal || !Number.isInteger(count)) return "other";
      return pluralCategory(this.#locale, Math.abs(count));
    }
  }
  (Intl as { PluralRules: unknown }).PluralRules = PluralRules;
}
