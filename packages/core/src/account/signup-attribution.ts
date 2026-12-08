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

export function signupAttributionFromCookie(cookie: string): Attribution {
  const encoded = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SIGNUP_ATTRIBUTION_COOKIE}=`))
    ?.slice(SIGNUP_ATTRIBUTION_COOKIE.length + 1);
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
  const value = (headers?.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${PARTNER_CLICK_COOKIE}=`))
    ?.slice(PARTNER_CLICK_COOKIE.length + 1);
  const click = PartnerClickId.safeParse(value);
  return click.success ? click.data : undefined;
}

export function analyticsVisitorIdFromHeaders(headers?: Headers): string | undefined {
  const value = (headers?.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${ANALYTICS_VISITOR_COOKIE}=`))
    ?.slice(ANALYTICS_VISITOR_COOKIE.length + 1);
  const visitor = AnalyticsVisitorId.safeParse(value);
  return visitor.success ? visitor.data : undefined;
}
