import { getBotComputerSize, saveBotComputerSize } from "../computers/local-computer-size.js";
import type { RouterContext } from "./context.js";

export function computerLocalSizeRoutes({ deps, authed }: RouterContext) {
  return {
    get: authed.computer.localSize.get.handler(({ context, input }) =>
      getBotComputerSize(deps, context.actor, input.botId),
    ),
    set: authed.computer.localSize.set.handler(({ context, input }) =>
      saveBotComputerSize(deps, context.actor, input),
    ),
  };
}
