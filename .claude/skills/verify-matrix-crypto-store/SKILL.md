---
name: verify-matrix-crypto-store
description: Check that the Matrix bot keeps its encryption account, keys and sessions across restarts, crashes and kills. Use before and after any change to src/channels/matrix-idb-persist.ts, to wrapWithSaveBeforeRequests, bridge.setup or bridge.teardown in src/channels/matrix.ts, to host shutdown, or to the @beeper/chat-adapter-matrix, matrix-js-sdk, matrix-sdk-crypto-wasm or fake-indexeddb versions, and when investigating "One time key … already exists" or "Unable to decrypt message".
---

# Verify the Matrix crypto store

**The promise:** whatever kills or restarts the bot, it comes back with the same encryption account, and it can read what people send it: with a key it published, or in the middle of a conversation.

**The harm when it breaks:** people's encrypted messages reach a bot that can't read them. If the account itself is replaced, that is every encrypted chat, until the bot gets a new device.

The Rust crypto library keeps its state in an in-memory IndexedDB. `src/channels/matrix-idb-persist.ts` copies it to `data/matrix-crypto-store/crypto-idb.sqlite` and back. The bugs here are about order: a kill, an upload or a second persist at the wrong moment. Unit tests rarely reach those orders, so a TLA+ model tries all of them.

## Run it

```bash
${CLAUDE_SKILL_DIR}/scripts/verify.sh                 # this checkout, about 25 seconds
${CLAUDE_SKILL_DIR}/scripts/verify.sh /path/to/other  # another checkout, with its own node_modules
${CLAUDE_SKILL_DIR}/scripts/verify.sh --self-test     # break the model on purpose; every line must say "caught" or "holds"
```

It needs Java 11 or later (Fedora: `sudo dnf install java-latest-openjdk-headless`), Node 22 or later, and `pnpm install --frozen-lockfile` done in the checkout. The first run downloads TLC 1.7.4 to `~/.cache/nanoclaw-verify/` and checks its hash. Offline, set `TLA2TOOLS` to a copy of `tla2tools.jar` 1.7.4.

It is safe on a live install: it uses scratch directories, its own ports and a fake homeserver. It never opens the real `data/`, `.env` or Matrix account.

One run does three things:

1. **Watches the real code.** `scripts/probe.ts` drives `persistCryptoStore` and `restoreCryptoStore`. `scripts/replay.ts` runs the whole Matrix channel with the real crypto library (`scripts/bot.ts`), against a fake homeserver and a second user with the same crypto library (`scripts/alice.ts`), and stops or SIGKILLs it. This gives eleven facts, such as `AtomicWrite true`.
2. **Checks every order of steps.** The facts become the constants of `model/MatrixCryptoStore.tla`, and TLC checks each promise. So a code change that turns a fact to `false` makes the matching promise fail, without editing the model.
3. **Compares with the known findings**, if there are any. Today there are none.

## Read the result

| Line | Meaning |
|---|---|
| `HOLDS` | No order of steps in the model breaks the promise. |
| `KNOWN F…` | Accepted for now, see "Known findings". Not caused by your change, unless the steps are different from the ones there. |
| `BROKEN` | A promise that used to hold now fails. The steps below it are the shortest way there. |
| `FIXED` | A known finding no longer happens. Update the findings here and the `finding` entries in `scripts/verify.ts`. |
| `Covered code CHANGED` | The code differs from what the model was last confirmed against. Do "After a change" before you trust a pass. |

Exit code: 0 nothing new, 1 something is `BROKEN`, 2 the check itself could not finish.

Read every model result with the pstack `/statechart` skill. The last lines of the output name the folder that holds each check's spec and config. The promise names and steps in the output are the ones in the spec.

**Real bug or modelling error?** Look at the observed facts first.

- A fact turned `false`: real. The probe saw the code do it. The table below says where.
- All facts are as before and a promise still fails: someone edited the model or the checks. Compare the failing step with its row in the table. If the code can't do that step in that order, the model is wrong.
- `keys LOST`, `NOT READ` or `NEW account` under "Real bot": real. That is the actual channel code against the fake homeserver.
- Exit 2: a scenario could not run. The message includes the end of the bot's log. A changed store name or API in the crypto library shows up here.

