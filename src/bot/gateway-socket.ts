export interface GatewaySocketOptions {
	token: string;
	intents: number;
	resolveUrl: () => Promise<string>;
	onDispatch: (eventType: string, data: Record<string, unknown>, afterUncapturedGap: boolean) => Promise<void>;
	onError?: (err: unknown, context: string) => void;
	reconnectBaseMs?: number;
}

/** Pure Discord Gateway v10 WebSocket transport (Hello, Heartbeat/ACK, Identify, Resume, Invalid Session backoff). */
export class GatewaySocket {
	private ws: WebSocket | null = null;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private sessionId: string | null = null;
	private resumeUrl: string | null = null;
	private lastSeq: number | null = null;
	private awaitingAck = false;
	private stopped = false;
	private reconnectAttempts = 0;
	private hadUncapturedGap = false;
	private readonly readyWaiters: Array<() => void> = [];
	private readyOnce = false;

	constructor(private readonly opts: GatewaySocketOptions) {}

	async start(): Promise<void> {
		this.stopped = false;
		this.connect(await this.opts.resolveUrl());
	}

	waitUntilReady(timeoutMs = 5000): Promise<void> {
		if (this.readyOnce) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(new Error("Gateway READY timeout")), timeoutMs);
			this.readyWaiters.push(() => { clearTimeout(t); resolve(); });
		});
	}

	stop(): void {
		this.stopped = true;
		if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
		if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
		if (this.ws) { this.ws.close(1000, "shutdown"); this.ws = null; }
	}

	private connect(baseUrl: string): void {
		if (this.stopped) return;
		const ws = new WebSocket(`${baseUrl}${baseUrl.includes("?") ? "&" : "?"}v=10&encoding=json`);
		this.ws = ws;
		ws.addEventListener("message", (ev) => { void this.handlePacket(String(ev.data)).catch((err) => this.opts.onError?.(err, "gateway:packet")); });
		ws.addEventListener("close", () => {
			if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
			if (this.stopped) return;
			const delay = Math.min((this.opts.reconnectBaseMs ?? 250) * 2 ** this.reconnectAttempts++, 10_000);
			this.reconnectTimer = setTimeout(() => {
				void (async () => this.connect(this.resumeUrl ?? (await this.opts.resolveUrl())))().catch((err) => this.opts.onError?.(err, "gateway:reconnect"));
			}, delay);
		});
		ws.addEventListener("error", (err) => this.opts.onError?.(err, "gateway:socket"));
	}

	private send(packet: Record<string, unknown>): void {
		if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(packet));
	}

	private async handlePacket(raw: string): Promise<void> {
		const pkt = JSON.parse(raw) as { op: number; s?: number | null; t?: string | null; d?: unknown };
		if (typeof pkt.s === "number") this.lastSeq = pkt.s;
		if (pkt.op === 10) {
			const interval = Math.max((pkt.d as { heartbeat_interval: number }).heartbeat_interval, 1000);
			this.awaitingAck = false;
			if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = setInterval(() => {
				if (this.awaitingAck) { this.ws?.close(4000, "missed_heartbeat_ack"); return; }
				this.awaitingAck = true;
				this.send({ op: 1, d: this.lastSeq });
			}, interval);
			this.send(this.sessionId && this.lastSeq !== null
				? { op: 6, d: { token: this.opts.token, session_id: this.sessionId, seq: this.lastSeq } }
				: { op: 2, d: { token: this.opts.token, intents: this.opts.intents, properties: { os: "linux", browser: "discord-bot", device: "discord-bot" } } });
		} else if (pkt.op === 1) this.send({ op: 1, d: this.lastSeq });
		else if (pkt.op === 11) this.awaitingAck = false;
		else if (pkt.op === 7) this.ws?.close(4000, "server_reconnect");
		else if (pkt.op === 9) {
			if (!pkt.d) { this.sessionId = null; this.resumeUrl = null; this.lastSeq = null; this.hadUncapturedGap = true; }
			this.ws?.close(4000, "invalid_session");
		} else if (pkt.op === 0 && pkt.t) {
			const d = pkt.d as Record<string, unknown>;
			let gap = false;
			if (pkt.t === "READY") {
				this.sessionId = String(d.session_id ?? "");
				if (typeof d.resume_gateway_url === "string" && d.resume_gateway_url) this.resumeUrl = d.resume_gateway_url;
				this.reconnectAttempts = 0;
				this.readyOnce = true;
				while (this.readyWaiters.length) this.readyWaiters.shift()!();
				gap = this.hadUncapturedGap;
				this.hadUncapturedGap = false;
			} else if (pkt.t === "RESUMED") {
				this.reconnectAttempts = 0;
			}
			await this.opts.onDispatch(pkt.t, d, gap);
		}
	}
}
