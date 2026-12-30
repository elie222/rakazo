import path from "node:path";
import type { ComputerFile, MediaSourceImage } from "@rakazo/adapter-kit";
import {
  isSandboxProviderOutage,
  SandboxFileTooLargeError,
  SandboxProviderAccountError,
  SecretStoreUnavailableError,
} from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  isAttachmentImageMimeType,
  ProductItemSchema,
  ProductsInputSchema,
} from "@rakazo/contracts";
import {
  attachmentComputerPath,
  BACKGROUND_HELPER_TRIGGER,
  cloudAgentHttpsUrl,
  containsSecret,
  flatProductText,
  formatFileSize,
  inferAttachmentMimeType,
  isBackgroundRunTrigger,
  messageBlockForArtifact,
  productPhotoUrl,
  productTextLines,
  redactSecrets,
  selectableMessageText,
  stripDirectionalControls,
} from "@rakazo/core";
import { messageReplyPreview } from "@rakazo/core/message-quote";
import type { Artifact, Prisma } from "@rakazo/db";
import { loadRunSourceAttachmentMessages, storedMessageBlocks } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import {
  resolveDuplicateEffectGate,
  uncertainEffectResult,
} from "../../approvals/approval-effect.js";
import {
  outsideWorkspaceHome,
  resolveBotWorkspacePath,
  teamBotWorkspaceDirectory,
} from "../../computers/screens/computer-support.js";
import { MAX_INPUT_PIXELS } from "../../media/image-markup.js";
import { GENERATED_IMAGE_MIME_TYPES } from "../../media/media-generation-provider.js";
import {
  generateMediaFromTool,
  IMAGE_EDITS_UNAVAILABLE,
  MEDIA_JOB_KIND,
  MEDIA_UNAVAILABLE,
  VIDEO_JOB_UNAVAILABLE,
} from "../../media/media-generation-tools.js";
import type { MediaSource, ResolvedMediaSource } from "../../media/media-sources.js";
import {
  mediaRecipientDeclined,
  mediaVideoProviderForSource,
  readMediaJobSource,
} from "../../media/media-sources.js";
import { hostedMediaBilling } from "../../media/media-usage.js";
import { MEDIA_REFUSALS } from "../../media/media-usage.prompt.js";
import { mediaDelivery, scheduleMediaPoll } from "../../media/media-video-poll.js";
import { attachWorkspaceFileToThread } from "../../storage/thread-artifacts.js";
import type { RunWorkspace } from "../../tools/workspace-file-tools.js";
import {
  listFilesFromTool,
  readFileFromTool,
  renderPlotFromTool,
} from "../../tools/workspace-file-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import { conversationGroupId } from "../assembly/run-context.js";
import {
  persistMessageInTransaction,
  publishMessage,
  publishOrReplaceRunBlock,
  runLeaseFor,
} from "../assembly/run-messages.js";
import { textContentArg } from "../turn/tool-text.js";
import { listStoppedRunFiles, readStoppedRunFile } from "./run-stopped-file.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import { captureBotScreen, recordComputerAction } from "./run-tools-computer.js";
import { attachFileNotFoundError, attachFileOutsideHomeError } from "./run-tools-files.prompt.js";
import { chatOrComputerFile } from "./run-tools-page-images.js";

export type AttachmentBlock = Extract<MessageBlock, { kind: "image" | "file" }>;

/** Rolls back the attachment when another attempt took ownership of its result. */
class AttachmentEffectChangedError extends Error {}

function runWorkspace(ctx: RunContext, call: ToolCall): RunWorkspace {
  return {
    botId: ctx.bot.id,
    computerMode: ctx.computer.mode,
    computer: () => ctx.computer.get("tool", call.name),
    markDirty: () => ctx.computer.checkpoint.markDirty(),
    context: ctx.context,
    runSecrets: ctx.secrets,
    groupId: conversationGroupId(ctx) ?? undefined,
  };
}

async function artifactGroupId(ctx: RunContext): Promise<string | undefined> {
  const threadId = ctx.source.conversationThreadId;
  if (!threadId || threadId === ctx.thread.id) return ctx.thread.groupId ?? undefined;
  const conversation = await ctx.deps.prisma.thread.findFirst({
    where: { id: threadId, spaceId: ctx.run.spaceId },
    select: { groupId: true },
  });
  return conversation?.groupId ?? undefined;
}

