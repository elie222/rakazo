---- MODULE routine_tick ----
EXTENDS Integers, TLC

\* One scheduled occurrence, two workers and one editor. Replacement can
\* choose the same nextRunAt. The editor reads before attempting its CAS.
CONSTANTS SkipWatch, SkipDue, SkipVersion
VARIABLES active, target, due, version, reads, editor, claims, stale, rewound
vars == <<active, target, due, version, reads, editor, claims, stale, rewound>>
Workers == {1,2}

Init ==
  /\ active = TRUE /\ target = 1 /\ due = TRUE /\ version = 0
  /\ reads = [w \in Workers |-> 0]
  /\ editor = -1 /\ claims = 0 /\ stale = FALSE /\ rewound = FALSE

Read(w) ==
  /\ due /\ active /\ reads[w] = 0
  /\ reads' = [reads EXCEPT ![w] = target]
  /\ UNCHANGED <<active,target,due,version,editor,claims,stale,rewound>>

Commit(w) ==
  /\ reads[w] # 0
  /\ (SkipWatch \/ reads[w] = target)
  /\ (SkipDue \/ due)
  /\ active
  /\ stale' = (stale \/ ~active \/ reads[w] # target)
  /\ due' = FALSE /\ claims' = claims + 1 /\ version' = version + 1
  /\ reads' = [reads EXCEPT ![w] = 0]
  /\ UNCHANGED <<active,target,editor,rewound>>

BeginEdit ==
  /\ editor = -1 /\ active /\ due
  /\ editor' = version
  /\ UNCHANGED <<active,target,due,version,reads,claims,stale,rewound>>

SaveEdit ==
  /\ editor >= 0 /\ (SkipVersion \/ editor = version)
  /\ rewound' = (editor # version)
  /\ editor' = -2 /\ version' = version + 1
  /\ target' = 2 /\ due' = TRUE
  /\ UNCHANGED <<active,reads,claims,stale>>

Pause ==
  /\ active /\ active' = FALSE /\ due' = FALSE /\ version' = version + 1
  /\ UNCHANGED <<target,reads,editor,claims,stale,rewound>>

Next == BeginEdit \/ SaveEdit \/ Pause \/ (\E w \in Workers : Read(w) \/ Commit(w))
Spec == Init /\ [][Next]_vars
NoStaleCommit == ~stale
SingleClaim == claims <= 1
NoStaleEdit == ~rewound
====
