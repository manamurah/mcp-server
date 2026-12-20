/**
 * Upstream client for manamurah.com/api/v2/mcp/* (2.15.0).
 *
 * Every failure becomes a short, model-readable tool error (isError:true)
 * instead of a JSON-RPC protocol error. The upstream body is never echoed to
 * the client; a truncated copy goes to the Worker log instead.
 *
 * Cross-repo contract with manamurah.com (hooks.server.js, /api/v2/mcp/* only):
 *   x-mcp-upstream-key: <MCP_UPSTREAM_KEY>   shared secret, same value on both Workers
 *   x-mcp-caller:       <16 hex>             first 16 hex chars of
 *                                            HMAC-SHA-256(key = MCP_UPSTREAM_KEY,
 *                                            "<ipBucket(cf-connecting-ip)>|<Mcp-Session-Id>"),
 *                                            plain SHA-256 when the key is unset
 *                                            (IPv4 whole, IPv6 its /64; opaque to the site)
 * Both headers are sent ONLY when MCP_UPSTREAM_KEY is set, so the change is
 * inert until the secret exists on both sides. The raw IP never leaves this
 * Worker.
 */
import type { CallMeta } from './analytics.js';

export const UPSTREAM_TIMEOUT_MS = 10_000;
export const MAX_UPSTREAM_BYTES = 256 * 1024;
const LOG_BODY_CHARS = 300;
const UNAVAILABLE_RETRY_S = 30;

export interface ToolResult {
	content: { type: 'text'; text: string }[];
	structuredContent?: unknown;
	isError?: true;
}

export function toolError(text: string): ToolResult {
	return { content: [{ type: 'text', text }], isError: true };
}

export type UpstreamResult =
	| { ok: true; data: unknown }
	| { ok: false; text: string; errorClass: string };

/**
 * The address part of every rate-limit key. IPv4 whole; IPv6 on its /64
 * prefix, because one IPv6 host (any VPS) usually holds a whole /64 and
 * keying on the full address would hand it 2^64 buckets. IPv4-mapped IPv6
 * maps to the IPv4. Ported from the site's own rate limiter.
 */
export function ipBucket(ip: string | null | undefined): string {
	const s = String(ip ?? '').trim();
	if (!s) return 'unknown'; // one shared bucket, never a fresh one per request
	if (!s.includes(':')) return s;
	const g = expandIpv6(s);
	if (!g) return s;
	if (g.slice(0, 5).every((x) => x === '0000') && g[5] === 'ffff') {
		const n = (parseInt(g[6], 16) << 16) | parseInt(g[7], 16);
		return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
	}
	return `${g.slice(0, 4).join(':')}::/64`;
}

/** Eight 4-hex groups, or null when not parseable. */
function expandIpv6(addr: string): string[] | null {
	let a = addr.toLowerCase().split('%')[0];
	const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a); // ::ffff:1.2.3.4 tail
	if (v4) {
		const [w, x, y, z] = v4.slice(1).map(Number);
		a = a.slice(0, v4.index) + `${((w << 8) | x).toString(16)}:${((y << 8) | z).toString(16)}`;
	}
	const halves = a.split('::');
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(':') : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
	const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
	if (fill < 0) return null;
	const groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
	if (groups.length !== 8 || !groups.every((x) => /^[0-9a-f]{1,4}$/.test(x))) return null;
	return groups.map((x) => x.padStart(4, '0'));
}

/**
 * Opaque per-caller key: first 16 hex chars of HMAC-SHA-256(ip|sessionId)
 * keyed with `key` (the upstream secret), or of plain SHA-256 when no key is
 * given; pass ipBucket(ip). Keying stops anyone from recomputing a caller id
 * from a guessed IP address.
 */
export async function callerHash(ip: string, sessionId: string, key?: string): Promise<string> {
	const data = new TextEncoder().encode(`${ip}|${sessionId}`);
	let digest: ArrayBuffer;
	if (key) {
		const k = await crypto.subtle.importKey(
			'raw',
			new TextEncoder().encode(key),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign']
		);
		digest = await crypto.subtle.sign('HMAC', k, data);
	} else {
		digest = await crypto.subtle.digest('SHA-256', data);
	}
	let hex = '';
	for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, '0');
	return hex.slice(0, 16);
}

/** Largest request body the MCP endpoint reads (every argument is far smaller). */
export const MAX_REQUEST_BYTES = 64 * 1024;

/** Read at most `max` bytes of the body; null when it is larger. */
export async function readCapped(resp: Request | Response, max: number): Promise<string | null> {
	const declared = Number(resp.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > max) {
		await resp.body?.cancel();
		return null;
	}
	if (!resp.body) return '';
	const reader = resp.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const buf = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		buf.set(c, off);
		off += c.byteLength;
	}
	return new TextDecoder().decode(buf);
}

/** Retry-After as seconds: delta-seconds or an HTTP date; never shortened below what upstream asked (capped at 1 h). */
function retryAfterSeconds(header: string | null): number {
	const h = (header ?? '').trim();
	let n = /^\d+$/.test(h) ? Number(h) : NaN;
	if (!Number.isFinite(n) && h) {
		const at = Date.parse(h);
		if (Number.isFinite(at)) n = Math.ceil((at - Date.now()) / 1000);
	}
	if (!Number.isFinite(n)) return UNAVAILABLE_RETRY_S;
	return Math.min(Math.max(n, 1), 3600); // 0 / past date → 1 s
}

