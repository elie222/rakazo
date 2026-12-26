---- MODULE inbox_cache ----
EXTENDS Integers, FiniteSets

\* Formal model of the mobile local-first per-account inbox store (apps/mobile/lib/inbox/inbox-cache.ts
\* and inbox-cache-disk.ts): per-account epoch fencing, disk hydration, background live sync,
\* account switching without wiping signed-in caches, and fenced sign-out / eviction.

CONSTANTS
  Accounts,
  MaxVersion,
  MaxEpoch,
  MaxFaults,
  SkipSignOutEpochBump,
  SkipDiskWriteEpochGuard,
  AllowDiskOverwriteLive,
  ClearCacheOnAccountSwitch,
  SkipBackgroundRevalidate

VARIABLES
  activeAccount,            \* Account currently active in Home, or 0 if signed out
  signedIn,                 \* [Accounts -> BOOLEAN]
  serverVer,                \* [Accounts -> 1..MaxVersion] authoritative server inbox version
  epoch,                    \* [Accounts -> 1..MaxEpoch] monotonic fence per account
  memSource,                \* [Accounts -> {"empty", "cached", "live"}]
  memVer,                   \* [Accounts -> 0..MaxVersion]
  diskPresent,              \* [Accounts -> BOOLEAN]
  diskVer,                  \* [Accounts -> 0..MaxVersion]
  inFlightFetches,          \* Set of [acct, reqEpoch, snapVer]
  inFlightDiskWrites,       \* Set of [acct, writeEpoch, ver]
  inFlightHydrates,         \* Set of [acct, reqEpoch, ver]
  hydratedWhileSignedIn,    \* [Accounts -> BOOLEAN] true once cached/live since launch/sign-in
  staleOverwrote,           \* BOOLEAN: true if a disk hydrate overwrote live data
  faults                    \* 0..MaxFaults bound on restarts / sync failures / server updates

vars == <<
  activeAccount, signedIn, serverVer, epoch, memSource, memVer,
  diskPresent, diskVer, inFlightFetches, inFlightDiskWrites,
  inFlightHydrates, hydratedWhileSignedIn, staleOverwrote, faults
>>

Sources == {"empty", "cached", "live"}

Init ==
  /\ activeAccount = 1
  /\ signedIn = [a \in Accounts |-> TRUE]
  /\ serverVer = [a \in Accounts |-> 1]
  /\ epoch = [a \in Accounts |-> 1]
  /\ memSource = [a \in Accounts |-> "empty"]
  /\ memVer = [a \in Accounts |-> 0]
  /\ diskPresent = [a \in Accounts |-> TRUE]
  /\ diskVer = [a \in Accounts |-> 1]
  /\ inFlightFetches = {}
  /\ inFlightDiskWrites = {}
  /\ inFlightHydrates = {}
  /\ hydratedWhileSignedIn = [a \in Accounts |-> FALSE]
  /\ staleOverwrote = FALSE
  /\ faults = 0

\* Start a disk hydration for a signed-in account whose memory is empty.
StartHydrate(a) ==
  /\ signedIn[a]
  /\ memSource[a] = "empty"
  /\ diskPresent[a]
  /\ ~\E h \in inFlightHydrates : h.acct = a
  /\ inFlightHydrates' = inFlightHydrates \union {[acct |-> a, reqEpoch |-> epoch[a], ver |-> diskVer[a]]}
  /\ UNCHANGED <<
       activeAccount, signedIn, serverVer, epoch, memSource, memVer,
       diskPresent, diskVer, inFlightFetches, inFlightDiskWrites,
       hydratedWhileSignedIn, staleOverwrote, faults
     >>

\* Commit a disk hydration into memory, respecting epoch fence and never overwriting live data.
CommitHydrate(a) ==
  /\ \E h \in inFlightHydrates :
       /\ h.acct = a
       /\ inFlightHydrates' = inFlightHydrates \ {h}
       /\ LET validEpoch == h.reqEpoch = epoch[a]
              alreadyLive == memSource[a] = "live"
          IN IF ~validEpoch
             THEN UNCHANGED <<
                    activeAccount, signedIn, serverVer, epoch, memSource, memVer,
                    diskPresent, diskVer, inFlightFetches, inFlightDiskWrites,
                    hydratedWhileSignedIn, staleOverwrote, faults
                  >>
             ELSE IF alreadyLive /\ ~AllowDiskOverwriteLive
                  THEN UNCHANGED <<
                         activeAccount, signedIn, serverVer, epoch, memSource, memVer,
                         diskPresent, diskVer, inFlightFetches, inFlightDiskWrites,
                         hydratedWhileSignedIn, staleOverwrote, faults
                       >>
                  ELSE /\ memSource' = [memSource EXCEPT ![a] = "cached"]
                       /\ memVer' = [memVer EXCEPT ![a] = h.ver]
                       /\ hydratedWhileSignedIn' = [hydratedWhileSignedIn EXCEPT ![a] = TRUE]
                       /\ staleOverwrote' = (staleOverwrote \/ alreadyLive)
                       /\ UNCHANGED <<
                            activeAccount, signedIn, serverVer, epoch,
                            diskPresent, diskVer, inFlightFetches, inFlightDiskWrites, faults
                          >>

