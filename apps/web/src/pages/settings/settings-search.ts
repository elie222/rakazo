import { useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type { LabFeature } from "@rakazo/contracts";
import { labCopy } from "@rakazo/i18n/workspace-apps";
import { useEffect, useRef, useState } from "react";
import { desktopBridge } from "../../lib/platform/desktop";
import { useEventListener } from "../../lib/use-event-listener";
import type { SettingsSection } from "../shell/shell-overlay-url";
import type { SettingsNavItem } from "./settings-nav";

type Result = { item: SettingsNavItem; label?: string; keywords?: string[] };

export function useSettingsSearch(
  items: SettingsNavItem[],
  labs: readonly LabFeature[],
  local: boolean,
  section: SettingsSection,
  showServerAdmin: boolean,
) {
  const { t } = useLingui();
  const desktop = desktopBridge();
  const copy = labCopy();
  const sections: Result[] = items.map((item) => ({ item, keywords: item.keywords }));
  const results = sections.flatMap(({ item, keywords }) => {
    const rows: Result[] = [{ item, keywords }];
    const add = (label: string, ...terms: string[]) => rows.push({ item, label, keywords: terms });
    switch (item.id) {
      case "general":
        add(t`Account`, t`Name`, t`Email`);
        if (showServerAdmin) add(t`Server admin`, t`Set up admin`);
        add(t`Appearance`, t`Theme`, t`Dark mode`);
        add(t`Sidebar density`, t`Compact`, t`Comfortable`);
        if (desktop?.appIcon) add(t`App icon`);
        add(t`Bot style`, t`Avatar`);
        add(t`Language`);
        add(t`Timezone`);
        if (desktop?.background) {
          add(t`Start with Windows`);
          add(t`Minimize to tray`);
          add(t`Close to tray`);
        }
        add(t`Chat`);
        add(t`Send with Enter`);
        add(t`Model picker in chat`);
        add(t`Short replies in new chats`, t`Short texts`);
        add(t`Stream replies`);
        add(t`Show tool activity and thinking`);
        add(t`Load web images automatically`);
        if (desktop) add(t`Notifications`, t`Notification sounds`);
        add(t`Security`, t`Password`, t`Passkeys`);
        add(t`Data`, t`Import`, t`Export`);
        break;
      case "confirmations":
        add(t`Mode`, t`Approval mode`, t`Permissions`);
        break;
      case "organization":
        add(t`Members`, t`Invite`);
        break;
      case "computer":
        if (local) add(t`Let bots use this computer`, t`Computer access`);
        add(t`Your devices`);
        break;
      case "voice":
        add(t`Provider`, t`Live voice`, t`Voice provider`);
        add(t`Speech model`);
        add(t`Detect call language automatically`);
        break;
      case "labs":
        for (const feature of labs) add(copy[feature].title, copy[feature].description);
        break;
    }
    return rows;
  });
  const { query, setQuery, visible } = useListSearch(results, {
    text: ({ item, label, keywords }) => [
      label ?? item.label,
      label ? undefined : item.description,
      ...(keywords ?? []),
    ],
  });
  const active = Boolean(query.trim());
  const searchInput = useRef<HTMLInputElement>(null);
  const [jump, setJump] = useState<{ id: SettingsSection; label?: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useEventListener(jump ? document : null, "focusin", () => setJump(null));
  useEffect(() => {
    const body = scrollRef.current;
    if (!jump || jump.id !== section || !body) return;
    if (active) {
      setJump(null);
      return;
    }
    body.scrollTop = 0;
    if (!jump.label) {
      setJump(null);
      return;
    }
    const reveal = () => {
      const label = Array.from(body.querySelectorAll<HTMLElement>("[data-setting-label]")).find(
        (element) =>
          element.dataset.settingLabel === jump.label || element.textContent?.trim() === jump.label,
      );
      const target = label?.closest<HTMLElement>('[data-slot="settings-row"],section');
      if (!target) return false;
      target.scrollIntoView?.({ block: "center" });
      target
        .querySelector<HTMLElement>("button:not(:disabled),input:not(:disabled),a[href]")
        ?.focus({ preventScroll: true });
      setJump(null);
      return true;
    };
    // Desktop preferences can arrive after the section has mounted.
    if (reveal()) return;
    const observer = new MutationObserver(() => {
      if (reveal()) observer.disconnect();
    });
    observer.observe(body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [active, jump, section]);

  function select(id: SettingsSection, label?: string) {
    setJump(active ? { id, label } : null);
    setQuery("");
  }
  return {
    query,
    setQuery,
    active,
    visible: active ? visible : sections,
    select,
    scrollRef,
    searchInput,
  };
}
