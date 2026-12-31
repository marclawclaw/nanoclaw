# NanoClaw verification map

The maintained source for what a Matrix user can do with NanoClaw and how to prove it. Read this index, then the file for the feature you changed.

## Baseline preconditions

- `node $V launch` succeeded and `node $V doctor` exits 0 (`$V` is set in [SKILL.md](../SKILL.md)).
- Every run starts empty: no agent, no rooms. `init-agent` makes Alice the owner of agent `Andy` and has the bot invite her to a direct message. Journeys do this themselves when needed.
- Never drive an instance this skill did not start.

## Driving conventions

- Give each step fresh text, and pass the sent event's id to `wait --after`. An old reply otherwise satisfies the wait.
- In rooms with more than two members, address the bot with `--mention @andy:verify.local`.
- Shell variables used below: `BOT=@andy:verify.local`; `DM` is the room Alice accepted after `init-agent`; `ROOM` is the room under test.

## Proof and skip reporting

- Name the journey or sub-feature id, the commit from `run.json`, and the evidence directory.
- Report an unreachable path with the command tried and what was missing. Do not count one entry point as proof of another.

## Feature entry contract

Each file has an H1, one paragraph, then exactly four H2s: `Sub-features`, `How to get to it (user POV)`, `Driving it with nc-verify`, `Gotchas`.

## Features

- [Direct messages](direct-messages.md): first contact, conversation memory, encrypted DMs. Journeys `first-contact`, `encrypted-dm-second`, `encrypted-dm-only`.
- [Group rooms](group-rooms.md): connecting a room, mentions, encryption with several members. Journey `encrypted-group`.
- [Strangers and approvals](strangers-and-approvals.md): who may talk to the agent, and the owner's approval cards. Journeys `strangers`, `approve-by-reaction`.
- [Files](files.md): attachments both ways. Journeys `files-in`, `files-out`.
- [Restart](restart.md): nothing is lost when the host dies. Journey `restart`.

## Known failures

These are product gaps, not harness faults. Delete a row when its journey passes.

| Journey | Failing on | What the user sees |
|---|---|---|
| `files-out` | fork `dev` at `25557403` (2026-12-31) | A file the agent sends to an encrypted room is uploaded unencrypted |

All other journeys pass there. On the build before it, `02e46531`, these four also failed, which shows what the journeys catch: `encrypted-dm-second` and `encrypted-dm-only` (replies left the encrypted room), `approve-by-reaction` (reactions ignored) and `files-in` (encrypted files never reached the agent).