## The checks

| Check | Promise | Today |
|---|---|---|
| `first-install`, `running-install` | A saved account is never replaced. The snapshot is always whole: never empty or older than before, and no used key is missing both from the account and from the sessions. | Holds |
| `running-install` | The bot runs with the account that other people see. | Holds |
| `clean-stop` | A clean stop loses no key published before the stop began. | Holds |
| `keys-after-kill` | After a kill, the bot holds every key it published. | Holds |
| `keys-after-clean-stop` | After a clean stop, the bot holds every key it published, even during the stop. | Holds |
| `account-after-first-start` | A kill during the very first start doesn't change the account that other people see. | Holds |
| `conversation-after-kill` | After a kill in the middle of a conversation, the bot's session is not behind what others got from it, and it holds every room key that can't come again. | Holds |

### Known findings

None. To accept a break for now, describe its steps here as F1 and set `finding: 'F1'` on the check in `scripts/verify.ts`.

### What broke before

Before `wrapWithSaveBeforeRequests`, the store was saved once a minute and at a clean stop. Run against that code, the check reports four promises as `BROKEN`. If one of them comes back, this is what users see:

- **Keys uploaded but not saved** (`keys-after-kill`, `keys-after-clean-stop`). The homeserver keeps handing them out, so the first message of a new session can't be opened. The bot also gives new keys the same IDs, and every upload is refused ("One time key … already exists") until senders have used up the lost ones. A clean stop has the same gap, because the client runs on after teardown's save until `process.exit`: `chat.shutdown()` calls `adapter.disconnect`, which this adapter doesn't have.
- **A session older than the other side's** (`conversation-after-kill`). The bot can't read anything new from that person.
- **A room key confirmed but not saved** (`conversation-after-kill`). The messages it opens stay unreadable.
- **An account uploaded but not saved** (`account-after-first-start`). The next start makes a second account under the same device ID. Only the model showed this one; the real code never did it.

## How the model maps to the code

| Model | Code |
|---|---|
| `mem` | The IndexedDB databases from `fake-indexeddb/auto`. `otks` and `next` live in store `core`, record `account`. `sessions`, `moved` and `opened` are store `session`. `room` is `inbound_group_sessions3`. |
| `disk` | `crypto-idb.sqlite`: tables `idb_meta` and `idb_data` |
| `server` | What the homeserver holds: `free` keys are waiting for a sender, `sent` ones were used in a message the bot hasn't read |
| `peer` | What the other person has seen of the conversation, and the to-device messages the homeserver has forgotten |
| `Restore`, `RestoreFails` | `restoreCryptoStore`, called first in `bridge.setup` (`matrix.ts`) |
| `InitCrypto` | `origSetup` → the adapter's `maybeInitE2EE` → `initRustCrypto` |
| `GenerateKey`, `ReceiveMessage`, `EncryptMessage`, `ReceiveRoomKey` | One IndexedDB transaction each, made by matrix-sdk-crypto-wasm |
| `UploadKeys` | matrix-js-sdk's `OutgoingRequestsManager`, after each sync |
| `MessageLeaves` | `/sendToDevice` |
| `ConfirmSync` | The next `/sync`, whose `since` token makes the homeserver drop what it delivered |
| The `SaveBefore…` conditions | `wrapWithSaveBeforeRequests` in `matrix.ts`: a request waits for `persistCryptoStore`. `RestSaved` leaves the account out, as `skipAccountOnly` does |
| `ReadFirstStore` | `readAllRecords` in `persistCryptoStoreNow`: one IndexedDB transaction over all stores. `ReadLastStore` only happens if `ReadsAtOnce` is false |
| `WriteSnapshot` | `sqlDb.transaction(…)` in `persistCryptoStoreNow`: one step |
| `StopHost` | `bridge.teardown` (`matrix.ts`), called from `shutdown()` in `src/index.ts` through `teardownChannelAdapters()` |
| `StopClient`, `Exit` | `process.exit` in `shutdown()` |
| `Kill` | SIGKILL, the OOM killer, a crash. Possible between any two steps. |

