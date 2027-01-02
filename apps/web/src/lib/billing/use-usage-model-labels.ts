import { useLingui } from "@lingui/react/macro";
import type { UsageBreakdown } from "@rakazo/contracts";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import {
  customUsageNames,
  usageModelCatalog,
  usageModelLabels,
} from "@rakazo/core/usage-model-labels";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useSpaceQueries } from "../query/query";

/** Names for the models behind recorded usage, from the catalogs and the member's connections. */
export function useUsageModelLabels(models: UsageBreakdown["modelOptions"]) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const { data: credentials } = useQuery({
    ...queries.models.credentials.queryOptions(),
    enabled: models.some((row) => row.provider === OPENAI_COMPATIBLE_PROVIDER_ID),
  });
  const customNames = useMemo(() => customUsageNames(credentials), [credentials]);
  const catalogQuery = useQuery(queries.models.list.queryOptions());
  const { data: media } = useQuery(queries.models.media.queryOptions({ input: {} }));
  const catalog = useMemo(
    () => usageModelCatalog(catalogQuery.data, media),
    [catalogQuery.data, media],
  );
  const fallbackLabel =
    catalogQuery.data !== undefined
      ? t`Unlisted model`
      : catalogQuery.isError
        ? t`Model name unavailable`
        : t`Loading model name…`;
  return {
    customNames,
    ...usageModelLabels(models, catalog, fallbackLabel, customNames, t`All models`),
  };
}
