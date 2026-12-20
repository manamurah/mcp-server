/** US-11: initialize carries short orientation instructions. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { post } from './round2-helpers.ts';

test('initialize returns non-empty instructions under 600 characters', async () => {
	const { json } = await post('initialize', { protocolVersion: '2025-06-18' });
	const ins = json.result.instructions;
	assert.equal(typeof ins, 'string');
	assert.ok(ins.length > 0 && ins.length < 600, `length ${ins?.length}`);
	assert.match(ins, /search_items/);
	assert.match(ins, /widen_note/);
});

test('instructions keep FAMA item_id apart from search_items item_code [O-R2]', async () => {
	const { json } = await post('initialize', { protocolVersion: '2025-06-18' });
	const ins = json.result.instructions;
	assert.match(ins, /FAMA[^.]*item_id/);
	assert.doesNotMatch(ins, /before calling a price tool/);
	assert.ok(ins.length < 600, `length ${ins.length}`);
	const { json: list } = await post('tools/list');
	const si = list.result.tools.find((t: any) => t.name === 'search_items').description;
	assert.doesNotMatch(si, /every other tool/);
});

test('instructions do not point at a district list among the resources [O-R3]', async () => {
	const { json } = await post('initialize', { protocolVersion: '2025-06-18' });
	const ins = json.result.instructions;
	assert.doesNotMatch(ins, /district names follow the catalogue resources/);
	assert.match(ins, /district names/);
	assert.ok(ins.length < 600, `length ${ins.length}`);
});
