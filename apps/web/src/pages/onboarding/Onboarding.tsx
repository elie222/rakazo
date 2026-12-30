import { useLingui } from "@lingui/react/macro";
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
import { FirstBotRetry } from "./first-bot";
import { ModelStep } from "./model-step";
import { useOnboardingModel } from "./use-onboarding-model";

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
  const linkedStep = routeStep === "survey" || routeStep === "model" ? routeStep : undefined;
  const [creatingBot, setCreatingBot] = useState(false);
  const [surveyDone, setSurveyDone] = useState(false);
  const step = creatingBot ? "bot" : surveyDone ? "loading" : (linkedStep ?? "loading");
  const [starterCredits, setStarterCredits] = useState(false);
  const [billingEnabled, setBillingEnabled] = useState(false);
  const [canSkipModel, setCanSkipModel] = useState(false);
  const [afterSurvey, setAfterSurvey] = useState<"model" | "bot" | null>(null);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const catalogRead = useRef<AbortController | null>(null);
  const model = useOnboardingModel({
    catalog,
    billingEnabled,
    starterCredits,
    onConnected: () => goTo("bot"),
  });
  const { error, modelProbe, setError } = model;
  const createStartedRef = useRef(false);
  const { signingOut, logOut } = useSignOut("/sign-in", setError);

  useEffect(() => {
    const leaving = new AbortController();
    const { signal } = leaving;
    void Promise.all([rpc.me(undefined, { signal }), loadCatalog()])
      .then(([me]) => {
        if (signal.aborted) return;
        setBillingEnabled(me.billingEnabled);
        setCanSkipModel(Boolean(me.localAssistantChat && !me.billingEnabled));
        setStarterCredits(Boolean(me.starterCredits));
        const next = me.needsModel || me.starterCredits ? "model" : "bot";
        setAfterSurvey(next);
        if (!linkedStep) goTo(me.needsSignupSurvey ? "survey" : next);
        else if (linkedStep === "survey" && !me.needsSignupSurvey) goTo(next);
      })
      .catch(() => {
        if (signal.aborted) return;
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

  function goTo(next: "survey" | "model" | "bot") {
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

  if ((step === "model" && !afterSurvey) || step === "loading" || (step === "bot" && !error))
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
            onSkipModel={
              canSkipModel
                ? () => {
                    model.cancelOAuthAttempt("replaced");
                    goTo("bot");
                  }
                : undefined
            }
          />
        ) : null}
        {step === "bot" ? (
          <FirstBotRetry error={error} onRetry={() => void createFirstBot()} />
        ) : null}
      </div>
    </div>
  );
}
