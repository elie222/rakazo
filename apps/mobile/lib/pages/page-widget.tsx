import { useLingui } from "@lingui/react/macro";
import type { PageDetail } from "@rakazo/contracts";
import { requireOptionalNativeModule } from "expo-modules-core";
import { Alert, Platform } from "react-native";
import { NativeActionButton } from "../../components/native/native-action-button";
import { currentApiBase, selectedSpaceId } from "../api/api";
import { currentSessionGeneration, sessionOnlyInMemory } from "../api/session";
import { useSave } from "../query/query";
import type { WidgetStore } from "./widget-installation";
import { replaceWidget } from "./widget-installation";

const native =
  Platform.OS === "ios" ? requireOptionalNativeModule<WidgetStore>("RakazoNotifications") : null;

export function clearPageWidgets() {
  native?.clearPageWidgets?.();
}

/** Look up the destination on the device. A URL alone cannot choose another Space. */
export async function openWidgetSpace(pageId: string, signal: AbortSignal) {
  const spaceId = native?.pageWidgetSpace?.(pageId);
  if (!spaceId || spaceId === selectedSpaceId()) return;
  const { selectWidgetSpace } = await import("../inbox/publish-home-bots");
  if (
    signal.aborted ||
    native?.pageWidgetSpace?.(pageId) !== spaceId ||
    !(await selectWidgetSpace(spaceId, null, signal))
  ) {
    throw new Error("Widget space unavailable");
  }
}

export function PageWidgetButton({ page }: { page: PageDetail }) {
  const { t } = useLingui();
  const widget = page.widget;

  const instructions = () =>
    Alert.alert(
      t`Add a widget`,
      t`On your Home Screen, touch and hold, then choose Edit → Add Widget → Rakazo → Page. Edit the widget to select this page.`,
    );
  const save = useSave({
    target: page.viewerSpaceId ? { scope: "space", spaceId: page.viewerSpaceId } : undefined,
    save: async (
      { remove, generation, base }: { remove: boolean; generation: number; base: string },
      send,
    ) => {
      const current = () => generation === currentSessionGeneration() && base === currentApiBase();
      if (!current() || !native?.pageWidgetId) return false;
      if (remove) {
        const previous = native.pageWidgetId(page.id);
        if (previous) await send("pageApps/remove", { appId: previous });
        if (current()) native.savePageWidget(page.id, null);
        return false;
      }
      if (!widget || !page.viewerSpaceId) return false;
      return replaceWidget({
        store: native,
        pageId: page.id,
        spaceId: page.viewerSpaceId,
        binding: widget.binding,
        base,
        current,
        install: () => send("pageApps/install", { pageId: page.id, abilities: [] }),
        revoke: (appId) => send("pageApps/remove", { appId }),
      });
    },
    onSaved: (installed) => {
      if (installed) instructions();
    },
    onFailed: () => Alert.alert(t`Could not update the widget`, t`Reopen the page and try again.`),
  });
  if (!native?.pageWidgetId || sessionOnlyInMemory()) return null;
  if (!widget && !native.pageWidgetId(page.id)) return null;
  function offer() {
    if (!native?.pageWidgetId) return;
    const previous = native.pageWidgetId(page.id);
    const generation = currentSessionGeneration();
    const base = currentApiBase();
    const change = (remove: boolean) => save.run({ remove, generation, base });
    if (!widget) {
      Alert.alert(t`Remove Home Screen widget?`, page.title, [
        { text: t`Cancel`, style: "cancel" },
        { text: t`Remove`, style: "destructive", onPress: () => change(true) },
      ]);
      return;
    }
    Alert.alert(
      t`Home Screen widget`,
      [
        widget.items.map((item) => item.label).join(", "),
        widget.binding === "snapshot"
          ? t`Anyone who can see your Home Screen can see these values and future page updates.`
          : t`Allow this page to read its connected data in the background and show these values on your Home Screen?`,
      ].join("\n\n"),
      [
        { text: t`Cancel`, style: "cancel" },
        ...(previous
          ? [{ text: t`Remove`, style: "destructive" as const, onPress: () => void change(true) }]
          : []),
        { text: previous ? t`Update` : t`Allow`, onPress: () => void change(false) },
      ],
    );
  }
  return (
    <NativeActionButton
      accessibilityLabel={t`Home Screen widget`}
      icon={{ ios: "rectangle.grid.2x2", android: "grid-outline", size: 20 }}
      prominence="secondary"
      busy={save.pending}
      onPress={offer}
    />
  );
}
