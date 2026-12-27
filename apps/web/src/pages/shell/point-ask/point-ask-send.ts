import { t } from "@lingui/core/macro";
import type {
  Bot,
  PointSourceInput,
  RakazoDesktopPointAsk,
  RakazoDesktopPointAskState,
} from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { uploadArtifactFile } from "../../../lib/pages/artifact-open";
import { decodeArtifactBase64 } from "../../../lib/pages/artifact-open";

type PointFeed = {
  bridge: Pick<RakazoDesktopPointAsk, "sent" | "state" | "onState">;
  latest: { current: RakazoDesktopPointAskState };
  initial: RakazoDesktopPointAskState;
};

export function pointStateFeed(
  { bridge, latest, initial }: PointFeed,
  setState: (state: RakazoDesktopPointAskState) => void,
) {
  let live = true;
  let request = 0;
  function receive(next: RakazoDesktopPointAskState) {
    if (!live || next.session < latest.current.session) return;
    request++;
    latest.current = next;
    setState(next);
  }
  const read = () => {
    const id = ++request;
    const before = latest.current;
    void bridge.state().then((now) => {
      if (now && id === request && before === latest.current) receive(now);
    });
  };
  const off = bridge.onState(receive);
  document.addEventListener("visibilitychange", read);
  window.addEventListener("focus", read);
  read();
  return () => {
    live = false;
    latest.current = initial;
    off();
    document.removeEventListener("visibilitychange", read);
    window.removeEventListener("focus", read);
  };
}

type PointSendOwner = PointFeed & {
  validOwner: { current: boolean };
  activeBotId: string | undefined;
  ownChat: boolean;
  sharedPointAskGrant?: string;
  setSince: (since: { botId: string | null; seq: number } | null) => void;
  setIcons: (next: (known: ReadonlyMap<string, string>) => ReadonlyMap<string, string>) => void;
};

export function pointSendStart(picked: RakazoDesktopPointAskState, owner: PointSendOwner) {
  if (picked.phase !== "composing" && !picked.sources.length)
    return picked.phase === "panel" && null;
  const isCurrent = () => {
    const next = owner.latest.current;
    return (
      owner.validOwner.current &&
      next.phase === picked.phase &&
      next.session === picked.session &&
      next.botId === picked.botId &&
      next.sources.length === picked.sources.length &&
      next.sources.every(({ key }, i) => key === picked.sources[i]?.key)
    );
  };
  return {
    picks: picked.sources.length > 0,
    sharedPointAskGrant: owner.sharedPointAskGrant,
    current: (
      botId: string | undefined,
      threadId: string | undefined,
      chats: readonly Pick<Bot, "id" | "archivedAt" | "threadId">[],
    ) =>
      isCurrent() &&
      botId === picked.botId &&
      Boolean(threadId) &&
      chats.some((bot) => bot.id === botId && !bot.archivedAt && bot.threadId === threadId),
    refusal: (current: boolean, attachmentRoom: number) =>
      pointSendRefusal(picked, {
        ownChat: owner.ownChat || Boolean(owner.sharedPointAskGrant),
        current,
        attachmentRoom,
      }),
    input: (
      botId: string,
      threadId: string,
      spaceId: string | null,
      current: () => boolean,
      artifacts: Parameters<typeof pointSendInput>[5],
    ) =>
      pointSendInput(
        picked,
        botId,
        threadId,
        spaceId,
        current,
        artifacts,
        owner.sharedPointAskGrant,
      ),
    sent: (seq: number | undefined) => {
      if (owner.latest.current.session !== picked.session) return;
      owner.latest.current = owner.initial;
      const more = picked.phase === "panel";
      if (!more)
        owner.setSince(
          seq === undefined ? null : { botId: picked.botId ?? owner.activeBotId ?? null, seq },
        );
      owner.setIcons(
        (known) =>
          new Map([
            ...(more ? known : []),
            ...picked.sources.flatMap(({ source, icon }): [string, string][] =>
              icon ? [[source.app, icon]] : [],
            ),
          ]),
      );
      void owner.bridge.sent(picked.session);
    },
  };
}

function pointSendRefusal(
  picked: RakazoDesktopPointAskState,
  send: { ownChat: boolean; current: boolean; attachmentRoom: number },
) {
  if (picked.sources.length && !send.ownChat)
    return t`Things picked on screen can only be sent to your own chat with a bot.`;
  if (!send.current) return t`Things picked on screen can only be sent to one bot.`;
  const crops = picked.sources.filter((pick) => pick.crop).length;
  if (crops && crops > send.attachmentRoom)
    return t`Too many attachments. Remove one and try again.`;
  return null;
}

export async function pointSendInput(
  picked: RakazoDesktopPointAskState,
  botId: string,
  expectedThreadId: string,
  spaceId: string | null,
  current: () => boolean,
  artifacts: {
    upload: typeof uploadArtifactFile;
    remove: (input: { artifactId: string }) => Promise<unknown>;
  },
  sharedPointAskGrant?: string,
) {
  const sources: PointSourceInput[] = [];
  const created: string[] = [];
  const drop = (): undefined => {
    for (const artifactId of created)
      void bestEffort("point.crop.remove", artifacts.remove({ artifactId }));
  };
  for (const { key, source, crop } of picked.sources) {
    if (!crop) {
      sources.push(source);
      continue;
    }
    const bytes = decodeArtifactBase64(crop.slice("data:image/png;base64,".length));
    const artifact = await artifacts
      .upload(
        { botId },
        new Blob([bytes], { type: "image/png" }),
        {
          name: "screen-region.png",
          mimeType: "image/png",
          pointSource: "1",
          sharedPointAskGrant,
          expectedThreadId,
          clientNonce: `point:${expectedThreadId}:${picked.session}:${key}`,
        },
        spaceId,
      )
      .catch((error: unknown) => {
        drop();
        throw error;
      });
    if (!artifact.replayed) created.push(artifact.id);
    sources.push({ ...source, imageArtifactId: artifact.id });
    if (!current()) return drop();
  }
  return current() ? sources : drop();
}
