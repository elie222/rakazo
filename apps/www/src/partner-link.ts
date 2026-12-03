import { PartnerClickId } from "@rakazo/contracts";
import { rememberPartnerClick, rememberPartnerClickId } from "@rakazo/core/signup-attribution";
import { z } from "zod";

/** The Dub domain that holds each partner's link; a direct link names that link's key. */
const PARTNER_LINK_DOMAIN = "go.getinboxzero.com";
const PARTNER_KEY_PARAMETERS = ["r", "via"];
const PartnerLinkKey = z.string().min(1).max(190);
const ClickResponse = z.object({ clickId: PartnerClickId });

/**
 * Partners link either through their Dub short link, which redirects here with `dub_id`, or
 * straight to the site with their key, so the click is recorded with Dub from the visit itself.
 */
export async function rememberPartnerVisit(browser: Window): Promise<void> {
  rememberPartnerClick(browser, "dub_id");
  const url = new URL(browser.location.href);
  const key = PartnerLinkKey.safeParse(
    PARTNER_KEY_PARAMETERS.map((parameter) => url.searchParams.get(parameter)).find(Boolean),
  );
  if (!key.success) return;
  try {
    const response = await fetch("https://api.dub.co/track/click", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        domain: PARTNER_LINK_DOMAIN,
        key: key.data,
        url: url.href,
        referrer: browser.document.referrer,
      }),
    });
    if (!response.ok) return;
    const click = ClickResponse.safeParse(await response.json());
    if (click.success) rememberPartnerClickId(browser, click.data.clickId);
  } catch {
    // Optional measurement must not break the page when the request is blocked.
  }
}
