/** Shared helpers for the round-2 tests: a mocked upstream and a JSON-RPC poster. */
import worker from '../src/index.ts';

export type Captured = { url: string; headers: Record<string, string> };
export const state: { calls: Captured[] } = { calls: [] };
const realFetch = globalThis.fetch;

export function mockUpstream(make: () => Response | Promise<Response> = () => okJson({ status: 'ok' })) {
	state.calls = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const h: Record<string, string> = {};
		for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
			h[k.toLowerCase()] = v;
		}
		state.calls.push({ url: String(input), headers: h });
		return make();
	}) as typeof fetch;
}
export function restoreFetch() {
	globalThis.fetch = realFetch;
}

export const okJson = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export async function rawPost(body: string, env: unknown = {}, headers: Record<string, string> = {}) {
	const req = new Request('https://mcp.example/mcp', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'user-agent': 'test/1.0',
			'cf-connecting-ip': '192.0.2.10',
			...headers,
		},
		body,
	});
	const resp = await worker.fetch(req, env as never);
	const text = await resp.text();
	return { resp, json: text ? (JSON.parse(text) as any) : {} };
}

export const post = (method: string, params?: unknown, env: unknown = {}, headers = {}) =>
	rawPost(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), env, headers);

export const call = (name: string, args: unknown, env: unknown = {}, headers = {}) =>
	post('tools/call', { name, arguments: args }, env, headers);
