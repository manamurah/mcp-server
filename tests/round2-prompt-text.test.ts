/** UL-9 + VU-4a: prompts and resources do not point at an in-context catalogue or promise counts the tools omit. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROMPTS, getPrompt } from '../src/prompts.ts';
import { listResources } from '../src/resources.ts';
import { post } from './round2-helpers.ts';

const SAMPLE: Record<string, Record<string, string>> = {
	'semak-dakwaan-harga': { dakwaan: 'ayam naik 50%' },
	'basket-bulanan': { barang: 'ayam, telur' },
	'banding-bandar-vs-nasional': { barang: 'ayam', negeri: 'Selangor' },
	'cari-termurah': { barang: 'ayam', negeri: 'Selangor' },
};

const textOf = (name: string): string => {
	const r = getPrompt(name, SAMPLE[name]);
	assert.ok(r.ok);
	if (!r.ok) return '';
	return r.description + '\n' + r.messages.map((m) => (m.content as { text?: string }).text ?? '').join('\n');
};

test('no prompt points at an in-context catalogue', () => {
	for (const p of PROMPTS) assert.doesNotMatch(textOf(p.name), /in-context catalogue/i, p.name);
});

test('basket-bulanan asks for no n=N; cari-termurah says latest week', () => {
	assert.doesNotMatch(textOf('basket-bulanan'), /n=N/);
	assert.doesNotMatch(textOf('cari-termurah'), /cheapest this week|barang minggu ini|item this week/);
});

test('resource and tool descriptions carry no currently-active wording', async () => {
	for (const r of listResources()) assert.doesNotMatch(r.description ?? '', /currently-active|recent-active|observed recently/i, r.uri);
	const { json } = await post('tools/list');
	for (const t of json.result.tools) assert.doesNotMatch(t.description, /currently-active|recent-active|full active item list/i, t.name);
	const cp = json.result.tools.find((t: any) => t.name === 'compare_prices');
	assert.doesNotMatch(cp.description, /catalogue\/(items|states)/);
});

test('basket-bulanan asks for no coverage note; cari-termurah has no "this week" [O-R7]', () => {
	assert.doesNotMatch(textOf('basket-bulanan'), /low-coverage/);
	assert.doesNotMatch(textOf('cari-termurah'), /this week|minggu ini/);
});

test('basket-bulanan uses one basket_watch call for both months [X-C2]', () => {
	const t = textOf('basket-bulanan');
	assert.doesNotMatch(t, /price_change/);
	assert.match(t, /months: 1/);
	assert.doesNotMatch(t, /budget <= ~4 calls/);
});

test('cari-termurah says the row list stops at 10 [X-C6]', () => {
	assert.match(textOf('cari-termurah'), /stops at 10/);
});

test('cari-termurah reads "minggu terkini" without "pada" [operator wording]', () => {
	const t = textOf('cari-termurah');
	assert.match(t, /barang minggu terkini/);
	assert.doesNotMatch(t, /pada minggu terkini/);
});
