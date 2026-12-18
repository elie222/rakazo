import { activeOrganizationForSpace } from "@rakazo/core/organizations";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Sources, Storage, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rpc, serverBase, serverRequest } from "../api/client.ts";

const EXPORTS = "app:/tmp/audit-exports";
const PAGE_SIZE = 50;
const dateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

async function auditScope(store: Store, spaceId: string) {
  const base = serverBase(store);
  const token = store.get(KEPT.token);
  const selected = store.get(KEPT.space);
  if (!token || !spaceId || (selected && selected !== spaceId))
    throw new Refusal("The selected Space changed.");
  const isCurrent = () =>
    serverBase(store) === base &&
    store.get(KEPT.token) === token &&
    store.get(KEPT.space) === selected;
  const list = await rpc(store, "organizations/list", undefined, { space: spaceId, base, token });
  const organization = activeOrganizationForSpace(list, spaceId);
  if (!organization || !isCurrent()) throw new Refusal("This organization is unavailable.");
  return { isCurrent, request: { space: organization.defaultSpaceId, base, token } };
}

function auditTitle(action: string) {
  const words = action.replace(/[._]+/g, " ");
  return words.slice(0, 1).toUpperCase() + words.slice(1);
}

export async function forgetAuditExports(storage: Storage): Promise<void> {
  await storage.fs.mkdir(EXPORTS);
  const files = await storage.fs.readdir(EXPORTS);
  await Promise.all(files.map((file) => storage.fs.rm(`${EXPORTS}/${file}`)));
}

export const organizationActivitySources: Pick<
  Sources,
  "organizationActivity" | "exportOrganizationActivity" | "discardActivityExport"
> = {
  organizationActivity: async ([spaceId, cursor], store) => {
    const { isCurrent, request } = await auditScope(store, spaceId);
    const page = await rpc(
      store,
      "audit/events",
      { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
      request,
    );
    if (!isCurrent()) throw new Refusal("The selected Space changed.");
    return {
      next: page.nextCursor ?? "",
      rows: page.events.map((event) => ({
        id: event.id,
        title: auditTitle(event.action),
        who:
          event.actorLabel ||
          (event.actorType === "bot" ? "Bot" : event.actorType === "system" ? "System" : "Member"),
        where: event.spaceName ?? "",
        target: event.targetLabel ?? "",
        when: dateFormat.format(new Date(event.createdAt)),
        outcome:
          event.outcome === "failure" ? "Failed" : event.outcome === "denied" ? "Denied" : "",
      })),
    };
  },
  exportOrganizationActivity: async ([spaceId], store, storage) => {
    let file = "";
    const { error } = await reply(async () => {
      const { isCurrent, request } = await auditScope(store, spaceId);
      const path = `${EXPORTS}/${crypto.randomUUID()}.jsonl`;
      await storage.fs.mkdir(EXPORTS);
      const response = await serverRequest(
        store,
        "/api/audit-events/export",
        { method: "GET", exactBodyTo: path },
        { ...request, timeout: 60_000 },
      );
      if (!response.ok || !response.exactBodyTo)
        throw new Refusal("Could not export the activity log.");
      if (!isCurrent()) {
        await bestEffort("remove an audit export after switching Spaces", storage.fs.rm(path));
        throw new Refusal("The selected Space changed.");
      }
      file = path;
    });
    return { file, error, spaceId };
  },
  discardActivityExport: ([file], _store, storage) =>
    reply(async () => {
      if (
        file.startsWith(`${EXPORTS}/`) &&
        /^[a-f0-9-]+\.jsonl$/.test(file.slice(EXPORTS.length + 1))
      )
        await storage.fs.rm(file);
    }),
};
