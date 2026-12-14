import type {
  Bot,
  MessageBlock,
  RakazoDesktopPointAskState,
  ThreadMessage,
} from "@rakazo/contracts";
import { BotAvatar } from "@rakazo/ui-web";
import { AppWindow } from "lucide-react";
import { use } from "react";
import { isLiveMessage } from "../../../lib/composer/pending-send";
import { PointPanelContext } from "./point-panel-context";
import { PointWorking } from "./point-working";

function PointMark({ blocks }: { blocks: readonly MessageBlock[] }) {
  const icons = use(PointPanelContext)?.icons;
  const app = blocks.find((block) => block.kind === "point_source")?.app;
  if (!app) return null;
  const icon = icons?.get(app);
  return icon ? (
    <img src={icon} alt={app} title={app} className="size-7 shrink-0 self-center" />
  ) : (
    <span
      role="img"
      aria-label={app}
      title={app}
      className="flex size-7 shrink-0 items-center justify-center self-center rounded-lg bg-muted text-muted-foreground"
    >
      <AppWindow className="size-4" />
    </span>
  );
}

function withoutCaptures<Block extends MessageBlock>(blocks: readonly Block[]) {
  const captures = new Set(
    blocks.flatMap((block) => (block.kind === "point_source" && block.imageArtifactId) || []),
  );
  return blocks.filter((block) => block.kind !== "image" || !captures.has(block.artifactId));
}

function inExchange(message: Pick<ThreadMessage, "id" | "seq">, since: number | null) {
  return since === null || isLiveMessage(message) || message.seq >= since;
}

export const pointPanelParts = {
  Mark: PointMark,
  Working: PointWorking,
  withoutCaptures,
  inExchange,
};

export function pointComposerProps(
  state: RakazoDesktopPointAskState,
  selected: Pick<Bot, "id"> | undefined,
  active: Pick<Bot, "id" | "avatarSet" | "color"> | undefined,
  inGroup: boolean,
) {
  const panel = state.phase === "panel";
  return {
    pickKeys: state.sources.map((pick) => pick.key).join(),
    point: panel ? ("panel" as const) : ("pill" as const),
    leading:
      !panel && active ? (
        <span className="point-avatar flex overflow-hidden rounded-full">
          <BotAvatar
            avatarSet={active.avatarSet}
            color={active.color}
            identity={active.id}
            size={26}
          />
        </span>
      ) : undefined,
    disabled: !panel && (state.phase !== "composing" || selected?.id !== state.botId || inGroup),
  };
}
