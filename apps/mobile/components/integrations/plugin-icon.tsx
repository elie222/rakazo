import { useEffect, useState } from "react";
import { loadLinkFavicon } from "../../lib/messages/link-favicons";
import { ConnectorIcon } from "./connector-icon";

const favicons = new Map<string, Promise<string | null>>();

function siteOrigin(site: string): string | null {
  try {
    const url = new URL(site);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function siteIcon(site: string): Promise<string | null> {
  const origin = siteOrigin(site);
  if (!origin) return Promise.resolve(null);
  let icon = favicons.get(origin);
  if (!icon) {
    icon = loadLinkFavicon(origin)
      .then((answer) => {
        // A busy lookup answers "try again"; keep it out of the cache so a later view asks again.
        if (answer.retry) favicons.delete(origin);
        return answer.icon;
      })
      .catch(() => {
        favicons.delete(origin);
        return null;
      });
    favicons.set(origin, icon);
  }
  return icon;
}

/** A plugin's own artwork, else its site's icon from our API, else its initial. */
export function PluginIcon({
  name,
  logo,
  site,
  size,
}: {
  name: string;
  logo?: string | null;
  site?: string | null;
  size?: number;
}) {
  const [icon, setIcon] = useState<string | null>(null);
  useEffect(() => {
    setIcon(null);
    if (logo || !site) return;
    let cancelled = false;
    void siteIcon(site).then((found) => {
      if (!cancelled) setIcon(found);
    });
    return () => {
      cancelled = true;
    };
  }, [logo, site]);
  return <ConnectorIcon logo={logo || icon} name={name} size={size} />;
}
