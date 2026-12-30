import { describe, expect, it } from "vitest";
import { majorityDirection } from "./text-direction";
import { userTextDirection } from "./user-markdown";

describe("majorityDirection", () => {
  it("pins rtl when RTL letters outnumber other letters, even behind a Latin label", () => {
    expect(majorityDirection("OTG لينك الليكدإن اللي بعته باسم مش RiwaQ والفورم طالب تحديداً")).toBe(
      "rtl",
    );
    expect(majorityDirection("مرحبا API")).toBe("rtl");
    expect(majorityDirection("שלום עולם hi")).toBe("rtl");
  });

  it("keeps auto for LTR-majority, tied, and letterless text", () => {
    expect(majorityDirection("English intro.")).toBe("auto");
    expect(majorityDirection("Hello مرحبا")).toBe("auto");
    expect(majorityDirection("123 !")).toBe("auto");
    expect(majorityDirection("")).toBe("auto");
  });

  it("does not let Arabic digits outvote Latin letters", () => {
    expect(majorityDirection("Total: ١٢٣٤٥٦")).toBe("auto");
  });
});

describe("userTextDirection", () => {
  const words = "را بررسی کن";

  it("counts a typed message's words, not its code, addresses or mentions", () => {
    for (const text of [
      `API ${words}`,
      `API ${words} https://example.com/a-long-address-in-latin-letters`,
      `API ${words} someone.with.a.long.name@example.com`,
      `API ${words} \`npm run check --watch\``,
      `API ${words}\n\`\`\`\nnpm run check --watch\n\`\`\``,
    ]) {
      expect(userTextDirection(text)).toBe("rtl");
    }
    const mentions = [{ name: "Marketing Assistant" }];
    expect(userTextDirection(`@Marketing Assistant ${words}`, mentions)).toBe("rtl");
  });

  it("counts the words written as a link's label", () => {
    for (const text of [
      "API [راهنما](https://example.com/a-long-address-in-latin-letters)",
      "API [گزارش هفتگی](page:pg_abcdefghij)",
    ]) {
      expect(userTextDirection(text)).toBe("rtl");
    }
  });

  it("leaves mostly Latin and letterless messages to their first letter", () => {
    expect(userTextDirection("What does سلام mean?")).toBe("auto");
    expect(userTextDirection("https://example.com 123")).toBe("auto");
  });
});
