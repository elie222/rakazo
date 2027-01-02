import { useLingui } from "@lingui/react/macro";
import type { AppBootstrap, BillingStatus, Me } from "@rakazo/contracts";
import { Dialog, DialogContent } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSearchParams } from "react-router-dom";
import { fetchAuthCapabilities } from "../../lib/auth/auth-capabilities";
import { readPlanSelection } from "../../lib/billing/plan-selection";
import { loadBillingStatus } from "../../lib/billing/referral";
import { peekInitialBootstrap } from "../../lib/bootstrap";
import { lazyComponent } from "../../lib/platform/preload-recovery";
import type { SupportChat } from "../../lib/platform/support-chat";
import { useSupportChat } from "../../lib/platform/support-chat";
import { useQueryUserId } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { createSpaceRpc, rpc, SPACE_SELECTED_EVENT, selectedSpaceId } from "../../lib/query/rpc";
import { useEventListener } from "../../lib/use-event-listener";

const PlanIntro = lazyComponent(() =>
  import("../account/PlanIntro").then((module) => module.PlanIntro),
);

const PaywallPage = lazyComponent(() =>
  import("../../pages/auth/Paywall").then((module) => module.PaywallPage),
);

// A status keeps the client of the space it was read for: another tab can select another
// organization, and a plan choice must bill the one whose prices are on screen.
type GateState =
  | { kind: "loading" }
  | { kind: "open"; status?: BillingStatus; client?: RpcClient; spaceId?: string | null }
  | { kind: "paywall"; status: BillingStatus; client: RpcClient; spaceId: string | null };

const BillingContext = createContext<{
  status: BillingStatus | null;
  spaceId?: string | null;
  refresh?: () => void;
}>({
  status: null,
});

/** The latest billing status (`null` when the deployment does not bill) and the space it belongs to. */
export function useBilling() {
  return useContext(BillingContext);
}

function loadMe(): Promise<Me> {
  const primed = peekInitialBootstrap();
  if (!primed) return rpc.me();
  return primed.then(
    (bootstrap) => bootstrap.me,
    () => rpc.me(),
  );
}

function gateFor(status: BillingStatus, client: RpcClient, spaceId: string | null): GateState {
  return { kind: status.access ? "open" : "paywall", status, client, spaceId };
}

const BILLING_OPEN_USER_KEY = "rakazo:billing-open-user";

const PLAN_INTRO_KEY = "rakazo:plan-intro";

function matchesStoredUser(key: string, userId: string | null): boolean {
  if (!userId) return false;
  try {
    return window.localStorage.getItem(key) === userId;
  } catch {
    return false;
  }
}

function setCachedOpenGate(userId: string | null, open: boolean): void {
  try {
    if (open && userId) window.localStorage.setItem(BILLING_OPEN_USER_KEY, userId);
    else window.localStorage.removeItem(BILLING_OPEN_USER_KEY);
  } catch {
    // Ignore storage failures in private mode.
  }
}

/**
 * Holds the app behind the paywall when the deployment bills. Self-hosted
 * installs only make the capabilities request. Enforcement belongs to the API,
 * so a failed lookup here falls through to the app. Returning users whose last
 * verified gate was open paint immediately while this effect rechecks in the background.
 */
