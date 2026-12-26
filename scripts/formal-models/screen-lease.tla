---- MODULE screen_lease ----
EXTENDS Integers, FiniteSets, TLC

\* Formal model of sandbox screen lease fencing (packages/core/src/node/screen-lease.ts)
\* and supervisor screen allocation, warm/full release, failed teardown retry, and restart recovery
\* (infra/sandboxes/supervisor/src/supervisor-logic.ts, screens.ts, routes.ts).

CONSTANTS
  Owners,                 \* Execution owners (e.g. {1, 2})
  MaxFence,               \* Maximum monotonic lease fence (e.g. 3)
  MaxFaults,              \* Bound on teardown failures + supervisor restarts for finite liveness
  SkipTakeFenceGuard,
  SkipReleaseFenceGuard,
  KillOnRejectedRelease,
  DropFenceOnWarmRelease,
  SkipFailedTeardownRetry

VARIABLES
  hasRegistry,            \* FALSE after supervisor restart until next claim resets managed screens
  slotPresent,            \* Whether screenId currently has a slot in the supervisor registry
  slotOwner,              \* Owner of current slot (0 = none)
  slotFence,              \* Fence of current slot (0 = none)
  slotReleasing,          \* TRUE while release teardown is in progress or failed
  teardownFailed,         \* TRUE when release teardown failed and needs retryFailedScreenTeardown
  slotIdle,               \* TRUE after warm release (browser kept warm, control revoked)
  browserOwner,           \* Owner whose browser is currently running on the screen (0 = none)
  browserFence,           \* Fence of the running browser (0 = none)
  nextFence,              \* Next monotonic fence allocated by the API (1..MaxFence+1)
  issued,                 \* Set of leases [owner, fence] issued so far (may send delayed work)
  faults,                 \* Count of injected faults (teardown failures + supervisor restarts)
  staleControlled,        \* TRUE if a delayed older lease ever took/controlled a newer lease's screen
  staleReleased,          \* TRUE if a delayed older lease ever released a newer lease's slot
  staleBrowserKilled,     \* TRUE if a rejected release ever killed a live newer owner's browser
  fenceRegressed          \* TRUE if a retained slot's fence ever decreased without full release/restart

vars == <<
  hasRegistry, slotPresent, slotOwner, slotFence, slotReleasing, teardownFailed, slotIdle,
  browserOwner, browserFence, nextFence, issued, faults,
  staleControlled, staleReleased, staleBrowserKilled, fenceRegressed
>>

\* Exact mirrors of canTakeScreenLease and canReleaseScreenLease in packages/core/src/node/screen-lease.ts.
CanTake(curOwner, curFence, inOwner, inFence) ==
  IF inFence = 0 THEN FALSE
  ELSE IF curFence = 0 \/ (curOwner = inOwner /\ curFence = inFence) THEN TRUE
  ELSE inFence > curFence

CanRelease(curOwner, curFence, inOwner, inFence) ==
  IF inFence = 0 \/ curFence = 0 \/ (curOwner = inOwner /\ curFence = inFence) THEN TRUE
  ELSE inOwner = curOwner /\ inFence >= curFence

\* --- Initial State ---
Init ==
  /\ hasRegistry = TRUE
  /\ slotPresent = FALSE
  /\ slotOwner = 0
  /\ slotFence = 0
  /\ slotReleasing = FALSE
  /\ teardownFailed = FALSE
  /\ slotIdle = FALSE
  /\ browserOwner = 0
  /\ browserFence = 0
  /\ nextFence = 1
  /\ issued = {}
  /\ faults = 0
  /\ staleControlled = FALSE
  /\ staleReleased = FALSE
  /\ staleBrowserKilled = FALSE
  /\ fenceRegressed = FALSE

\* --- Actions ---

\* API issues a new monotonic lease (owner, nextFence) for a run or takeover.
IssueLease(owner) ==
  /\ nextFence <= MaxFence
  /\ issued' = issued \union {[owner |-> owner, fence |-> nextFence]}
  /\ nextFence' = nextFence + 1
  /\ UNCHANGED <<
       hasRegistry, slotPresent, slotOwner, slotFence, slotReleasing, teardownFailed, slotIdle,
       browserOwner, browserFence, faults,
       staleControlled, staleReleased, staleBrowserKilled, fenceRegressed
     >>

