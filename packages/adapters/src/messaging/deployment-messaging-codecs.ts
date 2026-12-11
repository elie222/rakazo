import { linqDeploymentCodec } from "../providers/messaging/linq/linq-messaging.js";
import { linqWhatsappDeploymentCodec } from "../providers/messaging/linq-whatsapp/linq-whatsapp-messaging.js";
import type { DeploymentMessagingProviderCodec } from "./deployment-messaging-settings.js";

/** All deployment-configurable messaging provider codecs stored in `integration_provider_configs`. */
export const deploymentMessagingCodecs: readonly DeploymentMessagingProviderCodec[] = [
  linqDeploymentCodec as unknown as DeploymentMessagingProviderCodec,
  linqWhatsappDeploymentCodec as unknown as DeploymentMessagingProviderCodec,
];
