import type { MenuAction } from "@expo/ui/community/menu";
import { ph, t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { attachmentMaxBytes, attachmentMaxCount } from "@rakazo/contracts";
import { attachmentsForThread, bytesToBase64, legacyBotDraftKey } from "@rakazo/core";
import type { RefObject } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ThreadComposerHandle } from "../../../components/composer/thread-composer";
import { registerSessionDiskCache } from "../../api/session";
import { errorText } from "../../api/user-error";
import type { ComposerDraftScope } from "../../composer/composer-draft";
import { readComposerDraft, writeComposerDraft } from "../../composer/composer-draft";
import {
  isIncomingShareCurrent,
  releaseIncomingShareFiles,
  retryIncomingShare,
  takeIncomingShare,
} from "../../composer/incoming-share";
import type { PickedAttachment, PickSkip } from "../../composer/pick-attachments";
import {
  pickDocuments,
  pickFromLibrary,
  readDroppedFiles,
  readSharedFiles,
  takePhoto,
} from "../../composer/pick-attachments";
import {
  attachmentCountSkipReason,
  filterPickedAttachments,
} from "../../composer/pick-attachments-filter";
import { useFileDrop } from "../../composer/use-file-drop";
import { reportMobileError } from "../../platform/monitoring";
import { moveAttachment } from "./attachment-drag";

export type PendingAttachment = PickedAttachment & { threadKey: string };

/** Retained drafts for inactive chats stay within this many full messages' worth of bytes;
 * past that the least recently saved chat's draft is dropped, releasing its share copies. */
const RETAINED_DRAFT_BUDGET_MESSAGES = 2;

function retainedScopeKey(scope: ComposerDraftScope): string {
  return `${scope.apiBase}\n${scope.userId}\n${scope.threadKey}`;
}

/** A chat's unsent attachments, kept while its screen is away so leaving without sending does
 * not lose them. The text draft persists on disk; attachment bytes do not fit that file. */
const retainedDraftAttachments = new Map<string, PendingAttachment[]>();

const PASTED_TEXT_NAME = "pasted-text.txt";

/** The pasted documents last saved, shared so that a chat open twice sees what the other saved. */
let savedPasted: { key: string; items: PendingAttachment[] } | null = null;

/** A pasted document can be the only copy of its text, so it is also saved as a draft of its own. */
function pastedTextScope(scope: ComposerDraftScope): ComposerDraftScope {
  return { ...scope, threadKey: `pasted:${scope.threadKey}` };
}

function keptAttachments(scope: ComposerDraftScope): PendingAttachment[] {
  const retained = retainedDraftAttachments.get(retainedScopeKey(scope));
  if (retained) return retained;
  const { text } = readComposerDraft(pastedTextScope(scope));
  return text ? JSON.parse(text) : [];
}

/** The iOS share copy an imported attachment came from, released only when that attachment is
 * sent or removed. Until then an unsent share is never without its file. */
const retainedShareCopies = new Map<string, string>();

function releaseShareCopy(uri: string) {
  releaseIncomingShareFiles([{ uri, name: "", mimeType: null }]);
}

function retainedDraftBytes(list: readonly PendingAttachment[]): number {
  let total = 0;
  for (const item of list) total += Math.floor((item.contentBase64.length * 3) / 4);
  return total;
}

/** Every session change (sign-in, sign-out, server switch) deletes retained drafts and their
 * share copies, so another account inherits none of them. */
function clearRetainedAttachments() {
  retainedDraftAttachments.clear();
  savedPasted = null;
  for (const [id, uri] of retainedShareCopies) {
    retainedShareCopies.delete(id);
    releaseShareCopy(uri);
  }
}
registerSessionDiskCache(clearRetainedAttachments);

function formatAttachmentSkip(item: { name: string; reason: string }): string {
  const name = item.name === "camera" ? t`Camera` : item.name;
  if (item.reason === "permission denied") return t`${name} (permission denied)`;
  if (item.reason.startsWith("over "))
    return t`${name} (over ${ph({ limit: item.reason.slice(5) })})`;
  if (item.reason === "unsupported type") return t`${name} (unsupported type)`;
  const maxMatch = /^max (\d+) attachments$/.exec(item.reason);
  if (maxMatch) {
    return t`${name} (max ${ph({ count: maxMatch[1] ?? "" })} attachments)`;
  }
  if (item.reason === "could not read") return t`${name} (could not read)`;
  if (item.reason === "chat still loading") return t`${ph({ name })} (chat still loading)`;
  return `${name} (${item.reason})`;
}

