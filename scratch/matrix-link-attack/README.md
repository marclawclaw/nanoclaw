# Matrix stranger's-link attack

This check shows whether the bot sends its access token to a link in an attachment.

1. Check out `claude/project-thread-e19ubd` (`51530b20`), which has the `verify-nanoclaw` skill.
2. In that checkout, run `git apply` on `send-link.patch`. It adds the `user <who> send-link --room R (--url U | --fileUrl U)` command.
3. Run `node listener.mjs`. It logs each request on `127.0.0.1:18999` to `/tmp/leak.log`.
4. Launch the skill on the build you want to test. As `mallory`, create a room, invite the bot, then send links to the listener.

A safe build leaves `/tmp/leak.log` empty. `dev` at `0e696d94` passed on 2026-12-31.
