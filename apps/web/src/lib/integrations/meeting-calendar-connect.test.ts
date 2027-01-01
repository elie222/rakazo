// @vitest-environment ctrl-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectMeetingCalendar } from "./meeting-calendar-connect";

describe("connectMeetingCalendar", () => {
  afterEach(() => {
    delete window.rakazoDesktop;
    vi.restoreAllMocks();
  });

  it("cleans up the callback wait when desktop oauth.open rejects", async () => {
    const release = vi.fn();
    window.rakazoDesktop = {
      platform: "darwin",
      oauth: {
        open: vi.fn(async () => {
          throw new Error("browser launch failed");
        }),
        onCallback: vi.fn(() => release),
      },
    } as unknown as NonNullable<Window["rakazoDesktop"]>;

    const rpc = {
      meetingCalendar: {
        begin: vi.fn(async () => ({
          authorizationUrl: "https://provider.example.com/authorize?state=st-1",
          state: "st-1",
        })),
        complete: vi.fn(),
      },
    } as never;

    const controller = new AbortController();
    const addSpy = vi.spyOn(AbortSignal.prototype, "addEventListener");

    await expect(connectMeetingCalendar(rpc, "bot-1", controller.signal)).rejects.toThrow(
      "browser launch failed",
    );

    expect(release).toHaveBeenCalledOnce();
    expect(addSpy).toHaveBeenCalledOnce();
    expect((addSpy.mock.instances[0] as AbortSignal).aborted).toBe(true);
  });
});
