import { lazyComponent } from "../../lib/platform/preload-recovery";

export const CreateOrganizationDialog = lazyComponent(() =>
  import("../../components/spaces/CreateOrganizationDialog").then(
    (m) => m.CreateOrganizationDialog,
  ),
);
export const InviteDialog = lazyComponent(() =>
  import("../../components/spaces/InviteDialog").then((m) => m.InviteDialog),
);