| Fact | The code that makes it true | Observed by |
|---|---|---|
| `RestoreBeforeCrypto` | `restoreCryptoStore` runs before `origSetup` in `bridge.setup` | `killWhenSaved` |
| `FailedRestoreStops` | nothing catches the error from `restoreCryptoStore` | `unreadableSnapshot` |
| `AtomicWrite` | `sqlDb.transaction` around the deletes and upserts | `probe.ts`: a copy of the files around every SQLite statement |
| `ReadsAtOnce` | `readAllRecords` opens one transaction for all stores | `probe.ts`: changes three stores together before every read |
| `AccountReadFirst` | follows from `ReadsAtOnce`. Without it, only the alphabet: `core` sorts before `session` | `probe.ts`, the same way |
| `OnePersistAtATime` | `persistChain` | `probe.ts` |
| `FlushBeforeStop`, `FlushAfterStop` | `persistCrypto('teardown')` before `origTeardown`; nothing after it | `cleanStop` |
| `SaveBeforeUpload` | `wrapWithSaveBeforeRequests`, `newKeys` | `killAfterUpload` |
| `SaveBeforeSend` | `wrapWithSaveBeforeRequests` | `killAfterSend` |
| `SaveBeforeSync` | `wrapWithSaveBeforeRequests` | `killAfterSync` |

## Coverage

`coverage.json` holds the sync commit (the last commit at which someone confirmed that the model describes the code), the git hashes of `src/channels/matrix-idb-persist.ts` and `src/channels/matrix.ts` at that commit, and the versions of the four packages. `verify.sh` compares them with the checkout. The sync commit is on the fork's `integration/matrix`, which `dev` is built from and which gets rebuilt. If git no longer has it, the hashes still work: `git cat-file -p <hash>` prints the file.

**Bounds:** one device, three starts, and three one-time keys (two new ones on a running install). A conversation is two messages each way, with one new key. A longer history could in principle hide something these bounds miss.

**Not covered:**

- Encrypting outgoing messages and who can read them (`matrix-encrypt-or-refuse.ts`), and room keys that arrive late (`matrix-late-keys.ts`).
- The bot's own outgoing room keys (`outbound_group_sessions`). The code saves them before a message leaves, but no check looks.
- The mark that a key was uploaded, if it is all that changed. After a kill within a minute, the bot can upload the same key again, also when someone has just taken it.
- Requests when a save fails, for example on a full disk. Uploads stop; syncs and messages go on unsaved.
- How much a save writes, and how often. `matrix-idb-persist.test.ts` tests that only changed rows are written.
- That persists happen at all. `matrix-crypto-lifecycle.test.ts` tests the 60-second timer.
- Power cuts that lose data SQLite reported as written, and damage to the file from outside.
- Real homeservers. `homeserver.ts` copies the rules its header names. `verify-nanoclaw` runs whole conversations and a `kill -9` against a real Synapse: run its `journey all` too.

## After a change

1. Run `verify.sh`. Anything `BROKEN` is about your change: fix the code, not the model.
2. If it says `Covered code CHANGED`, read that diff against the two tables above. Ask three things:
   - Did a step split or merge, for example a new `await` between the reads and the write?
   - Is there a new place that talks to the homeserver without `client.http.authedRequest`, or that persists, restores, or starts or stops the client?
   - Did a fact's code move somewhere its probe doesn't look?
3. If the answer to any is yes and the change is intended, update `model/MatrixCryptoStore.tla`, the probe and the tables here. Then run `--self-test`. A new rule in the code gets a new constant, a probe that observes it, and a self-test line that breaks it.
4. Never weaken a promise to get a pass. If the code breaks one and that is accepted for now, add it as a known finding, with its steps.
5. Only when you have confirmed that the model describes the code as it is now, move the sync commit forward: set `syncCommit` to the commit that holds the code, and each hash to `git rev-parse <commit>:<file>`.
