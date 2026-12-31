------------------------- MODULE MatrixCryptoStore -------------------------
(***************************************************************************)
(* How the Matrix bot's encryption state moves between three places:       *)
(*   mem    the in-memory IndexedDB (fake-indexeddb) the Rust crypto uses  *)
(*   disk   data/matrix-crypto-store/crypto-idb.sqlite                     *)
(*   server what the homeserver hands to people who write to the bot       *)
(*                                                                         *)
(* The code is src/channels/matrix-idb-persist.ts (persistCryptoStoreNow,  *)
(* restoreCryptoStore) and the bridge.setup / bridge.teardown wrappers in  *)
(* src/channels/matrix.ts. SKILL.md maps each action to its lines.         *)
(*                                                                         *)
(* A one-time key is <<n, t>>: n is the key ID, which the account counts   *)
(* up from 0, and t tells apart two keys that were given the same ID.      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  \* Facts about the code. verify.sh sets them from what probe.ts and
  \* replay.ts see the real code do; nobody edits them by hand.
  RestoreBeforeCrypto,   \* the snapshot is loaded before initRustCrypto
  FailedRestoreStops,    \* a snapshot that can't be read stops setup
  AtomicWrite,           \* the old rows are replaced in one transaction
  AccountReadFirst,      \* "core" (the account) is read before "session"
  OnePersistAtATime,     \* persistChain
  FlushBeforeStop,       \* teardown persists while the client still runs
  FlushAfterStop,        \* teardown persists once the client has stopped
  SaveBeforeUpload,      \* keys are on disk before the server gets them
  \* The situation to check.
  FirstStart,            \* TRUE: no account anywhere yet
  MayKill,               \* TRUE: SIGKILL, OOM or a crash can happen
  MaxTokens, MaxStarts

\* saved: the account and highest key ID that ever reached the disk.
\* due:   the published keys the bot held when a clean stop was asked for
\*        (only followed when MayKill is FALSE).
VARIABLES phase, mem, disk, server, persist, tokens, starts, saved, due

vars == <<phase, mem, disk, server, persist, tokens, starts, saved, due>>

Empty == [acct |-> 0, next |-> 0, otks |-> {}, sessions |-> {}]
Idle  == [at |-> "idle", core |-> Empty, sessions |-> {}]

\* An install that has run before: one key, saved and published.
Settled == [acct |-> 1, next |-> 1, otks |-> {<<0, 1>>}, sessions |-> {}]

Init ==
  /\ phase = "down"
  /\ mem = Empty
  /\ persist = [timer |-> Idle, flush |-> Idle]
  /\ starts = 0
  /\ due = {}
  /\ IF FirstStart
     THEN /\ disk = Empty /\ saved = Empty /\ tokens = 0
          /\ server = [acct |-> 0, ever |-> {}, free |-> {}, sent |-> {}]
     ELSE /\ disk = Settled /\ saved = Settled /\ tokens = 1
          /\ server = [acct |-> 1, ever |-> {<<0, 1>>}, free |-> {<<0, 1>>}, sent |-> {}]

ClientRuns == phase \in {"running", "flushing", "flushed"}
CryptoUp   == ClientRuns \/ phase \in {"stopped", "flushedAgain"}

---------------------------------------------------------------------------
\* Setup

StartHost ==
  /\ phase = "down" /\ starts < MaxStarts
  /\ starts' = starts + 1
  /\ phase' = "restoring"
  /\ UNCHANGED <<mem, disk, server, persist, tokens, saved, due>>

Restore ==
  /\ phase = "restoring"
  /\ mem' = IF RestoreBeforeCrypto THEN disk ELSE Empty
  /\ phase' = "restored"
  /\ UNCHANGED <<disk, server, persist, tokens, starts, saved, due>>

RestoreFails ==
  /\ phase = "restoring" /\ disk.acct # 0
  /\ phase' = IF FailedRestoreStops THEN "matrixOff" ELSE "restored"
  /\ UNCHANGED <<mem, disk, server, persist, tokens, starts, saved, due>>

\* initRustCrypto: uses the account it finds, or makes a new one.
InitCrypto ==
  /\ phase = "restored"
  /\ mem' = IF mem.acct # 0 THEN mem
            ELSE [Empty EXCEPT !.acct = IF server.acct > saved.acct
                                        THEN server.acct + 1 ELSE saved.acct + 1]
  /\ phase' = "running"
  /\ UNCHANGED <<disk, server, persist, tokens, starts, saved, due>>

---------------------------------------------------------------------------
\* The Matrix client, between startClient and stopClient

GenerateKey ==
  /\ ClientRuns /\ tokens < MaxTokens
  /\ tokens' = tokens + 1
  /\ mem' = [mem EXCEPT !.next = @ + 1, !.otks = @ \cup {<<mem.next, tokens + 1>>}]
  /\ UNCHANGED <<phase, disk, server, persist, starts, saved, due>>

\* A key the bot offers has the ID of another key that still waits on the server.
Clash == \E k \in mem.otks, s \in server.free : k[1] = s[1] /\ k[2] # s[2]

\* /keys/upload. The homeserver stores the account first. Then one clash makes
\* it refuse all the one-time keys in the request.
UploadKeys ==
  /\ ClientRuns
  /\ SaveBeforeUpload => disk.acct = mem.acct /\ mem.otks \subseteq disk.otks
  /\ LET new == IF Clash THEN {} ELSE mem.otks \ server.ever IN
       /\ new # {} \/ server.acct # mem.acct
       /\ server' = [server EXCEPT !.acct = mem.acct,
                                   !.ever = @ \cup new,
                                   !.free = @ \cup new]
  /\ UNCHANGED <<phase, mem, disk, persist, tokens, starts, saved, due>>

\* Someone takes a key from the server and writes to the bot with it.
SenderUsesKey ==
  /\ \E k \in server.free :
       server' = [server EXCEPT !.free = @ \ {k}, !.sent = @ \cup {k}]
  /\ UNCHANGED <<phase, mem, disk, persist, tokens, starts, saved, due>>

\* The Rust store swaps the key for a session in one IndexedDB transaction.
ReceiveMessage ==
  /\ ClientRuns
  /\ \E k \in server.sent \cap mem.otks :
       /\ server' = [server EXCEPT !.sent = @ \ {k}]
       /\ mem' = [mem EXCEPT !.otks = @ \ {k}, !.sessions = @ \cup {k}]
  /\ UNCHANGED <<phase, disk, persist, tokens, starts, saved, due>>

---------------------------------------------------------------------------
\* persistCryptoStoreNow. "timer" is every persist from setup and the
\* interval; "flush" is the one in teardown. Each store is read in its own
\* IndexedDB transaction, so the client can write between the two reads.

MayBegin(p) ==
  /\ persist[p].at = "idle"
  /\ OnePersistAtATime => \A q \in {"timer", "flush"} : persist[q].at = "idle"
  /\ \/ p = "timer" /\ phase = "running"
     \/ p = "flush" /\ phase = "flushing" /\ FlushBeforeStop
     \/ p = "flush" /\ phase = "stopped" /\ FlushAfterStop

ReadFirstStore(p) ==
  /\ MayBegin(p)
  /\ persist' = [persist EXCEPT ![p] =
       IF AccountReadFirst THEN [Idle EXCEPT !.at = "half", !.core = mem]
                           ELSE [Idle EXCEPT !.at = "half", !.sessions = mem.sessions]]
  /\ UNCHANGED <<phase, mem, disk, server, tokens, starts, saved, due>>

