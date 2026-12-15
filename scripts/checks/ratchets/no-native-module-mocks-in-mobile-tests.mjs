export const message =
  "expo-router and expo-secure-store already resolve to shared stand-ins in tests (vitest.config.ts): import the fake, such as router.push or getItemAsync, and set it up with vi.mocked instead of mocking the module. react-native has no stand-in yet: keep the logic under test out of the component so it needs no react-native mock.";

export const include = ["apps/mobile/**/*.test.{ts,tsx}"];

// The module as a string or as `import("...")`.
export const pattern =
  /vi\.(?:do)?[mM]ock\(\s*(?:import\(\s*)?["'](?:react-native|expo-router|expo-secure-store)["']/g;
