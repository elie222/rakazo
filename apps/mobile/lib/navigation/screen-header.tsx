import type { NativeStackHeaderItem, NativeStackNavigationOptions } from "expo-router";
import { useNavigation } from "expo-router";
import type { SFSymbol } from "expo-symbols";
import type { ComponentType } from "react";
import { Fragment, useLayoutEffect, useRef } from "react";
import { HeaderActionGroup } from "../../components/native/header-action-group";
import { NativeActionButton } from "../../components/native/native-action-button";
import { mobileTokens } from "../appearance/appearance";
import { iosAtLeast } from "../native/native-controls";

export type ScreenHeaderAction = {
  kind?: never;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** A save in flight: the button shows disabled until it ends. */
  busy?: boolean;
  /** Primary unless named, as a header Save is. */
  prominence?: "primary" | "secondary" | "destructive";
};

export type ScreenHeaderIconActionProps = {
  label: string;
  symbol: SFSymbol;
  disabled: boolean;
  onPress: () => void;
};

type ScreenHeaderIconAction = {
  kind: "icon";
  label: string;
  symbol: SFSymbol;
  disabled?: boolean;
  busy?: boolean;
  onPress: () => void;
  Fallback: ComponentType<ScreenHeaderIconActionProps>;
};

export type ScreenHeaderMenuProps = {
  label: string;
  items: readonly { id: string; label: string; selected?: boolean; destructive?: boolean }[];
  onSelect: (id: string) => void;
};

export type ScreenHeaderMenu = ScreenHeaderMenuProps & {
  kind: "menu";
  symbol: SFSymbol;
  Fallback: ComponentType<ScreenHeaderMenuProps>;
};

type ScreenHeaderItem = ScreenHeaderAction | ScreenHeaderIconAction | ScreenHeaderMenu;

/**
 * A screen's title and its trailing header actions. Menus and icon actions use native bar items
 * on iOS 26 and their supplied fallback controls elsewhere. The header is set again only when it
 * would look different, and a press always runs the handler of the latest render.
 *
 * A `title` left out keeps the one the layout gave the route. `action`/`actions` left out leaves
 * the trailing side alone, and `null` clears it. A button this hook put there never outlives its
 * action: it is cleared when the action stops being given, too.
 */
export function useScreenHeader({
  title,
  action,
  actions,
}: {
  title?: string;
  action?: ScreenHeaderItem | null;
  actions?: readonly ScreenHeaderItem[] | null;
}) {
  const navigation = useNavigation();
  const resolved =
    actions !== undefined ? actions : action === undefined ? undefined : action ? [action] : null;
  const latest = useRef(resolved);
  const installed = useRef(false);
  useLayoutEffect(() => {
    latest.current = resolved;
  });

  const trailing =
    resolved === undefined ? "untouched" : resolved && resolved.length > 0 ? "shown" : "cleared";
  const layoutKey =
    resolved && resolved.length > 0
      ? JSON.stringify(
          resolved.map((entry) =>
            entry.kind === "menu"
              ? ["menu", entry.label, entry.symbol, entry.items]
              : entry.kind === "icon"
                ? ["icon", entry.label, entry.symbol, Boolean(entry.disabled || entry.busy)]
                : [
                    "button",
                    entry.label,
                    Boolean(entry.disabled || entry.busy),
                    entry.prominence ?? "primary",
                  ],
          ),
        )
      : "";
  const fallbacks = resolved
    ?.map((entry) => (entry.kind === "menu" || entry.kind === "icon" ? entry.Fallback : null))
    .filter(Boolean);
  const fallbackKey = fallbacks?.length ?? 0;

  useLayoutEffect(() => {
    const clears = trailing === "cleared" || (trailing === "untouched" && installed.current);
    if (title === undefined && trailing === "untouched" && !clears) return;
    const options: NativeStackNavigationOptions = title === undefined ? {} : { title };
    installed.current = trailing === "shown";
    const items = latest.current;
    if (clears) {
      if (iosAtLeast(26)) options.unstable_headerRightItems = undefined;
      else options.headerRight = undefined;
    } else if (trailing === "shown" && items && items.length > 0) {
      if (iosAtLeast(26)) {
        options.unstable_headerRightItems = () =>
          items.map((entry, index) => toNativeHeaderItem(entry, index, latest));
      } else {
        options.headerRight = () =>
          items.length === 1 ? (
            renderFallbackHeaderItem(items[0]!, 0, latest)
          ) : (
            <HeaderActionGroup>
              {items.map((entry, index) => (
                <Fragment key={`${entry.kind ?? "button"}:${entry.label}:${index}`}>
                  {renderFallbackHeaderItem(entry, index, latest)}
                </Fragment>
              ))}
            </HeaderActionGroup>
          );
      }
    }
    navigation.setOptions(options);
  }, [navigation, title, trailing, layoutKey, fallbackKey]);
}

