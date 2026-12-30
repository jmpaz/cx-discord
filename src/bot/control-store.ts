import { createHash, randomBytes } from "node:crypto";
import type { OwnerFullGrant } from "../query.ts";
import { formatSnowflake, parseOptionalSnowflake, parseSnowflake, type Snowflake } from "../snowflake.ts";
import type { DiscordStore } from "../store.ts";
import { WIRE_SCHEMA, type ConsentChangeEvent, type DeletedMessagePolicy, type MembershipMode, type ServerConsentSettings, type WireEvent, type Witness } from "../wire.ts";
import { policyForMode, type DeletePolicy, type GuildPolicy, type GuildPolicyMode, type GuildPolicyOverrides } from "./manifest.ts";

export const SHARE = "share" as const;
export const WITHHOLD = "withhold" as const;
export const PENDING = "pending" as const;
export const ACTIVE = "active" as const;

export const SETTINGS_OPTIONS: Record<string, readonly string[]> = {
	names: ["placeholder", "hidden", "shown"],
	reply: ["none", "part", "whole"],
	size: ["words", "none"],
	deletes: ["hide", "mark", "erase"],
};

export interface GuildControl {
	guildId: Snowflake; policy: GuildPolicy; state: string; name: string | null; ownerId: Snowflake | null;
	installedBy: Snowflake | null; confirmedBy: Snowflake | null; confirmedAtMs: number | null; expiresAtMs: number | null;
	joinedAtMs: number; noticeChannelId: Snowflake | null; noticeMessageId: Snowflake | null;
	settings: Record<string, string>; salt: string; channels: Set<Snowflake>;
}

export interface ConsentRecord { choice: string; decidedAtMs: number; channels: Set<Snowflake>; setBy: Snowflake | null }
export type SharersMap = Map<Snowflake, Set<Snowflake>>;
export interface KeyRecord { keyHash: string; userId: Snowflake; guildId: Snowflake | null; label: string | null }
export interface DeletedMessageHistory {
	guildId: Snowflake; channelId: Snowflake; messageId: Snowflake; authorId: Snowflake | null;
	sentAt: string; deletedAt: string; content: string;
	edits: Array<{ rev_seq: number; edited_at: string | null; content: string }>;
}

export type EraseTarget =
	| { kind: "member"; guildId: Snowflake; userId: Snowflake; setBy?: Snowflake | null; evidence: Record<string, unknown> }
	| { kind: "user"; userId: Snowflake }
	| { kind: "guild"; guildId: Snowflake; action: "server_paused" | "server_left"; reason?: string };

export function guildSetting(guild: GuildControl, name: string): string {
	const value = guild.settings[name];
	if (value !== undefined && SETTINGS_OPTIONS[name]?.includes(value)) return value;
	if (name === "deletes") return guild.policy.deletePolicy;
	return SETTINGS_OPTIONS[name]![0]!;
}

export const guildDeletePolicy = (g: GuildControl): DeletePolicy => guildSetting(g, "deletes") as DeletePolicy;

export const allGuildSettings = (g: GuildControl): Record<string, string> =>
	Object.fromEntries(Object.keys(SETTINGS_OPTIONS).map((k) => [k, guildSetting(g, k)]));

export function toWireDeletePolicy(policy: DeletePolicy): DeletedMessagePolicy {
	return policy === "hide" ? "retain_hidden" : policy === "mark" ? "retain_marked" : "physical_erase";
}

export function toWireMembershipMode(memberMode: GuildPolicy["memberMode"]): MembershipMode {
	return memberMode === "all" ? "open" : memberMode === "opt-out" ? "opt_out" : "opt_in";
}

export function toWireConsentSettings(s: Record<string, string>, policy?: GuildPolicy): ServerConsentSettings {
	const del = (s.deletes ?? policy?.deletePolicy) as DeletePolicy | undefined;
	return {
		names: (s.names as ServerConsentSettings["names"]) ?? "placeholder",
		size: s.size === "none" ? "hidden" : "words",
		reply: (s.reply as ServerConsentSettings["reply"]) ?? "none",
		...(del ? { deleted_messages: toWireDeletePolicy(del) } : {}),
		...(policy ? { membership_mode: toWireMembershipMode(policy.memberMode) } : {}),
	};
}

export function isGuildActive(guild: GuildControl, atMs = Date.now()): boolean {
	if (!guild.policy.requireManagerConfirmation) return guild.state === ACTIVE;
	return guild.state === ACTIVE && (guild.expiresAtMs === null || atMs < guild.expiresAtMs);
}

export const randomToken = (bytes: number) => randomBytes(bytes).toString("base64url");
export const sha256Hex = (input: string) => createHash("sha256").update(input).digest("hex");

const num = (v: unknown) => (typeof v === "bigint" ? Number(v) : Number(v ?? 0));
const idStr = (v: unknown): Snowflake => (typeof v === "bigint" ? formatSnowflake(v) : String(v));

