# Remove OneCLI gateway

Use NanoClaw's journal-derived skill removal first. Then end only the OneCLI agent sessions this NanoClaw install started (their ids are in `data/onecli/sessions.json`), before removing `ONECLI_URL`, `ONECLI_API_KEY` and `ONECLI_VAULT_ID` from `.env`:

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts sessions end <session-id> --yes
```

Then revoke the key setup made (`NanoClaw (<host> …)`) in the OneCLI dashboard under Settings > API keys.

An install that uses a shared OneCLI (`ONECLI_IDENTITY_KEYS` in `.env`) has no such key. Its machine identities' sessions end when a person deletes the identities in the OneCLI dashboard. Remove every `ONECLI_` line from `.env`, and `data/onecli/before-shared.json` if it is there.

If setup added a local gateway address to `NO_PROXY`, review that entry in `.env` and remove it only if no remaining service needs the bypass.

Do not remove the shared OneCLI application, vault, or credentials unless the operator asks for that separately. Select another installed gateway before restarting NanoClaw.
