import { Trans } from "@lingui/react/macro";
import { SectionHeading } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../lib/query/query";

export function ServerVersionSection() {
  const { data } = useQuery(useSpaceQueries().serverVersion.queryOptions());
  if (!data) return null;
  return (
    <section
      data-testid="server-version"
      className="mt-4 rounded-xl border border-border px-4 py-4"
    >
      <SectionHeading variant="heading">
        <Trans>Server</Trans>
      </SectionHeading>
      <p className="mt-3 text-body text-muted-foreground">v{data.version}</p>
    </section>
  );
}
