import { readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ComposioConnector,
  FakeComposioClient,
  PipedreamConnector,
  ThirdPartyConnectorEmulator,
} from "@autobots/adapters";
import { createApp } from "@autobots/api/app";
import { stopOnShutdownSignals } from "@autobots/core/node/shutdown-signals";
import { serve } from "@hono/node-server";

/**
 * The API with offline app connectors, for developing a client's connect flow with no vendor
 * account. One connector connects an app at once; the other answers with a sign-in address and
 * connects when the client next asks whether the sign-in finished. Apps with a mark among the
 * web tests' fixtures show it, served from this API's own address, so a client draws real artwork
 * without reaching another host. The caller sets the environment (database, port, runtime) and
 * has already migrated the database.
 */
const required = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const MARKS_DIR = fileURLToPath(
  new URL("../../../../apps/web/e2e/fixtures/app-marks", import.meta.url),
);
const MARKS_PATH = "/dev/app-marks/";
const MARK_TYPES: Record<string, string> = { ".svg": "image/svg+xml", ".png": "image/png" };
const marks = new Map(
  readdirSync(MARKS_DIR)
    .filter((file) => extname(file) in MARK_TYPES)
    .map((file) => [file, readFileSync(join(MARKS_DIR, file))]),
);
const localLogos = new Map(
  [...marks.keys()].map((file) => [
    basename(file, extname(file)),
    `${required("API_URL")}${MARKS_PATH}${file}`,
  ]),
);
// APP_MARK_BASE_URL names a host that answers `<base>/<slug>` with artwork, for the apps with no
// fixture. Unset, they show their letter and nothing outside this machine is asked.
const markBase = process.env.APP_MARK_BASE_URL?.trim().replace(/\/$/, "");
const logoFor = (slug: string) =>
  localLogos.get(slug) ?? (markBase ? `${markBase}/${slug}` : undefined);

const thirdParties = new ThirdPartyConnectorEmulator({ logoFor });
const transport = { fetch: thirdParties.fetch, resolveHostname: thirdParties.resolveHostname };
const handles = await createApp({
  databaseUrl: required("DATABASE_URL"),
  dataDir: required("DATA_DIR"),
  apiHost: required("API_HOST"),
  apiUrl: required("API_URL"),
  composio: new ComposioConnector({ client: new FakeComposioClient(undefined, { logoFor }) }),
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
  fetch: (request, env) => {
    const { pathname } = new URL(request.url);
    const file = pathname.startsWith(MARKS_PATH) ? pathname.slice(MARKS_PATH.length) : "";
    const mark = marks.get(file);
    if (!mark) return handles.app.fetch(request, env);
    return new Response(new Uint8Array(mark), {
      headers: { "content-type": MARK_TYPES[extname(file)] ?? "application/octet-stream" },
    });
  },
  hostname: required("API_HOST"),
  port: Number(required("API_PORT")),
});
stopOnShutdownSignals(async () => {
  server.close();
  await handles.stop();
  process.exit(0);
});
