---- MODULE ai_consent ----
EXTENDS Integers

\* Proposed protocol for one member, Space and recipient. Each write is a
\* serialized commit. One delayed prompt competes with fresh decisions.
CONSTANTS MaxWrites, GrantWins, ResetOnRevoke, IgnoreDisclosure,
          PublishStaleCopy, LegacyRevokeAfterSwitch, SkipRevision, ReadOldGrant

VARIABLES grant, decline, migrated, decision, snapshot, revision, writes,
          disclosure, seen, version, opened, expected, staleAccepted

vars == <<grant, decline, migrated, decision, snapshot, revision, writes,
          disclosure, seen, version, opened, expected, staleAccepted>>

\* A signed disclosure version encodes allow (+), decline (-), unanswered (0).
\* Legacy columns are zero when absent. Start with all combinations of
\* absent, obsolete and current rows, including simultaneous grant and decline.
Unscanned == 4

Legacy ==
  IF decline = disclosure THEN -disclosure
  ELSE IF grant = disclosure THEN disclosure ELSE 0

Stored == IF migrated THEN decision ELSE Legacy
Visible ==
  IF ReadOldGrant /\ Stored > 0 THEN disclosure
  ELSE IF Stored = disclosure \/ Stored = -disclosure THEN Stored ELSE 0

Init ==
  /\ grant \in 0..2
  /\ decline \in 0..2
  /\ disclosure = 2
  /\ migrated = FALSE
  /\ decision = 0
  /\ snapshot = Unscanned
  /\ revision = 0
  /\ writes = 0
  /\ seen = -1 /\ version = 0 /\ opened = -1
  /\ expected = IF decline = 2 THEN -2 ELSE IF grant = 2 THEN 2 ELSE 0
  /\ staleAccepted = FALSE

\* First two fields travel with the prompt. The third is an independent
\* history counter used only to detect stale acceptance, even if tokens repeat.
Open ==
  /\ seen' = revision /\ version' = disclosure /\ opened' = writes
  /\ UNCHANGED <<grant, decline, migrated, decision, snapshot, revision,
                 writes, disclosure, expected, staleAccepted>>

\* The compatibility release routes writes under the same lock as migration.
\* expected tracks the last user decision independently of storage.
Write(value, delayed) ==
  /\ writes < MaxWrites
  /\ writes' = writes + 1
  /\ revision' = IF ResetOnRevoke /\ value = 0 THEN 0 ELSE revision + 1
  /\ expected' = value
  /\ staleAccepted' = (delayed /\ (opened # writes \/ version # disclosure))
  /\ IF migrated /\ (~LegacyRevokeAfterSwitch \/ value # 0)
     THEN /\ decision' = value
          /\ UNCHANGED <<grant, decline>>
     ELSE /\ grant' = IF value > 0 THEN value ELSE 0
          /\ decline' = IF value < 0 THEN -value ELSE 0
          /\ UNCHANGED decision
  /\ UNCHANGED <<seen, version, opened, disclosure, migrated, snapshot>>

Approve ==
  /\ SkipRevision \/ seen = revision
  /\ IgnoreDisclosure \/ version = disclosure
  /\ Write(disclosure, TRUE)

ChangeDisclosure ==
  /\ disclosure = 2
  /\ disclosure' = 3
  /\ expected' = 0
  /\ UNCHANGED <<grant, decline, migrated, decision, snapshot, revision,
                 writes, seen, version, opened, staleAccepted>>

\* A scanner can discover a key before the transaction. Only the locked
\* reread may supply the decision at the instant ownership switches.
Scan ==
  /\ ~migrated
  /\ snapshot' = Legacy
  /\ UNCHANGED <<grant, decline, migrated, decision, revision, writes,
                 disclosure, seen, version, opened, expected, staleAccepted>>

Switch ==
  /\ ~migrated
  /\ snapshot # Unscanned
  /\ migrated' = TRUE
  /\ decision' = IF PublishStaleCopy THEN snapshot
                 ELSE IF GrantWins /\ grant = disclosure THEN grant ELSE Legacy
  /\ UNCHANGED <<grant, decline, snapshot, revision, writes,
                 disclosure, seen, version, opened, expected, staleAccepted>>

Next ==
  \/ Open
  \/ Write(disclosure, FALSE)
  \/ Write(-disclosure, FALSE)
  \/ Write(0, FALSE)
  \/ Approve
  \/ ChangeDisclosure
  \/ Scan
  \/ Switch

Spec == Init /\ [][Next]_vars

NoStaleApproval == ~staleAccepted
NoInventedPermission == Visible = disclosure => expected = disclosure
PreserveDecision == Visible = expected
====
