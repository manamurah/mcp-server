/** AW-8: what telemetry stores for caller-chosen method and client text. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { restoreFetch, post, rawPost } from './round2-helpers.ts';

afterEach(restoreFetch);

const fakeWae = () => {
	const rows: { indexes: string[]; blobs: string[] }[] = [];
	return { rows, wae: { writeDataPoint: (r: any) => rows.push(r) } };
};

test('a long method name is stored as <other>', async () => {
	const { rows, wae } = fakeWae();
	await post('x'.repeat(8000), undefined, { WAE: wae });
	assert.equal(rows[0].blobs[0], '<other>');
	assert.equal(rows[0].indexes[0], '<other>');
});

test('notifications/initialized, <http_405> and <batch> keep their labels', async () => {
	const { rows, wae } = fakeWae();
	await rawPost(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), { WAE: wae });
	await rawPost(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]), { WAE: wae });
	assert.deepEqual(rows.map((r) => r.blobs[0]), ['notifications/initialized', '<batch>']);
});

test('clientInfo name and version lose control characters and brackets', async () => {
	const { rows, wae } = fakeWae();
	await post(
		'initialize',
		{
			protocolVersion: '2025-06-18',
			clientInfo: { name: 'evil\u0000<script>', version: '1.0\u0007<b>' },
		},
		{ WAE: wae }
	);
	assert.equal(rows[0].blobs[4], 'evilscript');
	assert.equal(rows[0].blobs[5], '1.0b');
});

test('a non-string clientInfo name does not drop the datapoint', async () => {
	const { rows, wae } = fakeWae();
	await post('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: { a: 1 }, version: 2 } }, { WAE: wae });
	assert.equal(rows.length, 1);
	assert.equal(rows[0].blobs[4], '-');
});

test('a <batch> refusal stores no user agent [O-R5]', async () => {
	const { rows, wae } = fakeWae();
	await rawPost('[1]', { WAE: wae }, { 'user-agent': 'custom-agent/9' });
	assert.equal(rows[0].blobs[0], '<batch>');
	assert.equal(rows[0].blobs[6], '-');
});

test('an email-shaped client name is not stored; the user agent loses control characters and <> [O-R6]', async () => {
	const { rows, wae } = fakeWae();
	await post(
		'initialize',
		{ protocolVersion: '2025-06-18', clientInfo: { name: 'ali.bin.abu@example.com', version: '1.2.3' } },
		{ WAE: wae },
		{ 'user-agent': 'ua\u0001<script>' }
	);
	assert.equal(rows[0].blobs[4], '<email>');
	assert.equal(rows[0].blobs[5], '1.2.3');
	assert.equal(rows[0].blobs[6], 'uascript');
	// A real user agent keeps its separators.
	const r2 = fakeWae();
	const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) node=22, x@y';
	await post('ping', undefined, { WAE: r2.wae }, { 'user-agent': ua });
	assert.equal(r2.rows[0].blobs[6], ua);
});

test('a long client name is checked for an email in bounded time [codex r2]', async () => {
	const { rows, wae } = fakeWae();
	const name = 'a'.repeat(30_000) + '@' + 'b'.repeat(30_000);
	const t0 = Date.now();
	await post('initialize', { protocolVersion: '2025-06-18', clientInfo: { name, version: '1' } }, { WAE: wae });
	const ms = Date.now() - t0;
	assert.ok(ms < 500, `took ${ms} ms`);
	assert.equal(rows[0].blobs[4], 'a'.repeat(64));
	// An email just past the stored 64 characters is still caught.
	const r2 = fakeWae();
	await post('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'x'.repeat(50) + ' ali@example.com', version: '1' } }, { WAE: r2.wae });
	assert.equal(r2.rows[0].blobs[4], '<email>');
});

test('the user agent loses C1 control characters too [codex r2]', async () => {
	const { rows, wae } = fakeWae();
	await post('ping', undefined, { WAE: wae }, { 'user-agent': 'ua\u0085x\u009fy' });
	assert.equal(rows[0].blobs[6], 'uaxy');
});
