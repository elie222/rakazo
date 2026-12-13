import { useLinkFavicon } from "@rakazo/chat-ui/web";
import type { ReactNode, Ref } from "react";
import { useState } from "react";

/** An app's own artwork, else its site's favicon from our API, else a fallback mark. */
export function AppLogo({
  name,
  logo,
  site,
  large = false,
  defer = false,
  ready = true,
  placeholderRef,
  fallback,
}: {
  name: string;
  logo?: string | null;
  site?: string | null;
  large?: boolean;
  defer?: boolean;
  ready?: boolean;
  placeholderRef?: Ref<HTMLDivElement>;
  fallback?: ReactNode;
}) {
  const [logoFailed, setLogoFailed] = useState(false);
  const useLogo = Boolean(logo) && !logoFailed;
  const favicon = useLinkFavicon(ready && !useLogo ? (site ?? "") : "");
  const src = ready ? (useLogo ? logo : favicon.icon) : null;
  const box = large ? "h-14 w-14 rounded-2xl text-heading2" : "h-10 w-10 rounded-xl text-body";
  return src ? (
    <img
      src={src}
      alt=""
      loading={defer ? "eager" : "lazy"}
      decoding="async"
      onError={() => (useLogo ? setLogoFailed(true) : favicon.unusable())}
      className={`${box} shrink-0 border border-border/60 bg-favicon-plate object-contain p-1.5`}
    />
  ) : (
    <div
      ref={placeholderRef}
      aria-hidden="true"
      className={`${box} grid shrink-0 place-items-center bg-accent font-semibold text-foreground`}
    >
      {fallback ?? Array.from(name)[0]?.toUpperCase()}
    </div>
  );
}
