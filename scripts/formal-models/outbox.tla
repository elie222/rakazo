---- MODULE outbox ----
EXTENDS Integers, Sequences, FiniteSets, TLC

\* Formal model of the mobile offline outbox coordinator (packages/core/src/composer/outbox-coordinator.ts),
\* per-message send reducer (packages/core/src/composer/send-state.ts), disk persistence (outbox-disk.ts),
\* and server-side (threadId, clientNonce) uniqueness (packages/db/prisma/schema.prisma).

CONSTANTS
  Messages,       \* Logical user messages with identical text (e.g. {1, 2})
  MaxSession,     \* Maximum session generation (e.g. 2)
  MaxFaults,      \* Bound on transient faults (lost acks + restarts) for finite liveness checking
  MutateNonceOnRetry,
  SkipReceiptScopeGuard,
  DropAfterSeqFloor,
  SkipDiskPersistOnEnqueue

VARIABLES
  restore,        \* "idle" | "ready"
  session,        \* Current active session generation (1..MaxSession)
  enqueued,       \* Subset of Messages that the user has submitted
  queue,          \* [Messages -> [present, state, nonce, acceptedSeq, afterSeq, sendSession]]
  disk,           \* [Messages -> [present, state, nonce]]
  inFlight,       \* Set of [msg, nonce, dispatchSession, responseSeq]
  serverMsgs,     \* Sequence of [msg, nonce, seq] (durable DB rows, unique by nonce)
  echoes,         \* Set of seq numbers observed in thread transcript
  echoesLoaded,   \* TRUE once the thread transcript snapshot has been observed since launch/restart
  faults,         \* Number of transient faults injected (0..MaxFaults)
  staleSettled    \* TRUE if a receipt from a stale session ever settled a send

vars == <<restore, session, enqueued, queue, disk, inFlight, serverMsgs, echoes, echoesLoaded, faults, staleSettled>>

MaxSeq == 4
Nonces == 1..4
SendStates == {"queued", "pending", "failed", "accepted"}

EmptyEntry == [present |-> FALSE, state |-> "queued", nonce |-> 1, acceptedSeq |-> 0, afterSeq |-> -1, sendSession |-> 1]
EmptyDisk == [present |-> FALSE, state |-> "queued", nonce |-> 1]

\* Compute the maximum seq among observed echoes and earlier accepted sends in the queue.
\* Mirrors sendAfterSeq() in packages/core/src/composer/send-state.ts and dispatch-next in outbox-coordinator.ts.
\* Returns -1 (representing `undefined`) when no transcript snapshot has been loaded yet.
MaxSet(S) ==
  IF S = {} THEN 0
  ELSE CHOOSE x \in S : \A y \in S : x >= y

AcceptedSeqs(q) ==
  { q[m].acceptedSeq : m \in { k \in Messages : q[k].present /\ q[k].state = "accepted" } }

ComputeAfterSeq(q, currentAfterSeq, seenEchoes, hasLoaded) ==
  IF DropAfterSeqFloor THEN 0
  ELSE IF ~hasLoaded THEN -1
  ELSE MaxSet(seenEchoes \union AcceptedSeqs(q) \union IF currentAfterSeq >= 0 THEN {currentAfterSeq} ELSE {})

\* Persist waiting (non-accepted) entries to disk, normalizing "pending" to "queued".
\* Mirrors storedEntry() in outbox-disk.ts and waiting() in outbox-coordinator.ts.
PersistDisk(q) ==
  [m \in Messages |->
    IF q[m].present /\ q[m].state # "accepted"
    THEN [present |-> TRUE,
          state |-> IF q[m].state = "pending" THEN "queued" ELSE q[m].state,
          nonce |-> q[m].nonce]
    ELSE EmptyDisk]

\* Propagate acceptedSeq floor to remaining queued messages when an accepted entry is retired.
\* Mirrors removeAttempts() in outbox-coordinator.ts.
RetireAccepted(q, m) ==
  LET retiredSeq == q[m].acceptedSeq
  IN [k \in Messages |->
       IF k = m THEN EmptyEntry
       ELSE IF q[k].present /\ q[k].state = "queued" /\ ~DropAfterSeqFloor
            THEN [q[k] EXCEPT !.afterSeq = MaxSet((IF q[k].afterSeq >= 0 THEN {q[k].afterSeq} ELSE {}) \union {retiredSeq})]
            ELSE q[k]]

\* True when no message is currently pending (the mobile outbox drains serially).
NoPending == \A m \in Messages : ~(queue[m].present /\ queue[m].state = "pending")

