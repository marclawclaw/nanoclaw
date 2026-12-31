# Remove Venice

Every step is safe to repeat. The OpenCode provider stays installed.

## 1. Move the groups off Venice

For each group on `opencode` (`ncl groups list`, then
`ncl groups config get --id <group-id>`), choose one:

- **Another provider**: `ncl groups config update --id <group-id> --provider claude`
- **Another OpenCode backend**: run
  `pnpm exec tsx setup/index.ts --step provider-auth opencode`, which replaces
  the backend and model. In step 3, delete only the `OPENCODE_MODEL_*` lines.

If the group has a `venice/` model set, replace it with one the new provider or
backend accepts.

## 2. Delete the copied files

```bash
rm -f scripts/venice-auth.ts scripts/venice-auth.test.ts
```

## 3. Remove the settings

Delete these lines from `.env` if present: `OPENCODE_MODEL_CONTEXT_LIMIT`,
`OPENCODE_MODEL_OUTPUT_LIMIT` and `OPENCODE_MODEL_INPUT_MODALITIES`. If it still
has `OPENCODE_PROVIDER=venice`, also delete `OPENCODE_PROVIDER`,
`OPENCODE_BASE_URL`, `OPENCODE_MODEL` and `OPENCODE_SMALL_MODEL`. If `DEFAULT_AGENT_PROVIDER=opencode` is set and no
OpenCode backend remains, change it to an installed provider.

## 4. Restart

```bash
bash setup/lib/restart.sh
ncl groups restart --id <group-id>
```

## 5. Delete the key

The key stays in the credential gateway until the user deletes it. Ask first,
then have them remove the `OpenCode venice` entry there and revoke the key at
<https://venice.ai/settings/api>.
