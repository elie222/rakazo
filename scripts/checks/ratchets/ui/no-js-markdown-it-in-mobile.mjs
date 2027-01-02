export const message =
  "Do not import JS-thread markdown-it or react-native-markdown-display on mobile. Render markdown through native react-native-enriched-markdown in @rakazo/chat-ui.";

export const include = ["apps/mobile/**/*.{ts,tsx}", "packages/chat-ui/src/native/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*"];

export const pattern =
  /from\s+["'](?:@ronradtke\/react-native-markdown-display|markdown-it)["']|require\(\s*["'](?:@ronradtke\/react-native-markdown-display|markdown-it)["']\s*\)/g;
