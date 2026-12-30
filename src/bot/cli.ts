#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { Perm } from "../permissions.ts";
import { parseSnowflake, type Snowflake } from "../snowflake.ts";
import { DiscordStore } from "../store.ts";
import { PrivacyReader } from "../api/reading.ts";
import { BotConsentController } from "./consent.ts";
import { ControlStore } from "./control-store.ts";
import { buildProvenance } from "./digest.ts";
import { DiscordRestClient } from "./discord-rest.ts";
import { DiscordGatewayClient } from "./gateway.ts";
import {
	loadManifestFile,
	parseManifestToml,
	renderManifestToml,
	type DeletePolicy,
	type GuildPolicyMode,
	type SetupManifestInput,
} from "./manifest.ts";
import { SLASH_COMMANDS } from "./notice.ts";
import { startBotRuntime } from "./runtime.ts";

const INVITE_PERMISSIONS = Perm.VIEW_CHANNEL | Perm.SEND_MESSAGES | Perm.READ_MESSAGE_HISTORY;

export function buildInviteUrl(applicationId: Snowflake, guildId?: Snowflake): string {
	const u = new URL("https://discord.com/oauth2/authorize");
	u.searchParams.set("client_id", applicationId);
	u.searchParams.set("scope", "bot applications.commands");
	u.searchParams.set("permissions", INVITE_PERMISSIONS.toString());
	if (guildId) {
		u.searchParams.set("guild_id", guildId);
		u.searchParams.set("disable_guild_select", "true");
	}
	return u.toString();
}

interface ParsedCli {
	command: string;
	positionals: string[];
	flags: Map<string, string[]>;
}

function parseArgs(argv: string[]): ParsedCli {
	const command = argv[0] ?? "help";
	const positionals: string[] = [];
	const flags = new Map<string, string[]>();
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			if (eq !== -1) {
				const k = arg.slice(2, eq);
				const v = arg.slice(eq + 1);
				flags.set(k, [...(flags.get(k) ?? []), v]);
			} else {
				const k = arg.slice(2);
				const next = argv[i + 1];
				if (next && !next.startsWith("--")) {
					flags.set(k, [...(flags.get(k) ?? []), next]);
					i++;
				} else {
					flags.set(k, [...(flags.get(k) ?? []), "true"]);
				}
			}
		} else {
			positionals.push(arg);
		}
	}
	return { command, positionals, flags };
}

function flagOne(cli: ParsedCli, name: string, fallback?: string): string | undefined {
	return cli.flags.get(name)?.at(-1) ?? fallback;
}

function flagAll(cli: ParsedCli, name: string): string[] {
	return cli.flags.get(name) ?? [];
}

function flagBool(cli: ParsedCli, name: string): boolean {
	return cli.flags.has(name) && flagOne(cli, name) !== "false";
}

function parseGuildFlag(raw: string): { id: Snowflake; policy: GuildPolicyMode; name?: string } {
	const [idRaw, policyRaw = "shared", ...nameParts] = raw.split(":");
	if (!idRaw) throw new Error(`Invalid --guild value: ${raw}`);
	parseSnowflake(idRaw, "guild id");
	if (policyRaw !== "shared" && policyRaw !== "personal" && policyRaw !== "open" && policyRaw !== "opt-out") {
		throw new Error(`Invalid guild policy "${policyRaw}"; expected "shared", "personal", "open", or "opt-out"`);
	}
	const name = nameParts.join(":").trim() || undefined;
	return { id: idRaw, policy: policyRaw, name };
}

