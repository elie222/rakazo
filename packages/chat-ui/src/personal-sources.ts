import type {
  MeetingCalendarAccount,
  PersonalOption,
  PrivateSuggestion,
  ProactiveOverview,
  RpcInput,
  SourceChoice,
} from "@rakazo/contracts";
import { ROUTINE_WATCH_DEFAULT_MINUTES, WatchInterval } from "@rakazo/contracts";
import { useState } from "react";
import { useTimeout } from "./use-timeout.js";

const fresh = { username: "", password: "", serverUrl: "" };
export function usePersonalSources(botId: string, overview: ProactiveOverview | undefined) {
  const [account, updateAccount] = useState<MeetingCalendarAccount>(fresh);
  const [choices, setChoices] = useState<SourceChoice[]>();
  const [options, setOptions] = useState<PersonalOption[]>();
  const [adding, setAdding] = useState(false);
  const [manual, setManual] = useState(false);
  const [selected, select] = useState("");
  const [interval, setIntervalText] = useState(String(ROUTINE_WATCH_DEFAULT_MINUTES));
  const [review, setReview] = useState<{
    input: RpcInput<"proactive/open">;
    detail: PrivateSuggestion | null;
  }>();
  const [expired, expire] = useState(0);
  const items =
    overview?.items.filter((item) => item.expiresAt > Math.max(Date.now(), expired)) ?? [];
  const next = items[0]?.expiresAt;
  useTimeout(() => expire(Date.now()), next ? Math.max(1, next - Date.now()) : null);
  const activeItem = items.find(
    (i) => i.id === review?.input.itemId && i.sourceId === review.input.sourceId,
  );
  const [draft, setDraft] = useState("");
  const [editing, edit] = useState<string>();
  const source = overview?.sources.find((s) => s.id === editing);
  const [alert, setAlert] = useState(false);
  const [start, setStart] = useState("9");
  const [end, setEnd] = useState("19");
  function setAccount(next: MeetingCalendarAccount) {
    updateAccount(next);
    setChoices(undefined);
    select("");
  }
  function reset() {
    setAccount(fresh);
    setOptions(undefined);
    setAdding(false);
    setManual(false);
    setReview(undefined);
    setDraft("");
    edit(undefined);
    setIntervalText(String(ROUTINE_WATCH_DEFAULT_MINUTES));
  }
  function settings(id: string) {
    const row = overview?.sources.find((s) => s.id === id);
    if (!row) return;
    edit(id);
    setIntervalText(String(row.everyMinutes ?? ROUTINE_WATCH_DEFAULT_MINUTES));
    setAlert(!!row.hours);
    setStart(String(row.hours?.start ?? 9));
    setEnd(String(row.hours?.end ?? 19));
  }
  const option = manual ? undefined : options?.find((o) => o.id === selected);
  const periodic = source ? source.everyMinutes !== null : option?.kind !== "bot";
  const everyMinutes = periodic ? Number(interval) : undefined;
  const valid =
    !periodic || (/^\d+$/u.test(interval) && WatchInterval.safeParse(everyMinutes).success);
  const hours = alert ? { start: Number(start), end: Number(end) } : null;
  const validHours =
    !alert ||
    (/^\d+$/u.test(start) &&
      /^\d+$/u.test(end) &&
      Number(start) < Number(end) &&
      Number(end) <= 24);
  const replace = !!overview?.replaceRequired;
  const change = (action: RpcInput<"proactive/change">["action"]) => ({
    botId,
    sourceId: editing ?? "",
    action,
  });
  const enable: RpcInput<"proactive/enable"> = {
    botId,
    optionId: selected,
    consentKey: option?.consent?.key,
    everyMinutes,
    replace,
  };
  const connect: RpcInput<"proactive/connect"> = {
    botId,
    account,
    calendarId: selected,
    everyMinutes,
    replace,
  };
  function show(detail: PrivateSuggestion | null, input: RpcInput<"proactive/open">) {
    setReview({ detail, input });
    setDraft(detail?.draft ?? "");
  }
  return {
    items,
    activeItem,
    activeDetail: activeItem ? review?.detail : null,
    account,
    setAccount,
    choices,
    setChoices,
    options,
    setOptions,
    adding,
    setAdding,
    manual,
    setManual,
    selected,
    select,
    interval,
    setIntervalText,
    reviewing: !!review,
    show,
    draft,
    setDraft,
    reset,
    settings,
    source,
    alert,
    setAlert,
    start,
    setStart,
    end,
    setEnd,
    option,
    periodic,
    everyMinutes,
    valid,
    hours,
    validHours,
    canSaveHours:
      validHours && (hours?.start !== source?.hours?.start || hours?.end !== source?.hours?.end),
    replace,
    change,
    connect,
    enable,
  };
}
