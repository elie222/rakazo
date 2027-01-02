---- MODULE hosted_credits ----
EXTENDS Integers, TLC

CONSTANTS SkipFunds, DebitReplay, UseStaleAmount, OverwriteCorrection
VARIABLES balance, debit, snapshot, corrected, overcommitted
vars == <<balance, debit, snapshot, corrected, overcommitted>>
Calls == {1, 2}
Grant == 4
Hold == 3
Estimate == 1
Actual == 2

\* Distinct amounts encode absent (0), pending, settled and corrected.
Init ==
  /\ balance = Grant
  /\ debit = [c \in Calls |-> 0]
  /\ snapshot = [c \in Calls |-> 0]
  /\ corrected = {}
  /\ overcommitted = FALSE

\* Same-key retries normally return the existing entry without a debit.
Reserve(c) ==
  /\ debit[c] = 0 \/ DebitReplay
  /\ balance >= Hold \/ SkipFunds
  /\ balance' = balance - Hold
  /\ debit' = [debit EXCEPT ![c] = Hold]
  /\ overcommitted' = (balance < Hold)
  /\ UNCHANGED <<snapshot, corrected>>

Settle(c) ==
  /\ debit[c] = Hold \/ (OverwriteCorrection /\ debit[c] = Actual)
  /\ balance' = balance + debit[c] - Estimate
  /\ debit' = [debit EXCEPT ![c] = Estimate]
  /\ UNCHANGED <<snapshot, corrected, overcommitted>>

\* settleCreditsTx reads scope before locking. An ordinary settlement can
\* commit in between. A repeated correction can start after the first.
ReadScope(c) ==
  /\ debit[c] # 0 /\ snapshot[c] = 0
  /\ snapshot' = [snapshot EXCEPT ![c] = debit[c]]
  /\ UNCHANGED <<balance, debit, corrected, overcommitted>>

Reconcile(c) ==
  /\ snapshot[c] # 0
  /\ balance' = balance + (IF UseStaleAmount THEN snapshot[c] ELSE debit[c]) - Actual
  /\ debit' = [debit EXCEPT ![c] = Actual]
  /\ corrected' = corrected \cup {c}
  /\ snapshot' = [snapshot EXCEPT ![c] = 0]
  /\ UNCHANGED overcommitted

Next == \E c \in Calls : Reserve(c) \/ Settle(c) \/ ReadScope(c) \/ Reconcile(c)
Spec == Init /\ [][Next]_vars

AffordableReservation == ~overcommitted
Conservation == balance + debit[1] + debit[2] = Grant
CorrectionStands == \A c \in corrected : debit[c] = Actual
====
