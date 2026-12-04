/**
 * Carries this computer's clipboard (the person's PC) over to the remote computer's screen in
 * control, so the keys they press there paste what they copied here. Keys are never touched: the
 * screen sends Ctrl+V, Shift+Insert and the rest exactly as pressed, and the remote programs paste
 * their own clipboard, which this keeps up to date.
 *
 * A page cannot watch the clipboard, so it is read when the person comes back to the screen: when
 * control starts, when this window gets focus or becomes visible again, when focus moves onto the
 * screen's frame, and when the screen says its own window got focus, which is all this window hears
 * when the person returns to a screen that kept the focus. Text that differs from the last text
 * read goes to the frame, which gives it to the remote computer unless it already holds it. When
 * the screen says a copy made on the computer reached this clipboard, or that the computer's
 * clipboard changed to text this clipboard refused, the last text read no longer describes what the
 * computer holds, so it is forgotten, and a read still out from before is dropped and made again.
 *
 * A read the screen asked for is always answered, even with no text to offer: the screen keeps a
 * computer copy this clipboard refused until it learns what this clipboard holds. A clipboard with
 * no text is answered { rakazoClipboardEmpty: true }, and a read that cannot be made
 * { rakazoClipboardUnread: true }, and the screen then writes the copy here itself, over whatever
 * this clipboard holds.
 *
 * Reading can be refused, by a permission the person turned down or a window without focus; the
 * person sees nothing of it. A read is never started while one is still out, so a permission
 * prompt is asked at most once per return, and a refused read is not retried until a moment later,
 * so a prompt's own focus changes cannot ask again.
 *
 * Only a refusal that lasts is answered { rakazoClipboardUnread: true }: reading turned down, a
 * prompt turned away, or a browser that cannot say whether it may read. A read refused while
 * reading is allowed was refused only because this window had no focus yet, as when the person
 * comes back from another tab, and this clipboard may hold text they copied there, which must not
 * be written over. That read the screen asked for is answered by one more read a moment later, or
 * else by the read at the person's next return.
 */

/** How long a refused read keeps the next return from asking again. */
export const REFUSED_READ_PAUSE_MS = 1000;

type ClipboardReader = { readText: () => Promise<string> };
/** A read's text, or how lasting the refusal that kept it from being made is. */
type ReadResult = { text: string } | { refused: "lasting" | "passing" };
type PermissionsReader = {
  query: (descriptor: PermissionDescriptor) => Promise<{ state: string }>;
};

export type HostClipboardOptions = {
  /** The screen frame in control, or null while none is mounted. */
  frame: () => HTMLIFrameElement | null;
  clipboard?: ClipboardReader | null;
  permissions?: PermissionsReader | null;
  windowTarget?: Window;
  documentTarget?: Document;
  now?: () => number;
};

/** What the screen is told when a read it asked for found no text to offer. */
type NoTextAnswer = { rakazoClipboardEmpty: true } | { rakazoClipboardUnread: true };

/** Whether the screen's message asks for the clipboard to be checked again. */
function asksForCheck(data: unknown) {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { rakazoClipboardCheck?: unknown }).rakazoClipboardCheck === true
  );
}

/**
 * Whether the screen says the computer's clipboard changed: a copy made there is now on this
 * clipboard, or this clipboard refused it.
 */
function saysChanged(data: unknown) {
  if (typeof data !== "object" || data === null) return false;
  const message = data as { rakazoClipboardCopied?: unknown; rakazoClipboardChanged?: unknown };
  return message.rakazoClipboardCopied === true || message.rakazoClipboardChanged === true;
}

export type HostClipboard = {
  /**
   * A new screen page loaded. It knows nothing of what the last one was given, even in the same
   * frame, so the clipboard is read and offered to it again.
   */
  pageLoaded: () => void;
  stop: () => void;
};

const NOTHING: HostClipboard = { pageLoaded: () => {}, stop: () => {} };

