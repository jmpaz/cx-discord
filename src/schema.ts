export const STORE_SCHEMA_VERSION = 2;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
) WITHOUT ROWID;

INSERT OR IGNORE INTO meta(key, value) VALUES ('store_revision', lower(hex(randomblob(16))));

CREATE TABLE IF NOT EXISTS guilds (
	guild_id INTEGER PRIMARY KEY,
	name TEXT NOT NULL,
	owner_id INTEGER,
	icon TEXT,
	consent_state TEXT NOT NULL DEFAULT 'pending',
	settings_json TEXT,
	updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS channels (
	channel_id INTEGER PRIMARY KEY,
	guild_id INTEGER,
	channel_type INTEGER NOT NULL,
	parent_id INTEGER,
	name TEXT,
	topic TEXT,
	position INTEGER,
	nsfw INTEGER NOT NULL DEFAULT 0,
	flags INTEGER NOT NULL DEFAULT 0,
	owner_id INTEGER,
	starter_message_id INTEGER,
	starter_author_id INTEGER,
	archived INTEGER,
	locked INTEGER,
	create_ms INTEGER,
	archive_ms INTEGER,
	deleted INTEGER NOT NULL DEFAULT 0,
	msg_count INTEGER NOT NULL DEFAULT 0,
	deleted_count INTEGER NOT NULL DEFAULT 0,
	thread_count INTEGER NOT NULL DEFAULT 0,
	first_msg_id INTEGER,
	last_msg_id INTEGER,
	updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_channels_guild ON channels(guild_id, deleted, last_msg_id DESC, channel_id ASC);
CREATE INDEX IF NOT EXISTS idx_channels_parent ON channels(parent_id, last_msg_id DESC);
CREATE INDEX IF NOT EXISTS idx_channels_last ON channels(deleted, last_msg_id DESC, channel_id ASC);
CREATE INDEX IF NOT EXISTS idx_channels_starter ON channels(starter_message_id) WHERE starter_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_channels_owner ON channels(guild_id, owner_id);

CREATE TABLE IF NOT EXISTS dm_recipients (
	channel_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	PRIMARY KEY (channel_id, user_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dm_user ON dm_recipients(user_id, channel_id);

CREATE TABLE IF NOT EXISTS users (
	user_id INTEGER PRIMARY KEY,
	username TEXT,
	global_name TEXT,
	avatar TEXT,
	bot INTEGER NOT NULL DEFAULT 0,
	system INTEGER NOT NULL DEFAULT 0,
	updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS guild_nicks (
	guild_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	nick TEXT,
	PRIMARY KEY (guild_id, user_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS messages (
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	guild_id INTEGER,
	author_id INTEGER,
	webhook_id INTEGER,
	message_type INTEGER NOT NULL DEFAULT 0,
	flags INTEGER NOT NULL DEFAULT 0,
	sent_ms INTEGER NOT NULL,
	edited_ms INTEGER,
	deleted_ms INTEGER,
	state INTEGER NOT NULL DEFAULT 0,
	pinned INTEGER NOT NULL DEFAULT 0,
	pinned_at_ms INTEGER,
	mention_everyone INTEGER NOT NULL DEFAULT 0,
	reply_to_channel INTEGER,
	reply_to_msg INTEGER,
	forward_origin_guild INTEGER,
	forward_origin_channel INTEGER,
	forward_origin_msg INTEGER,
	word_count INTEGER NOT NULL DEFAULT 0,
	attachment_count INTEGER NOT NULL DEFAULT 0,
	url_count INTEGER NOT NULL DEFAULT 0,
	reaction_count INTEGER NOT NULL DEFAULT 0,
	current_rev INTEGER NOT NULL DEFAULT 0,
	content_hash TEXT,
	redacted_placeholder TEXT,
	body_zstd BLOB,
	PRIMARY KEY (channel_id, message_id)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_id ON messages(message_id);
CREATE INDEX IF NOT EXISTS idx_msg_author ON messages(author_id, state, message_id, channel_id, guild_id);
CREATE INDEX IF NOT EXISTS idx_msg_guild_author ON messages(guild_id, author_id);
CREATE INDEX IF NOT EXISTS idx_msg_reply ON messages(reply_to_msg, message_id) WHERE reply_to_msg IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_msg_forward ON messages(forward_origin_msg, message_id) WHERE forward_origin_msg IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_msg_pinned ON messages(channel_id, message_id) WHERE pinned = 1;

CREATE TABLE IF NOT EXISTS message_revisions (
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	rev_seq INTEGER NOT NULL,
	guild_id INTEGER,
	author_id INTEGER,
	edited_ms INTEGER,
	observed_ms INTEGER NOT NULL,
	witness_id INTEGER NOT NULL,
	content_hash TEXT NOT NULL,
	body_zstd BLOB,
	PRIMARY KEY (channel_id, message_id, rev_seq)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_rev_guild_author ON message_revisions(guild_id, author_id);

CREATE TABLE IF NOT EXISTS inline_quotes (
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	target_channel_id INTEGER NOT NULL,
	target_message_id INTEGER NOT NULL,
	target_guild_id INTEGER,
	target_author_id INTEGER,
	quoted_mode TEXT,
	body_zstd BLOB,
	PRIMARY KEY (channel_id, message_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_iq_target_author ON inline_quotes(target_guild_id, target_author_id);
CREATE INDEX IF NOT EXISTS idx_iq_target_msg ON inline_quotes(target_message_id);

CREATE TABLE IF NOT EXISTS forward_snapshots (
	snap_id INTEGER PRIMARY KEY AUTOINCREMENT,
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	snap_idx INTEGER NOT NULL,
	origin_guild_id INTEGER,
	origin_channel_id INTEGER,
	origin_message_id INTEGER,
	origin_author_id INTEGER,
	state INTEGER NOT NULL DEFAULT 0,
	body_zstd BLOB,
	UNIQUE (channel_id, message_id, snap_idx)
);

CREATE INDEX IF NOT EXISTS idx_fs_msg ON forward_snapshots(channel_id, message_id);
CREATE INDEX IF NOT EXISTS idx_fs_origin_author ON forward_snapshots(origin_guild_id, origin_author_id);
CREATE INDEX IF NOT EXISTS idx_fs_origin_msg ON forward_snapshots(origin_message_id);

CREATE TABLE IF NOT EXISTS attachments (
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	attachment_id INTEGER NOT NULL,
	guild_id INTEGER,
	author_id INTEGER,
	filename TEXT NOT NULL,
	content_type TEXT,
	size INTEGER,
	width INTEGER,
	height INTEGER,
	description TEXT,
	url_clean TEXT,
	proxy_url_clean TEXT,
	duration_secs REAL,
	waveform TEXT,
	voice INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (channel_id, message_id, attachment_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_att_guild_author ON attachments(guild_id, author_id);

CREATE TABLE IF NOT EXISTS mentions (
	target_kind INTEGER NOT NULL,
	target_id INTEGER NOT NULL,
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	PRIMARY KEY (target_kind, target_id, message_id, channel_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_mentions_msg ON mentions(channel_id, message_id);

CREATE TABLE IF NOT EXISTS urls (
	url_key TEXT NOT NULL,
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	field TEXT NOT NULL,
	subfield TEXT NOT NULL,
	guild_id INTEGER,
	author_id INTEGER,
	origin_message_id INTEGER,
	span_start INTEGER,
	span_end INTEGER,
	passage TEXT,
	PRIMARY KEY (url_key, message_id, channel_id, field, subfield)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_urls_msg ON urls(channel_id, message_id);
CREATE INDEX IF NOT EXISTS idx_urls_guild_author ON urls(guild_id, author_id);
CREATE INDEX IF NOT EXISTS idx_urls_origin_msg ON urls(origin_message_id) WHERE origin_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS channel_author_stats (
	channel_id INTEGER NOT NULL,
	author_key INTEGER NOT NULL,
	webhook_flag INTEGER NOT NULL DEFAULT 0,
	guild_id INTEGER,
	live_count INTEGER NOT NULL DEFAULT 0,
	first_msg_id INTEGER,
	last_msg_id INTEGER,
	PRIMARY KEY (channel_id, author_key, webhook_flag)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS citations (
	target_channel_id INTEGER NOT NULL,
	target_message_id INTEGER NOT NULL,
	source_channel_id INTEGER NOT NULL,
	source_message_id INTEGER NOT NULL,
	source_guild_id INTEGER,
	source_author_id INTEGER,
	PRIMARY KEY (target_channel_id, target_message_id, source_message_id, source_channel_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_cit_source ON citations(source_channel_id, source_message_id);
CREATE INDEX IF NOT EXISTS idx_cit_author ON citations(source_guild_id, source_author_id);

CREATE TABLE IF NOT EXISTS reactions_meta (
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	emoji_key TEXT NOT NULL,
	mode INTEGER NOT NULL,
	count INTEGER NOT NULL,
	burst_count INTEGER NOT NULL DEFAULT 0,
	me INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (channel_id, message_id, emoji_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS reaction_users (
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	emoji_key TEXT NOT NULL,
	user_id INTEGER NOT NULL,
	burst INTEGER NOT NULL DEFAULT 0,
	observed_ms INTEGER NOT NULL,
	PRIMARY KEY (channel_id, message_id, emoji_key, user_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_ru_user ON reaction_users(user_id, channel_id, message_id);

CREATE TABLE IF NOT EXISTS witnesses (
	witness_id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL UNIQUE,
	kind TEXT NOT NULL,
	account_id INTEGER,
	endpoint TEXT,
	connector_account TEXT
);

CREATE TABLE IF NOT EXISTS message_witnesses (
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	witness_id INTEGER NOT NULL,
	first_observed_ms INTEGER NOT NULL,
	last_observed_ms INTEGER NOT NULL,
	PRIMARY KEY (channel_id, message_id, witness_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS channel_witnesses (
	channel_id INTEGER NOT NULL,
	witness_id INTEGER NOT NULL,
	PRIMARY KEY (channel_id, witness_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS coverage_spans (
	channel_id INTEGER NOT NULL,
	witness_id INTEGER NOT NULL,
	low_msg_id INTEGER NOT NULL,
	high_msg_id INTEGER NOT NULL,
	reaches_start INTEGER NOT NULL,
	reaches_head INTEGER NOT NULL,
	complete INTEGER NOT NULL,
	reason TEXT,
	observed_ms INTEGER NOT NULL,
	PRIMARY KEY (channel_id, witness_id, low_msg_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS consent_grants (
	guild_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	channel_id INTEGER NOT NULL,
	granted_at_ms INTEGER NOT NULL,
	PRIMARY KEY (guild_id, user_id, channel_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS consent_withheld (
	guild_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	withheld_at_ms INTEGER NOT NULL,
	PRIMARY KEY (guild_id, user_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS guild_confirmed_channels (
	guild_id INTEGER NOT NULL,
	channel_id INTEGER NOT NULL,
	PRIMARY KEY (guild_id, channel_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS permission_epochs (
	epoch_id INTEGER PRIMARY KEY AUTOINCREMENT,
	guild_id INTEGER NOT NULL,
	effective_at_ms INTEGER NOT NULL,
	complete INTEGER NOT NULL,
	observed_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pe_guild_time ON permission_epochs(guild_id, effective_at_ms, epoch_id);

CREATE TABLE IF NOT EXISTS epoch_roles (
	epoch_id INTEGER NOT NULL,
	role_id INTEGER NOT NULL,
	name TEXT NOT NULL,
	permissions INTEGER NOT NULL,
	position INTEGER NOT NULL,
	managed INTEGER NOT NULL DEFAULT 0,
	deleted INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (epoch_id, role_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS epoch_member_roles (
	epoch_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	present INTEGER NOT NULL,
	role_ids_json TEXT NOT NULL,
	PRIMARY KEY (epoch_id, user_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS epoch_overwrites (
	epoch_id INTEGER NOT NULL,
	channel_id INTEGER NOT NULL,
	target_id INTEGER NOT NULL,
	target_type INTEGER NOT NULL,
	allow INTEGER NOT NULL,
	deny INTEGER NOT NULL,
	PRIMARY KEY (epoch_id, channel_id, target_id, target_type)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS epoch_thread_members (
	epoch_id INTEGER NOT NULL,
	thread_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	present INTEGER NOT NULL,
	PRIMARY KEY (epoch_id, thread_id, user_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS change_log (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	observed_ms INTEGER NOT NULL,
	kind TEXT NOT NULL,
	guild_id INTEGER,
	channel_id INTEGER,
	message_id INTEGER,
	author_id INTEGER,
	detail_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_cl_time ON change_log(observed_ms, seq);

CREATE TABLE IF NOT EXISTS deleted_messages (
	channel_id INTEGER NOT NULL,
	message_id INTEGER NOT NULL,
	guild_id INTEGER,
	deleted_ms INTEGER NOT NULL,
	PRIMARY KEY (channel_id, message_id)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_deleted_msg_id ON deleted_messages(message_id);
CREATE INDEX IF NOT EXISTS idx_deleted_msg_guild ON deleted_messages(guild_id) WHERE guild_id IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(
	content,
	content='',
	contentless_delete=1,
	tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS fwd_fts USING fts5(
	content,
	content='',
	contentless_delete=1,
	tokenize='unicode61'
);
`;
