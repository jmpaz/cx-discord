# cx-discord

`cx-discord` serves Discord servers as readable context over MCP, HTTP, CLI, and as a [cx-runtime](https://fjpaz.net/context-runtime) plugin.

It syncs allowed servers into local SQLite and checks live Discord channel permissions and per-server policies on every read.

## Setup

Requires Bun 1.3+ (no npm dependencies; optional `ffmpeg` for image transcoding; Nix flake included). Enable **Server Members Intent** and **Message Content Intent** on your Discord bot.

```bash
bun run src/bot/cli.ts setup --app-id <app-id> \
  --guild <server-id>:shared:"Workshop" --public-url https://bot.example.org

export DISCORD_BOT_TOKEN="..."
export DISCORD_PUBLIC_KEY="..."
export DISCORD_CLIENT_SECRET="..." # optional, for OAuth and /signin

bun run src/bot/cli.ts register-commands --config bot.toml
bun run src/bot/cli.ts run --config bot.toml
```

Invite the bot using the URL printed by `setup`, then set Discord's Interactions Endpoint URL to `https://bot.example.org/discord/interactions` and OAuth2 Redirect to `https://bot.example.org/signin/callback`.

Connect MCP clients to `https://bot.example.org/mcp` (OAuth 2.1 or a key from `/key`, `/signin`, or `cli.ts issue-key`), HTTP clients to `/v1/*`, or import `createDiscordPlugin` from `cx-discord/plugin`.

## Tools

`POST /mcp` exposes six read-only tools returning Markdown by default (`format: "json"` for JSON):

| tool          | purpose |
|---------------|---------|
| `list`        | list accessible servers, channels, and threads |
| `open`        | read a channel, thread, message, attachment, or linked image |
| `search`      | search messages and forwards with Discord operators and filters |
| `range`       | resolve a `url..url`, `id..id`, channel, or server range |
| `connections` | list replies, forwards, jump-URL citations, threads, and shared URLs |
| `changes`     | list sharing, pause, and withdrawal events since a sequence number |

`open` attaches inline images, audio, and video (up to 12 MB; larger files return a `resource_link` and download URL) and refreshes expiring Discord CDN links on demand.

```bash
# search over HTTP with Discord operators
curl -H "Authorization: Bearer $DISCORD_API_KEY" \
  --get --data-urlencode 'q=from:alice in:design has:image during:2026-12-27' \
  "https://bot.example.org/v1/search"

# resolve a message range from the CLI (--user checks live permissions)
bun run src/bot/cli.ts range --config bot.toml --user <user-id> \
  "discord:message:<channel-id>:<start-id>..<end-id>"
```

## Policies

Each `[[guilds]]` entry in `bot.toml` picks a policy:

| policy     | default behavior |
|------------|------------------|
| `shared`   | manager confirms channels via notice; per-member opt-in; deletes erase |
| `opt-out`  | auto-confirms channels; included until `/opt-out`; deletes hide |
| `open`     | auto-confirms channels; all members; live read-through; deletes hide |
| `personal` | same as `open`, declared explicitly for a single-owner server |

Under any policy, `/opt-out` erases a member's stored messages in that server until `/opt-in`.

## Docs

- [`docs/usage.md`](docs/usage.md): refs, MCP tools, search operators, HTTP API, CLI, and `bot.toml`
- [`docs/access.md`](docs/access.md): policies, live permissions, sharing, forwards, deletes, auth, and slash commands
