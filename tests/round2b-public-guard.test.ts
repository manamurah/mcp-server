/**
 * O-R4, X-C4: the generic public-repo guard, proved on invented examples and
 * run over tests/ and the root config files as well. The repo is public, so
 * no real name appears here: every positive example is made up and built
 * from parts, so this file itself scans clean.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// GitLab link (https or SSH form), a private-range address (a full 10.x
// address, or a 172.16-31 or 192.168 prefix of three octets or more), a
// macOS or Linux home path, or a home dot-folder (the README may name the
// editor config folder).
const PRIVATE =
	/gitlab\.com[:/]|\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}|192\.168\.\d{1,3})\b|\/Users\/|\/home\/[a-z]|(?:~|\$HOME|\$\{HOME\})\/\.(?!cursor\/)[A-Za-z]/;

const j = (...p: string[]) => p.join('');

test('the guard catches invented private names and lets ordinary text through', () => {
	const caught = [
		j('https://gitlab', '.com/', 'examplegroup/x'),
		j('git@gitlab', '.com:', 'examplegroup/x.git'),
		j('10', '.1.2.3'),
		j('172', '.31.5'),
		j('172', '.16.0.9'),
		j('192', '.168.7'),
		j('/Users', '/someone/x'),
		j('/home', '/someone/x'),
		j('~', '/.examplerc'),
		j('$HOME', '/.examplerc'),
	];
	for (const s of caught) assert.match(s, PRIVATE, s);
	const allowed = [
		'~/.cursor/mcp.json',
		'## [2.10.0] — 2026-05-23',
		'192.0.2.10',
		'172.15.1.1',
		'https://github.com/manamurah/mcp-server',
	];
	for (const s of allowed) assert.doesNotMatch(s, PRIVATE, s);
});

test('no private name in source, docs, tests or root config files', () => {
	const root = new URL('../', import.meta.url);
	const files = ['CHANGELOG.md', 'README.md', 'wrangler.toml', 'package.json', 'tsconfig.json'];
	for (const dir of ['src', 'scripts', 'docs', 'tests']) {
		for (const f of readdirSync(new URL(dir, root), { recursive: true }) as string[]) {
			if (/\.(ts|mjs|js|md|sql|json|toml)$/.test(f)) files.push(`${dir}/${f}`);
		}
	}
	assert.ok(files.some((f) => f.startsWith('tests/')), 'tests/ scanned');
	assert.ok(files.length > 20, `scanned ${files.length} files`);
	for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, root), 'utf8'), PRIVATE, f);
});

test('the README does not say the whole stack needs no credentials [X-C5]', () => {
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
	assert.doesNotMatch(readme, /no credentials needed anywhere/i);
	assert.doesNotMatch(readme, /no business logic, no credentials/i);
	assert.match(readme, /MCP clients need no credentials/);
});
