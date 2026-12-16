import type { InferRouterInitialContext } from "@orpc/server";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { Actor, Bot } from "@rakazo/contracts";
import { withModelRoles } from "../../../packages/adapters/src/models/model-roles.test-support.js";
import type { RouterDeps } from "./router.js";
import {
  createRouter as createRouterWith,
  enqueueBotIntroRun as enqueueBotIntroRunWith,
} from "./router.js";
import { handleRpcError } from "./rpc-errors.js";

export {
  mainRole,
  withModelRoles,
} from "../../../packages/adapters/src/models/model-roles.test-support.js";

/** Mocked clients without a Space table have unpaused, unrestricted Spaces. */
function withUnpausedSpaces(prisma: RouterDeps["prisma"]) {
  const client = prisma as unknown as {
    space?: { findUnique?: unknown; findUniqueOrThrow?: unknown };
  } | null;
  if (!client || typeof client !== "object") return;
  client.space ??= {};
  client.space.findUnique ??= async () => null;
  client.space.findUniqueOrThrow ??= async () => ({
    organization: {
      allowPersonalModels: true,
      allowNeverAsk: true,
      allowPermanentApprovals: true,
      allowPersonalMcp: true,
      allowCustomApis: true,
      allowPersonalPlugins: true,
      allowGuests: true,
    },
  });
}

const withRoleDeps = (deps: RouterDeps) => {
  withModelRoles(deps.prisma);
  withUnpausedSpaces(deps.prisma);
  // `me` reads what the file store can take; a test that never touches files gives it none.
  deps.artifacts ??= {} as RouterDeps["artifacts"];
  return deps;
};
export const createRouter = (deps: RouterDeps) => createRouterWith(withRoleDeps(deps));
/** A handler that answers errors as the app does, so a domain error keeps its own status. */
export const appHandler = (deps: RouterDeps) =>
  new RPCHandler(createRouter(deps), {
    clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
  });
export const enqueueBotIntroRun = (deps: RouterDeps, ...rest: [Actor, Bot]) =>
  enqueueBotIntroRunWith(withRoleDeps(deps), ...rest);

export type RouterHandler = RPCHandler<InferRouterInitialContext<ReturnType<typeof createRouter>>>;

// Every path these tests call is routed, so a missing response is a broken test.
export async function handle(handler: RouterHandler, ...args: Parameters<RouterHandler["handle"]>) {
  const { response } = await handler.handle(...args);
  if (!response) throw new Error("no response");
  return response;
}
