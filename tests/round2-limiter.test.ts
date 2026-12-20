/** AW-3: the shared limiter tier is spent only by calls that passed validation. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockUpstream, restoreFetch, state, call, okJson } from './round2-helpers.ts';

afterEach(restoreFetch);

function counting(success = true) {
	const keys: string[] = [];
	return { keys, rl: { limit: async ({ key }: { key: string }) => (keys.push(key), { success }) } };
}

test('invalid calls never spend the global tier; a valid call spends it once', async () => {
	mockUpstream();
	const g = counting();
	const env = { TOOL_GLOBAL_RL: g.rl };
	for (let i = 0; i < 5; i++) await call('search_items', { query: 'beras', dbg: 1 }, env);
	await call('search_items', {}, env);
	await call('no_such_tool', {}, env);
	assert.equal(g.keys.length, 0);
	assert.equal(state.calls.length, 0);
	await call('search_items', { query: 'beras' }, env);
	assert.deepEqual(g.keys, ['global']);
	assert.equal(state.calls.length, 1);
});

test('a tripped global tier answers with a retry hint and records its own class', async () => {
	mockUpstream();
	const rows: { blobs: string[] }[] = [];
	const g = counting(false);
	const { json } = await call('search_items', { query: 'beras' }, {
		TOOL_GLOBAL_RL: g.rl,
		WAE: { writeDataPoint: (r: any) => rows.push(r) },
	});
	assert.equal(json.result.isError, true);
	assert.match(json.result.content[0].text, /60 s/);
	assert.equal(state.calls.length, 0);
	assert.equal(rows[0].blobs[3], 'rate_limited_global');
	assert.equal(rows[0].blobs[1], 'search_items');
});

test('a scope or grain without its required value is refused before the limiter [X-C1]', async () => {
	mockUpstream();
	const g = counting();
	const env = { TOOL_GLOBAL_RL: g.rl };
	for (const [name, args, want] of [
		['price_history', { item_code: 1, scope: 'state' }, /scope_value required/],
		['price_change', { item_code: 1, scope: 'chain', scope_value: ' ' }, /scope_value required/],
		['basket_watch', { item_codes: [1, 2], scope: 'district' }, /scope_value required/],
		['category_trends', { scope: 'region' }, /scope_value required/],
		['fama_top_movers', { level: 'RUNCIT', grain: 'state' }, /state_slug required/],
		['fama_margin', { item_id: 22, grain: 'state' }, /state_slug required/],
		['fama_price_history', { item_id: 22, level: 'RUNCIT', grain: 'daerah', state_slug: 'johor' }, /daerah_slug required/],
	] as const) {
		const { json } = await call(name, args, env);
		assert.equal(json.result?.isError, true, name);
		assert.match(json.result.content[0].text, want, name);
	}
	assert.equal(g.keys.length, 0);
	assert.equal(state.calls.length, 0);
	// The complete forms still go through.
	await call('price_history', { item_code: 1, scope: 'national' }, env);
	await call('price_history', { item_code: 1, scope: 'state', scope_value: 'Selangor' }, env);
	await call('fama_top_movers', { level: 'RUNCIT', grain: 'state', state_slug: 'selangor' }, env);
	await call('fama_price_history', { item_id: 22, level: 'RUNCIT', grain: 'daerah', state_slug: 'johor', daerah_slug: 'johor-bahru' }, env);
	assert.equal(g.keys.length, 4);
	assert.equal(state.calls.length, 4);
});

test('an upstream 4xx invalid_args reason still reaches the caller [X-C1]', async () => {
	mockUpstream(() => okJson({ status: 'invalid_args', reason: 'scope_value not recognised' }, 400));
	const { json } = await call('price_history', { item_code: 1, scope: 'state', scope_value: 'Atlantis' });
	assert.equal(json.result.isError, true);
	assert.match(json.result.content[0].text, /scope_value not recognised/);
});
