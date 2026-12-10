import { expect, it } from "vitest";
import { spaceEventPrefixBase } from "./space-events.js";

it("makes an event prefix from a bot's name", () => {
  expect(spaceEventPrefixBase("SysAdmin!")).toBe("sysadmin");
  expect(spaceEventPrefixBase("Café Reporter")).toBe("cafe_reporter");
  expect(spaceEventPrefixBase("a".repeat(50))).toHaveLength(36);
  expect(spaceEventPrefixBase("__Disk -- Watch__")).toBe("disk_watch");
  expect(spaceEventPrefixBase(`${"a".repeat(35)}!b`)).toBe("a".repeat(35));
  expect(spaceEventPrefixBase(`${"_".repeat(100_000)}x${"!".repeat(100_000)}`)).toBe("x");
});

it("names a bot whose name gives no prefix, or the reserved one, just bot", () => {
  expect(spaceEventPrefixBase("日本")).toBe("bot");
  expect(spaceEventPrefixBase("Rakazo")).toBe("bot");
});
