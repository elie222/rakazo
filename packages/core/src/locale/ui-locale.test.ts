import { describe, expect, it } from "vitest";
import { matchUiLocale } from "./ui-locale.js";

const ALL = [
  "en",
  "ar",
  "de",
  "es",
  "he",
  "id",
  "it",
  "pl",
  "pt-BR",
  "ru",
  "sv",
  "th",
  "uk",
  "vi",
  "zh-CN",
  "zh-TW",
] as const;
const FEW = ["en", "de", "zh-CN"] as const;

describe("matchUiLocale", () => {
  it("maps regional, underscored, and cased tags onto a supported locale", () => {
    expect(matchUiLocale("de-DE", ALL)).toBe("de");
    expect(matchUiLocale(" RU ", ALL)).toBe("ru");
    expect(matchUiLocale("ru_KZ", ALL)).toBe("ru");
    expect(matchUiLocale("pt", ALL)).toBe("pt-BR");
    expect(matchUiLocale("es-419", ALL)).toBe("es");
    expect(matchUiLocale("pl-PL", ALL)).toBe("pl");
    expect(matchUiLocale("sv-SE", ALL)).toBe("sv");
    expect(matchUiLocale(" SV_se ", ALL)).toBe("sv");
    expect(matchUiLocale("th-TH", ALL)).toBe("th");
    expect(matchUiLocale(" TH_th ", ALL)).toBe("th");
    expect(matchUiLocale("uk-UA", ALL)).toBe("uk");
    expect(matchUiLocale(" UK_ua ", ALL)).toBe("uk");
    expect(matchUiLocale("id-ID", ALL)).toBe("id");
    expect(matchUiLocale(" ID_id ", ALL)).toBe("id");
    expect(matchUiLocale("in", ALL)).toBe("id");
    expect(matchUiLocale("in-ID", ALL)).toBe("id");
    expect(matchUiLocale(" IN_id ", ALL)).toBe("id");
    expect(matchUiLocale("ar-SA", ALL)).toBe("ar");
    expect(matchUiLocale(" AR_eg ", ALL)).toBe("ar");
    expect(matchUiLocale("it-IT", ALL)).toBe("it");
    expect(matchUiLocale(" IT_it ", ALL)).toBe("it");
    expect(matchUiLocale("vi-VN", ALL)).toBe("vi");
    expect(matchUiLocale(" VI_vn ", ALL)).toBe("vi");
    expect(matchUiLocale(" PL_pl ", ALL)).toBe("pl");
    expect(matchUiLocale("iw-IL", ALL)).toBe("he");
    expect(matchUiLocale("zh_Hans_CN", ALL)).toBe("zh-CN");
    expect(matchUiLocale("zh-SG", ALL)).toBe("zh-CN");
  });

  it("keeps Traditional and Simplified Chinese apart, script before region", () => {
    expect(matchUiLocale("zh-TW", ALL)).toBe("zh-TW");
    expect(matchUiLocale("zh-Hant-HK", ALL)).toBe("zh-TW");
    expect(matchUiLocale("zh_MO", ALL)).toBe("zh-TW");
    expect(matchUiLocale("zh-Hans-TW", ALL)).toBe("zh-CN");
    expect(matchUiLocale("zh-TW", FEW)).toBe("en");
  });

  it.each([
    ["zh-MY", "zh-CN"],
    [" ZH_my ", "zh-CN"],
    ["zh-MY-u-ca-chinese", "zh-CN"],
    ["zh-SG-u-ca-chinese", "zh-CN"],
    ["zh-u-ca-chinese", "zh-CN"],
    ["zh-x-hant", "zh-CN"],
    ["zh-Hans-TW-u-ca-chinese", "zh-CN"],
    ["zh-Hant-MY-u-ca-chinese", "zh-TW"],
    ["zh-HK-u-ca-chinese", "zh-TW"],
    ["zh-TW-x-hans", "zh-TW"],
    ["en-Hant-TW", "en"],
    ["de-HK-u-ca-chinese", "de"],
  ])("matches %s without treating extension subtags as a script or region", (tag, locale) => {
    expect(matchUiLocale(tag, ALL)).toBe(locale);
  });

  it("falls back to English for locales the surface does not ship", () => {
    expect(matchUiLocale("pt-BR", FEW)).toBe("en");
    expect(matchUiLocale("es-MX", FEW)).toBe("en");
    expect(matchUiLocale("pl-PL", FEW)).toBe("en");
    expect(matchUiLocale("iw", FEW)).toBe("en");
    expect(matchUiLocale("zh-MY", ["en", "de"])).toBe("en");
    expect(matchUiLocale("zh-SG-u-ca-chinese", ["en", "de"])).toBe("en");
    expect(matchUiLocale("zh-Hant-MY-u-ca-chinese", FEW)).toBe("en");
    expect(matchUiLocale("fi-FI", ALL)).toBe("en");
    expect(matchUiLocale("", ALL)).toBe("en");
    expect(matchUiLocale(null, ALL)).toBe("en");
  });
});
