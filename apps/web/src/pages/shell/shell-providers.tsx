import type { ComponentProps, ReactNode } from "react";
import { PagesProvider } from "../../lib/pages/pages";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { InboundOriginProvider } from "../../lib/routines/inbound-url";

/** The space, inbound origin, and page session that wrap the composed shell. */
export function ShellProviders({
  spaceId,
  origin,
  pages,
  children,
}: {
  spaceId: string | null;
  origin: ComponentProps<typeof InboundOriginProvider>["value"];
  pages: ComponentProps<typeof PagesProvider>["value"];
  children: ReactNode;
}) {
  return (
    <SpaceRpcProvider spaceId={spaceId}>
      <InboundOriginProvider value={origin}>
        <PagesProvider value={pages}>{children}</PagesProvider>
      </InboundOriginProvider>
    </SpaceRpcProvider>
  );
}
