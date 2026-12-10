import {
  ANALYTICS_VISITOR_COOKIE,
  PARTNER_CLICK_COOKIE,
  SIGNUP_ATTRIBUTION_COOKIE,
  SIGNUP_SURFACE_HEADER,
} from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  rememberAnalyticsVisitorId,
  rememberPartnerClick,
  rememberSignupAttribution,
} from "./browser-signup-attribution.js";
import {
  analyticsVisitorIdFromHeaders,
  partnerClickFromHeaders,
  signupAttributionFromCookie,
  signupAttributionFromHeaders,
} from "./signup-attribution.js";

function browser(href: string, referrer = "") {
  let cookie = "";
  const writes: string[] = [];
  return {
    location: { href },
    document: {
      referrer,
      get cookie() {
        return cookie;
      },
      set cookie(value: string) {
        writes.push(value);
        cookie = value.split(";")[0]!;
      },
    },
    writes,
  };
}

describe("signup acquisition", () => {
  it.each([
    ["https://example.xn--p1ai/", "example.xn--p1ai"],
    ["https://例子.中国/", "xn--fsqu00a.xn--fiqs8s"],
  ])("preserves internationalized referring domains from %s", (referrer, referringDomain) => {
    const page = browser("https://example.com/", referrer);
    rememberSignupAttribution(page);
    expect(signupAttributionFromHeaders(new Headers({ cookie: page.document.cookie }))).toEqual({
      referringDomain,
    });
  });
  it("does not record an IP address as a referring domain", () => {
    const page = browser("https://example.com/", "https://192.0.2.1/");
    rememberSignupAttribution(page);
    expect(page.writes).toHaveLength(0);
  });
  it("retains campaign names with URL-encoded spaces through server parsing", () => {
    const page = browser(
      "https://example.com/?utm_campaign=Spring+Sale&utm_content=Black%20Friday",
    );
    rememberSignupAttribution(page);
    expect(signupAttributionFromHeaders(new Headers({ cookie: page.document.cookie }))).toEqual({
      utmCampaign: "Spring Sale",
      utmContent: "Black Friday",
    });
  });
  it("does not renew the first touch when the visitor returns to sign up", () => {
    const page = browser("https://example.com/?utm_source=community");
    rememberSignupAttribution(page);
    page.location.href = "https://app.example.com/sign-in";
    rememberSignupAttribution(page);
    expect(
      signupAttributionFromHeaders(
        new Headers({ cookie: page.document.cookie, [SIGNUP_SURFACE_HEADER]: "desktop" }),
      ),
    ).toEqual({
      utmSource: "community",
      surface: "desktop",
    });
    expect(page.writes).toHaveLength(1);
  });
  it("keeps shared-hosting tenants separate for cookies and referrers", () => {
    const page = browser(
      "https://app.example.github.io/?utm_source=community",
      "https://other.github.io/",
    );
    rememberSignupAttribution(page);
    expect(page.writes[0]).toContain("; Domain=example.github.io");
    expect(signupAttributionFromCookie(page.document.cookie)).toEqual({
      utmSource: "community",
      referringDomain: "other.github.io",
    });
  });
  it("carries the first campaign from marketing to signup without storing raw URLs", () => {
    const page = browser(
      "https://example.com/?utm_source=newsletter&utm_campaign=launch&click_id=private",
      "https://search.example.test/path?email=private@example.test",
    );
    rememberSignupAttribution(page);
    expect(page.writes[0]).toContain("; Domain=example.com");
    expect(page.writes[0]).toContain("; Secure");
    page.location.href = "https://app.example.com/sign-in?utm_source=other";
    page.document.referrer = "https://example.com/";
    rememberSignupAttribution(page);
    expect(signupAttributionFromCookie(page.document.cookie)).toEqual({
      utmSource: "newsletter",
      utmCampaign: "launch",
      referringDomain: "search.example.test",
    });
    expect(page.document.cookie).not.toContain("private");
    rememberSignupAttribution(page);
    expect(page.writes).toHaveLength(1);
  });

  it("drops invalid campaign values and internal referrers, retaining valid fields", () => {
    const page = browser(
      `https://app.example.com/?utm_source=person%40example.test&utm_medium=email&utm_campaign=${"a".repeat(101)}&utm_term=https%3A%2F%2Fexample.test`,
      "https://example.com/",
    );
    rememberSignupAttribution(page);
    expect(signupAttributionFromCookie(page.document.cookie)).toEqual({
      utmMedium: "email",
    });
  });

  it("allows a direct visit to acquire its first campaign later", () => {
    const page = browser("http://localhost:3000/sign-in");
    rememberSignupAttribution(page);
    expect(page.writes).toHaveLength(0);
    page.location.href += "?utm_source=community";
    rememberSignupAttribution(page);
    expect(signupAttributionFromCookie(page.document.cookie)).toEqual({
      utmSource: "community",
    });
  });

  it("uses the native request's surface and rejects malformed or oversized cookies", () => {
    const cookie = `${SIGNUP_ATTRIBUTION_COOKIE}=${encodeURIComponent(JSON.stringify({ surface: "web", utmSource: "community" }))}`;
    expect(
      signupAttributionFromHeaders(new Headers({ cookie, [SIGNUP_SURFACE_HEADER]: "ios" })),
    ).toEqual({ surface: "ios", utmSource: "community" });
    expect(signupAttributionFromCookie(`${SIGNUP_ATTRIBUTION_COOKIE}=%bad`)).toEqual({});
    expect(signupAttributionFromCookie(`${SIGNUP_ATTRIBUTION_COOKIE}=${"x".repeat(3001)}`)).toEqual(
      {},
    );
    expect(signupAttributionFromHeaders(new Headers({ [SIGNUP_SURFACE_HEADER]: "other" }))).toEqual(
      {},
    );
  });

  it("does not break authentication when cookie access is blocked", () => {
    const page = browser("https://app.example.com/");
    Object.defineProperty(page.document, "cookie", {
      get: () => {
        throw new Error("blocked");
      },
    });
    expect(() => rememberSignupAttribution(page)).not.toThrow();
  });
});

