/** AW-9: the caller id is keyed with the upstream secret when one is set. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { callerHash } from '../src/upstream.ts';
import { mockUpstream, restoreFetch, state, call } from './round2-helpers.ts';

afterEach(restoreFetch);

test('callerHash with a key equals HMAC-SHA-256, without a key plain SHA-256', async () => {
	const hmac = createHmac('sha256', 'k').update('192.0.2.10|', 'utf8').digest('hex').slice(0, 16);
	const plain = createHash('sha256').update('192.0.2.10|', 'utf8').digest('hex').slice(0, 16);
	assert.equal(await callerHash('192.0.2.10', '', 'k'), hmac);
	assert.equal(await callerHash('192.0.2.10', ''), plain);
	assert.equal(await callerHash('192.0.2.10', '', ''), plain);
	assert.notEqual(hmac, plain);
});

test('forwarded x-mcp-caller and the limiter keys use the keyed form', async () => {
	mockUpstream();
	const keys: string[] = [];
	const rl = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) };
	await call('search_items', { query: 'beras' }, { MCP_UPSTREAM_KEY: 'k', TOOL_CALLER_RL: rl, TOOL_IP_RL: rl }, { 'mcp-session-id': 'sess-a' });
	const want = createHmac('sha256', 'k').update('192.0.2.10|sess-a', 'utf8').digest('hex').slice(0, 16);
	const wantIp = createHmac('sha256', 'k').update('192.0.2.10|', 'utf8').digest('hex').slice(0, 16);
	assert.equal(state.calls[0].headers['x-mcp-caller'], want);
	assert.deepEqual(keys, [want, `ip:${wantIp}`]);
});