\* Start a background live fetch for a signed-in account that is not yet live at serverVer.
StartSync(a) ==
  /\ signedIn[a]
  /\ (memSource[a] # "live" \/ memVer[a] < serverVer[a])
  /\ ~(SkipBackgroundRevalidate /\ memSource[a] = "cached")
  /\ ~\E req \in inFlightFetches : req.acct = a /\ req.reqEpoch = epoch[a] /\ req.snapVer = serverVer[a]
  /\ inFlightFetches' = inFlightFetches \union {[acct |-> a, reqEpoch |-> epoch[a], snapVer |-> serverVer[a]]}
  /\ UNCHANGED <<
       activeAccount, signedIn, serverVer, epoch, memSource, memVer,
       diskPresent, diskVer, inFlightDiskWrites, inFlightHydrates,
       hydratedWhileSignedIn, staleOverwrote, faults
     >>

\* Commit a live fetch response, gated by epoch fence, and schedule a fenced disk write.
CommitLive(a) ==
  /\ \E req \in inFlightFetches :
       /\ req.acct = a
       /\ inFlightFetches' = inFlightFetches \ {req}
       /\ IF req.reqEpoch # epoch[a]
          THEN UNCHANGED <<
                 activeAccount, signedIn, serverVer, epoch, memSource, memVer,
                 diskPresent, diskVer, inFlightDiskWrites, inFlightHydrates,
                 hydratedWhileSignedIn, staleOverwrote, faults
               >>
          ELSE /\ memSource' = [memSource EXCEPT ![a] = "live"]
               /\ memVer' = [memVer EXCEPT ![a] = IF req.snapVer > memVer[a] THEN req.snapVer ELSE memVer[a]]
               /\ hydratedWhileSignedIn' = [hydratedWhileSignedIn EXCEPT ![a] = TRUE]
               /\ inFlightDiskWrites' = inFlightDiskWrites \union {
                    [acct |-> a, writeEpoch |-> req.reqEpoch, ver |-> IF req.snapVer > memVer[a] THEN req.snapVer ELSE memVer[a]]
                  }
               /\ UNCHANGED <<
                    activeAccount, signedIn, serverVer, epoch,
                    diskPresent, diskVer, inFlightHydrates, staleOverwrote, faults
                  >>

\* Transient network failure: drops the in-flight fetch without regressing cached/live memory.
FailSync(a) ==
  /\ faults < MaxFaults
  /\ \E req \in inFlightFetches :
       /\ req.acct = a
       /\ inFlightFetches' = inFlightFetches \ {req}
       /\ faults' = faults + 1
       /\ UNCHANGED <<
            activeAccount, signedIn, serverVer, epoch, memSource, memVer,
            diskPresent, diskVer, inFlightDiskWrites, inFlightHydrates,
            hydratedWhileSignedIn, staleOverwrote
          >>

\* Persist a queued snapshot to disk, guarded by the account's current epoch fence.
PersistDisk(a) ==
  /\ \E w \in inFlightDiskWrites :
       /\ w.acct = a
       /\ inFlightDiskWrites' = inFlightDiskWrites \ {w}
       /\ LET allowed == IF SkipDiskWriteEpochGuard THEN TRUE ELSE (w.writeEpoch = epoch[a] /\ signedIn[a])
          IN IF ~allowed
             THEN UNCHANGED <<
                    activeAccount, signedIn, serverVer, epoch, memSource, memVer,
                    diskPresent, diskVer, inFlightFetches, inFlightHydrates,
                    hydratedWhileSignedIn, staleOverwrote, faults
                  >>
             ELSE /\ diskPresent' = [diskPresent EXCEPT ![a] = TRUE]
                  /\ diskVer' = [diskVer EXCEPT ![a] = w.ver]
                  /\ UNCHANGED <<
                       activeAccount, signedIn, serverVer, epoch, memSource, memVer,
                       inFlightFetches, inFlightHydrates, hydratedWhileSignedIn, staleOverwrote, faults
                     >>

\* Server receives a new chat/pin update on account a (bounded by MaxVersion).
ServerAdvance(a) ==
  /\ signedIn[a]
  /\ serverVer[a] < MaxVersion
  /\ faults < MaxFaults
  /\ serverVer' = [serverVer EXCEPT ![a] = serverVer[a] + 1]
  /\ faults' = faults + 1
  /\ UNCHANGED <<
       activeAccount, signedIn, epoch, memSource, memVer,
       diskPresent, diskVer, inFlightFetches, inFlightDiskWrites,
       inFlightHydrates, hydratedWhileSignedIn, staleOverwrote
     >>

