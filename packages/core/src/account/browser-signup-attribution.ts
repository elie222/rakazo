import type { SignupAttribution as Attribution } from "@rakazo/contracts";
import {
  ANALYTICS_VISITOR_COOKIE,
  AnalyticsVisitorId,
  PARTNER_CLICK_COOKIE,
  PartnerClickId,
  SIGNUP_ATTRIBUTION_COOKIE,
  SignupAttribution,
} from "@rakazo/contracts";
import { getDomain } from "tldts";
import { signupAttributionFromCookie } from "./signup-attribution.js";

/** First acquisition touch survives navigation and the hosted marketing → app handoff. */
export function rememberSignupAttribution(browser: {
  location: { href: string };
  document: { cookie: string; referrer: string };
}): void {
  try {
    const { document } = browser;
    const url = new URL(browser.location.href);
    const previous = signupAttributionFromCookie(document.cookie);
    if (Object.keys(previous).length) return;
    const next: Attribution = {};
    for (const [field, parameter] of [
      ["utmSource", "utm_source"],
      ["utmMedium", "utm_medium"],
      ["utmCampaign", "utm_campaign"],
      ["utmContent", "utm_content"],
      ["utmTerm", "utm_term"],
    ] as const) {
      const value = SignupAttribution.shape[field].safeParse(url.searchParams.get(parameter));
      if (value.success && value.data) next[field] = value.data;
    }
    if (document.referrer) {
      const referringDomain = new URL(document.referrer).hostname;
      const ownDomain = getDomain(url.hostname, { allowPrivateDomains: true }) ?? url.hostname;
      if (referringDomain !== ownDomain && !referringDomain.endsWith(`.${ownDomain}`)) {
        const value = SignupAttribution.shape.referringDomain.safeParse(referringDomain);
        if (value.success) next.referringDomain = value.data;
      }
    }
    if (!Object.keys(next).length) return;
    const domain = getDomain(url.hostname, { allowPrivateDomains: true });
    document.cookie = `${SIGNUP_ATTRIBUTION_COOKIE}=${encodeURIComponent(JSON.stringify(next))}; Path=/; Max-Age=2592000; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}${domain ? `; Domain=${domain}` : ""}`;
  } catch {
    // Optional measurement must not prevent navigation or authentication when cookies are blocked.
  }
}

/** Keeps the marketing site's anonymous visitor id across subdomains so signup joins to it. */
export function rememberAnalyticsVisitorId(
  browser: { location: { href: string }; document: { cookie: string } },
  visitorId: string | null | undefined,
): void {
  try {
    const visitor = AnalyticsVisitorId.safeParse(visitorId);
    if (!visitor.success) return;
    const url = new URL(browser.location.href);
    const domain = getDomain(url.hostname, { allowPrivateDomains: true });
    browser.document.cookie = `${ANALYTICS_VISITOR_COOKIE}=${visitor.data}; Path=/; Max-Age=2592000; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}${domain ? `; Domain=${domain}` : ""}`;
  } catch {
    // Optional measurement must not prevent navigation or authentication when cookies are blocked.
  }
}

/**
 * Keeps the latest partner link click, named by the program's `parameter`, for the signup that
 * credits the partner. The program's own window decides commission, so this only needs to outlast it.
 */
export function rememberPartnerClick(
  browser: { location: { href: string }; document: { cookie: string } },
  parameter: string,
): void {
  rememberPartnerClickId(browser, new URL(browser.location.href).searchParams.get(parameter));
}

/** Keeps a click the program reported for this visit, as `rememberPartnerClick` does. */
export function rememberPartnerClickId(
  browser: { location: { href: string }; document: { cookie: string } },
  clickId: string | null,
): void {
  try {
    const click = PartnerClickId.safeParse(clickId);
    if (!click.success) return;
    const url = new URL(browser.location.href);
    const domain = getDomain(url.hostname, { allowPrivateDomains: true });
    browser.document.cookie = `${PARTNER_CLICK_COOKIE}=${click.data}; Path=/; Max-Age=7776000; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}${domain ? `; Domain=${domain}` : ""}`;
  } catch {
    // Optional measurement must not prevent navigation when cookies are blocked.
  }
}