\* Lookup existing durable seq by clientNonce (unique constraint on (threadId, clientNonce)).
HasServerNonce(n) == \E i \in 1..Len(serverMsgs) : serverMsgs[i].nonce = n
ServerSeqForNonce(n) ==
  LET idx == CHOOSE i \in 1..Len(serverMsgs) : serverMsgs[i].nonce = n
  IN serverMsgs[idx].seq

\* --- Initial State ---
Init ==
  /\ restore = "ready"
  /\ session = 1
  /\ enqueued = {}
  /\ queue = [m \in Messages |-> EmptyEntry]
  /\ disk = [m \in Messages |-> EmptyDisk]
  /\ inFlight = {}
  /\ serverMsgs = <<>>
  /\ echoes = {}
  /\ echoesLoaded = TRUE
  /\ faults = 0
  /\ staleSettled = FALSE

\* --- Actions ---

\* User submits message m (in order 1 then 2 to break symmetry while keeping identical text).
Enqueue(m) ==
  /\ restore = "ready"
  /\ m \notin enqueued
  /\ \A prev \in Messages : prev < m => prev \in enqueued
  /\ LET entry == [present |-> TRUE,
                   state |-> "queued",
                   nonce |-> m,
                   acceptedSeq |-> 0,
                   afterSeq |-> -1,
                   sendSession |-> session]
         nextQ == [queue EXCEPT ![m] = entry]
     IN /\ enqueued' = enqueued \union {m}
        /\ queue' = nextQ
        /\ disk' = IF SkipDiskPersistOnEnqueue THEN disk ELSE PersistDisk(nextQ)
        /\ UNCHANGED <<restore, session, inFlight, serverMsgs, echoes, echoesLoaded, faults, staleSettled>>

\* Coordinator dispatches the first queued message in scope.
Dispatch(m) ==
  /\ restore = "ready"
  /\ NoPending
  /\ queue[m].present
  /\ queue[m].state = "queued"
  /\ queue[m].sendSession = session
  /\ \A prev \in Messages :
       (prev < m /\ queue[prev].present /\ queue[prev].state = "queued") => FALSE
  /\ LET floor == ComputeAfterSeq(queue, queue[m].afterSeq, echoes, echoesLoaded)
         nextQ == [queue EXCEPT ![m].state = "pending", ![m].afterSeq = floor]
         req == [msg |-> m, nonce |-> queue[m].nonce, dispatchSession |-> session, responseSeq |-> 0]
     IN /\ queue' = nextQ
        /\ inFlight' = inFlight \union {req}
        /\ UNCHANGED <<restore, session, enqueued, disk, serverMsgs, echoes, echoesLoaded, faults, staleSettled>>

\* Server durably accepts an in-flight RPC (idempotent on clientNonce).
ServerAccept ==
  /\ \E req \in inFlight :
       /\ req.responseSeq = 0
       /\ IF HasServerNonce(req.nonce)
          THEN LET seq == ServerSeqForNonce(req.nonce)
                   updated == [req EXCEPT !.responseSeq = seq]
               IN /\ inFlight' = (inFlight \ {req}) \union {updated}
                  /\ UNCHANGED serverMsgs
          ELSE /\ Len(serverMsgs) < MaxSeq
               /\ LET seq == Len(serverMsgs) + 1
                      row == [msg |-> req.msg, nonce |-> req.nonce, seq |-> seq]
                      updated == [req EXCEPT !.responseSeq = seq]
                  IN /\ serverMsgs' = Append(serverMsgs, row)
                     /\ inFlight' = (inFlight \ {req}) \union {updated}
       /\ UNCHANGED <<restore, session, enqueued, queue, disk, echoes, echoesLoaded, faults, staleSettled>>

\* Client receives an acknowledgement for an in-flight request.
ReceiveAck ==
  /\ restore = "ready"
  /\ \E req \in inFlight :
       /\ req.responseSeq > 0
       /\ inFlight' = inFlight \ {req}
       /\ LET m == req.msg
              isStale == req.dispatchSession # session
          IN IF ~queue[m].present \/ queue[m].state # "pending"
             THEN UNCHANGED <<restore, session, enqueued, queue, disk, serverMsgs, echoes, echoesLoaded, faults, staleSettled>>
             ELSE IF isStale /\ ~SkipReceiptScopeGuard
                  THEN \* Stale receipt: requeue instead of settling under the new session.
                       LET nextQ == [queue EXCEPT ![m].state = "queued"]
                       IN /\ queue' = nextQ
                          /\ disk' = PersistDisk(nextQ)
                          /\ UNCHANGED <<restore, session, enqueued, serverMsgs, echoes, echoesLoaded, faults, staleSettled>>
                  ELSE \* Settle attempt as accepted; retire immediately if echo already arrived.
                       LET acceptedQ == [queue EXCEPT ![m].state = "accepted",
                                                      ![m].acceptedSeq = req.responseSeq]
                           nextQ == IF req.responseSeq \in echoes
                                    THEN RetireAccepted(acceptedQ, m)
                                    ELSE acceptedQ
                       IN /\ queue' = nextQ
                          /\ disk' = PersistDisk(nextQ)
                          /\ staleSettled' = (staleSettled \/ isStale)
                          /\ UNCHANGED <<restore, session, enqueued, serverMsgs, echoes, echoesLoaded, faults>>