\* Switch between two signed-in accounts without wiping signed-in inbox caches.
SwitchAccount(a) ==
  /\ signedIn[a]
  /\ activeAccount # a
  /\ activeAccount' = a
  /\ IF ClearCacheOnAccountSwitch
     THEN /\ memSource' = [k \in Accounts |-> "empty"]
          /\ memVer' = [k \in Accounts |-> 0]
     ELSE /\ UNCHANGED <<memSource, memVer>>
  /\ UNCHANGED <<
       signedIn, serverVer, epoch, diskPresent, diskVer,
       inFlightFetches, inFlightDiskWrites, inFlightHydrates,
       hydratedWhileSignedIn, staleOverwrote, faults
     >>

\* Sign out or evict account a: synchronously bump epoch and wipe memory + disk for a only.
SignOutAccount(a) ==
  /\ signedIn[a]
  /\ epoch[a] < MaxEpoch
  /\ signedIn' = [signedIn EXCEPT ![a] = FALSE]
  /\ epoch' = [epoch EXCEPT ![a] = IF SkipSignOutEpochBump THEN epoch[a] ELSE epoch[a] + 1]
  /\ memSource' = [memSource EXCEPT ![a] = "empty"]
  /\ memVer' = [memVer EXCEPT ![a] = 0]
  /\ diskPresent' = [diskPresent EXCEPT ![a] = FALSE]
  /\ diskVer' = [diskVer EXCEPT ![a] = 0]
  /\ hydratedWhileSignedIn' = [hydratedWhileSignedIn EXCEPT ![a] = FALSE]
  /\ activeAccount' = IF activeAccount = a THEN 0 ELSE activeAccount
  /\ UNCHANGED <<serverVer, inFlightFetches, inFlightDiskWrites, inFlightHydrates, staleOverwrote, faults>>

\* Cold app restart: drops memory and in-flight reads, keeps disk snapshots and signed-in state.
AppRestart ==
  /\ faults < MaxFaults
  /\ \E a \in Accounts : memSource[a] # "empty"
  /\ memSource' = [a \in Accounts |-> "empty"]
  /\ memVer' = [a \in Accounts |-> 0]
  /\ hydratedWhileSignedIn' = [a \in Accounts |-> FALSE]
  /\ inFlightFetches' = {}
  /\ inFlightHydrates' = {}
  /\ faults' = faults + 1
  /\ UNCHANGED <<activeAccount, signedIn, serverVer, epoch, diskPresent, diskVer, inFlightDiskWrites, staleOverwrote>>

Next ==
  \/ \E a \in Accounts : StartHydrate(a)
  \/ \E a \in Accounts : CommitHydrate(a)
  \/ \E a \in Accounts : StartSync(a)
  \/ \E a \in Accounts : CommitLive(a)
  \/ \E a \in Accounts : FailSync(a)
  \/ \E a \in Accounts : PersistDisk(a)
  \/ \E a \in Accounts : ServerAdvance(a)
  \/ \E a \in Accounts : SwitchAccount(a)
  \/ \E a \in Accounts : SignOutAccount(a)
  \/ AppRestart

Fairness ==
  /\ \A a \in Accounts : WF_vars(StartHydrate(a))
  /\ \A a \in Accounts : WF_vars(CommitHydrate(a))
  /\ \A a \in Accounts : WF_vars(StartSync(a))
  /\ \A a \in Accounts : WF_vars(CommitLive(a))
  /\ \A a \in Accounts : WF_vars(PersistDisk(a))

Spec == Init /\ [][Next]_vars /\ Fairness

\* --- Invariants ---

TypeOK ==
  /\ activeAccount \in Accounts \union {0}
  /\ \A a \in Accounts :
       /\ signedIn[a] \in BOOLEAN
       /\ serverVer[a] \in 1..MaxVersion
       /\ epoch[a] \in 1..MaxEpoch
       /\ memSource[a] \in Sources
       /\ memVer[a] \in 0..MaxVersion
       /\ diskPresent[a] \in BOOLEAN
       /\ diskVer[a] \in 0..MaxVersion
       /\ hydratedWhileSignedIn[a] \in BOOLEAN
  /\ staleOverwrote \in BOOLEAN
  /\ faults \in 0..MaxFaults

\* 1. A signed-out account never retains or receives cached/live inbox data in memory.
NoSignedOutDataInMemory ==
  \A a \in Accounts : ~signedIn[a] => (memSource[a] = "empty" /\ memVer[a] = 0)

\* 2. A signed-out account never retains or receives inbox snapshots on disk.
NoSignedOutDataOnDisk ==
  \A a \in Accounts : ~signedIn[a] => ~diskPresent[a]

\* 3. Once a continuously signed-in account has hydrated cached/live data, switching or sync never regresses it to empty.
NoRegressionToLoading ==
  \A a \in Accounts : (signedIn[a] /\ hydratedWhileSignedIn[a]) => memSource[a] # "empty"

\* 4. Disk hydration never overwrites confirmed live state.
NoStaleOverwrite == ~staleOverwrote

\* --- Liveness ---

\* 5. Every signed-in account eventually syncs to live state matching its latest server version.
EventuallyLive ==
  <>(\A a \in Accounts : signedIn[a] => (memSource[a] = "live" /\ memVer[a] = serverVer[a]))

====
