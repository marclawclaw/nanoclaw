# A shared OneCLI on another machine, over port 443

Use this when NanoClaw should use a OneCLI that already runs on another machine
behind an HTTPS web server, and only port 443 of that machine is reachable.
NanoClaw then holds no key that manages OneCLI: it holds one OneCLI machine
identity per vault it uses.

## How it works

- Agents use a small proxy, the relay, that runs inside the NanoClaw host
  process. A call to a host that one of the group's services covers goes to
  OneCLI as `https://<onecli>/gw/r/<host>/<path>`, and OneCLI adds the key.
  Everything else goes straight to where it was going and needs no OneCLI.
- A container holds a password that is good only at the relay. The OneCLI
  session token stays in the host process, so a session that ends is replaced
  while the agent works.
- A machine identity belongs to one vault. It can read the names of that vault's
  services and start and change its own sessions. It cannot read or change a
  key, reach another vault, or answer an approval.
- When OneCLI stops answering for about 15 seconds, refuses the identity, or the
  identity is paused, the chat is told once, running agents stop, and the
  message waits. It is answered within about a minute of OneCLI coming back.

## On the OneCLI machine

1. OneCLI 3.5 or later, with a web server that passes `/v1/`, `/v2/` and `/gw/`
   on as OneCLI's self-hosting guide shows. Caddy works as it is there. With
   nginx also set `proxy_read_timeout 1h;` for `/gw/`: a held approval waits up
   to three minutes and a model reply can take longer.
2. One vault for each set of groups that may share services. Put the Claude key in
   every vault whose groups run Claude. Name the services as they were named
   before: grants are carried over by exact name.
3. In each vault, make a machine identity and an auth key for it. The key is
   shown once. It has no end, and stops after 90 days without use.
4. Services on private addresses (a media server at home) must be listed in
   `GATEWAY_ALLOW_PRIVATE_DESTINATIONS` in OneCLI's `.env`, and must answer over
   https: OneCLI adds a key to an `https://` call only on this path.

## Move this install

Stop NanoClaw's service, then its agent containers, so nothing keeps the old
settings:

```bash
source setup/lib/install-slug.sh && systemctl --user stop "$(systemd_unit)"
docker ps -q --filter "label=nanoclaw-install=$(_nanoclaw_install_slug)" | xargs -r docker stop
```

Put the auth keys in a file, one per line, the main vault's first. Check, then
move. `--group` puts a group on another vault, by its identity's name:

```bash
(umask 077 && nano /tmp/onecli-keys)
pnpm exec tsx .claude/skills/add-onecli/scripts/connect-shared.ts connect --url https://onecli.example.com --group Media=media-identity --dry-run < /tmp/onecli-keys
pnpm exec tsx .claude/skills/add-onecli/scripts/connect-shared.ts connect --url https://onecli.example.com --group Media=media-identity < /tmp/onecli-keys
rm /tmp/onecli-keys
bash setup/lib/restart.sh
```

The report lists each group's services and, under `missing`, those with no
service of the same name in the new vault. `withoutModelKey` names a vault
without a model key. Groups, chats and memory are not touched.

Give a group another service of its vault later with `grant.ts add <service>
--group <group-id>`; a running agent can use it after about 15 seconds. Keys and
their Allow, Ask and Never levels are changed in the OneCLI dashboard.

## Go back

Stop the service and containers as above, then:

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/connect-shared.ts rollback
bash setup/lib/restart.sh
```

`data/onecli/before-shared.json` keeps the old settings for this, with the old
OneCLI key. Once you will not go back, delete it with `connect-shared.ts finish`,
and revoke the old key.

## Approvals

A service set to Ask holds the call until a person answers in the OneCLI
dashboard. To answer with a card in chat instead, make an API key with only
Approve, add it to the file as its own line, and pass `--approvals-in-chat`.
Know what that key reaches first: it can see and answer held calls in every
vault its owner can use, including those of other installs, though NanoClaw
answers only its own. It cannot read keys or services, or change anything else.
A key that can do more is refused.

## Settings

| `.env` | Meaning |
|---|---|
| `ONECLI_IDENTITY_KEYS` | the auth keys, one per vault, comma-separated |
| `ONECLI_GATEWAY_URL` | the gateway behind the web server; turns the relay on |
| `ONECLI_APPROVE_KEY` | optional key with only Approve |
| `ONECLI_RELAY_ADDRESS` | where the relay listens; default the Docker bridge (`docker0`) |
| `ONECLI_RELAY_PORT` | default 10257 |
| `ONECLI_RELAY_PRIVATE_HOSTS` | private hosts, addresses or ranges agents may reach directly, without a key |

A host firewall must let containers reach the relay's port on the Docker
bridge. If the OneCLI address has a certificate from a private authority, set
`NODE_EXTRA_CA_CERTS` for NanoClaw's service and for the commands above.

## Limits

- Codex groups do not work with machine identities: their login stand-in can be
  read only with a managing key. The chat says so.
- Plain `http://` calls, WebSockets and HTTP/2-only clients (gRPC) get no key.
  To a host without a service they work as before.
- OneCLI drops cookies from answers on this path.
- Egress lockdown is not supported with the relay, and the agent does not start.
