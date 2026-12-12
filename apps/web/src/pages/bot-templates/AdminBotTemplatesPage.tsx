import { useLingui } from "@lingui/react/macro";
import { AdminReviewPage } from "../plugins/AdminPluginsPage";
import { SharedBotsPanel } from "./SharedBotsPanel";

/** Bots people on this server shared as templates; an approved one is listed for everyone. */
export function AdminBotTemplatesPage() {
  const { t } = useLingui();
  return (
    <AdminReviewPage title={t`Shared bots`} back="/admin">
      <SharedBotsPanel />
    </AdminReviewPage>
  );
}