\* Execution claims or drives the screen (mirrors ensureManagedScreenAttempt + retryFailedScreenTeardown + nextScreenIndex).
ClaimOrControl(lease) ==
  /\ lease \in issued
  /\ IF ~hasRegistry
     THEN \* Supervisor lost in-memory registry: reset managed screens, then allocate fresh slot.
          /\ hasRegistry' = TRUE
          /\ slotPresent' = TRUE
          /\ slotOwner' = lease.owner
          /\ slotFence' = lease.fence
          /\ slotReleasing' = FALSE
          /\ teardownFailed' = FALSE
          /\ slotIdle' = FALSE
          /\ browserOwner' = lease.owner
          /\ browserFence' = lease.fence
          /\ UNCHANGED <<nextFence, issued, faults, staleControlled, staleReleased, staleBrowserKilled, fenceRegressed>>
     ELSE IF ~slotPresent
          THEN \* Free slot: allocate directly.
               /\ slotPresent' = TRUE
               /\ slotOwner' = lease.owner
               /\ slotFence' = lease.fence
               /\ slotReleasing' = FALSE
               /\ teardownFailed' = FALSE
               /\ slotIdle' = FALSE
               /\ browserOwner' = lease.owner
               /\ browserFence' = lease.fence
               /\ UNCHANGED <<hasRegistry, nextFence, issued, faults, staleControlled, staleReleased, staleBrowserKilled, fenceRegressed>>
          ELSE IF slotReleasing
               THEN \* Previous teardown failed/stalled: retryFailedScreenTeardown fences older leases, then reclaims.
                    /\ teardownFailed
                    /\ ~SkipFailedTeardownRetry
                    /\ (SkipTakeFenceGuard \/ CanTake(slotOwner, slotFence, lease.owner, lease.fence))
                    /\ LET isStale == ~CanTake(slotOwner, slotFence, lease.owner, lease.fence)
                       IN /\ slotPresent' = TRUE
                          /\ slotOwner' = lease.owner
                          /\ slotFence' = lease.fence
                          /\ slotReleasing' = FALSE
                          /\ teardownFailed' = FALSE
                          /\ slotIdle' = FALSE
                          /\ browserOwner' = lease.owner
                          /\ browserFence' = lease.fence
                          /\ staleControlled' = (staleControlled \/ isStale)
                          /\ fenceRegressed' = (fenceRegressed \/ lease.fence < slotFence)
                          /\ UNCHANGED <<hasRegistry, nextFence, issued, faults, staleReleased, staleBrowserKilled>>
               ELSE \* Active or warm-idle slot: check canTakeScreenLease.
                    /\ (SkipTakeFenceGuard \/ CanTake(slotOwner, slotFence, lease.owner, lease.fence))
                    /\ LET isStale == ~CanTake(slotOwner, slotFence, lease.owner, lease.fence)
                           browserStale == browserFence > 0 /\ lease.fence < browserFence
                       IN /\ slotOwner' = lease.owner
                          /\ slotFence' = lease.fence
                          /\ slotIdle' = FALSE
                          /\ browserOwner' = lease.owner
                          /\ browserFence' = lease.fence
                          /\ staleControlled' = (staleControlled \/ isStale \/ browserStale)
                          /\ fenceRegressed' = (fenceRegressed \/ lease.fence < slotFence)
                          /\ UNCHANGED <<hasRegistry, slotPresent, slotReleasing, teardownFailed, nextFence, issued, faults, staleReleased, staleBrowserKilled>>

\* Delayed or current DELETE /screen request (mirrors releaseAssignedScreen + screenReleaseStopCommand).
\* cancelRunWork = TRUE stops browser & deletes slot; cancelRunWork = FALSE retains warm browser.
StartRelease(lease, cancelRunWork) ==
  /\ lease \in issued
  /\ IF ~hasRegistry
     THEN \* Missing registry after supervisor restart: only cancelRunWork stops orphaned browser.
          IF cancelRunWork /\ browserFence > 0
          THEN /\ browserOwner' = 0
               /\ browserFence' = 0
               /\ UNCHANGED <<
                    hasRegistry, slotPresent, slotOwner, slotFence, slotReleasing, teardownFailed, slotIdle,
                    nextFence, issued, faults, staleControlled, staleReleased, staleBrowserKilled, fenceRegressed
                  >>
          ELSE UNCHANGED vars
     ELSE IF ~slotPresent
          THEN UNCHANGED vars
          ELSE LET allowed == CanRelease(slotOwner, slotFence, lease.owner, lease.fence)
               IN IF ~allowed /\ ~SkipReleaseFenceGuard
                  THEN \* Present registry + rejected release: newer fence owns screen, MUST NOT kill browser.
                       IF KillOnRejectedRelease /\ cancelRunWork /\ browserFence > 0
                       THEN /\ browserOwner' = 0
                            /\ browserFence' = 0
                            /\ staleBrowserKilled' = TRUE
                            /\ UNCHANGED <<
                                 hasRegistry, slotPresent, slotOwner, slotFence, slotReleasing, teardownFailed, slotIdle,
                                 nextFence, issued, faults, staleControlled, staleReleased, fenceRegressed
                               >>
                       ELSE UNCHANGED vars
                  ELSE \* Release accepted (or guard mutated away): mark slot releasing.
                       /\ ~slotReleasing
                       /\ slotReleasing' = TRUE
                       /\ teardownFailed' = FALSE
                       /\ staleReleased' = (staleReleased \/ ~allowed)
                       /\ UNCHANGED <<
                            hasRegistry, slotPresent, slotOwner, slotFence, slotIdle,
                            browserOwner, browserFence, nextFence, issued, faults,
                            staleControlled, staleBrowserKilled, fenceRegressed
                          >>

