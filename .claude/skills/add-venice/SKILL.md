---
name: add-venice
description: Run NanoClaw agents on Venice (venice.ai) chat models through the OpenCode provider, with the API key held by the credential gateway. Use when the user wants Venice, or a private or uncensored hosted model, as the agent's model.
---

# Add Venice

Points the [OpenCode provider](../add-opencode/SKILL.md) at Venice's native
backend. OpenCode's catalog already describes Venice's models, so the agent gets
each model's real context window (which automatic compaction needs), image input
where the model has it, and reasoning effort. Setting Venice up as a generic
OpenAI-compatible endpoint works for chat but supplies none of those.

This skill covers chat models. Venice's speech, image and video APIs are outside
its scope.

**One backend per install.** OpenCode's backend is an install-wide setting. If
other groups already run OpenCode on another backend, this moves them to Venice
too. Groups on Claude, Codex or another provider are unaffected.

## 1. Install the OpenCode provider

```bash
test -f scripts/opencode-vault.ts && echo installed || echo missing
```

If it is missing, follow the **Install** section of
[`/add-opencode`](../add-opencode/SKILL.md), through building the image. Stop
before its "Authenticate and select a group" section: step 3 below replaces it.

## 2. Copy the setup script

From the project root:

```bash
cp .claude/skills/add-venice/venice-auth.ts scripts/venice-auth.ts
cp .claude/skills/add-venice/venice-auth.test.ts scripts/venice-auth.test.ts
pnpm run build
pnpm exec vitest run scripts/venice-auth.test.ts
```

The test runs the script against the installed OpenCode provider. It must pass
before you continue; a failure means OpenCode has changed and this skill needs
updating.

## 3. Connect Venice

Tell the user to create a key at <https://venice.ai/settings/api>, with type
**Inference Only**. The account needs a spendable balance.

The next command asks for the key, so the user runs it themselves in a separate
terminal, from the project root. Never ask for the key in chat.

```bash
pnpm exec tsx scripts/venice-auth.ts
```

It reads Venice's live model list, offers the models that can call tools, stores the key in the selected
credential gateway for `api.venice.ai` only, and writes the OpenCode defaults to
`.env`. The key itself is not written to `.env`.

Help the user choose. Venice serves two kinds of model, and the difference
matters for a personal assistant:

- **Private**: Venice says prompts are not kept after the request.
- **Anonymised**: an outside company runs the model. Venice hides who is asking,
  but that company sees the prompt. Expect this for Claude, GPT and Gemini.

The picker shows `private` or `anonymized` beside each model, and typing either
word filters by it.

Models named `e2ee-…` run in a hardware-isolated enclave, but OpenCode does not
encrypt prompts for them, so do not describe the chat as end-to-end encrypted.

## 4. Switch a group over

Restart the host so it loads the new backend, then pick a group:

```bash
bash setup/lib/restart.sh
ncl groups list
ncl groups config get --id <group-id>
```

To carry the group's memory over from another provider, read `/migrate-memory`
first. If the group has its own `model` set, it must be a `venice/` model; the
second command below sets one. Otherwise leave that command out and the group
uses the default from step 3.

```bash
ncl groups config update --id <group-id> --provider opencode
ncl groups config update --id <group-id> --model venice/<model-id>
ncl groups restart --id <group-id>
```

Send the agent a message that needs a tool, such as "run `date` and tell me the
result", then a follow-up that depends on the first answer. Together they check
the key, tool calling and session continuation.

## Change the model or key

Run `pnpm exec tsx scripts/venice-auth.ts` again and leave the key blank to keep
it. `--list` prints Venice's current models, with privacy and context window,
without changing anything or needing a key. Restart the
host and the affected groups afterwards.

## Troubleshooting

- **401**: the key is wrong or expired, or the model needs a Venice Pro account.
  Rerun step 3. On OneCLI, also check that the group's agent was granted the
  `OpenCode venice` secret.
- **402**: the account has no balance, or the key reached its own spending cap.
  Both are set at <https://venice.ai/settings/api>.
- **429**: Venice's rate limit for the account.
- **"Model not found"**: the group still names another backend's model. Set a
  `venice/` model as in step 4.
- **A model newer than the agent image**: OpenCode's built-in catalog does not
  describe it, so setup saves its context window and input types to `.env` as
  `OPENCODE_MODEL_*`. Those settings are install-wide and also reach groups with
  their own `model`. Give such a group the same model, or update OpenCode with
  `/add-opencode` and rerun setup, which clears them.
- **"Could not read Venice's live model list"**: the host cannot reach
  `api.venice.ai`. Setup falls back to the list inside the agent image, which may
  be out of date and shows no privacy label.

To remove Venice, follow [REMOVE.md](REMOVE.md).