function toNativeHeaderItem(
  entry: ScreenHeaderItem,
  index: number,
  latest: { current: readonly ScreenHeaderItem[] | null | undefined },
): NativeStackHeaderItem {
  if (entry.kind === "menu") {
    return {
      type: "menu",
      label: entry.label,
      accessibilityLabel: entry.label,
      icon: { type: "sfSymbol", name: entry.symbol },
      menu: {
        items: entry.items.map(({ id, label, selected, destructive }) => ({
          type: "action",
          label,
          ...(selected !== undefined
            ? { state: selected ? ("on" as const) : ("off" as const) }
            : {}),
          ...(destructive ? { destructive: true } : {}),
          onPress: () => {
            const now = latest.current?.[index];
            if (now?.kind === "menu") now.onSelect(id);
          },
        })),
      },
    };
  }
  const inactive = Boolean(entry.disabled || entry.busy);
  const press = () => {
    const now = latest.current?.[index];
    if (now && now.kind !== "menu" && !now.disabled && !now.busy) now.onPress();
  };
  if (entry.kind === "icon") {
    return {
      type: "button",
      label: entry.label,
      accessibilityLabel: entry.label,
      icon: { type: "sfSymbol", name: entry.symbol },
      disabled: inactive,
      onPress: press,
    };
  }
  const prominence = entry.prominence ?? "primary";
  return {
    type: "button",
    label: entry.label,
    ...(prominence === "destructive"
      ? { tintColor: mobileTokens().destructive }
      : prominence === "primary"
        ? { variant: "prominent" as const, tintColor: mobileTokens().primary }
        : {}),
    disabled: inactive,
    onPress: press,
  };
}

function renderFallbackHeaderItem(
  entry: ScreenHeaderItem,
  index: number,
  latest: { current: readonly ScreenHeaderItem[] | null | undefined },
) {
  if (entry.kind === "menu") {
    const Fallback = entry.Fallback;
    return (
      <Fallback
        label={entry.label}
        items={entry.items}
        onSelect={(id) => {
          const now = latest.current?.[index];
          if (now?.kind === "menu") now.onSelect(id);
        }}
      />
    );
  }
  const inactive = Boolean(entry.disabled || entry.busy);
  const press = () => {
    const now = latest.current?.[index];
    if (now && now.kind !== "menu" && !now.disabled && !now.busy) now.onPress();
  };
  if (entry.kind === "icon") {
    const Fallback = entry.Fallback;
    return (
      <Fallback disabled={inactive} label={entry.label} onPress={press} symbol={entry.symbol} />
    );
  }
  const prominence = entry.prominence ?? "primary";
  return (
    <NativeActionButton
      disabled={inactive}
      fill={false}
      label={entry.label}
      onPress={press}
      prominence={prominence}
    />
  );
}

/**
 * The native header search bar while `shown`, reporting each change of its text. Hiding it
 * reports an empty search, so a bar that comes back empty never leaves an old filter applied.
 */
export function useHeaderSearch({
  placeholder,
  shown,
  onChange,
}: {
  placeholder: string;
  shown: boolean;
  onChange: (text: string) => void;
}) {
  const navigation = useNavigation();
  const latest = useRef(onChange);
  useLayoutEffect(() => {
    latest.current = onChange;
  });
  useLayoutEffect(() => {
    let active = true;
    const change = (text: string) => {
      if (active) latest.current(text);
    };
    if (!shown) change("");
    navigation.setOptions({
      headerSearchBarOptions: shown
        ? {
            placeholder,
            hideWhenScrolling: false,
            autoCapitalize: "none",
            onChangeText: (event: { nativeEvent: { text: string } }) =>
              change(event.nativeEvent.text),
            onCancelButtonPress: () => change(""),
            onClose: () => change(""),
          }
        : undefined,
    });
    return () => {
      active = false;
    };
  }, [navigation, placeholder, shown]);
}