/**
 * A video checked by its job id keeps the source that made it, even if the run's has changed;
 * null when the job's saved request is unreadable, so no source is guessed for it.
 */
type SettledMediaJob = { status: "completed"; artifactId: string } | { status: "failed" };

async function savedJobSource(
  ctx: RunContext,
  jobId: unknown,
): Promise<MediaSource | { settled: SettledMediaJob } | null | undefined> {
  if (typeof jobId !== "string") return undefined;
  const { run } = ctx;
  const job = await ctx.deps.prisma.externalEffect.findFirst({
    where: {
      id: jobId,
      kind: MEDIA_JOB_KIND,
      spaceId: run.spaceId,
      run: { userId: run.userId, botId: run.botId, threadId: run.threadId },
    },
    select: { id: true, request: true, status: true, result: true },
  });
  if (!job) return undefined;
  // A settled job needs no provider, so it still answers after its connection is removed.
  const artifactId = settledArtifactId(job.result);
  if (job.status === "media_completed" && artifactId)
    return { settled: { status: "completed", artifactId } };
  if (job.status === "media_failed") return { settled: { status: "failed" } };
  const record = readMediaJobSource(job);
  if (!record) return null;
  const deps = { ...ctx.deps, mediaGeneration: ctx.providers.mediaGeneration };
  return async () => {
    const provider = await mediaVideoProviderForSource(deps, run, record);
    return provider && { record, provider };
  };
}

function settledArtifactId(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || !("artifactId" in result)) return undefined;
  return typeof result.artifactId === "string" ? result.artifactId : undefined;
}

/** The pictures a message offers its bot, leaving out any its sender kept out of model turns. */
function modelPictureIds(blocks: MessageBlock[], name?: string): string[] {
  return blocks.flatMap((block) =>
    block.kind === "image" && !block.skipModel && (name === undefined || block.name === name)
      ? [block.artifactId]
      : [],
  );
}

/** A picture to change and up to three that show the change are enough for any edit. */
const SOURCE_IMAGES_MAX = 4;
/** The most bytes of pictures, as they are sent, held in worker memory for one edit call. */
const SOURCE_IMAGES_MAX_BYTES = 20 * 1024 * 1024;
const PICTURES_TOO_LARGE = `The attached pictures are too large to edit: together they are over ${SOURCE_IMAGES_MAX_BYTES / (1024 * 1024)} MB.`;

/**
 * The pictures of the newest message this run took in with any (its source, a reply to its
 * question or one sent while it worked, or what a helper was started with), in the order they
 * were attached. A named reference must be unique across all those messages.
 */
async function attachedPictureIds(ctx: RunContext, name?: string): Promise<unknown[]> {
  const { deps, run, thread } = ctx;
  const messages = await loadRunSourceAttachmentMessages(deps.prisma, {
    threadId: thread.id,
    runId: run.id,
    sourceMessageId: run.sourceMessageId,
  });
  // A helper's source is a card in its parent's chat; its pictures came on a message of its own.
  const started =
    run.trigger === BACKGROUND_HELPER_TRIGGER
      ? await deps.prisma.message.findMany({
          where: { threadId: thread.id, role: "user", runId: run.id },
          select: { id: true, blocks: true },
          orderBy: { seq: "asc" },
        })
      : [];
  const pictures = [...started, ...messages].map((message) =>
    modelPictureIds(storedMessageBlocks(message), name),
  );
  if (name !== undefined) return pictures.flat();
  const ids = pictures.findLast((attached) => attached.length);
  return (ids ?? []).slice(0, SOURCE_IMAGES_MAX);
}

type StoredPicture = { bytes: Uint8Array; mimeType: string };

/**
 * Reads each picture in order, skipping one a read leaves out, and makes it editable within the
 * bytes one edit may hold; a read is given the bytes held so far.
 */
