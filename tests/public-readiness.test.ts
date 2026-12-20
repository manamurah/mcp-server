/**
 * 2.15.0 public-listing readiness: tool titles + annotations, argument
 * validation (only declared args go upstream), upstream failures as isError,
 * the manamurah.com contract headers, rate limits, Origin and
 * MCP-Protocol-Version checks, CORS, and the catalogue-build-week resource.
 * Upstream is a mocked globalThis.fetch; no network. Run: pnpm test
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';
import { readResource, RESOURCES } from '../src/resources.ts';
import { CHAINS, CATEGORIES } from '../src/generated/catalogue.ts';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

type Captured = { url: string; headers: Record<string, string>; redirect?: RequestRedirect };
const realFetch = globalThis.fetch;
let calls: Captured[] = [];

function mockUpstream(make: () => Response | Promise<Response>) {
	calls = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const h: Record<string, string> = {};
		for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
			h[k.toLowerCase()] = v;
		}
		calls.push({ url: String(input), headers: h, redirect: init?.redirect });
		return make();
	}) as typeof fetch;
}
afterEach(() => {
	globalThis.fetch = realFetch;
});

const okJson = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers },
	});

async function post(
	method: string,
	params?: unknown,
	env: unknown = {},
	headers: Record<string, string> = {}
) {
	const req = new Request('https://mcp.manamurah.com/mcp', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'user-agent': 'test/1.0',
			'cf-connecting-ip': '192.0.2.10',
			...headers,
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	});
	const resp = await worker.fetch(req, env as never);
	const text = await resp.text();
	return { resp, json: text ? (JSON.parse(text) as { result?: any; error?: any }) : {} };
}

const call = (name: string, args: unknown, env: unknown = {}, headers = {}) =>
	post('tools/call', { name, arguments: args }, env, headers);

// ── 1. titles + annotations ──

test('every tool has a title and read-only annotations', async () => {
	const { json } = await post('tools/list');
	const tools = json.result.tools as any[];
	assert.equal(tools.length, 15);
	for (const t of tools) {
		assert.ok(typeof t.title === 'string' && t.title.length > 0 && t.title !== t.name, `${t.name} title`);
		assert.deepEqual(
			t.annotations,
			{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
			`${t.name} annotations`
		);
	}
});

test('descriptions: RM + Malaysia on price tools, no "this week" wording', async () => {
	const { json } = await post('tools/list');
	for (const t of json.result.tools as any[]) {
		assert.match(t.description, /Malaysia only/, `${t.name} scope`);
		assert.doesNotMatch(t.description, /this week|current week|current-week/i, `${t.name} wording`);
		if (!['search_items', 'list_chains', 'nearby_premises'].includes(t.name)) {
			assert.match(t.description, /RM \(Malaysian ringgit\)/, `${t.name} currency`);
		}
	}
});

// ── 3. argument validation ──

test('undeclared argument (dbg) is rejected and never sent upstream', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const { json } = await call('search_items', { query: 'beras', dbg: 1 });
	assert.equal(json.result.isError, true);
	assert.match(json.result.content[0].text, /Unknown argument 'dbg'/);
	assert.equal(calls.length, 0);
});

test('out-of-range / wrong-type / enum arguments → isError, no upstream call', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	for (const [name, args] of [
		['price_history', { item_code: 1, weeks: 99 }],
		['price_history', { item_code: 'abc' }],
		['price_change', { item_code: 1, months: 2 }],
		['search_items', {}],
		['basket_watch', { item_codes: [] }],
		['search_items', { query: 'x'.repeat(65) }],
	] as const) {
		const { json } = await call(name, args);
		assert.equal(json.result?.isError, true, `${name} ${JSON.stringify(args).slice(0, 40)}`);
	}
	assert.equal(calls.length, 0);
});

test('only declared args are forwarded; numeric strings coerced; nulls dropped', async () => {
	mockUpstream(() => okJson({ status: 'ok', series: [] }));
	const { json } = await call('price_history', { item_code: '1', weeks: 4, scope: null });
	assert.equal(json.result.isError, undefined);
	const u = new URL(calls[0].url);
	assert.equal(u.pathname, '/api/v2/mcp/price_history');
	assert.deepEqual([...u.searchParams.keys()].sort(), ['item_code', 'weeks']);
	assert.equal(u.searchParams.get('item_code'), '1');
});

// ── 2. upstream failures → isError ──

test('upstream 5xx HTML → isError, body never echoed, no -32603', async () => {
	mockUpstream(() => new Response('<!doctype html><title>Internal Error</title>', { status: 500 }));
	const { json } = await call('search_items', { query: 'beras' });
	assert.equal(json.error, undefined);
	assert.equal(json.result.isError, true);
	const text = json.result.content[0].text;
	assert.match(text, /temporarily unavailable.*retry in about 30 s/i);
	assert.doesNotMatch(text, /doctype|Internal Error/i);
});

test('upstream 429 → isError with the Retry-After seconds', async () => {
	mockUpstream(() => okJson({ error: 'rate_limit_exceeded' }, 429, { 'Retry-After': '42' }));
	const { json } = await call('search_items', { query: 'beras' });
	assert.equal(json.result.isError, true);
	assert.match(json.result.content[0].text, /42 s/);
});

test('upstream timeout → isError', async () => {
	mockUpstream(() => {
		throw new DOMException('The operation timed out.', 'TimeoutError');
	});
	const { json } = await call('search_items', { query: 'beras' });
	assert.equal(json.result.isError, true);
	assert.match(json.result.content[0].text, /timed out/);
});

test('non-JSON 200 and oversize bodies → isError', async () => {
	mockUpstream(() => new Response('not json', { status: 200 }));
	let r = await call('search_items', { query: 'beras' });
	assert.equal(r.json.result.isError, true);
	mockUpstream(() => new Response('x'.repeat(300 * 1024), { status: 200 }));
	r = await call('search_items', { query: 'beras' });
	assert.equal(r.json.result.isError, true);
	assert.match(r.json.result.content[0].text, /too large/);
});

test('business error (invalid_args) and 4xx → isError with the upstream message', async () => {
	mockUpstream(() => okJson({ status: 'invalid_args', reason: 'item_code must be a positive integer' }));
	let r = await call('compare_prices', { item_code: 999999 });
	assert.equal(r.json.result.isError, true);
	assert.match(r.json.result.content[0].text, /item_code must be a positive integer/);
	mockUpstream(() => okJson({ status: 'invalid_args', reason: 'scope_value required' }, 400));
	r = await call('price_history', { item_code: 1, scope: 'state' });
	assert.equal(r.json.result.isError, true);
	assert.match(r.json.result.content[0].text, /scope_value required/);
});

test('no_data stays a normal (non-error) result', async () => {
	mockUpstream(() => okJson({ status: 'no_data', reason: 'nothing this week' }));
	const { json } = await call('compare_prices', { item_code: 1 });
	assert.equal(json.result.isError, undefined);
	assert.equal(json.result.structuredContent.status, 'no_data');
});

test('find_cheapest with no anchor → isError (not -32602)', async () => {
	const { json } = await call('find_cheapest', { state: 'Selangor' });
	assert.equal(json.result.isError, true);
});

// ── 4. contract headers ──

test('no MCP_UPSTREAM_KEY → no contract headers (inert)', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	await call('search_items', { query: 'beras' });
	assert.equal(calls[0].headers['x-mcp-upstream-key'], undefined);
	assert.equal(calls[0].headers['x-mcp-caller'], undefined);
});

test('MCP_UPSTREAM_KEY set → key + opaque 16-hex caller, never the raw IP', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	await call('search_items', { query: 'beras' }, { MCP_UPSTREAM_KEY: 'test-secret' }, {
		'mcp-session-id': 'sess-a',
	});
	const h = calls[0].headers;
	assert.equal(h['x-mcp-upstream-key'], 'test-secret');
	assert.match(h['x-mcp-caller'], /^[0-9a-f]{16}$/);
	assert.ok(!JSON.stringify(calls[0]).includes('192.0.2.10'));
	// Different session → different caller key.
	await call('search_items', { query: 'beras' }, { MCP_UPSTREAM_KEY: 'test-secret' }, {
		'mcp-session-id': 'sess-b',
	});
	assert.equal(calls.length, 2);
	assert.notEqual(calls[1].headers['x-mcp-caller'], h['x-mcp-caller']);
});

// ── 5. rate limits ──

function fakeRl(success: boolean, keys: string[] = []) {
	return {
		limit: async ({ key }: { key: string }) => {
			keys.push(key);
			return { success };
		},
	};
}

test('per-caller limit trip → isError retry ~10 s, no upstream call', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const keys: string[] = [];
	const { json } = await call('search_items', { query: 'beras' }, { TOOL_CALLER_RL: fakeRl(false, keys) });
	assert.equal(json.result.isError, true);
	assert.match(json.result.content[0].text, /10 s/);
	assert.equal(calls.length, 0);
	assert.match(keys[0], /^[0-9a-f]{16}$/);
});

test('global limit trip → isError retry ~60 s', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const keys: string[] = [];
	const { json } = await call('search_items', { query: 'beras' }, {
		TOOL_CALLER_RL: fakeRl(true),
		TOOL_GLOBAL_RL: fakeRl(false, keys),
	});
	assert.equal(json.result.isError, true);
	assert.match(json.result.content[0].text, /60 s/);
	assert.deepEqual(keys, ['global']);
});

test('a limiter trip records which tier tripped [O-R5]', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const tiers: [Record<string, unknown>, string][] = [
		[{ TOOL_CALLER_RL: fakeRl(false) }, 'rate_limited_caller'],
		[{ TOOL_CALLER_RL: fakeRl(true), TOOL_IP_RL: fakeRl(false) }, 'rate_limited_ip'],
		[{ TOOL_CALLER_RL: fakeRl(true), TOOL_IP_RL: fakeRl(true), TOOL_GLOBAL_RL: fakeRl(false) }, 'rate_limited_global'],
	];
	for (const [env, want] of tiers) {
		const points: { blobs?: string[] }[] = [];
		const WAE = { writeDataPoint: (p: { blobs?: string[] }) => points.push(p) };
		const { json } = await call('search_items', { query: 'beras' }, { ...env, WAE });
		assert.equal(json.result.isError, true, want);
		assert.equal(points.length, 1, want);
		assert.equal(points[0].blobs?.[3], want);
	}
	assert.equal(calls.length, 0);
});

test('limiters pass → upstream called; non-tool methods never hit the tool limiter', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const keys: string[] = [];
	const env = { TOOL_CALLER_RL: fakeRl(true, keys), TOOL_GLOBAL_RL: fakeRl(true, keys) };
	const { json } = await call('search_items', { query: 'beras' }, env);
	assert.equal(json.result.isError, undefined);
	assert.equal(calls.length, 1);
	keys.length = 0;
	await post('tools/list', undefined, env);
	assert.equal(keys.length, 0);
});

test('COMPLETION_RL is keyed on the caller hash, not the raw session id', async () => {
	const keys: string[] = [];
	await post(
		'completion/complete',
		{ ref: { type: 'ref/prompt', name: 'banding-bandar-vs-nasional' }, argument: { name: 'negeri', value: 'pul' } },
		{ COMPLETION_RL: fakeRl(true, keys) },
		{ 'mcp-session-id': 'client-chosen' }
	);
	assert.match(keys[0], /^[0-9a-f]{16}$/);
});

// ── 6/7. Origin, MCP-Protocol-Version, CORS, session id ──

test('Origin: absent or allowlisted passes; unknown → 403', async () => {
	assert.equal((await post('ping')).resp.status, 200);
	for (const o of ['https://claude.ai', 'https://chatgpt.com', 'https://manamurah.com', 'http://localhost:6274']) {
		assert.equal((await post('ping', undefined, {}, { origin: o })).resp.status, 200, o);
	}
	for (const o of ['https://evil.example', 'http://manamurah.com', 'https://claude.ai.evil.example', 'null']) {
		assert.equal((await post('ping', undefined, {}, { origin: o })).resp.status, 403, o);
	}
});

test('MCP-Protocol-Version: supported passes, unsupported → 400', async () => {
	for (const v of ['2025-06-18', '2024-11-05', '2025-03-26']) {
		assert.equal((await post('ping', undefined, {}, { 'mcp-protocol-version': v })).resp.status, 200, v);
	}
	const bad = await post('ping', undefined, {}, { 'mcp-protocol-version': '1900-01-01' });
	assert.equal(bad.resp.status, 400);
	assert.equal(bad.json.error.code, -32600);
	// 2025-03-26 is accepted as a header but never offered [X-C3].
	assert.doesNotMatch(bad.json.error.message, /2025-03-26/);
});

test('CORS preflight allows MCP-Protocol-Version and exposes Mcp-Session-Id', async () => {
	const resp = await worker.fetch(
		new Request('https://mcp.manamurah.com/mcp', { method: 'OPTIONS' }),
		{} as never
	);
	assert.match(resp.headers.get('access-control-allow-headers') ?? '', /MCP-Protocol-Version/);
	assert.match(resp.headers.get('access-control-expose-headers') ?? '', /Mcp-Session-Id/);
});

test('initialize issues an Mcp-Session-Id; other methods do not', async () => {
	const init = await post('initialize', { protocolVersion: '2025-06-18' });
	assert.match(init.resp.headers.get('mcp-session-id') ?? '', /^[0-9a-f-]{36}$/);
	assert.equal(init.json.result.serverInfo.version, '2.16.0');
	const ping = await post('ping');
	assert.equal(ping.resp.headers.get('mcp-session-id'), null);
});

// ── 8. catalogue build week ──

test('latest-week resource is labelled as the catalogue build week', () => {
	const res = readResource('manamurah://meta/latest-week');
	assert.ok(res.ok);
	if (!res.ok) return;
	const p = JSON.parse(res.contents[0].text);
	assert.equal(typeof p.catalogue_weekdate, 'string');
	assert.equal(p.latest_weekdate, undefined);
	assert.match(p.note, /not the latest price data/);
});

// ── review round 1 ──

test('upstream 429 is classified from headers; HTTP-date Retry-After honoured', async () => {
	mockUpstream(() => new Response('x'.repeat(300 * 1024), { status: 429, headers: { 'Retry-After': '120' } }));
	let r = await call('search_items', { query: 'beras' });
	assert.equal(r.json.result.isError, true);
	assert.match(r.json.result.content[0].text, /120 s/);
	const at = new Date(Date.now() + 90_000).toUTCString();
	mockUpstream(() => okJson({}, 429, { 'Retry-After': at }));
	r = await call('search_items', { query: 'beras' });
	const s = Number(/about (\d+) s/.exec(r.json.result.content[0].text)?.[1]);
	assert.ok(s >= 85 && s <= 91, String(s));
});

test('with the key set, redirects are not followed (secret stays on origin)', async () => {
	mockUpstream(() => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/' } }));
	const r = await call('search_items', { query: 'beras' }, { MCP_UPSTREAM_KEY: 'test-secret' });
	assert.equal(calls[0].redirect, 'manual');
	assert.equal(calls.length, 1);
	assert.equal(r.json.result.isError, true);
	mockUpstream(() => okJson({ status: 'ok' }));
	await call('search_items', { query: 'beras' });
	assert.equal(calls[0].redirect, undefined, 'no key → default redirect handling (unchanged)');
});

test('string length counts code points; a number is accepted for a string field', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const q = '\u{20000}'.repeat(64); // 64 code points, 128 UTF-16 units
	let r = await call('search_items', { query: q });
	assert.equal(r.json.result.isError, undefined);
	r = await call('price_history', { item_code: 1, scope: 'state', scope_value: 10 });
	assert.equal(r.json.result.isError, undefined);
	assert.match(calls[calls.length - 1].url, /scope_value=10/);
});

test('MCP-Protocol-Version on initialize is not rejected (negotiated in the body)', async () => {
	const r = await post('initialize', { protocolVersion: '2025-11-25' }, {}, { 'mcp-protocol-version': '2025-11-25' });
	assert.equal(r.resp.status, 200);
	assert.equal(r.json.result.protocolVersion, '2025-06-18');
});

// ── review round 2 ──

test('x-mcp-caller matches the contract, recomputed independently (node:crypto)', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	await call('search_items', { query: 'beras' }, { MCP_UPSTREAM_KEY: 'k' }, { 'mcp-session-id': 'sess-a' });
	const want = createHmac('sha256', 'k').update('192.0.2.10|sess-a', 'utf8').digest('hex').slice(0, 16);
	assert.equal(calls[0].headers['x-mcp-caller'], want);
});

test('per-IP tier: rotating session ids share one IP bucket (hashed, no raw IP)', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const ipKeys: string[] = [];
	const env = { TOOL_CALLER_RL: fakeRl(true), TOOL_IP_RL: fakeRl(true, ipKeys) };
	await call('search_items', { query: 'beras' }, env, { 'mcp-session-id': 'a' });
	await call('search_items', { query: 'beras' }, env, { 'mcp-session-id': 'b' });
	assert.equal(ipKeys.length, 2);
	assert.equal(ipKeys[0], ipKeys[1]);
	assert.match(ipKeys[0], /^ip:[0-9a-f]{16}$/);
	const keys: string[] = [];
	const { json } = await call('search_items', { query: 'beras' }, {
		TOOL_CALLER_RL: fakeRl(true),
		TOOL_IP_RL: fakeRl(false),
		TOOL_GLOBAL_RL: fakeRl(true, keys),
	});
	assert.equal(json.result.isError, true);
	assert.match(json.result.content[0].text, /60 s/);
	assert.equal(keys.length, 0, 'an IP trip does not spend the global bucket');
	assert.equal(calls.length, 2);
});

test('Retry-After 0 → about 1 s (not the 30 s fallback)', async () => {
	mockUpstream(() => okJson({}, 429, { 'Retry-After': '0' }));
	const r = await call('search_items', { query: 'beras' });
	assert.match(r.json.result.content[0].text, /about 1 s/);
});

// ── re-review 2026-12-18 ──

test('chain and category examples in tool descriptions exist in the catalogue [US-1]', async () => {
	const { json } = await post('tools/list');
	const chains = new Set(CHAINS.map((c) => c.chain));
	const cats = new Set(CATEGORIES.map((c) => c.category));
	let seen = 0;
	for (const t of json.result.tools as any[]) {
		for (const [prop, set] of [['chain', chains], ['category', cats]] as const) {
			const d: string = t.inputSchema.properties[prop]?.description ?? '';
			for (const m of d.matchAll(/'([A-Z0-9][A-Z0-9 '\-\/()]*?)'(?=[,.)\s]|$)/g)) {
				seen++;
				assert.ok(set.has(m[1]), `${t.name}.${prop} example '${m[1]}' is not in the catalogue`);
			}
		}
	}
	assert.ok(seen >= 8, `extracted ${seen} examples`);
	const { json: list } = await post('tools/list');
	const nearby = (list.result.tools as any[]).find((t) => t.name === 'nearby_premises');
	assert.doesNotMatch(nearby.description, /find_cheapest for price checks/);
	const items = RESOURCES.find((r) => r.name === 'items');
	assert.doesNotMatch(items?.description ?? '', /fuzzy/i);
});

test('chain, chain scope_value and category are canonicalised on a unique match [US-1]', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const sent = (i: number, k: string) => new URL(calls[i].url).searchParams.get(k);
	await call('find_cheapest', { item_code: 1, chain: "Lotus's" });
	assert.equal(sent(0, 'chain'), 'LOTUS');
	await call('chain_mom_movers', { chain: 'Mydin', category: 'bahan laut' });
	assert.equal(sent(1, 'chain'), 'MYDIN');
	assert.equal(sent(1, 'category'), 'BAHAN LAUT');
	await call('price_history', { item_code: 1, scope: 'chain', scope_value: 'aeon' });
	assert.equal(sent(2, 'scope_value'), 'AEON');
	await call('price_history', { item_code: 1, scope: 'state', scope_value: 'selangor' });
	assert.equal(sent(3, 'scope_value'), 'selangor', 'non-chain scope_value untouched');
	await call('nearby_premises', { latitude: 3.1, longitude: 101.6, chain: 'Kedai Baru Tiada' });
	assert.equal(sent(4, 'chain'), 'Kedai Baru Tiada', 'unknown chain passes through unchanged');
	await call('search_items', { query: 'ikan', category: 'IKAN DARAT' });
	assert.equal(sent(5, 'category'), 'IKAN DARAT');
});

test('enum values match loosely on case, - _ and spaces; empty optional strings are absent [US-2]', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const sent = (i: number, k: string) => new URL(calls[i].url).searchParams.get(k);
	let r = await call('nearby_premises', { latitude: 3.13, longitude: 101.68, chain_type: 'wet-market' });
	assert.equal(r.json.result.isError, undefined);
	assert.equal(sent(0, 'chain_type'), 'WET_MARKET');
	r = await call('fama_price_history', { item_id: 46, level: 'runcit' });
	assert.equal(sent(1, 'level'), 'RUNCIT');
	r = await call('top_movers', { chain_group: 'kedai_runcit', period: 'Monthly' });
	assert.equal(sent(2, 'chain_group'), 'kedai-runcit');
	assert.equal(sent(2, 'period'), 'monthly');
	assert.equal(calls.length, 3);
	// Still strict: no loose match → rejected; required empty → rejected.
	r = await call('nearby_premises', { latitude: 3.13, longitude: 101.68, chain_type: 'market' });
	assert.equal(r.json.result.isError, true);
	r = await call('search_items', { query: '' });
	assert.equal(r.json.result.isError, true);
	r = await call('find_cheapest', { category: '', state: ' ' });
	assert.equal(r.json.result.isError, true);
	assert.match(r.json.result.content[0].text, /find_cheapest requires either 'item_code'/);
	// Blank = absent only for free-text strings: a blank number or enum is
	// still refused, so it never silently drops a filter [O-R3].
	r = await call('find_cheapest', { item_code: 1, radius_km: '' });
	assert.equal(r.json.result.isError, true);
	r = await call('find_cheapest', { item_code: 1, latitude: '', longitude: '' });
	assert.equal(r.json.result.isError, true);
	r = await call('price_history', { item_code: 1, scope: '', scope_value: 'Selangor' });
	assert.equal(r.json.result.isError, true);
	assert.equal(calls.length, 3, 'none of the refused calls went upstream');
});

test('403 / 405 / 400 refusals each write one telemetry datapoint [US-6]', async () => {
	const points: { blobs?: string[]; doubles?: number[] }[] = [];
	const WAE = { writeDataPoint: (p: { blobs?: string[] }) => points.push(p) };
	let r = await post('ping', undefined, { WAE }, { origin: 'https://evil.example:8443', 'user-agent': 'probe/1' });
	assert.equal(r.resp.status, 403);
	assert.equal(points.length, 1);
	assert.equal(points[0].blobs?.[0], '<http_403_origin>');
	assert.equal(points[0].blobs?.[2], 'error');
	assert.equal(points[0].blobs?.[4], 'other', 'a class, never the hostname');
	assert.equal(points[0].blobs?.[6], '-', 'refusals carry no user agent');
	assert.ok(!JSON.stringify(points[0]).includes('evil'));

	const get = await worker.fetch(
		new Request('https://mcp.manamurah.com/mcp', { method: 'GET', headers: { 'user-agent': 'probe/1' } }),
		{ WAE } as never
	);
	assert.equal(get.status, 405);
	assert.equal(points.length, 2);
	assert.equal(points[1].blobs?.[0], '<http_405>');
	assert.equal(points[1].blobs?.[6], '-', 'refusals carry no user agent');

	r = await post('tools/list', undefined, { WAE }, { 'mcp-protocol-version': '2025-11-25-' + 'x'.repeat(40) });
	assert.equal(r.resp.status, 400);
	assert.equal(points.length, 3);
	assert.equal(points[2].blobs?.[0], '<http_400_version>');
	assert.equal(points[2].blobs?.[5], 'invalid', 'a class, never the caller text');
	assert.ok(!JSON.stringify(points[2]).includes('xxxx'));
});

test('refusal telemetry stores only values from fixed lists [US-6]', async () => {
	const origins: [string, string][] = [
		['http://claude.ai', 'known-host'],
		['https://www.claude.ai', 'known-host'],
		['https://preview.chatgpt.com', 'known-host'],
		['ftp://localhost', 'localhost'],
		['chrome-extension://abcdefghijklmnop', 'extension'],
		['moz-extension://1234-5678', 'extension'],
		['null', 'null'],
		['not a url', 'invalid'],
		['https://claude.ai.evil.example', 'other'],
		['https://someone-private.example.net', 'other'],
	];
	for (const [origin, want] of origins) {
		const points: { blobs?: string[] }[] = [];
		const WAE = { writeDataPoint: (p: { blobs?: string[] }) => points.push(p) };
		const r = await post('ping', undefined, { WAE }, { origin });
		assert.equal(r.resp.status, 403, origin);
		assert.equal(points.length, 1, origin);
		assert.equal(points[0].blobs?.[4], want, origin);
	}

	const versions: [string, string][] = [
		['2025-11-25', '2025-11-25'],
		['2026-07-28', '2026-07-28'],
		['2027-01-01', 'newer-date'],
		['2023-01-01', 'older-date'],
		['2025-01-01', 'other-date'],
		['', 'empty'],
		['  ', 'empty'],
		['my-secret-token', 'invalid'],
	];
	for (const [header, want] of versions) {
		const points: { blobs?: string[] }[] = [];
		const WAE = { writeDataPoint: (p: { blobs?: string[] }) => points.push(p) };
		const r = await post('tools/list', undefined, { WAE }, { 'mcp-protocol-version': header });
		assert.equal(r.resp.status, 400, JSON.stringify(header));
		assert.equal(points.length, 1, JSON.stringify(header));
		assert.equal(points[0].blobs?.[5], want, JSON.stringify(header));
	}
});

test('RPC method labels in telemetry come from a fixed list, never caller text [X-C2]', async () => {
	const send = async (body: unknown, WAE: unknown) =>
		worker.fetch(
			new Request('https://mcp.manamurah.com/mcp', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'user-agent': 'test/1.0' },
				body: JSON.stringify(body),
			}),
			{ WAE } as never
		);
	const cases: [unknown, string][] = [
		[{ jsonrpc: '2.0', id: 1, method: 'my name is X' }, '<other>'],
		[{ jsonrpc: '2.0', id: 2, method: 'x'.repeat(5000) }, '<other>'],
		[{ jsonrpc: '2.0', id: 3, method: 42 }, '<other>'],
		[{ jsonrpc: '2.0', method: '<http_405>' }, '<other>'],
		[{ jsonrpc: '2.0', method: '<http_403_origin>' }, '<other>'],
		[{ jsonrpc: '2.0', method: 'notifications/my phone is 012' }, 'notifications/<other>'],
		[{ jsonrpc: '2.0', method: 'notifications/initialized' }, 'notifications/initialized'],
		[{ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }, 'notifications/cancelled'],
		[{ jsonrpc: '2.0', id: 4, method: 'ping' }, 'ping'],
		[{ jsonrpc: '2.0', id: 5, method: 'tools/list' }, 'tools/list'],
	];
	for (const [body, want] of cases) {
		const points: { indexes?: string[]; blobs?: string[] }[] = [];
		const WAE = { writeDataPoint: (p: { indexes?: string[]; blobs?: string[] }) => points.push(p) };
		await send(body, WAE);
		const label = JSON.stringify(body).slice(0, 80);
		assert.equal(points.length, 1, label);
		assert.equal(points[0].indexes?.[0], want, label);
		assert.equal(points[0].blobs?.[0], want, label);
		assert.ok(!JSON.stringify(points[0]).includes('my name'), label);
		assert.ok(!JSON.stringify(points[0]).includes('my phone'), label);
	}
	// The caller still sees its own method name in the -32601 reply.
	const r = await post('my name is X');
	assert.equal(r.json.error.code, -32601);
});

test('README: tool counts and table match tools/list; no private links [US-7]', async () => {
	const { json } = await post('tools/list');
	const names = (json.result.tools as any[]).map((t) => t.name as string);
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
	const words: Record<string, number> = { eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16 };
	const counts = [...readme.matchAll(/\b(\d+|eleven|twelve|thirteen|fourteen|fifteen|sixteen) (?:strongly-typed )?tool(?:s|\b| names)/gi)]
		.map((m) => words[m[1].toLowerCase()] ?? Number(m[1]));
	assert.ok(counts.length >= 3, `found ${counts.length} tool counts`);
	for (const n of counts) assert.equal(n, names.length, 'README tool count');
	for (const n of names) assert.match(readme, new RegExp('\\| `' + n + '`'), `README table lists ${n}`);
	assert.doesNotMatch(readme, /gitlab\.com\//, 'no GitLab links');
	assert.doesNotMatch(readme, /CORS-open/, 'Origin allowlist, not CORS-open');
	assert.doesNotMatch(readme, /2025-03-26/, 'not an advertised protocol version [X-C3]');
	const upstreamSrc = readFileSync(new URL('../src/upstream.ts', import.meta.url), 'utf8');
	assert.doesNotMatch(upstreamSrc, /src\/lib\//, 'no private site-repo paths [O-R7]');
	// The repo is public: no private-range address, home path or GitLab link in
	// shipped or documented files [O-R6]. The patterns are generic on purpose:
	// a private name must not be spelled out here either.
	const root = new URL('../', import.meta.url);
	const files = ['CHANGELOG.md', 'README.md'];
	for (const dir of ['src', 'scripts', 'docs']) {
		for (const f of readdirSync(new URL(dir, root), { recursive: true }) as string[]) {
			if (/\.(ts|mjs|js|md|sql)$/.test(f)) files.push(`${dir}/${f}`);
		}
	}
	assert.ok(files.length > 10, `scanned ${files.length} files`);
	for (const f of files) {
		const body = readFileSync(new URL(f, root), 'utf8');
		assert.doesNotMatch(
			body,
			// The last alternative is a home path under a dot-folder; the README may name the editor config folder.
			/gitlab\.com\/|\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b|\/Users\/|\/home\/[a-z]|~\/\.(?!cursor\/)[A-Za-z]/,
			f
		);
	}
	assert.doesNotMatch(readme, /this week/i);
	assert.match(readme, /Add custom connector/);
	assert.match(readme, /## Troubleshooting/);
});

test('manifests carry documentation, privacy, terms and support URLs [US-7]', async () => {
	const get = async (p: string) =>
		(await (await worker.fetch(new Request(`https://mcp.manamurah.com${p}`), {} as never)).json()) as any;
	const root = await get('/');
	assert.equal(root.documentation, 'https://github.com/manamurah/mcp-server#readme');
	const card = await get('/.well-known/mcp/server-card.json');
	for (const o of [root, card._meta]) {
		assert.equal(o.privacy, 'https://manamurah.com/privacy');
		assert.equal(o.terms, 'https://manamurah.com/terms');
		assert.equal(o.support, 'mailto:admin@manamurah.com');
	}
	// Rate limits are approximate and counted per Cloudflare location: never
	// stated as exact caps, never "per IP" (IPv6 is keyed on the /64) [O-R1].
	for (const [where, text] of [
		['root.rate_limit', root.rate_limit],
		['card._meta.rate_limit', card._meta.rate_limit],
	] as [string, string][]) {
		assert.match(text, /about/, where);
		assert.match(text, /Cloudflare location/, where);
		assert.doesNotMatch(text, /cap|per IP|Mcp-Session-Id/, where);
	}
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
	assert.doesNotMatch(readme, /global cap/, 'README: limits are approximate, not caps');
});

test('IPv6 callers are bucketed on their /64; IPv4-mapped maps like IPv4 [AW-2]', async () => {
	mockUpstream(() => okJson({ status: 'ok' }));
	const keysFor = async (ip: string, session = 's1') => {
		const ipKeys: string[] = [];
		const callerKeys: string[] = [];
		await call('search_items', { query: 'beras' }, {
			TOOL_CALLER_RL: fakeRl(true, callerKeys),
			TOOL_IP_RL: fakeRl(true, ipKeys),
		}, { 'cf-connecting-ip': ip, 'mcp-session-id': session });
		return { ip: ipKeys[0], caller: callerKeys[0] };
	};
	const a = await keysFor('2001:db8:1:2::1');
	const b = await keysFor('2001:db8:1:2:ffff::9');
	const c = await keysFor('2001:db8:1:3::1');
	assert.match(a.ip, /^ip:[0-9a-f]{16}$/);
	assert.equal(a.ip, b.ip, 'same /64 → same IP bucket');
	assert.equal(a.caller, b.caller, 'same /64 + same session → same caller bucket');
	assert.notEqual(a.ip, c.ip, 'different /64 → different IP bucket');
	const v4 = await keysFor('192.0.2.10');
	const mapped = await keysFor('::ffff:192.0.2.10');
	assert.equal(mapped.ip, v4.ip, 'IPv4-mapped IPv6 → the IPv4 bucket');
	assert.equal(mapped.caller, v4.caller);
	const none = await keysFor('');
	assert.match(none.ip, /^ip:[0-9a-f]{16}$/);
});

test('state hint says what the site matches: case-insensitive, otherwise as spelt', async () => {
	const r = await post('tools/list');
	const tools = r.json.result.tools as { name: string; inputSchema: { properties: Record<string, { description?: string }> } }[];
	for (const name of ['find_cheapest', 'list_chains']) {
		const d = tools.find((t) => t.name === name)?.inputSchema.properties.state?.description ?? '';
		assert.ok(!/case-sensitive/i.test(d), `${name}: no "case-sensitive"`);
		assert.match(d, /Letter case and outer spaces are ignored/, name);
	}
});

test('descriptions match the site: category case, unit, FAMA comparable rule', async () => {
	const r = await post('tools/list');
	const tools = r.json.result.tools as {
		name: string;
		description: string;
		inputSchema: { properties: Record<string, { description?: string }> };
	}[];
	const byName = new Map(tools.map((t) => [t.name, t]));
	for (const name of ['search_items', 'find_cheapest', 'top_movers', 'chain_mom_movers', 'region_gap']) {
		const d = byName.get(name)?.inputSchema.properties.category?.description ?? '';
		assert.match(d, /[Ll]etter case is ignored/, `${name}.category`);
	}
	for (const name of ['find_cheapest', 'compare_prices', 'price_change', 'top_movers', 'basket_watch', 'chain_mom_movers', 'region_gap']) {
		assert.match(byName.get(name)?.description ?? '', /carries unit, the pack size/, `${name}: unit`);
	}
	const fama = byName.get('fama_top_movers')?.description ?? '';
	assert.ok(!/changed count/.test(fama), 'no equal-count rule');
	assert.match(fama, /comparable is true when at least 5 states reported on both dates/);
});
