------------------------------ MODULE Retry ------------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Preserve
VARIABLES chat, phase, token, committed
vars == <<chat, phase, token, committed>>

\* One unchanged logical send in chat A. A switch can cancel the local
\* request before the client knows whether the server committed it.
Init == /\ chat = "A" /\ phase = "draft" /\ token = 0 /\ committed = {}
Send == /\ chat = "A" /\ phase \in {"draft", "retry"}
        /\ token' = IF token = 0 THEN Cardinality(committed) + 1 ELSE token
        /\ phase' = "pending"
        /\ UNCHANGED <<chat, committed>>
Store == /\ phase = "pending" /\ committed' = committed \cup {token}
         /\ phase' = "stored"
         /\ UNCHANGED <<chat, token>>
Ack == /\ phase = "stored" /\ phase' = "done"
       /\ UNCHANGED <<chat, token, committed>>
Drop == /\ phase \in {"pending", "stored"} /\ phase' = "retry"
        /\ UNCHANGED <<chat, token, committed>>
Switch == /\ chat' = IF chat = "A" THEN "B" ELSE "A"
          /\ token' = IF Preserve THEN token ELSE 0
          /\ phase' = IF phase \in {"pending","stored"} THEN "retry" ELSE phase
          /\ UNCHANGED committed
Next == Send \/ Store \/ Ack \/ Drop \/ Switch
SavedOnce == Cardinality(committed) <= 1
=============================================================================
