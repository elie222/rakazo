import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../../lib/query/query";

/** In a deletion dialog: a store that only the subscriber can cancel with goes on charging. */
function StoreCancelNotice() {
  return (
    <p className="text-body">
      <Trans>Your App Store subscription keeps billing until you cancel it in the App Store.</Trans>
    </p>
  );
}

/** An account takes every organization it owns alone with it, not only the one shown. */
export function AccountStoreCancelNotice() {
  const queries = useSpaceQueries();
  const { data } = useQuery({ ...queries.billing.accountDeletion.queryOptions(), retry: false });
  return data?.storeCancelRequired ? <StoreCancelNotice /> : null;
}

export function OrganizationStoreCancelNotice() {
  const queries = useSpaceQueries();
  const { data } = useQuery({ ...queries.billing.status.queryOptions(), retry: false });
  return data?.storeCancelRequired ? <StoreCancelNotice /> : null;
}
