import { describe, expect, it } from "vitest";
import { matchDepth, ThreadJumpAnchor } from "./thread-jump.js";

describe("ThreadJumpAnchor", () => {
  it("scrolls to the matched message and ignores a provisional zero from a later row", () => {
    const anchor = new ThreadJumpAnchor();
    anchor.begin("message-4");

    expect(anchor.onMessageLayout("message-4", 0, 3, 120)).toBeNull();
    expect(anchor.holds()).toBe(true);
    expect(anchor.onMessageLayout("message-4", 640, 3, 120)).toBe(520);
    expect(anchor.align(140)).toBe(500);
  });

  it("accepts the top of the page when the match is the first row", () => {
    const anchor = new ThreadJumpAnchor();
    anchor.begin("message-1");

    expect(anchor.onMessageLayout("message-1", 0, 0, 24)).toBe(0);
  });

  it("stops reapplying once the reader takes over", () => {
    const anchor = new ThreadJumpAnchor();
    anchor.begin("message-4");
    anchor.onMessageLayout("message-4", 640, 3, 120);

    anchor.release();
    expect(anchor.holds()).toBe(false);
    expect(anchor.align(120)).toBeNull();
    expect(anchor.onMessageLayout("message-4", 800, 3, 120)).toBeNull();
  });

  it("blocks paging only while a drawn match has no offset", () => {
    const anchor = new ThreadJumpAnchor();
    anchor.begin("message-4");

    expect(anchor.blocksPaging(true, 120)).toBe(true);
    expect(anchor.blocksPaging(false, 120)).toBe(false);

    anchor.onMessageLayout("message-4", 640, 3, 120);
    expect(anchor.blocksPaging(true, 120)).toBe(false);
  });

  it("keeps the words found in the room above the keyboard as it opens and closes", () => {
    const anchor = new ThreadJumpAnchor();
    const [top, header, height, depth] = [1000, 100, 600, 0.9];
    anchor.begin("message-4", depth);
    anchor.onMessageLayout("message-4", top, 3, header, height);

    expect(anchor.align(header, 650)).toBe(top - header);
    const above = anchor.align(header, 300) ?? 0;
    const wordY = top + depth * height - above;
    expect(wordY).toBeGreaterThan(header);
    expect(wordY).toBeLessThan(header + 300);
    expect(anchor.align(header, 650)).toBe(top - header);
  });

  it("opens a message at its top when no words were looked for, however little room there is", () => {
    const anchor = new ThreadJumpAnchor();
    anchor.begin("message-4");
    anchor.onMessageLayout("message-4", 1000, 3, 100, 600);
    expect(anchor.align(100, 300)).toBe(900);
  });

  it("does not hold a thread opened with no message", () => {
    const anchor = new ThreadJumpAnchor();
    anchor.begin(null);
    expect(anchor.holds()).toBe(false);
    expect(anchor.onMessageLayout("message-1", 400, 1, 120)).toBeNull();
  });
});

describe("matchDepth", () => {
  const depth = (text: string, words = "heron") =>
    matchDepth({ id: "m", seq: 1, role: "bot", blocks: [{ kind: "text", text }] }, words);

  it("tells how far down the shown text the words are", () => {
    expect(depth(`${"reed ".repeat(20)}**Heron** ${"reed ".repeat(20)}`)).toBeCloseTo(0.5, 1);
    expect(depth(`[reed](https://example.test/${"a".repeat(500)}) heron`)).toBeCloseTo(0.5, 1);
  });

  it("opens at the top when the text does not tell the height, or lacks the words", () => {
    const prose = "reed ".repeat(20);
    expect(depth(`| a |\n| - |\n| b |\n\n${prose}heron`)).toBe(0);
    expect(depth(`${prose}\n\n- list\n\n  \`\`\`\n  code\n  \`\`\`\n\nheron`)).toBe(0);
    expect(depth(prose)).toBe(0);
  });
});
