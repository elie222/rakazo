import { reportUiLocale } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect, useRef } from "react";
import { i18n } from "../../lib/locale/i18n";
import { normalizeUiLocale } from "../../lib/locale/ui-locale";
import type { createSpaceRpc } from "../../lib/query/rpc";
import { useEventListener } from "../../lib/use-event-listener";

/**
 * Keeps the account's saved app language current, so emails are written in it. `saved` is
 * undefined until the bootstrap arrives, and on servers that predate it.
 */
export function useReportedUiLocale(
  rpc: ReturnType<typeof createSpaceRpc>,
  saved: string | null | undefined,
): void {
  const reported = useRef<{ locale: string; failed: boolean } | null>(null);
  const retry = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (saved === undefined) return;
    const report = () => {
      // Lingui announces a change before the app records it, so read its own locale.
      const locale = i18n.locale;
      if (!locale) return;
      const last = reported.current;
      if (last ? last.locale === locale && !last.failed : locale === saved) return;
      const save = reportUiLocale(
        () => normalizeUiLocale(i18n.locale),
        async (locale) => {
          // A late write can trigger a repair. Track each write so the repair can retry too.
          const attempt = { locale, failed: false };
          reported.current = attempt;
          try {
            await rpc.preferences.update({ locale });
          } catch (error) {
            attempt.failed = true;
            throw error;
          }
        },
      );
      void bestEffort("save the reported UI locale", save);
    };
    report();
    retry.current = report;
    let active = true;
    const unsubscribe = i18n.on("change", () => {
      // Loading a catalog also emits change, just before the new language is activated.
      queueMicrotask(() => {
        if (active) report();
      });
    });
    return () => {
      active = false;
      retry.current = null;
      unsubscribe();
    };
  }, [rpc, saved]);
  // A failed save is retried when the connection or the user comes back.
  const retryReport = () => retry.current?.();
  useEventListener(window, "online", retryReport);
  useEventListener(window, "focus", retryReport);
}
