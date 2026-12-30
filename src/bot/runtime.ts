import type { Server } from "bun";
import { DiscordStore } from "../store.ts";
import { startApiServer } from "../api/server.ts";
import { BotConsentController } from "./consent.ts";
import { ControlStore } from "./control-store.ts";
import { buildProvenance, type BuildProvenance } from "./digest.ts";
import { DiscordRestClient } from "./discord-rest.ts";
import { DiscordGatewayClient } from "./gateway.ts";
import type { Manifest } from "./manifest.ts";
import { ObservationPusher } from "./observation-push.ts";

export interface BotRuntimeOptions {
	projectRoot?: string;
	fetchImpl?: typeof fetch;
	onError?: (err: unknown, context: string) => void;
}

export interface BotRuntime {
	core: DiscordStore;
	control: ControlStore;
	rest: DiscordRestClient;
	consent: BotConsentController;
	gateway: DiscordGatewayClient;
	observationPusher: ObservationPusher | null;
	server: Server<undefined>;
	provenance: BuildProvenance;
	stop: () => void;
}

export async function startBotRuntime(manifest: Manifest, opts: BotRuntimeOptions = {}): Promise<BotRuntime> {
	const core = new DiscordStore(manifest.storage.path);
	const control = new ControlStore(core);
	const rest = new DiscordRestClient({
		apiBase: manifest.bot.discordApiBase,
		botToken: manifest.bot.botToken,
		applicationId: manifest.bot.applicationId,
		clientSecret: manifest.bot.clientSecret,
		fetchImpl: opts.fetchImpl,
	});
	const provenance = buildProvenance(opts.projectRoot);

	const onError = opts.onError ?? ((err, ctx) => console.error(`[${ctx}]`, err));

	let gateway!: DiscordGatewayClient;
	const consent = new BotConsentController(manifest, control, rest, provenance, {
		onGuildActivated: async (guild) => {
			await gateway.reconcileGuild(guild.guildId);
		},
		onMemberShared: async (guild, userId, channels) => {
			await gateway.backfillMemberChannels(guild, userId, channels);
		},
	});

	const server = startApiServer({ manifest, control, rest, consent, provenance, onError });

	gateway = new DiscordGatewayClient({
		manifest,
		control,
		rest,
		consent,
		onError,
	});

	for (const gm of manifest.guilds) {
		control.allowGuild(gm.id);
		control.ensureGuildControl({ guildId: gm.id, policy: gm.policy, name: gm.name ?? null });
	}

	if (manifest.gateway.enabled) {
		await gateway.start();
	}

	const observationPusher = manifest.observationPush?.enabled
		? new ObservationPusher(control, manifest.observationPush, { fetchImpl: opts.fetchImpl, rest, onError })
		: null;
	if (observationPusher) observationPusher.start();

	let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
	if (manifest.gateway.hourlyMaintenance) {
		maintenanceTimer = setInterval(() => {
			void consent.runMaintenance().catch((err) => onError(err, "maintenance"));
		}, 3_600_000);
	}

	const stop = () => {
		if (maintenanceTimer) {
			clearInterval(maintenanceTimer);
			maintenanceTimer = null;
		}
		observationPusher?.stop();
		gateway.stop();
		server.stop(true);
		core.close();
	};

	return { core, control, rest, consent, gateway, observationPusher, server, provenance, stop };
}
