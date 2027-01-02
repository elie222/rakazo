import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import type { ComposerMentionBinding, PageCitation } from "@rakazo/core";
import {
  composerDraftKey,
  createKeyedListeners,
  legacyBotDraftKey,
  validateComposerMentionBindings,
} from "@rakazo/core";

export const COMPOSER_DRAFT_STORAGE_PREFIX = "rakazo.composerDraft.";
const ASK_DRAFT_PREFIX = "ask:";
/** Where a question card's unsent answers wait. */
export function askDraftKey(chat: Parameters<typeof composerDraftKey>[0], messageId: string) {
  return `${ASK_DRAFT_PREFIX}${composerDraftKey(chat)}:${messageId}`;
}
const COMPOSER_BINDINGS_STORAGE_PREFIX = "rakazo.composerBindings.";
const COMPOSER_NONCE_STORAGE_PREFIX = "rakazo.composerNonce.";
const LEGACY_COMPOSER_SEND_STORAGE_PREFIX = "rakazo.composerSend.";

// Older releases saved full send payloads. Remove them on upgrade, including chats
// that are never opened again; only retry nonces are stored by this release.
removeStoredDrafts((_, prefix) => prefix === LEGACY_COMPOSER_SEND_STORAGE_PREFIX);

/** `appended`: words added from outside the composer while this send was in flight. */
type ComposerDraftSubmission = {
  text: string;
  bindingRecord: string | null;
  appended?: string;
  memory?: MemoryDraft;
};
type Draft = { text: string; bindings: readonly ComposerMentionBinding[] };
type MemoryDraft = Draft & {
  nonce?: string;
  superseded?: { text: string; bindingRecord: string | null };
};
const unsavedDrafts = new Map<string, MemoryDraft>();
const pendingSubmissions = new Map<string, ComposerDraftSubmission>();
const acceptedListeners = new Map<string, Set<(text: string) => void>>();
// Keep quoted page content and picked skills in this tab only, including while another chat is open.
function createTabDrafts<Item>() {
  const drafts = new Map<string, Item[]>();
  const changes = createKeyedListeners<void>();
  return {
    drafts,
    subscribe: changes.subscribe,
    read: (key: string) => drafts.get(key),
    write(key: string, items: Item[]) {
      if (items.length) {
        if (!key || chatWasDeleted(key)) return;
        drafts.set(key, items);
      } else {
        drafts.delete(key);
      }
      changes.emit(key);
    },
  };
}
const citationDrafts = createTabDrafts<PageCitation>();
const skillDrafts = createTabDrafts<AgentSkillCatalogEntry>();
const tabDrafts = [citationDrafts, skillDrafts];
export const {
  subscribe: subscribeDraftCitations,
  read: readDraftCitations,
  write: writeDraftCitations,
} = citationDrafts;
export const {
  subscribe: subscribeDraftSkills,
  read: readDraftSkills,
  write: writeDraftSkills,
} = skillDrafts;

const replacedDrafts = createKeyedListeners<string>();

/** The composer showing a chat follows its saved draft when something else rewrites it. */
export const subscribeComposerDraftReplaced = replacedDrafts.subscribe;

function savedDraftOf(submission: ComposerDraftSubmission): string {
  return submission.appended ? `${submission.text} ${submission.appended}` : submission.text;
}

/**
 * Adds words to a chat's saved draft from outside its composer, such as a dictation that
 * finished after the chat was left. A composer showing that chat shows them. A send still in
 * flight from that draft keeps its settlement: once accepted, only the added words remain.
 */
