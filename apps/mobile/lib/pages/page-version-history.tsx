import { useLingui } from "@lingui/react/macro";
import type { PageReview } from "@rakazo/contracts";
import { pageVersionTime } from "@rakazo/core";
import { useState } from "react";
import { Alert } from "react-native";
import { HeaderMoreMenuFallback } from "../../components/native/header-filter-menu";
import { errorText } from "../api/user-error";
import { useDateLocale } from "../i18n/i18n";
import type { ScreenHeaderAction, ScreenHeaderMenu } from "../navigation/screen-header";
import { useScreenHeader } from "../navigation/screen-header";
import { targetRpcQuery, useSave } from "../query/query";
import { useScreenQuery } from "../query/screen-query";
import { ACCOUNT_SETTINGS } from "../query/settings-target";

/** The review screen's header: the version menu, when there is one, beside its usual action. */
export function useHistoryHeader(
  menu: ScreenHeaderMenu | null,
  { title, action }: { title?: string; action: ScreenHeaderAction | null },
) {
  useScreenHeader(menu ? { title, actions: action ? [menu, action] : [menu] } : { title, action });
}

/** The owner's earlier versions as a native header menu, and restoring the one on screen. */
export function usePageVersionHistory({
  page,
  onSelect,
  onRestored,
}: {
  page: PageReview | undefined;
  onSelect: (version: number) => void;
  onRestored: () => void;
}) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const [before, setBefore] = useState<number>();
  const [restored, setRestored] = useState<{ version: number; text: string }>();
  const pageId = page?.id ?? "";
  const listed = Boolean(page?.owner && page.currentVersion > 1);
  const versions = useScreenQuery(
    targetRpcQuery(ACCOUNT_SETTINGS, "pages/versions", { pageId, before }),
    { enabled: listed },
  );
  const time = (iso: string) => pageVersionTime(iso, dateLocale);
  const restore = useSave({
    target: ACCOUNT_SETTINGS,
    save: (version: number, send) => send("pages/restoreVersion", { pageId, version }),
    stale: [targetRpcQuery(ACCOUNT_SETTINGS, "pageReviews/get", { pageId }).queryKey],
    onSaved: ({ version, savedAt }) => {
      const saved = time(savedAt);
      setRestored({ version, text: t`Restored the ${saved} version` });
      setBefore(undefined);
      onRestored();
    },
    onFailed: (error) =>
      Alert.alert(t`Could not restore this version`, errorText(error, t`Try again.`)),
  });
  const next = versions.data?.nextCursor;
  const items = [
    ...(versions.data?.items.map(({ version, title, createdAt }) => {
      const saved = time(createdAt);
      return { id: String(version), label: t`${title} (${saved})` };
    }) ?? []),
    ...(versions.isError
      ? [{ id: "retry", label: t`Could not load earlier versions. Try again.` }]
      : []),
    ...(next ? [{ id: "older", label: t`Show more` }] : []),
    ...(before ? [{ id: "newest", label: t`Newest versions` }] : []),
  ];
  const menu =
    listed && items.length
      ? {
          kind: "menu" as const,
          label: t`Version history`,
          symbol: "clock.arrow.circlepath" as const,
          items,
          onSelect: (id: string) => {
            if (id === "retry") void versions.refetch();
            else if (id === "older") setBefore(next ?? undefined);
            else if (id === "newest") setBefore(undefined);
            else onSelect(Number(id));
          },
          Fallback: HeaderMoreMenuFallback,
        }
      : null;
  return {
    menu,
    /** Shown until the page moves on from the restored version. */
    notice: restored && page?.version === restored.version ? restored.text : null,
    restoring: restore.pending,
    confirmRestore: () => {
      const version = page?.version;
      if (version === undefined) return;
      Alert.alert(t`Restore this version?`, t`Newer versions stay in version history.`, [
        { text: t`Cancel`, style: "cancel" },
        { text: t`Restore`, onPress: () => restore.run(version) },
      ]);
    },
  };
}