describe("partner link clicks", () => {
  it("keeps the latest click for the whole site, and reads it back at signup", () => {
    const page = browser("https://www.example.com/pricing?via_click=first_1");
    rememberPartnerClick(page, "via_click");
    expect(page.writes[0]).toContain(`${PARTNER_CLICK_COOKIE}=first_1;`);
    expect(page.writes[0]).toContain("Domain=example.com");
    page.location.href = "https://www.example.com/?via_click=second_2";
    rememberPartnerClick(page, "via_click");
    expect(partnerClickFromHeaders(new Headers({ cookie: page.document.cookie }))).toBe("second_2");
  });

  it("ignores pages without a click and values that are not click ids", () => {
    for (const href of [
      "https://example.com/",
      "https://example.com/?via_click=",
      "https://example.com/?via_click=a%3Bb",
    ]) {
      const page = browser(href);
      rememberPartnerClick(page, "via_click");
      expect(page.writes).toHaveLength(0);
    }
    expect(
      partnerClickFromHeaders(new Headers({ cookie: `${PARTNER_CLICK_COOKIE}=bad value` })),
    ).toBeUndefined();
  });
});

describe("analytics visitor id", () => {
  it("stores an opaque visitor id across subdomains and reads it back at signup", () => {
    const page = browser("https://www.example.com/");
    const visitorId = "0196e5a2-3b7c-7f1e-9a4b-1234567890ab";
    rememberAnalyticsVisitorId(page, visitorId);
    expect(page.writes[0]).toContain(`${ANALYTICS_VISITOR_COOKIE}=${visitorId};`);
    expect(page.writes[0]).toContain("Domain=example.com");
    expect(analyticsVisitorIdFromHeaders(new Headers({ cookie: page.document.cookie }))).toBe(
      visitorId,
    );
  });

  it("ignores emails, short values, and malformed visitor ids", () => {
    for (const bad of [null, undefined, "short", "person@example.test", "bad value"]) {
      const page = browser("https://example.com/");
      rememberAnalyticsVisitorId(page, bad);
      expect(page.writes).toHaveLength(0);
    }
    expect(
      analyticsVisitorIdFromHeaders(
        new Headers({ cookie: `${ANALYTICS_VISITOR_COOKIE}=person@example.test` }),
      ),
    ).toBeUndefined();
  });
});
