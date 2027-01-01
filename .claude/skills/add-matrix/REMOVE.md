# Remove Matrix

Every step is idempotent — safe to re-run.

## 1. Remove the adapter

Delete the self-registration import from `src/channels/index.ts` (skip if already gone):

```typescript
import './matrix.js';
```

Then delete the copied adapter, its helper and their tests:

```bash
rm -f src/channels/matrix.ts src/channels/matrix-late-keys.ts src/channels/matrix-late-keys.test.ts src/channels/matrix-registration.test.ts src/channels/matrix-attachments.ts src/channels/matrix-attachments.test.ts src/channels/matrix-dm-rooms.ts src/channels/matrix-dm-rooms.test.ts src/channels/matrix-room-kind.ts src/channels/matrix-room-kind.test.ts src/channels/matrix-approval-user-id.test.ts src/channels/matrix-media-token.ts src/channels/matrix-media-token.test.ts
```

And the crypto store snapshot module and its tests:

```bash
rm -f src/channels/matrix-idb-persist.ts src/channels/matrix-idb-persist.test.ts src/channels/matrix-crypto-lifecycle.test.ts
```

And the encrypt-or-refuse guard, the file encryption and their tests:

```bash
rm -f src/channels/matrix-encrypt-or-refuse.ts src/channels/matrix-encrypt-or-refuse.test.ts src/channels/matrix-encrypted-uploads.ts src/channels/matrix-encrypted-uploads.test.ts
```

And the timeline cap test:

```bash
rm -f src/channels/matrix-timeline-cap.test.ts
```

And the one-time key upload module and its test:

```bash
rm -f src/channels/matrix-key-upload.ts src/channels/matrix-key-upload.test.ts
```

## 2. Remove credentials

Remove the Matrix env vars apply set — `MATRIX_BASE_URL`, `MATRIX_USER_ID`, `MATRIX_BOT_USERNAME`, and whichever auth path you chose (`MATRIX_USERNAME` + `MATRIX_PASSWORD`, or `MATRIX_ACCESS_TOKEN`) — from `.env`.

## 3. Remove the package

```bash
pnpm pkg delete 'pnpm.patchedDependencies[@beeper/chat-adapter-matrix@0.2.0]'
pnpm pkg delete 'pnpm.patchedDependencies[matrix-js-sdk@41.9.0]'
pnpm pkg delete 'pnpm.overrides[@beeper/chat-adapter-matrix>matrix-js-sdk]'
pnpm uninstall @beeper/chat-adapter-matrix fake-indexeddb
rm -f patches/@beeper__chat-adapter-matrix@0.2.0.patch patches/matrix-js-sdk@41.9.0.patch
```

## 4. Encryption state (optional)

`data/matrix-crypto-store/` holds the bot's encryption keys. Keep it if you may
reinstall Matrix with the same bot account: the bot comes back as the same,
already verified device. Delete it for a clean removal; a later install then
starts as a new device that has to be verified again:

```bash
rm -rf data/matrix-crypto-store
```

## 5. Rebuild and restart

```bash
pnpm run build
source setup/lib/install-slug.sh
launchctl kickstart -k gui/$(id -u)/$(launchd_label)  # macOS
# Linux: systemctl --user restart $(systemd_unit)
```
