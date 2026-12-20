/** VA-2: district and scope-value spelling is corrected before the upstream call. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockUpstream, restoreFetch, state, call } from './round2-helpers.ts';

afterEach(restoreFetch);

const sent = (): URLSearchParams => new URL(state.calls[0].url).searchParams;

test('find_cheapest district: case and spacing are corrected', async () => {
	for (const [typed, want] of [
		['petaling', 'Petaling'],
		[' kota  bharu ', 'Kota Bharu'],
		['Kota_Bharu', 'Kota Bharu'],
		['Zzz', 'Zzz'],
	]) {
		mockUpstream();
		await call('find_cheapest', { item_code: 1, district: typed });
		assert.equal(sent().get('district'), want, typed);
	}
});

test('price_history scope_value: district, region, urbanisation, chain_group', async () => {
	for (const [scope, typed, want] of [
		['district', 'kota bharu', 'Kota Bharu'],
		['region', 'Borneo', 'borneo'],
		['urbanisation', 'urban', 'URBAN'],
		['chain_group', 'kedai_runcit', 'kedai-runcit'],
	]) {
		mockUpstream();
		await call('price_history', { item_code: 1, scope, scope_value: typed });
		assert.equal(sent().get('scope_value'), want, `${scope}:${typed}`);
	}
});