export async function runSetupCommand(cli: ParsedCli): Promise<{ outPath: string; toml: string; inviteUrls: string[] }> {
	const outPath = flagOne(cli, "out") ?? flagOne(cli, "config") ?? "bot.toml";
	let appId = flagOne(cli, "app-id");
	let listen = flagOne(cli, "listen", "127.0.0.1:8787")!;
	let publicUrl = flagOne(cli, "public-url", `http://${listen}`)!;
	let storagePath = flagOne(cli, "storage", "./data/discord.db")!;
	let contact = flagOne(cli, "contact");
	let sourceUrl = flagOne(cli, "source-url");
	const deletePolicyRaw = flagOne(cli, "delete-policy");
	if (deletePolicyRaw && deletePolicyRaw !== "hide" && deletePolicyRaw !== "mark" && deletePolicyRaw !== "erase") {
		throw new Error(`Invalid --delete-policy "${deletePolicyRaw}"; expected "hide", "mark", or "erase"`);
	}
	const deletePolicy = deletePolicyRaw as DeletePolicy | undefined;
	const guilds = flagAll(cli, "guild").map((raw) => ({ ...parseGuildFlag(raw), ...(deletePolicy ? { deletePolicy } : {}) }));

	if (!appId && process.stdin.isTTY) {
		const rl = readline.createInterface({ input, output });
		try {
			appId = (await rl.question("Discord Application ID (snowflake): ")).trim();
			const guildId = (await rl.question("First Server ID (snowflake): ")).trim();
			const policyInput = ((await rl.question("Server policy [shared/opt-out/open/personal] (default shared): ")).trim() || "shared") as GuildPolicyMode;
			const guildName = (await rl.question("Server label (optional): ")).trim() || undefined;
			if (guildId) guilds.push({ id: guildId, policy: policyInput, ...(deletePolicy ? { deletePolicy } : {}), name: guildName });
			listen = (await rl.question(`Listen address [${listen}]: `)).trim() || listen;
			publicUrl = (await rl.question(`Public URL [${publicUrl}]: `)).trim() || publicUrl;
			storagePath = (await rl.question(`SQLite store path [${storagePath}]: `)).trim() || storagePath;
			contact = (await rl.question("Operator contact (optional): ")).trim() || undefined;
		} finally {
			rl.close();
		}
	}

	if (!appId) {
		throw new Error("Provide --app-id <snowflake> (or run interactively in a TTY)");
	}
	parseSnowflake(appId, "application_id");

	const setupInput: SetupManifestInput = {
		applicationId: appId,
		listen,
		publicUrl,
		storagePath,
		contact,
		sourceUrl,
		guilds,
	};
	const toml = renderManifestToml(setupInput);
	// Validate generated TOML through the exact same parser before writing.
	parseManifestToml(toml, { requireSecrets: false });

	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, toml, "utf8");
	const inviteUrls = guilds.length ? guilds.map((g) => buildInviteUrl(appId!, g.id)) : [buildInviteUrl(appId)];
	return { outPath, toml, inviteUrls };
}

function usage(): string {
	return `cx-discord — Discord store, consent bot, HTTP API, hosted MCP, and cx-runtime plugin

Commands:
  setup [--out bot.toml] [--app-id ID] [--guild ID:shared|opt-out|open|personal[:Name]] [--delete-policy hide|mark|erase] [--listen HOST:PORT] [--public-url URL]
      Generate a plain bot.toml config file (no Nix required).
  validate --config bot.toml [--no-secrets]
      Validate a bot.toml manifest.
  run --config bot.toml
      Run the HTTP API, /mcp, Discord interactions, and Gateway.
  register-commands --config bot.toml
      Register global /sharing, /opt-out, /opt-in, /key, and /about slash commands with Discord.
  reconcile --config bot.toml [--guild ID]
      Backfill confirmed channels into the local SQLite store.
  invite --config bot.toml --guild ID
      Allowlist a server and print its Discord invite link.
  allow|disallow --config bot.toml --guild ID
      Add or remove a server from the dynamic allowlist.
  servers --config bot.toml
      List tracked servers, policies, confirmed channels, sharing counts, and active sync refusals.
  refusals --config bot.toml [--guild ID]
      Show active (unresolved) sync/backfill refusals; never silently dropped.
  retry-refusals --config bot.toml [--guild ID]
      Re-run reconcile for servers/channels with active sync refusals once scopes agree.
  keys --config bot.toml
      List issued API keys (hashed IDs only).
  issue-key --config bot.toml --user ID [--guild ID] [--label NAME]
      Mint a Bearer API key for a Discord user ID.
  revoke --config bot.toml --user ID
      Revoke all API keys and OAuth grants for a Discord user ID.
  forget --config bot.toml --user ID
      Erase a user's messages, sharing records, and keys from disk (zero bytes).
  opt-out --config bot.toml --guild ID --user ID [--by MANAGER_ID]
      Opt a member out of a server and erase their stored messages (zero bytes).
  opt-in --config bot.toml --guild ID --user ID [--by ACTOR_ID]
      Clear an opt-out (admins may clear admin-set opt-outs, never a member's own opt-out).
  range --config bot.toml --user ID <spec> [--threads] [--format markdown|json]
      Resolve a Discord url..url, id..id, channel, thread, or server range.
  export --config bot.toml --user ID <spec> [--threads] [--format json|yaml|markdown]
      Export a channel, thread, forum, or range directly from the store/REST.
  digest
      Print version, git commit, and SHA-256 source digest.
`;
}

