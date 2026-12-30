# Access

Readers sign in with Discord OAuth 2.1 (`identify` scope only via `<public_url>/signin/callback`; the Discord token is revoked immediately, access tokens expire in 12 hours with rotating refresh tokens) or send a bearer key from `/key`, `/signin`, or `cli.ts issue-key`. `/key` and `cli.ts revoke --user <id>` revoke all keys and OAuth grants for that user.

Every read checks live Discord permissions and re-checks before delivery (`403` on change). Reading messages or searching requires `VIEW_CHANNEL` and `READ_MESSAGE_HISTORY`; channels with `VIEW_CHANNEL` alone appear by name in lists and mentions without exposing history. Private threads require membership unless the reader holds `ADMINISTRATOR` or `MANAGE_THREADS`. Direct messages are not stored or served.

## Policies

Configured per `[[guilds]]` entry in `bot.toml`; unlisted servers are rejected unless allowlisted (`cli.ts allow` / `invite`) or `bot.default_guild_policy` is set.

| field                          | `shared` | `opt-out` | `open`  | `personal` |
|--------------------------------|----------|-----------|---------|------------|
| `member_mode`                  | `opt-in` | `opt-out` | `all`   | `all`      |
| `delete_policy`                | `erase`  | `hide`    | `hide`  | `hide`     |
| `require_manager_confirmation` | `true`   | `false`   | `false` | `false`    |
| `auto_confirm_channels`        | `false`  | `true`    | `true`  | `true`     |
| `include_bot_messages`         | `false`  | `true`    | `true`  | `true`     |
| `allow_admin_opt_out`          | `false`  | `true`    | `false` | `false`    |
| `live_read_through`            | `false`  | `false`   | `true`  | `true`     |

Any field can be overridden per server (`allow_admin_opt_out` gates manager `/opt-out user:@member` only when `member_mode = "all"`). Changing a server's `policy` pauses it and erases stored messages before applying the new mode.

On `shared` servers, nothing is stored until a manager (`ADMINISTRATOR` or `MANAGE_GUILD`) confirms channels from the notice, where managers can also set display rules (`names`, `size`, `reply`, `deletes`), pause access, or remove the bot. Hourly maintenance withdraws departed sharers and expires trials (`bot.trial_days`). Under any policy, `/opt-out` erases a member's stored messages and cached media for that server and blocks future storage and live read-through until `/opt-in`; managers can clear admin-set opt-outs, never a self-opt-out.

## Forwards, deletes, and storage

Forwards mirror Discord across every policy: stored, shown, searched, and erased with the forwarder's message, including outside forwards and same-guild forwards from channels the reader cannot view (without leaking hidden origin channel or ref). A forward is redacted only if its original author is a non-consenting or opted-out server member, or an unresolvable same-guild author.

`delete_policy` is `erase` (removes body and edits from disk), `hide` (omits from normal reads, retains for managers at `/v1/channels/:id/deleted`), or `mark` (`[deleted]` stub, retains for managers). Live edit history is available to channel readers via `include_edits: true`.

Erasure clears SQLite rows, search indexes, and cached files in `media-cache/` (orphans are swept at startup). `storage.retention_days` (default `60`) expires `shared` withdrawal logs and former-reader links; active opt-outs and message history do not expire.

## Slash commands

`/sharing`, `/opt-out [user]`, `/opt-in [user]`, `/key`, `/about` (all ephemeral).
