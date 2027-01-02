import { Trans, useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import { SplitReplyBubblesContext } from "@rakazo/chat-ui/reply-bubbles";
import type { LinkFavicons } from "@rakazo/chat-ui/web-context";
import { LinkFaviconsContext, RemoteImagesContext } from "@rakazo/chat-ui/web-context";
import {
  ACCOUNT_EXPORT_PAGE_PATH,
  ACCOUNT_IMPORT_PAGE_PATH,
  API_KEYS_PAGE_PATH,
  BOT_MCP_CONSENT_PATH,
  COMPUTER_SIGN_IN_CALLBACK_PATH,
  mcpOAuthAppReturnUrl,
  PAGE_WEB_APP_SPACE_PARAM,
} from "@rakazo/contracts";
import { analyticsScreen } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Navigate, Outlet, Route, Routes, useLocation, useSearchParams } from "react-router-dom";
import { LoadingState } from "./components/ai/primitives";
import { SubscriptionGate } from "./components/billing/SubscriptionGate";
import { AiDataConsentPrompt } from "./components/call/AiDataConsentPrompt";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { MarkdownLinkPrompt } from "./components/messages/markdown-link-prompt";
import { PageLoading } from "./components/PageLoading";
import { isAddingAccount } from "./lib/auth/account-switching";
import { authClient } from "./lib/auth/auth";
import { fetchAuthCapabilities } from "./lib/auth/auth-capabilities";
import { hasSignedInBefore, rememberSignedIn } from "./lib/auth/returning-user";
import {
  holdAnonymousGate,
  holdUnreachableGate,
  sessionGate,
  sessionRetryDelayMs,
  showSessionUnavailable,
} from "./lib/auth/session-gate";
import {
  CONVERSATION_ASKS_PREFIX,
  MCP_OAUTH_CALLBACK_PATH,
  newAccountDestination,
  PAGE_APP_SPACE_ID,
  SLACK_INSTALL_CALLBACK_PATH,
  signInNext,
} from "./lib/auth/sign-in-next";
import { syncLogOutFailure } from "./lib/auth/sign-out";
import { releaseSsoAutoStart } from "./lib/auth/sso-auto-start";
import { completeSsoCallback, SSO_CALLBACK_PATH } from "./lib/auth/sso-flow";
import { syncWebLogoAvatarIdentity } from "./lib/bots/logo-avatar-activity";
import { syncCallIdentity } from "./lib/calls/call-runtime-hooks";
import { claimComposerDrafts } from "./lib/composer/composer-draft";
import { analyticsSurface } from "./lib/platform/desktop";
import { identifyMonitoringUser } from "./lib/platform/monitoring";
import { markAfterPaint, markOnce } from "./lib/platform/performance";
import { lazyComponent } from "./lib/platform/preload-recovery";
import { collectionsRailPreference } from "./lib/preferences/collections-rail-pref";
import { remoteImagesPreference } from "./lib/preferences/remote-images-preference";
import { splitReplyBubbles } from "./lib/preferences/split-reply-bubbles";
import { QueryUserProvider, setQueryUser, useSpaceQueries } from "./lib/query/query";
import { rpc } from "./lib/query/rpc";
import { useWorkspaceApps } from "./lib/use-lab";
import { IntegrationCallbackPage } from "./pages/integrations/IntegrationCallback";
import { AppRailLayout } from "./pages/shell/app-rail";
import { readShellOverlay, shellOverlayAnalyticsScreen } from "./pages/shell/shell-overlay-url";

const ShellPage = lazyComponent(() => import("./pages/Shell").then((module) => module.ShellPage));
const CallLayout = lazyComponent(() =>
  import("./components/call/CallLayout").then((module) => module.CallLayout),
);

const IntegrationSetupPage = lazyComponent(() =>
  import("./pages/integrations/IntegrationSetup").then((module) => module.IntegrationSetupPage),
);
const McpOAuthCallbackPage = lazyComponent(() =>
  import("./pages/integrations/McpOAuthCallback").then((module) => module.McpOAuthCallbackPage),
);
const SlackInstallCallbackPage = lazyComponent(() =>
  import("./pages/integrations/SlackInstallCallback").then(
    (module) => module.SlackInstallCallbackPage,
  ),
);
const SharedPagePage = lazyComponent(() =>
  import("./pages/SharedPage").then((module) => module.SharedPagePage),
);
const ComputerSignInCallbackPage = lazyComponent(() =>
  import("./pages/settings/ComputerSignInCallback").then(
    (module) => module.ComputerSignInCallbackPage,
  ),
);

