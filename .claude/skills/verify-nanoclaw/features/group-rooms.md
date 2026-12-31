# Group rooms

An owner adds the bot to a room with other people. The bot answers when it is mentioned, stays quiet otherwise, and in an encrypted room every member can read its replies.

## Sub-features

- `room-register`: the first mention in an unknown room sends the owner a card, privately.
- `room-mention`: a mention in a connected room gets a reply in that room.
- `room-quiet`: a message without a mention gets no reply.
- `room-encrypted`: replies are encrypted, and all members can decrypt them.

## How to get to it (user POV)

- Invite the bot to a room and mention it.

## Driving it with nc-verify

Preconditions:

- `init-agent` has run and Alice has accepted the DM.

- **All of it.** Run `node $V journey encrypted-group`.
- **Create the room.** Run `node $V user alice create-room --name Ops --encrypted --invite $BOT`, then `wait-joined`. Add Mallory with `invite` and `node $V user mallory accept`.
- **Register.** Run `node $V user alice send --room $ROOM --mention $BOT --text hello`. In the DM, Alice gets a card starting `📣 Bot mentioned in new channel`. Nothing is posted in the room.
- **Connect.** Find the ids with `node $V db "SELECT id, platform_id FROM messaging_groups"` and `node $V db "SELECT id FROM agent_groups"`, then run `node $V ncl wirings create --messaging-group-id <mg> --agent-group-id <ag>`.
- **Mention.** Send `!say sealed` with `--mention $BOT`. Both `user alice wait` and `user mallory wait` return it with `encrypted: true` and `undecryptable: false`.
- **Stay quiet.** Send a message without a mention, then run `node $V user alice wait-silent --room $ROOM --from $BOT --after <id>`.

## Gotchas

- A room with two members counts as a DM. Add a third member before testing group behaviour, or mentions are not needed and replies follow DM routing.
- The message that registers the room is not answered after connecting. Send a new one.
- Mentions show up in the agent's text as `Andy: ...`. The scripted model finds its command anywhere in the message.