async function editableImages(
  reads: ((held: number) => Promise<StoredPicture | undefined>)[],
): Promise<MediaSourceImage[]> {
  const images: MediaSourceImage[] = [];
  let totalBytes = 0;
  for (const read of reads) {
    if (images.length === SOURCE_IMAGES_MAX) break;
    const picture = await read(totalBytes);
    if (!picture) continue;
    if (totalBytes + picture.bytes.byteLength > SOURCE_IMAGES_MAX_BYTES)
      throw new UnreadablePictureError({}, PICTURES_TOO_LARGE);
    // Converting or turning a picture can make it larger, and it is that one that is held and sent.
    const image = await editableImage(picture.bytes, picture.mimeType);
    totalBytes += image.bytes.byteLength;
    if (totalBytes > SOURCE_IMAGES_MAX_BYTES)
      throw new UnreadablePictureError({}, PICTURES_TOO_LARGE);
    images.push(image);
  }
  return images;
}

/** The pictures of the newest message with any, as sent; the bytes are read only here. */
export async function attachedSourceImages(
  ctx: RunContext,
  pictureIds?: unknown[],
): Promise<MediaSourceImage[]> {
  const { deps, run, context } = ctx;
  const artifacts = deps.artifacts;
  if (!artifacts) return [];
  const ids = pictureIds ?? (await attachedPictureIds(ctx));
  return editableImages(
    ids.map((id) => async (held) => {
      // A stored block's fields are unchecked, and a filter on an undefined id matches any file.
      const row =
        typeof id === "string"
          ? await deps.prisma.artifact.findFirst({
              where: { id, spaceId: run.spaceId },
              select: { mimeType: true, storageKey: true, size: true },
            })
          : null;
      // The first picture is the one to change, so a missing one must not leave a later one in its place.
      if (!row) throw new UnreadablePictureError({});
      if (!isAttachmentImageMimeType(row.mimeType)) return undefined;
      if (typeof row.size === "number" && held + row.size > SOURCE_IMAGES_MAX_BYTES)
        throw new UnreadablePictureError({}, PICTURES_TOO_LARGE);
      const bytes = await artifacts.get(row.storageKey, context).catch((cause: unknown) => {
        throw new UnreadablePictureError({ cause });
      });
      return { bytes, mimeType: row.mimeType };
    }),
  );
}

/** The pictures the bot named: chat files it may see, or files on its computer. */
function namedSourceImages(
  ctx: RunContext,
  call: ToolCall,
  sources: string[],
): Promise<MediaSourceImage[]> {
  return editableImages(
    sources.map((source, index) => async () => {
      const file = await chatOrComputerFile(ctx, call, source);
      if (typeof file === "string")
        throw new UnreadablePictureError({}, `Picture ${index + 1}: ${file}.`);
      if (!file.mimeType || !isAttachmentImageMimeType(file.mimeType))
        throw new UnreadablePictureError({}, `Picture ${index + 1} is not a picture.`);
      return { bytes: file.bytes, mimeType: file.mimeType };
    }),
  );
}

/** The images input: undefined when none are named, or a string saying what is wrong with it. */
function namedPictures(value: unknown): string[] | string | undefined {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim()))
    return "images must be a list of chat file artifactIds or computer paths.";
  if (value.length > SOURCE_IMAGES_MAX)
    return `At most ${SOURCE_IMAGES_MAX} pictures can be edited at once.`;
  return value.map((item: string) => item.trim());
}

/**
 * Image models edit PNG, JPEG and WebP, turned upright as the marked copy is; a GIF goes as its
 * first frame in PNG.
 */
async function editableImage(bytes: Uint8Array, mimeType: string): Promise<MediaSourceImage> {
  // sharp is a native addon; load it only when a picture needs reading or converting.
  const { default: sharp } = await import("sharp");
  const input = { limitInputPixels: MAX_INPUT_PIXELS };
  try {
    if (!GENERATED_IMAGE_MIME_TYPES.has(mimeType))
      return {
        bytes: await sharp(bytes, { ...input, animated: false })
          .png()
          .toBuffer(),
        mimeType: "image/png",
      };
    const { orientation = 1 } = await sharp(bytes, input).metadata();
    return orientation === 1
      ? { bytes, mimeType }
      : { bytes: await sharp(bytes, input).rotate().toBuffer(), mimeType };
  } catch (error) {
    throw new UnreadablePictureError({ cause: error });
  }
}

