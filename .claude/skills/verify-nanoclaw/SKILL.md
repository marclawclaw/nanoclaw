---
name: verify-nanoclaw
description: Prove a NanoClaw change works the way a Matrix user would see it, by chatting with a disposable NanoClaw through a local Matrix homeserver with real encryption. Use after changing the Matrix channel, routing, sessions, delivery, approvals or the agent-runner, or before deploying a branch.
---

# Verify NanoClaw through Matrix

People use this NanoClaw by talking to a bot in Matrix rooms. This skill builds that whole path on one machine, throws it away afterwards, and never touches your install, matrix.org or a paid API:

```
Alice, Bob, Mallory        Synapse            NanoClaw host             agent container
(matrix-js-sdk, E2EE) <--> (local, sqlite) <--> (copy of the checkout) <--> (real agent-runner + Claude Code)
                                                                               |
                                                                        scripted model
```

Everything is the real code except two external systems: the Anthropic API is `scripts/scripted-model.mjs`, and the credential gateway is a stub registered through NanoClaw's own gateway seam (`scripts/gateway-preload.mjs`). The target's source is not modified.

All commands go through one helper. Set this once per shell:

```bash
V=.claude/skills/verify-nanoclaw/scripts/nc-verify.mjs   # or its absolute path
```

## Launch

The target must be a checkout of NanoClaw 2.4.0 or later with `/add-matrix` applied and dependencies installed (`pnpm install --frozen-lockfile`). The machine needs Linux, Node 22+, Python 3 with `venv`, `git`, `ps`, and a running Docker daemon you can use. The examples also use `jq`. On Fedora: `sudo dnf install python3 jq procps-ng`.

```bash
node $V launch                                  # the checkout this skill lives in
node $V launch --checkout /path/to/other/tree   # any other checkout, committed or not
```

It returns only when the bot has finished its first Matrix sync, and prints JSON with the run id and the evidence directory. It takes about 20 seconds, or 1 to 2 minutes the first time, when it installs Synapse into `~/.cache/nanoclaw-verify` and builds a slim agent image. A failed launch prints the failing component's log and cleans up after itself.

Launch copies the working tree, uncommitted edits included, so **edits made afterwards are not in the run**: launch again. To run the target's real image instead of the slim one, pass `--image <ref>`, for example the tag `./container/build.sh` prints.

Runs are isolated by install id, ports and data directory, so several can be up at once. Commands act on the newest run; select another with `NC_VERIFY_RUN=<id>`.

## Doctor

```bash
node $V doctor
```

Read-only. Run it first whenever something looks off. It checks that every process is alive and is the one this run started, that the bot has synced with encryption on, and that the source checkout has not changed since launch. Exit code 0 means the run is worth driving.

## Drive

**Scripted journeys**, the quickest proof. Each prints PASS, or FAIL with what the user saw:

```bash
node $V journey all
node $V journey encrypted-group restart     # just these
```

**By hand**, for anything a journey does not cover. Read the matching file in [features/](features/README.md) first. The humans are `alice` (owner once `init-agent` has run), `bob` and `mallory` (strangers); the bot is `@andy:verify.local`.

```bash
node $V init-agent                                             # the product's own first-agent script
ROOM=$(node $V user alice accept --from @andy:verify.local | jq -r .room)
SENT=$(node $V user alice send --room "$ROOM" --text '!say hello there' | jq -r .id)
node $V user alice wait --room "$ROOM" --from @andy:verify.local --after "$SENT" --match hello
```