const CONTROL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bot_allowed_guilds (guild_id INTEGER PRIMARY KEY, added_at_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_guild_control (guild_id INTEGER PRIMARY KEY, policy_mode TEXT NOT NULL DEFAULT 'shared', include_bot_messages INTEGER NOT NULL DEFAULT 0, policy_json TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT 'pending', name TEXT, owner_id INTEGER, installed_by INTEGER, confirmed_by INTEGER, confirmed_at_ms INTEGER, expires_at_ms INTEGER, joined_at_ms INTEGER NOT NULL, notice_channel_id INTEGER, notice_message_id INTEGER, settings_json TEXT NOT NULL DEFAULT '{}', salt TEXT NOT NULL, confirmed_channels_json TEXT NOT NULL DEFAULT '[]') WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_sharing (guild_id INTEGER NOT NULL, user_id INTEGER NOT NULL, choice TEXT NOT NULL, decided_at_ms INTEGER NOT NULL, channels_json TEXT NOT NULL DEFAULT '[]', member_checked_at_ms INTEGER NOT NULL DEFAULT 0, set_by INTEGER, PRIMARY KEY (guild_id, user_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_sharing_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, guild_id INTEGER NOT NULL, user_id INTEGER NOT NULL, choice TEXT NOT NULL, decided_at_ms INTEGER NOT NULL, evidence_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_bot_sharing_log_member ON bot_sharing_log(guild_id, user_id);
CREATE TABLE IF NOT EXISTS bot_keys (key_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, guild_id INTEGER, label TEXT, created_at_ms INTEGER NOT NULL, last_used_at_ms INTEGER, revoked_at_ms INTEGER) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_keys_user ON bot_keys(user_id);
CREATE TABLE IF NOT EXISTS bot_readers (user_id INTEGER NOT NULL, guild_id INTEGER NOT NULL, first_read_at_ms INTEGER NOT NULL, PRIMARY KEY (user_id, guild_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_sync_refusals (guild_id INTEGER NOT NULL, channel_id INTEGER NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1, first_at_ms INTEGER NOT NULL, last_at_ms INTEGER NOT NULL, resolved_at_ms INTEGER, PRIMARY KEY (guild_id, channel_id, kind)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS bot_claimed_interactions (interaction_id TEXT PRIMARY KEY, claimed_at_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_claimed_interactions_at ON bot_claimed_interactions(claimed_at_ms);
CREATE INDEX IF NOT EXISTS idx_guild_consent ON change_log(guild_id, seq) WHERE kind IN ('member_shared','author_withdraw','server_activated','server_paused','server_left','server_settings');
CREATE TABLE IF NOT EXISTS bot_pending_erasures (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, guild_id INTEGER, user_id INTEGER, action TEXT, reason TEXT, evidence_json TEXT, created_at_ms INTEGER NOT NULL);
`;

export class ControlStore {
	private readonly ownerGrants = new Map<Snowflake, OwnerFullGrant>();

	constructor(readonly core: DiscordStore, opts: { readonly?: boolean } = {}) {
		if (!opts.readonly) {
			this.core.db.exec(CONTROL_SCHEMA_SQL);
			this.ensureColumn("bot_guild_control", "policy_json", "TEXT NOT NULL DEFAULT '{}'");
			this.ensureColumn("bot_sharing", "set_by", "INTEGER");
			this.drainPendingErasures();
		}
	}

	registerOwnerGrant(guildId: Snowflake, grant: OwnerFullGrant): void {
		this.ownerGrants.set(guildId, grant);
	}

	private get db() { return this.core.db; }

	private ensureColumn(table: string, col: string, defSql: string): void {
		const cols = this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
		if (!cols.some((c) => c.name === col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
	}

	private hasPendingErasure(guildId: Snowflake): boolean {
		return Boolean(this.db.query("SELECT 1 FROM bot_pending_erasures WHERE kind = 'user' OR guild_id = ? LIMIT 1").get(parseSnowflake(guildId)));
	}

	private rowToGuild(r: Record<string, unknown>): GuildControl {
		const guildId = idStr(r.guild_id);
		const rawMode = String(r.policy_mode);
		const grant = this.ownerGrants.get(guildId);
		// Fail closed: NEVER restore personal owner-full access from disk alone without an in-memory manifest OwnerFullGrant.
		const mode: GuildPolicyMode = rawMode === "personal" ? (grant ? "personal" : "shared") : rawMode === "open" || rawMode === "opt-out" ? rawMode : "shared";
		let storedOv: GuildPolicyOverrides = {};
		if (mode !== "shared" || rawMode !== "personal") {
			try { storedOv = JSON.parse(String(r.policy_json || "{}")) as GuildPolicyOverrides; } catch {}
		}
		const policy = policyForMode(mode, { ...storedOv, includeBotMessages: storedOv.includeBotMessages ?? (num(r.include_bot_messages) === 1 && mode !== "shared") });
		if (mode === "personal" && grant) policy.ownerGrant = grant;
		const failClosed = (rawMode === "personal" && !grant) || this.hasPendingErasure(guildId);
		return {
			guildId, policy, state: failClosed ? PENDING : String(r.state), name: (r.name as string | null) ?? null,
			ownerId: r.owner_id != null ? idStr(r.owner_id) : null, installedBy: r.installed_by != null ? idStr(r.installed_by) : null,
			confirmedBy: r.confirmed_by != null ? idStr(r.confirmed_by) : null, confirmedAtMs: r.confirmed_at_ms != null ? num(r.confirmed_at_ms) : null,
			expiresAtMs: r.expires_at_ms != null ? num(r.expires_at_ms) : null, joinedAtMs: num(r.joined_at_ms),
			noticeChannelId: r.notice_channel_id != null ? idStr(r.notice_channel_id) : null, noticeMessageId: r.notice_message_id != null ? idStr(r.notice_message_id) : null,
			settings: JSON.parse(String(r.settings_json || "{}")) as Record<string, string>,
			salt: String(r.salt), channels: new Set(JSON.parse(String(r.confirmed_channels_json || "[]")) as Snowflake[]),
		};
	}

	claimInteractionId(interactionId: string, nowMs = Date.now()): boolean {
		if (!interactionId || !Number.isSafeInteger(nowMs)) return false;
		return this.db.transaction(() => {
			const newest = this.db.query<{ claimed_at_ms: bigint }, []>("SELECT claimed_at_ms FROM bot_claimed_interactions ORDER BY claimed_at_ms DESC LIMIT 1").get();
			if (newest && Number(newest.claimed_at_ms) > nowMs) return false;
			this.db.query("DELETE FROM bot_claimed_interactions WHERE claimed_at_ms < ?").run(BigInt(nowMs - 600_000));
			return this.db.query("INSERT OR IGNORE INTO bot_claimed_interactions (interaction_id, claimed_at_ms) VALUES (?, ?)").run(interactionId, BigInt(nowMs)).changes === 1;
		}).immediate();
	}

	appendWireEvents(witness: Witness, events: WireEvent[]): void {
		if (events.length) this.core.ingestBatch({ schema: WIRE_SCHEMA, witness, events });
	}

	private emitConsentBatch(guildId: Snowflake, payloads: Array<Omit<ConsentChangeEvent, "kind" | "guild_id" | "observed_at_ms">>, atMs = Date.now()): void {
		if (!payloads.length) return;
		this.appendWireEvents({ id: `bot:control:${guildId}`, kind: "connector", mode: "live" }, payloads.map((payload) => ({
			kind: "consent_change", guild_id: guildId, observed_at_ms: Math.trunc(atMs), ...payload,
		})));
	}

	private emitConsent(guildId: Snowflake, payload: Omit<ConsentChangeEvent, "kind" | "guild_id" | "observed_at_ms">, atMs = Date.now()): void {
		this.emitConsentBatch(guildId, [payload], atMs);
	}

	private tryDelete(sql: string, ...params: bigint[]): number {
		try { return this.db.query(sql).run(...params).changes; } catch { return 0; }
	}

	private recoverCoreCheckpointIfPending(): void {
		if (this.core.hasPendingErasureCheckpoint()) this.core.recoverPendingErasure();
	}

	/** Replays any interrupted or checkpoint-blocked erasure jobs persisted before crash/error. */
	drainPendingErasures(): number {
		const jobs = this.db.query<{ id: bigint; kind: string; guild_id: bigint | null; user_id: bigint | null; action: string | null; reason: string | null; evidence_json: string | null; created_at_ms: bigint }, []>(
			"SELECT id, kind, guild_id, user_id, action, reason, evidence_json, created_at_ms FROM bot_pending_erasures ORDER BY id ASC",
		).all();
		let completed = 0;
		for (const job of jobs) {
			const nowMs = num(job.created_at_ms);
			let needsExplicitFullFinalize = false;
			if (job.kind === "member" && job.guild_id !== null && job.user_id !== null) {
				const gid = job.guild_id, uid = job.user_id;
				let actorUserId: Snowflake | undefined;
				if (job.evidence_json) {
					try {
						const parsed = JSON.parse(job.evidence_json) as { actor_user_id?: unknown };
						if (typeof parsed.actor_user_id === "string" && parsed.actor_user_id) actorUserId = parsed.actor_user_id;
					} catch {}
				}
				this.db.transaction(() => {
					this.db.query("DELETE FROM guild_nicks WHERE guild_id = ? AND user_id = ?").run(gid, uid);
					this.tryDelete("DELETE FROM bot_workflow_kv WHERE guild_id = ? AND author_id = ?", gid, uid);
				})();
				this.emitConsent(formatSnowflake(gid), { action: "member_withheld", user_id: formatSnowflake(uid), ...(actorUserId ? { actor_user_id: actorUserId } : {}) }, nowMs);
			} else if (job.kind === "user" && job.user_id !== null) {
				const uid = job.user_id, guildIds = new Set<bigint>();
				for (const q of [
					"SELECT DISTINCT guild_id FROM bot_sharing WHERE user_id = ?",
					"SELECT DISTINCT guild_id FROM messages WHERE author_id = ? AND guild_id IS NOT NULL",
					"SELECT DISTINCT guild_id FROM channels WHERE (owner_id = ? OR starter_author_id = ?) AND guild_id IS NOT NULL",
					"SELECT DISTINCT guild_id FROM guild_nicks WHERE user_id = ?",
					"SELECT DISTINCT guild_id FROM bot_guild_control",
				]) {
					const params = q.includes("starter_author_id") ? [uid, uid] : q.includes("?") ? [uid] : [];
					for (const r of this.db.query<{ guild_id: bigint }, bigint[]>(q).all(...params)) guildIds.add(r.guild_id);
				}
				this.db.transaction(() => {
					this.db.query("DELETE FROM guild_nicks WHERE user_id = ?").run(uid);
					this.db.query("DELETE FROM users WHERE user_id = ?").run(uid);
					this.tryDelete("DELETE FROM bot_workflow_kv WHERE author_id = ?", uid);
				})();
				for (const gid of guildIds) this.core.withdrawAuthor(gid, uid, nowMs);
				needsExplicitFullFinalize = guildIds.size === 0;
			} else if (job.kind === "policy_erase" && job.guild_id !== null) {
				const gid = job.guild_id;
				const settings = job.evidence_json ? (JSON.parse(job.evidence_json) as ServerConsentSettings) : { deleted_messages: "physical_erase" as const };
				this.emitConsent(formatSnowflake(gid), { action: "server_settings", settings }, nowMs);
			} else if (job.kind === "guild" && job.guild_id !== null) {
				const gid = job.guild_id, action = job.action === "server_left" ? "server_left" : "server_paused";
				this.db.transaction(() => {
					this.db.query("DELETE FROM guild_nicks WHERE guild_id = ?").run(gid);
					this.tryDelete("DELETE FROM bot_workflow_kv WHERE guild_id = ?", gid);
					this.db.query("DELETE FROM guild_confirmed_channels WHERE guild_id = ?").run(gid);
					if (action === "server_left") {
						this.db.query("DELETE FROM consent_grants WHERE guild_id = ?").run(gid);
						this.db.query("DELETE FROM consent_withheld WHERE guild_id = ?").run(gid);
					}
				})();
				this.emitConsent(formatSnowflake(gid), { action, ...(job.reason ? { reason: job.reason } : {}) }, nowMs);
			}
			const receipt = needsExplicitFullFinalize
				? this.core.finalizePhysicalErasure({ optimizeFts: true })
				: this.core.hasPendingErasureCheckpoint()
					? this.core.recoverPendingErasure()
					: this.core.lastErasureReceipt;
			if (!this.core.hasPendingErasureCheckpoint() && receipt?.ok !== false) {
				this.db.query("DELETE FROM bot_pending_erasures WHERE id = ?").run(job.id);
				completed++;
			}
		}
		this.recoverCoreCheckpointIfPending();
		return completed;
	}

	/** One durable removal path: queues job & flips control state fail-closed first, then executes scrub & verified WAL truncate. */
	erase(target: EraseTarget): number {
		const nowMs = Date.now();
		if (target.kind === "member") {
			const prev = this.consentOf(target.guildId, target.userId);
			const gid = parseSnowflake(target.guildId), uid = parseSnowflake(target.userId);
			const hadStored = Boolean(
				this.db.query("SELECT 1 FROM messages WHERE guild_id = ? AND author_id = ? LIMIT 1").get(gid, uid) ||
				this.db.query("SELECT 1 FROM channels WHERE guild_id = ? AND (owner_id = ? OR starter_author_id = ?) LIMIT 1").get(gid, uid, uid) ||
				this.db.query("SELECT 1 FROM guild_nicks WHERE guild_id = ? AND user_id = ? LIMIT 1").get(gid, uid),
			);
			const shouldWriteWithhold = prev?.choice === SHARE || target.setBy !== undefined || this.guildControl(target.guildId)?.policy.memberMode === "opt-out";
			const evidencePayload = target.setBy ? { ...target.evidence, actor_user_id: target.setBy } : target.evidence;
			this.db.transaction(() => {
				if (shouldWriteWithhold) {
					const setByBig = target.setBy ? parseSnowflake(target.setBy) : uid;
					this.db.query("INSERT INTO bot_sharing (guild_id, user_id, choice, decided_at_ms, channels_json, member_checked_at_ms, set_by) VALUES (?, ?, ?, ?, '[]', ?, ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET choice = excluded.choice, decided_at_ms = excluded.decided_at_ms, channels_json = '[]', set_by = excluded.set_by").run(gid, uid, WITHHOLD, BigInt(nowMs), BigInt(nowMs), setByBig);
					this.db.query("INSERT INTO bot_sharing_log (guild_id, user_id, choice, decided_at_ms, evidence_json) VALUES (?, ?, ?, ?, ?)").run(gid, uid, WITHHOLD, BigInt(nowMs), JSON.stringify(evidencePayload));
				}
				if (prev?.choice === SHARE || hadStored || shouldWriteWithhold) {
					this.db.query("INSERT INTO bot_pending_erasures (kind, guild_id, user_id, evidence_json, created_at_ms) VALUES ('member', ?, ?, ?, ?)").run(gid, uid, JSON.stringify(evidencePayload), BigInt(nowMs));
				}
			})();
			this.drainPendingErasures();
			return prev?.choice === SHARE || hadStored || shouldWriteWithhold ? 1 : 0;
		}

		if (target.kind === "user") {
			const uid = parseSnowflake(target.userId);
			let revoked = 0;
			this.db.transaction(() => {
				revoked += this.db.query("DELETE FROM bot_keys WHERE user_id = ?").run(uid).changes;
				this.tryDelete("DELETE FROM bot_oauth_approvals WHERE user_id = ?", uid);
				this.tryDelete("DELETE FROM bot_oauth_codes WHERE user_id = ?", uid);
				revoked += this.tryDelete("DELETE FROM bot_oauth_grants WHERE user_id = ?", uid);
				for (const tbl of ["bot_sharing", "bot_sharing_log", "bot_readers"]) this.db.query(`DELETE FROM ${tbl} WHERE user_id = ?`).run(uid);
				this.db.query("INSERT INTO bot_pending_erasures (kind, user_id, created_at_ms) VALUES ('user', ?, ?)").run(uid, BigInt(nowMs));
			})();
			this.drainPendingErasures();
			return revoked;
		}

		const gid = parseSnowflake(target.guildId);
		if (target.action === "server_left") this.ownerGrants.delete(target.guildId);
		this.db.transaction(() => {
			if (target.action === "server_left") {
				for (const tbl of ["bot_sharing", "bot_sharing_log", "bot_keys", "bot_sync_refusals", "bot_allowed_guilds", "bot_guild_control"]) {
					this.db.query(`DELETE FROM ${tbl} WHERE guild_id = ?`).run(gid);
				}
			} else {
				this.db.query("UPDATE bot_guild_control SET state = ?, confirmed_by = NULL, confirmed_at_ms = NULL, expires_at_ms = NULL, confirmed_channels_json = '[]' WHERE guild_id = ?").run(PENDING, gid);
			}
			this.db.query("INSERT INTO bot_pending_erasures (kind, guild_id, action, reason, created_at_ms) VALUES ('guild', ?, ?, ?, ?)").run(gid, target.action, target.reason ?? null, BigInt(nowMs));
		})();
		this.drainPendingErasures();
		return 1;
	}

	/** Delegates message deletion directly to the core store's 3-way deleted_messages policy (single archive owner, zero duplicate tables). */
	handleMessageDelete(guildId: Snowflake | null, channelId: Snowflake, messageIds: Snowflake[], observedAtMs: number, witness: Witness): void {
		if (!messageIds.length) return;
		this.appendWireEvents(witness, [{ kind: "message_delete", observed_at_ms: observedAtMs, channel_id: channelId, guild_id: guildId, message_ids: messageIds }]);
	}

	allowGuild(guildId: Snowflake): void { this.db.query("INSERT OR IGNORE INTO bot_allowed_guilds (guild_id, added_at_ms) VALUES (?, ?)").run(parseSnowflake(guildId), BigInt(Date.now())); }
	disallowGuild(guildId: Snowflake): void { this.db.query("DELETE FROM bot_allowed_guilds WHERE guild_id = ?").run(parseSnowflake(guildId)); }
	isGuildAllowed(guildId: Snowflake): boolean { return this.db.query("SELECT 1 FROM bot_allowed_guilds WHERE guild_id = ?").get(parseSnowflake(guildId)) !== null; }
	guildControl(guildId: Snowflake): GuildControl | null {
		const row = this.db.query<Record<string, unknown>, [bigint]>("SELECT * FROM bot_guild_control WHERE guild_id = ?").get(parseSnowflake(guildId));
		return row ? this.rowToGuild(row) : null;
	}
	allGuildControls(): GuildControl[] { return this.db.query<Record<string, unknown>, []>("SELECT * FROM bot_guild_control ORDER BY guild_id").all().map((r) => this.rowToGuild(r)); }

	ensureGuildControl(p: { guildId: Snowflake; policy?: GuildPolicy; name?: string | null; ownerId?: Snowflake | null; installedBy?: Snowflake | null }): GuildControl {
		const gid = parseSnowflake(p.guildId), nowMs = Date.now(), policy = p.policy ?? policyForMode("shared");
		const rawExistingMode = this.db.query<{ policy_mode: string }, [bigint]>(
			"SELECT policy_mode FROM bot_guild_control WHERE guild_id = ?",
		).get(gid)?.policy_mode ?? null;
		if (policy.ownerGrant) this.ownerGrants.set(p.guildId, policy.ownerGrant);
		else this.ownerGrants.delete(p.guildId);
		const existing = this.guildControl(p.guildId);
		if (rawExistingMode && rawExistingMode !== policy.mode) this.pauseGuild(p.guildId, "policy_changed");
		const policyJson = JSON.stringify({
			memberMode: policy.memberMode, deletePolicy: policy.deletePolicy, requireManagerConfirmation: policy.requireManagerConfirmation,
			autoConfirmChannels: policy.autoConfirmChannels, includeBotMessages: policy.includeBotMessages,
			allowAdminOptOut: policy.allowAdminOptOut, liveReadThrough: policy.liveReadThrough,
		});
		const row = this.db.transaction(() => {
			const r = this.db.query<Record<string, unknown>, [bigint, string, number, string, string, string | null, bigint | null, bigint | null, bigint, string]>(
				`INSERT INTO bot_guild_control (guild_id, policy_mode, include_bot_messages, policy_json, state, name, owner_id, installed_by, joined_at_ms, salt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(guild_id) DO UPDATE SET policy_mode = excluded.policy_mode, include_bot_messages = excluded.include_bot_messages, policy_json = excluded.policy_json,
				   state = CASE WHEN excluded.policy_mode IN ('personal','open','opt-out') AND excluded.state = 'active' THEN 'active' ELSE bot_guild_control.state END,
				   name = COALESCE(excluded.name, bot_guild_control.name), owner_id = COALESCE(excluded.owner_id, bot_guild_control.owner_id),
				   installed_by = COALESCE(excluded.installed_by, bot_guild_control.installed_by) RETURNING *`,
			).get(gid, policy.mode, policy.includeBotMessages ? 1 : 0, policyJson, policy.requireManagerConfirmation ? PENDING : ACTIVE, p.name ?? null, parseOptionalSnowflake(p.ownerId), parseOptionalSnowflake(p.installedBy), BigInt(nowMs), randomToken(16))!;
			const ctrl = this.rowToGuild(r);
			const wireSettings = toWireConsentSettings(allGuildSettings(ctrl), ctrl.policy);
			if (!policy.requireManagerConfirmation) {
				this.allowGuild(p.guildId);
				const needsActivate = !existing || existing.state !== ACTIVE || existing.policy.mode !== policy.mode;
				const needsSettings = needsActivate || existing.policy.deletePolicy !== policy.deletePolicy || existing.policy.memberMode !== policy.memberMode;
				const batch: Array<Omit<ConsentChangeEvent, "kind" | "guild_id" | "observed_at_ms">> = [];
				if (needsActivate) {
					batch.push({ action: "server_activated", reason: policy.mode === "personal" ? "personal_manifest" : `${policy.mode}_manifest` });
				}
				if (needsSettings) {
					if (wireSettings.deleted_messages === "physical_erase") {
						this.db.query("INSERT INTO bot_pending_erasures (kind, guild_id, evidence_json, created_at_ms) VALUES ('policy_erase', ?, ?, ?)").run(gid, JSON.stringify(wireSettings), BigInt(nowMs));
					} else {
						batch.push({ action: "server_settings", settings: wireSettings });
					}
				}
				this.emitConsentBatch(p.guildId, batch, nowMs);
			} else if (!existing) {
				this.db.query("INSERT OR IGNORE INTO guilds (guild_id, name, owner_id, consent_state, updated_at_ms) VALUES (?, ?, ?, 'pending', ?)")
					.run(gid, p.name ?? "", parseOptionalSnowflake(p.ownerId), BigInt(nowMs));
			} else if (existing.state === ACTIVE && (existing.policy.deletePolicy !== policy.deletePolicy || existing.policy.memberMode !== policy.memberMode)) {
				if (wireSettings.deleted_messages === "physical_erase") {
					this.db.query("INSERT INTO bot_pending_erasures (kind, guild_id, evidence_json, created_at_ms) VALUES ('policy_erase', ?, ?, ?)").run(gid, JSON.stringify(wireSettings), BigInt(nowMs));
				} else {
					this.emitConsent(p.guildId, { action: "server_settings", settings: wireSettings }, nowMs);
				}
			}
			return r;
		})();
		this.drainPendingErasures();
		return this.rowToGuild(row);
	}

	setNotice(guildId: Snowflake, channelId: Snowflake, messageId: Snowflake): void { this.db.query("UPDATE bot_guild_control SET notice_channel_id = ?, notice_message_id = ? WHERE guild_id = ?").run(parseSnowflake(channelId), parseSnowflake(messageId), parseSnowflake(guildId)); }

	activateGuild(guildId: Snowflake, confirmedBy: Snowflake, channels: Snowflake[], expiresAtMs: number | null): void {
		const sorted = [...new Set(channels)].sort(), nowMs = Date.now(), gid = parseSnowflake(guildId);
		this.db.transaction(() => {
			this.db.query("UPDATE bot_guild_control SET state = ?, confirmed_by = ?, confirmed_at_ms = ?, expires_at_ms = ?, confirmed_channels_json = ? WHERE guild_id = ?")
				.run(ACTIVE, parseSnowflake(confirmedBy), BigInt(nowMs), expiresAtMs === null ? null : BigInt(Math.trunc(expiresAtMs)), JSON.stringify(sorted), gid);
			const ctrl = this.guildControl(guildId)!;
			this.emitConsentBatch(guildId, [
				{
					action: "server_activated",
					confirmed_channel_ids: sorted,
					...(ctrl.policy.mode === "personal" ? { reason: "personal_manifest" } : {}),
				},
				{ action: "server_settings", settings: toWireConsentSettings(allGuildSettings(ctrl), ctrl.policy) },
			], nowMs);
		})();
		this.recoverCoreCheckpointIfPending();
	}

	setConfirmedChannels(guildId: Snowflake, channels: Snowflake[]): void {
		const sorted = [...new Set(channels)].sort(), gid = parseSnowflake(guildId);
		this.db.transaction(() => {
			this.db.query("UPDATE bot_guild_control SET confirmed_channels_json = ? WHERE guild_id = ?").run(JSON.stringify(sorted), gid);
			this.db.query("DELETE FROM guild_confirmed_channels WHERE guild_id = ?").run(gid);
			for (const ch of sorted) this.db.query("INSERT OR IGNORE INTO guild_confirmed_channels (guild_id, channel_id) VALUES (?, ?)").run(gid, parseSnowflake(ch));
		})();
	}

	removeConfirmedChannel(guildId: Snowflake, channelId: Snowflake): void {
		const ctrl = this.guildControl(guildId);
		if (!ctrl || !ctrl.channels.has(channelId)) return;
		ctrl.channels.delete(channelId);
		this.setConfirmedChannels(guildId, [...ctrl.channels]);
	}

	setGuildSetting(guild: GuildControl, name: string, value: string): void {
		if (!SETTINGS_OPTIONS[name]?.includes(value)) throw new RangeError(`${name}=${value}`);
		const settings = { ...allGuildSettings(guild), [name]: value };
		const wireSettings = toWireConsentSettings(settings, guild.policy);
		const gid = parseSnowflake(guild.guildId);
		const nowMs = Date.now();
		this.db.transaction(() => {
			this.db.query("UPDATE bot_guild_control SET settings_json = ? WHERE guild_id = ?").run(JSON.stringify(settings), gid);
			if (wireSettings.deleted_messages === "physical_erase") {
				this.db.query("INSERT INTO bot_pending_erasures (kind, guild_id, evidence_json, created_at_ms) VALUES ('policy_erase', ?, ?, ?)").run(gid, JSON.stringify(wireSettings), BigInt(nowMs));
			} else {
				this.emitConsent(guild.guildId, { action: "server_settings", settings: wireSettings }, nowMs);
			}
		})();
		this.drainPendingErasures();
	}

	pauseGuild(guildId: Snowflake, reason = "owner"): void { this.erase({ kind: "guild", guildId, action: "server_paused", reason }); }
	leaveGuild(guildId: Snowflake): void { this.erase({ kind: "guild", guildId, action: "server_left" }); }
	withdrawMember(guildId: Snowflake, userId: Snowflake, evidence: Record<string, unknown>, setBy?: Snowflake | null): boolean { return this.erase({ kind: "member", guildId, userId, setBy, evidence }) > 0; }
	optOutMember(guildId: Snowflake, userId: Snowflake, setBy: Snowflake, evidence: Record<string, unknown>): boolean { return this.erase({ kind: "member", guildId, userId, setBy, evidence }) > 0; }

	optInMember(guildId: Snowflake, userId: Snowflake, actorId: Snowflake, evidence: Record<string, unknown>): { ok: boolean; reason?: string } {
		const prev = this.consentOf(guildId, userId);
		if (actorId !== userId && prev?.choice === WITHHOLD && (!prev.setBy || prev.setBy === userId)) {
			return { ok: false, reason: "self_opted_out" };
		}
		const gid = parseSnowflake(guildId), uid = parseSnowflake(userId), nowMs = Date.now();
		this.db.transaction(() => {
			this.db.query("DELETE FROM consent_withheld WHERE guild_id = ? AND user_id = ?").run(gid, uid);
			this.db.query("DELETE FROM messages WHERE guild_id = ? AND author_id = ? AND state = 2").run(gid, uid);
			this.db.query("DELETE FROM bot_sharing WHERE guild_id = ? AND user_id = ? AND choice = ?").run(gid, uid, WITHHOLD);
			this.db.query("INSERT INTO bot_sharing_log (guild_id, user_id, choice, decided_at_ms, evidence_json) VALUES (?, ?, 'opt_in', ?, ?)").run(gid, uid, BigInt(nowMs), JSON.stringify({ ...evidence, actor_id: actorId }));
		})();
		return { ok: true };
	}

	forgetMember(userId: Snowflake): number { return this.erase({ kind: "user", userId }); }

	endExpiredTrials(): Snowflake[] {
		const ids = this.db.query<{ guild_id: bigint }, [string, bigint]>("SELECT guild_id FROM bot_guild_control WHERE policy_mode = 'shared' AND state = ? AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?").all(ACTIVE, BigInt(Date.now())).map((r) => formatSnowflake(r.guild_id));
		for (const id of ids) this.pauseGuild(id, "period-ended");
		return ids;
	}

	consentOf(guildId: Snowflake, userId: Snowflake): ConsentRecord | null {
		const row = this.db.query<{ choice: string; decided_at_ms: bigint; channels_json: string; set_by: bigint | null }, [bigint, bigint]>("SELECT choice, decided_at_ms, channels_json, set_by FROM bot_sharing WHERE guild_id = ? AND user_id = ?").get(parseSnowflake(guildId), parseSnowflake(userId));
		return row ? { choice: row.choice, decidedAtMs: num(row.decided_at_ms), channels: new Set(JSON.parse(row.channels_json || "[]") as Snowflake[]), setBy: row.set_by != null ? formatSnowflake(row.set_by) : null } : null;
	}
	hasAuthorConsent(ctrl: GuildControl, confirmedId: Snowflake, userId: Snowflake | null | undefined): boolean {
		if (ctrl.policy.memberMode === "all") return !userId || !this.isMemberWithheld(ctrl.guildId, userId);
		if (!userId) return false;
		const c = this.consentOf(ctrl.guildId, userId);
		if (ctrl.policy.memberMode === "opt-out") return c?.choice !== WITHHOLD;
		return c?.choice === SHARE && c.channels.has(confirmedId);
	}

	choiceOf(guildId: Snowflake, userId: Snowflake): string | null { return this.consentOf(guildId, userId)?.choice ?? null; }
	sharersOf(guildId: Snowflake): SharersMap {
		return new Map(this.db.query<{ user_id: bigint; channels_json: string }, [bigint, string]>("SELECT user_id, channels_json FROM bot_sharing WHERE guild_id = ? AND choice = ? ORDER BY user_id").all(parseSnowflake(guildId), SHARE).map((r) => [formatSnowflake(r.user_id), new Set(JSON.parse(r.channels_json || "[]") as Snowflake[])]));
	}

	shareMember(guild: GuildControl, userId: Snowflake, viewableChannels: Snowflake[], evidence: Record<string, unknown>): Snowflake[] {
		const nowMs = Date.now(), gid = parseSnowflake(guild.guildId), uid = parseSnowflake(userId);
		return this.db.transaction(() => {
			const fresh = this.guildControl(guild.guildId);
			if (!fresh || !isGuildActive(fresh, nowMs)) throw new Error("Stale guild confirmation: server is not active");
			if (fresh.confirmedAtMs !== guild.confirmedAtMs) throw new Error("Stale guild confirmation: activation changed");
			const expectedChs = [...guild.channels].sort(), currentChs = [...fresh.channels].sort();
			if (expectedChs.length !== currentChs.length || expectedChs.some((c, i) => c !== currentChs[i])) {
				throw new Error("Stale guild confirmation: confirmed channels changed");
			}
			const earlier = this.consentOf(guild.guildId, userId);
			const covered = [...new Set([...(earlier?.choice === SHARE ? earlier.channels : []), ...viewableChannels])].filter((ch) => fresh.channels.has(ch)).sort();
			this.db.query("DELETE FROM messages WHERE guild_id = ? AND author_id = ? AND state = 2").run(gid, uid);
			this.db.query("INSERT INTO bot_sharing (guild_id, user_id, choice, decided_at_ms, channels_json, member_checked_at_ms, set_by) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET choice = excluded.choice, decided_at_ms = excluded.decided_at_ms, channels_json = excluded.channels_json, member_checked_at_ms = excluded.member_checked_at_ms, set_by = excluded.set_by").run(gid, uid, SHARE, BigInt(nowMs), JSON.stringify(covered), BigInt(nowMs), uid);
			this.db.query("INSERT INTO bot_sharing_log (guild_id, user_id, choice, decided_at_ms, evidence_json) VALUES (?, ?, ?, ?, ?)").run(gid, uid, SHARE, BigInt(nowMs), JSON.stringify(evidence));
			this.emitConsent(guild.guildId, { action: "member_shared", user_id: userId, confirmed_channel_ids: covered }, nowMs);
			return covered;
		})();
	}

	sharersToCheck(guildId: Snowflake, limit: number): Snowflake[] { return this.db.query<{ user_id: bigint }, [bigint, string, number]>("SELECT user_id FROM bot_sharing WHERE guild_id = ? AND choice = ? ORDER BY member_checked_at_ms ASC, user_id ASC LIMIT ?").all(parseSnowflake(guildId), SHARE, limit).map((r) => formatSnowflake(r.user_id)); }
	markMemberChecked(guildId: Snowflake, userId: Snowflake): void { this.db.query("UPDATE bot_sharing SET member_checked_at_ms = ? WHERE guild_id = ? AND user_id = ?").run(BigInt(Date.now()), parseSnowflake(guildId), parseSnowflake(userId)); }

	purgeExpiredRecords(retentionDays: number): void {
		const cutoff = BigInt(Date.now() - retentionDays * 86_400_000);
		this.db.transaction(() => {
			this.db.query("DELETE FROM bot_sharing_log WHERE (guild_id, user_id) IN (SELECT guild_id, user_id FROM bot_sharing WHERE choice = ? AND decided_at_ms < ?)").run(WITHHOLD, cutoff);
			const expired = this.db.query<{ guild_id: bigint }, [string, bigint]>(
				"SELECT DISTINCT guild_id FROM bot_sharing WHERE choice = ? AND decided_at_ms < ?",
			).all(WITHHOLD, cutoff);
			const remove = this.db.query("DELETE FROM bot_sharing WHERE guild_id = ? AND choice = ? AND decided_at_ms < ?");
			for (const { guild_id } of expired) {
				if (this.guildControl(formatSnowflake(guild_id))?.policy.memberMode === "opt-out") continue;
				remove.run(guild_id, WITHHOLD, cutoff);
			}
			this.db.query(
				`DELETE FROM bot_readers
				 WHERE guild_id NOT IN (SELECT guild_id FROM bot_guild_control)
				   AND COALESCE((SELECT MAX(observed_ms) FROM change_log WHERE change_log.guild_id = bot_readers.guild_id), first_read_at_ms) < ?`,
			).run(cutoff);
		})();
	}

	issueKey(userId: Snowflake, guildId: Snowflake | null, label: string | null): string {
		const rawKey = `dbk_${randomToken(32)}`;
		this.db.query("INSERT INTO bot_keys (key_hash, user_id, guild_id, label, created_at_ms) VALUES (?, ?, ?, ?, ?)").run(sha256Hex(rawKey), parseSnowflake(userId), parseOptionalSnowflake(guildId), label, BigInt(Date.now()));
		return rawKey;
	}

	authenticateKey(rawKey: string): KeyRecord | null {
		const r = this.db.query<Record<string, unknown>, [bigint, string]>("UPDATE bot_keys SET last_used_at_ms = ? WHERE key_hash = ? AND revoked_at_ms IS NULL RETURNING key_hash, user_id, guild_id, label").get(BigInt(Date.now()), sha256Hex(rawKey));
		return r ? { keyHash: String(r.key_hash), userId: idStr(r.user_id), guildId: r.guild_id != null ? idStr(r.guild_id) : null, label: (r.label as string | null) ?? null } : null;
	}

	keysHeldCount(userId: Snowflake): number {
		const uid = parseSnowflake(userId);
		let total = num(this.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM bot_keys WHERE user_id = ? AND revoked_at_ms IS NULL").get(uid)!.n);
		try { total += num(this.db.query<{ n: bigint }, [bigint]>("SELECT COUNT(*) AS n FROM bot_oauth_grants WHERE user_id = ? AND revoked_at_ms IS NULL").get(uid)!.n); } catch {}
		return total;
	}

	listKeys() {
		return this.db.query<Record<string, unknown>, []>("SELECT key_hash, user_id, guild_id, label, last_used_at_ms, revoked_at_ms FROM bot_keys ORDER BY created_at_ms").all().map((r) => ({
			id: String(r.key_hash).slice(0, 12), userId: idStr(r.user_id), guildId: r.guild_id != null ? idStr(r.guild_id) : null,
			label: (r.label as string | null) ?? null, lastUsedMs: r.last_used_at_ms != null ? num(r.last_used_at_ms) : null, revoked: r.revoked_at_ms !== null,
		}));
	}

	revokeUserCredentials(userId: Snowflake): number {
		const uid = parseSnowflake(userId), now = BigInt(Date.now());
		return this.db.transaction(() => {
			this.tryDelete("DELETE FROM bot_oauth_approvals WHERE user_id = ?", uid);
			this.tryDelete("DELETE FROM bot_oauth_codes WHERE user_id = ?", uid);
			return this.db.query("UPDATE bot_keys SET revoked_at_ms = ? WHERE user_id = ? AND revoked_at_ms IS NULL").run(now, uid).changes
				+ this.tryDelete("UPDATE bot_oauth_grants SET revoked_at_ms = ? WHERE user_id = ? AND revoked_at_ms IS NULL", now, uid);
		})();
	}

	noteReader(userId: Snowflake, guildId: Snowflake): void { this.db.query("INSERT OR IGNORE INTO bot_readers (user_id, guild_id, first_read_at_ms) VALUES (?, ?, ?)").run(parseSnowflake(userId), parseSnowflake(guildId), BigInt(Date.now())); }
	readGuildsOf(userId: Snowflake): Snowflake[] { return this.db.query<{ guild_id: bigint }, [bigint]>("SELECT guild_id FROM bot_readers WHERE user_id = ? ORDER BY guild_id").all(parseSnowflake(userId)).map((r) => formatSnowflake(r.guild_id)); }
	consentSequence(guildId: Snowflake): bigint {
		const gid = parseSnowflake(guildId);
		const cl = this.db.query<{ seq: bigint }, [bigint]>(
			"SELECT seq FROM change_log WHERE guild_id = ? AND kind IN ('member_shared','author_withdraw','server_activated','server_paused','server_left','server_settings') ORDER BY seq DESC LIMIT 1",
		).get(gid)?.seq ?? 0n;
		const sl = this.db.query<{ seq: bigint }, [bigint]>("SELECT COALESCE(MAX(seq), 0) AS seq FROM bot_sharing_log WHERE guild_id = ?").get(gid)?.seq ?? 0n;
		return cl + sl;
	}
	lastChangeSeq(guildId: Snowflake): number { return num(this.db.query<{ seq: bigint }, [bigint]>("SELECT COALESCE(MAX(seq), 0) AS seq FROM change_log WHERE guild_id = ?").get(parseSnowflake(guildId))!.seq); }

	changesSince(currentGuildIds: Snowflake[], formerGuildIds: Snowflake[], afterSeq: number, limit: number) {
		const curUnique = [...new Set(currentGuildIds)].sort();
		const curSet = new Set(curUnique);
		const formerUnique = [...new Set(formerGuildIds)].filter((id) => !curSet.has(id)).sort();
		if (!curUnique.length && !formerUnique.length) return [];
		const kindMap: Record<string, string> = { member_shared: "member-shared", author_withdraw: "member-withheld", server_activated: "server-activated", server_paused: "server-paused", server_left: "server-left", server_settings: "server-settings" };
		const clauses: string[] = [];
		const params: (bigint | number)[] = [afterSeq];
		if (curUnique.length) {
			clauses.push(`(guild_id IN (${curUnique.map(() => "?").join(",")}) AND kind IN ('member_shared','author_withdraw','server_activated','server_paused','server_left','server_settings'))`);
			params.push(...curUnique.map((id) => parseSnowflake(id)));
		}
		if (formerUnique.length) {
			clauses.push(`(guild_id IN (${formerUnique.map(() => "?").join(",")}) AND kind IN ('author_withdraw','server_paused','server_left'))`);
			params.push(...formerUnique.map((id) => parseSnowflake(id)));
		}
		params.push(limit);
		const rows = this.db.query<{ seq: bigint; guild_id: bigint; kind: string; author_id: bigint | null; detail_json: string | null; observed_ms: bigint }, (bigint | number)[]>(
			`SELECT seq, guild_id, kind, author_id, detail_json, observed_ms FROM change_log WHERE seq > ? AND (${clauses.join(" OR ")}) ORDER BY seq ASC LIMIT ?`,
		).all(...params);
		return rows.map((r) => {
			const gid = formatSnowflake(r.guild_id), isCurrent = curSet.has(gid);
			return { seq: num(r.seq), guild_id: gid, kind: kindMap[r.kind] ?? r.kind, at: num(r.observed_ms) / 1000, ...(r.author_id ? { user_id: formatSnowflake(r.author_id) } : {}), ...(isCurrent && r.kind === "server_settings" && r.detail_json ? (JSON.parse(r.detail_json) as Record<string, unknown>) : {}) };
		});
	}

	recordSyncRefusal(guildId: Snowflake, channelId: Snowflake | null, kind: string, reason: string): void {
		const now = BigInt(Date.now());
		this.db.query("INSERT INTO bot_sync_refusals (guild_id, channel_id, kind, reason, count, first_at_ms, last_at_ms, resolved_at_ms) VALUES (?, ?, ?, ?, 1, ?, ?, NULL) ON CONFLICT(guild_id, channel_id, kind) DO UPDATE SET reason = excluded.reason, count = bot_sync_refusals.count + 1, last_at_ms = excluded.last_at_ms, resolved_at_ms = NULL")
			.run(parseSnowflake(guildId), channelId ? parseSnowflake(channelId) : 0n, kind, reason.slice(0, 240), now, now);
	}
	resolveSyncRefusals(guildId: Snowflake, channelId?: Snowflake | null): number {
		const now = BigInt(Date.now());
		return channelId !== undefined
			? this.db.query("UPDATE bot_sync_refusals SET resolved_at_ms = ? WHERE guild_id = ? AND channel_id = ? AND resolved_at_ms IS NULL").run(now, parseSnowflake(guildId), channelId ? parseSnowflake(channelId) : 0n).changes
			: this.db.query("UPDATE bot_sync_refusals SET resolved_at_ms = ? WHERE guild_id = ? AND resolved_at_ms IS NULL").run(now, parseSnowflake(guildId)).changes;
	}
	isMemberWithheld(guildId: Snowflake, userId: Snowflake): boolean {
		const gid = parseSnowflake(guildId), uid = parseSnowflake(userId);
		if (this.db.query("SELECT 1 FROM consent_withheld WHERE guild_id = ? AND user_id = ? LIMIT 1").get(gid, uid)) return true;
		const row = this.db.query<{ choice: string }, [bigint, bigint]>("SELECT choice FROM bot_sharing WHERE guild_id = ? AND user_id = ?").get(gid, uid);
		return row?.choice === WITHHOLD;
	}

	isKnownGuildMember(guildId: Snowflake, userId: Snowflake): boolean {
		const gid = parseSnowflake(guildId), uid = parseSnowflake(userId);
		const epochRow = this.db.query<{ present: bigint }, [bigint, bigint]>(
			`SELECT emr.present FROM epoch_member_roles emr
			 JOIN permission_epochs pe ON pe.epoch_id = emr.epoch_id
			 WHERE pe.guild_id = ? AND emr.user_id = ?
			 ORDER BY pe.effective_at_ms DESC, pe.epoch_id DESC LIMIT 1`,
		).get(gid, uid);
		if (epochRow !== null) return Number(epochRow.present) === 1;
		const ctrl = this.guildControl(guildId);
		if (ctrl?.ownerId === userId) return true;
		if (this.db.query("SELECT 1 FROM bot_sharing WHERE guild_id = ? AND user_id = ? LIMIT 1").get(gid, uid)) return true;
		if (this.db.query("SELECT 1 FROM consent_withheld WHERE guild_id = ? AND user_id = ? LIMIT 1").get(gid, uid)) return true;
		if (this.db.query("SELECT 1 FROM guild_nicks WHERE guild_id = ? AND user_id = ? LIMIT 1").get(gid, uid)) return true;
		return false;
	}

	canServeOutsideForwardAuthor(ctrl: GuildControl, confirmedChannelId: Snowflake, originAuthorId: Snowflake | null, knownMember?: boolean): boolean {
		if (!originAuthorId) return true;
		if (this.isMemberWithheld(ctrl.guildId, originAuthorId)) return false;
		const isMember = knownMember ?? this.isKnownGuildMember(ctrl.guildId, originAuthorId);
		if (!isMember) return true;
		if (ctrl.policy.memberMode === "opt-in") return this.hasAuthorConsent(ctrl, confirmedChannelId, originAuthorId);
		return true;
	}

	activeSyncRefusals(guildId?: Snowflake) {
		const rows = guildId
			? this.db.query<Record<string, unknown>, [bigint]>("SELECT * FROM bot_sync_refusals WHERE guild_id = ? AND resolved_at_ms IS NULL ORDER BY last_at_ms DESC").all(parseSnowflake(guildId))
			: this.db.query<Record<string, unknown>, []>("SELECT * FROM bot_sync_refusals WHERE resolved_at_ms IS NULL ORDER BY last_at_ms DESC").all();
		return rows.map((r) => ({ guildId: idStr(r.guild_id), channelId: (r.channel_id as bigint) === 0n ? null : idStr(r.channel_id), kind: String(r.kind), reason: String(r.reason), count: num(r.count), firstAtMs: num(r.first_at_ms), lastAtMs: num(r.last_at_ms) }));
	}
}