export function appendComposerDraftText(threadKey: string, text: string): void {
  if (chatWasDeleted(threadKey)) return;
  const saved = readComposerDraft(threadKey);
  const next = saved ? `${saved} ${text}` : text;
  const pending = pendingSubmissions.get(threadKey);
  // Only a draft still holding the in-flight text and its mention bindings belongs to that
  // send; another tab can rebind the same text to another mention.
  const memory = unsavedDrafts.get(threadKey);
  const inFlight =
    pending &&
    (memory
      ? memory === pending.memory
      : savedDraftOf(pending) === saved && readBindingRecord(threadKey) === pending.bindingRecord)
      ? pending
      : null;
  if (memory) {
    // The persisted draft may now belong to another tab.
    unsavedDrafts.set(threadKey, {
      text: next,
      bindings: memory.bindings,
      superseded: memory.superseded,
    });
    pendingSubmissions.delete(threadKey);
  } else {
    const bindings = readComposerDraftBindings(threadKey);
    writeComposerDraft(threadKey, next, undefined, bindings, { text: saved, bindings });
  }
  if (inFlight) {
    inFlight.appended = inFlight.appended ? `${inFlight.appended} ${text}` : text;
    inFlight.memory = unsavedDrafts.get(threadKey);
    if (!inFlight.memory) inFlight.bindingRecord = readBindingRecord(threadKey);
    pendingSubmissions.set(threadKey, inFlight);
  }
  replacedDrafts.emit(threadKey, next);
}

/** Rewrites a chat's saved draft from outside its composer; a composer showing it follows. */
export function replaceComposerDraft(
  threadKey: string,
  text: string,
  bindings: readonly ComposerMentionBinding[],
): boolean {
  writeComposerDraft(threadKey, text, undefined, bindings);
  const persisted = !unsavedDrafts.has(threadKey);
  replacedDrafts.emit(threadKey, text);
  return persisted;
}

/**
 * Puts a refused send back in front of the dictation queued behind it. Once the chat was left, a
 * composer reopened for it owns the saved draft; only a draft still holding just the dictation,
 * mentions and skills included, is that send's to restore, and the reopened field follows it. The
 * same spelling bound to a mention there is a newer edit.
 */
export function recoverLeftComposerDraft(
  threadKey: string,
  dictated: Draft,
  restored: Draft,
  skills: AgentSkillCatalogEntry[],
): void {
  if (
    readComposerDraft(threadKey) !== dictated.text ||
    JSON.stringify(readComposerDraftBindings(threadKey)) !== JSON.stringify(dictated.bindings) ||
    readDraftSkills(threadKey)
  )
    return;
  replaceComposerDraft(threadKey, restored.text, restored.bindings);
  writeDraftSkills(threadKey, skills);
}

export function beginComposerDraftSubmission(
  threadKey: string,
  text: string,
): ComposerDraftSubmission {
  if (unsavedDrafts.get(threadKey)?.text !== text) writeComposerDraft(threadKey, text);
  // The send that begins now carries its own nonce; a stored one is consumed.
  writeComposerRetryNonce(threadKey, null);
  const submission = {
    text,
    bindingRecord: readBindingRecord(threadKey),
    memory: unsavedDrafts.get(threadKey),
  };
  pendingSubmissions.set(threadKey, submission);
  return submission;
}

export function settleComposerDraftSubmission(
  threadKey: string,
  submission: ComposerDraftSubmission,
  accepted: boolean,
): void {
  if (pendingSubmissions.get(threadKey) !== submission) return;
  pendingSubmissions.delete(threadKey);
  if (!accepted) return;
  const { memory, appended } = submission;
  if (memory !== unsavedDrafts.get(threadKey)) return;
  const stored = readStoredDraft(threadKey, getLocalStorage());
  const record = readBindingRecord(threadKey);
  const saved = memory
    ? memory.superseded
    : { text: savedDraftOf(submission), bindingRecord: submission.bindingRecord };
  const ownsSaved = saved && saved.text === stored && saved.bindingRecord === record;
  if (!memory && !ownsSaved) return;
  if (ownsSaved) {
    // Free the accepted prefix first when the combined draft exceeded quota.
    if (memory && appended) writeComposerDraft(threadKey, "");
    writeComposerDraft(threadKey, appended ?? "");
  } else if (appended) {
    unsavedDrafts.set(threadKey, { text: appended, bindings: [] });
  } else unsavedDrafts.delete(threadKey);
  if (appended) {
    replacedDrafts.emit(threadKey, appended);
    return;
  }
  for (const listener of acceptedListeners.get(threadKey) ?? []) {
    listener(submission.text);
  }
}

/**
 * Keeps a failed send's nonce beside the saved draft only while that draft is
 * still the one it sent, mentions included, so a retry cannot reuse it for a
 * different payload.
 */
