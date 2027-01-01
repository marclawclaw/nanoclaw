---
name: add-matrix
description: Add Matrix channel integration via Chat SDK. Works with any Matrix homeserver.
---

# Add Matrix Channel

Adds Matrix support via the Chat SDK bridge. NanoClaw doesn't ship channels in
trunk — this skill copies the Matrix adapter in from the `channels` branch.

The mechanical steps under **Apply** carry `nc:` directive fences: an agent
reads the prose and applies them, and a parser can apply them deterministically
from the same document. Every directive is idempotent, so the whole skill is
safe to re-run; anything a parser can't apply falls back to the prose beside it.

## Apply

### 1. Copy the adapter

Fetch the `channels` branch and copy the Matrix adapter into `src/channels/`
(overwrite — the branch is canonical):

```nc:copy from-branch:channels
src/channels/matrix.ts
src/channels/matrix-late-keys.ts
src/channels/matrix-late-keys.test.ts
src/channels/matrix-attachments.ts
src/channels/matrix-attachments.test.ts
src/channels/matrix-approval-user-id.test.ts
src/channels/matrix-media-token.ts
src/channels/matrix-media-token.test.ts
src/channels/matrix-registration.test.ts
src/channels/matrix-idb-persist.ts
src/channels/matrix-idb-persist.test.ts
src/channels/matrix-crypto-lifecycle.test.ts
src/channels/matrix-encrypt-or-refuse.ts
src/channels/matrix-encrypt-or-refuse.test.ts
src/channels/matrix-encrypted-uploads.ts
src/channels/matrix-encrypted-uploads.test.ts
src/channels/matrix-timeline-cap.test.ts
src/channels/matrix-key-upload.ts
src/channels/matrix-key-upload.test.ts
src/channels/matrix-dm-rooms.ts
src/channels/matrix-dm-rooms.test.ts
src/channels/matrix-room-kind.ts
src/channels/matrix-room-kind.test.ts
```

`matrix-idb-persist.ts` keeps the bot's end-to-end encryption keys across
restarts, and `matrix-encrypt-or-refuse.ts` keeps the bot from sending a
message into an encrypted room in plaintext (see **Encryption state** below).

### 2. Register the adapter

Append the self-registration import to the channel barrel (skipped if the line
is already present). This one line is the skill's only reach-in into core:

```nc:append to:src/channels/index.ts
import './matrix.js';
```

### 3. Configure the patches

The published adapter references `matrix-js-sdk/lib/...` without `.js`
extensions, which fails under Node 22 strict ESM resolution. The adapter's
`matrix-js-sdk` also keeps every event of a room in memory for as long as the
process runs; its patch keeps the newest 200 per room. The same patch stops it
from uploading 50 more one-time keys after most syncs, until the homeserver
refuses them (fixed in `matrix-js-sdk` 43). Register both committed
pnpm patches before installing the package. pnpm reapplies them after every
install and fails if a pinned package drifts away from its patch:

```nc:copy
patches/@beeper__chat-adapter-matrix@0.2.0.patch
patches/matrix-js-sdk@41.9.0.patch
```

The adapter asks for `matrix-js-sdk@^41.0.0`, so the override below pins the
version the patch was made for. To move to another version, port the patch and
change the override and the patch key together.

Re-runs only: the step below skips an adapter that is already installed, so this
`pnpm add` moves it to 0.2.0 with the patches. A fresh install gets the patches
from the step below (pnpm rejects a patch for a package that isn't installed
yet):

```nc:run effect:refresh
pnpm pkg set 'pnpm.patchedDependencies[@beeper/chat-adapter-matrix@0.2.0]=patches/@beeper__chat-adapter-matrix@0.2.0.patch'
pnpm pkg set 'pnpm.overrides[@beeper/chat-adapter-matrix>matrix-js-sdk]=41.9.0'
pnpm pkg set 'pnpm.patchedDependencies[matrix-js-sdk@41.9.0]=patches/matrix-js-sdk@41.9.0.patch'
if node -e 'const p = require("./package.json"); process.exit(p.dependencies?.["@beeper/chat-adapter-matrix"] || p.devDependencies?.["@beeper/chat-adapter-matrix"] ? 0 : 1)'; then pnpm add @beeper/chat-adapter-matrix@0.2.0; fi
```

### 4. Install the adapter package

Pinned to an exact version — the supply-chain policy rejects ranges and `latest`.
The Matrix adapter lives in the `@beeper/` namespace and versions on its own
track (not the `@chat-adapter/*` family), so it carries its own pin.
`fake-indexeddb` gives the adapter's crypto library the IndexedDB store it
expects, which Node lacks:

