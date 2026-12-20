/**
 * Workers Analytics Engine telemetry for the MCP protocol boundary.
 *
 * One datapoint per JSON-RPC request (100% sampled — volume is low and
 * every call is high-signal). Never throws: a telemetry failure must
 * never break a tool call.
 *
 * Dataset: `manamurah_mcp` (binding `WAE`, see wrangler.toml). Created
 * implicitly on first write.
 *
 * Privacy: tool *arguments* and *response payloads* are never recorded.
 * Only the method label, tool name, outcome, latency, coarse error class,
 * the calling client name and version (from `initialize`; characters outside
 * letters, digits and ._ /@()+- are dropped, and an email-shaped value is
 * stored as '<email>'), the User-Agent (control characters and <> dropped),
 * and the resolved resource, prompt and completion-ref names are captured.
 *
 * Schema (WAE SQL exposes blobs/doubles 1-indexed):
 *
 *   index1            tool name (tools/call) or method otherwise  [GROUP BY key]
 *   blob1  method     'initialize' | 'tools/list' | 'tools/call' | 'ping' |
 *                     'prompts/list' | 'resources/list' | '<parse_error>' |
 *                     HTTP refusals (2.15.1): '<http_403_origin>' (blob5 = the
 *                     Origin's class: known-host | localhost | extension | null |
 *                     invalid | other) | '<http_405>' |
 *                     '<http_400_version>'
 *                     (blob6 = the rejected MCP-Protocol-Version if it is a
 *                     published revision, else newer-date | older-date |
 *                     other-date | empty | invalid) |
 *                     HTTP refusals (2.16.0): '<http_413>' (body over 64 KiB) |
 *                     '<batch>' (JSON-RPC array) | '<not_object>' (a JSON
 *                     string, number, boolean or null). Any other method is
 *                     stored as '<other>' or 'notifications/<other>', never
 *                     the caller's text; an object refused as a bad envelope
 *                     (jsonrpc missing or not "2.0", method missing, empty or
 *                     non-string, or id null or not a string or number) is also
 *                     '<other>' (outcome error, -32600).
 *                     Refusal points carry no user agent.
 *   blob2  tool       tool name for tools/call, else '-'
 *   blob3  outcome    'ok' | 'error'
 *   blob4  err_class  '-' | 'parse' | 'method_not_found' | 'invalid_params' |
 *                     'internal' | 'rpc_error' | isError tool results (2.15.0):
 *                     'invalid_args' | 'upstream_unavailable' | 'upstream_429' |
 *                     'upstream_4xx' | 'rate_limited_caller' |
 *                     'rate_limited_ip' | 'rate_limited_global' (2.15.1;
 *                     'rate_limited' before)
 *   blob5  client     MCP clientInfo.name from initialize, else '-'
 *   blob6  client_ver MCP clientInfo.version from initialize, else '-'
 *   blob7  user_agent control characters and <> dropped, truncated to 128 chars, else '-'
 *   blob8  resource   resolved resource name (resources/read), else '-'
 *   blob9  prompt     resolved prompt name (prompts/get), else '-'
 *   blob10 completion completion ref `prompt:<name>#<arg>` (completion/complete), else '-'
 *   double1 latency_ms   wall-clock around handleMCP
 *   double2 backend_status  upstream /api/v2/mcp HTTP status (tools/call), else 0
 *   double3 match_count  completion match count (completion/complete); 0 = zeroMatch
 */

/** Mutable per-request context threaded through the MCP dispatch. */
export interface CallMeta {
	/** Resolved tool name (set by handleToolCall). */
	tool?: string;
	/** Resolved resource name (set by handleResourcesRead). */
	resource?: string;
	/** Resolved prompt name (set by handlePromptsGet). */
	prompt?: string;
	/** Completion ref `prompt:<name>#<arg>` (set by handleCompletion). */
	completionRef?: string;
	/** Completion match count, pre-cap (set by handleCompletion). 0 = zeroMatch. */
	matchCount?: number;
	/** Upstream /api/v2/mcp HTTP status (set by callUpstream). */
	backendStatus?: number;
	/** tools/call returned isError: low-cardinality class (set by handleToolCall / limiter). */
	toolError?: string;
}

/** Minimal structural type — decouples this module from global env typing. */
interface WaeBinding {
	writeDataPoint: (point: {
		indexes?: string[];
		blobs?: string[];
		doubles?: number[];
	}) => void;
}

export interface McpTelemetryPoint {
	method: string;
	tool?: string;
	ok: boolean;
	errorCode?: number;
	/** Overrides the class derived from errorCode (isError tool results). */
	errorClass?: string;
	backendStatus?: number;
	clientName?: string;
	clientVersion?: string;
	userAgent?: string | null;
	resource?: string;
	prompt?: string;
	completionRef?: string;
	matchCount?: number;
	latencyMs: number;
}

function trunc(s: string | null | undefined, n: number): string {
	if (!s) return '-';
	return s.length > n ? s.slice(0, n) : s;
}

/**
 * Client name/version come from the caller: keep letters, digits and a few
 * separators, then clip. An email-shaped value is stored as '<email>'.
 */
function cleanClient(s: unknown, n: number): string {
	if (typeof s !== 'string') return '-';
	const kept = s.replace(/[^A-Za-z0-9._ /@()+-]/g, '');
	// Only the first n characters are stored, so look for an email in a
	// bounded prefix: the unanchored pattern backtracks quadratically, and a
	// caller controls up to 64 KiB here.
	return /[^\s@]+@[^\s@]+\.[^\s@]+/.test(kept.slice(0, 256)) ? '<email>' : trunc(kept, n);
}

/** The User-Agent loses control characters (C0, DEL, C1) and angle brackets, then is clipped. */
function cleanUserAgent(s: string | null | undefined): string {
	return trunc(s ? s.replace(/[\p{Cc}<>]/gu, '') : s, 128);
}

/** Map a JSON-RPC error code to a coarse, low-cardinality class. */
function errClass(code: number | undefined): string {
	switch (code) {
		case undefined:
			return '-';
		case -32700:
			return 'parse';
		case -32601:
			return 'method_not_found';
		case -32602:
			return 'invalid_params';
		case -32603:
			return 'internal';
		default:
			return 'rpc_error';
	}
}

/**
 * Write one MCP usage datapoint. Silently no-ops when the WAE binding is
 * absent (local dev / unbound deploy) and swallows any write error.
 */
export function recordMcp(wae: WaeBinding | undefined, p: McpTelemetryPoint): void {
	if (!wae) return;
	try {
		const tool = p.tool || '-';
		const index = trunc(p.tool || p.method || '-', 96);
		wae.writeDataPoint({
			indexes: [index],
			blobs: [
				trunc(p.method, 64),
				tool,
				p.ok ? 'ok' : 'error',
				p.errorClass ? trunc(p.errorClass, 32) : errClass(p.errorCode),
				cleanClient(p.clientName, 64),
				cleanClient(p.clientVersion, 32),
				cleanUserAgent(p.userAgent),
				trunc(p.resource, 64),
				trunc(p.prompt, 64),
				trunc(p.completionRef, 96)
			],
			doubles: [
				Number.isFinite(p.latencyMs) ? p.latencyMs : 0,
				Number.isFinite(p.backendStatus as number) ? (p.backendStatus as number) : 0,
				Number.isFinite(p.matchCount as number) ? (p.matchCount as number) : 0
			]
		});
	} catch {
		// Telemetry must never break the request.
	}
}
