import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
	asContentSha256,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	base64ToBytes,
	bytesToBase64,
	computeLineDiff,
	gitBlobSha1Bytes,
	gitBlobSha1Text,
	isContentSha256,
	isGitBlobSha1,
	isGitCommitSha1,
	isIsoUtcTimestamp,
	isPosixRelativePath,
	normalizeLfText,
	sha256Bytes,
	sha256Text,
} from '../src/domain/v422-types';
import {
	ConfirmationSessionRegistry,
	GITHUB_PAT_SECRET_ID,
	hasForbiddenOAuthScopes,
	hasUnsafeKeysDeep,
	isSafeHttpsUrl,
	safeRepoTargetPath,
	safeVaultContentPath,
	sanitizeErrorSummary,
	validateGitHubPatInput,
} from '../src/contracts/v422-security';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	parseAstroSiteProfileV1,
	parsePluginDataEnvelope,
} from '../src/contracts/site-profile';
import {
	createEmptyPublicationIndexFileV1,
	indexRecordKey,
	parsePublicationIndexFileV1,
} from '../src/contracts/publication-index';

const SHA256_A = asContentSha256('a'.repeat(64));
const SHA256_B = asContentSha256('b'.repeat(64));
const BLOB_A = asGitBlobSha1('1'.repeat(40));
const BLOB_B = asGitBlobSha1('2'.repeat(40));
const COMMIT_A = asGitCommitSha1('3'.repeat(40));
const T0 = asIsoUtcTimestamp('2026-12-15T08:00:00.000Z');
const T1 = asIsoUtcTimestamp('2026-12-15T08:05:00.000Z');
const T2 = asIsoUtcTimestamp('2026-12-15T08:05:00.001Z');

function nodeGitBlobSha1(bytes: Uint8Array): string {
	return createHash('sha1')
		.update(`blob ${bytes.byteLength}\0`)
		.update(bytes)
		.digest('hex');
}

test('branded type constructors and guards validate formats and reject malformed inputs', () => {
	assert.equal(isContentSha256('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'), true);
	assert.equal(isContentSha256('E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855'), false);
	assert.equal(isContentSha256('a'.repeat(63)), false);
	assert.throws(() => asContentSha256('not-a-sha256'));

	assert.equal(isGitBlobSha1('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'), true);
	assert.equal(isGitBlobSha1('E69DE29BB2D1D6434B8B29AE775AD8C2E48C5391'), false);
	assert.throws(() => asGitBlobSha1('a'.repeat(39)));

	assert.equal(isGitCommitSha1('0123456789abcdef0123456789abcdef01234567'), true);
	assert.equal(isGitCommitSha1('0123456789abcdef0123456789abcdef0123456g'), false);
	assert.throws(() => asGitCommitSha1(123));

	assert.equal(isIsoUtcTimestamp('2026-12-15T08:30:00.000Z'), true);
	assert.equal(asIsoUtcTimestamp('2026-12-15T08:30:00.000Z'), '2026-12-15T08:30:00.000Z');
	for (const badTime of ['', '2026-12-15T08:30:00Z', '2026-12-15', 'not-a-time']) {
		assert.equal(isIsoUtcTimestamp(badTime), false);
		assert.throws(() => asIsoUtcTimestamp(badTime));
	}

	assert.equal(isPosixRelativePath('Notes/Public/Hello World.md'), true);
	assert.equal(asPosixRelativePath('cafe\u0301/note.md'), 'caf\u00e9/note.md');
	for (const badPath of [
		null,
		123,
		'',
		'.',
		'..',
		'./note.md',
		'notes/../secret.md',
		'/leading/slash.md',
		'trailing/slash/',
		'windows\\backslash.md',
		'C:drive.md',
		'C:/drive/file.md',
		'https://example.com/file.md',
		'obsidian://open?vault=x',
		'double//slash.md',
		'null\0byte.md',
		'ctrl\nline.md',
		'ctrl\rline.md',
		'del\x7fchar.md',
	]) {
		assert.equal(isPosixRelativePath(badPath), false);
		assert.throws(() => asPosixRelativePath(badPath));
	}
});