/** Attached pictures an edit cannot take, so the bot is told why rather than the tool failing. */
class UnreadablePictureError extends Error {
  constructor(options: ErrorOptions, message = "An attached picture could not be read.") {
    super(message, options);
  }
}

/** Generate an image or video, or with recoverOnly, only resume a job an earlier attempt started. */
export async function callMediaTool(ctx: RunContext, call: ToolCall, recoverOnly = false) {
  const result = await mediaToolResult(ctx, call, recoverOnly);
  return result && "artifactId" in result && result.artifactId
    ? { ...result, ...(await generatedFilePath(ctx, result.artifactId)) }
    : result;
}

/**
 * Queues a finished generation for the bot's computer, as history tools queue the files they list:
 * it is copied before the next computer tool, so making it never starts a computer. A copy that
 * fails is logged and skipped; the file is in chat either way.
 */
async function generatedFilePath(ctx: RunContext, artifactId: string): Promise<{ path?: string }> {
  if (!ctx.computer.available) return {};
  const row = await bestEffort(
    "generated media lookup for the computer",
    ctx.deps.prisma.artifact.findFirst({
      where: { id: artifactId, spaceId: ctx.run.spaceId },
      select: { name: true, mimeType: true, size: true },
    }),
  );
  if (!row) return {};
  ctx.computer.copyEarlierFiles([{ kind: "file", artifactId, ...row }]);
  return { path: attachmentComputerPath(artifactId, row.mimeType) };
}

async function mediaToolResult(ctx: RunContext, call: ToolCall, recoverOnly: boolean) {
  const { deps, run, thread, context } = ctx;
  const { name, args, executionId, applied } = call;
  if (
    (name !== "generate_image" && name !== "generate_video") ||
    isBackgroundRunTrigger(run.trigger) ||
    !deps.artifacts
  )
    return { error: MEDIA_UNAVAILABLE };
  if (
    name === "generate_video" &&
    (args.images !== undefined || args.use_attached_images !== undefined)
  )
    return { error: MEDIA_REFUSALS.videoReference };
  // Only a well-formed video check reads its saved job; anything else gets the tool's own refusal.
  const saved =
    name === "generate_video" && args.prompt === undefined && args.referenceImage === undefined
      ? await savedJobSource(ctx, args.jobId)
      : undefined;
  if (saved === null) return { error: VIDEO_JOB_UNAVAILABLE };
  if (saved && "settled" in saved) return saved.settled;
  let source: ResolvedMediaSource | undefined;
  try {
    source = await (
      saved ?? (name === "generate_image" ? ctx.providers.media.image : ctx.providers.media.video)
    )?.(context.signal);
  } catch (error) {
    if (!(error instanceof SecretStoreUnavailableError)) throw error;
    getLogger().warn("media.connection_secret_unavailable", { "run.id": run.id, error });
  }
  if (!source) return { error: MEDIA_UNAVAILABLE };
  const mediaGeneration = source.provider;
  // A recovery submits nothing, so it reads no pictures.
  let images: MediaSourceImage[] | undefined;
  const named = name === "generate_image" && !recoverOnly ? namedPictures(args.images) : undefined;
  if (typeof named === "string") return { error: named };
  if (name === "generate_image" && (named || args.use_attached_images === true) && !recoverOnly) {
    if (!mediaGeneration.capabilities.imageEdits) return { error: IMAGE_EDITS_UNAVAILABLE };
    // Admission comes first: no picture is read for a service declined or a balance that cannot pay.
    if (await mediaRecipientDeclined(deps.prisma, run, source.record, mediaGeneration.id))
      return { error: MEDIA_UNAVAILABLE };
    const pictureIds = named ?? (await attachedPictureIds(ctx));
    if (!pictureIds.length) return { error: "No picture is attached to this message." };
    const admitted = await hostedMediaBilling(deps.prisma, source, run)?.price(
      "image",
      pictureIds.length,
    );
    if (admitted && "error" in admitted) {
      if (admitted.error === MEDIA_REFUSALS.trial) await postTrialUpgradeCard(ctx);
      return { error: admitted.error };
    }
    try {
      images = named
        ? await namedSourceImages(ctx, call, named)
        : await attachedSourceImages(ctx, pictureIds);
    } catch (error) {
      if (error instanceof UnreadablePictureError) return { error: error.message };
      throw error;
    }
    if (!images.length) return { error: "No picture is attached to this message." };
  }
  const result = await generateMediaFromTool({
    name,
    args,
    executionId: applied?.effect.id ?? executionId,
    recoverOnly,
    images,
    async readVideoReference(filename) {
      const ids = await attachedPictureIds(ctx, filename);
      if (ids.length !== 1) return MEDIA_REFUSALS.videoReference;
      try {
        const [picture] = await attachedSourceImages(ctx, ids);
        return picture ?? MEDIA_REFUSALS.videoReference;
      } catch (error) {
        if (error instanceof UnreadablePictureError) return error.message;
        throw error;
      }
    },
    provider: mediaGeneration,
    source: source.record,
    prisma: deps.prisma,
    context,
    run,
    threadGeneration: thread.historyCompactionGeneration,
    billing: hostedMediaBilling(deps.prisma, source, run),
    ...mediaDelivery({ ...deps, artifacts: deps.artifacts }, run, {
      providerId: mediaGeneration.id,
      groupId: await artifactGroupId(ctx),
      operationId: executionId,
    }),
  });
  if (result && "error" in result && result.error === MEDIA_REFUSALS.trial)
    await postTrialUpgradeCard(ctx);
  // The run may end before the video does, so a background poll posts it when it is ready.
  if (
    result &&
    "jobId" in result &&
    result.jobId &&
    "status" in result &&
    (result.status === "queued" || result.status === "running")
  )
    await scheduleMediaPoll(deps.jobs, result.jobId);
  return result;
}

