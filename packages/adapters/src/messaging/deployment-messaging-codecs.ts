import { linqDeploymentCodec } from "../providers/messaging/linq/linq-messaging.js";
import type { DeploymentMessagingProviderCodec } from "./deployment-messaging-settings.js";

/** Deployment-owned messaging providers configurable via encrypted IntegrationProviderConfig rows. */
export const deploymentMessagingCodecs: readonly DeploymentMessagingProviderCodec[] = [
  linqDeploymentCodec,
];