function unavailable(detail: string): UpstreamResult {
	return {
		ok: false,
		errorClass: 'upstream_unavailable',
		text: `manamurah.com price data is temporarily unavailable (${detail}). Retry in about ${UNAVAILABLE_RETRY_S} s.`,
	};
}

/** Pull a short human message out of an upstream JSON envelope. */
function upstreamMessage(data: unknown): string | undefined {
	if (!data || typeof data !== 'object') return undefined;
	const o = data as Record<string, unknown>;
	for (const k of ['reason', 'message', 'error']) {
		if (typeof o[k] === 'string' && o[k]) return (o[k] as string).slice(0, 300);
	}
	return undefined;
}

// Upstream `status` values that mean the CALL was wrong, not that data is
// missing. no_data / insufficient_history / missing_* stay normal results.
const BUSINESS_ERROR_STATUSES = new Set(['invalid_args', 'unknown_item']);

// basket_watch is POST (JSON body of item_codes); every other tool is GET.
const POST_TOOLS = new Set(['basket_watch']);

export interface UpstreamOptions {
	meta?: CallMeta;
	/** env.MCP_UPSTREAM_KEY — when unset, no contract headers are sent. */
	upstreamKey?: string;
	/** Opaque caller hash (see callerHash). */
	caller?: string;
}

/**
 * Call one upstream tool route. `args` must already be validated and hold
 * only declared properties (see validate.ts).
 */
export async function callUpstream(
	baseUrl: string,
	toolName: string,
	args: Record<string, unknown>,
	opts: UpstreamOptions = {}
): Promise<UpstreamResult> {
	const { meta, upstreamKey, caller } = opts;
	let url = `${baseUrl}/api/v2/mcp/${toolName}`;
	const headers: Record<string, string> = { 'User-Agent': 'manamurah-mcp-server/2.0' };
	if (upstreamKey) {
		headers['x-mcp-upstream-key'] = upstreamKey;
		if (caller) headers['x-mcp-caller'] = caller;
	}
	const init: RequestInit = { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) };
	// Never let the shared secret follow a redirect to another URL: with the
	// key set, a 3xx is returned as-is and treated as unavailable below.
	if (upstreamKey) init.redirect = 'manual';

	if (POST_TOOLS.has(toolName)) {
		init.method = 'POST';
		headers['Content-Type'] = 'application/json';
		init.body = JSON.stringify(args);
	} else {
		const qs = new URLSearchParams();
		for (const [k, v] of Object.entries(args)) {
			if (v === null || v === undefined) continue;
			qs.set(k, String(v));
		}
		const query = qs.toString();
		if (query) url = `${url}?${query}`;
	}

	let resp: Response;
	let body: string | null;
	try {
		resp = await fetch(url, init);
		if (meta) meta.backendStatus = resp.status;
		// Classify 429 / 3xx from headers alone; their bodies are not needed.
		if (resp.status === 429 || (resp.status >= 300 && resp.status < 400)) {
			await resp.body?.cancel().catch(() => {});
			body = '';
		} else {
			body = await readCapped(resp, MAX_UPSTREAM_BYTES);
		}
	} catch (err) {
		const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
		console.error(`[upstream] ${toolName} ${timedOut ? 'timeout' : 'fetch failed'}`);
		return unavailable(timedOut ? 'timed out' : 'network error');
	}

	if (body === null) {
		console.error(`[upstream] ${toolName} ${resp.status} body over ${MAX_UPSTREAM_BYTES} bytes`);
		return unavailable('response too large');
	}

	const logBody = () =>
		console.error(`[upstream] ${toolName} ${resp.status}: ${body!.slice(0, LOG_BODY_CHARS)}`);

	if (resp.status >= 300 && resp.status < 400) {
		console.error(`[upstream] ${toolName} ${resp.status} redirect not followed`);
		return unavailable(`upstream ${resp.status}`);
	}
	if (resp.status === 429) {
		console.error(`[upstream] ${toolName} 429`);
		const s = retryAfterSeconds(resp.headers.get('retry-after'));
		return {
			ok: false,
			errorClass: 'upstream_429',
			text: `manamurah.com is rate-limiting requests right now. Retry in about ${s} s.`,
		};
	}
	if (resp.status >= 500) {
		logBody();
		return unavailable(`upstream ${resp.status}`);
	}

	let data: unknown;
	try {
		data = JSON.parse(body);
	} catch {
		logBody();
		return resp.ok
			? unavailable('unreadable response')
			: { ok: false, errorClass: 'upstream_4xx', text: `Request rejected by manamurah.com (HTTP ${resp.status}).` };
	}

	if (!resp.ok) {
		return {
			ok: false,
			errorClass: 'upstream_4xx',
			text: upstreamMessage(data) ?? `Request rejected by manamurah.com (HTTP ${resp.status}).`,
		};
	}
	const status = (data as { status?: unknown } | null)?.status;
	if (typeof status === 'string' && BUSINESS_ERROR_STATUSES.has(status)) {
		return {
			ok: false,
			errorClass: 'invalid_args',
			text: `${status}: ${upstreamMessage(data) ?? 'check the arguments'}`,
		};
	}
	return { ok: true, data };
}