\* Complete a warm release (mirrors completeWarmReleasedScreen: keeps browser warm AND retains fence).
CompleteWarmRelease ==
  /\ hasRegistry
  /\ slotPresent
  /\ slotReleasing
  /\ ~teardownFailed
  /\ slotReleasing' = FALSE
  /\ slotIdle' = TRUE
  /\ IF DropFenceOnWarmRelease
     THEN /\ slotOwner' = 0
          /\ slotFence' = 0
          /\ fenceRegressed' = (fenceRegressed \/ slotFence > 0)
     ELSE /\ UNCHANGED <<slotOwner, slotFence, fenceRegressed>>
  /\ UNCHANGED <<
       hasRegistry, slotPresent, teardownFailed, browserOwner, browserFence, nextFence, issued, faults,
       staleControlled, staleReleased, staleBrowserKilled
     >>

\* Complete a full release / cancellation (mirrors completeReleasedScreen: deletes slot & stops browser).
CompleteFullRelease ==
  /\ hasRegistry
  /\ slotPresent
  /\ slotReleasing
  /\ ~teardownFailed
  /\ slotPresent' = FALSE
  /\ slotOwner' = 0
  /\ slotFence' = 0
  /\ slotReleasing' = FALSE
  /\ slotIdle' = FALSE
  /\ browserOwner' = 0
  /\ browserFence' = 0
  /\ UNCHANGED <<
       hasRegistry, teardownFailed, nextFence, issued, faults,
       staleControlled, staleReleased, staleBrowserKilled, fenceRegressed
     >>

\* Teardown command fails during release (bounded fault): leaves slotReleasing = TRUE until retried.
FailTeardown ==
  /\ hasRegistry
  /\ slotPresent
  /\ slotReleasing
  /\ ~teardownFailed
  /\ faults < MaxFaults
  /\ teardownFailed' = TRUE
  /\ faults' = faults + 1
  /\ UNCHANGED <<
       hasRegistry, slotPresent, slotOwner, slotFence, slotReleasing, slotIdle,
       browserOwner, browserFence, nextFence, issued,
       staleControlled, staleReleased, staleBrowserKilled, fenceRegressed
     >>

\* Supervisor restarts (bounded fault): loses in-memory registry while container browser may remain running.
SupervisorRestart ==
  /\ hasRegistry
  /\ slotPresent
  /\ faults < MaxFaults
  /\ hasRegistry' = FALSE
  /\ slotPresent' = FALSE
  /\ slotOwner' = 0
  /\ slotFence' = 0
  /\ slotReleasing' = FALSE
  /\ teardownFailed' = FALSE
  /\ slotIdle' = FALSE
  /\ faults' = faults + 1
  /\ UNCHANGED <<
       browserOwner, browserFence, nextFence, issued,
       staleControlled, staleReleased, staleBrowserKilled, fenceRegressed
     >>

AnyClaimOrControl == \E l \in issued : ClaimOrControl(l)

Next ==
  \/ \E o \in Owners : IssueLease(o)
  \/ AnyClaimOrControl
  \/ \E l \in issued, cancel \in BOOLEAN : StartRelease(l, cancel)
  \/ CompleteWarmRelease
  \/ CompleteFullRelease
  \/ FailTeardown
  \/ SupervisorRestart

\* Fairness: once leases are issued, teardown completes or a newer claim recovers a failed teardown.
Fairness ==
  /\ \A o \in Owners : WF_vars(IssueLease(o))
  /\ WF_vars(AnyClaimOrControl)
  /\ WF_vars(CompleteFullRelease)

Spec == Init /\ [][Next]_vars /\ Fairness

\* --- Invariants ---

TypeOK ==
  /\ hasRegistry \in BOOLEAN
  /\ slotPresent \in BOOLEAN
  /\ slotOwner \in (Owners \union {0})
  /\ slotFence \in 0..MaxFence
  /\ slotReleasing \in BOOLEAN
  /\ teardownFailed \in BOOLEAN
  /\ slotIdle \in BOOLEAN
  /\ browserOwner \in (Owners \union {0})
  /\ browserFence \in 0..MaxFence
  /\ nextFence \in 1..(MaxFence + 1)
  /\ faults \in 0..MaxFaults

\* 1. An older lease can never control or take over a screen owned by a newer lease.
NoStaleControl == ~staleControlled

\* 2. An older lease can never release a slot owned by a newer lease.
NoStaleRelease == ~staleReleased

\* 3. A rejected release (present registry) can never kill the active owner's browser.
NoStaleBrowserKill == ~staleBrowserKilled

\* 4. A retained slot's fence never regresses (e.g. warm release must retain the fence).
MonotonicSlotFence == ~fenceRegressed

\* --- Liveness ---

\* 5. A screen stuck in `releasing` (or after restart) never wedges permanently:
\*    it is always eventually not releasing.
NoWedgedRelease ==
  [](slotReleasing => <>(~slotReleasing))

====
