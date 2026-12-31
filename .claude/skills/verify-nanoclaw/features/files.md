# Files

A person shares a file with the agent, and the agent sends files back. In an encrypted room, files are encrypted like messages.

## Sub-features

- `files-in`: the agent can open a file shared in an encrypted room.
- `files-out`: a file the agent sends arrives intact, in the right room, encrypted.
- `files-in-plain`: the same as `files-in`, in the unencrypted DM.

## How to get to it (user POV)

- Attach a file in the room, with the bot mentioned in the caption.
- Ask the agent to send a file.

## Driving it with nc-verify

Preconditions:

- `init-agent` has run. For encrypted files, a connected encrypted room, as in [group rooms](group-rooms.md).

- **Encrypted, both ways.** Run `node $V journey files-in files-out`.
- **Plain DM.** Run `node $V user alice send-file --room $DM --path ./note.txt --text "read this"`. The echoed reply contains `[file: ... saved to /workspace/inbox/...]`.
- **Read it back.** Send `!bash cat "<that path>"`. The reply holds the file's content.
- **Receive one.** Send `!bash echo hi > /workspace/agent/r.txt`, then `!tool send_file {"path":"/workspace/agent/r.txt","to":"alice"}`. Run `node $V user alice wait --room $DM --from $BOT --after <id> --attachment`, then `download` with that event id.
- **Proof.** Compare the downloaded file with what was sent. `download` also reports whether the upload was `encrypted`.

## Gotchas

- Never search the container for a string that is also in your message: the message itself is stored under `/workspace`, so the search always finds it. The journey splits the string in the command.
- In a group, a file without a mention in its caption is ignored, like any other message.
- `to` is the agent's local name for a destination. List them with `node $V db "SELECT local_name, target_id FROM agent_destinations"`.