/** The composer's draft attachments, kept per chat, from the picker menu or a file drop. */
export function useThreadAttachments({
  botId,
  groupId,
  readOnly,
  uploadConfig,
  draftScope,
}: {
  botId?: string;
  groupId?: string;
  readOnly: boolean;
  uploadConfig?: { maxUploadSizeBytes?: number; maxAttachmentsPerMessage?: number };
  /** The chat's draft key; unsent attachments stay under it between visits to the chat. */
  draftScope?: ComposerDraftScope;
}) {
  const { t } = useLingui();
  const threadKey = groupId ?? botId;
  // The chat an attachment belongs to: its draft scope, which tells a bot's shared and private
  // chats apart, so a file picked in one never lands or sends in the other.
  const attachmentKey = draftScope?.threadKey ?? threadKey;
  // The committed chat's key, read after an await: set at commit, so a render that React
  // discards never moves it.
  const attachmentKeyRef = useRef(attachmentKey);
  const maxCount = attachmentMaxCount(uploadConfig);
  const maxCountRef = useRef(maxCount);
  useLayoutEffect(() => {
    attachmentKeyRef.current = attachmentKey;
    maxCountRef.current = maxCount;
  }, [attachmentKey, maxCount]);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>(() =>
    draftScope ? keptAttachments(draftScope) : [],
  );
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  /** The last notice about text that stayed in the message. It goes when the message empties. */
  const keptNotice = useRef<string | null>(null);
  // A notice names files picked for one chat; another chat on the same screen starts without it.
  const [noticeKey, setNoticeKey] = useState(attachmentKey);
  if (noticeKey !== attachmentKey) {
    setNoticeKey(attachmentKey);
    // Text kept while a bot's chat was loading moves into that chat, and its notice with it.
    const loaded = attachmentKey && legacyBotDraftKey(attachmentKey) === noticeKey;
    if (!loaded || attachmentNotice !== keptNotice.current) setAttachmentNotice(null);
  }
  const activePendingAttachments = attachmentsForThread(pendingAttachments, attachmentKey);
  // Read by a second drop that starts before the first one commits.
  const pendingAttachmentsRef = useRef(pendingAttachments);
  pendingAttachmentsRef.current = pendingAttachments;
  const importingShare = useRef(false);
  const [shareImporting, setShareImporting] = useState(false);
  // The chat whose draft this state holds; a warm link to another chat reuses the screen, so
  // the state swaps to that chat's draft instead of writing this chat's over it.
  const liveScopeKey = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const key = draftScope ? retainedScopeKey(draftScope) : null;
    if (liveScopeKey.current !== key) {
      liveScopeKey.current = key;
      if (draftScope) setPendingAttachments(keptAttachments(draftScope));
      return;
    }
    if (draftScope && key !== null) {
      const pasted = pendingAttachments.filter((item) => item.name === PASTED_TEXT_NAME);
      const saved = savedPasted?.key === key ? savedPasted.items : undefined;
      if (pasted.length !== saved?.length || pasted.some((item, index) => item !== saved[index])) {
        const text = pasted.length ? JSON.stringify(pasted) : "";
        // A failed save is tried again at the next attachment change.
        savedPasted = writeComposerDraft(pastedTextScope(draftScope), text, [])
          ? { key, items: pasted }
          : null;
      }
      // Re-save at the end, so the bound below drops the oldest chats' drafts first.
      retainedDraftAttachments.delete(key);
      if (pendingAttachments.length) retainedDraftAttachments.set(key, pendingAttachments);
      const budget =
        RETAINED_DRAFT_BUDGET_MESSAGES *
        attachmentMaxBytes(uploadConfig) *
        attachmentMaxCount(uploadConfig);
      let total = 0;
      for (const list of retainedDraftAttachments.values()) total += retainedDraftBytes(list);
      for (const [oldest, list] of retainedDraftAttachments) {
        // This chat's own draft never goes; only the inactive chats' do.
        if (total <= budget || oldest === key) break;
        retainedDraftAttachments.delete(oldest);
        total -= retainedDraftBytes(list);
      }
    }
    // A share copy goes only once its attachment does: sent, removed, or dropped for another chat.
    const unsent = new Set(pendingAttachments.map((item) => item.id));
    for (const list of retainedDraftAttachments.values())
      for (const item of list) unsent.add(item.id);
    const removed = new Set<string>();
    for (const [id, uri] of retainedShareCopies) {
      if (unsent.has(id)) continue;
      retainedShareCopies.delete(id);
      removed.add(uri);
    }
    for (const uri of retainedShareCopies.values()) removed.delete(uri);
    for (const uri of removed) releaseShareCopy(uri);
  }, [pendingAttachments, draftScope, uploadConfig]);

  const attachActions: MenuAction[] = [
    { id: "library", title: t`Photo library`, image: "photo.on.rectangle" },
    { id: "camera", title: t`Camera`, image: "camera" },
    { id: "file", title: t`File`, image: "doc" },
  ];

  function attachFrom(source: string) {
    if (importingShare.current) return;
    if (source === "library") void addAttachments(pickFromLibrary);
    else if (source === "camera") void addAttachments(takePhoto);
    else if (source === "file") void addAttachments(pickDocuments);
  }

  async function addAttachments(
    picker: (
      existingCount: number,
      maxBytes: number,
      maxCount: number,
    ) => Promise<{
      attachments: PickedAttachment[];
      skipped: Array<{ name: string; reason: string }>;
    }>,
  ) {
    const targetKey = attachmentKey;
    if (!targetKey) return;
    let result: Awaited<ReturnType<typeof picker>>;
    try {
      result = await picker(
        activePendingAttachments.length,
        attachmentMaxBytes(uploadConfig),
        attachmentMaxCount(uploadConfig),
      );
    } catch (error) {
      if (attachmentKeyRef.current !== targetKey) return;
      // A picker that fails to open reports it instead of rejecting unhandled.
      setAttachmentNotice(errorText(error, t`Could not attach files`));
      return;
    }
    if (attachmentKeyRef.current !== targetKey) return;
    accept(result, targetKey);
  }

  /**
   * Adds what fits and says what was left out. Returns how many files were added. Text that is left
   * out `stays` in the message box, so it was not skipped.
   */
  function accept(
    result: { attachments: PickedAttachment[]; skipped: PickSkip[] },
    targetKey: string,
    stays = false,
  ): number {
    // Two drops can overlap, so the room left is settled against the draft as it
    // is now, not as it was when this read began.
    const room = Math.max(
      0,
      maxCountRef.current - attachmentsForThread(pendingAttachmentsRef.current, targetKey).length,
    );
    const accepted = result.attachments
      .slice(0, room)
      .map((attachment) => ({ ...attachment, threadKey: targetKey }));
    if (accepted.length) {
      // The ref moves now, not only at the next render, so another read that settles
      // before that render sees the room this one has already taken.
      pendingAttachmentsRef.current = [...pendingAttachmentsRef.current, ...accepted];
      setPendingAttachments((current) => [...current, ...accepted]);
    }
    const skipped = [
      ...result.skipped,
      ...result.attachments.slice(room).map((attachment) => ({
        name: attachment.name,
        reason: attachmentCountSkipReason(maxCountRef.current),
      })),
    ];
    const items = skipped.map((item) => formatAttachmentSkip(item)).join(", ");
    keptNotice.current = items && stays ? t`Kept in the message: ${ph({ items })}` : null;
    setAttachmentNotice(keptNotice.current ?? (items ? t`Skipped ${ph({ items })}` : null));
    return accepted.length;
  }

  function messageEmptied() {
    setAttachmentNotice((current) => (current === keptNotice.current ? null : current));
  }

  function keepEarlyPaste() {
    const skipped = [{ name: PASTED_TEXT_NAME, reason: "chat still loading" }];
    if (attachmentKey) accept({ attachments: [], skipped }, attachmentKey, true);
  }

  function attachText(text: string): boolean {
    if (!attachmentKey) return false;
    const maxBytes = attachmentMaxBytes(uploadConfig);
    // Every character takes at least one byte, so this much already shows that a text is too big.
    const bytes = new TextEncoder().encode(text.slice(0, maxBytes + 1));
    const file = {
      name: PASTED_TEXT_NAME,
      mimeType: "text/plain",
      size: bytes.length,
      contentBase64: bytes.length > maxBytes ? "" : bytesToBase64(bytes),
    };
    const result = filterPickedAttachments(0, [file], maxBytes, maxCount);
    return accept(result, attachmentKey, true) > 0;
  }

  useFileDrop(
    threadKey ?? null,
    ({ files, skipped }) => {
      void addAttachments((count, maxBytes, maxCount) =>
        readDroppedFiles(files, count, maxBytes, skipped, maxCount),
      );
    },
    {
      enabled: !readOnly && Boolean(groupId ?? botId),
      maxBytes: attachmentMaxBytes(uploadConfig),
      maxFiles: attachmentMaxCount(uploadConfig),
    },
  );

  return {
    attachmentKey,
    attachmentKeyRef,
    pendingAttachments,
    pendingAttachmentsRef,
    setPendingAttachments,
    activePendingAttachments,
    attachmentNotice,
    setAttachmentNotice,
    attachActions,
    attachFrom,
    attachText,
    keepEarlyPaste,
    messageEmptied,
    moveAttachment: (id: string, targetId: string) =>
      setPendingAttachments((current) => moveAttachment(current, id, targetId)),
    importingShare,
    shareImporting,
    setShareImporting,
  };
}

