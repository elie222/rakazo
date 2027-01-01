import { useLingui } from "@lingui/react/macro";
import { MarkdownLinkPromptProvider } from "@rakazo/chat-ui/web-context";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { useTrustedLinkSites } from "../../lib/integrations/trusted-link-sites";
import { chatPreferencesQuery } from "../../lib/preferences/chat-preferences";
import { spaceQueries, useQueryUserId } from "../../lib/query/query";

export function MarkdownLinkPrompt({ children }: { children: ReactNode }) {
  const { t } = useLingui();
  const { sites, trust } = useTrustedLinkSites();
  const userId = useQueryUserId();
  const openAll = useQuery(chatPreferencesQuery(spaceQueries(userId, null), userId)).data
    ?.chatPreferences?.openLinksWithoutPrompt;
  // Stable while the locale is, so the chat below does not redraw with every app render.
  const copy = useMemo(
    () => ({
      title: t`Open external link?`,
      cancel: t`Cancel`,
      open: t`Open`,
      alwaysOpen: (site: string) => t`Always open ${site}`,
    }),
    [t],
  );
  return (
    <MarkdownLinkPromptProvider
      copy={copy}
      trustedSites={openAll ? "all" : sites}
      trustSite={trust}
    >
      {children}
    </MarkdownLinkPromptProvider>
  );
}
