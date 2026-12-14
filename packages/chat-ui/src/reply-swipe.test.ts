import { expect, it } from "vitest";
import { canSwipeToReply, createReplySwipe } from "./reply-swipe";

const point = (pageX: number, pageY = 100) => ({ pageX, pageY });

it("requires a single, completed right swipe away from the screen edge", () => {
  const swipe = createReplySwipe();
  swipe.start(point(20), 1, 390);
  expect(swipe.end(point(120))).toBe(false);
  swipe.start(point(100), 2, 390);
  expect(swipe.end(point(180))).toBe(false);
  swipe.start(point(100), 1, 390);
  swipe.move(point(180));
  expect(swipe.end(point(125))).toBe(false);
  swipe.start(point(100), 1, 390);
  swipe.cancel();
  expect(swipe.end(point(180))).toBe(false);
  swipe.start(point(100), 1, 390);
  expect(swipe.end(point(180))).toBe(true);
  expect(swipe.end(point(180))).toBe(false);
});

it.each([point(70), point(105, 130)])(
  "does not turn a left swipe or scroll into a reply",
  (move) => {
    const swipe = createReplySwipe();
    swipe.start(point(100), 1, 390);
    swipe.move(move);
    expect(swipe.end(point(180))).toBe(false);
  },
);

it("ignores press re-entry until the finger lifts", () => {
  const swipe = createReplySwipe();
  swipe.start(point(160), 1, 390);
  swipe.move(point(50));
  swipe.start(point(100), 1, 390);
  expect(swipe.end(point(190))).toBe(false);
  swipe.start(point(100), 1, 390);
  expect(swipe.end(point(190))).toBe(true);
});

it("allows a short sent bubble to be swiped without reaching the screen edge", () => {
  const swipe = createReplySwipe();
  swipe.start(point(358), 1, 390);
  expect(swipe.end(point(370))).toBe(false);
  swipe.start(point(358), 1, 390);
  expect(swipe.end(point(383))).toBe(true);
});

it("accepts a stored channel message as a reply target", () => {
  expect(
    canSwipeToReply({
      id: "message-1",
      role: "user",
      blocks: [
        {
          kind: "channel_message",
          provider: "test",
          channelId: "channel",
          fromAddress: "sender",
          fromLabel: "Sender",
          text: "Hello",
        },
      ],
    }),
  ).toBe(true);
});
