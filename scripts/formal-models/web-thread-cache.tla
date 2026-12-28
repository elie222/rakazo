---- MODULE web_thread_cache ----
EXTENDS Integers, FiniteSets

\* Formal model of the web/desktop local-first thread cache and optimistic unread state machine:
\* - IndexedDB cache hydration, live fetch, fenced disk writes, and sign-out/user-switch epoch fencing
\* - Optimistic mark-as-read clearing on open, stale roster refresh suppression (no blue-dot flicker),
\*   manual mark-as-unread precedence, and eventual consistency with server state.

CONSTANTS
  MaxSeq,
  MaxEpoch,
  MaxFaults,
  SkipSignOutEpochBump,
  AllowDiskOverwriteLive,
  AllowRosterFlicker,
  AllowMarkReadOverrideManualUnread,
  DropCacheOnStatusChange

VARIABLES
  signedIn,
  authEpoch,            \* Monotonic fence bumped on sign-out / user switch
  serverSeq,            \* Authoritative newest message seq (1..MaxSeq)
  serverReadSeq,        \* Authoritative read watermark (0..MaxSeq)
  memSource,            \* "empty" | "cached" | "live"
  memSeq,               \* 0..MaxSeq
  diskPresent,          \* BOOLEAN
  diskSeq,              \* 0..MaxSeq
  hydratedOnce,         \* BOOLEAN: true once cached/live since sign-in/launch
  chatOpen,             \* BOOLEAN
  rosterUnread,         \* Last unread bit stored from roster/bootstrap/markRead
  optimisticRead,       \* BOOLEAN: optimistic read active until markRead settles
  manualUnreadHold,     \* BOOLEAN: user manually marked unread
  inFlightHydrates,     \* Set of [epoch, seq]
  inFlightFetches,      \* Set of [epoch, seq]
  inFlightDiskWrites,   \* Set of [epoch, seq]
  inFlightMarkReads,    \* Set of [epoch, displayedSeq]
  inFlightRosters,      \* Set of [epoch, snapUnread]
  staleDiskOverwrote,   \* BOOLEAN
  flickeredUnread,      \* BOOLEAN
  manualUnreadClobbered,\* BOOLEAN: an in-flight markRead cleared a manual unread hold
  faults                \* 0..MaxFaults bound on new messages / failures / reloads

vars == <<
  signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
  diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
  optimisticRead, manualUnreadHold, inFlightHydrates, inFlightFetches,
  inFlightDiskWrites, inFlightMarkReads, inFlightRosters,
  staleDiskOverwrote, flickeredUnread, manualUnreadClobbered, faults
>>

Sources == {"empty", "cached", "live"}
ServerUnread == serverReadSeq < serverSeq

DisplayedUnread ==
  IF manualUnreadHold THEN TRUE
  ELSE IF optimisticRead THEN FALSE
  ELSE rosterUnread

Init ==
  /\ signedIn = TRUE
  /\ authEpoch = 1
  /\ serverSeq = 1
  /\ serverReadSeq = 0
  /\ memSource = "empty"
  /\ memSeq = 0
  /\ diskPresent = TRUE
  /\ diskSeq = 1
  /\ hydratedOnce = FALSE
  /\ chatOpen = FALSE
  /\ rosterUnread = TRUE
  /\ optimisticRead = FALSE
  /\ manualUnreadHold = FALSE
  /\ inFlightHydrates = {}
  /\ inFlightFetches = {}
  /\ inFlightDiskWrites = {}
  /\ inFlightMarkReads = {}
  /\ inFlightRosters = {}
  /\ staleDiskOverwrote = FALSE
  /\ flickeredUnread = FALSE
  /\ manualUnreadClobbered = FALSE
  /\ faults = 0

\* Start async IndexedDB hydration when memory is empty and disk has a snapshot.
StartHydrate ==
  /\ signedIn
  /\ memSource = "empty"
  /\ diskPresent
  /\ inFlightHydrates = {}
  /\ inFlightHydrates' = {[epoch |-> authEpoch, seq |-> diskSeq]}
  /\ UNCHANGED <<
       signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
       diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
       optimisticRead, manualUnreadHold, inFlightFetches, inFlightDiskWrites,
       inFlightMarkReads, inFlightRosters, staleDiskOverwrote, flickeredUnread,
       manualUnreadClobbered, faults
     >>