| `user <who> ...` | Does |
|---|---|
| `create-room [--name N] [--dm] [--encrypted] [--invite ID]` | Create a room |
| `accept [--from ID]`, `invite --room R --who ID`, `wait-joined --room R --who ID` | Membership |
| `send --room R --text T [--mention ID] [--replyTo EVENT]` | Send a message |
| `send-file --room R --path P [--text CAPTION] [--mention ID]`, `download --room R --event E --out P` | Attachments, encrypted when the room is |
| `react --room R --event E --emoji 👍` | React |
| `wait [--room R] [--from ID] [--after EVENT] [--match REGEX] [--timeout S]` | Block until a message arrives, else fail |
| `wait-silent --from ID --after EVENT [--room R] [--seconds S]` | Fail if a message does arrive |
| `rooms`, `timeline [--room R]` | What this user sees now |
| `wire --room R --event E` | The event as the homeserver stores it |

The message text tells the scripted model what to do, so replies are predictable:

| Message | Agent |
|---|---|
| `!say TEXT` | replies TEXT |
| `!tool NAME JSON` | calls that NanoClaw MCP tool, then replies with the result |
| `!bash COMMAND` | runs COMMAND in the agent container, then replies with the output |
| `!history` | replies with every chat message in its context |
| `!slow SECONDS TEXT` | waits, then replies TEXT |
| anything else | replies `echo: ...` |

Operator side: `node $V ncl <args>` is the target's admin CLI, and `node $V restart-host [--hard]` restarts the host (`--hard` is `kill -9`).

## Evidence

```bash
node $V evidence <label>     # `journey` does this for you
```

Evidence lives in `/tmp/nanoclaw-verify-evidence/<run id>/` (move it with `NC_VERIFY_EVIDENCE`) and survives cleanup:

- `matrix-transcript.jsonl`: every event each human saw, with `encrypted` and `undecryptable` flags
- `model-requests.jsonl`: what the agent sent to the model
- `journeys.jsonl`: journey results, with the commit they ran against
- `<label>/`: host log, central DB tables, every session's `messages_in` and `messages_out`

What counts as proof:

- **Act as a user.** Send through a Matrix client. Rows written into a session DB, or a call to an adapter method, prove nothing here. `ncl` is allowed only for what an operator does.
- **Show the action and the result:** the event id that was sent, and the reply `wait --after` returned for it.
- **Check which room the reply landed in.** A reply in the wrong room still satisfies a `wait` that has no `--room`.
- **For encryption, check the wire.** `wire` must say `m.room.encrypted`, and the reader must report `undecryptable: false`. Either alone is not enough.
- **For side effects, look twice:** `node $V db "<sql>"` or `node $V session-db <inbound|outbound> "<sql>"` next to what the user saw.
- **A FAIL is a result.** Report it. Never loosen a journey to make it pass.

## Cleanup

```bash
node $V down
```

Stops the processes this run started (matched by pid and start time, never by name), removes containers and images carrying its install id, and deletes its directory. It fails loudly if anything is left. Evidence, the Synapse install and the slim image are kept. Always run it, also after a failed attempt.

## Helpers

| File in `scripts/` | Role |
|---|---|
| `nc-verify.mjs` | The only entry point; `node $V` alone lists the commands |
| `journeys.mjs` | The scripted journeys; add new ones here, next to a feature file |
| `matrix-users.mjs`, `scripted-model.mjs`, `gateway-preload.mjs`, `agent.Dockerfile` | Started by `launch`, not by you |

## What a green run does not prove

- **OneCLI**, its credential injection and its approval cards: the gateway is a stub.
- **Model behaviour** and the OpenCode provider: only the Claude provider runs, against scripted replies.
- **The production image**, unless `--image` is given. The slim one has no Chromium, `agent-browser` or OpenCode.
- **matrix.org**: no federation, no rate limits, no other users' clients. The humans use the same `matrix-js-sdk` as the bot, so a bug shared by both sides can hide. Element's own screens are not driven.
- **Upgrades**: every run starts from an empty database and a new bot device. An existing crypto store or `data/v2.db` is not exercised.
- **SELinux hosts.** Proven on Ubuntu containers only; on enforcing Fedora, check first that the agent container can read its mounts.

When the app changes, keep the feature map honest with `/pstack:maintain-verification-skill`.
