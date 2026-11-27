import { serve } from "@hono/node-server";
import {
  ComposioConnector,
  FakeComposioClient,
  PipedreamConnector,
  ThirdPartyConnectorEmulator,
} from "@rakazo/adapters";
import { createApp } from "@rakazo/api/app";
import { stopOnShutdownSignals } from "@rakazo/core/node/shutdown-signals";

/**
 * The API with offline app connectors, for developing a client's connect flow with no vendor
 * account. One connector connects an app at once; the other answers with a sign-in address and
 * connects when the client next asks whether the sign-in finished. The caller sets the
 * environment (database, port, runtime) and has already migrated the database.
 */
const required = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const thirdParties = new ThirdPartyConnectorEmulator();
const transport = { fetch: thirdParties.fetch, resolveHostname: thirdParties.resolveHostname };
const handles = await createApp({
  databaseUrl: required("DATABASE_URL"),
  dataDir: required("DATA_DIR"),
  apiHost: required("API_HOST"),
  apiUrl: required("API_URL"),
  composio: new ComposioConnector({ client: new FakeComposioClient() }),
  pipedream: new PipedreamConnector(
    {
      clientId: "fake-client-id",
      clientSecret: "fake-client-secret",
      projectId: "fake-project-id",
      environment: "development",
      identitySecret: required("ENCRYPTION_KEY"),
    },
    transport,
  ),
  remoteConnectors: transport,
});
const server = serve({
  fetch: handles.app.fetch,
  hostname: required("API_HOST"),
  port: Number(required("API_PORT")),
});
stopOnShutdownSignals(async () => {
  server.close();
  await handles.stop();
  process.exit(0);
});
