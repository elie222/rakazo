import { useLingui } from "@lingui/react/macro";
import { Button, Input } from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { RefObject } from "react";
import { Suspense, useRef, useState } from "react";
import { lazyOverlay } from "../../../components/ErrorBoundary";
import { useEventListener } from "../../../lib/use-event-listener";
import { isComposingKey } from "../shell-shortcuts";

const ChatFindBar = lazyOverlay(() => import("./chat-find-bar").then((mod) => mod.ChatFindBar));

// Give a burst of keys one deadline across lazy loading, history and media. Check it
// on access so a delayed timer cannot replay old input after the tab wakes up.
function createPendingSteps() {
  const steps: (1 | -1)[] = [];
  let expires = 0;
  return () => {
    const now = performance.now();
    if (now >= expires) steps.length = 0;
    if (!steps.length) expires = now + 15_000;
    return steps;
  };
}

export function ChatFindOverlay({
  scope,
  inputRef,
  onClose,
  onSearchingChange,
}: {
  scope: RefObject<HTMLElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onSearchingChange: (searching: boolean) => void;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState("");
  const [pending] = useState(createPendingSteps);
  const step = useRef<((by: 1 | -1) => void) | null>(null);

  // On window, bubbling, so a menu or dialog that consumes Escape first keeps the bar open, and
  // the key closes it from anywhere in the chat, not only from inside the bar. Escape first
  // cancels a half-typed IME word; only a plain Escape closes the bar.
  useEventListener(window, "keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || isComposingKey(event)) return;
    event.preventDefault();
    onClose();
  });

  return (
    <search
      className="flex items-center gap-1 rounded-xl border border-border bg-popover p-1 shadow-md"
      data-testid="chat-find"
    >
      <Input
        ref={inputRef}
        type="search"
        aria-label={t`Find in chat`}
        placeholder={t`Find in chat`}
        value={query}
        autoFocus
        onChange={(event) => {
          pending().length = 0;
          setQuery(event.target.value);
          onSearchingChange(Boolean(event.target.value.trim()));
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !isComposingKey(event.nativeEvent)) {
            event.preventDefault();
            const by = event.shiftKey ? -1 : 1;
            if (step.current) step.current(by);
            else if (query.trim()) pending().push(by);
          }
        }}
        className="w-56 border-0 bg-transparent shadow-none focus-visible:ring-0"
      />
      <Suspense fallback={null}>
        <ChatFindBar
          scope={scope}
          query={query}
          stepRef={step}
          pending={pending}
          onClose={onClose}
        />
      </Suspense>
      <Button variant="ghost" size="icon-sm" aria-label={t`Close`} onClick={onClose}>
        <X size={16} strokeWidth={1.8} />
      </Button>
    </search>
  );
}
