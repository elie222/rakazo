import type { ReactNode } from "react";
import { useEffect } from "react";
import { vi } from "vitest";

/**
 * `expo-router` as a test runs it: a focused screen at "/" with no params. Each hook and
 * `router` method is a `vi.fn`, so a test can check a navigation with `vi.mocked(router.push)` or
 * give a screen its params with `vi.mocked(useLocalSearchParams).mockReturnValue(...)`. They are
 * reset before each test.
 */
export const router = {
  push: vi.fn(),
  replace: vi.fn(),
  navigate: vi.fn(),
  back: vi.fn(),
  canGoBack: vi.fn(() => false),
  canDismiss: vi.fn(() => false),
  dismiss: vi.fn(),
  dismissAll: vi.fn(),
  dismissTo: vi.fn(),
  setParams: vi.fn(),
};

const navigation = {
  setOptions: vi.fn(),
  isFocused: vi.fn(() => true),
  addListener: vi.fn(() => () => undefined),
  goBack: vi.fn(),
  getParent: vi.fn(() => undefined),
  getState: vi.fn((): undefined => undefined),
  dispatch: vi.fn(),
  canGoBack: vi.fn(() => false),
  setParams: vi.fn(),
};

const navigationRef = {
  isReady: vi.fn(() => true),
  getCurrentRoute: vi.fn((): { name: string; params?: object } | undefined => undefined),
  getRootState: vi.fn((): undefined => undefined),
  dispatch: vi.fn(),
};

export const useRouter = vi.fn(() => router);
export const useNavigationContainerRef = vi.fn(() => navigationRef);
export const useNavigation = vi.fn(() => navigation);
export const useLocalSearchParams = vi.fn((): Record<string, string | undefined> => ({}));
export const useGlobalSearchParams = vi.fn((): Record<string, string | undefined> => ({}));
export const usePathname = vi.fn(() => "/");
export const useSegments = vi.fn((): string[] => []);
export const useIsFocused = vi.fn(() => true);
export const useRoute = vi.fn(() => ({ key: "route", name: "index", params: {} }));
const allowRemoval = vi.fn();
export const usePreventRemove = vi.fn(() => allowRemoval);

/** Runs while mounted, and again when the callback changes, as on a focused screen. */
export function useFocusEffect(effect: () => undefined | void | (() => void)) {
  useEffect(effect, [effect]);
}

function Screen(_props: { options?: unknown; name?: string }) {
  return null;
}
export function Stack({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}
Stack.Screen = Screen;
export function Link({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}
export function ThemeProvider({ children }: { children?: ReactNode; value?: unknown }) {
  return <>{children}</>;
}
export const DarkTheme = { dark: true, colors: {}, fonts: {} };
export const DefaultTheme = { dark: false, colors: {}, fonts: {} };
/** A test checks where it was sent with `vi.mocked(Redirect).mock.calls`. */
export const Redirect = vi.fn((_props: { href: unknown }) => null);

const fakes = [
  ...Object.values(router),
  ...Object.values(navigation),
  ...Object.values(navigationRef),
  useRouter,
  useNavigationContainerRef,
  useNavigation,
  useLocalSearchParams,
  useGlobalSearchParams,
  usePathname,
  useSegments,
  useIsFocused,
  useRoute,
  usePreventRemove,
  allowRemoval,
  Redirect,
];

// pin-test-env.ts runs every registered reset before each test.
const resets = Symbol.for("rakazo.test-stub-resets");
// A Set, so a copy loaded again after vi.resetModules() adds its reset instead of replacing one.
const registry = globalThis as { [resets]?: Set<() => void> };
registry[resets] ??= new Set();
registry[resets].add(() => {
  for (const fake of fakes) fake.mockReset();
});
