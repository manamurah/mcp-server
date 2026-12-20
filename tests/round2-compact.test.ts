/** US-10: tool text blocks carry compact JSON. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockUpstream, restoreFetch, okJson, call } from './round2-helpers.ts';

afterEach(restoreFetch);

test('the text block is the compact serialisation of structuredContent', async () => {
	mockUpstream(() => okJson({ status: 'ok', data: [{ a: 1, b: [2, 3] }] }));
	const { json } = await call('list_chains', {});
	const r = json.result;
	assert.ok(r.structuredContent, 'structuredContent present');
	assert.equal(r.content[0].text, JSON.stringify(r.structuredContent));
});
