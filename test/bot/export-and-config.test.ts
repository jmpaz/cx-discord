import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivacyReader } from "../../src/api/reading.ts";
import { buildInviteUrl, runCli } from "../../src/bot/cli.ts";
import { BotConsentController } from "../../src/bot/consent.ts";
import { ControlStore } from "../../src/bot/control-store.ts";
import { buildProvenance } from "../../src/bot/digest.ts";
import { DiscordRestClient } from "../../src/bot/discord-rest.ts";
import { exportDiscordTarget } from "../../src/bot/export.ts";
import { DiscordGatewayClient } from "../../src/bot/gateway.ts";
import { ManifestError, parseManifestToml, renderManifestToml } from "../../src/bot/manifest.ts";
import { startBotRuntime } from "../../src/bot/runtime.ts";
import { Perm } from "../../src/permissions.ts";
import { ChannelType } from "../../src/snowflake.ts";
import { DiscordStore } from "../../src/store.ts";
import { FakeDiscord } from "./fake-discord.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

describe("removed reaction workflows, invite permissions, export, and live reaction data", () => {
	test("config with legacy [guilds.workflows.*] gives a clear ManifestError instead of crashing", () => {
		const base = renderManifestToml({
			applicationId: "900",
			storagePath: ":memory:",
			publicUrl: "https://bot.example.test",
			guilds: [{ id: "100", policy: "personal" }],
		});

		const cases = [
			{
				label: "transcribe with auto_channel_ids",
				snippet: `[guilds.workflows.transcribe]\nenabled = true\nchannel_ids = ["200"]\nauto_channel_ids = ["201"]\n`,
				expectPart: "guilds[0].workflows (transcribe)",
			},
			{
				label: "contextualize",
				snippet: `[guilds.workflows.contextualize]\nenabled = true\nchannel_ids = ["200"]\ncommand = "contextualize"\n`,
				expectPart: "guilds[0].workflows (contextualize)",
			},
			{
				label: "arena_capture",
				snippet: `[guilds.workflows.arena_capture]\nenabled = true\nchannel_ids = ["200"]\ndefault_channel_slugs = ["inbox"]\n`,
				expectPart: "guilds[0].workflows (arena_capture)",
			},
			{
				label: "all three workflows together",
				snippet:
					`[guilds.workflows.transcribe]\nenabled = true\nchannel_ids = ["200"]\n` +
					`[guilds.workflows.contextualize]\nenabled = true\nchannel_ids = ["201"]\n` +
					`[guilds.workflows.arena_capture]\nenabled = true\nchannel_ids = ["202"]\ndefault_channel_slugs = ["inbox"]\n`,
				expectPart: "guilds[0].workflows (transcribe, contextualize, arena_capture)",
			},
		];

		for (const c of cases) {
			let thrown: unknown;
			try {
				parseManifestToml(`${base}\n${c.snippet}`, { env: {}, requireSecrets: false });
			} catch (err) {
				thrown = err;
			}
			expect(thrown).toBeInstanceOf(ManifestError);
			const msg = (thrown as Error).message;
			expect(msg).toContain(c.expectPart);
			expect(msg).toContain("reaction workflows");
			expect(msg).toContain("removed");
		}

		// Top-level [workflows] also yields a clear ManifestError
		expect(() =>
			parseManifestToml(`${base}\n[workflows.transcribe]\nenabled = true\n`, { env: {}, requireSecrets: false }),
		).toThrow(/workflows \(transcribe\): reaction workflows.*removed/);
	});

	test("cli validate rejects legacy workflow config cleanly with non-zero exit and clear message", () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-bot-legacy-cfg-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const tomlPath = join(dir, "bot.toml");
		const base = renderManifestToml({
			applicationId: "900",
			storagePath: join(dir, "discord.db"),
			publicUrl: "https://bot.example.test",
			guilds: [{ id: "100", policy: "personal" }],
		});
		writeFileSync(
			tomlPath,
			`${base}\n[guilds.workflows.transcribe]\nenabled = true\nchannel_ids = ["200"]\n`,
			"utf8",
		);
		const proc = Bun.spawnSync(["bun", "run", "src/bot/cli.ts", "validate", "--config", tomlPath, "--no-secrets"], {
			cwd: join(import.meta.dir, "../.."),
			stderr: "pipe",
			stdout: "pipe",
		});
		expect(proc.exitCode).toBe(1);
		const stderr = proc.stderr.toString();
		expect(stderr).toContain("guilds[0].workflows (transcribe)");
		expect(stderr).toContain("reaction workflows");
		expect(stderr).not.toContain("TypeError");
	});

	test("invite URL requests VIEW_CHANNEL, SEND_MESSAGES, READ_MESSAGE_HISTORY and omits ADD_REACTIONS", () => {
		const url = new URL(buildInviteUrl("100000000000000001", "200000000000000001"));
		const perms = BigInt(url.searchParams.get("permissions")!);
		const ADD_REACTIONS = 1n << 6n;
		expect(perms & Perm.VIEW_CHANNEL).toBe(Perm.VIEW_CHANNEL);
		expect(perms & Perm.SEND_MESSAGES).toBe(Perm.SEND_MESSAGES);
		expect(perms & Perm.READ_MESSAGE_HISTORY).toBe(Perm.READ_MESSAGE_HISTORY);
		expect(perms & ADD_REACTIONS).toBe(0n);
	});

	test("export module produces JSON, YAML, and Markdown without Gateway, and setup CLI writes valid bot.toml", async () => {
		const dir = mkdtempSync(join(tmpdir(), "discord-bot-cli-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const outToml = join(dir, "bot.toml");

		const code = await runCli([
			"setup",
			"--out",
			outToml,
			"--app-id",
			"100000000000000001",
			"--guild",
			"200000000000000001:shared:Friends",
			"--guild",
			"200000000000000002:personal:Mine",
		]);
		expect(code).toBe(0);
		const rawToml = readFileSync(outToml, "utf8");
		const parsed = parseManifestToml(rawToml, { requireSecrets: false });
		expect(parsed.guilds).toHaveLength(2);
		expect(parsed.guilds[0]!.policy.mode).toBe("shared");
		expect(parsed.guilds[1]!.policy.mode).toBe("personal");

		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const gid = "270000000000000001";
		const uid = "370000000000000001";
		const cid = "470000000000000001";
		fake.addUser({ id: uid, username: "alice", global_name: "Alice" });
		fake.addGuild({ id: gid, name: "Export Guild", ownerId: uid });
		fake.addMember(gid, uid, []);
		fake.addChannel({ id: cid, guild_id: gid, type: ChannelType.GUILD_TEXT, name: "logs" });
		fake.addMessage({ channel_id: cid, author_id: uid, content: "Hello YAML export" });

		const manifest = parseManifestToml(
			`schema = "discord-bot/v1"\n[bot]\napplication_id = "${fake.applicationId}"\nbot_token_env = "T"\npublic_key_env = "P"\n[storage]\npath = ":memory:"\n[[guilds]]\nid = "${gid}"\npolicy = "personal"\n`,
			{ env: { T: fake.botToken, P: pubHex } },
		);
		const core = new DiscordStore(":memory:");
		cleanups.push(() => core.close());
		const control = new ControlStore(core);
		const rest = new DiscordRestClient({ apiBase: "https://discord.com/api/v10", botToken: fake.botToken, applicationId: fake.applicationId, fetchImpl: fake.fetchImpl });
		const consent = new BotConsentController(manifest, control, rest, buildProvenance(process.cwd()));
		const gw = new DiscordGatewayClient({ manifest, control, rest, consent });
		await consent.handleGuildJoin(gid, uid);
		await gw.reconcileGuild(gid);

		const reader = new PrivacyReader(control, rest);
		const yamlOut = await exportDiscordTarget(reader, { spec: cid, callerId: uid, format: "yaml" });
		expect(yamlOut).toContain("guild_name: Export Guild");
		expect(yamlOut).toContain("Hello YAML export");
		const jsonOut = JSON.parse(await exportDiscordTarget(reader, { spec: cid, callerId: uid, format: "json" }));
		expect(jsonOut.message_count).toBe(1);
		const mdOut = await exportDiscordTarget(reader, { spec: cid, callerId: uid, format: "markdown" });
		expect(mdOut).toContain("Hello YAML export");
	});

	test("runtime against fake Discord stores reactions as readable message data without triggering workflow replies or bot reactions", async () => {
		const fake = new FakeDiscord();
		const pubHex = await fake.initKeys();
		const gwUrl = fake.startGatewayServer();
		cleanups.push(() => fake.stopGatewayServer());

		const gid = "270000000000000099";
		const uid = "370000000000000099";
		const cid = "470000000000000099";
		fake.addUser({ id: uid, username: "alice", global_name: "Alice" });
		fake.addGuild({ id: gid, name: "Live Check", ownerId: uid });
		fake.addMember(gid, uid, []);
		fake.addChannel({
			id: cid,
			guild_id: gid,
			type: ChannelType.GUILD_TEXT,
			name: "notes",
			permission_overwrites: [{ id: fake.botUser.id, type: 1, allow: (Perm.VIEW_CHANNEL | Perm.READ_MESSAGE_HISTORY | Perm.SEND_MESSAGES).toString(), deny: "0" }],
		});
		const msg = fake.addMessage({ channel_id: cid, author_id: uid, content: "Check reaction data over API and MCP" });

		const manifest = parseManifestToml(
			`
schema = "discord-bot/v1"
[bot]
application_id = "${fake.applicationId}"
bot_token_env = "T"
public_key_env = "P"
discord_gateway_url = "${gwUrl}"
[storage]
path = ":memory:"
[server]
listen = "127.0.0.1:0"
[gateway]
enabled = true
reconcile_on_connect = true
hourly_maintenance = false
[[guilds]]
id = "${gid}"
policy = "personal"
`,
			{ env: { T: fake.botToken, P: pubHex } },
		);

		const rt = await startBotRuntime(manifest, { fetchImpl: fake.fetchImpl });
		cleanups.push(() => rt.stop());
		await rt.gateway.waitUntilReady(5000);

		// Dispatch live reactions that used to trigger the three removed workflows
		for (const emoji of ["🎙️", "📥", "✳️", "✅"]) {
			fake.dispatchReaction("add", cid, msg.id, uid, { name: emoji });
		}
		await Bun.sleep(100);

		// Bot must NOT add any reactions or post any workflow replies
		expect(fake.audit.reactionsAdded).toHaveLength(0);
		expect(fake.audit.reactionsRemoved).toHaveLength(0);
		expect(fake.audit.requests.filter((r) => r.method === "POST" && r.path.includes("/messages"))).toHaveLength(0);

		// Reactions MUST remain stored and readable over HTTP API and MCP
		const key = rt.control.issueKey(uid, gid, "test");
		const apiRes = await rt.server.fetch(
			new Request(`http://localhost/v1/channels/${cid}/messages/${msg.id}`, {
				headers: { authorization: `Bearer ${key}` },
			}),
		);
		expect(apiRes.status).toBe(200);
		const apiJson = (await apiRes.json()) as { message: { reactions?: Array<{ emoji: { name: string }; count: number }> } };
		const apiEmojis = (apiJson.message.reactions ?? []).map((r) => r.emoji.name).sort();
		expect(apiEmojis).toEqual(["🎙️", "📥", "✳️", "✅"].sort());

		const mcpRes = await rt.server.fetch(
			new Request("http://localhost/mcp", {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "open", arguments: { ref: `discord:message:${cid}:${msg.id}` } },
				}),
			}),
		);
		expect(mcpRes.status).toBe(200);
		const mcpText = JSON.stringify(await mcpRes.json());
		expect(mcpText).toContain("Check reaction data over API and MCP");
		expect(mcpText).toContain("🎙️");
		expect(mcpText).toContain("✳️");
	});
});
