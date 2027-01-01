// @vitest-environment ctrl-dom
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  useCountdown,
  useDismissOnModelChange,
  useDraft,
  useExpiredModelSignIn,
  useLatestGate,
  useNow,
  useTimeout,
  useVoiceChatDuration,
} from "./hooks";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Timeout(props: { callback: () => void; ms: number | null; restartKey?: unknown }) {
  useTimeout(props.callback, props.ms, props.restartKey);
  return null;
}

it("runs the latest callback once, without restarting the wait when the callback changes", () => {
  const first = vi.fn();
  const latest = vi.fn();
  act(() => root.render(<Timeout callback={first} ms={100} />));
  act(() => vi.advanceTimersByTime(60));
  act(() => root.render(<Timeout callback={latest} ms={100} />));
  act(() => vi.advanceTimersByTime(40));
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();
  act(() => vi.advanceTimersByTime(1_000));
  expect(latest).toHaveBeenCalledOnce();
});

it("starts the wait again when the delay or the restart key changes", () => {
  const callback = vi.fn();
  act(() => root.render(<Timeout callback={callback} ms={100} restartKey="a" />));
  act(() => vi.advanceTimersByTime(60));
  act(() => root.render(<Timeout callback={callback} ms={100} restartKey="b" />));
  act(() => vi.advanceTimersByTime(60));
  act(() => root.render(<Timeout callback={callback} ms={80} restartKey="b" />));
  act(() => vi.advanceTimersByTime(60));
  expect(callback).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(1);
  act(() => vi.advanceTimersByTime(20));
  expect(callback).toHaveBeenCalledOnce();
});

it("waits for nothing while the delay is null", () => {
  const callback = vi.fn();
  act(() => root.render(<Timeout callback={callback} ms={100} />));
  act(() => root.render(<Timeout callback={callback} ms={null} />));
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(1_000));
  expect(callback).not.toHaveBeenCalled();
});

it("never fires after unmount", () => {
  const callback = vi.fn();
  act(() => root.render(<Timeout callback={callback} ms={100} />));
  act(() => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(1_000));
  expect(callback).not.toHaveBeenCalled();
  root = createRoot(container);
});

function Now({ ms, seen }: { ms: number | null; seen: number[] }) {
  seen.push(useNow(ms));
  return null;
}

it("ticks every interval, pauses on null and catches up at once when it resumes", () => {
  vi.setSystemTime(1_000);
  const seen: number[] = [];
  act(() => root.render(<Now ms={100} seen={seen} />));
  act(() => vi.advanceTimersByTime(250));
  expect(seen.at(-1)).toBe(1_200);
  act(() => root.render(<Now ms={null} seen={seen} />));
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(1_000));
  expect(seen.at(-1)).toBe(1_200);
  act(() => root.render(<Now ms={100} seen={seen} />));
  expect(seen.at(-1)).toBe(2_250);
});

it("stops ticking after unmount", () => {
  const seen: number[] = [];
  act(() => root.render(<Now ms={100} seen={seen} />));
  act(() => root.unmount());
  const renders = seen.length;
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(1_000));
  expect(seen).toHaveLength(renders);
  root = createRoot(container);
});

it("ticks only the current voice chat between messages and returns to recorded time on hang-up", () => {
  const started = Date.now();
  let active = true;
  const listeners = new Set<() => void>();
  const clock = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    startedAt: (id: string) => (active && id === "current" ? started : null),
  };
  function Card({ id }: { id: string }) {
    const seconds = useVoiceChatDuration(
      {
        kind: "voiceChat",
        key: id,
        callId: id,
        messages: [],
        marker:
          active || id === "past"
            ? undefined
            : {
                id: "end",
                role: "bot",
                blocks: [{ kind: "voice_call", title: "Call", farewell: "", durationSeconds: 12 }],
              },
      },
      clock,
    );
    return <span>{seconds}</span>;
  }
  act(() =>
    root.render(
      <>
        <Card id="past" />
        <Card id="current" />
      </>,
    ),
  );
  act(() => vi.advanceTimersByTime(7000));
  expect(container.lastElementChild?.textContent).toBe("7");
  expect(container.firstElementChild?.textContent).toBe("0");
  act(() => {
    active = false;
    for (const listener of listeners) listener();
  });
  act(() => vi.advanceTimersByTime(8000));
  expect(container.lastElementChild?.textContent).toBe("12");
});

