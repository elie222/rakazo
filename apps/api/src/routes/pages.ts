import { AI_CONSENT_REQUIRED } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { aiConsentStatus } from "../account/ai-consent.js";
import { installPageApp, removePageApp } from "../content/page-apps.js";
import { askFromPage } from "../content/page-ask.js";
import {
  addPageComment,
  getPageGrants,
  getPageImage,
  getPageReview,
  grantPage,
  listPageReviews,
  pageComments,
  readPageReview,
  resolvePageComment,
  revokePage,
  savePageReaderState,
} from "../content/page-collaboration.js";
import { followPageCollections, pageCollections } from "../content/page-collections.js";
import { drawPageMap } from "../content/page-map.js";
import { askPageRevision, getPageDraft, publishPageDraft } from "../content/page-revisions.js";
import { pageRoutineRevision, pageRoutineTarget } from "../content/page-routine-action.js";
import { followPageSource, pageSourceReader, storedPageBinding } from "../content/page-source.js";
import {
  getPage,
  listChatPagePins,
  listPages,
  pinPage,
  removePage,
  renamePage,
  setPageVisibility,
} from "../content/pages.js";
import { windowCounter } from "../http/window-counter.js";
import { manualRoutineInstructions } from "../routines/routines.js";
import type { RouterContext } from "./context.js";
import { HEARTBEAT, withHeartbeats } from "./shared.js";

/** Per viewer and page: enough to zoom around, too few to drain the map quota. */
const MAPS_PER_USER_PER_MINUTE = 30;

