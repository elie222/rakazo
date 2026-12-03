import { expect, it, vi } from "vitest";
import { parseNotchState } from "./notch.js";

vi.mock("electron", () => ({}));
vi.mock("../ipc/ipc.js", () => ({ handleIpc: vi.fn() }));

const avatar = { id: "a", color: "#FF781C", avatarSet: "rakazo", pose: "writing" };
const row = {
  chatKey: "bot:a",
  spaceId: "s1",
  title: "Maya",
  line: "Needs you",
  status: "waiting",
  avatar,
};
const photo = `data:image/webp;base64,${"A".repeat(100)}`;

it("keeps a well-formed state and caps its rows and a group's members", () => {
  const rows = Array.from({ length: 10 }, () => ({ ...row, members: Array(5).fill(avatar) }));
  const parsed = parseNotchState({ count: 10, waiting: 10, rows, more: 2, locale: "it" });
  expect(parsed?.rows).toHaveLength(8);
  expect(parsed?.rows[0]?.members).toHaveLength(3);
  expect(parsed).toMatchObject({ more: 2, locale: "it" });
});

it("drops what the Notch does not draw", () => {
  const rows = [{ ...row, secret: "x", avatar: { ...avatar, extra: 1 } }];
  expect(parseNotchState({ count: 1, waiting: 1, rows, token: "x" })).toEqual({
    count: 1,
    waiting: 1,
    rows: [{ ...row }],
  });
});

it("keeps a photo thumbnail and a shape, and refuses a photo that is too big", () => {
  const color = (value: string) => [{ ...row, avatar: { ...avatar, color: value } }];
  expect(parseNotchState({ count: 1, waiting: 0, rows: color(photo) })).not.toBeNull();
  expect(parseNotchState({ count: 1, waiting: 0, rows: color("#A97EFE::shape_3") })).not.toBeNull();
  const big = `data:image/webp;base64,${"A".repeat(40_001)}`;
  expect(parseNotchState({ count: 1, waiting: 0, rows: color(big) })).toBeNull();
});

it.each([
  null,
  "state",
  { count: -1, waiting: 0, rows: [] },
  { count: 1, waiting: 0, rows: [{ ...row, status: "done" }] },
  { count: 1, waiting: 0, rows: [{ ...row, line: "x".repeat(201) }] },
  { count: 1, waiting: 0, rows: [{ ...row, avatar: undefined }] },
  { count: 1, waiting: 0, rows: [{ ...row, avatar: { ...avatar, pose: "Not a pose" } }] },
  { count: 1, waiting: 0, rows: [{ ...row, avatar: { ...avatar, color: "url(javascript:1)" } }] },
  { count: 1, waiting: 0, rows: [{ ...row, spaceId: undefined }] },
  { count: 1, waiting: 0, rows: [{ ...row, spaceId: "../x" }] },
  { count: 1, waiting: 0, rows: [{ ...row, spaceId: "s".repeat(101) }] },
  { count: 1, waiting: 0, rows: [{ ...row, since: "yesterday-ish" }] },
])("rejects a malformed state (%j)", (state) => {
  expect(parseNotchState(state)).toBeNull();
});
