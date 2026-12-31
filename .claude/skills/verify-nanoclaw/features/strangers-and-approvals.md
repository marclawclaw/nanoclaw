# Strangers and approvals

Only people the owner lets in can use the agent. When someone new writes, or the agent wants to change its own setup, the owner gets a card in their DM and decides there.

## Sub-features

- `stranger-blocked`: an unknown person's message does not reach the agent, and they get no reply.
- `stranger-card`: the owner is asked about that person, privately.
- `approve-by-reaction`: the owner reacts to a card and the request goes ahead.

## How to get to it (user POV)

- Someone unknown mentions the bot in a connected room, or opens a DM with it.
- Ask the agent for something that needs approval, such as adding an MCP server.

## Driving it with nc-verify

Preconditions:

- `init-agent` has run. For strangers, a connected room that Mallory has joined, as in [group rooms](group-rooms.md).

- **All of it.** Run `node $V journey strangers approve-by-reaction`.
- **Stranger.** Run `node $V user mallory send --room $ROOM --mention $BOT --text '!say leaked'`. Alice's DM gets a card containing `"Mallory" wants to talk to your agent`. `node $V user mallory wait-silent --from $BOT --after <id>` succeeds.
- **Request.** In the DM, Alice sends `!tool add_mcp_server {"name":"probe","command":"true","args":[]}`. A card arrives ending `Options: Approve, Reject, Reject with reason…`.
- **Approve.** Run `node $V user alice react --room $DM --event <card id> --emoji 👍`. Then `node $V db "SELECT mcp_servers FROM container_configs"` contains `probe`.
- **Proof.** Before the reaction, `node $V db "SELECT action, status FROM pending_approvals"` shows the request as pending. Afterwards it is no longer pending.

## Gotchas

- Matrix has no buttons. The card is plain text, and replying `Approve` is just another message to the agent.
- `ncl approvals` can only list and show requests. If reactions do not work, nobody can approve anything on Matrix.
- Each unknown person produces one card. Mallory's second message in the same room does not send another.