export function keepComposerRetryNonce(
  threadKey: string,
  submission: ComposerDraftSubmission,
  nonce: string,
): void {
  if (submission.appended || chatWasDeleted(threadKey)) return;
  // Each edit replaces the object, even when only a mention changed.
  const memory = unsavedDrafts.get(threadKey);
  if (memory || submission.memory) {
    if (memory && memory === submission.memory) memory.nonce = nonce;
    return;
  }
  if (
    readComposerDraft(threadKey) === submission.text &&
    readBindingRecord(threadKey) === submission.bindingRecord
  )
    writeComposerRetryNonce(threadKey, nonce);
}

let sendingWork = false;
let attachmentWork = false;

/**
 * The shell reports work a reload would lose: a send (typed or spoken) until the server answers,
 * or picked attachments, which live only in memory.
 */
export function setComposerUnsavedWork(work: { sending: boolean; attachments: boolean }): void {
  sendingWork = work.sending;
  attachmentWork = work.attachments;
}

/** A pending send, attachments or a draft that could not be saved. */
export function composerHoldsUnsavedWork(): boolean {
  return composerBlocksRequiredReload() || attachmentWork;
}

/** Even a required update must wait for pending sends and drafts held only in memory. */
export function composerBlocksRequiredReload(): boolean {
  return (
    pendingSubmissions.size > 0 ||
    sendingWork ||
    unsavedDrafts.size > 0 ||
    tabDrafts.some(({ drafts }) => drafts.size > 0)
  );
}

/**
 * Unsaved composer work, or saved text in any composer that has not been sent. A question card's
 * saved answers do not count: a reload restores them, and nobody may open that card again.
 */
export function hasUnsentComposerDraft(storage: Storage | null = null): boolean {
  if (composerHoldsUnsavedWork()) return true;
  try {
    const drafts = storage ?? localStorage;
    for (let index = 0; index < drafts.length; index++) {
      const key = drafts.key(index);
      if (!key?.startsWith(COMPOSER_DRAFT_STORAGE_PREFIX) || !drafts.getItem(key)) continue;
      if (!key.startsWith(composerDraftStorageKey(ASK_DRAFT_PREFIX))) return true;
    }
  } catch {
    // Without storage the draft lives only in memory, so treat it as unsent.
    return true;
  }
  return false;
}

// The microphone has one recording at a time. Its result can outlive the composer.
let recording: { key: string } | undefined;
export function beginDraftDictation(key: string) {
  const current = { key };
  recording = current;
  return () => recording === current;
}

let deletions: BroadcastChannel | undefined;

/** Only a confirmed deletion invalidates drafts in other tabs. Roster changes include archives. */
export function syncDraftDeletions(discardAttachments: (id: string) => void) {
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel("rakazo.deleted-chat");
  } catch {
    // A restricted browser still handles deletions in this tab.
    return;
  }
  deletions = channel;
  channel.onmessage = ({ data }) => {
    if (typeof data !== "string" || !/^(bot|group):[^:]+$/.test(data)) return;
    forgetChat(data);
    discardAttachments(data.slice(data.indexOf(":") + 1));
  };
  return () => {
    channel.close();
    if (deletions === channel) deletions = undefined;
  };
}

export function forgetBotDrafts(botId: string, removedGroupIds: readonly string[] = []) {
  forgetUnsavedDrafts({ botId });
  for (const groupId of removedGroupIds) forgetUnsavedDrafts({ groupId });
}

/** A deleted chat no longer has an in-memory draft to protect from a reload. */
export function forgetUnsavedDrafts(target: Parameters<typeof composerDraftKey>[0]): void {
  const chat = composerDraftKey(target);
  forgetChat(chat);
  deletions?.postMessage(chat);
}

/** Clearing a chat removes its question cards, so their unsent answers go too. */
export function forgetAskDrafts(chat: Parameters<typeof composerDraftKey>[0]): void {
  removeStoredDrafts((key) => key.startsWith(askDraftKey(chat, "")));
}

// A send can settle before the roster unmounts a deleted chat's composer.
const deletedChats = new Set<string>();
export function chatWasDeleted(threadKey: string) {
  return deletedChats.has(threadKey.split(":", 2).join(":"));
}

