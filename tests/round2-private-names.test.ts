/** UL-11, AW-10a, O-R4, F9: methodology counts, no private addresses in source, chain-name wording and hyphen folding. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { METHODOLOGY_MD } from '../src/methodology.ts';
import { mockUpstream, restoreFetch, state, call, post } from './round2-helpers.ts';

afterEach(restoreFetch);

test('methodology gives approximate counts, not exact ones', () => {
	assert.doesNotMatch(METHODOLOGY_MD, /3,800|750/);
	assert.match(METHODOLOGY_MD, /a few thousand premises and several hundred items each week/);
});

test('the README gives the same approximate counts as the methodology [O-R8]', () => {
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
	assert.doesNotMatch(readme, /3,800|75\d items/);
	assert.match(readme, /a few thousand premises and several hundred items/);
});

test('no private IPv4 address in src/ or scripts/ (guard)', () => {
	const root = new URL('../', import.meta.url);
	const re = /\b(10|172\.(1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/;
	let n = 0;
	for (const dir of ['src', 'scripts']) {
		for (const f of readdirSync(new URL(dir, root), { recursive: true }) as string[]) {
			if (!/\.(ts|mjs|js|json|sql)$/.test(f)) continue;
			n++;
			assert.doesNotMatch(readFileSync(new URL(`${dir}/${f}`, root), 'utf8'), re, `${dir}/${f}`);
		}
	}
	assert.ok(n > 3);
});

test('the chain description says the list is bundled', async () => {
	const { json } = await post('tools/list');
	const t = json.result.tools.find((x: any) => x.name === 'find_cheapest');
	assert.match(t.inputSchema.properties.chain.description, /against the bundled chain list/);
});

test('a chain typed without its hyphen is corrected', async () => {
	mockUpstream();
	await call('find_cheapest', { item_code: 1, chain: 'mari mari' });
	assert.equal(new URL(state.calls[0].url).searchParams.get('chain'), 'MARI-MARI');
});