const AccountApiKeysPage = lazyComponent(() =>
  import("./pages/settings/AccountApiKeysPage").then((module) => module.default),
);
const AccountDataPage = lazyComponent(() =>
  import("./pages/settings/AccountDataPage").then((module) => module.default),
);
const PageAppPage = lazyComponent(() =>
  import("./pages/PageAppPage").then((module) => module.default),
);
const ConversationAsksPage = lazyComponent(() =>
  import("./pages/ConversationAsksPage").then((module) => module.default),
);
const PageReviewHost = lazyComponent(() =>
  import("./components/pages/PageReviewHost").then((module) => module.default),
);
const AuthPage = lazyComponent(() => import("./pages/auth/Auth").then((module) => module.AuthPage));
const McpConsentPage = lazyComponent(() =>
  import("./pages/auth/McpConsent").then((module) => module.default),
);
const PasswordResetPage = lazyComponent(() =>
  import("./pages/auth/Auth").then((module) => module.PasswordResetPage),
);
const OnboardingPage = lazyComponent(() =>
  import("./pages/onboarding/Onboarding").then((module) => module.OnboardingPage),
);
const NotFoundPage = lazyComponent(() =>
  import("./pages/NotFound").then((module) => module.NotFoundPage),
);
const ArtifactsPage = lazyComponent(() =>
  import("./pages/space/Artifacts").then((module) => module.ArtifactsPage),
);
const DashboardPage = lazyComponent(() =>
  import("./pages/space/Dashboard").then((module) => module.DashboardPage),
);
const CalendarPage = lazyComponent(() =>
  import("./pages/space/Calendar").then((module) => module.CalendarPage),
);
const CollectionsPage = lazyComponent(() =>
  import("./pages/space/Collections").then((module) => module.CollectionsPage),
);
const MailPage = lazyComponent(() =>
  import("./pages/space/Mail").then((module) => module.MailPage),
);
const AdminDefaultsPage = lazyComponent(() =>
  import("./pages/auth/AdminDefaultsPage").then((module) => module.AdminDefaultsPage),
);
const AdminPage = lazyComponent(() =>
  import("./pages/auth/AdminPage").then((module) => module.AdminPage),
);
const AdminPluginsPage = lazyComponent(() =>
  import("./pages/plugins/AdminPluginsPage").then((module) => module.AdminPluginsPage),
);
const AdminBotTemplatesPage = lazyComponent(() =>
  import("./pages/bot-templates/AdminBotTemplatesPage").then(
    (module) => module.AdminBotTemplatesPage,
  ),
);
const AdminAccessPage = lazyComponent(() =>
  import("./pages/auth/AdminAccessPage").then((module) => module.AdminAccessPage),
);
const NavLinkPage = lazyComponent(() =>
  import("./pages/NavLinkPage").then((module) => module.NavLinkPage),
);
const RedeemPage = lazyComponent(() =>
  import("./pages/auth/Redeem").then((module) => module.RedeemPage),
);
const InvitePage = lazyComponent(() =>
  import("./pages/auth/Invite").then((module) => module.InvitePage),
);
const JoinOrganizationPage = lazyComponent(() =>
  import("./pages/auth/JoinOrganization").then((module) => module.JoinOrganizationPage),
);

function SsoCallbackPage() {
  useEffect(() => {
    completeSsoCallback();
  }, []);
  return null;
}

// Link icons come from our API, which fetches and caches them; the browser never asks the site.
const linkFavicons: LinkFavicons = {
  load: (origin) => rpc.links.favicon({ origin }),
};

