---- MODULE run_lease ----
EXTENDS Integers, FiniteSets, TLC

\* Formal model of multi-worker run lease fencing, takeover, graceful shutdown requeue,
\* and fenced finalization in packages/adapters/src/runs/lifecycle/run-lifecycle.ts.

CONSTANTS
  Workers,                 \* Competing worker processes (e.g. {1, 2})
  MaxFence,                \* Maximum lease fence (e.g. 3)
  MaxFaults,               \* Bound on crashes/lease expirations + shutdowns for finite liveness
  SkipClaimFenceCAS,
  SkipFinalizeFenceGuard,
  SkipRequeueFenceGuard,
  SkipExpiredTakeover

VARIABLES
  status,                  \* "queued" | "leased" | "running" | "completed" | "failed" | "cancelled"
  leaseOwner,              \* Current DB leaseOwner (0 = none)
  leaseFence,              \* Current DB monotonic leaseFence (0..MaxFence)
  leaseExpired,            \* TRUE once leaseExpiresAt <= now
  workerPhase,             \* [Workers -> "idle" | "claimed" | "running" | "crashed"]
  workerFence,             \* [Workers -> 0..MaxFence] (the fence this worker believes it holds)
  faults,                  \* Injected faults (0..MaxFaults)
  finalizations,           \* Number of times finalizeRun succeeded (must stay <= 1)
  staleFinalized,          \* TRUE if any finalize write succeeded without owning the active lease
  staleRequeued            \* TRUE if any requeue write succeeded without owning the active lease

vars == <<
  status, leaseOwner, leaseFence, leaseExpired,
  workerPhase, workerFence, faults, finalizations,
  staleFinalized, staleRequeued
>>

TerminalStatuses == {"completed", "failed", "cancelled"}

\* --- Initial State ---
Init ==
  /\ status = "queued"
  /\ leaseOwner = 0
  /\ leaseFence = 0
  /\ leaseExpired = FALSE
  /\ workerPhase = [w \in Workers |-> "idle"]
  /\ workerFence = [w \in Workers |-> 0]
  /\ faults = 0
  /\ finalizations = 0
  /\ staleFinalized = FALSE
  /\ staleRequeued = FALSE

\* --- Actions ---

\* Worker claims a queued run or takes over an expired leased/running run (mirrors claimRun).
ClaimRun(w) ==
  /\ workerPhase[w] = "idle"
  /\ leaseFence < MaxFence
  /\ LET canTakeExpired == status \in {"leased", "running"} /\ leaseExpired /\ ~SkipExpiredTakeover
         canClaim == status = "queued" \/ canTakeExpired
         nextF == IF SkipClaimFenceCAS /\ leaseFence > 0 THEN leaseFence ELSE leaseFence + 1
     IN /\ canClaim
        /\ status' = "leased"
        /\ leaseOwner' = w
        /\ leaseFence' = nextF
        /\ leaseExpired' = FALSE
        /\ workerPhase' = [workerPhase EXCEPT ![w] = "claimed"]
        /\ workerFence' = [workerFence EXCEPT ![w] = nextF]
        /\ UNCHANGED <<faults, finalizations, staleFinalized, staleRequeued>>

\* Worker promotes its claimed lease from "leased" to "running" (mirrors claimRun step 2).
PromoteToRunning(w) ==
  /\ workerPhase[w] = "claimed"
  /\ IF status = "leased" /\ leaseOwner = w /\ leaseFence = workerFence[w]
     THEN /\ status' = "running"
          /\ workerPhase' = [workerPhase EXCEPT ![w] = "running"]
          /\ UNCHANGED <<leaseOwner, leaseFence, leaseExpired, workerFence, faults, finalizations, staleFinalized, staleRequeued>>
     ELSE \* Lease was lost before promotion; worker backs off cleanly.
          /\ workerPhase' = [workerPhase EXCEPT ![w] = "idle"]
          /\ workerFence' = [workerFence EXCEPT ![w] = 0]
          /\ UNCHANGED <<status, leaseOwner, leaseFence, leaseExpired, faults, finalizations, staleFinalized, staleRequeued>>

\* Heartbeat renewal (mirrors renewRunLease).
RenewLease(w) ==
  /\ workerPhase[w] = "running"
  /\ status = "running"
  /\ leaseOwner = w
  /\ leaseFence = workerFence[w]
  /\ leaseExpired = TRUE
  /\ leaseExpired' = FALSE
  /\ UNCHANGED <<status, leaseOwner, leaseFence, workerPhase, workerFence, faults, finalizations, staleFinalized, staleRequeued>>

\* Worker finalizes the run (mirrors finalizeRun / failRunBeforeTurn).
FinalizeRun(w) ==
  /\ workerPhase[w] = "running"
  /\ LET ownsLease == status = "running" /\ leaseOwner = w /\ leaseFence = workerFence[w]
         canWrite == ownsLease \/ (SkipFinalizeFenceGuard /\ status \notin TerminalStatuses)
     IN IF canWrite
        THEN /\ status' = "completed"
             /\ leaseOwner' = 0
             /\ leaseExpired' = FALSE
             /\ workerPhase' = [workerPhase EXCEPT ![w] = "idle"]
             /\ workerFence' = [workerFence EXCEPT ![w] = 0]
             /\ finalizations' = finalizations + 1
             /\ staleFinalized' = (staleFinalized \/ ~ownsLease)
             /\ UNCHANGED <<leaseFence, faults, staleRequeued>>
        ELSE \* Fenced out: worker observes lost lease and exits cleanly.
             /\ workerPhase' = [workerPhase EXCEPT ![w] = "idle"]
             /\ workerFence' = [workerFence EXCEPT ![w] = 0]
             /\ UNCHANGED <<status, leaseOwner, leaseFence, leaseExpired, faults, finalizations, staleFinalized, staleRequeued>>

