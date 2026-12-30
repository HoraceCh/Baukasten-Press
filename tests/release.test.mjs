import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyCandidate } from '../scripts/release.mjs';

const version = JSON.parse(readFileSync('manifest.json')).version;

test('the candidate contains exactly three checksums and rejects drift', () => {
	assert.equal(verifyCandidate(version).split('\n').length, 3);
	assert.throws(() => verifyCandidate('v' + version), /mismatch/);
	for (const file of ['manifest.json', 'main.js', 'styles.css']) {
		assert.throws(() => verifyCandidate(version, (name) => {
			if (name === file) throw new Error('missing');
			return readFileSync(name);
		}), /missing/);
	}
	for (const [file, change] of [
		['package.json', (s) => s.replace(version, '0.0.0')],
		['package-lock.json', (s) => s.replace(version, '0.0.0')],
		['versions.json', (s) => s.replace(version, '0.0.0')],
		['styles.css', () => ''],
		['styles.css', () => '.baukasten-press {}'],
		['main.js', (s) => s.slice(0, s.indexOf('*/') + 2) + 'require("obsidian");'],
		['main.js', (s) => s + '\n//# sourceMappingURL=dev.map'],
		['main.js', (s) => s + '\n// /home/example/private'],
		['main.js', (s) => s + '\n// ghp_' + 'x'.repeat(30)],
	]) assert.throws(() => verifyCandidate(version, (name) => name === file ? change(readFileSync(name, 'utf8')) : readFileSync(name)));
});

test('three-file installation carries both complete license texts in the JS banner', () => {
	const js = readFileSync('main.js', 'utf8');
	const banner = js.slice(0, js.indexOf('*/'));
	for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
		const text = readFileSync(file, 'utf8');
		const expected = file === 'LICENSE' ? text : text.replaceAll('\r\n', '\n');
		assert.ok(banner.includes(expected), file + ' must appear in full before the bundle code');
		const altered = js.replace(expected, expected.slice(0, 100));
		assert.throws(() => verifyCandidate(version, (name) => name === 'main.js' ? altered : readFileSync(name)), /Unexpected bundle/);
		for (const invalid of ['', 'license */ void 0; /*']) {
			assert.throws(() => verifyCandidate(version, (name) => name === file ? invalid : readFileSync(name)), /license text/);
		}
	}
});