ReadLastStore(p) ==
  /\ persist[p].at = "half" /\ CryptoUp
  /\ persist' = [persist EXCEPT ![p] =
       IF AccountReadFirst THEN [@ EXCEPT !.at = "read", !.sessions = mem.sessions]
                           ELSE [@ EXCEPT !.at = "read", !.core = mem]]
  /\ UNCHANGED <<phase, mem, disk, server, tokens, starts, saved, due>>

Snapshot(p) == [persist[p].core EXCEPT !.sessions = persist[p].sessions]

AfterFlush == IF phase = "flushing" THEN "flushed" ELSE "flushedAgain"

Commit(p) ==
  /\ disk' = Snapshot(p)
  /\ saved' = [Snapshot(p) EXCEPT
                 !.acct = IF saved.acct = 0 THEN @ ELSE saved.acct,
                 !.next = IF saved.next > @ THEN saved.next ELSE @]
  /\ persist' = [persist EXCEPT ![p] = Idle]
  /\ phase' = IF p = "flush" THEN AfterFlush ELSE phase
  /\ UNCHANGED <<mem, server, tokens, starts, due>>

WriteSnapshot(p) ==
  /\ persist[p].at = "read"
  /\ IF AtomicWrite
     THEN Commit(p)
     ELSE /\ disk' = Empty
          /\ persist' = [persist EXCEPT ![p].at = "deleted"]
          /\ UNCHANGED <<phase, mem, server, tokens, starts, saved, due>>

