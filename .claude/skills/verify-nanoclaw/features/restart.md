# Restart

The host can crash or be redeployed at any moment. People still get the reply they were waiting for, can read it, and the agent remembers the conversation.

## Sub-features

- `restart-reply`: a reply in progress when the host is killed is still delivered, once the host is back.
- `restart-keys`: the bot keeps its device, so it can decrypt new messages and others can decrypt its replies.
- `restart-dm`: the first message in a DM after a restart is answered in that DM, encrypted, not in a new room.
- `restart-memory`: the conversation continues where it was.

## How to get to it (user POV)

- Nothing to do. Keep chatting while the service restarts.

## Driving it with nc-verify

Preconditions:

- `init-agent` has run, and there is a connected encrypted room, as in [group rooms](group-rooms.md).

- **All of it.** Run `node $V journey restart restart-dm`. `restart-dm` restarts twice, because the room state was lost at the second restart.
- **Kill mid-reply.** Send `!slow 6 survived` with `--mention $BOT`. Within the 6 seconds, run `node $V restart-host --hard`.
- **Still answered.** Run `node $V user alice wait --room $ROOM --from $BOT --after <id> --match survived`. The reply is there, with `undecryptable: false`.
- **Still remembers.** Send `!history`. The reply includes `survived`.
- **Clean stop.** Repeat with `node $V restart-host`, which sends SIGTERM as systemd does.

## Gotchas

- The bot saves what it knows about its rooms at most every 30 seconds, so `restart-dm` waits 31 seconds before the first restart. Without that wait the bug it looks for can hide.
- An unencrypted room cannot show lost keys. Use an encrypted one.
- The agent container outlives a killed host and finishes its reply, which the next host delivers. This journey therefore does not test a container restart. `Session adoption skipped` in the log is expected after `--hard`.
- Several kills in a row trigger NanoClaw's start-up backoff (10 seconds from the third start), which can look like a hang.
- The logs may fill with `M_TOO_LARGE ... one-time keys ... over the limit of 500`. This comes from `matrix-js-sdk` 41.9.0 with `matrix-sdk-crypto-wasm` 18.9.2, which upload 50 more keys whenever a sync part arrives without a key count. Messages still work; it is not caused by the restart.