\* Commit IndexedDB hydration into memory: respects authEpoch and never overwrites live data.
CommitHydrate ==
  /\ \E h \in inFlightHydrates :
       /\ inFlightHydrates' = inFlightHydrates \ {h}
       /\ IF h.epoch # authEpoch
          THEN UNCHANGED <<
                 signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
                 diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
                 optimisticRead, manualUnreadHold, inFlightFetches, inFlightDiskWrites,
                 inFlightMarkReads, inFlightRosters, staleDiskOverwrote, flickeredUnread,
                 manualUnreadClobbered, faults
               >>
          ELSE IF memSource = "live" /\ ~AllowDiskOverwriteLive
               THEN UNCHANGED <<
                      signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
                      diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
                      optimisticRead, manualUnreadHold, inFlightFetches, inFlightDiskWrites,
                      inFlightMarkReads, inFlightRosters, staleDiskOverwrote, flickeredUnread,
                      manualUnreadClobbered, faults
                    >>
               ELSE /\ memSource' = "cached"
                    /\ memSeq' = h.seq
                    /\ hydratedOnce' = TRUE
                    /\ staleDiskOverwrote' = (staleDiskOverwrote \/ memSource = "live")
                    /\ UNCHANGED <<
                         signedIn, authEpoch, serverSeq, serverReadSeq,
                         diskPresent, diskSeq, chatOpen, rosterUnread,
                         optimisticRead, manualUnreadHold, inFlightFetches, inFlightDiskWrites,
                         inFlightMarkReads, inFlightRosters, flickeredUnread,
                         manualUnreadClobbered, faults
                       >>

