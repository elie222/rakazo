import { Trans, useLingui } from "@lingui/react/macro";
import type { PageSummary } from "@rakazo/contracts";
import { pageReviewPath } from "@rakazo/contracts";
import { toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { RestoreVersionDialog } from "../RestoreVersionDialog";

export function RestorePageDialog({ page, onClose }: { page: PageSummary; onClose: () => void }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const versions = useQuery(queries.pages.versions.queryOptions({ input: { pageId: page.id } }));
  const restore = useSave({
    save: (versionId: string, rpc) => rpc.pages.restoreVersion({ pageId: page.id, versionId }),
    stale: [queries.pages.key()],
    onSaved: () => {
      toast.success(t`Restored`);
      onClose();
    },
  });
  return (
    <RestoreVersionDialog
      versions={versions.data?.map(({ id, version, savedAt }) => ({
        key: id,
        label: `v${version} (${formatRelativeTime(savedAt)})`,
      }))}
      description={
        <Trans>
          “{page.title}” goes back to the chosen version. Its current one stays restorable.
        </Trans>
      }
      error={
        restore.error
          ? errorText(restore.error, t`Could not restore this page`)
          : versions.isError
            ? t`Could not load earlier versions`
            : null
      }
      busy={restore.pending}
      onCancel={onClose}
      onRestore={(versionId) => restore.run(versionId)}
      onView={(versionId) => {
        const version = versions.data?.find(({ id }) => id === versionId)?.version;
        void navigate(pageReviewPath(page.id), {
          state: { returnToPrevious: true, revision: { version } },
        });
      }}
    />
  );
}
