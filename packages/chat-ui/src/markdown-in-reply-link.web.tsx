import type { ComponentPropsWithoutRef } from "react";

/** A `#` link, such as a footnote's, moves within its reply: every reply numbers its footnotes from 1. */
export function InReplyAnchor({
  href,
  ...props
}: ComponentPropsWithoutRef<"a"> & { href: string }) {
  return (
    <a
      {...props}
      href={href}
      onClick={(event) => {
        event.preventDefault();
        const reply = event.currentTarget.closest(".rk-chat-markdown");
        const id = href.slice(1);
        [...(reply?.querySelectorAll("[id]") ?? [])]
          .find((element) => element.id === id)
          ?.scrollIntoView({ block: "nearest" });
      }}
    />
  );
}
