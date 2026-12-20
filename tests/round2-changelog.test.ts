/** O-R4: the 2.16.0 notes describe what the code does, in both changelogs. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHANGELOG_MARKDOWN } from '../src/changelog.ts';

const section = (md: string): string => {
	const start = md.indexOf('## [2.16.0]');
	const end = md.indexOf('## [2.15.1]');
	assert.ok(start >= 0 && end > start, '2.16.0 section found');
	return md.slice(start, end);
};

const md = section(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8'));
const served = section(CHANGELOG_MARKDOWN);

test('2.16.0 names no `date` argument and no hyphen folding for districts', () => {
	for (const [name, s] of [['CHANGELOG.md', md], ['src/changelog.ts', served]]) {
		assert.doesNotMatch(s, /`date`/, name);
		assert.doesNotMatch(s, /spaces, `-` and `_`/, name);
	}
});

test('the served 2.16.0 notes match CHANGELOG.md', () => {
	assert.equal(served, md);
});