test('WebCrypto SHA-256, Git blob SHA-1, LF normalization, chunked base64, and line diff match exact vectors', async () => {
	assert.equal(await sha256Text(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
	assert.equal(await sha256Text('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

	const sampleBytes = new Uint8Array([0, 1, 127, 128, 255]);
	assert.equal(
		await sha256Bytes(sampleBytes),
		createHash('sha256').update(sampleBytes).digest('hex'),
	);

	assert.equal(await gitBlobSha1Text(''), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
	for (const text of ['', 'hello world\n', 'Baukasten 博客 🚀\n']) {
		const encoded = new TextEncoder().encode(text);
		assert.equal(await gitBlobSha1Text(text), nodeGitBlobSha1(encoded));
		assert.equal(await gitBlobSha1Bytes(encoded), nodeGitBlobSha1(encoded));
	}
	assert.equal(await gitBlobSha1Bytes(sampleBytes), nodeGitBlobSha1(sampleBytes));

	assert.equal(normalizeLfText('\uFEFFone\r\ntwo\rthree\n'), 'one\ntwo\nthree\n');
	assert.equal(normalizeLfText('plain\n\uFEFFkept'), 'plain\n\uFEFFkept');

	const largeLength = 131_077;
	const largeBytes = new Uint8Array(largeLength);
	for (let index = 0; index < largeLength; index += 1) {
		largeBytes[index] = (index * 31 + 7) & 0xff;
	}
	const encodedLarge = bytesToBase64(largeBytes);
	const decodedLarge = base64ToBytes(`  ${encodedLarge.slice(0, 64)}\n${encodedLarge.slice(64)}  `);
	assert.deepEqual(decodedLarge, largeBytes);
	assert.deepEqual(base64ToBytes('  \r\n '), new Uint8Array(0));

	assert.deepEqual(computeLineDiff('', ''), []);
	assert.deepEqual(computeLineDiff('a\nb\nc', 'a\nd\nc'), [
		{ kind: 'context', text: 'a' },
		{ kind: 'remove', text: 'b' },
		{ kind: 'add', text: 'd' },
		{ kind: 'context', text: 'c' },
	]);

	const hugeRemote = Array.from({ length: 1_600 }, (_, i) => `r-${i}`).join('\n');
	const hugeLocal = Array.from({ length: 1_600 }, (_, i) => `l-${i}`).join('\n');
	const fallbackDiff = computeLineDiff(hugeRemote, hugeLocal);
	assert.equal(fallbackDiff.filter((d) => d.kind === 'remove').length, 1_600);
	assert.equal(fallbackDiff.filter((d) => d.kind === 'add').length, 1_600);
});

test('safeVaultContentPath and safeRepoTargetPath block protected directories and traversal vectors', () => {
	const obsidianDir = `.${'obsidian'}`;
	assert.equal(safeVaultContentPath('Notes/Article.md', obsidianDir), true);
	assert.equal(safeVaultContentPath('Notes/Article.md', '.custom-cfg'), true);

	for (const blockedVaultPath of [
		`${obsidianDir}/app.json`,
		`.${'OBSIDIAN'}/plugins/baukasten-press/data.json`,
		`sub/${obsidianDir}/workspace.json`,
		'.custom-cfg',
		'.Custom-Cfg/plugins/data.json',
		'notes/.custom-cfg/secret.md',
		'../secret.md',
		'notes/%2e%2e/secret.md',
		'notes/%2E%2E/secret.md',
		'notes/%2fsecret.md',
		'notes/%5Csecret.md',
		'notes\\secret.md',
		'C:/vault/note.md',
		'notes/bad\0.md',
	]) {
		assert.equal(safeVaultContentPath(blockedVaultPath, '.custom-cfg'), false, blockedVaultPath);
	}

	for (const badConfigDir of ['', '/', '../cfg', 'cfg/', 'a\\b', 'a//b', 'a\0b']) {
		assert.equal(safeVaultContentPath('Notes/Article.md', badConfigDir), false);
	}

	assert.equal(safeRepoTargetPath('src/content/blog/post.md'), true);
	assert.equal(safeRepoTargetPath('', { allowEmptyRoot: false }), false);
	assert.equal(safeRepoTargetPath('', { allowEmptyRoot: true }), true);
	for (const blockedRepoPath of [
		'.github',
		'.github/workflows/ci.yml',
		'.GITHUB/WORKFLOWS/deploy.yml',
		'sub/.github/CODEOWNERS',
		'.git',
		'.git/config',
		'sub/.Git/hooks/pre-commit',
		'../outside.md',
		'src\\content\\post.md',
	]) {
		assert.equal(safeRepoTargetPath(blockedRepoPath), false, blockedRepoPath);
	}
});

test('hasUnsafeKeysDeep rejects prototype pollution, accessors, symbols, cycles, and excessive depth', () => {
	assert.equal(hasUnsafeKeysDeep({ ok: [1, 'two', true, null, undefined] }), false);

	const parsedProto = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
	assert.equal(hasUnsafeKeysDeep(parsedProto), true);

	for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
		const nonEnum: Record<string, unknown> = {};
		Object.defineProperty(nonEnum, unsafeKey, { value: { polluted: true }, enumerable: false });
		assert.equal(hasUnsafeKeysDeep(nonEnum), true, unsafeKey);
	}

	const withSymbol: Record<symbol, unknown> = {};
	withSymbol[Symbol('hidden')] = 'value';
	assert.equal(hasUnsafeKeysDeep(withSymbol), true);

	let getterInvoked = false;
	const withGetter = {};
	Object.defineProperty(withGetter, 'trap', {
		enumerable: true,
		get() {
			getterInvoked = true;
			return 'boom';
		},
	});
	assert.equal(hasUnsafeKeysDeep(withGetter), true);
	assert.equal(getterInvoked, false);

	const cyclic: Record<string, unknown> = {};
	cyclic.self = cyclic;
	assert.equal(hasUnsafeKeysDeep(cyclic), true);

	const shared = { nested: 'value' };
	assert.equal(hasUnsafeKeysDeep({ left: shared, right: shared }), false);

	let deep: Record<string, unknown> = { leaf: 1 };
	for (let i = 0; i < 66; i += 1) {
		deep = { child: deep };
	}
	assert.equal(hasUnsafeKeysDeep(deep), true);

	let withinLimit: Record<string, unknown> = { leaf: 1 };
	for (let i = 0; i < 63; i += 1) {
		withinLimit = { child: withinLimit };
	}
	assert.equal(hasUnsafeKeysDeep(withinLimit), false);

	const validDate = new Date('2026-12-15T00:00:00.000Z');
	assert.equal(hasUnsafeKeysDeep({ date: validDate }), true);
	assert.equal(hasUnsafeKeysDeep({ date: validDate }, { allowValidDate: true }), false);
	assert.equal(hasUnsafeKeysDeep({ date: new Date('invalid') }, { allowValidDate: true }), true);
	assert.equal(hasUnsafeKeysDeep({ fn: () => 1 }), true);
	assert.equal(hasUnsafeKeysDeep({ big: 1n }), true);
});

test('sanitizeErrorSummary redacts credentials, strips stack traces, removes control characters, and bounds length', () => {
	const leaky = new Error(
		'Auth failed with github_pat_synthetic123 and ghp_synthetic456 and gho_synthetic789 '
		+ 'plus Bearer synthetic-jwt Authorization: Basic dXNlcjpwYXNz '
		+ 'https://alice:topsecret@github.com/org/repo password=mysecret token=abc\r\n'
		+ '    at sendRequest (src/github.ts:42:9)\n'
		+ '    at async publish (src/main.ts:10:2)',
	);
	const summary = sanitizeErrorSummary(leaky);
	assert.equal(summary.includes('synthetic123'), false);
	assert.equal(summary.includes('synthetic456'), false);
	assert.equal(summary.includes('synthetic789'), false);
	assert.equal(summary.includes('synthetic-jwt'), false);
	assert.equal(summary.includes('dXNlcjpwYXNz'), false);
	assert.equal(summary.includes('topsecret'), false);
	assert.equal(summary.includes('mysecret'), false);
	assert.equal(summary.includes('sendRequest'), false);
	assert.equal(/[\r\n]/.test(summary), false);
	assert.ok(summary.includes('[REDACTED_TOKEN]'));
	assert.ok(summary.includes('https://[REDACTED]@github.com/org/repo'));

	const inline = sanitizeErrorSummary('Failed at callSite (src/mod.ts:12:34) Stack Trace leaked');
	assert.equal(inline.includes('callSite'), false);
	assert.equal(/stack\s*trace/i.test(inline), false);

	const oversized = sanitizeErrorSummary('x'.repeat(650));
	assert.equal(oversized.length, 500);
	assert.equal(oversized.endsWith('...'), true);

	assert.equal(sanitizeErrorSummary('   \n\t  '), 'Unexpected operation failure');
	assert.equal(sanitizeErrorSummary({ token: 'ghp_secret' }), 'Unexpected operation failure');
});

test('PAT validation, OAuth scope check, HTTPS check, and Secret ID obey security rules', () => {
	assert.equal(GITHUB_PAT_SECRET_ID, 'baukasten-press-github-pat');

	assert.deepEqual(validateGitHubPatInput('  github_pat_synthetic_token  '), {
		ok: true,
		token: 'github_pat_synthetic_token',
		isFineGrained: true,
	});
	assert.deepEqual(validateGitHubPatInput('ghp_classic_synthetic_token'), {
		ok: true,
		token: 'ghp_classic_synthetic_token',
		isFineGrained: false,
	});
	for (const badPat of [
		null,
		123,
		'',
		'   ',
		'Bearer github_pat_synthetic',
		'github_pat_line\nbreak',
		'github_pat_cr\rbreak',
		'github_pat_with space',
		'github_pat_nonascii_€',
	]) {
		assert.equal(validateGitHubPatInput(badPat).ok, false);
	}

	assert.deepEqual(hasForbiddenOAuthScopes('repo, read:user, admin:public_key'), ['admin:*']);
	assert.deepEqual(hasForbiddenOAuthScopes('repo, read:user'), []);
	assert.deepEqual(hasForbiddenOAuthScopes(null), []);
	assert.deepEqual(hasForbiddenOAuthScopes('repo, workflow, delete_repo, site_admin, WORKFLOW, admin:org, admin:github_pat_SECRET123'), [
		'workflow',
		'delete_repo',
		'site_admin',
		'admin:*',
	]);

	assert.equal(isSafeHttpsUrl('https://api.github.com/repos/a/b', 'api.github.com'), true);
	assert.equal(isSafeHttpsUrl('http://api.github.com/repos/a/b', 'api.github.com'), false);
	assert.equal(isSafeHttpsUrl('https://user:pass@api.github.com/repos/a/b', 'api.github.com'), false);
	assert.equal(isSafeHttpsUrl('https://evil.example/repos/a/b', 'api.github.com'), false);
	assert.equal(isSafeHttpsUrl('not-a-url'), false);
});

test('ConfirmationSessionRegistry enforces single-use consumption, expiry, destination, snapshot, and artifact pins', () => {
	const registry = new ConfirmationSessionRegistry();
	const destination = {
		owner: 'horace',
		repo: 'astro-site',
		targetBranch: 'main',
		publishMode: 'direct' as const,
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('src/assets/blog'),
	};
	const pinNote = {
		repoPath: asPosixRelativePath('src/content/blog/post.md'),
		contentSha256: SHA256_A,
		gitBlobSha1: BLOB_A,
	};
	const pinAsset = {
		repoPath: asPosixRelativePath('src/assets/blog/cover.png'),
		contentSha256: SHA256_B,
		gitBlobSha1: BLOB_B,
	};

	const session = registry.issue({
		sessionId: 'session-1',
		profileId: 'default-astro',
		destination,
		snapshotHash: SHA256_A,
		artifactPins: [pinNote, pinAsset],
		issuedAt: T0,
		expiresAt: T1,
	});
	assert.equal(session.consumed, false);

	assert.equal(
		registry.consume(session.sessionId, {
			now: T2,
			profileId: 'default-astro',
			destination,
			snapshotHash: SHA256_A,
			artifactPins: [pinNote, pinAsset],
		}).ok,
		false,
	);
	assert.equal(
		registry.consume(session.sessionId, {
			now: T1,
			profileId: 'default-astro',
			destination: { ...destination, publishMode: 'pr' },
			snapshotHash: SHA256_A,
			artifactPins: [pinNote, pinAsset],
		}).ok,
		false,
	);
	assert.equal(
		registry.consume(session.sessionId, {
			now: T1,
			profileId: 'default-astro',
			destination,
			snapshotHash: SHA256_B,
			artifactPins: [pinNote, pinAsset],
		}).ok,
		false,
	);
	assert.equal(
		registry.consume(session.sessionId, {
			now: T1,
			profileId: 'default-astro',
			destination,
			snapshotHash: SHA256_A,
			artifactPins: [{ ...pinNote, gitBlobSha1: BLOB_B }, pinAsset],
		}).ok,
		false,
	);

	const consumed = registry.consume(session.sessionId, {
		now: T1,
		profileId: 'default-astro',
		destination,
		snapshotHash: SHA256_A,
		artifactPins: [pinAsset, pinNote],
	});
	assert.equal(consumed.ok, true);
	if (consumed.ok) {
		assert.equal(consumed.session.consumed, true);
	}

	const replay = registry.consume(session.sessionId, {
		now: T1,
		profileId: 'default-astro',
		destination,
		snapshotHash: SHA256_A,
		artifactPins: [pinNote, pinAsset],
	});
	assert.equal(replay.ok, false);
	if (!replay.ok) {
		assert.equal(replay.code, 'already_consumed');
	}
});

test('Astro site profile and plugin data envelope validation fail closed and preserve legacy data', () => {
	assert.equal(parseAstroSiteProfileV1(DEFAULT_ASTRO_SITE_PROFILE).ok, false);

	const validProfile = {
		...DEFAULT_ASTRO_SITE_PROFILE,
		targetRepo: 'horace/astro-site',
	};
	const parsedValid = parseAstroSiteProfileV1(validProfile);
	assert.equal(parsedValid.ok, true);

	assert.equal(
		parseAstroSiteProfileV1({
			...validProfile,
			assetMode: 'public',
			assetsDir: 'public/images',
		}).ok,
		true,
	);
	assert.equal(
		parseAstroSiteProfileV1({
			...validProfile,
			assetMode: 'public',
			assetsDir: 'src/assets/blog',
		}).ok,
		false,
	);
	assert.equal(
		parseAstroSiteProfileV1({
			...validProfile,
			assetMode: 'public',
			assetsDir: 'public-assets',
		}).ok,
		false,
	);
	assert.equal(
		parseAstroSiteProfileV1({
			...validProfile,
			contentDir: '.github/workflows',
		}).ok,
		false,
	);
	assert.equal(
		parseAstroSiteProfileV1({
			...validProfile,
			siteBase: 'blog/',
		}).ok,
		false,
	);
	assert.equal(
		parseAstroSiteProfileV1({
			...validProfile,
			siteBase: '//evil.example/blog',
		}).ok,
		false,
	);

	assert.equal(parsePluginDataEnvelope(null).kind, 'fresh-empty');
	assert.equal(parsePluginDataEnvelope(undefined).kind, 'fresh-empty');

	const v3 = parsePluginDataEnvelope({ schemaVersion: 3, activeProfile: validProfile });
	assert.equal(v3.kind, 'v3');

	const legacyV1Raw = { schemaVersion: 1, queue: [{ sourcePath: 'Notes/a.md', queuedAt: T0 }] };
	const legacyV1 = parsePluginDataEnvelope(legacyV1Raw);
	assert.equal(legacyV1.kind, 'legacy-v1');
	if (legacyV1.kind === 'legacy-v1') {
		assert.deepEqual(legacyV1.suggestedEnvelope.legacyQueueArchive, legacyV1Raw);
	}

	const legacyV2Raw = { schemaVersion: 2, entries: [], selectionBatches: [] };
	const legacyV2 = parsePluginDataEnvelope(legacyV2Raw);
	assert.equal(legacyV2.kind, 'legacy-v2');
	if (legacyV2.kind === 'legacy-v2') {
		assert.deepEqual(legacyV2.suggestedEnvelope.legacyQueueArchive, legacyV2Raw);
	}

	assert.equal(parsePluginDataEnvelope({}).kind, 'corrupted');
	assert.equal(parsePluginDataEnvelope({ schemaVersion: 3, activeProfile: DEFAULT_ASTRO_SITE_PROFILE }).kind, 'corrupted');
	assert.equal(parsePluginDataEnvelope(JSON.parse('{"schemaVersion":3,"activeProfile":null,"__proto__":{"x":1}}')).kind, 'corrupted');
});

test('publication index file validation accepts valid records and fails closed on corruption', () => {
	const empty = createEmptyPublicationIndexFileV1();
	assert.deepEqual(parsePublicationIndexFileV1(empty), { ok: true, value: empty });

	const localPath = asPosixRelativePath('Notes/Hello.md');
	const key = indexRecordKey(localPath, 'default-astro');
	assert.equal(key, 'Notes/Hello.md::default-astro');

	const validIndex = {
		schemaVersion: 1 as const,
		records: {
			[key]: {
				localPath,
				profileId: 'default-astro',
				targetRepo: 'horace/astro-site',
				targetBranch: 'main',
				remotePath: asPosixRelativePath('src/content/blog/hello.md'),
				lastMergedBlobSha: BLOB_A,
				lastSubmittedBlobSha: BLOB_B,
				lastCommitSha: COMMIT_A,
				lastPrNumber: 12,
				prBranch: 'baukasten/hello',
				prHeadSha: COMMIT_A,
				updatedAt: T0,
				optionalAnchorId: 'anchor-1',
				pendingPublish: {
					intentId: 'intent-1',
					publishMode: 'pr' as const,
					targetRepo: 'horace/astro-site',
					targetBranch: 'main',
					remotePath: asPosixRelativePath('src/content/blog/hello.md'),
					expectedBlobSha: BLOB_B,
					snapshotHash: SHA256_A,
					prBranch: 'baukasten/hello',
					startedAt: T0,
				},
			},
		},
	};
	assert.equal(parsePublicationIndexFileV1(validIndex).ok, true);

	assert.equal(parsePublicationIndexFileV1(null).ok, false);
	assert.equal(parsePublicationIndexFileV1({ schemaVersion: 2, records: {} }).ok, false);
	assert.equal(
		parsePublicationIndexFileV1(JSON.parse('{"schemaVersion":1,"records":{},"__proto__":{"bad":true}}')).ok,
		false,
	);
	assert.equal(
		parsePublicationIndexFileV1({
			schemaVersion: 1,
			records: {
				'wrong-key': validIndex.records[key],
			},
		}).ok,
		false,
	);
	assert.equal(
		parsePublicationIndexFileV1({
			schemaVersion: 1,
			records: {
				[key]: {
					...validIndex.records[key],
					remotePath: '.github/workflows/ci.yml',
				},
			},
		}).ok,
		false,
	);
	assert.equal(
		parsePublicationIndexFileV1({
			schemaVersion: 1,
			records: {
				[key]: {
					...validIndex.records[key],
					lastPrNumber: 0,
				},
			},
		}).ok,
		false,
	);
});