async function postTrialUpgradeCard(ctx: RunContext) {
  if (ctx.run.trigger === "routine") return;
  await bestEffort(
    "post trial upgrade card",
    publishOrReplaceRunBlock(
      ctx.deps,
      ctx.run,
      { kind: "trial_upgrade", feature: "media" },
      (existing) => existing.kind === "trial_upgrade" && existing.feature === "media",
    ),
  );
}

async function generateMedia(ctx: RunContext, call: ToolCall) {
  return call.finish(await callMediaTool(ctx, call));
}

/**
 * A URL part as written and after each round of percent-decoding (repeated, up to a few rounds).
 * A malformed escape stays as written without stopping the valid ones around it.
 */
function percentDecodings(value: string): string[] {
  const forms = [value];
  for (let round = 0; round < 3; round++) {
    const next = forms[forms.length - 1]!.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        );
      }
    });
    if (next === forms[forms.length - 1]) break;
    forms.push(next);
  }
  return forms;
}

const MAX_PRODUCT_URL_LENGTH = 2_048;
const INVISIBLE_TEXT = /^[\s\p{Default_Ignorable_Code_Point}]*$/u;

/** Writes a file on the bot's computer, as write_file does, and records it in its Activity. */
export async function writeRunFile(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
  text: string,
) {
  const content = new TextEncoder().encode(text);
  ctx.computer.checkpoint.markDirty();
  try {
    await ctx.deps.sandbox.writeFile(
      await ctx.computer.get("tool", call.name),
      { path: resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, filePath), content },
      ctx.context,
    );
  } catch (error) {
    await recordComputerAction(ctx, call, "write_file", filePath, {
      error: error instanceof Error ? error.message : "could not write file",
    });
    throw error;
  }
  await recordComputerAction(ctx, call, "write_file", filePath, { bytes: content.byteLength });
}