/** A page app's own address, whichever of its sign-in steps is showing. */
function pageAppPath(pathname: string): string {
  return pathname.replace(/^(\/page\/[^/]+(?:\/print)?)\/email\/*$/i, "$1");
}

/** Where sign-in returns a page app: its own address, with the Space it is pinned to. */
function pageAppNext(pathname: string, search: string): string {
  const pinned = new URLSearchParams(search).get(PAGE_WEB_APP_SPACE_PARAM);
  // Only a Space id sign-in will hand back, so the redirect never loops on a malformed one.
  const space = pinned && PAGE_APP_SPACE_ID.test(pinned) ? pinned : null;
  return `${pageAppPath(pathname)}${space ? `?${PAGE_WEB_APP_SPACE_PARAM}=${space}` : ""}`;
}

/** The page app's own address with itself as where sign-in returns, keeping its Space. */
function pageAppSignIn(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.set("next", pageAppNext(pathname, search));
  return `${pathname}?${params}`;
}

export function App() {
  const loadRemoteImages = remoteImagesPreference.use();
  const splitReplies = splitReplyBubbles.use();
  return (
    <RemoteImagesContext.Provider value={loadRemoteImages}>
      <LinkFaviconsContext.Provider value={linkFavicons}>
        <ErrorBoundary fallback={<AppFailed />}>
          {window.location.pathname === SSO_CALLBACK_PATH ? (
            <SsoCallbackPage />
          ) : window.location.pathname === "/integrations/callback" ? (
            <IntegrationCallbackPage />
          ) : (
            <SplitReplyBubblesContext.Provider value={splitReplies}>
              <SessionApp />
            </SplitReplyBubblesContext.Provider>
          )}
        </ErrorBoundary>
      </LinkFaviconsContext.Provider>
    </RemoteImagesContext.Provider>
  );
}

function WorkspaceAppRailLayout() {
  const { pathname } = useLocation();
  const collectionsRail = collectionsRailPreference.use();
  const spaceQueries = useSpaceQueries();
  const collectionsQuery = useQuery({
    ...spaceQueries.collections.list.queryOptions({ input: {} }),
    enabled: collectionsRail === "auto",
  });
  const showCollectionsInRail =
    collectionsRail === "show" ||
    (collectionsRail === "auto" &&
      ((collectionsQuery.data?.length ?? 0) > 0 || pathname.startsWith("/app/collections")));
  const workspaceApps = useWorkspaceApps(showCollectionsInRail);
  return <AppRailLayout apps={workspaceApps} />;
}

function SessionApp() {
  const [searchParams] = useSearchParams();
  const next = signInNext(searchParams.get("next"));
  const session = authClient.useSession();
  const { pathname, search } = useLocation();
  const workspaceApps = useWorkspaceApps();
  const dashboardEnabled = workspaceApps.some((app) => app.id === "dashboard");
  const mailEnabled = workspaceApps.some((app) => app.id === "mail");
  const calendarEnabled = workspaceApps.some((app) => app.id === "calendar");
  const screen =
    shellOverlayAnalyticsScreen(readShellOverlay(searchParams)) ?? analyticsScreen(pathname);
  const analyticsUserId = session.data?.user.id;
  const sessionCreatedAt = session.data?.session?.createdAt;
  const lastScreen = useRef<string | undefined>(undefined);
  useEffect(() => {
    // A pending session is not a sign-out; startup already tagged the signed-in user.
    if (session.isPending) return;
    void identifyMonitoringUser(Boolean(analyticsUserId));
  }, [analyticsUserId, session.isPending]);
  useEffect(() => {
    if (!analyticsUserId) {
      lastScreen.current = undefined;
      return;
    }
    if (!screen) return;
    const key = `${analyticsUserId}:${screen}`;
    if (lastScreen.current === key) return;
    lastScreen.current = key;
    void Promise.resolve()
      .then(() => rpc.analytics.screen({ screen, surface: analyticsSurface() }))
      .catch(() => undefined);
  }, [analyticsUserId, screen]);
  const gate = sessionGate(session);
  useLayoutEffect(() => {
    if (gate !== "authenticated" && gate !== "anonymous") return;
    setQueryUser(analyticsUserId ?? null);
    syncWebLogoAvatarIdentity(analyticsUserId ?? null);
    syncCallIdentity(analyticsUserId ?? null);
    syncLogOutFailure(gate === "authenticated");
    if (gate === "authenticated") {
      rememberSignedIn();
      if (sessionCreatedAt) releaseSsoAutoStart(new Date(sessionCreatedAt));
    }
  }, [gate, analyticsUserId, sessionCreatedAt]);
  const [holdingUnreachable, setHoldingUnreachable] = useState(false);
  const nextHolding = holdUnreachableGate(gate, holdingUnreachable);
  if (nextHolding !== holdingUnreachable) setHoldingUnreachable(nextHolding);
  const [holdingAnonymous, setHoldingAnonymous] = useState(false);
  const nextHoldingAnonymous = holdAnonymousGate(gate, holdingAnonymous);
  if (nextHoldingAnonymous !== holdingAnonymous) setHoldingAnonymous(nextHoldingAnonymous);

  useLayoutEffect(() => {
    if (session.isPending) return;
    markOnce("rk:renderer:session-committed");
    markAfterPaint("rk:renderer:session-painted");
  }, [session.isPending]);

  if (showSessionUnavailable(gate, nextHolding)) {
    return <SessionUnavailable refetch={session.refetch} />;
  }
  if (gate === "loading" && !nextHoldingAnonymous) {
    return <PageLoading data-rakazo-app-state="session-pending" />;
  }

  const user = session.data?.user;
  // During render, because a composer below reads its draft before any effect here runs.
  if (user) claimComposerDrafts(user.id);
  return (
    <QueryUserProvider value={user?.id ?? null}>
      <AiDataConsentPrompt key={user?.id ?? "anonymous"} />
      <MarkdownLinkPrompt>
        <div className="h-full" data-rakazo-app-state="ready">
          <Suspense fallback={<PageLoading />}>
            <Routes>
              <Route
                path="/"
                element={
                  user ? <Navigate to="/app" replace /> : <DefaultAuthRedirect next={next} />
                }
              />
              {["/sign-in", "/sign-in/email"].map((path) => (
                <Route
                  key={path}
                  path={path}
                  element={
                    user && !isAddingAccount(user.id) ? (
                      <Navigate to={next ?? "/app"} replace />
                    ) : (
                      <AuthPage key={path} mode="in" addingAccount={Boolean(user)} />
                    )
                  }
                />
              ))}
              {["/sign-up", "/sign-up/email"].map((path) => (
                <Route
                  key={path}
                  path={path}
                  element={
                    user && !isAddingAccount(user.id) ? (
                      <Navigate to={newAccountDestination(next)} replace />
                    ) : (
                      <AuthPage key={path} mode="up" addingAccount={Boolean(user)} />
                    )
                  }
                />
              ))}
              <Route
                path="/forgot-password"
                element={
                  user && !isAddingAccount(user.id) ? (
                    <Navigate to="/app" replace />
                  ) : (
                    <AuthPage key="forgot" mode="forgot" addingAccount={Boolean(user)} />
                  )
                }
              />
              <Route path="/reset-password" element={<PasswordResetPage />} />
              {(
                [
                  ["export", ACCOUNT_EXPORT_PAGE_PATH],
                  ["import", ACCOUNT_IMPORT_PAGE_PATH],
                ] as const
              ).map(([mode, path]) => (
                <Route
                  key={path}
                  path={path}
                  element={
                    user ? (
                      <AccountDataPage email={user.email} mode={mode} />
                    ) : (
                      <Navigate to={`/sign-in?next=${encodeURIComponent(path)}`} replace />
                    )
                  }
                />
              ))}
              <Route
                path={API_KEYS_PAGE_PATH}
                element={
                  user ? (
                    <AccountApiKeysPage email={user.email} />
                  ) : (
                    <Navigate
                      to={`/sign-in?next=${encodeURIComponent(API_KEYS_PAGE_PATH)}`}
                      replace
                    />
                  )
                }
              />
              <Route path="/p/:slugToken" element={<SharedPagePage />} />
              {[
                "/page/:pageId",
                "/page/:pageId/email",
                "/page/:pageId/print",
                "/page/:pageId/print/email",
              ].map((path) => (
                <Route
                  key={path}
                  path={path}
                  element={
                    user ? (
                      path.endsWith("/email") ? (
                        <Navigate to={`${pageAppPath(pathname)}${search}`} replace />
                      ) : (
                        <PageAppPage printOnly={path.endsWith("/print")} />
                      )
                    ) : !signInNext(pageAppNext(pathname, search)) ? (
                      // An address sign-in cannot return to is signed in to the ordinary way.
                      <Navigate to="/sign-in" replace />
                    ) : next === pageAppNext(pathname, search) ? (
                      // Signed out, sign-in happens right here: an installed page app's window
                      // keeps only its own page in scope, and the sign-in page is outside it.
                      <AuthPage key="page-app" mode="in" at={pageAppPath(pathname)} />
                    ) : (
                      <Navigate to={pageAppSignIn(pathname, search)} replace />
                    )
                  }
                />
              ))}
              <Route
                path="/review/:pageId?"
                element={
                  user ? (
                    <PageReviewHost />
                  ) : (
                    <Navigate to={`/sign-in?next=${encodeURIComponent(pathname)}`} replace />
                  )
                }
              />
              <Route
                path={BOT_MCP_CONSENT_PATH}
                element={
                  user ? (
                    <McpConsentPage email={user.email} />
                  ) : (
                    <Navigate
                      to={`/sign-in?next=${encodeURIComponent(pathname + search)}`}
                      replace
                    />
                  )
                }
              />
              <Route
                path={MCP_OAUTH_CALLBACK_PATH}
                element={
                  // A native sign-in returns to the app without needing a web session.
                  user || mcpOAuthAppReturnUrl(new URLSearchParams(search)) ? (
                    <McpOAuthCallbackPage />
                  ) : (
                    <Navigate
                      to={`/sign-in?next=${encodeURIComponent(pathname + search)}`}
                      replace
                    />
                  )
                }
              />
              <Route
                path={COMPUTER_SIGN_IN_CALLBACK_PATH}
                element={
                  user ? (
                    <ComputerSignInCallbackPage />
                  ) : (
                    <Navigate
                      to={`/sign-in?next=${encodeURIComponent(pathname + search)}`}
                      replace
                    />
                  )
                }
              />
              <Route
                path={SLACK_INSTALL_CALLBACK_PATH}
                element={
                  user ? (
                    <SlackInstallCallbackPage />
                  ) : (
                    <Navigate
                      to={`/sign-in?next=${encodeURIComponent(pathname + search)}`}
                      replace
                    />
                  )
                }
              />
              <Route
                path="/integrations/setup"
                element={
                  user ? (
                    <IntegrationSetupPage />
                  ) : (
                    <Navigate to="/sign-in?next=/integrations/setup" replace />
                  )
                }
              />
              <Route
                path="/admin"
                element={user ? <AdminPage /> : <Navigate to="/sign-in?next=/admin" replace />}
              />
              <Route
                path="/admin/plugins"
                element={
                  user ? (
                    <AdminPluginsPage />
                  ) : (
                    <Navigate to="/sign-in?next=/admin/plugins" replace />
                  )
                }
              />
              <Route
                path="/admin/templates"
                element={
                  user ? (
                    <AdminBotTemplatesPage />
                  ) : (
                    <Navigate to="/sign-in?next=/admin/templates" replace />
                  )
                }
              />
              <Route
                path="/join/:invitationId"
                element={
                  user ? (
                    <JoinOrganizationPage />
                  ) : (
                    <Navigate to={`/sign-in?next=${encodeURIComponent(pathname)}`} replace />
                  )
                }
              />
              <Route
                path="/invite/:token"
                element={
                  user ? (
                    <InvitePage />
                  ) : (
                    <Navigate to={`/sign-in?next=${encodeURIComponent(pathname)}`} replace />
                  )
                }
              />
              <Route
                path="/redeem/:code?"
                element={
                  user ? (
                    <RedeemPage key={pathname} />
                  ) : (
                    <DefaultAuthRedirect next={pathname} keepNextWhenOpen />
                  )
                }
              />
              <Route
                path="/admin/defaults"
                element={
                  user ? (
                    <AdminDefaultsPage />
                  ) : (
                    <Navigate to="/sign-in?next=/admin/defaults" replace />
                  )
                }
              />
              <Route
                path="/admin/access"
                element={
                  user ? <AdminAccessPage /> : <Navigate to="/sign-in?next=/admin/access" replace />
                }
              />
              <Route
                element={
                  user ? (
                    <SubscriptionGate fallback={<PageLoading />}>
                      <Outlet />
                    </SubscriptionGate>
                  ) : (
                    <Navigate
                      to={
                        pathname === "/app" && searchParams.has("plans")
                          ? `${hasSignedInBefore() ? "/sign-in" : "/sign-up"}?next=${encodeURIComponent(pathname + search)}`
                          : `/sign-in?next=${encodeURIComponent(
                              // A team-chat conversation's page keeps the Space it is in.
                              pathname.startsWith(CONVERSATION_ASKS_PREFIX)
                                ? pathname + search
                                : pathname,
                            )}`
                      }
                      replace
                    />
                  )
                }
              >
                <Route element={<WorkspaceAppRailLayout />}>
                  <Route path="/app" element={<ShellPage />} />
                  <Route path="/app/g/:groupId" element={<ShellPage />} />
                  <Route path="/app/:botId" element={<ShellPage />} />
                  {dashboardEnabled ? (
                    <Route path="/app/dashboard" element={<DashboardPage />} />
                  ) : null}
                  {mailEnabled ? (
                    <Route element={<CallLayout />}>
                      <Route path="/app/mail" element={<MailPage />} />
                    </Route>
                  ) : null}
                  {calendarEnabled ? (
                    <Route element={<CallLayout />}>
                      <Route path="/app/calendar" element={<CalendarPage />} />
                    </Route>
                  ) : null}
                  <Route path="/app/board" element={<Navigate to="/app/collections" replace />} />
                  <Route element={<CallLayout />}>
                    <Route path="/app/collections" element={<CollectionsPage />} />
                    <Route path="/app/collections/:collectionId" element={<CollectionsPage />} />
                  </Route>
                </Route>
                <Route element={<CallLayout />}>
                  <Route path="/onboarding/:step?" element={<OnboardingPage />} />
                  <Route path="/app/artifacts" element={<ArtifactsPage />} />
                  <Route path="/app/artifacts/:artifactId" element={<ArtifactsPage />} />
                  <Route path="/app/x/:linkId" element={<NavLinkPage />} />
                  <Route path="/app/c/:conversationId" element={<ConversationAsksPage />} />
                </Route>
              </Route>
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          </Suspense>
        </div>
      </MarkdownLinkPrompt>
    </QueryUserProvider>
  );
}

function DefaultAuthRedirect({
  next,
  keepNextWhenOpen = false,
}: {
  next: string | null;
  keepNextWhenOpen?: boolean;
}) {
  const returning = hasSignedInBefore();
  const [registrationClosed, setRegistrationClosed] = useState<boolean>();
  useEffect(() => {
    if (returning) return;
    let active = true;
    void fetchAuthCapabilities().then(
      (capabilities) => {
        if (active) setRegistrationClosed(capabilities.registrationOpen === false);
      },
      () => {
        // Keep the usual destination so the auth page can retry its capabilities lookup.
        if (active) setRegistrationClosed(false);
      },
    );
    return () => {
      active = false;
    };
  }, [returning]);

  if (!returning && registrationClosed === undefined) return <PageLoading />;
  const path = returning || registrationClosed ? "/sign-in" : "/sign-up";
  const query =
    next && (keepNextWhenOpen || registrationClosed) ? `?next=${encodeURIComponent(next)}` : "";
  return <Navigate to={path + query} replace />;
}

/**
 * A session lookup that never reached the server is not a sign-out, so the app
 * waits and retries here instead of routing to sign-in and stranding a signed-in
 * user. Better Auth only polls once a session exists, so the retry lives here.
 */
function SessionUnavailable({ refetch }: { refetch: () => Promise<void> }) {
  const { t } = useLingui();
  const [prolonged, setProlonged] = useState(false);
  useTimeout(() => setProlonged(true), 45_000);
  // Each retry is a new object, so a lookup that answers after Retry now cannot advance it.
  const [retry, setRetry] = useState({ attempt: 0, delay: sessionRetryDelayMs(0) });
  useTimeout(
    () => {
      const started = retry;
      void refetch().finally(() =>
        setRetry((current) =>
          current === started
            ? { attempt: started.attempt + 1, delay: sessionRetryDelayMs(started.attempt + 1) }
            : current,
        ),
      );
    },
    retry.delay,
    retry,
  );

  return (
    <div className="grid h-full place-items-center bg-background px-6 text-center">
      <div className="flex flex-col items-center">
        <LoadingState label={t`Reconnecting`} />
        {prolonged && (
          <p className="mt-3 text-body text-muted-foreground/80">
            <Trans>Can&apos;t reach the server.</Trans>
          </p>
        )}
        <div className="mt-4">
          <Button variant="secondary" onClick={() => setRetry({ attempt: 0, delay: 0 })}>
            <Trans>Retry now</Trans>
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Last resort for a render failure no inner boundary caught: offer a reload instead of a blank page. */
function AppFailed() {
  return (
    <div
      className="grid h-full place-items-center bg-background px-6 text-center"
      data-rakazo-app-state="failed"
    >
      <div className="flex flex-col items-center">
        <p className="text-body text-muted-foreground/80">
          <Trans>Something went wrong. Try again.</Trans>
        </p>
        <div className="mt-4">
          <Button variant="secondary" onClick={() => window.location.reload()}>
            <Trans>Refresh</Trans>
          </Button>
        </div>
      </div>
    </div>
  );
}
