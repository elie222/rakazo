import type { SignupAttribution as Attribution } from "@rakazo/contracts";
import {
  ANALYTICS_VISITOR_COOKIE,
  AnalyticsVisitorId,
  PARTNER_CLICK_COOKIE,
  PartnerClickId,
  SIGNUP_ATTRIBUTION_COOKIE,
  SIGNUP_SURFACE_HEADER,
  SignupAttribution,
  SignupSurface,
} from "@rakazo/contracts";

function readCookie(cookie: string, name: string): string | undefined {
  return cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

export function signupAttributionFromCookie(cookie: string): Attribution {
  const encoded = readCookie(cookie, SIGNUP_ATTRIBUTION_COOKIE);
  if (!encoded || encoded.length > 3000) return {};
  try {
    return SignupAttribution.parse(JSON.parse(decodeURIComponent(encoded)));
  } catch {
    return {};
  }
}

export function signupAttributionFromHeaders(headers?: Headers): Attribution {
  const attribution = signupAttributionFromCookie(headers?.get("cookie") ?? "");
  const surface = SignupSurface.safeParse(headers?.get(SIGNUP_SURFACE_HEADER));
  return { ...attribution, ...(surface.success ? { surface: surface.data } : {}) };
}

export function partnerClickFromHeaders(headers?: Headers): string | undefined {
  const click = PartnerClickId.safeParse(
    readCookie(headers?.get("cookie") ?? "", PARTNER_CLICK_COOKIE),
  );
  return click.success ? click.data : undefined;
}

export function analyticsVisitorIdFromHeaders(headers?: Headers): string | undefined {
  const visitor = AnalyticsVisitorId.safeParse(
    readCookie(headers?.get("cookie") ?? "", ANALYTICS_VISITOR_COOKIE),
  );
  return visitor.success ? visitor.data : undefined;
}