/** Workspace files, attachments, plots and generated media. */
export const fileTools: ToolHandlers = {
  async list_files(ctx, call) {
    const { deps } = ctx;
    const { args } = call;
    const workspace = runWorkspace(ctx, call);
    return listFilesFromTool(deps.sandbox, workspace, args, (path) =>
      listStoppedRunFiles(ctx, path),
    );
  },
  async read_file(ctx, call) {
    const { deps } = ctx;
    const { args } = call;
    const workspace = runWorkspace(ctx, call);
    return readFileFromTool(
      deps.sandbox,
      workspace,
      args,
      (path, maxBytes) => readStoppedRunFile(ctx, path, maxBytes),
      ctx.computer.modelSeesImages,
    );
  },
  async write_file(ctx, call) {
    const filePath = String(call.args.path ?? "notes/result.txt");
    await writeRunFile(ctx, call, filePath, textContentArg(call.args.content, ""));
    return call.finish({ ok: true, path: filePath });
  },
  generate_image: generateMedia,
  generate_video: generateMedia,
  async render_plot(ctx, call) {
    const { deps, run } = ctx;
    const { args, executionId } = call;
    const workspace = runWorkspace(ctx, call);
    return renderPlotFromTool(deps, run, args, executionId, workspace, call.finish);
  },
  async show_products({ deps, run, secrets }, call) {
    const parsed = ProductsInputSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: z.prettifyError(parsed.error) });
    // Readers drop directional controls and collapse whitespace, which can rejoin a secret the
    // supplied text split or change one written verbatim, so redact the text both before and after.
    const clean = (value: string | undefined) => {
      const text = flatProductText(value && redactSecrets(value, secrets));
      // Text of only invisible characters would show as a blank card, so treat it as missing.
      return text && !INVISIBLE_TEXT.test(text) ? redactSecrets(text, secrets) : undefined;
    };
    const redact = (value: string) => redactSecrets(stripDirectionalControls(value), secrets);
    const safeUrl = (raw: string | undefined) => {
      if (!raw || redact(raw) !== raw || !cloudAgentHttpsUrl(raw)) return undefined;
      const url = new URL(raw);
      // Normalization and percent-decoding can expose a secret that wasn't present verbatim in the
      // supplied URL.
      const parts = [url.href, url.host, url.pathname, url.search, url.hash];
      return parts.flatMap(percentDecodings).every((part) => redact(part) === part) &&
        url.href.length <= MAX_PRODUCT_URL_LENGTH
        ? url.href
        : undefined;
    };
    const safeNumber = (value: number | undefined) =>
      value === undefined || containsSecret(value, secrets) ? undefined : value;
    const items = parsed.data.items.map(
      ({
        title,
        price,
        badge,
        store,
        href,
        orderHref,
        images,
        isHotel,
        rating,
        reviews,
        inStock,
        variant,
      }) => {
        const order = safeUrl(orderHref);
        return {
          title: clean(title),
          price: clean(price),
          badge: clean(badge),
          store: clean(store),
          // Cards offer to buy a linked item with no order page, so an item already ordered whose
          // order page is dropped loses its link too rather than offer a second purchase.
          href: orderHref?.trim() && !order ? undefined : safeUrl(href),
          orderHref: order,
          isHotel,
          images: [
            ...new Set(images.filter(productPhotoUrl).flatMap((image) => safeUrl(image) ?? [])),
          ],
          rating: safeNumber(rating),
          reviews: safeNumber(reviews),
          inStock,
          variant: clean(variant),
        };
      },
    );
    // Drop items left without a safe listing or photo,
    // and any whose clean fields still join into a secret in the line text readers show.
    const usable = items.flatMap((item) => {
      if (!item.href && !item.orderHref && !item.images.length) return [];
      const checked = ProductItemSchema.safeParse(item);
      return checked.success &&
        !containsSecret(productTextLines({ kind: "products", items: [checked.data] }), secrets)
        ? [checked.data]
        : [];
    });
    const checked = ProductsInputSchema.safeParse({ items: usable });
    if (!checked.success)
      return call.finish({
        error: usable.length
          ? z.prettifyError(checked.error)
          : "No product can be shown: each needs a title and an HTTPS link or photo.",
      });
    // Readers also join the items (one line each, or titles in a reply preview), which can form
    // a secret no single item holds.
    const block = { kind: "products" as const, ...checked.data };
    if (
      containsSecret(
        [selectableMessageText({ blocks: [block] }), messageReplyPreview([block], "bot").text],
        secrets,
      )
    )
      return call.finish({ error: "These products together contain a secret. Don't show them." });
    const message = await publishMessage(deps, run, "bot", [block]);
    return call.finish({ shown: message === null ? 0 : checked.data.items.length });
  },
  async attach_file(ctx, call) {
    const { deps, run, bot } = ctx;
    const screenshot = call.args.screenshot === true;
    let filePath = String(call.args.path ?? "");
    const pathResult = screenshot ? {} : { path: filePath };
    const fail = async (error: string) => {
      await recordComputerAction(ctx, call, "attach_file", filePath, { error });
      return call.finish({ error: redactSecrets(error, ctx.secrets), ...pathResult });
    };
    let shown: ReturnType<typeof attachedText> = {};
    const result = (artifactId: string) => ({ ok: true, artifactId, ...pathResult, ...shown });
    try {
      let bytes: Uint8Array;
      if (screenshot) {
        filePath = "screenshot";
        const observation = await captureBotScreen(ctx, call.name);
        if ("error" in observation) return fail(observation.error);
        const extension = observation.mimeType === "image/jpeg" ? "jpg" : "png";
        filePath = `screenshot-${new Date().toISOString().replaceAll(":", "-")}.${extension}`;
        bytes = observation.image;
      } else {
        const read = await readWorkspaceFile(ctx, call, filePath);
        if ("error" in read) {
          return fail(
            read.error === FILE_NOT_READABLE ? attachableHomeError(ctx, filePath) : read.error,
          );
        }
        bytes = read.bytes;
        shown = attachedText(filePath, bytes, ctx.secrets);
      }
      // Background runs post no message (publishMessage drops attachment blocks).
      const background = isBackgroundRunTrigger(run.trigger);
      const lease = runLeaseFor(deps, run.id);
      let committed: Awaited<ReturnType<typeof persistMessageInTransaction>> | undefined;
      const saved = await saveWorkspaceFile(
        ctx,
        call,
        filePath,
        bytes,
        { botId: bot.id, groupId: await artifactGroupId(ctx) },
        {
          name: typeof call.args.name === "string" ? call.args.name : undefined,
          description:
            typeof call.args.description === "string" ? call.args.description : undefined,
        },
        // Commit the artifact, message and tool result together so a retry cannot post twice.
        background
          ? undefined
          : async (tx, artifact) => {
              committed = await persistMessageInTransaction(
                tx,
                run,
                "bot",
                [messageBlockForArtifact(artifact)],
                run.trigger === "bot_message" ? false : undefined,
                undefined,
                false,
                lease,
              );
              if (call.applied && !(await call.persistEffectResult(result(artifact.id), tx))) {
                throw new AttachmentEffectChangedError();
              }
            },
      );
      if (committed)
        await deps.events
          .notify(run.threadId, committed.eventSeq, committed.firstResponseRunId)
          .catch((error) => getLogger().error("thread message realtime notification", error));
      await recordComputerAction(ctx, call, "attach_file", filePath);
      return background ? call.finish(result(saved.artifactId)) : result(saved.artifactId);
    } catch (error) {
      ctx.context.signal.throwIfAborted();
      if (error instanceof AttachmentEffectChangedError && call.applied) {
        const effect = await deps.prisma.externalEffect.findUnique({
          where: { id: call.applied.effect.id },
          select: { status: true, result: true },
        });
        const settled = effect && resolveDuplicateEffectGate(effect, call.name);
        return settled?.action === "return"
          ? settled.result
          : uncertainEffectResult(call.name, call.args);
      }
      return fail(error instanceof Error ? error.message : "could not attach file");
    }
  },
};