InsertRows(p) == persist[p].at = "deleted" /\ Commit(p)

---------------------------------------------------------------------------
\* Shutdown

StopHost ==
  /\ phase = "running"
  /\ phase' = "flushing"
  /\ due' = IF MayKill THEN {} ELSE (server.free \cup server.sent) \cap mem.otks
  /\ UNCHANGED <<mem, disk, server, persist, tokens, starts, saved>>

\* Today nothing calls matrix-js-sdk's stopClient: chat.shutdown() looks for
\* adapter.disconnect, which the Matrix adapter doesn't have. The client stops
\* when shutdown() in src/index.ts calls process.exit.
StopClient ==
  /\ phase = (IF FlushBeforeStop THEN "flushed" ELSE "flushing")
  /\ phase' = "stopped"
  /\ UNCHANGED <<mem, disk, server, persist, tokens, starts, saved, due>>

GoDown ==
  /\ phase' = "down"
  /\ mem' = Empty
  /\ persist' = [timer |-> Idle, flush |-> Idle]
  /\ UNCHANGED <<disk, server, tokens, starts, saved, due>>

Exit == phase \in {IF FlushAfterStop THEN "flushedAgain" ELSE "stopped", "matrixOff"} /\ GoDown

\* SIGKILL, the OOM killer, a crash or a power cut.
Kill == MayKill /\ phase # "down" /\ GoDown

Next ==
  \/ StartHost \/ Restore \/ RestoreFails \/ InitCrypto
  \/ GenerateKey \/ UploadKeys \/ SenderUsesKey \/ ReceiveMessage
  \/ \E p \in {"timer", "flush"} :
       ReadFirstStore(p) \/ ReadLastStore(p) \/ WriteSnapshot(p) \/ InsertRows(p)
  \/ StopHost \/ StopClient \/ Exit \/ Kill

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
\* Promises

\* Once an account has been saved, the bot never runs with another one.
SavedAccountKept == CryptoUp /\ saved.acct # 0 => mem.acct = saved.acct

\* The file always holds the last complete snapshot: never an empty or older
\* one, and never one where a used key has left the account but its session
\* is missing.
SnapshotWhole ==
  saved.acct # 0 =>
    /\ disk.acct = saved.acct
    /\ disk.next >= saved.next
    /\ \A n \in 0..(disk.next - 1) : \E k \in disk.otks \cup disk.sessions : k[1] = n

\* The bot runs with the account that the server shows to other people.
AccountMatchesServer == CryptoUp /\ server.acct # 0 => mem.acct = server.acct

\* A clean stop loses no key that was published before the stop began.
\* Check it with MayKill = FALSE.
CleanStopKeepsKeys ==
  CryptoUp => due \cap (server.free \cup server.sent) \subseteq mem.otks

\* The bot can open every message written with a key it published.
PublishedKeysHeld == CryptoUp => server.free \cup server.sent \subseteq mem.otks
============================================================================
