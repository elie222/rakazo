import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import MeetingsScreen from "../../app/meetings";
import { queryClient } from "../query/query";

type Meetings = {
  enabled: boolean;
  setupRequired?: "provider" | "space";
  meetings: {
    id: string;
    platform: string;
    status: string;
    transcriptAvailable: boolean;
    createdAt: string;
  }[];
};

const mocks = vi.hoisted(() => ({
  botId: "bot-1",
  record: undefined as string | undefined,
  bot: undefined as { id: string; spaceId: string; threadId: string; name: string } | undefined,
  push: vi.fn(),
  signal: undefined as (() => unknown) | undefined,
  list: {
    data: undefined as Meetings | undefined,
    error: null as Error | null,
    isFetching: false,
    refetch: vi.fn(),
  },
  calendar: { isFetching: false, refetch: vi.fn() },
  calendarRetry: false,
  joinError: null as Error | null,
  leaveError: null as Error | null,
  actions: new Map<string, () => void>(),
}));

vi.mock("./recording-device", () => ({
  mobileMeetingDevice: vi.fn(),
  useRecordingAccount: () => 0,
}));
vi.mock("../../components/meetings/in-person-meeting", () => ({
  InPersonMeeting: ({ bot }: { bot?: { name: string } }) => (
    <div data-testid="in-person-meeting">{bot ? bot.name : "library"}</div>
  ),
}));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../calls/call-session", () => ({ useCallActive: () => false }));
vi.mock("@rakazo/core", async (original) => ({
  ...(await original<typeof import("@rakazo/core")>()),
  showCalendarStatusRetry: () => mocks.calendarRetry,
}));
vi.mock("../platform/open-url", () => ({ openExternalUrl: vi.fn() }));
vi.mock("@rakazo/i18n/meeting", () => ({
  meetingSetup: () => ({
    title: "Join by link",
    description: "Setup needed",
    url: "https://example.com/setup",
  }),
  meetingPlatformLabel: () => "Example meeting",
  meetingStatusLabel: () => "Finished",
  meetingTime: () => "10:00",
}));
vi.mock("expo-router", () => ({
  useIsFocused: () => true,
  useLocalSearchParams: () => ({ botId: mocks.botId, record: mocks.record }),
  useRouter: () => ({ push: mocks.push }),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ActivityIndicator: ({ accessibilityLabel }: { accessibilityLabel: string }) => (
      <div role="progressbar" aria-label={accessibilityLabel} />
    ),
    ScrollView: View,
    Platform: {
      OS: "ios",
      select: <T,>(values: { ios?: T; default?: T }) => values.ios ?? values.default,
    },
    StyleSheet: { create: (styles: unknown) => styles },
    Text: ({
      children,
      accessibilityRole,
    }: {
      children?: ReactNode;
      accessibilityRole?: string;
    }) => <span role={accessibilityRole}>{children}</span>,
    View,
  };
});
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => {
    mocks.actions.set(label, onPress);
    return <button type="button">{label}</button>;
  },
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({
    children,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
  }) => <section aria-label={accessibilityLabel}>{children}</section>,
  SettingsInputRow: () => null,
  SettingsRow: ({
    title,
    value,
    onPress,
  }: {
    title: string;
    value?: string;
    onPress?: () => void;
  }) => {
    if (onPress) mocks.actions.set(title, onPress);
    return <div>{value ? `${title} ${value}` : title}</div>;
  },
}));
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (_kind: string, read: () => unknown, enabled: boolean) => {
    mocks.signal = enabled ? read : undefined;
  },
}));
vi.mock("../api/user-error", () => ({ errorText: (error: Error) => error.message }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../i18n/i18n", () => ({ useDateLocale: () => "en-US" }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: <T,>(factory: () => T) => factory(),
}));
vi.mock("../navigation/screen-header", () => ({ useScreenHeader: () => undefined }));
vi.mock("../query/query", async () => ({
  queryClient: new (await import("@tanstack/react-query")).QueryClient(),
  rpcQuery: (method: string) => ({ queryKey: [method] }),
  useSave: ({ onSaved }: { onSaved?: () => void }) => ({
    error: onSaved ? mocks.joinError : mocks.leaveError,
  }),
}));
vi.mock("../query/screen-query", () => ({
  useScreenQuery: ({ queryKey: [method] }: { queryKey: string[] }) =>
    method === "meetings/list"
      ? mocks.list
      : method === "bots/get"
        ? { data: mocks.bot, isFetching: !mocks.bot }
        : mocks.calendar,
}));

function render() {
  mocks.actions.clear();
  return renderToStaticMarkup(<MeetingsScreen />);
}

beforeEach(() => {
  mocks.botId = "bot-1";
  mocks.record = undefined;
  mocks.bot = undefined;
  mocks.push.mockReset();
  mocks.list.data = undefined;
  mocks.list.error = null;
  mocks.list.isFetching = false;
  mocks.list.refetch.mockReset();
  mocks.calendar.refetch.mockReset();
  mocks.calendarRetry = false;
  mocks.joinError = null;
  mocks.leaveError = null;
});

