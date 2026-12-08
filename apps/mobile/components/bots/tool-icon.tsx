import type { ToolIconName } from "@rakazo/core";
import type Ionicons from "@react-native-vector-icons/ionicons";
import type { ComponentProps } from "react";
import type { ColorValue } from "react-native";
import { NativeSymbol } from "../native/native-symbol";

type SymbolPair = {
  ios: string;
  android: ComponentProps<typeof Ionicons>["name"];
};

const TOOL_SYMBOLS: Record<ToolIconName, SymbolPair> = {
  terminal: { ios: "terminal", android: "terminal-outline" },
  monitor: { ios: "desktopcomputer", android: "desktop-outline" },
  globe: { ios: "globe", android: "globe-outline" },
  search: { ios: "magnifyingglass", android: "search-outline" },
  "file-text": { ios: "doc.text", android: "document-text-outline" },
  folder: { ios: "folder", android: "folder-outline" },
  mail: { ios: "envelope", android: "mail-outline" },
  calendar: { ios: "calendar", android: "calendar-outline" },
  "check-square": { ios: "checkmark.square", android: "checkbox-outline" },
  kanban: { ios: "rectangle.3.group", android: "grid-outline" },
  clock: { ios: "clock", android: "time-outline" },
  image: { ios: "photo", android: "image-outline" },
  video: { ios: "video", android: "videocam-outline" },
  "bar-chart": { ios: "chart.bar", android: "bar-chart-outline" },
  layout: { ios: "rectangle.split.2x1", android: "browsers-outline" },
  brain: { ios: "brain", android: "bulb-outline" },
  key: { ios: "key", android: "key-outline" },
  plug: { ios: "powerplug", android: "link-outline" },
  bot: { ios: "cpu", android: "hardware-chip-outline" },
  message: { ios: "bubble.left", android: "chatbubble-outline" },
  "pen-line": { ios: "pencil.line", android: "create-outline" },
  phone: { ios: "phone", android: "call-outline" },
  "shopping-bag": { ios: "bag", android: "bag-outline" },
  sparkles: { ios: "sparkles", android: "sparkles-outline" },
  sliders: { ios: "slider.horizontal.3", android: "options-outline" },
  wrench: { ios: "wrench", android: "construct-outline" },
};

export function ToolIcon({
  name,
  size = 14,
  color,
}: {
  name: ToolIconName;
  size?: number;
  color?: ColorValue;
}) {
  const symbol = TOOL_SYMBOLS[name];
  return <NativeSymbol ios={symbol.ios} android={symbol.android} size={size} color={color} />;
}