```nc:dep
@beeper/chat-adapter-matrix@0.2.0
fake-indexeddb@6.2.8
```

### 5. Verify and build

Build guards the typed `createChatSdkBridge(...)` core call the adapter makes
and fails if the `import './matrix.js';` line is missing. The direct Node import
checks the published ESM entrypoint using the real runtime resolver:

```nc:run effect:build
pnpm run build
```
```nc:run effect:test
node --input-type=module -e 'await import("@beeper/chat-adapter-matrix")'
```
```nc:run effect:test
pnpm exec vitest run src/channels/matrix-registration.test.ts src/channels/matrix-idb-persist.test.ts src/channels/matrix-crypto-lifecycle.test.ts src/channels/matrix-encrypt-or-refuse.test.ts src/channels/matrix-encrypted-uploads.test.ts src/channels/matrix-late-keys.test.ts src/channels/matrix-attachments.test.ts src/channels/matrix-timeline-cap.test.ts src/channels/matrix-key-upload.test.ts src/channels/matrix-room-kind.test.ts src/channels/matrix-dm-rooms.test.ts src/channels/matrix-approval-user-id.test.ts src/channels/matrix-media-token.test.ts
```

`matrix-registration.test.ts` imports the real channel barrel and asserts the
registry contains `matrix`. It goes red if the import line is deleted or drifts,
if the barrel fails to evaluate, or if `@beeper/chat-adapter-matrix` isn't
installed (the import throws) — so it also covers the dependency from step 4.
`matrix-timeline-cap.test.ts` runs the adapter on its own `matrix-js-sdk` and goes
red if the timeline patch isn't applied.
`matrix-key-upload.test.ts` does the same for the one-time key part of the patch.

End-to-end message delivery against a real Matrix homeserver is verified
manually once the service is running — see Next Steps.

## Credentials

The bot needs its own Matrix account — separate from the user's account. This is
required because Matrix cannot send DMs to yourself. These steps are human and
interactive (no parser can click through Element), so they stay prose.

### Create a bot account

