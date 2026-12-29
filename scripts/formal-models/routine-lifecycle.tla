---- MODULE routine_lifecycle ----
EXTENDS TLC

\* One spent, inactive one-shot in routine-end.ts. A worker reads eligibility
\* before deleteMany. Concurrent edits may leave active and nextRunAt unchanged.
CONSTANTS EventOnlyGuard, SkipRunGuard, SkipCronGuard
VARIABLES eligibleRead, subscription, oneShot, running, deleted
vars == <<eligibleRead, subscription, oneShot, running, deleted>>

Init ==
  /\ eligibleRead = FALSE
  /\ subscription = "none"
  /\ oneShot = TRUE
  /\ running = FALSE
  /\ deleted = FALSE

Read ==
  /\ oneShot /\ subscription = "none"
  /\ eligibleRead' = TRUE
  /\ UNCHANGED <<subscription, oneShot, running, deleted>>

Subscribe ==
  /\ subscription = "none"
  /\ subscription' \in {"event", "app"}
  /\ UNCHANGED <<eligibleRead, oneShot, running, deleted>>

Reschedule ==
  /\ oneShot
  /\ oneShot' = FALSE
  /\ UNCHANGED <<eligibleRead, subscription, running, deleted>>

RunTransition ==
  /\ running' = ~running
  /\ UNCHANGED <<eligibleRead, subscription, oneShot, deleted>>

\* Keep the values at deletion so invariants can inspect what was removed.
Delete ==
  /\ eligibleRead
  /\ IF EventOnlyGuard THEN subscription # "event" ELSE subscription = "none"
  /\ SkipRunGuard \/ ~running
  /\ SkipCronGuard \/ oneShot
  /\ deleted' = TRUE
  /\ UNCHANGED <<eligibleRead, subscription, oneShot, running>>

Next == ~deleted /\ (Read \/ Subscribe \/ Reschedule \/ RunTransition \/ Delete)
Spec == Init /\ [][Next]_vars

NoDeletionWithSubscriptions == deleted => subscription = "none"
NoDeletionWithActiveRuns == deleted => ~running
PreserveRescheduledRoutine == deleted => oneShot
====