\* Graceful shutdown / interrupted run requeue (mirrors requeueInterruptedRun).
ShutdownRequeue(w) ==
  /\ workerPhase[w] = "running"
  /\ faults < MaxFaults
  /\ LET ownsLease == status = "running" /\ leaseOwner = w /\ leaseFence = workerFence[w]
         canWrite == ownsLease \/ (SkipRequeueFenceGuard /\ status = "running")
     IN IF canWrite
        THEN /\ status' = "queued"
             /\ leaseOwner' = 0
             /\ leaseExpired' = FALSE
             /\ workerPhase' = [workerPhase EXCEPT ![w] = "idle"]
             /\ workerFence' = [workerFence EXCEPT ![w] = 0]
             /\ faults' = faults + 1
             /\ staleRequeued' = (staleRequeued \/ ~ownsLease)
             /\ UNCHANGED <<leaseFence, finalizations, staleFinalized>>
        ELSE \* Fenced out: stale shutdown requeue is a safe no-op.
             /\ workerPhase' = [workerPhase EXCEPT ![w] = "idle"]
             /\ workerFence' = [workerFence EXCEPT ![w] = 0]
             /\ UNCHANGED <<status, leaseOwner, leaseFence, leaseExpired, faults, finalizations, staleFinalized, staleRequeued>>

\* Lease expires (worker paused, GC'd, or partitioned) while run is leased/running.
ExpireLease ==
  /\ status \in {"leased", "running"}
  /\ ~leaseExpired
  /\ faults < MaxFaults
  /\ leaseExpired' = TRUE
  /\ faults' = faults + 1
  /\ UNCHANGED <<status, leaseOwner, leaseFence, workerPhase, workerFence, finalizations, staleFinalized, staleRequeued>>

\* Worker crashes without running finishRunAttempt (lease eventually expires and another worker takes over).
CrashWorker(w) ==
  /\ workerPhase[w] \in {"claimed", "running"}
  /\ faults < MaxFaults
  /\ workerPhase' = [workerPhase EXCEPT ![w] = "crashed"]
  /\ workerFence' = [workerFence EXCEPT ![w] = 0]
  /\ leaseExpired' = TRUE
  /\ faults' = faults + 1
  /\ UNCHANGED <<status, leaseOwner, leaseFence, finalizations, staleFinalized, staleRequeued>>

\* Crashed worker restarts as idle.
RestartWorker(w) ==
  /\ workerPhase[w] = "crashed"
  /\ workerPhase' = [workerPhase EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<status, leaseOwner, leaseFence, leaseExpired, workerFence, faults, finalizations, staleFinalized, staleRequeued>>

\* External cancellation (user cancels run, space paused, or account deactivated).
\* A terminal cancelled run must never be resurrected by a running worker's requeue or finalization.
CancelRun ==
  /\ status \in {"queued", "leased", "running"}
  /\ status' = "cancelled"
  /\ leaseOwner' = 0
  /\ leaseExpired' = FALSE
  /\ UNCHANGED <<leaseFence, workerPhase, workerFence, faults, finalizations, staleFinalized, staleRequeued>>

Next ==
  \/ \E w \in Workers : ClaimRun(w)
  \/ \E w \in Workers : PromoteToRunning(w)
  \/ \E w \in Workers : RenewLease(w)
  \/ \E w \in Workers : FinalizeRun(w)
  \/ \E w \in Workers : ShutdownRequeue(w)
  \/ ExpireLease
  \/ \E w \in Workers : CrashWorker(w)
  \/ \E w \in Workers : RestartWorker(w)
  \/ CancelRun

Fairness ==
  /\ \A w \in Workers : WF_vars(ClaimRun(w))
  /\ \A w \in Workers : WF_vars(PromoteToRunning(w))
  /\ \A w \in Workers : WF_vars(FinalizeRun(w))
  /\ \A w \in Workers : WF_vars(RestartWorker(w))

Spec == Init /\ [][Next]_vars /\ Fairness

\* --- Invariants ---

TypeOK ==
  /\ status \in ({"queued", "leased", "running"} \union TerminalStatuses)
  /\ leaseOwner \in (Workers \union {0})
  /\ leaseFence \in 0..MaxFence
  /\ leaseExpired \in BOOLEAN
  /\ faults \in 0..MaxFaults
  /\ finalizations \in 0..2

\* 1. At most one worker ever holds any given lease fence (checked directly on worker state).
UniqueActiveLease ==
  \A w1, w2 \in Workers :
    (w1 # w2 /\ workerPhase[w1] \in {"claimed", "running"} /\ workerPhase[w2] \in {"claimed", "running"})
    => workerFence[w1] # workerFence[w2]

\* 2. A stale worker can never finalize a run owned by a newer lease.
NoStaleFinalize == ~staleFinalized

\* 3. A stale worker's shutdown requeue can never clobber a newer worker's running attempt.
NoStaleRequeue == ~staleRequeued

\* 4. A run is finalized at most once.
SingleFinalization == finalizations <= 1

\* --- Liveness ---

\* 5. Under bounded crashes/expirations and fair worker progress, every run eventually completes.
EventualCompletion == <>(status \in TerminalStatuses)

====