it("offers the expired sign-in, then a retry only once that connection is renewed", () => {
  const refetch = vi.fn(async () => undefined);
  let state: ReturnType<typeof useExpiredModelSignIn> | undefined;
  function SignIn({
    data,
    runId,
  }: {
    data: { id: string; reconnectRequired?: boolean }[];
    runId: string;
  }) {
    state = useExpiredModelSignIn({ data, refetch }, runId);
    return null;
  }
  const show = (data: { id: string; reconnectRequired?: boolean }[], runId = "run-1") =>
    act(() => root.render(<SignIn data={data} runId={runId} />));
  const expired = { id: "claude", reconnectRequired: true };

  // A list read before the failure must not pass for a renewed sign-in.
  show([{ id: "claude" }]);
  expect(refetch).toHaveBeenCalledOnce();
  expect(state).toEqual({ expired: undefined, renewed: false });
  show([expired]);
  expect(state).toEqual({ expired, renewed: false });
  show([]);
  expect(state).toEqual({ expired: undefined, renewed: false });
  show([{ id: "claude" }]);
  expect(state).toEqual({ expired: undefined, renewed: true });
  show([{ id: "claude" }], "run-2");
  expect(state).toEqual({ expired: undefined, renewed: false });
  show([expired, { id: "chatgpt", reconnectRequired: true }], "run-2");
  expect(state).toEqual({ expired: undefined, renewed: false });
});

it("useLatestGate invalidates in-flight attempts on scope change and unmount", () => {
  let gate!: ReturnType<typeof useLatestGate>;
  function Probe({ scope }: { scope: string }) {
    gate = useLatestGate(scope);
    return null;
  }
  act(() => root.render(<Probe scope="a" />));
  const first = gate.begin();
  expect(first()).toBe(true);

  act(() => root.render(<Probe scope="b" />));
  expect(first()).toBe(false);

  const second = gate.begin();
  expect(second()).toBe(true);

  act(() => root.render(null));
  expect(second()).toBe(false);
});

it("useDraft tracks edits during a save and resets when switching items", () => {
  let draft!: ReturnType<typeof useDraft<string>>;
  function Form({ itemId, initial }: { itemId: string; initial: string }) {
    draft = useDraft(initial, itemId);
    return null;
  }
  act(() => root.render(<Form itemId="a" initial="hello" />));
  expect(draft.value).toBe("hello");

  const unchanged = draft.beginSave();
  expect(unchanged()).toBe(true);
  act(() => draft.set("hello world"));
  expect(draft.value).toBe("hello world");
  expect(unchanged()).toBe(false);

  const beforeSwitch = draft.beginSave();
  act(() => root.render(<Form itemId="b" initial="next" />));
  expect(draft.value).toBe("next");
  expect(beforeSwitch()).toBe(false);
});

function Countdown({
  endsAt,
  seen,
  onStart,
}: {
  endsAt?: string;
  seen: (number | null)[];
  onStart: () => void;
}) {
  seen.push(useCountdown(endsAt, onStart));
  return null;
}

it("counts down only in the last minute before the end, telling the caller as it starts", () => {
  vi.setSystemTime(0);
  const seen: (number | null)[] = [];
  const onStart = vi.fn();
  const endsAt = new Date(3 * 60_000).toISOString();
  act(() => root.render(<Countdown endsAt={endsAt} seen={seen} onStart={onStart} />));
  expect(seen.at(-1)).toBeNull();
  act(() => vi.advanceTimersByTime(2 * 60_000));
  expect(onStart).toHaveBeenCalledOnce();
  expect(seen.at(-1)).toBe(60);
  act(() => vi.advanceTimersByTime(18_000));
  expect(seen.at(-1)).toBe(42);
  act(() => vi.advanceTimersByTime(42_000));
  expect(seen.at(-1)).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("useDismissOnModelChange dismisses only when the same bot switches models on the same run", () => {
  const onDismiss = vi.fn();
  function Probe(props: {
    botId?: string;
    runId: string | null;
    modelKey: string;
    shouldDismiss: boolean;
  }) {
    useDismissOnModelChange({ ...props, onDismiss });
    return null;
  }
  act(() => root.render(<Probe botId="bot-1" runId="run-1" modelKey="" shouldDismiss />));
  act(() =>
    root.render(<Probe botId="bot-1" runId="run-1" modelKey="openai-codex::gpt" shouldDismiss />),
  );
  expect(onDismiss).not.toHaveBeenCalled();

  act(() =>
    root.render(<Probe botId="bot-2" runId="run-2" modelKey="anthropic::sonnet" shouldDismiss />),
  );
  expect(onDismiss).not.toHaveBeenCalled();

  act(() =>
    root.render(<Probe botId="bot-2" runId="run-2" modelKey="openrouter::opus" shouldDismiss />),
  );
  expect(onDismiss).toHaveBeenCalledOnce();
});