function forgetChat(chat: string) {
  deletedChats.add(chat);
  const belongs = (key: string) =>
    key === chat || key.startsWith(`${chat}:`) || key.startsWith(`${ASK_DRAFT_PREFIX}${chat}:`);
  removeStoredDrafts(belongs);
  if (recording && belongs(recording.key)) recording = undefined;
  for (const key of pendingSubmissions.keys()) {
    if (belongs(key)) pendingSubmissions.delete(key);
  }
  for (const { drafts, write } of tabDrafts) {
    for (const key of drafts.keys()) {
      if (belongs(key)) write(key, []);
    }
  }
  for (const key of unsavedDrafts.keys()) {
    if (belongs(key)) unsavedDrafts.delete(key);
  }
}

/** Signing out leaves no saved draft, its mentions or its retry nonce for whoever uses this browser next. */
export function clearComposerDrafts(): void {
  deletedChats.clear();
  for (const { drafts, write } of tabDrafts) {
    for (const key of drafts.keys()) write(key, []);
  }
  forgetMemoryDrafts();
  removeStoredDrafts(() => true);
}

function forgetMemoryDrafts(): void {
  recording = undefined;
  pendingSubmissions.clear();
  unsavedDrafts.clear();
  for (const { drafts } of tabDrafts) drafts.clear();
}

const DRAFT_OWNER_STORAGE_KEY = "rakazo.composerDraftOwner";
// Apart from the saved owner, which another tab can change and full storage cannot record.
let memoryDraftOwner: string | undefined;

/**
 * Removes the drafts of another account whose session ended without a sign-out. The same
 * account keeps its drafts, as do drafts from releases that recorded no owner.
 */
export function claimComposerDrafts(userId: string): void {
  if (memoryDraftOwner !== undefined && memoryDraftOwner !== userId) forgetMemoryDrafts();
  memoryDraftOwner = userId;
  try {
    const owner = localStorage.getItem(DRAFT_OWNER_STORAGE_KEY);
    if (owner === userId) return;
    if (owner !== null) removeStoredDrafts(() => true);
    localStorage.setItem(DRAFT_OWNER_STORAGE_KEY, userId);
  } catch {
    // Without storage, drafts live only in memory.
  }
}

function removeStoredDrafts(matches: (threadKey: string, prefix: string) => boolean) {
  const prefixes = [
    COMPOSER_DRAFT_STORAGE_PREFIX,
    COMPOSER_BINDINGS_STORAGE_PREFIX,
    COMPOSER_NONCE_STORAGE_PREFIX,
    LEGACY_COMPOSER_SEND_STORAGE_PREFIX,
  ];
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
    for (const key of keys) {
      if (!key) continue;
      const prefix = prefixes.find((candidate) => key.startsWith(candidate));
      if (prefix && matches(key.slice(prefix.length), prefix)) localStorage.removeItem(key);
    }
  } catch {
    // Storage may be unavailable.
  }
}

