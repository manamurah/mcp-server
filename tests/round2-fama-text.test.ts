/** VU-2: FAMA texts do not say the newest date is a few days old. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { post } from './round2-helpers.ts';

test('no tool description says FAMA is days behind; fama_top_movers explains comparable', async () => {
	const { json } = await post('tools/list');
	for (const t of json.result.tools) assert.doesNotMatch(t.description, /2-4 days|few days behind/, t.name);
	// M-1: no fixed publishing-lag figure either (hyphen or en dash).
	for (const t of json.result.tools) assert.doesNotMatch(t.description, /1[-\u2013]3 days/, t.name);
	const m = json.result.tools.find((t: any) => t.name === 'fama_top_movers');
	assert.match(m.description, /comparable/);
	assert.match(m.description, /with only some states reported so far/);
	assert.match(m.description, /comparable: true/);
});

test('fama_top_movers limits the comparable rule to grain=national [O-R1]', async () => {
	const { json } = await post('tools/list');
	const desc = json.result.tools.find((t: any) => t.name === 'fama_top_movers').description;
	assert.match(desc, /grain='national', quote only rows with comparable: true/);
	assert.match(desc, /grain='state'[^.]*comparable is null/);
});

test('no FAMA text gives item_id a 1..46 range the schema does not enforce [O-R1, X-C2]', async () => {
	const range = /1\s*(\.\.|[-–]|to)\s*46/;
	const { json } = await post('tools/list');
	for (const t of json.result.tools) {
		assert.doesNotMatch(t.description, range, t.name);
		const id = t.inputSchema?.properties?.item_id;
		if (id && t.name.startsWith('fama_')) {
			assert.equal(id.maximum, undefined, t.name);
			assert.doesNotMatch(id.description, range, t.name);
		}
	}
	const init = await post('initialize', { protocolVersion: '2025-06-18' });
	assert.doesNotMatch(init.json.result.instructions, range);
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
	assert.doesNotMatch(readme, range);
});
