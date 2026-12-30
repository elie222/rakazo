import { describe, expect, it } from "vitest";
import { combineTranscript, joinTranscript } from "./transcript-merge.js";

describe("combineTranscript", () => {
  it("matches an accent sent precomposed in one session and combining in the next", () => {
    expect(combineTranscript("un caf\u00e9", "un cafe\u0301 demain")).toBe("un caf\u00e9 demain");
  });

  it("joins a short prefix that is not a whole word in the replayed text", () => {
    expect(combineTranscript("we", "welcome")).toBe("we welcome");
  });

  it("does not repeat a word when the replayed transcript adds a comma", () => {
    expect(combineTranscript("hello", "hello, world")).toBe("hello, world");
    expect(combineTranscript("hello", "Hello, world")).toBe("Hello, world");
  });

  it.each([["hello."], ["hello's world"], ["hello，world"]])(
    "treats punctuation after the retained word as a boundary (%s)",
    (speechText) => {
      expect(combineTranscript("hello", speechText)).toBe(speechText);
    },
  );

  it("keeps the replayed transcript when whitespace follows the retained words", () => {
    expect(combineTranscript("call me later", "Call me later and goodbye")).toBe(
      "Call me later and goodbye",
    );
  });

  it("still joins when the replayed text continues the retained token", () => {
    expect(combineTranscript("hello", "helloworld")).toBe("hello helloworld");
    expect(combineTranscript("hello", "hello2")).toBe("hello hello2");
    expect(combineTranscript("hello", "hello_world")).toBe("hello hello_world");
    expect(combineTranscript("na", "naïve")).toBe("na naïve");
    expect(combineTranscript("a", "a𐐀")).toBe("a a𐐀");
    expect(combineTranscript("a𐐀", "a𐐀 more")).toBe("a𐐀 more");
    expect(combineTranscript("a", "a\u0301gua")).toBe("a \u00e1gua");
  });

  it("does not repeat carried Japanese text in the restarted session", () => {
    expect(combineTranscript("今日は", "今日は天気")).toBe("今日は天気");
  });

  it("joins a partial Japanese overlap without a space", () => {
    expect(combineTranscript("昨日は雨。今日は", "今日は天気")).toBe("昨日は雨。今日は天気");
  });

  it("does not repeat carried Thai text in the restarted session", () => {
    expect(combineTranscript("สวัสดี", "สวัสดีครับ")).toBe("สวัสดีครับ");
  });

  it("joins unrelated CJK text without a space", () => {
    expect(combineTranscript("今日は", "明日")).toBe("今日は明日");
  });

  it("does not merge a one-character coincidence in Japanese", () => {
    expect(combineTranscript("今日", "日本の天気")).toBe("今日日本の天気");
  });

  it("merges a short overlap that starts a Japanese clause", () => {
    expect(combineTranscript("昨日は雨。今日", "今日は天気")).toBe("昨日は雨。今日は天気");
  });

  it("ignores the earlier session's closing punctuation when matching a replay", () => {
    expect(combineTranscript("please call me.", "call me later")).toBe("please call me later");
    expect(combineTranscript("call me.", "call me later")).toBe("call me later");
    expect(combineTranscript("call me.", "goodbye")).toBe("call me. goodbye");
  });

  it("matches a replay that repeats the punctuation before ignoring it", () => {
    expect(combineTranscript("今日は晴れ。", "晴れ。明日は雨")).toBe("今日は晴れ。明日は雨");
  });

  it("keeps the carried mark when the replay adds no words", () => {
    expect(combineTranscript("Are you coming?", "are you coming")).toBe("Are you coming?");
    expect(combineTranscript("Are you coming?", "coming")).toBe("Are you coming?");
    expect(combineTranscript("Are you coming?", "coming tonight")).toBe("Are you coming tonight");
  });

  it("compares replayed words after lowercasing even when their lengths change", () => {
    expect(combineTranscript("Visit İstanbul?", "i\u0307stanbul")).toBe("Visit İstanbul?");
    expect(combineTranscript("Visit i\u0307stanbul?", "İstanbul.")).toBe("Visit İstanbul.");
  });

  it("still requires a whole Latin word before merging into an unspaced script", () => {
    expect(combineTranscript("cat", "category")).toBe("cat category");
  });
});

describe("joinTranscript", () => {
  it("keeps a repeated word, spacing only between spaced scripts", () => {
    expect(joinTranscript("no ", "  no")).toBe("no no");
    expect(joinTranscript("今日は", "天気")).toBe("今日は天気");
    expect(joinTranscript("今日は", "OK")).toBe("今日は OK");
    expect(joinTranscript("今日は雨。", "明日は晴れ")).toBe("今日は雨。明日は晴れ");
    expect(joinTranscript("你好，", "世界")).toBe("你好，世界");
    expect(joinTranscript("か\u3099", "く")).toBe("がく");
  });
});