export function subscribeComposerDraftAccepted(
  threadKey: string,
  listener: (text: string) => void,
): () => void {
  let listeners = acceptedListeners.get(threadKey);
  if (!listeners) {
    listeners = new Set();
    acceptedListeners.set(threadKey, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) acceptedListeners.delete(threadKey);
  };
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function getLocalStorage(): DraftStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function composerDraftStorageKey(threadKey: string): string {
  return `${COMPOSER_DRAFT_STORAGE_PREFIX}${threadKey}`;
}

export function composerDraftBindingsKey(threadKey: string): string {
  return `${COMPOSER_BINDINGS_STORAGE_PREFIX}${threadKey}`;
}

function composerNonceStorageKey(threadKey: string): string {
  return `${COMPOSER_NONCE_STORAGE_PREFIX}${threadKey}`;
}

/**
 * Moves a draft saved under the earlier `bot:<id>` key into `bot:<id>:<threadId>` once,
 * only when the thread-qualified key has nothing yet, so an upgrade keeps unsent words and
 * a later mode switch into another thread never pulls them over.
 */
function migrateLegacyBotDraft(threadKey: string, storage: DraftStorage): void {
  const legacy = legacyBotDraftKey(threadKey);
  if (!legacy) return;
  if (storage.getItem(composerDraftStorageKey(threadKey)) !== null) return;
  const legacyDraft = storage.getItem(composerDraftStorageKey(legacy));
  if (legacyDraft === null) return;
  storage.setItem(composerDraftStorageKey(threadKey), legacyDraft);
  storage.removeItem(composerDraftStorageKey(legacy));
  const legacyBindings = storage.getItem(composerDraftBindingsKey(legacy));
  if (legacyBindings !== null) {
    storage.setItem(composerDraftBindingsKey(threadKey), legacyBindings);
    storage.removeItem(composerDraftBindingsKey(legacy));
  }
  const legacyNonce = storage.getItem(composerNonceStorageKey(legacy));
  if (legacyNonce !== null) {
    storage.setItem(composerNonceStorageKey(threadKey), legacyNonce);
    storage.removeItem(composerNonceStorageKey(legacy));
  }
}

/**
 * The nonce of a send that ended without its answer, kept beside a draft the
 * user has not touched, so an unchanged retry is recognized as the same
 * message instead of creating a duplicate.
 */
export function readComposerRetryNonce(
  threadKey: string,
  storage: DraftStorage | null = getLocalStorage(),
): string | null {
  const memory = unsavedDrafts.get(threadKey);
  if (memory) return memory.nonce ?? null;
  if (!storage || !threadKey) return null;
  try {
    migrateLegacyBotDraft(threadKey, storage);
    return storage.getItem(composerNonceStorageKey(threadKey));
  } catch {
    return null;
  }
}

const knownCleanNonces = new WeakMap<DraftStorage, Set<string>>();
const knownCleanBindings = new WeakMap<DraftStorage, Set<string>>();

function storageKeySet(map: WeakMap<DraftStorage, Set<string>>, storage: DraftStorage) {
  let set = map.get(storage);
  if (!set) {
    set = new Set();
    map.set(storage, set);
  }
  return set;
}

function removeStorageItemIfNeeded(
  storage: DraftStorage,
  key: string,
  cleanMap: WeakMap<DraftStorage, Set<string>>,
) {
  const clean = storageKeySet(cleanMap, storage);
  if (clean.has(key)) return;
  storage.removeItem(key);
  clean.add(key);
}

/** A null nonce clears it; writes are best-effort, like the draft itself. */
export function writeComposerRetryNonce(
  threadKey: string,
  nonce: string | null,
  storage: DraftStorage | null = getLocalStorage(),
): void {
  const memory = unsavedDrafts.get(threadKey);
  if (memory) memory.nonce = nonce ?? undefined;
  if (!storage || !threadKey || memory) return;
  try {
    const key = composerNonceStorageKey(threadKey);
    if (nonce === null) removeStorageItemIfNeeded(storage, key, knownCleanNonces);
    else {
      storageKeySet(knownCleanNonces, storage).delete(key);
      storage.setItem(key, nonce);
    }
  } catch {
    // The in-memory nonce still covers the retry while this chat stays open.
  }
}

function readBindingRecord(threadKey: string, storage = getLocalStorage()): string | null {
  try {
    return storage?.getItem(composerDraftBindingsKey(threadKey)) ?? null;
  } catch {
    return null;
  }
}

function decodeBindings(text: string, raw: string) {
  try {
    const record = JSON.parse(raw);
    if (record?.version === 1 && record.text === text)
      return validateComposerMentionBindings(text, record.bindings);
  } catch {
    // A partial or obsolete record cannot identify a mention.
  }
  return null;
}

/** Bindings are optional metadata; a stale record must never replace the raw text. */
export function readComposerDraftBindings(
  threadKey: string,
  storage: DraftStorage | null = getLocalStorage(),
): ComposerMentionBinding[] {
  const unsaved = unsavedDrafts.get(threadKey);
  if (unsaved) return [...unsaved.bindings];
  if (!storage || !threadKey) return [];
  const key = composerDraftBindingsKey(threadKey);
  try {
    migrateLegacyBotDraft(threadKey, storage);
    const raw = readBindingRecord(threadKey, storage);
    if (!raw) return [];
    const bindings = decodeBindings(readComposerDraft(threadKey, storage), raw);
    if (!bindings) storage.removeItem(key);
    return bindings ?? [];
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      /* The in-memory draft remains usable. */
    }
    return [];
  }
}

export function readComposerDraft(
  threadKey: string,
  storage: DraftStorage | null = getLocalStorage(),
): string {
  return unsavedDrafts.get(threadKey)?.text ?? readStoredDraft(threadKey, storage);
}

