/** US-9, AW-11, AW-6 (and the GET case of US-12): batches, oversized bodies, GET. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';
import { mockUpstream, restoreFetch, state, rawPost, post } from './round2-helpers.ts';

afterEach(restoreFetch);

const fakeWae = () => {
	const rows: { indexes: string[]; blobs: string[] }[] = [];
	return { rows, wae: { writeDataPoint: (r: any) => rows.push(r) } };
};

test('a JSON-RPC batch is refused with -32600, not a silent 202', async () => {
	mockUpstream();
	const { rows, wae } = fakeWae();
	const { resp, json } = await rawPost(
		JSON.stringify([{ jsonrpc: '2.0', id: 3, method: 'tools/list' }]),
		{ WAE: wae }
	);
	assert.equal(resp.status, 400);
	assert.equal(json.error.code, -32600);
	assert.equal(json.error.message, 'Batch requests are not supported; send one JSON-RPC message per POST.');
	assert.equal(state.calls.length, 0);
	assert.equal(rows[0].blobs[0], '<batch>');
});

test('a JSON body that is not an object is refused like a batch, not a silent 202 [F4]', async () => {
	for (const body of ['"ping"', '42', 'true', 'false', 'null']) {
		mockUpstream();
		const { rows, wae } = fakeWae();
		const { resp, json } = await rawPost(body, { WAE: wae });
		assert.equal(resp.status, 400, body);
		assert.equal(json.error.code, -32600, body);
		assert.equal(json.id, null, body);
		assert.equal(state.calls.length, 0, body);
		assert.equal(rows.length, 1, body);
		assert.equal(rows[0].blobs[0], '<not_object>', body);
		assert.equal(rows[0].indexes[0], '<not_object>', body);
		assert.equal(rows[0].blobs[6], '-', body); // no user agent on a refusal [O-R7]
	}
});

test('GET /mcp is 405 with no upstream call', async () => {
	mockUpstream();
	const resp = await worker.fetch(new Request('https://mcp.example/mcp', { method: 'GET' }), {} as never);
	assert.equal(resp.status, 405);
	assert.equal(state.calls.length, 0);
});

test('a 70 KB body is refused with 413 and recorded', async () => {
	mockUpstream();
	const { rows, wae } = fakeWae();
	const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(70_000) } });
	const { resp, json } = await rawPost(big, { WAE: wae });
	assert.equal(resp.status, 413);
	assert.equal(json.error.code, -32600);
	assert.equal(json.error.message, 'Request too large');
	assert.equal(rows[0].blobs[0], '<http_413>');
});

test('a declared Content-Length over the cap is refused before reading', async () => {
	mockUpstream();
	const { resp } = await rawPost('{"jsonrpc":"2.0","id":1,"method":"ping"}', {}, { 'content-length': '70000' });
	assert.equal(resp.status, 413);
});

test('a small ping still works; an empty body is a parse error', async () => {
	const ok = await post('ping');
	assert.equal(ok.resp.status, 200);
	const empty = await rawPost('');
	assert.equal(empty.resp.status, 400);
	assert.equal(empty.json.error.code, -32700);
});

test('a body that fails while being read is a -32700 parse error, not a thrown handler [X-C5]', async () => {
	mockUpstream();
	const { rows, wae } = fakeWae();
	const body = new ReadableStream({
		pull() {
			throw new Error('client went away');
		},
	});
	const req = new Request('https://mcp.example/mcp', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body,
		duplex: 'half',
	} as RequestInit);
	const resp = await worker.fetch(req, { WAE: wae } as never);
	assert.equal(resp.status, 400);
	const json = (await resp.json()) as any;
	assert.equal(json.error.code, -32700);
	assert.equal(rows[0].blobs[0], '<parse_error>');
	assert.equal(state.calls.length, 0);
});

test('an object with no string method, or a malformed envelope (jsonrpc not "2.0", id null or not a string or number), is refused, not a silent 202 [X-C1, O-R6]', async () => {
	const bad = [
		'{}',
		'{"jsonrpc":"2.0","id":1}',
		'{"jsonrpc":"2.0","id":1,"method":7}',
		'{"jsonrpc":"2.0","method":7}',
		'{"jsonrpc":"2.0","method":null}',
		'{"jsonrpc":"2.0","method":""}',
		'{"jsonrpc":"2.0","id":{"x":1},"method":"tools/list"}',
		'{"jsonrpc":"2.0","id":[1],"method":"ping"}',
		'{"jsonrpc":"2.0","id":true,"method":"ping"}',
		'{"jsonrpc":"2.0","id":null,"method":"ping"}',
		'{"method":"ping"}',
		'{"id":1,"method":"ping"}',
		'{"jsonrpc":"1.0","id":1,"method":"ping"}',
		'{"jsonrpc":2,"id":1,"method":"ping"}',
		'{"jsonrpc":2,"method":"notifications/initialized"}',
	];
	for (const body of bad) {
		mockUpstream();
		const { rows, wae } = fakeWae();
		const { resp, json } = await rawPost(body, { WAE: wae });
		assert.equal(resp.status, 400, body);
		assert.equal(json.error.code, -32600, body);
		assert.equal(json.id, null, body);
		assert.equal(state.calls.length, 0, body);
		assert.equal(rows.length, 1, body);
		assert.equal(rows[0].blobs[0], '<other>', body);
		assert.equal(rows[0].blobs[6], '-', body);
	}
});

test('valid notifications still get 202 [X-C1]', async () => {
	for (const body of [
		'{"jsonrpc":"2.0","method":"notifications/initialized"}',
		'{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}',
	]) {
		mockUpstream();
		const { resp } = await rawPost(body);
		assert.equal(resp.status, 202, body);
		assert.equal(state.calls.length, 0, body);
	}
});

test('a string id and a number id are answered; a notification without an id is 202 [W1]', async () => {
	for (const id of ['abc', 7]) {
		mockUpstream();
		const { resp, json } = await rawPost(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }));
		assert.equal(resp.status, 200, String(id));
		assert.equal(json.id, id);
	}
	mockUpstream();
	const { resp } = await rawPost('{"jsonrpc":"2.0","method":"ping"}');
	assert.equal(resp.status, 202);
});
