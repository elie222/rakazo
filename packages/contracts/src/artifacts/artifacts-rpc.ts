import { eventIterator, oc } from "@orpc/contract";
import * as z from "zod";
import { hasNoNulByte, Id, IsoDate, NO_NUL_MESSAGE } from "../ids.js";
import { botId } from "../rpc/inputs.js";
import {
  ARTIFACT_DESCRIPTION_MAX_LENGTH,
  ARTIFACT_NAME_MAX_LENGTH,
  ARTIFACT_REMOVE_MANY_MAX,
} from "../threads/attachments.js";
import { threadTarget } from "../threads/thread-send.js";
import { ArtifactSchema, ArtifactWithContentSchema } from "./artifacts.js";
import {
  BoardSchema,
  CommentTicketInput,
  CreateTicketInput,
  GetTicketInput,
  ListTicketsInput,
  ListTicketsOutput,
  MoveTicketInput,
  RenameBoardInput,
  TicketCommentSchema,
  TicketSchema,
  UpdateTicketInput,
} from "./board.js";
import {
  CalendarEntrySchema,
  CalendarRangeInput,
  CreateCalendarEntryInput,
  DeleteCalendarEntryInput,
  UpdateCalendarEntryInput,
} from "./calendar.js";
import {
  ArchiveCollectionRecordInput,
  CollectionRecordActivitySchema,
  CollectionRecordRelationLinkSchema,
  CollectionRecordSchema,
  CollectionSchema,
  CreateCollectionInput,
  ListCollectionRecordsInput,
  SaveCollectionRecordInput,
  UpdateCollectionInput,
} from "./collections.js";
import { ImageMarksSchema } from "./image-markup.js";
import {
  CreateMailLabelInput,
  DeleteMailLabelInput,
  GetMailThreadInput,
  ListMailThreadsInput,
  ListMailThreadsOutput,
  MailLabelSchema,
  MailMailboxSchema,
  MailThreadDetailSchema,
  SendMailInput,
  SendMailOutput,
  SetMailThreadLabelsInput,
  SetMailThreadStateInput,
} from "./mail.js";
import {
  PageAskEventSchema,
  PageAskInputSchema,
  PageRoutineActionInput,
  PageRoutineActionPreview,
} from "./page-abilities.js";
import { PageAppInstallInputSchema, PageAppInstallSchema } from "./page-apps.js";
import {
  PageAccessInput,
  PageCommentBody,
  PageCommentSchema,
  PageGrantSchema,
  PageReviewSchema,
  PageSection,
  PageSectionOccurrence,
  PageVersionNumber,
} from "./page-collaboration.js";
import {
  PageCollectionReadSchema,
  PageCollectionsTickSchema,
  PageCollectionWriteSchema,
  ReadPageCollectionInputSchema,
  WritePageCollectionInputSchema,
} from "./page-collections.js";
import {
  PageSourceReadInputSchema,
  PageSourceReadSchema,
  PageSourceTickSchema,
} from "./page-live.js";
import { PageStateSchema } from "./page-reader-state.js";
import {
  PAGE_LIST_MAX_LIMIT,
  PageAccessLevelSchema,
  PageDetailSchema,
  PageImageSourceSchema,
  PageImagesSchema,
  PageSummarySchema,
  PageTitleSchema,
  PageVisibilitySchema,
} from "./pages.js";
import { SidebarPinSchema, SidebarPinTargetInput } from "./sidebar-pins.js";

