# Direct messages

A person chats one to one with their agent. The agent answers every message without being mentioned, remembers the conversation, and keeps an encrypted conversation encrypted.

## Sub-features

- `first-contact`: after setup, the bot invites the owner to a DM and greets them.
- `memory`: a later message can refer to an earlier one.
- `encrypted-dm-second`: the owner opens a second, encrypted DM and is answered there.
- `encrypted-dm-only`: a person whose only room with the bot is encrypted is answered there.

## How to get to it (user POV)

- Accept the invite the bot sends after setup.
- Start a new chat with the bot. Element encrypts it by default.

## Driving it with nc-verify

Preconditions:

- `doctor` exits 0. For the manual steps, `init-agent` has not run yet.

- **All of it.** Run `node $V journey first-contact encrypted-dm-second encrypted-dm-only`.
- **First contact.** Run `node $V init-agent`, then `node $V user alice accept --from $BOT`. It prints the DM's room id, and `node $V user alice wait --from $BOT` returns the greeting.
- **Memory.** Send `marker one`, wait for `echo: marker one`, then send `!history`. The reply lists `marker one`.
- **Encrypted DM.** Run `node $V user alice create-room --dm --encrypted --invite $BOT`, `wait-joined`, then send `!say sealed`. Wait **without** `--room` and compare: the reply's `room` must be the encrypted room and `encrypted` must be `true`.
- **Proof.** Run `node $V user alice wire --room $ROOM --event <reply id>`. The type is `m.room.encrypted`.

## Gotchas

- The DM the bot opens itself is unencrypted. That is the adapter's behaviour, so do not use it to prove encryption.
- NanoClaw identifies a DM by the person, not the room. With two DM rooms open, a routing bug sends the reply to the other one, in plaintext.
- `encrypted-dm-only` connects Bob with `ncl`, so that it does not depend on the owner's cards working. The card itself is still expected.
- With the default welcome, the scripted greeting is `echo: System instruction: run /welcome ...`. A real model would run the welcome skill.