\* Lost acknowledgement or transient network failure (bounded by MaxFaults).
\* Can happen either before or after ServerAccept!
LoseAck ==
  /\ restore = "ready"
  /\ faults < MaxFaults
  /\ \E req \in inFlight :
       /\ inFlight' = inFlight \ {req}
       /\ faults' = faults + 1
       /\ LET m == req.msg
              isStale == req.dispatchSession # session
          IN IF ~queue[m].present \/ queue[m].state # "pending"
             THEN UNCHANGED <<restore, session, enqueued, queue, disk, serverMsgs, echoes, echoesLoaded, faults, staleSettled>>
             ELSE LET nextState == IF isStale THEN "queued" ELSE "failed"
                      nextQ == [queue EXCEPT ![m].state = nextState]
                  IN /\ queue' = nextQ
                     /\ disk' = PersistDisk(nextQ)
                     /\ UNCHANGED <<restore, session, enqueued, serverMsgs, echoes, echoesLoaded, staleSettled>>

\* User retries a failed message (preserving clientNonce unless mutated).
UserRetry(m) ==
  /\ restore = "ready"
  /\ queue[m].present
  /\ queue[m].state = "failed"
  /\ LET nextNonce == IF MutateNonceOnRetry /\ queue[m].nonce + 2 \in Nonces
                      THEN queue[m].nonce + 2
                      ELSE queue[m].nonce
         nextQ == [queue EXCEPT ![m].state = "queued", ![m].nonce = nextNonce]
     IN /\ queue' = nextQ
        /\ disk' = PersistDisk(nextQ)
        /\ UNCHANGED <<restore, session, enqueued, inFlight, serverMsgs, echoes, echoesLoaded, faults, staleSettled>>

\* Thread transcript delivers any durable server message echo (in arbitrary order!).
DeliverEcho ==
  /\ restore = "ready"
  /\ \E i \in 1..Len(serverMsgs) :
       LET seq == serverMsgs[i].seq
       IN /\ seq \notin echoes
          /\ echoes' = echoes \union {seq}
          /\ echoesLoaded' = TRUE
          /\ LET matching == { m \in Messages : queue[m].present /\ queue[m].state = "accepted" /\ queue[m].acceptedSeq = seq }
                 nextQ == IF matching = {} THEN queue
                          ELSE LET m == CHOOSE k \in matching : TRUE
                               IN RetireAccepted(queue, m)
             IN /\ queue' = nextQ
                /\ disk' = PersistDisk(nextQ)
                /\ UNCHANGED <<restore, session, enqueued, inFlight, serverMsgs, faults, staleSettled>>

\* App restarts: drops in-memory queue and echoes, requires RestoreFromDisk.
\* Only allowed when there is something in memory or in-flight to keep state space focused.
AppRestart ==
  /\ restore = "ready"
  /\ faults < MaxFaults
  /\ enqueued # {}
  /\ restore' = "idle"
  /\ queue' = [m \in Messages |-> EmptyEntry]
  /\ echoes' = {}
  /\ echoesLoaded' = FALSE
  /\ faults' = faults + 1
  /\ UNCHANGED <<session, enqueued, disk, inFlight, serverMsgs, staleSettled>>

\* Restore persisted outbox from disk after restart.
RestoreFromDisk ==
  /\ restore = "idle"
  /\ restore' = "ready"
  /\ queue' = [m \in Messages |->
                IF disk[m].present
                THEN [present |-> TRUE,
                      state |-> disk[m].state,
                      nonce |-> disk[m].nonce,
                      acceptedSeq |-> 0,
                      afterSeq |-> -1,
                      sendSession |-> session]
                ELSE EmptyEntry]
  /\ UNCHANGED <<session, enqueued, disk, inFlight, serverMsgs, echoes, echoesLoaded, faults, staleSettled>>