export const artifactsRpc = {
  boards: {
    list: oc.output(z.array(BoardSchema)),
    get: oc.output(BoardSchema),
    rename: oc.input(RenameBoardInput).output(BoardSchema),
  },
  tickets: {
    list: oc.input(ListTicketsInput).output(ListTicketsOutput),
    get: oc.input(GetTicketInput).output(TicketSchema),
    create: oc.input(CreateTicketInput).output(TicketSchema),
    update: oc.input(UpdateTicketInput).output(TicketSchema),
    move: oc.input(MoveTicketInput).output(TicketSchema),
    comment: oc.input(CommentTicketInput).output(TicketCommentSchema),
    comments: oc.input(z.object({ ticketId: Id })).output(z.array(TicketCommentSchema)),
  },
  artifacts: {
    list: oc.input(botId).output(z.array(ArtifactSchema)),
    listSpace: oc
      .input(
        z.object({
          botId: Id.optional(),
          /** Only files bots attached, leaving out uploads. */
          madeByBots: z.boolean().optional(),
          cursor: z.string().optional(),
          limit: z.number().int().min(1).max(60).optional(),
        }),
      )
      .output(
        z.object({
          items: z.array(ArtifactSchema.extend({ versionCount: z.number().int() })),
          nextCursor: z.string().nullable(),
        }),
      ),
    listVersions: oc.input(z.object({ familyId: Id })).output(z.array(ArtifactSchema)),
    create: oc
      .input(
        threadTarget.and(
          z.object({
            name: z
              .string()
              .min(1)
              .max(ARTIFACT_NAME_MAX_LENGTH)
              .refine((name) => name.trim().length > 0),
            description: z.string().max(ARTIFACT_DESCRIPTION_MAX_LENGTH).optional(),
            mimeType: z.string().min(1),
            contentBase64: z.string().min(1),
            /** Unique per upload; a retry with the same nonce returns the artifact it created. */
            clientNonce: z.string().min(1).max(200).refine(hasNoNulByte, NO_NUL_MESSAGE).optional(),
            /** The chat the client shows; refused when the bot's chat for this person moved. */
            expectedThreadId: Id.optional(),
          }),
        ),
      )
      .output(ArtifactSchema),
    get: oc.input(threadTarget.and(z.object({ artifactId: Id }))).output(ArtifactWithContentSchema),
    getById: oc.input(z.object({ artifactId: Id })).output(ArtifactWithContentSchema),
    /** A copy of a chat picture with these marks drawn on it, kept beside the original. */
    markUp: oc
      .input(
        threadTarget.and(
          z.object({
            artifactId: Id,
            marks: ImageMarksSchema,
            clientNonce: z.string().min(1).max(200).refine(hasNoNulByte, NO_NUL_MESSAGE),
            /** The chat the client shows; refused when the bot's chat for this person moved. */
            expectedThreadId: Id.optional(),
          }),
        ),
      )
      .output(ArtifactSchema),
    remove: oc.input(z.object({ artifactId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Deletes all versions of editable files. Only visible read-only files are reported. */
    removeMany: oc
      .input(z.object({ artifactIds: z.array(Id).min(1).max(ARTIFACT_REMOVE_MANY_MAX) }))
      .output(z.object({ readOnlyIds: z.array(Id) })),
  },
  /** Review pages the caller owns or has been granted access to. */
  pageReviews: {
    list: oc.input(z.strictObject({ cursor: Id.optional() })).output(
      z.strictObject({
        items: z.array(z.strictObject({ id: Id, title: z.string() })),
        nextCursor: Id.nullable(),
      }),
    ),
    get: oc
      .input(PageAccessInput.extend({ version: PageVersionNumber.optional() }))
      .output(PageReviewSchema),
    grants: oc.input(PageAccessInput).output(z.array(PageGrantSchema)),
    /** Adding someone again changes their access; without `access` it stays as it was. */
    grant: oc
      .input(
        PageAccessInput.extend({
          email: z.email().max(254),
          access: PageAccessLevelSchema.optional(),
        }),
      )
      .output(PageGrantSchema),
    revoke: oc
      .input(PageAccessInput.extend({ grantId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    comments: oc
      .input(PageAccessInput.extend({ cursor: Id.optional() }))
      .output(z.strictObject({ items: z.array(PageCommentSchema), nextCursor: Id.nullable() })),
    comment: oc
      .input(
        PageAccessInput.extend({
          submissionId: z.uuid(),
          version: PageVersionNumber,
          section: PageSection,
          sectionOccurrence: PageSectionOccurrence.optional(),
          body: PageCommentBody,
        }),
      )
      .output(z.object({ id: Id })),
    resolve: oc
      .input(PageAccessInput.extend({ commentId: Id, resolved: z.boolean() }))
      .output(z.object({ ok: z.literal(true) })),
    askRevision: oc
      .input(PageAccessInput.extend({ commentId: Id, retryOf: Id.optional() }))
      .output(z.object({ ok: z.literal(true) })),
    draft: oc
      .input(PageAccessInput.extend({ requestId: Id }))
      .output(z.object({ code: z.string(), images: PageImagesSchema })),
    image: oc
      .input(PageAccessInput.extend({ version: PageVersionNumber, imageId: Id }))
      .output(PageImageSourceSchema),
    publish: oc
      .input(PageAccessInput.extend({ requestId: Id }))
      .output(z.object({ version: PageVersionNumber })),
    saveState: oc
      .input(PageAccessInput.extend({ values: PageStateSchema }))
      .output(z.object({ ok: z.literal(true) })),
  },
  /** Pages bots built for the caller in this Space. */
  pages: {
    /** Pinned first, then most recently updated. */
    list: oc
      .input(
        z.strictObject({
          botId: Id.optional(),
          groupId: Id.optional(),
          cursor: z.string().max(500).optional(),
          limit: z.number().int().min(1).max(PAGE_LIST_MAX_LIMIT).optional(),
          /** Titles containing this text, for the command palette. */
          query: z.string().trim().min(1).max(200).optional(),
        }),
      )
      .output(
        z.strictObject({ items: z.array(PageSummarySchema), nextCursor: z.string().nullable() }),
      ),
    /** `link` also reads the page's share link, which only the share controls need. */
    get: oc
      .input(
        z.strictObject({
          pageId: Id,
          version: z.number().int().positive().optional(),
          link: z.boolean().optional(),
        }),
      )
      .output(PageDetailSchema),
    /** Earlier saved versions, newest first; owner only. */
    versions: oc.input(z.strictObject({ pageId: Id, before: PageVersionNumber.optional() })).output(
      z.strictObject({
        items: z.array(
          z.strictObject({ version: PageVersionNumber, title: z.string(), createdAt: IsoDate }),
        ),
        nextCursor: PageVersionNumber.nullable(),
      }),
    ),
    /** Saves an earlier version again as the newest one; `savedAt` is when it was first saved. */
    restoreVersion: oc
      .input(z.strictObject({ pageId: Id, version: PageVersionNumber }))
      .output(z.strictObject({ version: PageVersionNumber, savedAt: IsoDate })),
    rename: oc
      .input(z.strictObject({ pageId: Id, title: PageTitleSchema }))
      .output(PageSummarySchema),
    /**
     * Turning the link on returns the page's live link, or a new one when it has none it can
     * read; turning it off breaks the old link, so the next turn-on issues a new one.
     */
    setVisibility: oc
      .input(
        z.strictObject({
          pageId: Id,
          visibility: PageVisibilitySchema,
          /** With `people`: also everyone in the page's Space, who may view or edit. */
          spaceAccess: PageAccessLevelSchema.optional(),
        }),
      )
      .output(
        z.strictObject({ visibility: PageVisibilitySchema, shareUrl: z.string().nullable() }),
      ),
    chatPins: oc
      .input(z.strictObject({ botId: Id.optional(), groupId: Id.optional() }))
      .output(z.array(PageSummarySchema.pick({ id: true, title: true }))),
    pin: oc
      .input(
        z.strictObject({
          pageId: Id,
          pinned: z.boolean(),
          destination: z.enum(["chat", "sidebar"]).optional(),
        }),
      )
      .output(PageSummarySchema),
    remove: oc.input(z.strictObject({ pageId: Id })).output(z.object({ ok: z.literal(true) })),
    /** A page's question to its bot, sent in the page's chat; ends with the bot's answer. */
    ask: oc
      .input(PageAskInputSchema.extend({ pageId: Id }))
      .output(eventIterator(PageAskEventSchema)),
    /** Read the current routine name and revision before offering confirmation. */
    routineAction: oc.input(PageRoutineActionInput).output(PageRoutineActionPreview),
    /**
     * One live reading of a source the page declares, run with the caller's own connected apps.
     * The tool and arguments come from the stored page, never from the request.
     */
    readSource: oc.input(PageSourceReadInputSchema).output(PageSourceReadSchema),
    /**
     * While open, a content-free `tick` to the caller alone at the interval the source declares,
     * and only while the caller may still read the page. The host reads the source again on each.
     */
    followSource: oc.input(PageSourceReadInputSchema).output(eventIterator(PageSourceTickSchema)),
    /**
     * A batch of the records of a list the page declares, for anyone the page is shared with. The
     * list and its fields come from the stored page, never from the request.
     */
    readCollection: oc.input(ReadPageCollectionInputSchema).output(PageCollectionReadSchema),
    /** One change to a record, where the page and the caller's access to it both allow it. */
    writeCollection: oc.input(WritePageCollectionInputSchema).output(PageCollectionWriteSchema),
    /** While open, a content-free `tick` whenever a list in the page's Space may have changed. */
    followCollections: oc
      .input(z.strictObject({ pageId: Id }))
      .output(eventIterator(PageCollectionsTickSchema)),
  },
  /** The caller's own pages installed as apps on their devices. */
  pageApps: {
    /** Issues the app's token, which the response carries once. */
    install: oc.input(PageAppInstallInputSchema).output(PageAppInstallSchema),
    remove: oc.input(z.strictObject({ appId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  /** Pinned pages and collections in the caller's sidebar for this Space. */
  pins: {
    list: oc
      .input(z.object({ includeCollections: z.boolean().optional() }).optional())
      .output(z.array(SidebarPinSchema)),
    pin: oc.input(SidebarPinTargetInput).output(SidebarPinSchema),
    unpin: oc.input(SidebarPinTargetInput).output(z.object({ ok: z.literal(true) })),
    reorder: oc
      .input(z.strictObject({ pinIds: z.array(Id).min(1).max(200) }))
      .output(z.array(SidebarPinSchema)),
  },
  /** Structured collections and records in the caller's Space. */
  collections: {
    list: oc
      .input(z.object({ includeArchived: z.boolean().optional() }).optional())
      .output(z.array(CollectionSchema)),
    get: oc.input(z.object({ collectionId: Id })).output(CollectionSchema),
    create: oc.input(CreateCollectionInput).output(CollectionSchema),
    update: oc.input(UpdateCollectionInput).output(CollectionSchema),
    archive: oc
      .input(z.object({ collectionId: Id, archived: z.boolean().optional() }))
      .output(CollectionSchema),
    records: {
      list: oc.input(ListCollectionRecordsInput).output(z.array(CollectionRecordSchema)),
      save: oc.input(SaveCollectionRecordInput).output(CollectionRecordSchema),
      archive: oc.input(ArchiveCollectionRecordInput).output(CollectionRecordSchema),
      relations: oc
        .input(z.object({ collectionId: Id, recordId: Id }))
        .output(z.array(CollectionRecordRelationLinkSchema)),
      activities: oc
        .input(z.object({ collectionId: Id, recordId: Id }))
        .output(z.array(CollectionRecordActivitySchema)),
    },
  },
  /** Unified workspace calendar projecting dated records, routines, and meetings. */
  calendar: {
    range: oc.input(CalendarRangeInput).output(z.array(CalendarEntrySchema)),
    createEntry: oc.input(CreateCalendarEntryInput).output(CalendarEntrySchema),
    updateEntry: oc.input(UpdateCalendarEntryInput).output(CalendarEntrySchema),
    deleteEntry: oc.input(DeleteCalendarEntryInput).output(z.object({ ok: z.literal(true) })),
  },
  /** Unified workspace mail backed by provider-neutral MailProvider adapters. */
  mail: {
    mailboxes: oc.output(z.array(MailMailboxSchema)),
    threads: oc.input(ListMailThreadsInput).output(ListMailThreadsOutput),
    thread: oc.input(GetMailThreadInput).output(MailThreadDetailSchema),
    setThreadState: oc
      .input(SetMailThreadStateInput)
      .output(z.object({ threadId: Id, updated: z.number().int().nonnegative() })),
    send: oc.input(SendMailInput).output(SendMailOutput),
    labels: {
      list: oc.input(z.object({ mailboxId: Id })).output(z.array(MailLabelSchema)),
      create: oc.input(CreateMailLabelInput).output(MailLabelSchema),
      delete: oc.input(DeleteMailLabelInput).output(z.object({ ok: z.literal(true) })),
      setOnThread: oc.input(SetMailThreadLabelsInput).output(z.array(MailLabelSchema)),
    },
  },
};