export async function runCli(argv: string[]): Promise<number> {
	const cli = parseArgs(argv);
	const configPath = flagOne(cli, "config", "bot.toml")!;

	switch (cli.command) {
		case "help":
		case "--help":
		case "-h":
			console.log(usage());
			return 0;

		case "digest": {
			const prov = buildProvenance();
			console.log(JSON.stringify(prov, null, 2));
			return 0;
		}

		case "setup": {
			const res = await runSetupCommand(cli);
			console.log(`Wrote ${res.outPath}`);
			console.log("\nNext steps:");
			console.log("  1. Export DISCORD_BOT_TOKEN and DISCORD_PUBLIC_KEY (and DISCORD_CLIENT_SECRET for /signin + OAuth).");
			console.log(`  2. Invite the bot:\n     ${res.inviteUrls.join("\n     ")}`);
			console.log(`  3. Register slash commands: bun run src/bot/cli.ts register-commands --config ${res.outPath}`);
			console.log(`  4. Start the bot:          bun run src/bot/cli.ts run --config ${res.outPath}`);
			return 0;
		}

		case "validate": {
			const m = loadManifestFile(configPath, { requireSecrets: !flagBool(cli, "no-secrets") });
			console.log(`Valid ${m.schema} manifest (${m.guilds.length} guild${m.guilds.length === 1 ? "" : "s"}, storage=${m.storage.path})`);
			return 0;
		}

		case "run": {
			const m = loadManifestFile(configPath);
			const rt = await startBotRuntime(m);
			console.log(`cx-discord ${rt.provenance.version} (digest ${rt.provenance.digest}) listening on http://${rt.server.hostname}:${rt.server.port}`);
			const shutdown = () => {
				rt.stop();
				process.exit(0);
			};
			process.on("SIGINT", shutdown);
			process.on("SIGTERM", shutdown);
			await new Promise(() => {});
			return 0;
		}

		case "register-commands": {
			const m = loadManifestFile(configPath);
			const rest = new DiscordRestClient({
				apiBase: m.bot.discordApiBase,
				botToken: m.bot.botToken,
				applicationId: m.bot.applicationId,
			});
			await rest.registerGlobalCommands(SLASH_COMMANDS);
			console.log(`Registered ${SLASH_COMMANDS.length} global slash commands.`);
			return 0;
		}

		case "invite":
		case "allow":
		case "disallow": {
			const m = loadManifestFile(configPath, { requireSecrets: false });
			const gid = flagOne(cli, "guild");
			if (!gid) throw new Error("--guild <snowflake> is required");
			parseSnowflake(gid, "guild");
			const core = new DiscordStore(m.storage.path);
			try {
				const control = new ControlStore(core);
				if (cli.command === "disallow") {
					control.disallowGuild(gid);
					console.log(`Disallowed guild ${gid}`);
				} else {
					control.allowGuild(gid);
					console.log(`Allowed guild ${gid}`);
					if (cli.command === "invite") console.log(buildInviteUrl(m.bot.applicationId, gid));
				}
			} finally {
				core.close();
			}
			return 0;
		}

		case "servers": {
			const m = loadManifestFile(configPath, { requireSecrets: false });
			const core = new DiscordStore(m.storage.path);
			try {
				const control = new ControlStore(core);
				const list = control.allGuildControls().map((g) => ({
					id: g.guildId,
					name: g.name,
					policy: g.policy.mode,
					state: g.state,
					confirmed_channels: g.channels.size,
					sharers: control.sharersOf(g.guildId).size,
					active_refusals: control.activeSyncRefusals(g.guildId).length,
				}));
				console.log(JSON.stringify(list, null, 2));
			} finally {
				core.close();
			}
			return 0;
		}

		case "refusals": {
			const m = loadManifestFile(configPath, { requireSecrets: false });
			const core = new DiscordStore(m.storage.path);
			try {
				const control = new ControlStore(core);
				console.log(JSON.stringify(control.activeSyncRefusals(flagOne(cli, "guild")), null, 2));
			} finally {
				core.close();
			}
			return 0;
		}

		case "retry-refusals": {
			const m = loadManifestFile(configPath);
			const core = new DiscordStore(m.storage.path);
			try {
				const control = new ControlStore(core);
				const active = control.activeSyncRefusals(flagOne(cli, "guild"));
				const rest = new DiscordRestClient({
					apiBase: m.bot.discordApiBase,
					botToken: m.bot.botToken,
					applicationId: m.bot.applicationId,
				});
				const consent = new BotConsentController(m, control, rest, buildProvenance());
				const gw = new DiscordGatewayClient({ manifest: m, control, rest, consent });
				const byGuild = new Map<Snowflake, Snowflake[]>();
				for (const r of active) {
					if (r.channelId) byGuild.set(r.guildId, [...(byGuild.get(r.guildId) ?? []), r.channelId]);
					else if (!byGuild.has(r.guildId)) byGuild.set(r.guildId, []);
				}
				const results = [];
				for (const [gid, chIds] of byGuild) {
					results.push(await gw.reconcileGuild(gid, chIds.length ? { onlyChannels: chIds } : {}));
				}
				console.log(JSON.stringify({ retried: results, remaining_refusals: control.activeSyncRefusals(flagOne(cli, "guild")).length }, null, 2));
			} finally {
				core.close();
			}
			return 0;
		}

		case "keys": {
			const m = loadManifestFile(configPath, { requireSecrets: false });
			const core = new DiscordStore(m.storage.path);
			try {
				console.log(JSON.stringify(new ControlStore(core).listKeys(), null, 2));
			} finally {
				core.close();
			}
			return 0;
		}

		case "issue-key": {
			const m = loadManifestFile(configPath, { requireSecrets: false });
			const uid = flagOne(cli, "user");
			if (!uid) throw new Error("--user <snowflake> is required");
			const gid = flagOne(cli, "guild") ?? null;
			const label = flagOne(cli, "label", "cli")!;
			const core = new DiscordStore(m.storage.path);
			try {
				console.log(new ControlStore(core).issueKey(uid, gid, label));
			} finally {
				core.close();
			}
			return 0;
		}

		case "revoke":
		case "forget": {
			const m = loadManifestFile(configPath, { requireSecrets: false });
			const uid = flagOne(cli, "user");
			if (!uid) throw new Error("--user <snowflake> is required");
			const core = new DiscordStore(m.storage.path);
			try {
				const control = new ControlStore(core);
				const count = cli.command === "forget" ? control.forgetMember(uid) : control.revokeUserCredentials(uid);
				console.log(
					cli.command === "forget"
						? `Erased stored messages, sharing records, and ${count} credential(s) for user ${uid}.`
						: `Revoked ${count} credential(s) for user ${uid}.`,
				);
			} finally {
				core.close();
			}
			return 0;
		}

		case "opt-out":
		case "opt-in": {
			const m = loadManifestFile(configPath, { requireSecrets: false });
			const gid = flagOne(cli, "guild");
			const uid = flagOne(cli, "user");
			if (!gid || !uid) throw new Error(`--guild <snowflake> and --user <snowflake> are required for ${cli.command}`);
			parseSnowflake(gid, "guild");
			parseSnowflake(uid, "user");
			const actorId = flagOne(cli, "by", uid)!;
			parseSnowflake(actorId, "by");
			const core = new DiscordStore(m.storage.path);
			try {
				const control = new ControlStore(core);
				const gm = m.guilds.find((g) => g.id === gid);
				if (gm) control.ensureGuildControl({ guildId: gm.id, policy: gm.policy, name: gm.name ?? null });
				if (cli.command === "opt-out") {
					control.optOutMember(gid, uid, actorId, { via: "cli" });
					console.log(`Opted out user ${uid} in guild ${gid} (set by ${actorId}) and erased their stored messages.`);
				} else {
					const cleared = control.optInMember(gid, uid, actorId, { via: "cli" });
					if (!cleared) throw new Error(`Cannot clear self-opt-out for user ${uid} as ${actorId}.`);
					console.log(`Opted in user ${uid} in guild ${gid}.`);
				}
			} finally {
				core.close();
			}
			return 0;
		}

		case "reconcile": {
			const m = loadManifestFile(configPath);
			const core = new DiscordStore(m.storage.path);
			try {
				const control = new ControlStore(core);
				const rest = new DiscordRestClient({
					apiBase: m.bot.discordApiBase,
					botToken: m.bot.botToken,
					applicationId: m.bot.applicationId,
				});
				const consent = new BotConsentController(m, control, rest, buildProvenance());
				const gw = new DiscordGatewayClient({ manifest: m, control, rest, consent });
				const onlyGuild = flagOne(cli, "guild");
				const targetIds = onlyGuild ? [onlyGuild] : control.allGuildControls().map((g) => g.guildId);
				const summaries = [];
				for (const gid of targetIds) {
					summaries.push(await gw.reconcileGuild(gid));
				}
				console.log(JSON.stringify(summaries, null, 2));
			} finally {
				core.close();
			}
			return 0;
		}

		case "range":
		case "export": {
			const m = loadManifestFile(configPath);
			const uid = flagOne(cli, "user");
			const spec = cli.positionals[0];
			if (!uid || !spec) throw new Error(`--user <snowflake> and <spec> are required for ${cli.command}`);
			const core = new DiscordStore(m.storage.path);
			try {
				const control = new ControlStore(core);
				const rest = new DiscordRestClient({
					apiBase: m.bot.discordApiBase,
					botToken: m.bot.botToken,
					applicationId: m.bot.applicationId,
				});
				const consent = new BotConsentController(m, control, rest, buildProvenance());
				const reader = new PrivacyReader(control, rest, consent);
				const includeThreads = flagBool(cli, "threads");
				if (cli.command === "range") {
					const fmt = (flagOne(cli, "format", "markdown") as "markdown" | "json");
					const { resolveDiscordRange } = await import("./range.ts");
					const res = await resolveDiscordRange(reader, { spec, callerId: uid, includeThreads });
					console.log(fmt === "json" ? JSON.stringify(res, null, 2) : res.document);
				} else {
					const fmt = (flagOne(cli, "format", "json") as "json" | "yaml" | "markdown");
					const { exportDiscordTarget } = await import("./export.ts");
					const out = await exportDiscordTarget(reader, { spec, callerId: uid, includeThreads, format: fmt });
					process.stdout.write(out);
				}
			} finally {
				core.close();
			}
			return 0;
		}

		default:
			console.error(`Unknown command: ${cli.command}\n`);
			console.error(usage());
			return 1;
	}
}

if (import.meta.main) {
	runCli(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		},
	);
}
