import { bestEffort } from "@rakazo/logging/best-effort";
import type { Sources, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rpc, serverRequest } from "../api/client.ts";
import { chatSendScope, releaseComposerFiles } from "./attachments.ts";
import { openThread } from "./thread-store.ts";

export const pointSources: Pick<Sources, "pointSettings" | "configurePoint" | "pickScreenRegion"> =
  {
    pointSettings: (_args, _store, _storage, native) => {
      const off = { shortcut: "", menu: false, screen: false, unavailable: false, ticket: "" };
      if (!native?.available) return off;
      native.watch("point-ask");
      const state = native.call({ op: "point-status" });
      return {
        shortcut: typeof state.shortcut === "string" ? state.shortcut : "",
        menu: state.menu === true,
        screen: state.screen === true,
        unavailable: state.unavailable === true,
        ticket: typeof state.ticket === "string" ? state.ticket : "",
      };
    },
    configurePoint: ([shortcut, menu, open], store, _storage, native) =>
      reply(async () => {
        if (!native?.available || !store.get(KEPT.token)) throw new Refusal("Sign in on this Mac.");
        const result = await native.later({ op: "point-configure", shortcut, menu, open });
        if (!result.saved)
          throw new Refusal(
            open
              ? "Couldn’t open System Settings."
              : "That shortcut is unavailable. Choose another.",
          );
      }),
    pickScreenRegion: async ([id, threadId, ticket], store, storage, native) => {
      let path = "";
      const { error } = await reply(async () => {
        const scope = chatSendScope(store);
        const thread = openThread("bot", id);
        if (
          !native?.available ||
          !scope.token ||
          !threadId ||
          thread.snapshot?.threadId !== threadId
        )
          throw new Refusal("Open a private bot chat first.");
        const picked = await native.later({ op: "point-pick", ticket });
        if (picked.cancelled) return;
        if (
          typeof picked.path !== "string" ||
          !/^app:\/cache\/files\/composer-[a-f0-9-]{36}\/screen-region\.png$/.test(picked.path)
        )
          throw new Refusal("Check Screen Recording access in System Settings.");
        if (
          !scope.signedIn() ||
          scope.space !== store.get(KEPT.space) ||
          thread !== openThread("bot", id) ||
          thread.snapshot?.threadId !== threadId
        ) {
          await releaseComposerFiles(storage, [picked.path]);
          return;
        }
        path = picked.path;
        thread.pointSelection = { path, threadId, space: scope.space };
      });
      return { path, error };
    },
  };

/** This endpoint rechecks the private conversation and thread while saving the crop. */
export async function uploadSelection(
  store: Store,
  kind: string,
  botId: string,
  expectedThreadId: string,
  path: string,
  scope: ReturnType<typeof chatSendScope>,
) {
  const thread = openThread(kind, botId);
  const selection = thread.pointSelection;
  const current = () =>
    scope.signedIn() &&
    scope.space === store.get(KEPT.space) &&
    thread === openThread(kind, botId) &&
    thread.snapshot?.threadId === expectedThreadId &&
    thread.pointSelection === selection;
  if (
    kind !== "bot" ||
    !selection ||
    selection.path !== path ||
    selection.threadId !== expectedThreadId ||
    selection.space !== scope.space ||
    !current()
  )
    throw new Refusal("Select the screen region again in your private bot chat.");
  const query = new URLSearchParams({
    botId,
    expectedThreadId,
    pointSource: "1",
    mimeType: "image/png",
    clientNonce: `point:${expectedThreadId}:${path.split("/").at(-2)}`,
  });
  const result = await serverRequest(
    store,
    `/api/artifacts?${query}`,
    { method: "POST", exactBodyFrom: path, redirect: "error", credentials: "omit" },
    {
      ...scope,
      timeout: 60000,
      headers: {
        "content-type": "application/octet-stream",
        "x-rakazo-file-name": "screen-region.png",
      },
    },
  );
  if (!result.ok)
    throw new Refusal("Couldn’t attach the selection. Check that this chat is still private.");
  const artifact = (await result.json()) as { id: string; replayed?: boolean };
  if (!current()) {
    if (!artifact.replayed)
      await bestEffort(
        "remove stale screen selection",
        rpc(store, "artifacts/remove", { artifactId: artifact.id }, scope),
      );
    throw new Refusal("The conversation changed. Select the region again.");
  }
  return {
    role: "region" as const,
    app: "Mac",
    label: "Screen selection",
    imageArtifactId: artifact.id,
  };
}
