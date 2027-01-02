import { useLingui } from "@lingui/react/macro";
import type { Connection, ConnectionCatalogItem } from "@rakazo/contracts";
import { pickOnboardingApps } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { AccountMenu } from "../../components/account/AccountMenu";
import { SignupSurvey } from "../../components/account/SignupSurvey";
import { PageLoading } from "../../components/PageLoading";
import { useSignOut } from "../../lib/auth/sign-out";
import { linkedPlanSearch } from "../../lib/billing/plan-selection";
import type { ModelCatalogEntry } from "../../lib/models/model-auth";
import { rpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { AppsStep } from "./apps-step";
import { FirstBotRetry } from "./first-bot";
import { ModelStep } from "./model-step";
import { useOnboardingModel } from "./use-onboarding-model";

type OnboardingStep = "survey" | "model" | "apps" | "bot";

export function OnboardingPage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { search } = useLocation();
  const currentSearch = useRef(search);
  // Step reads can finish after the user dismisses the plans dialog.
  useLayoutEffect(() => {
    currentSearch.current = search;
  }, [search]);
  const fieldId = useId();
  const { step: routeStep } = useParams();
  const linkedStep: Exclude<OnboardingStep, "bot"> | undefined =
    routeStep === "survey" || routeStep === "model" || routeStep === "apps" ? routeStep : undefined;
  const [creatingBot, setCreatingBot] = useState(false);
  const [surveyDone, setSurveyDone] = useState(false);
  const step = creatingBot ? "bot" : surveyDone ? "loading" : (linkedStep ?? "loading");
  const [starterCredits, setStarterCredits] = useState(false);
  const [billingEnabled, setBillingEnabled] = useState(false);
  const [afterSurvey, setAfterSurvey] = useState<"model" | "apps" | "bot" | null>(null);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [appsCatalog, setAppsCatalog] = useState<ConnectionCatalogItem[]>([]);
  const [appConnections, setAppConnections] = useState<Connection[]>([]);
  const [appsLoaded, setAppsLoaded] = useState(false);
  const catalogRead = useRef<AbortController | null>(null);
  const appsAvailableRef = useRef(false);
  const model = useOnboardingModel({
    catalog,
    billingEnabled,
    starterCredits,
    onConnected: () => goTo(appsAvailableRef.current ? "apps" : "bot"),
  });
  const { error, modelProbe, setError } = model;
  const createStartedRef = useRef(false);
  const { signingOut, logOut } = useSignOut("/sign-in", setError);

  useEffect(() => {
    const leaving = new AbortController();
    const { signal } = leaving;
    const loadApps = async () => {
      if (!rpc.connections?.catalog || !rpc.connections?.list)
        return { catalog: [], rows: [], firstBotDue: true };
      const [items, rows, nav] = await Promise.all([
        bestEffort("load onboarding app catalog", rpc.connections.catalog({}, { signal })),
        bestEffort("load onboarding connections", rpc.connections.list(undefined, { signal })),
        rpc.spaces?.list
          ? bestEffort("load onboarding space navigation", rpc.spaces.list(undefined, { signal }))
          : Promise.resolve(null),
      ]);
      return { catalog: items ?? [], rows: rows ?? [], firstBotDue: nav ? nav.firstBotDue : true };
    };
    void Promise.all([rpc.me(undefined, { signal }), loadCatalog(), loadApps()])
      .then(([me, , apps]) => {
        if (signal.aborted) return;
        setBillingEnabled(me.billingEnabled);
        setStarterCredits(Boolean(me.starterCredits));
        setAppsCatalog(apps.catalog);
        setAppConnections(apps.rows);
        setAppsLoaded(true);
        const hasFeaturedApps =
          apps.firstBotDue && pickOnboardingApps(apps.catalog, apps.rows).length > 0;
        appsAvailableRef.current = hasFeaturedApps;
        const afterModel: "apps" | "bot" = hasFeaturedApps ? "apps" : "bot";
        const next: "model" | "apps" | "bot" =
          me.needsModel || me.starterCredits ? "model" : afterModel;
        setAfterSurvey(next);
        if (!linkedStep) goTo(me.needsSignupSurvey ? "survey" : next);
        else if (linkedStep === "survey" && !me.needsSignupSurvey) goTo(next);
        else if (linkedStep === "apps" && !hasFeaturedApps) goTo("bot");
      })
      .catch(() => {
        if (signal.aborted) return;
        setAppsLoaded(true);
        setAfterSurvey("bot");
        if (!linkedStep) goTo("bot");
      });
    return () => {
      leaving.abort();
      catalogRead.current?.abort();
      catalogRead.current = null;
      modelProbe.invalidate();
    };
  }, []);

  useEffect(() => {
    if (!surveyDone || !afterSurvey) return;
    setSurveyDone(false);
    goTo(afterSurvey);
  }, [surveyDone, afterSurvey]);

  // Without the catalog the model step has no providers to offer. One read at a time, so a
  // second click cannot cancel or overrule the read already running.
  async function loadCatalog() {
    if (catalogRead.current) return;
    const read = new AbortController();
    catalogRead.current = read;
    try {
      const models = await rpc.models.list(undefined, { signal: read.signal });
      if (read.signal.aborted) return;
      setCatalog(models);
      setCatalogFailed(false);
    } catch {
      if (!read.signal.aborted) setCatalogFailed(true);
    } finally {
      if (catalogRead.current === read) catalogRead.current = null;
    }
  }

  function goTo(next: OnboardingStep) {
    if (next === "bot") setCreatingBot(true);
    navigate(
      {
        pathname: next === "bot" ? "/onboarding" : `/onboarding/${next}`,
        search: linkedPlanSearch(currentSearch.current),
      },
      { replace: true },
    );
  }

  async function createFirstBot() {
    if (createStartedRef.current) return;
    createStartedRef.current = true;
    setError(null);
    try {
      // The server creates and greets Chief only in a Space that never held a chat; otherwise
      // the app shows the Space as it is.
      const { botId } = await rpc.onboarding.firstBot();
      navigate({
        pathname: botId ? `/app/${botId}` : "/app",
        search: linkedPlanSearch(currentSearch.current),
      });
    } catch (err) {
      createStartedRef.current = false;
      setError(errorText(err, t`Could not create your bot`));
    }
  }

  useEffect(() => {
    if (step !== "bot") return;
    void createFirstBot();
  }, [step]);

  if (
    (step === "model" && !afterSurvey) ||
    (step === "apps" && !appsLoaded) ||
    step === "loading" ||
    (step === "bot" && !error)
  )
    return <PageLoading />;

  return (
    <div
      className="flex min-h-full items-center justify-center bg-background px-6 py-12"
      data-rakazo-surface="onboarding"
    >
      <AccountMenu signingOut={signingOut} onLogOut={() => void logOut()} />
      <div className="mx-auto w-full max-w-[560px]">
        {step === "survey" ? <SignupSurvey onDone={() => setSurveyDone(true)} /> : null}
        {step === "model" ? (
          <ModelStep
            model={model}
            fieldId={fieldId}
            onRetryCatalog={catalogFailed ? () => void loadCatalog() : undefined}
          />
        ) : null}
        {step === "apps" ? (
          <AppsStep
            catalog={appsCatalog}
            connections={appConnections}
            onConnected={(item, row) => {
              // An app without sign-in connects at once and answers without its row.
              if (!row)
                setAppsCatalog((catalog) =>
                  catalog.map((entry) => (entry === item ? { ...entry, connected: true } : entry)),
                );
              else
                setAppConnections((rows) => [...rows.filter((entry) => entry.id !== row.id), row]);
            }}
            onContinue={() => goTo("bot")}
          />
        ) : null}
        {step === "bot" ? (
          <FirstBotRetry error={error} onRetry={() => void createFirstBot()} />
        ) : null}
      </div>
    </div>
  );
}