1. Open [app.element.io](https://app.element.io) in a private/incognito window (or sign out first)
2. Register a new account for the bot (e.g. `andybot` on matrix.org)
3. Note the bot's user ID (e.g. `@andybot:matrix.org`)

### Choose an auth method

**Option A: Username + Password (simpler)**

No extra steps — just use the bot account's credentials directly. The adapter logs in automatically.

```bash
MATRIX_BASE_URL=https://matrix.org
MATRIX_USERNAME=andybot
MATRIX_PASSWORD=your-bot-password
MATRIX_USER_ID=@andybot:matrix.org
MATRIX_BOT_USERNAME=Andy
```

**Option B: Access Token (recommended for production)**

Get an access token from Element: sign into the bot account → **Settings** > **Help & About** > **Access Token** (under Advanced). Or via API:

```bash
curl -XPOST 'https://matrix.org/_matrix/client/r0/login' \
  -d '{"type":"m.login.password","user":"andybot","password":"..."}'
```

```bash
MATRIX_BASE_URL=https://matrix.org
MATRIX_ACCESS_TOKEN=your-access-token
MATRIX_USER_ID=@andybot:matrix.org
MATRIX_BOT_USERNAME=Andy
```

### Optional settings

```bash
MATRIX_INVITE_AUTOJOIN=true                    # Auto-accept room invites (default: true)
MATRIX_INVITE_AUTOJOIN_ALLOWLIST=@you:matrix.org  # Only accept invites from these users
MATRIX_RECOVERY_KEY=your-recovery-key          # Enable E2EE cross-signing
MATRIX_DEVICE_ID=NANOCLAW01                    # Stable device ID across restarts
```

### Store the credentials

Capture the values for the auth method you chose, then write them. `prompt` only
*asks* and binds the answer to a name; a separate directive consumes it — so the
same prompts could feed `ncl` or the OneCLI vault instead of `.env` by swapping
only the consumer. The homeserver URL, the bot's user ID, and a display name are
shared across both auth methods:

```nc:prompt base_url
Paste the homeserver base URL, e.g. `https://matrix.org`.
```
```nc:prompt user_id
Paste the bot's full Matrix user ID, e.g. `@andybot:matrix.org`.
```
```nc:prompt bot_username
Paste a display name for the bot, e.g. `Andy`.
```
```nc:env-set
MATRIX_BASE_URL={{base_url}}
MATRIX_USER_ID={{user_id}}
MATRIX_BOT_USERNAME={{bot_username}}
```

For **Option A** capture the bot login, for **Option B** capture the access
token — set only the block matching your chosen method:

```nc:prompt username
Option A only — the bot's login username (the localpart, e.g. `andybot`).
```
```nc:prompt password secret
Option A only — the bot account's password.
```
```nc:env-set
MATRIX_USERNAME={{username}}
MATRIX_PASSWORD={{password}}
```
```nc:prompt access_token secret
Option B only — the access token from Element Settings > Help & About, or from the login API.
```
```nc:env-set
MATRIX_ACCESS_TOKEN={{access_token}}
```

### Encryption state

With `MATRIX_RECOVERY_KEY` set, the bot keeps its encryption keys (its device
identity, one-time keys, room keys) in
`data/matrix-crypto-store/crypto-idb.sqlite`. NanoClaw writes it after start-up,
every minute and on shutdown, and loads it on the next start, so the bot keeps
its device and can decrypt messages sent while it was down. Back this file up
with `data/`. Deleting it gives the bot a new device identity: you have to verify
the new device again, and it can't read room keys sent to the old one.

In an encrypted room the bot sends its messages encrypted or not at all. Before
each message it asks the homeserver whether the room is encrypted. If it is, and
the bot can't encrypt for the room's other members (no `MATRIX_RECOVERY_KEY`, the
room not synced yet, the room key would reach no one else), the send fails and
delivery retries it. A message that keeps failing is dropped, never sent in
plaintext. `logs/nanoclaw.error.log` says why: `refusing to send into encrypted room`.
Files the agent sends there are encrypted before they are uploaded, so the
homeserver never sees their contents, names or types.

## Next Steps

If you're in the middle of `/setup`, return to the setup flow now.

Otherwise, run `/manage-channels` to wire this channel to an agent group.

## Channel Info

- **type**: `matrix`
- **terminology**: Matrix has "rooms." A room can be a group chat or a direct message. Rooms have internal IDs (like `!abc123:matrix.org`) and optional aliases (like `#general:matrix.org`).
- **how-to-find-id**: For DMs, use the bot's `openDM` to resolve the room automatically. For group rooms, in Element click the room name > Settings > Advanced — the "Internal room ID" is the platform ID (starts with `!`). Or use a room alias like `#general:matrix.org`.
- **supports-threads**: partial (some clients support threads, but not all — treat as no for reliability)
- **typical-use**: Interactive chat — rooms or direct messages. Requires a separate bot account (the agent cannot DM users from their own account).
- **default-isolation**: Same agent group for rooms where you're the primary user. Separate agent group for rooms with different communities or sensitive contexts.

## Troubleshooting

**Build fails with `ERR_MODULE_NOT_FOUND` for `matrix-js-sdk/lib/...`.** The ESM extension patch (step 4) hasn't been applied — or a later `pnpm install` reinstalled the adapter and wiped it. Re-run the patch, then `pnpm run build`; the patch is idempotent, so re-running is always safe.

**Login fails with `M_FORBIDDEN`.** The username/user-ID split is the usual trip: `MATRIX_USERNAME` is the bare localpart (`andybot`), while `MATRIX_USER_ID` is the full ID (`@andybot:matrix.org`) — swapping them fails auth. With Option B, an access token dies the moment that Element session signs out; grab a fresh one from Settings → Help & About → Access Token, or via the login API.

**The bot never joins your room.** Auto-join is on by default (`MATRIX_INVITE_AUTOJOIN=true`), but an allowlist (`MATRIX_INVITE_AUTOJOIN_ALLOWLIST`) that doesn't include your user ID makes it ignore your invites. Invite the bot from your own account and watch the service log for the join.

**Messages to yourself never arrive.** Matrix cannot DM your own account — the bot must be its own account, separate from yours. If you configured the adapter with your personal credentials, register a dedicated bot account and redo the credential steps.

**After a restart the bot can't decrypt messages, or the log shows `One time key … already exists`.** The crypto store didn't come back. Check the log for `Matrix crypto store restored from disk` at start-up. If it says the snapshot has no Olm account, the device's keys are gone: sign in to the bot account in Element and sign that session out (Settings → Sessions), move `data/matrix-crypto-store/` aside, restart so the bot logs in as a new device, and verify it again.

**The bot treats a two-person room as a DM, or the other way round.** A room is a group when it is registered as one, has more than two members, or has a name. To make it a group, name the room in Element, or run `ncl messaging-groups update --id <id> --is-group 1` and restart the service. To make it a DM, remove its name, and set `--is-group 0` if it is registered as a group.

**Registered but silent.** Run `pnpm exec vitest run src/channels/matrix-registration.test.ts` — red means the barrel import or the `@beeper/chat-adapter-matrix` install drifted, so re-run the Apply steps. If green, restart the service (see Next Steps) and check `logs/nanoclaw.error.log` for login errors.
