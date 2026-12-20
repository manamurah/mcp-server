/** US-3 and US-4 (Worker part): date formats and the FAMA id lower bound are checked before upstream. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockUpstream, restoreFetch, state, call, post } from './round2-helpers.ts';

afterEach(restoreFetch);

test('compare_prices: a non-date weekdate is refused with a format hint, 0 upstream calls', async () => {
	mockUpstream();
	const { json } = await call('compare_prices', { item_code: 1, weekdate: 'last week' });
	assert.equal(json.result.isError, true);
	assert.match(json.result.content[0].text, /YYYY-MM-DD/);
	assert.equal(state.calls.length, 0);
});

test('compare_prices: an ISO date is forwarded', async () => {
	mockUpstream();
	const { json } = await call('compare_prices', { item_code: 1, weekdate: '2026-12-07' });
	assert.notEqual(json.result.isError, true);
	assert.equal(state.calls.length, 1);
	assert.match(state.calls[0].url, /weekdate=2026-12-07/);
});

test('region_gap: weekdate and month formats are checked', async () => {
	mockUpstream();
	let r = await call('region_gap', { month: 'Nov 2026' });
	assert.equal(r.json.result.isError, true);
	assert.match(r.json.result.content[0].text, /YYYY-MM/);
	r = await call('region_gap', { period: 'weekly', weekdate: '07/12/2026' });
	assert.equal(r.json.result.isError, true);
	assert.equal(state.calls.length, 0);
	r = await call('region_gap', { month: '2026-11' });
	assert.notEqual(r.json.result.isError, true);
	assert.equal(state.calls.length, 1);
	assert.match(state.calls[0].url, /month=2026-11/);
});

test('FAMA item_id has no upper bound; the site answers for ids it does not know [F3]', async () => {
	mockUpstream();
	const args: Record<string, Record<string, unknown>> = {
		fama_price_history: { item_id: 1109, level: 'RUNCIT' },
		fama_margin: { item_id: 1109 },
	};
	for (const [name, a] of Object.entries(args)) {
		const { json } = await call(name, a);
		assert.notEqual(json.result.isError, true, name);
	}
	assert.equal(state.calls.length, 2);
	for (const c of state.calls) assert.match(c.url, /item_id=1109/);
});

test('FAMA item_id below 1 or not an integer is refused with 0 upstream calls [F3]', async () => {
	mockUpstream();
	for (const name of ['fama_price_history', 'fama_margin']) {
		for (const item_id of [0, 1.5]) {
			const a: Record<string, unknown> = name === 'fama_margin' ? { item_id } : { item_id, level: 'RUNCIT' };
			const { json } = await call(name, a);
			assert.equal(json.result.isError, true, `${name} ${item_id}`);
		}
	}
	assert.equal(state.calls.length, 0);
});

test('tools/list advertises pattern; FAMA item_id has a minimum and no maximum', async () => {
	const { json } = await post('tools/list');
	const t = (n: string) => json.result.tools.find((x: any) => x.name === n).inputSchema.properties;
	assert.equal(t('compare_prices').weekdate.pattern, '^\\d{4}-\\d{2}-\\d{2}$');
	assert.equal(t('region_gap').month.pattern, '^\\d{4}-\\d{2}$');
	for (const n of ['fama_margin', 'fama_price_history']) {
		assert.equal(t(n).item_id.maximum, undefined, n);
		assert.equal(t(n).item_id.minimum, 1, n);
	}
});
