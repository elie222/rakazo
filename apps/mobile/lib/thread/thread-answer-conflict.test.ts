import { loginAnswerValue } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { hapticSuccess } from "../native/haptics";
import { answerThreadMessage } from "./thread-answer";

vi.mock("../native/haptics", () => ({ hapticSuccess: vi.fn() }));

it.each([true, false])(
  "reconciles a rejected login only in its original chat (current: %s)",
  async (current) => {
    const fields = [
      { label: "Email", value: "demo@example.test", hidden: false },
      { label: "Password", value: "example-password", hidden: true },
    ];
    expect(loginAnswerValue(["Email", "Password"], { answer: "", fields })).toBeDefined();
    const conflict = Object.assign(new Error("This prompt is no longer awaiting an answer"), {
      code: "CONFLICT",
      status: 409,
    });
    const rpc = vi.fn().mockRejectedValue(conflict);
    const refresh = vi.fn().mockRejectedValue(new Error("offline"));
    await expect(
      answerThreadMessage(
        {
          botId: "bot-1",
          groupId: undefined,
          readOnly: false,
          rpc,
          isCurrentTarget: () => current,
          isFocused: () => true,
          refresh,
          markRead: vi.fn(),
        },
        { id: "message-1", runId: "run-1" },
        "",
        fields,
      ),
    ).rejects.toBe(conflict);
    expect(refresh).toHaveBeenCalledTimes(current ? 1 : 0);
    expect(rpc).toHaveBeenCalledOnce();
    expect(hapticSuccess).not.toHaveBeenCalled();
  },
);
