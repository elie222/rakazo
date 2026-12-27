---- MODULE run_lifecycle ----
EXTENDS Integers, FiniteSets, Sequences

\* One public task points to one run. run-lease.tla checks ownership of
\* writes. Here each worker action is an accepted, fenced transaction.
\* history holds committed attempt outcomes. streak is a specification-only
\* oracle for the budget computed from the retained rows.
CONSTANTS MaxClaims, CountClaims, CountWaits, KeepStreak, SplitFailureWrite,
          SkipResumeGuard, SkipRetryUniqueness

VARIABLES status, fence, history, active, streak, cancelled, retries
vars == <<status, fence, history, active, streak, cancelled, retries>>

Init ==
  /\ status = "queued"
  /\ fence = 0
  /\ history = <<>>
  /\ active = 0
  /\ streak = 0
  /\ cancelled = FALSE
  /\ retries = 0

\* A computer switch can release a claim before creating an attempt.
Claim ==
  /\ status = "queued" /\ fence < MaxClaims
  /\ status' = "leased"
  /\ fence' = fence + 1
  /\ active' = IF CountClaims THEN fence + 1 ELSE active
  /\ UNCHANGED <<history, streak, cancelled, retries>>

Release ==
  /\ status = "leased"
  /\ status' = "queued"
  /\ UNCHANGED <<fence, history, active, streak, cancelled, retries>>

Start ==
  /\ status = "leased"
  /\ status' = "running"
  /\ active' = fence
  /\ UNCHANGED <<fence, history, streak, cancelled, retries>>

\* Compare to setupFailureStreak: skip waits, stop at any other outcome.
Failures ==
  {i \in 1..Len(history) : history[i] = "error" /\
    \A j \in (i+1)..Len(history) : history[j] \in {"error", "wait"}}

\* A limit of two makes failure, neutral wait, failure observable.
Finish(result) ==
  /\ status = "running"
  /\ LET lost == SplitFailureWrite /\ result = "error" /\ streak = 0
     IN /\ history' = IF lost THEN history ELSE Append(history, result)
        /\ active' = IF lost THEN active ELSE 0
  /\ status' = CASE result = "error" -> IF Cardinality(Failures) = 1 THEN "failed" ELSE "queued"
                 [] result = "question" -> "waiting"
                 [] result \in {"wait", "interrupted"} -> "queued"
                 [] OTHER -> result
  /\ streak' = CASE result = "error" -> streak + 1
                 [] result = "wait" -> IF CountWaits THEN streak + 1 ELSE streak
                 [] OTHER -> IF KeepStreak THEN streak ELSE 0
  /\ UNCHANGED <<fence, cancelled, retries>>

\* A delayed answer can race cancellation of a question.
Answer ==
  /\ status = "waiting" \/ (SkipResumeGuard /\ cancelled /\ Len(history) > 0
                            /\ history[Len(history)] = "question")
  /\ status' = "queued"
  /\ UNCHANGED <<fence, history, active, streak, cancelled, retries>>

Cancel ==
  /\ status \in {"queued", "leased", "running", "waiting"}
  /\ status' = "cancelled"
  /\ history' = IF status = "running" THEN Append(history, "cancelled") ELSE history
  /\ active' = 0
  /\ cancelled' = TRUE
  /\ UNCHANGED <<fence, streak, retries>>

\* Two deliveries can both have observed an eligible failure. The unique
\* retryOfRunId constraint arbitrates at commit. Only count successors.
Retry ==
  /\ status = "failed" /\ retries < 2
  /\ (retries = 0 \/ SkipRetryUniqueness)
  /\ retries' = retries + 1
  /\ UNCHANGED <<status, fence, history, active, streak, cancelled>>

Next ==
  \/ Claim \/ Release \/ Start \/ Answer \/ Cancel \/ Retry
  \/ Finish("error") \/ Finish("wait") \/ Finish("interrupted")
  \/ Finish("question") \/ Finish("completed") \/ Finish("failed")

Spec == Init /\ [][Next]_vars

AttemptClosed == active = (IF status = "running" THEN fence ELSE 0)
SetupBudget ==
  /\ status = "running" => streak = Cardinality(Failures)
  /\ streak = 2 => status = "failed"
CancellationFinal == cancelled => status = "cancelled"
OneSuccessor == retries <= 1
====
