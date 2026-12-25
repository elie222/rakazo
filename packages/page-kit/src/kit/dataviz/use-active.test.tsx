// @vitest-environment jsdom

import { act } from "react";
import { describe, expect, it } from "vitest";
import { mount } from "./mount-chart.test-helper.js";
import { useActive } from "./shared.js";

function ActiveProbe({ count }: { count: number }) {
  const { active, props } = useActive(count, () => null);
  return <div data-testid="probe" data-active={String(active)} {...props} />;
}

describe("useActive keyboard navigation", () => {
  it.each(["toString", "constructor", "valueOf"])(
    "ignores Object.prototype key %s without preventing default or corrupting active",
    (key) => {
      const container = mount(<ActiveProbe count={3} />);
      const target = container.querySelector("[data-testid='probe']")!;

      const arrowRight = new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        target.dispatchEvent(arrowRight);
      });
      expect(arrowRight.defaultPrevented).toBe(true);
      expect(target.getAttribute("data-active")).toBe("0");

      const protoKey = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        target.dispatchEvent(protoKey);
      });
      expect(protoKey.defaultPrevented).toBe(false);
      expect(target.getAttribute("data-active")).toBe("0");
    },
  );
});