\* Start live thread fetch (background warm or open chat).
StartLiveFetch ==
  /\ signedIn
  /\ (memSource # "live" \/ memSeq < serverSeq)
  /\ ~\E f \in inFlightFetches : f.epoch = authEpoch /\ f.seq = serverSeq
  /\ inFlightFetches' = inFlightFetches \union {[epoch |-> authEpoch, seq |-> serverSeq]}
  /\ UNCHANGED <<
       signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
       diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
       optimisticRead, manualUnreadHold, inFlightHydrates, inFlightDiskWrites,
       inFlightMarkReads, inFlightRosters, staleDiskOverwrote, flickeredUnread,
       manualUnreadClobbered, faults
     >>

\* Commit live thread fetch and enqueue a fenced IndexedDB write.
CommitLiveFetch ==
  /\ \E f \in inFlightFetches :
       /\ inFlightFetches' = inFlightFetches \ {f}
       /\ IF f.epoch # authEpoch
          THEN UNCHANGED <<
                 signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
                 diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
                 optimisticRead, manualUnreadHold, inFlightHydrates, inFlightDiskWrites,
                 inFlightMarkReads, inFlightRosters, staleDiskOverwrote, flickeredUnread,
                 manualUnreadClobbered, faults
               >>
          ELSE /\ LET nextSeq == IF f.seq > memSeq THEN f.seq ELSE memSeq
                  IN /\ memSource' = "live"
                     /\ memSeq' = nextSeq
                     /\ hydratedOnce' = TRUE
                     /\ inFlightDiskWrites' = inFlightDiskWrites \union {[epoch |-> f.epoch, seq |-> nextSeq]}
               /\ UNCHANGED <<
                    signedIn, authEpoch, serverSeq, serverReadSeq,
                    diskPresent, diskSeq, chatOpen, rosterUnread,
                    optimisticRead, manualUnreadHold, inFlightHydrates,
                    inFlightMarkReads, inFlightRosters, staleDiskOverwrote, flickeredUnread,
                    manualUnreadClobbered, faults
                  >>

\* Persist a queued snapshot to IndexedDB, gated by authEpoch and signedIn.
CommitDiskWrite ==
  /\ \E w \in inFlightDiskWrites :
       /\ inFlightDiskWrites' = inFlightDiskWrites \ {w}
       /\ IF w.epoch = authEpoch /\ signedIn
          THEN /\ diskPresent' = TRUE
               /\ diskSeq' = w.seq
               /\ UNCHANGED <<
                    signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
                    hydratedOnce, chatOpen, rosterUnread, optimisticRead, manualUnreadHold,
                    inFlightHydrates, inFlightFetches, inFlightMarkReads, inFlightRosters,
                    staleDiskOverwrote, flickeredUnread, manualUnreadClobbered, faults
                  >>
          ELSE UNCHANGED <<
                 signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
                 diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
                 optimisticRead, manualUnreadHold, inFlightHydrates, inFlightFetches,
                 inFlightMarkReads, inFlightRosters, staleDiskOverwrote, flickeredUnread,
                 manualUnreadClobbered, faults
               >>

\* User opens the chat: immediately clears unread optimistically and releases manual unread hold.
OpenChat ==
  /\ signedIn
  /\ ~chatOpen
  /\ chatOpen' = TRUE
  /\ manualUnreadHold' = FALSE
  /\ optimisticRead' = IF rosterUnread \/ manualUnreadHold THEN TRUE ELSE optimisticRead
  /\ memSource' = IF DropCacheOnStatusChange /\ memSource = "cached" THEN "empty" ELSE memSource
  /\ memSeq' = IF DropCacheOnStatusChange /\ memSource = "cached" THEN 0 ELSE memSeq
  /\ UNCHANGED <<
       signedIn, authEpoch, serverSeq, serverReadSeq, diskPresent, diskSeq,
       hydratedOnce, rosterUnread, inFlightHydrates, inFlightFetches,
       inFlightDiskWrites, inFlightMarkReads, inFlightRosters,
       staleDiskOverwrote, flickeredUnread, manualUnreadClobbered, faults
     >>

\* Start rpc.threads.markRead once the open chat has a displayed seq.
StartMarkRead ==
  /\ signedIn
  /\ chatOpen
  /\ ~manualUnreadHold
  /\ memSeq > 0
  /\ (optimisticRead \/ serverReadSeq < memSeq)
  /\ inFlightMarkReads = {}
  /\ inFlightMarkReads' = {[epoch |-> authEpoch, displayedSeq |-> memSeq]}
  /\ UNCHANGED <<
       signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
       diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
       optimisticRead, manualUnreadHold, inFlightHydrates, inFlightFetches,
       inFlightDiskWrites, inFlightRosters, staleDiskOverwrote, flickeredUnread,
       manualUnreadClobbered, faults
     >>

\* Server processes rpc.threads.markRead and returns authoritative unread boolean.
CommitMarkRead ==
  /\ \E m \in inFlightMarkReads :
       /\ inFlightMarkReads' = inFlightMarkReads \ {m}
       /\ IF m.epoch # authEpoch
          THEN UNCHANGED <<
                 signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
                 diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
                 optimisticRead, manualUnreadHold, inFlightHydrates, inFlightFetches,
                 inFlightDiskWrites, inFlightRosters, staleDiskOverwrote, flickeredUnread,
                 manualUnreadClobbered, faults
               >>
          ELSE /\ LET nextReadSeq == IF m.displayedSeq > serverReadSeq THEN m.displayedSeq ELSE serverReadSeq
                      answerUnread == nextReadSeq < serverSeq
                  IN IF manualUnreadHold /\ ~AllowMarkReadOverrideManualUnread
                     THEN /\ optimisticRead' = FALSE
                          \* Per-chat FIFO queue (readInOrder) ensures the queued markUnread lands
                          \* after this markRead, so serverReadSeq stays unread and client keeps hold.
                          /\ UNCHANGED <<serverReadSeq, rosterUnread, manualUnreadHold, manualUnreadClobbered>>
                     ELSE /\ serverReadSeq' = nextReadSeq
                          /\ optimisticRead' = FALSE
                          /\ rosterUnread' = answerUnread
                          /\ manualUnreadClobbered' = (manualUnreadClobbered \/ (manualUnreadHold /\ ~answerUnread))
                          /\ manualUnreadHold' = IF AllowMarkReadOverrideManualUnread THEN FALSE ELSE manualUnreadHold
               /\ UNCHANGED <<
                    signedIn, authEpoch, serverSeq, memSource, memSeq,
                    diskPresent, diskSeq, hydratedOnce, chatOpen,
                    inFlightHydrates, inFlightFetches, inFlightDiskWrites,
                    inFlightRosters, staleDiskOverwrote, flickeredUnread, faults
                  >>

\* User manually clicks "Mark as Unread": hold wins over any in-flight markRead.
ManualMarkUnread ==
  /\ signedIn
  /\ faults < MaxFaults
  /\ ~manualUnreadHold
  /\ serverReadSeq' = IF serverReadSeq > 0 THEN serverReadSeq - 1 ELSE 0
  /\ manualUnreadHold' = TRUE
  /\ optimisticRead' = FALSE
  /\ rosterUnread' = TRUE
  /\ faults' = faults + 1
  /\ UNCHANGED <<
       signedIn, authEpoch, serverSeq, memSource, memSeq,
       diskPresent, diskSeq, hydratedOnce, chatOpen,
       inFlightHydrates, inFlightFetches, inFlightDiskWrites,
       inFlightMarkReads, inFlightRosters, staleDiskOverwrote, flickeredUnread,
       manualUnreadClobbered
     >>

\* Start a background spaces.list / refreshBots read (captures current serverUnread).
StartRosterRefresh ==
  /\ signedIn
  /\ inFlightRosters = {}
  /\ inFlightRosters' = {[epoch |-> authEpoch, snapUnread |-> ServerUnread]}
  /\ UNCHANGED <<
       signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
       diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
       optimisticRead, manualUnreadHold, inFlightHydrates, inFlightFetches,
       inFlightDiskWrites, inFlightMarkReads, staleDiskOverwrote, flickeredUnread,
       manualUnreadClobbered, faults
     >>

\* Apply spaces.list response: while optimisticRead is active, stale snapUnread=TRUE must not flicker.
CommitRosterRefresh ==
  /\ \E r \in inFlightRosters :
       /\ inFlightRosters' = inFlightRosters \ {r}
       /\ IF r.epoch # authEpoch
          THEN UNCHANGED <<
                 signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
                 diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
                 optimisticRead, manualUnreadHold, inFlightHydrates, inFlightFetches,
                 inFlightDiskWrites, inFlightMarkReads, staleDiskOverwrote, flickeredUnread,
                 manualUnreadClobbered, faults
               >>
          ELSE /\ IF optimisticRead /\ r.snapUnread
                  THEN /\ IF AllowRosterFlicker
                          THEN /\ optimisticRead' = FALSE
                               /\ rosterUnread' = TRUE
                               /\ flickeredUnread' = TRUE
                          ELSE /\ UNCHANGED <<optimisticRead, rosterUnread, flickeredUnread>>
                  ELSE /\ rosterUnread' = r.snapUnread
                       /\ UNCHANGED <<optimisticRead, flickeredUnread>>
               /\ UNCHANGED <<
                    signedIn, authEpoch, serverSeq, serverReadSeq, memSource, memSeq,
                    diskPresent, diskSeq, hydratedOnce, chatOpen, manualUnreadHold,
                    inFlightHydrates, inFlightFetches, inFlightDiskWrites,
                    inFlightMarkReads, staleDiskOverwrote, manualUnreadClobbered, faults
                  >>

\* A new message arrives on the server.
ServerNewMessage ==
  /\ signedIn
  /\ serverSeq < MaxSeq
  /\ faults < MaxFaults
  /\ serverSeq' = serverSeq + 1
  /\ faults' = faults + 1
  /\ UNCHANGED <<
       signedIn, authEpoch, serverReadSeq, memSource, memSeq,
       diskPresent, diskSeq, hydratedOnce, chatOpen, rosterUnread,
       optimisticRead, manualUnreadHold, inFlightHydrates, inFlightFetches,
       inFlightDiskWrites, inFlightMarkReads, inFlightRosters,
       staleDiskOverwrote, flickeredUnread, manualUnreadClobbered
     >>

\* Sign out or switch user: bump authEpoch and wipe memory + disk.
SignOut ==
  /\ signedIn
  /\ authEpoch < MaxEpoch
  /\ signedIn' = FALSE
  /\ authEpoch' = IF SkipSignOutEpochBump THEN authEpoch ELSE authEpoch + 1
  /\ memSource' = "empty"
  /\ memSeq' = 0
  /\ diskPresent' = FALSE
  /\ diskSeq' = 0
  /\ hydratedOnce' = FALSE
  /\ chatOpen' = FALSE
  /\ rosterUnread' = FALSE
  /\ optimisticRead' = FALSE
  /\ manualUnreadHold' = FALSE
  /\ UNCHANGED <<
       serverSeq, serverReadSeq, inFlightHydrates, inFlightFetches,
       inFlightDiskWrites, inFlightMarkReads, inFlightRosters,
       staleDiskOverwrote, flickeredUnread, manualUnreadClobbered, faults
     >>

Next ==
  \/ StartHydrate
  \/ CommitHydrate
  \/ StartLiveFetch
  \/ CommitLiveFetch
  \/ CommitDiskWrite
  \/ OpenChat
  \/ StartMarkRead
  \/ CommitMarkRead
  \/ ManualMarkUnread
  \/ StartRosterRefresh
  \/ CommitRosterRefresh
  \/ ServerNewMessage
  \/ SignOut

Fairness ==
  /\ WF_vars(StartHydrate)
  /\ WF_vars(CommitHydrate)
  /\ WF_vars(StartLiveFetch)
  /\ WF_vars(CommitLiveFetch)
  /\ WF_vars(CommitDiskWrite)
  /\ WF_vars(StartMarkRead)
  /\ WF_vars(CommitMarkRead)
  /\ WF_vars(StartRosterRefresh)
  /\ WF_vars(CommitRosterRefresh)

Spec == Init /\ [][Next]_vars /\ Fairness

\* --- Invariants ---

TypeOK ==
  /\ signedIn \in BOOLEAN
  /\ authEpoch \in 1..MaxEpoch
  /\ serverSeq \in 1..MaxSeq
  /\ serverReadSeq \in 0..MaxSeq
  /\ memSource \in Sources
  /\ memSeq \in 0..MaxSeq
  /\ diskPresent \in BOOLEAN
  /\ diskSeq \in 0..MaxSeq
  /\ hydratedOnce \in BOOLEAN
  /\ chatOpen \in BOOLEAN
  /\ rosterUnread \in BOOLEAN
  /\ optimisticRead \in BOOLEAN
  /\ manualUnreadHold \in BOOLEAN
  /\ staleDiskOverwrote \in BOOLEAN
  /\ flickeredUnread \in BOOLEAN
  /\ manualUnreadClobbered \in BOOLEAN
  /\ faults \in 0..MaxFaults

\* 1. Signed-out state never retains or receives memory or disk cache data.
NoSignedOutData ==
  ~signedIn => (memSource = "empty" /\ memSeq = 0 /\ ~diskPresent)

\* 2. Slow IndexedDB hydration never overwrites confirmed live data.
NoStaleDiskOverwrite == ~staleDiskOverwrote

\* 3. Once hydrated while signed in, opening or refreshing never drops back to blank/empty.
NoRegressionToBlank ==
  (signedIn /\ hydratedOnce) => memSource # "empty"

\* 4. A stale roster refresh while optimistic markRead is active never flickers unread back ON.
NoUnreadFlicker == ~flickeredUnread

\* 5. Manual Mark as Unread always wins over an in-flight markRead response.
ManualUnreadWins ==
  ~manualUnreadClobbered /\ (manualUnreadHold => DisplayedUnread)

\* --- Liveness ---

\* 6. While signed in, cache reaches live latest seq and displayed unread matches server.
EventuallyConsistent ==
  <>(~signedIn \/ (memSource = "live" /\ memSeq = serverSeq /\ DisplayedUnread = ServerUnread))

====