it("offers Retry after a failed first read and recovers when it succeeds", async () => {
  const retry = deferred<Meetings>();
  const read = vi
    .fn<() => Promise<Meetings>>()
    .mockRejectedValueOnce(new Error("Could not reach the server"))
    .mockImplementationOnce(() => retry.promise);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const observer = new QueryObserver(client, {
    queryKey: ["meetings/list"],
    queryFn: read,
    enabled: false,
  });
  const unsubscribe = observer.subscribe(({ data, error, isFetching }) =>
    Object.assign(mocks.list, { data, error, isFetching }),
  );
  mocks.list.refetch.mockImplementation((options) => observer.refetch(options));

  try {
    await observer.refetch();
    expect(render()).toContain('role="alert">Could not reach the server');
    mocks.actions.get("Retry")?.();
    expect(mocks.list.refetch).toHaveBeenCalledWith({ cancelRefetch: false });

    const loading = render();
    expect(loading).toContain('role="progressbar"');
    expect(loading).not.toContain("Retry");
    expect(loading).not.toContain('role="alert"');
    expect(mocks.calendar.refetch).not.toHaveBeenCalled();

    retry.resolve({ enabled: true, meetings: [] });
    await mocks.list.refetch.mock.results[0]?.value;
    const recovered = render();
    expect(recovered).toContain("Join meeting");
    expect(recovered).not.toContain("Recent meetings");
    expect(recovered).not.toContain("Retry");
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
    client.clear();
  }
});

it("does not offer first-read retry for cached data or a join failure", () => {
  mocks.list.data = { enabled: true, meetings: [] };
  mocks.list.error = new Error("Refresh failed");
  expect(render()).toContain('role="alert">Refresh failed');
  expect(mocks.actions.has("Retry")).toBe(false);

  mocks.joinError = new Error("Join failed");
  expect(render()).toContain('role="alert">Join failed');
  expect(mocks.actions.has("Retry")).toBe(false);
  mocks.joinError = null;
  mocks.leaveError = new Error("Leave failed");
  expect(render()).toContain('role="alert">Leave failed');
  expect(mocks.actions.has("Retry")).toBe(false);
});

it("offers setup instead of accepting links until joins are enabled", () => {
  mocks.list.data = { enabled: false, setupRequired: "provider", meetings: [] };
  expect(render()).toContain("Setup guide");
  expect(mocks.actions.has("Join meeting")).toBe(false);
  mocks.list.data.enabled = true;
  expect(render()).toContain("Join meeting");
  expect(mocks.actions.has("Setup guide")).toBe(false);
});

it("keeps unavailable state and calendar retry separate from the meetings retry", () => {
  mocks.botId = "";
  expect(render()).toContain("Meeting joins are unavailable.");
  expect(mocks.actions.has("Retry")).toBe(false);

  mocks.botId = "bot-1";
  mocks.list.data = { enabled: true, meetings: [] };
  mocks.calendarRetry = true;
  expect(render()).toContain("Could not load calendar Try again");
  expect(mocks.actions.has("Retry")).toBe(false);
  mocks.actions.get("Could not load calendar")?.();
  expect(mocks.calendar.refetch).toHaveBeenCalledTimes(1);
  expect(mocks.list.refetch).not.toHaveBeenCalled();
});

it("reads again when a meeting changes during the opening read", async () => {
  const opening = deferred<Meetings>();
  const read = vi
    .fn<() => Promise<Meetings>>()
    .mockReturnValueOnce(opening.promise)
    .mockResolvedValue({
      enabled: true,
      meetings: [
        {
          id: "meeting-1",
          platform: "zoom",
          status: "ready",
          transcriptAvailable: true,
          createdAt: "2026-01-01T10:00:00Z",
        },
      ],
    });
  const observer = new QueryObserver(queryClient, {
    queryKey: ["meetings/list"],
    queryFn: read,
  });
  const unsubscribe = observer.subscribe(({ data, error, isFetching }) =>
    Object.assign(mocks.list, { data, error, isFetching }),
  );
  mocks.list.refetch.mockImplementation((options) => observer.refetch(options));
  try {
    render();
    const refreshed = mocks.signal?.();
    opening.resolve({ enabled: true, meetings: [] });
    await refreshed;
    expect(render()).toContain("Recent meetings");
  } finally {
    unsubscribe();
    queryClient.clear();
  }
});

it("pushes the in-person recorder onto the native stack instead of replacing meetings in place", () => {
  mocks.bot = { id: "bot-1", spaceId: "space-1", threadId: "thread-1", name: "Notes" };
  mocks.list.data = { enabled: true, meetings: [] };
  expect(render()).toContain("Record in-person meeting");
  mocks.actions.get("Record in-person meeting")?.();
  expect(mocks.push).toHaveBeenCalledWith({
    pathname: "/meetings",
    params: { botId: "bot-1", record: "1" },
  });

  mocks.bot = undefined;
  mocks.record = "1";
  const pending = render();
  expect(pending).toContain('role="progressbar"');
  expect(pending).not.toContain("Join meeting");
});