function readStoredDraft(threadKey: string, storage: DraftStorage | null): string {
  if (!storage || !threadKey) return "";
  try {
    migrateLegacyBotDraft(threadKey, storage);
    return storage.getItem(composerDraftStorageKey(threadKey)) ?? "";
  } catch {
    return "";
  }
}

function bindingRecordFor(text: string, bindings: readonly ComposerMentionBinding[]) {
  return bindings.length ? JSON.stringify({ version: 1, text, bindings }) : null;
}

export function writeComposerDraft(
  threadKey: string,
  draft: string,
  storage: DraftStorage | null = getLocalStorage(),
  bindings?: readonly ComposerMentionBinding[],
  editing?: Draft,
): void {
  if (!threadKey || chatWasDeleted(threadKey)) return;
  const pending = pendingSubmissions.get(threadKey);
  pendingSubmissions.delete(threadKey);
  if (!storage && !draft) {
    unsavedDrafts.delete(threadKey);
    return;
  }
  const previous = unsavedDrafts.get(threadKey);
  if (previous?.text === draft) bindings ??= previous.bindings;
  const unchanged =
    bindings === undefined && !previous && draft && draft === readStoredDraft(threadKey, storage);
  const savedBindings = unchanged ? readComposerDraftBindings(threadKey, storage) : [];
  const memory: MemoryDraft = {
    text: draft,
    bindings: bindings ?? savedBindings,
    superseded: previous?.superseded,
  };
  unsavedDrafts.set(threadKey, memory);
  if (!storage) return;
  let textWritten = false;
  try {
    // Plain-text callers preserve bindings only when they are resubmitting the
    // unchanged draft. New text without bindings cannot inherit old identities,
    // and a changed draft no longer matches the nonce its predecessor left.
    if (!unchanged)
      removeStorageItemIfNeeded(storage, composerNonceStorageKey(threadKey), knownCleanNonces);
    if (draft.length === 0) storage.removeItem(composerDraftStorageKey(threadKey));
    else storage.setItem(composerDraftStorageKey(threadKey), draft);
    textWritten = true;
    const bindingsKey = composerDraftBindingsKey(threadKey);
    const record = bindings && draft && bindingRecordFor(draft, bindings);
    if (record) {
      storageKeySet(knownCleanBindings, storage).delete(bindingsKey);
      storage.setItem(bindingsKey, record);
    } else if (!unchanged) {
      removeStorageItemIfNeeded(storage, bindingsKey, knownCleanBindings);
    }
    unsavedDrafts.delete(threadKey);
  } catch {
    // A failed edit replaces only the version this composer actually displayed.
    const stored = readStoredDraft(threadKey, storage);
    const bindingRecord = readBindingRecord(threadKey, storage);
    // Removing stale metadata may fail after the text itself was saved or cleared.
    if (textWritten && !draft) {
      unsavedDrafts.delete(threadKey);
    } else if (
      pending &&
      !pending.memory &&
      stored === savedDraftOf(pending) &&
      bindingRecord === pending.bindingRecord
    ) {
      // The composer clears optimistically, but the previous send still owns this saved revision.
      memory.superseded = { text: stored, bindingRecord };
    } else if (stored === draft && (textWritten || !bindingRecord || unchanged)) {
      memory.superseded = { text: stored, bindingRecord };
    } else if (
      !previous &&
      editing &&
      stored === editing.text &&
      JSON.stringify(bindingRecord ? decodeBindings(stored, bindingRecord) : []) ===
        JSON.stringify(validateComposerMentionBindings(stored, editing.bindings))
    ) {
      memory.superseded = { text: stored, bindingRecord };
    }
  }
}

const composerOffers = createKeyedListeners<string>();

/** Text a card in the chat hands to that chat's composer; the person still sends it. */
export const offerComposerText = composerOffers.emit;
export const subscribeComposerOffer = composerOffers.subscribe;

/** Hands what a card offers the whole chat to the composer of the thread on screen. */
export function forwardComposerOffers(chatKey: string, draftKey: string): () => void {
  if (chatKey === draftKey) return () => {};
  return subscribeComposerOffer(chatKey, (text) => offerComposerText(draftKey, text));
}