export function SubscriptionGate({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback: ReactNode;
}) {
  const userId = useQueryUserId();
  const [state, setState] = useState<GateState>(() =>
    matchesStoredUser(BILLING_OPEN_USER_KEY, userId) ? { kind: "open" } : { kind: "loading" },
  );
  // Capture the speculative first-load bootstrap during initial render, before children
  // (Shell) can consume it via takeInitialBootstrap() in their own render/effects.
  const initialBootstrap = useRef<{
    userId: string | null;
    promise: Promise<AppBootstrap> | undefined;
  } | null>(null);
  if (initialBootstrap.current === null) {
    initialBootstrap.current = { userId, promise: peekInitialBootstrap() };
  }
  // This tab's organization. Another tab can select another one at any time; only a switch made
  // here (SPACE_SELECTED_EVENT) moves billing with it.
  const tabSpaceId = useRef<string | null>(null);
  const [introUser, setIntroUser] = useState<string | null>(null);
  const [supportChat, setSupportChat] = useState<SupportChat | null>(null);
  const { t } = useLingui();
  // `?plans` links straight to the plan choice and can carry the tier and billing period.
  const [searchParams, setSearchParams] = useSearchParams();
  const plansOpen = searchParams.has("plans");
  const selection = readPlanSelection(searchParams);
  const setPlansOpen = (open: boolean) =>
    setSearchParams((params) => {
      if (open) {
        if (!params.has("plans")) params.set("plans", "");
      } else {
        params.delete("plans");
        params.delete("interval");
      }
      return params;
    });

  useEffect(() => {
    let active = true;
    const read = latestRead.current;
    // Overlap the in-flight speculative bootstrap with capabilities; never fire rpc.me()
    // unless billing is actually enabled.
    const primed =
      initialBootstrap.current?.userId === userId
        ? (initialBootstrap.current.promise ?? peekInitialBootstrap())
        : peekInitialBootstrap();
    const primedMe = primed
      ? primed.then(
          (bootstrap) => bootstrap.me,
          () => undefined,
        )
      : undefined;
    fetchAuthCapabilities()
      .then(async (capabilities): Promise<GateState | null> => {
        if (!capabilities.billing) return { kind: "open" };
        const me = (await primedMe) ?? (await loadMe());
        if (!me.billingEnabled) return { kind: "open" };
        if (active && capabilities.crispWebsiteId) {
          setSupportChat({
            crispWebsiteId: capabilities.crispWebsiteId,
            email: me.email,
            name: me.name,
          });
        }
        // Without a saved selection the server picked `me.spaceId`; naming it keeps billing on
        // it, so a deleted or left organization is rejected rather than resolved to another one.
        // A returning user can switch Spaces while this check is in flight, so keep following
        // `tabSpaceId` until the status matches the Space currently open in this tab.
        while (active) {
          const spaceId = tabSpaceId.current ?? selectedSpaceId() ?? me.spaceId;
          tabSpaceId.current = spaceId;
          const client = createSpaceRpc(spaceId);
          const status = await loadBillingStatus(client);
          if (!active || read !== latestRead.current) return null;
          if (tabSpaceId.current === spaceId) {
            setIntroUser(
              me.needsSignupSurvey &&
                !status.access &&
                !matchesStoredUser(PLAN_INTRO_KEY, me.userId)
                ? me.userId
                : null,
            );
            return gateFor(status, client, spaceId);
          }
        }
        return null;
      })
      .catch((): GateState | null => (read === latestRead.current ? { kind: "open" } : null))
      .then((next) => {
        if (!active || !next || read !== latestRead.current) return;
        setCachedOpenGate(userId, next.kind === "open");
        setState(next);
      });
    return () => {
      active = false;
    };
  }, [userId]);

  // Once billing has answered, checks keep running, even after a later read fails and the gate
  // drops its status.
  const [billed, setBilled] = useState(false);
  if (!billed && state.kind !== "loading" && state.status !== undefined) setBilled(true);
  // Numbered, so an older read (say, for the Space just left) never replaces a newer one.
  const latestRead = useRef(0);
  // Focus and visibility can fire together. Both must wait for the same provider sync
  // so a stale status read cannot win while the checkout webhook is still in flight.
  const checkout = useRef<{ monthlyAmountCents?: number; refresh?: Promise<BillingStatus> } | null>(
    null,
  );
  const onDesktopCheckout = (monthlyAmountCents?: number) => {
    checkout.current = { monthlyAmountCents };
  };
  useEffect(
    () => () => {
      latestRead.current += 1;
    },
    [],
  );
  // Checkout can finish in another window (the system browser on desktop), and a free period
  // can end while the app is open.
  const recheck = (onFailure?: () => void) => {
    if (document.visibilityState === "hidden") return;
    const read = ++latestRead.current;
    const spaceId = tabSpaceId.current;
    const client = createSpaceRpc(spaceId);
    const pending = checkout.current;
    if (pending && !pending.refresh) {
      pending.refresh = client.billing
        .refresh()
        .catch(() => client.billing.status())
        .finally(() => {
          // Returning to the app does not mean the browser checkout has finished.
          pending.refresh = undefined;
        });
    }
    const statusRead = pending?.refresh ?? client.billing.status();
    statusRead
      .then((status) => {
        if (read !== latestRead.current) return;
        const subscribed = status.state === "active" || status.state === "trialing";
        if (
          pending &&
          checkout.current === pending &&
          status.access &&
          (pending.monthlyAmountCents === undefined
            ? state.kind === "paywall" || subscribed
            : subscribed &&
              status.funding === "credits" &&
              status.monthlyAmountCents === pending.monthlyAmountCents)
        ) {
          checkout.current = null;
          if (plansOpen) setPlansOpen(false);
        }
        setCachedOpenGate(userId, status.access);
        setState(gateFor(status, client, spaceId));
      })
      .catch(() => {
        if (read === latestRead.current) onFailure?.();
      });
  };
  useEventListener(billed ? window : null, "focus", () => recheck());
  useEventListener(billed ? document : null, "visibilitychange", () => recheck());
  // Another Space can belong to another organization with its own invite link and plan: the
  // previous one's link is dropped at once, and billing reloads for the new one.
  // Listen from mount so returning users who switch Spaces while the initial check is pending
  // update `tabSpaceId` before the stale Space's answer lands.
  // If the new Space's read fails, nothing of the previous one stays: the app opens without a
  // status, as on any failed lookup, since the API enforces access.
  useEventListener<EventTarget, string>(window, SPACE_SELECTED_EVENT, () => {
    checkout.current = null;
    tabSpaceId.current = selectedSpaceId();
    if (!billed) return;
    setState((current) =>
      current.kind !== "loading" && current.status
        ? { ...current, status: { ...current.status, referral: null } }
        : current,
    );
    recheck(() => setState({ kind: "open" }));
  });

  // On the required paywall only: the plans dialog blocks pointer input outside itself.
  useSupportChat(state.kind === "paywall" ? supportChat : null);

  const refreshBilling = useCallback(() => {
    recheck();
  }, [recheck]);
  const billingContextValue = useMemo(
    () => ({
      status: state.kind === "open" ? (state.status ?? null) : null,
      spaceId: state.kind === "open" ? state.spaceId : undefined,
      refresh: billed ? refreshBilling : undefined,
    }),
    [state, billed, refreshBilling],
  );

  if (state.kind === "loading") return fallback;
  if (state.kind === "paywall") {
    if (
      introUser &&
      introUser === userId &&
      !plansOpen &&
      state.status.state === "none" &&
      state.status.canManage &&
      state.status.trialAvailable &&
      !state.status.hasCustomer
    ) {
      return (
        <Suspense fallback={fallback}>
          <PlanIntro
            onDone={() => {
              setIntroUser(null);
              try {
                window.localStorage.setItem(PLAN_INTRO_KEY, introUser);
              } catch {
                // The in-memory dismissal still lets checkout proceed.
              }
            }}
          />
        </Suspense>
      );
    }
    return (
      <Suspense fallback={fallback}>
        <PaywallPage
          key={state.spaceId}
          onDesktopCheckout={onDesktopCheckout}
          status={state.status}
          client={state.client}
          {...selection}
        />
      </Suspense>
    );
  }
  return (
    <BillingContext.Provider value={billingContextValue}>
      {children}
      {state.status && state.client ? (
        // Over the app rather than replacing it, so closing keeps its state.
        <Dialog open={plansOpen} onOpenChange={setPlansOpen}>
          <DialogContent
            aria-label={t`Choose how to use Rakazo`}
            // It fills the window, and macOS keeps its window buttons on the left in every
            // language, so the close button stays on the right.
            className="inset-0 top-0 left-0 block h-dvh max-h-none max-w-none translate-x-0 translate-y-0 overflow-y-auto rounded-none bg-background p-0 ring-0 sm:max-w-none rtl:*:data-[slot=dialog-close]:start-4.5 rtl:*:data-[slot=dialog-close]:end-auto"
          >
            <Suspense fallback={fallback}>
              <PaywallPage
                key={state.spaceId}
                onDesktopCheckout={onDesktopCheckout}
                status={state.status}
                client={state.client}
                dismissible
                {...selection}
              />
            </Suspense>
          </DialogContent>
        </Dialog>
      ) : null}
    </BillingContext.Provider>
  );
}