/** Takes an incoming share when the chosen chat is visible and its upload limits are known. */
export function useIncomingShareImport({
  attachments,
  composerRef,
  focused,
  readOnly,
  threadKey,
  uploadConfig,
}: {
  attachments: ReturnType<typeof useThreadAttachments>;
  composerRef: RefObject<ThreadComposerHandle | null>;
  focused: boolean;
  readOnly: boolean;
  threadKey: string | undefined;
  uploadConfig?: { maxUploadSizeBytes?: number; maxAttachmentsPerMessage?: number };
}) {
  const {
    attachmentKeyRef,
    importingShare,
    pendingAttachmentsRef,
    setShareImporting,
    setPendingAttachments,
    setAttachmentNotice,
  } = attachments;
  const [retryTick, setRetryTick] = useState(0);
  // A warm link to another chat commits before this effect's cleanup runs; a read that settles
  // in between must not land in the state the new chat is about to replace. Set at commit, so a
  // render of another chat that React discards leaves the committed chat's read in place.
  const committedThread = useRef(threadKey);
  useLayoutEffect(() => {
    committedThread.current = threadKey;
  }, [threadKey]);
  useEffect(() => {
    if (!focused || !threadKey || readOnly || !uploadConfig || importingShare.current) return;
    const share = takeIncomingShare(threadKey);
    if (!share) return;
    const targetKey = attachmentKeyRef.current;
    let active = true;
    importingShare.current = true;
    setShareImporting(true);
    void (async () => {
      try {
        const result = await readSharedFiles(
          share.files,
          attachments.activePendingAttachments.length,
          attachmentMaxBytes(uploadConfig),
          attachmentMaxCount(uploadConfig),
        );
        if (
          !active ||
          committedThread.current !== threadKey ||
          attachmentKeyRef.current !== targetKey ||
          !isIncomingShareCurrent(share)
        ) {
          retryIncomingShare(share);
          return;
        }
        if (result.failedFiles.length) {
          reportMobileError(new Error("Shared files could not be read"), "mobile.share", {
            action: "import",
          });
          retryIncomingShare({ ...share, text: "", files: result.failedFiles });
        }
        // A drop or a picker opened before the import can add files while it reads, so the
        // room left is settled against the draft as it is now, as in addAttachments.
        const maxCount = attachmentMaxCount(uploadConfig);
        const room = Math.max(
          0,
          maxCount - attachmentsForThread(pendingAttachmentsRef.current, targetKey).length,
        );
        const accepted = result.attachments
          .slice(0, room)
          .map((attachment) => ({ ...attachment, threadKey: targetKey ?? threadKey }));
        if (accepted.length) {
          pendingAttachmentsRef.current = [...pendingAttachmentsRef.current, ...accepted];
          setPendingAttachments((current) => [...current, ...accepted]);
        }
        const skipped = [
          ...result.skipped,
          ...result.attachments.slice(room).map((attachment) => ({
            name: attachment.name,
            reason: attachmentCountSkipReason(maxCount),
          })),
        ];
        setAttachmentNotice(
          skipped.length
            ? t`Skipped ${ph({ items: skipped.map((item) => formatAttachmentSkip(item)).join(", ") })}`
            : null,
        );
        if (share.text) composerRef.current?.insert(share.text);
        // A file that became an attachment keeps its share copy until that attachment is sent
        // or removed; the rest are done (a retried one stays with its share).
        const sources = result.sources.slice(0, accepted.length);
        sources.forEach((uri, index) => {
          const id = accepted[index]?.id;
          if (id) retainedShareCopies.set(id, uri);
        });
        // A copy an unsent attachment still owns stays, even when this share left its file out:
        // the share extension reuses a file's name for its copy.
        const owned = new Set(retainedShareCopies.values());
        releaseIncomingShareFiles(share.files.filter((file) => !owned.has(file.uri)));
      } finally {
        importingShare.current = false;
        setShareImporting(false);
        // Only a pass that settings cancelled is tried again; a file the reader
        // rejected is reported once instead of looping until the share expires.
        if (!active && isIncomingShareCurrent(share)) {
          retryIncomingShare(share);
          setRetryTick((tick) => tick + 1);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [focused, threadKey, readOnly, uploadConfig, retryTick]);
}
