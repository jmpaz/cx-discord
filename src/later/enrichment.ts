import { parseSnowflake, type Snowflake } from "../snowflake.ts";
import type { DiscordStore } from "../store.ts";
import { normalizeTimestampMs, type WireEventBase } from "../wire.ts";

/** Optional [LATER] attachment enrichment event, strictly outside core's wire union and schema. */
export type AttachmentMediaEvent = WireEventBase & {
	kind: "attachment_media";
	channel_id: Snowflake;
	message_id: Snowflake;
	attachment_id: Snowflake;
	state: "retained" | "unavailable" | "expired";
	sha256?: string;
	content_type?: string;
	byte_size?: number;
	description?: string;
	transcript?: string;
	model?: string;
	prompt_version?: string;
	metadata?: Record<string, unknown>;
	reason?: string;
};

export type AttachmentMediaRecord = {
	channelId: bigint;
	messageId: bigint;
	attachmentId: bigint;
	state: "retained" | "unavailable" | "expired";
	sha256: string | null;
	contentType: string | null;
	byteSize: number | null;
	description: string | null;
	transcript: string | null;
	model: string | null;
	promptVersion: string | null;
	metadata: Record<string, unknown> | null;
	reason: string | null;
	observedAtMs: number;
};

const ENRICHMENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS attachment_media (
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	attachment_id INTEGER NOT NULL,
	state TEXT NOT NULL,
	sha256 TEXT,
	content_type TEXT,
	byte_size INTEGER,
	description TEXT,
	transcript TEXT,
	model TEXT,
	prompt_version TEXT,
	metadata_json TEXT,
	reason TEXT,
	observed_ms INTEGER NOT NULL,
	PRIMARY KEY (channel_id, message_id, attachment_id)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS attachment_media_cascade_delete
AFTER DELETE ON attachments
BEGIN
	DELETE FROM attachment_media
	WHERE channel_id = OLD.channel_id
	  AND message_id = OLD.message_id
	  AND attachment_id = OLD.attachment_id;
END;
`;

export function validateAttachmentMediaEvent(raw: Record<string, unknown>): AttachmentMediaEvent {
	if (raw.kind !== "attachment_media") throw new Error("Expected attachment_media event");
	parseSnowflake(raw.channel_id, "attachment_media.channel_id");
	parseSnowflake(raw.message_id, "attachment_media.message_id");
	parseSnowflake(raw.attachment_id, "attachment_media.attachment_id");
	if (!["retained", "unavailable", "expired"].includes(String(raw.state))) {
		throw new Error("Invalid attachment_media.state");
	}
	const observed_at_ms = normalizeTimestampMs(raw.observed_at_ms, "attachment_media.observed_at_ms");
	return { ...(raw as AttachmentMediaEvent), observed_at_ms };
}

/** Optional additive media enrichment store sharing a DiscordStore database without coupling core to media storage. */
export class AttachmentMediaStore {
	constructor(private readonly store: DiscordStore) {
		if (!store.readonly) {
			store.db.exec(ENRICHMENT_SCHEMA_SQL);
			this.ensureAdditiveColumns();
		}
	}

	private ensureAdditiveColumns(): void {
		const cols = new Set(
			this.store.db.query<{ name: string }, []>("PRAGMA table_info(attachment_media)").all().map((c) => c.name),
		);
		if (!cols.has("model")) this.store.db.exec("ALTER TABLE attachment_media ADD COLUMN model TEXT");
		if (!cols.has("prompt_version")) this.store.db.exec("ALTER TABLE attachment_media ADD COLUMN prompt_version TEXT");
		if (!cols.has("metadata_json")) this.store.db.exec("ALTER TABLE attachment_media ADD COLUMN metadata_json TEXT");
	}

	upsert(event: AttachmentMediaEvent): boolean {
		const ev = validateAttachmentMediaEvent(event);
		const chId = parseSnowflake(ev.channel_id);
		const msgId = parseSnowflake(ev.message_id);
		const attId = parseSnowflake(ev.attachment_id);
		// Respect parent attachment lifetime: reject late enrichment writes for absent, deleted, or withdrawn attachments
		const live = this.store.db.query<{ ok: bigint }, [bigint, bigint, bigint]>(`
			SELECT 1 AS ok
			FROM attachments a
			JOIN messages m ON m.channel_id = a.channel_id AND m.message_id = a.message_id
			WHERE a.channel_id = ? AND a.message_id = ? AND a.attachment_id = ? AND m.state = 0
		`).get(chId, msgId, attId);
		if (!live) return false;
		this.store.db.query(`
			INSERT OR REPLACE INTO attachment_media (
				channel_id, message_id, attachment_id, state, sha256, content_type, byte_size, description, transcript, model, prompt_version, metadata_json, reason, observed_ms
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			chId,
			msgId,
			attId,
			ev.state,
			ev.sha256 ?? null,
			ev.content_type ?? null,
			ev.byte_size !== undefined ? BigInt(ev.byte_size) : null,
			ev.description ?? null,
			ev.transcript ?? null,
			ev.model ?? null,
			ev.prompt_version ?? null,
			ev.metadata ? JSON.stringify(ev.metadata) : null,
			ev.reason ?? null,
			BigInt(ev.observed_at_ms),
		);
		if (ev.description || ev.transcript) {
			this.reindexMessage(chId, msgId);
		}
		return true;
	}

	delete(channelId: Snowflake, messageId: Snowflake, attachmentId: Snowflake): boolean {
		const chId = parseSnowflake(channelId);
		const msgId = parseSnowflake(messageId);
		const attId = parseSnowflake(attachmentId);
		const res = this.store.db.query(
			"DELETE FROM attachment_media WHERE channel_id = ? AND message_id = ? AND attachment_id = ?",
		).run(chId, msgId, attId);
		if (res.changes > 0) {
			this.reindexMessage(chId, msgId);
			return true;
		}
		return false;
	}

	private reindexMessage(chId: bigint, msgId: bigint): void {
		const allEnrichments = this.getForMessage(chId, msgId);
		const extras: string[] = [];
		for (const rec of allEnrichments) {
			const searchText = typeof rec.metadata?.searchText === "string" && rec.metadata.searchText.trim()
				? rec.metadata.searchText.trim()
				: rec.description?.trim();
			if (searchText) extras.push(searchText);
			if (rec.transcript?.trim()) extras.push(rec.transcript.trim());
		}
		this.store.reindexMessageFts(chId, msgId, extras);
	}

	getForMessage(channelId: bigint, messageId: bigint): AttachmentMediaRecord[] {
		return this.store.db.query<{
			channel_id: bigint; message_id: bigint; attachment_id: bigint; state: string;
			sha256: string | null; content_type: string | null; byte_size: bigint | null;
			description: string | null; transcript: string | null; model?: string | null;
			prompt_version?: string | null; metadata_json?: string | null; reason: string | null; observed_ms: bigint;
		}, [bigint, bigint]>(
			"SELECT * FROM attachment_media WHERE channel_id = ? AND message_id = ? ORDER BY attachment_id ASC",
		).all(channelId, messageId).map((r) => {
			let metadata: Record<string, unknown> | null = null;
			if (r.metadata_json) {
				try { metadata = JSON.parse(r.metadata_json) as Record<string, unknown>; } catch {}
			}
			return {
				channelId: r.channel_id,
				messageId: r.message_id,
				attachmentId: r.attachment_id,
				state: r.state as AttachmentMediaRecord["state"],
				sha256: r.sha256,
				contentType: r.content_type,
				byteSize: r.byte_size !== null ? Number(r.byte_size) : null,
				description: r.description,
				transcript: r.transcript,
				model: r.model ?? null,
				promptVersion: r.prompt_version ?? null,
				metadata,
				reason: r.reason,
				observedAtMs: Number(r.observed_ms),
			};
		});
	}

	/** Scrubs any media enrichments whose underlying message was deleted or withdrawn. */
	purgeOrphaned(): number {
		const res = this.store.db.query(`
			DELETE FROM attachment_media
			WHERE NOT EXISTS (
				SELECT 1 FROM attachments a
				WHERE a.channel_id = attachment_media.channel_id
				  AND a.message_id = attachment_media.message_id
				  AND a.attachment_id = attachment_media.attachment_id
			)
		`).run();
		return res.changes;
	}
}
