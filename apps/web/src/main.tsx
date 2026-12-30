import "./lib/platform/url-polyfills";
import "./zod-config";
import "./monitoring-bootstrap";
import { useLingui } from "@lingui/react/macro";
import { rememberSignupAttribution } from "@rakazo/core/signup-attribution";
import { BotAvatarActivityProvider, Toaster, TooltipProvider } from "@rakazo/ui-web";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, useEffect, useLayoutEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, useLocation } from "react-router-dom";
import { App } from "./App";
import { DesktopUpdatesProvider } from "./components/DesktopUpdates";
import { I18nBootstrap } from "./components/I18nBootstrap";
import { captureReferral } from "./lib/billing/referral";
import { webLogoAvatarActivity } from "./lib/bots/logo-avatar-activity";
import { voiceWorkInProgress } from "./lib/calls/call-runtime-hooks";
import { applyUiDirection } from "./lib/locale/apply-ui-direction";
import { resolveUiLocale } from "./lib/locale/ui-locale";
import { clientUpdates } from "./lib/platform/client-update";
import { reportCaughtReactError } from "./lib/platform/monitoring";
import { markAfterPaint, markOnce } from "./lib/platform/performance";
import { installPreloadRecovery } from "./lib/platform/preload-recovery";
import { applyUiAppearance, watchSystemAppearance } from "./lib/preferences/ui-appearance";
import { queryClient } from "./lib/query/query";
import { registerServiceWorker } from "./pwa/register";
import { lockStandaloneZoom } from "./pwa/standalone";
import "./styles.css";

markOnce("rk:renderer:module-evaluated");
installPreloadRecovery(window, undefined, voiceWorkInProgress);
clientUpdates().install();
registerServiceWorker();
lockStandaloneZoom();
applyUiDirection(resolveUiLocale());
applyUiAppearance();
captureReferral(window.location.search);

function PerformanceProbe() {
  useLayoutEffect(() => {
    markOnce("rk:renderer:first-react-commit");
    markAfterPaint("rk:renderer:first-react-painted");
  }, []);
  return null;
}

/** A route change is a safe moment to move onto a newer deployment. */
function ClientUpdateOnNavigate() {
  const { pathname } = useLocation();
  const previous = useRef(pathname);
  useEffect(() => {
    if (pathname === previous.current) return;
    previous.current = pathname;
    clientUpdates().navigated();
  }, [pathname]);
  return null;
}

function SignupAttributionOnNavigate() {
  const { pathname, search } = useLocation();
  useLayoutEffect(() => {
    void rememberSignupAttribution(window);
  }, [pathname, search]);
  return null;
}

function AppearanceSync() {
  useEffect(() => watchSystemAppearance(), []);
  return null;
}

/** The toast library names its region in English unless told otherwise. */
function LocalizedToaster() {
  const { t } = useLingui();
  return <Toaster containerAriaLabel={t`Notifications`} />;
}

createRoot(document.getElementById("root")!, { onCaughtError: reportCaughtReactError }).render(
  <StrictMode>
    <PerformanceProbe />
    <AppearanceSync />
    <I18nBootstrap>
      {/* Router state updates must not be transitions: under sustained urgent
          updates (SSE churn while a run streams) a pending navigation is
          preempted indefinitely — useSearchParams/useParams then keep serving
          the stale location, so deep links (?m=) and thread switches never
          land while the URL already moved. */}
      <BrowserRouter useTransitions={false}>
        <SignupAttributionOnNavigate />
        <ClientUpdateOnNavigate />
        <QueryClientProvider client={queryClient}>
          <DesktopUpdatesProvider>
            {/* Wait for a pause, so passing over icons does not flash their labels. */}
            <TooltipProvider delay={500}>
              <BotAvatarActivityProvider source={webLogoAvatarActivity}>
                <App />
              </BotAvatarActivityProvider>
            </TooltipProvider>
            <LocalizedToaster />
          </DesktopUpdatesProvider>
        </QueryClientProvider>
      </BrowserRouter>
    </I18nBootstrap>
  </StrictMode>,
);
