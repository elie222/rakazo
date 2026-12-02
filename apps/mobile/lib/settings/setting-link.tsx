import type { SettingsControl, SettingsLinkTarget } from "@rakazo/contracts";
import type { Href } from "expo-router";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef } from "react";
import type { HostInstance, ScrollViewInstance } from "react-native";
import { Animated } from "react-native";

/** The screen a bot's `settings:` link opens; link pages are settings screen names. */
export function settingsLinkHref({ page, control }: SettingsLinkTarget): Href {
  return { pathname: `/${page}`, params: control ? { setting: control } : {} };
}

/** What the row a settings link points at needs to scroll into view and light up. */
export type SettingTarget = {
  row: RefObject<HostInstance | null>;
  onLayout: () => void;
  highlight: Animated.Value;
};

/**
 * The screen's `setting` param as a lookup: the row it names gets a target that scrolls it into
 * view and fades a highlight over it; every other row gets none. It waits until the screen is
 * `ready`, so rows that load above it can't leave the scroll short.
 */
export function useSettingTargets(
  setting: string | undefined,
  scroll: RefObject<ScrollViewInstance | null>,
  ready: boolean,
): (control: SettingsControl) => SettingTarget | undefined {
  const row = useRef<HostInstance>(null);
  const laidOut = useRef(false);
  const shown = useRef(false);
  const fade = useRef<Animated.Value | null>(null);
  const show = useCallback(() => {
    const content = scroll.current?.getInnerViewRef();
    const highlight = fade.current;
    if (shown.current || !ready || !laidOut.current || !content || !row.current || !highlight)
      return;
    shown.current = true;
    row.current.measureLayout(content, (_x, y) => {
      scroll.current?.scrollTo({ y: Math.max(0, y - 96), animated: true });
      highlight.setValue(1);
      Animated.timing(highlight, {
        toValue: 0,
        delay: 1200,
        duration: 800,
        useNativeDriver: true,
      }).start();
    });
  }, [ready, scroll]);
  useEffect(show, [show]);
  return useCallback(
    (control) => {
      if (control !== setting) return undefined;
      fade.current ??= new Animated.Value(0);
      const onLayout = () => {
        laidOut.current = true;
        show();
      };
      return { row, onLayout, highlight: fade.current };
    },
    [setting, show],
  );
}
