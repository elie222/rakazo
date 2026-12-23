// @vitest-environment jsdom
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { GlassSurface } from "./glass-surface.ios";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: 26 },
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../lib/native/native", () => ({ useResolvedAppearance: () => "light" }));
vi.mock("@expo/ui/swift-ui", () => {
  const shape = () => <i />;
  return {
    Host: ({ children, ignoreSafeArea }: { children?: ReactNode; ignoreSafeArea?: string }) => (
      <div data-testid="glass-host" data-ignore-safe-area={ignoreSafeArea}>
        {children}
      </div>
    ),
    Capsule: shape,
    Circle: shape,
    RoundedRectangle: shape,
  };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  foregroundStyle: (params: unknown) => ({ foregroundStyle: params }),
  glassEffect: (params: unknown) => ({ glassEffect: params }),
}));

it("fills its whole frame even where the keyboard overlaps it", () => {
  // An iPad hardware keyboard's shortcut bar can overlap the composer. With only the container
  // safe area ignored, SwiftUI shrank the glass above the keyboard and the buttons hung below it.
  const html = renderToStaticMarkup(
    <GlassSurface shape="roundedRectangle">
      <span>controls</span>
    </GlassSurface>,
  );
  expect(html).toContain('data-ignore-safe-area="all"');
  expect(html).toContain("controls");
});