\* Session switches (e.g. password change / re-auth that retains the queue under the new session).
\* In-flight requests still hold the old dispatchSession.
SessionSwitch ==
  /\ restore = "ready"
  /\ session < MaxSession
  /\ inFlight # {}
  /\ session' = session + 1
  /\ queue' = [m \in Messages |->
                IF queue[m].present
                THEN [queue[m] EXCEPT !.sendSession = session + 1]
                ELSE queue[m]]
  /\ UNCHANGED <<restore, enqueued, disk, inFlight, serverMsgs, echoes, echoesLoaded, faults, staleSettled>>

Next ==
  \/ \E m \in Messages : Enqueue(m)
  \/ \E m \in Messages : Dispatch(m)
  \/ ServerAccept
  \/ ReceiveAck
  \/ LoseAck
  \/ \E m \in Messages : UserRetry(m)
  \/ DeliverEcho
  \/ AppRestart
  \/ RestoreFromDisk
  \/ SessionSwitch

Fairness ==
  /\ \A m \in Messages : WF_vars(Enqueue(m))
  /\ \A m \in Messages : WF_vars(Dispatch(m))
  /\ WF_vars(ServerAccept)
  /\ WF_vars(ReceiveAck)
  /\ \A m \in Messages : WF_vars(UserRetry(m))
  /\ WF_vars(DeliverEcho)
  /\ WF_vars(RestoreFromDisk)

Spec == Init /\ [][Next]_vars /\ Fairness

\* --- Invariants ---

TypeOK ==
  /\ restore \in {"idle", "ready"}
  /\ session \in 1..MaxSession
  /\ enqueued \subseteq Messages
  /\ echoesLoaded \in BOOLEAN
  /\ faults \in 0..MaxFaults
  /\ staleSettled \in BOOLEAN

\* 1. Database uniqueness: at most one durable row per clientNonce, and at most one per logical message.
OneDurableMessagePerNonce ==
  \A i, j \in 1..Len(serverMsgs) :
    i # j => (serverMsgs[i].nonce # serverMsgs[j].nonce /\ serverMsgs[i].msg # serverMsgs[j].msg)

\* 2. Receipt scope guard: a receipt from an older session never settles a send in a newer session.
NoStaleReceiptSettlesNewSession == ~staleSettled

\* 3. Echo visibility (mirrors unmatchedSends in send-state.ts):
\* Reserve exact accepted receipts first, then match pending sends by text only when afterSeq >= 0
\* and an unclaimed echo has seq > afterSeq.
\* The combined transcript and outbox must show at least one row per tracked message in total.
ExactClaimedEchoes ==
  { queue[m].acceptedSeq : m \in { k \in Messages : queue[k].present /\ queue[k].state = "accepted" /\ queue[k].acceptedSeq \in echoes } }

UnclaimedEchoes == echoes \ ExactClaimedEchoes

\* Without a nonce, a failed send could own the same text echo.
TextMatchedPending ==
  { m \in Messages :
      queue[m].present /\
      queue[m].state = "pending" /\
      queue[m].afterSeq >= 0 /\
      ~(\E k \in Messages : queue[k].present /\ queue[k].state = "failed") /\
      \E seq \in UnclaimedEchoes : seq > queue[m].afterSeq }

HasOwnEcho(m) ==
  \E i \in 1..Len(serverMsgs) : serverMsgs[i].msg = m /\ serverMsgs[i].seq \in echoes

UnmatchedQueueCount ==
  Cardinality({ m \in Messages :
    queue[m].present /\
    ~(queue[m].state = "accepted" /\ queue[m].acceptedSeq \in echoes) /\
    ~(m \in TextMatchedPending) })

VisibleCount == Cardinality(echoes) + UnmatchedQueueCount

TrackedMessages == { m \in Messages : queue[m].present \/ HasOwnEcho(m) }

\* Expose the model's own count to conformance tests without adding state.
Observation == [restore |-> restore, queue |-> queue, disk |-> disk, session |-> session,
                inFlight |-> inFlight, echoes |-> echoes, visible |-> VisibleCount,
                echoNonces |-> [seq \in echoes |-> serverMsgs[seq].nonce]]

NoEchoHidesBoth ==
  restore = "ready" => VisibleCount >= Cardinality(TrackedMessages)

\* --- Liveness ---

\* 4. Eventual delivery: under connectivity and retry progress, every message is durably stored and retired.
EventualDelivery ==
  <>(\A m \in Messages :
      (\E i \in 1..Len(serverMsgs) : serverMsgs[i].msg = m) /\
      ~queue[m].present)

====