/** Read a file from this bot's computer that can become an attachment, without saving it. */
const ATTACHED_TEXT_SHOWN_CHARS = 1_000;

/** What a text file holds, so the bot has seen what it sent instead of guessing from its size. */
function attachedText(
  filePath: string,
  bytes: Uint8Array,
  secrets: readonly string[],
): { content?: string; contentStart?: string } {
  const mimeType = inferAttachmentMimeType(filePath);
  if (!mimeType?.startsWith("text/") && mimeType !== "application/json") return {};
  let text: string;
  try {
    text = redactSecrets(new TextDecoder("utf-8", { fatal: true }).decode(bytes), secrets);
  } catch {
    return {};
  }
  return text.length <= ATTACHED_TEXT_SHOWN_CHARS
    ? { content: text }
    : { contentStart: text.slice(0, ATTACHED_TEXT_SHOWN_CHARS) };
}

export const FILE_NOT_READABLE = "file not found or unreadable";
export const FILE_TOO_LARGE = "file is too large to attach";
const COMPUTER_UNREACHABLE = "the computer could not be reached to read the file; try again later";

export async function readWorkspaceFile(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
): Promise<{ error: string } | { bytes: Uint8Array }> {
  const { deps, bot, context } = ctx;
  if (ctx.computer.available === false) return { error: "no computer is configured for this bot" };
  if (!deps.artifacts) return { error: "artifact storage unavailable" };
  const maxBytes = deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES;
  let bytes: Uint8Array;
  try {
    bytes = await deps.sandbox.readFile(
      await ctx.computer.get("tool", call.name),
      resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath),
      context,
      { maxBytes },
    );
  } catch (error) {
    if (isSandboxProviderOutage(error) || error instanceof SandboxProviderAccountError) {
      return { error: COMPUTER_UNREACHABLE };
    }
    if (error instanceof SandboxFileTooLargeError) {
      return { error: `${FILE_TOO_LARGE}; the limit is ${formatFileSize(maxBytes)}` };
    }
    return { error: FILE_NOT_READABLE };
  }
  if (!inferAttachmentMimeType(filePath)) return { error: "unsupported attachment type" };
  return { bytes };
}