export function pagesRoutes(ctx: RouterContext) {
  const { deps, authed, codexCatalog } = ctx;
  const pageDeps = () => ({
    prisma: deps.prisma,
    secrets: deps.secrets,
    artifacts: deps.artifacts,
    webOrigin: deps.env.webOrigin,
    events: deps.events,
  });
  const maps = windowCounter(60_000);
  return {
    pageReviews: {
      list: authed.pageReviews.list.handler(({ context, input }) =>
        listPageReviews(deps.prisma, context.actor, input.cursor),
      ),
      get: authed.pageReviews.get.handler(({ context, input }) =>
        getPageReview(deps.prisma, context.actor, input),
      ),
      grants: authed.pageReviews.grants.handler(({ context, input }) =>
        getPageGrants(deps.prisma, context.actor, input.pageId),
      ),
      grant: authed.pageReviews.grant.handler(({ context, input }) =>
        grantPage(deps, context.actor, input),
      ),
      revoke: authed.pageReviews.revoke.handler(({ context, input }) =>
        revokePage(deps, context.actor, input),
      ),
      comments: authed.pageReviews.comments.handler(({ context, input }) =>
        pageComments(deps.prisma, context.actor, input),
      ),
      comment: authed.pageReviews.comment.handler(({ context, input }) =>
        addPageComment(deps, context.actor, input),
      ),
      resolve: authed.pageReviews.resolve.handler(({ context, input }) =>
        resolvePageComment(deps, context.actor, input),
      ),
      askRevision: authed.pageReviews.askRevision.handler(async ({ context, input }) => {
        if (!deps.pageRevisions)
          throw new ClientError("SERVICE_UNAVAILABLE", "Page revisions are unavailable");
        const consent = await aiConsentStatus(deps, context.actor, { pageId: input.pageId });
        if (consent.recipients.some((recipient) => !recipient.allowed))
          throw new ClientError("FORBIDDEN", AI_CONSENT_REQUIRED, "AI_CONSENT_REQUIRED");
        return askPageRevision({ ...deps, start: deps.pageRevisions.start }, context.actor, input);
      }),
      draft: authed.pageReviews.draft.handler(({ context, input }) =>
        getPageDraft(deps.prisma, context.actor, input),
      ),
      publish: authed.pageReviews.publish.handler(({ context, input }) =>
        publishPageDraft(deps, context.actor, input),
      ),
      saveState: authed.pageReviews.saveState.handler(({ context, input }) =>
        savePageReaderState(deps.prisma, context.actor, input.pageId, input.values),
      ),
      image: authed.pageReviews.image.handler(({ context, input }) =>
        getPageImage(deps, context.actor, input),
      ),
    },
    pageApps: {
      install: authed.pageApps.install.handler(({ context, input }) =>
        installPageApp(deps.prisma, deps.jobs, context.actor, input, context.sessionId),
      ),
      remove: authed.pageApps.remove.handler(({ context, input }) =>
        removePageApp(deps.prisma, context.actor, input.appId),
      ),
    },
    pages: {
      list: authed.pages.list.handler(({ context, input }) =>
        listPages(deps.prisma, context.actor, input),
      ),
      get: authed.pages.get.handler(({ context, input }) =>
        getPage(pageDeps(), context.actor, input),
      ),
      rename: authed.pages.rename.handler(({ context, input }) =>
        renamePage(deps.prisma, context.actor, input.pageId, input.title, deps.events),
      ),
      setVisibility: authed.pages.setVisibility.handler(({ context, input }) =>
        setPageVisibility(
          pageDeps(),
          context.actor,
          input,
          context.signal ?? new AbortController().signal,
        ),
      ),
      chatPins: authed.pages.chatPins.handler(({ context, input }) =>
        listChatPagePins(deps.prisma, context.actor, input),
      ),
      pin: authed.pages.pin.handler(({ context, input }) =>
        pinPage(
          deps.prisma,
          context.actor,
          input.pageId,
          input.pinned,
          deps.events,
          input.destination,
        ),
      ),
      remove: authed.pages.remove.handler(({ context, input }) =>
        removePage(pageDeps(), context.actor, input.pageId),
      ),
      routineAction: authed.pages.routineAction.handler(async ({ context, input }) => {
        const target = await pageRoutineTarget(deps.prisma, ctx.repos, context.actor, input);
        // The skills the prompt names are part of what the viewer confirms.
        const skills = await ctx.agentSkills.listWithContent(context.actor);
        const { routine, threadId } = target;
        const { prompt } = await manualRoutineInstructions(
          deps.prisma,
          context.actor,
          target,
          skills,
        );
        return { name: routine.name, revision: pageRoutineRevision(routine, threadId, prompt) };
      }),
      readSource: authed.pages.readSource.handler(({ context, input }) =>
        pageSourceReader(deps)(context.actor, input),
      ),
      followSource: authed.pages.followSource.handler(async function* ({ context, input }) {
        const frames = withHeartbeats(context, (signal) =>
          followPageSource(storedPageBinding(deps.prisma), context.actor, input, signal),
        );
        for await (const frame of frames) {
          yield frame === HEARTBEAT ? { type: "heartbeat" as const } : frame;
        }
      }),
      map: authed.pages.map.handler(async ({ context, input: { pageId, ...view } }) => {
        if (maps(`${context.actor.userId}:${pageId}`) > MAPS_PER_USER_PER_MINUTE)
          throw new ClientError("TOO_MANY_REQUESTS", "Too many map requests. Try again soon.");
        await readPageReview(deps.prisma, context.actor, pageId, async () => null);
        return drawPageMap(deps.mapSnapshots, view);
      }),
      readCollection: authed.pages.readCollection.handler(({ context, input }) =>
        pageCollections(deps).read(context.actor, input),
      ),
      writeCollection: authed.pages.writeCollection.handler(({ context, input }) =>
        pageCollections(deps).write(context.actor, input),
      ),
      followCollections: authed.pages.followCollections.handler(async function* ({
        context,
        input,
      }) {
        const frames = withHeartbeats(context, (signal) =>
          followPageCollections(deps, context.actor, input.pageId, signal),
        );
        for await (const frame of frames) {
          yield frame === HEARTBEAT ? { type: "heartbeat" as const } : frame;
        }
      }),
      ask: authed.pages.ask.handler(async function* ({ context, input }) {
        yield* askFromPage(
          { ...deps, codexCatalog },
          context.actor,
          input,
          context.signal,
          context.stillAuthorized,
        );
      }),
    },
  };
}