/** Starts carrying the clipboard and reads it once now. */
export function attachHostClipboard({
  frame,
  clipboard = globalThis.navigator?.clipboard ?? null,
  permissions = globalThis.navigator?.permissions ?? null,
  windowTarget = window,
  documentTarget = document,
  now = Date.now,
}: HostClipboardOptions): HostClipboard {
  if (typeof clipboard?.readText !== "function") return NOTHING;
  const reader = clipboard;
  let stopped = false;
  let reading = false;
  let refusedAt: number | null = null;
  // The last text read here, and the frame window it was offered to. A new frame, or a new page
  // in the same one, starts with nothing sent.
  let last: string | null = null;
  let lastPage: Window | null = null;
  // Moves on whenever the computer's clipboard changes, so a read begun before that is not trusted
  // after it.
  let generation = 0;
  // The screen asked for a read that has not been answered yet.
  let asked = false;
  // Whether the last refused read was refused for good, not only for want of focus.
  let refusalLasts = false;
  // The one more read set for after a read refused for want of focus.
  let retry: ReturnType<typeof setTimeout> | null = null;

  /** The site's clipboard-read permission, or null when the browser cannot say. */
  async function readPermission() {
    try {
      // Not every browser's list of permission names has this one.
      const status = await permissions?.query({ name: "clipboard-read" as PermissionName });
      return status?.state ?? null;
    } catch {
      return null;
    }
  }

  async function readClipboard(): Promise<ReadResult> {
    // Turned down, no read can ask. A browser that cannot say still gets to answer the read itself.
    if ((await readPermission()) === "denied") return { refused: "lasting" };
    try {
      return { text: await reader.readText() };
    } catch {
      // With reading allowed, only a window without focus refuses it, which passes once the person
      // is back. A prompt turned away, or a browser that cannot say, stays so for this return.
      refusalLasts = (await readPermission()) !== "granted";
      refusedAt = now();
      return { refused: refusalLasts ? "lasting" : "passing" };
    }
  }

  /** Reads once more after a moment, for a read the screen asked for that is still unanswered. */
  function readAgainAfter(delay: number) {
    if (retry !== null) return;
    retry = setTimeout(
      () => {
        retry = null;
        if (asked) void check(true);
      },
      Math.max(0, delay),
    );
  }

  /** Tells the screen how the read it asked for went, when there is no text to offer it. */
  function answer(page: Window, message: NoTextAnswer) {
    if (!asked) return;
    asked = false;
    page.postMessage(message, "*");
  }

  /** Reads the clipboard; `again` is the one more read after a read refused for want of focus. */
  async function check(again = false) {
    if (stopped || reading || documentTarget.visibilityState === "hidden") return;
    const screen = frame()?.contentWindow;
    if (!screen) return;
    if (!again && refusedAt !== null && now() - refusedAt < REFUSED_READ_PAUSE_MS) {
      if (refusalLasts) answer(screen, { rakazoClipboardUnread: true });
      else if (asked) readAgainAfter(refusedAt + REFUSED_READ_PAUSE_MS - now());
      return;
    }
    reading = true;
    const started = generation;
    const read = await readClipboard();
    reading = false;
    const page = frame()?.contentWindow;
    if (stopped || !page) return;
    if ("refused" in read) {
      if (read.refused === "lasting") answer(page, { rakazoClipboardUnread: true });
      // The one more read does not set another, so a window left without focus is not polled.
      else if (asked && !again) readAgainAfter(REFUSED_READ_PAUSE_MS);
      return;
    }
    const { text } = read;
    refusedAt = null;
    // The computer's clipboard changed while this read was out, so the text may be one a computer
    // copy replaced since, which must not go over that copy. It is read again.
    if (started !== generation) {
      void check();
      return;
    }
    if (page !== lastPage) {
      lastPage = page;
      last = null;
    }
    if (!text) {
      answer(page, { rakazoClipboardEmpty: true });
      return;
    }
    // Text equal to the last offer is already the screen's answer.
    asked = false;
    if (text === last) return;
    last = text;
    page.postMessage({ rakazoClipboard: text }, "*");
  }

  const onFocus = () => void check();
  const onVisibility = () => {
    if (documentTarget.visibilityState === "visible") void check();
  };
  const onFocusIn = (event: FocusEvent) => {
    const screen = frame();
    if (screen && event.target === screen) void check();
  };
  const onMessage = (event: MessageEvent) => {
    const page = frame()?.contentWindow;
    if (!page || event.source !== page) return;
    // The computer no longer holds the text last read, so the next read is compared afresh, and
    // the same text copied here again still goes over. The screen keeps it from going back to a
    // computer that already holds it.
    if (saysChanged(event.data)) {
      last = null;
      generation += 1;
    } else if (asksForCheck(event.data)) {
      asked = true;
      void check();
    }
  };

  windowTarget.addEventListener("focus", onFocus);
  windowTarget.addEventListener("message", onMessage);
  documentTarget.addEventListener("visibilitychange", onVisibility);
  documentTarget.addEventListener("focusin", onFocusIn);
  void check();
  return {
    pageLoaded() {
      last = null;
      void check();
    },
    stop() {
      stopped = true;
      if (retry !== null) clearTimeout(retry);
      windowTarget.removeEventListener("focus", onFocus);
      windowTarget.removeEventListener("message", onMessage);
      documentTarget.removeEventListener("visibilitychange", onVisibility);
      documentTarget.removeEventListener("focusin", onFocusIn);
    },
  };
}
