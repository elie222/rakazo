import { describe, expect, it } from "vitest";

// The example relay in examples/texted-code-relay, which runs on its own outside the workspace.
const { readText } = (await import(
  new URL("../../../../examples/texted-code-relay/read-text.ts", import.meta.url).href
)) as { readText: (text: string) => { code: string; sensitive: boolean } | undefined };

describe("the example relay reading a text", () => {
  it("does not take a warning to keep the code to yourself for a transfer", () => {
    for (const text of [
      "Your sign-in code is 482913. Do not transfer this code to anyone.",
      "482913 is your verification code. Never share this code with anyone.",
      "Login code 482913. Don't forward the code.",
    ])
      expect(readText(text), text).toEqual({ method: "generic", code: "482913", sensitive: false });
  });

  it("reads a code at the end of a sentence, but not one inside an amount", () => {
    expect(readText("Your code is 482913.")?.code).toBe("482913");
    expect(readText("Your code is 4829.13")).toBeUndefined();
  });

  it("still holds back a code for a transfer, warning or not", () => {
    for (const text of [
      "Code 482913 approves a transfer to a new payee. Do not share this code.",
      "Do not share this code; it approves your transfer: 482913",
    ])
      expect(readText(text)?.sensitive, text).toBe(true);
  });
});
