# Usage

MCP tools return Markdown by default (`format: "json"` for JSON plus `structuredContent`). HTTP `/v1/*` routes return JSON unless `format=document` (Markdown) or `format=ndjson` is passed.

## Refs and ranges

Discord jump URLs (`https://discord.com/channels/<server>/<channel>[/<message>]`) work wherever a ref is accepted:

```
discord:guild:<id> | discord:channel:<id> | discord:forum:<id> | discord:thread:<id>
discord:message:<channel>:<message>
discord:attachment:<channel>:<message>:<attachment>
discord:embed-media:<channel>:<message>:<idx>:<image|thumbnail|video>
discord:link-media:<channel>:<message>:<idx>
```

`range` accepts `<start>..<end>` in one channel or thread (two refs/URLs, or bare IDs with `channel_id`), a single message, or a channel, thread, or server (`include_threads`, `after`, `before`, `limit`).

## MCP (`POST /mcp`)

- **`list`**: servers, or channels and threads in `guild_id` with topics, tags, and counts.
- **`open`**: channel, thread, message (with context, replies, and inline media), attachment, embed media, or linked media. Returns images as MCP `image`, audio as MCP `audio`, and video as a binary MCP `resource` up to 12 MB (larger files return a `resource_link` and Range-capable download URL). Supports `before`/`after`/`around`, `limit`, `include_edits: true`, `representation` (`"default"`, `"image"` up to 8 with link previews, `"audio"`, `"video"`, `"text"` none), `images`, and `image_cursor`.
- **`search`**: search one (`guild_id`) or all servers; `sort` is `"relevance"` (default with text), `"newest"` (default filter-only), or `"oldest"`.
- **`range`**: resolve a range spec into chronological messages.
- **`connections`**: replies, forwards, jump-URL citations, spawned threads, and shared-URL siblings (or topic refs, threads, and citations for a channel).
- **`changes`**: consent and server-state changes since sequence `after` (use `GET /v1/wire` for message events).

## Search operators

| operator | example | matches |
|----------|---------|---------|
| `from:`, `in:`, `mentions:` | `from:alice -in:random mentions:everyone` | author, channel/thread, mention |
| `has:` | `has:image`, `-has:link` | `image`, `video`, `audio`, `file`, `link`, `embed`, `poll`, `forward`, `sticker` |
| `before:`, `after:`, `during:` | `during:2026-12-27`, `after:2026-12` | `YYYY`, `YYYY-MM`, `YYYY-MM-DD`, ISO-8601, or snowflake |
| `pinned:` | `pinned:true` | pinned state |
| `"phrase"`, `-term`, `OR`, `prefix*` | `"grid notes" OR layout* -draft` | text, forwards, embeds, polls, attachment names/alt text |

Names resolve strictly inside channels and authors visible to the caller.

## HTTP, CLI, config, and library

- **HTTP** (`Authorization: Bearer <token>`): `/v1/servers`, `/v1/servers/:id/channels`, `/v1/channels/:id/messages`, `/v1/channels/:id/deleted` (managers), `/v1/search`, `GET|POST /v1/ranges`, `/v1/connections`, `/v1/changes`, `/v1/wire` (`discord-shape/v1` NDJSON/JSON), `/v1/attachments/:ch/:msg/:att` (`Range` supported). Public: `/healthz`, `/privacy`, `/signin`, OAuth 2.1 metadata, `/discord/interactions`.
- **CLI** (`bun run src/bot/cli.ts --help`): `setup`, `validate`, `register-commands`, `run`, `reconcile`, `invite`, `allow`, `servers`, `refusals`, `issue-key`, `revoke`, `forget`, `range`, `export`, `digest`.
- **`bot.toml`, library, and Nix**: see [`docs/bot.example.toml`](bot.example.toml); secrets use `*_env` or `*_file` (`client_secret_env` optional); key settings include `storage.path`, `server.listen` / `public_url` (`X-Forwarded-*` ignored), `gateway.reconcile_history_limit` (`200`), `guilds[].channels` / `categories`, optional `[observation_push]`, and `CX_IMAGE_BIN` for cached visual descriptions. `createDiscordPlugin` from `cx-discord/plugin` queries `discord.db` in-process (`readonly: true` skips writes). Flake exports `packages.<sys>.default` (`cx-discord`, bundling `bun` and `ffmpeg`) and `homeManagerModules.default` (`services.discord-bot`, where `package` takes the repo path).
