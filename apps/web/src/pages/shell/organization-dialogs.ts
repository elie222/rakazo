import { lazyOverlay } from "../../components/ErrorBoundary";

export const CreateOrganizationDialog = lazyOverlay(() =>
  import("../../components/spaces/CreateOrganizationDialog").then(
    (m) => m.CreateOrganizationDialog,
  ),
);
export const InviteDialog = lazyOverlay(() =>
  import("../../components/spaces/InviteDialog").then((m) => m.InviteDialog),
);
