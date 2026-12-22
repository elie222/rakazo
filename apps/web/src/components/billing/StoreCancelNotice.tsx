import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../../lib/query/query";

/** In a deletion dialog: a store that only the subscriber can cancel with goes on charging. */
export function StoreCancelNotice() {
  const queries = useSpaceQueries();
  const { data } = useQuery({ ...queries.billing.status.queryOptions(), retry: false });
  if (!data?.storeCancelRequired) return null;
  return (
    <p className="text-body">
      <Trans>Your App Store subscription keeps billing until you cancel it in the App Store.</Trans>
    </p>
  );
}