const CONNECTOR_FILE_MAX_BYTES = 50 * 1024 * 1024;

/** Reads a file from this bot's computer that a connector tool takes as a file input. */
export function connectorFileReader(ctx: RunContext, call: ToolCall) {
  return async (filePath: string): Promise<ComputerFile> => {
    const { deps, bot, context } = ctx;
    if (ctx.computer.available === false) {
      throw new Error("no computer is configured for this bot");
    }
    const computer = await ctx.computer.get("tool", call.name);
    let content: Uint8Array;
    try {
      content = await deps.sandbox.readFile(
        computer,
        resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath),
        context,
        { maxBytes: CONNECTOR_FILE_MAX_BYTES },
      );
    } catch (error) {
      if (error instanceof SandboxFileTooLargeError) throw error;
      throw new Error(`${filePath} was not found on your computer or could not be read`, {
        cause: error,
      });
    }
    const name = path.posix.basename(filePath.replace(/\\/g, "/")) || filePath;
    return { name, mimeType: inferAttachmentMimeType(name) ?? "application/octet-stream", content };
  };
}

/**
 * Save a file read from this bot's computer as an attachment of the chat that will show it:
 * a bot's own chat, or a group's.
 */
export async function saveWorkspaceFile(
  ctx: RunContext,
  call: ToolCall,
  filePath: string,
  bytes: Uint8Array,
  owner: { botId: string; groupId?: string },
  meta: { name?: string; description?: string } = {},
  onAttached?: (tx: Prisma.TransactionClient, artifact: Artifact) => Promise<void>,
): Promise<{ artifactId: string; block: AttachmentBlock }> {
  const { deps, run } = ctx;
  if (!deps.artifacts) throw new Error("artifact storage unavailable");
  return attachWorkspaceFileToThread(
    {
      prisma: deps.prisma,
      artifacts: deps.artifacts,
      maxUploadSizeBytes: deps.maxUploadSizeBytes,
      events: deps.events,
    },
    {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: owner.botId,
      groupId: owner.groupId,
      runId: run.id,
      filePath,
      bytes,
      operationId: call.executionId,
      name: meta.name,
      description: meta.description,
      onAttached,
    },
  );
}

function attachableHomeError(ctx: RunContext, filePath: string): string {
  const shown = redactSecrets(filePath, ctx.secrets);
  if (ctx.computer.hostEnvironment) return `${shown}: ${FILE_NOT_READABLE}`;
  if (outsideWorkspaceHome(filePath)) return attachFileOutsideHomeError(shown);
  return attachFileNotFoundError(
    shown,
    ctx.computer.mode === "team" ? teamBotWorkspaceDirectory(ctx.bot.id) : undefined,
  );
}
