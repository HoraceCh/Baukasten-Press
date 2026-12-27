import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';

import { GitHubProvider } from '../src/adapters/github/github-provider';
import { ContentPipeline } from '../src/application/content-pipeline';
import { MediaPipeline } from '../src/application/media-pipeline';
import type {
	ClockPort,
	HttpRequestOptions,
	HttpResponseData,
	HttpTransportPort,
	ImageRotatorPort,
	SecretCredentialPort,
	SiteProfileStorePort,
	VaultSourcePort,
	YamlCodecPort,
} from '../src/application/ports';
import {
	PublicationIndexService,
	type IndexStoragePort,
} from '../src/application/publication-index-service';
import {
	PublishWorkflowCoordinator,
	computeBatchSnapshotHash,
} from '../src/application/publish-workflow';
import { SiteProfileService } from '../src/application/site-profile-service';
import type { GitPublishAssetEntry } from '../src/contracts/git-provider';
import {
	indexRecordKey,
	type PendingPublishIntentV1,
	type PublicationIndexRecordV2,
} from '../src/contracts/publication-index';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
	type PluginDataLoadResult,
	type PluginSettingsEnvelopeV4,
} from '../src/contracts/site-profile';
import {
	ConfirmationSessionRegistry,
	MAX_BATCH_NOTES,
	MAX_BATCH_NOTE_BYTES,
	MAX_BATCH_ROTATED_IMAGES,
	MAX_BATCH_TOTAL_FILES,
	MAX_BATCH_TOTAL_UPLOAD_BYTES,
	isSafeBatchRepoTargetPath,
	safeRepoTargetPath,
	stripBidiAndControlChars,
	validateBatchCommitText,
} from '../src/contracts/v422-security';
import {
	deriveDefaultBatchPrBranch,
	isValidBatchPrBranch,
} from '../src/domain/astro-paths';
import {
	asContentSha256,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	bytesToBase64,
	gitBlobSha1Bytes,
	gitBlobSha1Text,
	sha256Bytes,
	sha256Text,
	type GitBlobSha1,
	type GitCommitSha1,
	type PosixRelativePath,
} from '../src/domain/v422-types';

const T0 = asIsoUtcTimestamp('2026-12-25T15:00:00.000Z');
const T1 = asIsoUtcTimestamp('2026-12-25T15:05:00.000Z');
const PAT = 'github_pat_batchSynthetic_1234567890';
const BASE_COMMIT = asGitCommitSha1(sha1Hex('base-commit'));
const BASE_TREE = asGitCommitSha1(sha1Hex('base-tree'));
const NEW_TREE = asGitCommitSha1(sha1Hex('new-tree'));
const NEW_COMMIT = asGitCommitSha1(sha1Hex('new-commit'));
const MERGE_COMMIT = asGitCommitSha1(sha1Hex('merge-commit'));

function sha1Hex(label: string): string {
	return createHash('sha1').update(label).digest('hex');
}

function makeClock(nowIso = T0): ClockPort {
	const current = nowIso;
	return {
		nowIso: () => current,
		nowMs: () => Date.parse(current),
	};
}

function makeProfile(overrides?: Partial<AstroSiteProfileV1>): AstroSiteProfileV1 {
	const parsed = parseAstroSiteProfileV1({
		...DEFAULT_ASTRO_SITE_PROFILE,
		profileId: 'site-alpha',
		targetRepo: 'horace/site-alpha',
		targetBranch: 'main',
		publishMode: 'direct',
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('src/assets/blog'),
		...overrides,
	});
	if (!parsed.ok) {
		throw new Error(parsed.error);
	}
	return parsed.value;
}

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.byteLength; i += 1) {
		crc ^= bytes[i] ?? 0;
		for (let bit = 0; bit < 8; bit += 1) {
			const mask = -(crc & 1);
			crc = (crc >>> 1) ^ (0xedb88320 & mask);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
	const chunk = new Uint8Array(12 + data.byteLength);
	const view = new DataView(chunk.buffer);
	view.setUint32(0, data.byteLength, false);
	for (let i = 0; i < 4; i += 1) {
		chunk[4 + i] = type.charCodeAt(i);
	}
	chunk.set(data, 8);
	const crcInput = chunk.subarray(4, 8 + data.byteLength);
	view.setUint32(8 + data.byteLength, crc32(crcInput), false);
	return chunk;
}

function makeMinimalPng(tagByte: number, options?: { readonly orientation?: number }): Uint8Array {
	const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
	const ihdrData = new Uint8Array(13);
	const ihdrView = new DataView(ihdrData.buffer);
	ihdrView.setUint32(0, 1, false);
	ihdrView.setUint32(4, 1, false);
	ihdrData[8] = 8; // bit depth
	ihdrData[9] = 2; // RGB
	const chunks: Uint8Array[] = [signature, makePngChunk('IHDR', ihdrData)];
	if (options?.orientation !== undefined) {
		// Minimal big-endian TIFF EXIF with Orientation tag (0x0112)
		const exif = new Uint8Array(26);
		exif.set([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08], 0);
		exif.set([0x00, 0x01], 8); // 1 IFD entry
		exif.set([0x01, 0x12], 10); // Orientation
		exif.set([0x00, 0x03], 12); // SHORT
		exif.set([0x00, 0x00, 0x00, 0x01], 14); // count = 1
		exif.set([0x00, options.orientation, 0x00, 0x00], 18); // value
		chunks.push(makePngChunk('eXIf', exif));
	}
	// Deterministic IDAT payload byte so distinct images get distinct hashes
	const idatData = new Uint8Array([0x78, 0x9c, 0x63, tagByte & 0xff, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
	chunks.push(makePngChunk('IDAT', idatData));
	chunks.push(makePngChunk('IEND', new Uint8Array(0)));
	const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

class MemoryIndexStorage implements IndexStoragePort {
	public primary: string | null = null;
	public backup: string | null = null;
	public primaryWrites = 0;
	public backupWrites = 0;
	public failPrimaryWrites = false;

	public readPrimary(): Promise<string | null> {
		return Promise.resolve(this.primary);
	}

	public readBackup(): Promise<string | null> {
		return Promise.resolve(this.backup);
	}

	public writeBackup(content: string): Promise<void> {
		this.backupWrites += 1;
		this.backup = content;
		return Promise.resolve();
	}

	public writePrimary(content: string): Promise<void> {
		if (this.failPrimaryWrites) {
			return Promise.reject(new Error('Simulated disk failure'));
		}
		this.primaryWrites += 1;
		this.primary = content;
		return Promise.resolve();
	}
}

class MemoryVault implements VaultSourcePort {
	public readonly notes = new Map<string, string>();
	public readonly assets = new Map<string, Uint8Array>();
	public readonly unsaved = new Map<string, string[]>();
	public readonly linkMap = new Map<string, PosixRelativePath>();

	public getConfigDir(): string {
		return `.${'obsidian'}`;
	}

	public findUnsavedViews(sourcePath: PosixRelativePath): readonly string[] {
		return this.unsaved.get(sourcePath) ?? [];
	}

	public readNote(sourcePath: PosixRelativePath): Promise<string | null> {
		return Promise.resolve(this.notes.get(sourcePath) ?? null);
	}

	public readAssetBytes(vaultPath: PosixRelativePath): Promise<Uint8Array | null> {
		const data = this.assets.get(vaultPath);
		return Promise.resolve(data ? data.slice() : null);
	}

	public exists(vaultPath: PosixRelativePath): Promise<boolean> {
		return Promise.resolve(this.notes.has(vaultPath) || this.assets.has(vaultPath));
	}

	public resolveLinkTarget(linkPath: string, _fromSourcePath: PosixRelativePath): PosixRelativePath | null {
		return this.linkMap.get(linkPath) ?? (this.assets.has(linkPath) ? asPosixRelativePath(linkPath) : null);
	}

	public listMarkdownNotes(): readonly PosixRelativePath[] {
		return Array.from(this.notes.keys())
			.map((k) => asPosixRelativePath(k))
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	}
}

class MemoryProfileStore implements SiteProfileStorePort {
	public envelope: PluginSettingsEnvelopeV4;
	public onBeforeGetActiveProfile: (() => void) | null = null;

	public constructor(profile: AstroSiteProfileV1) {
		this.envelope = {
			schemaVersion: 4,
			activeProfileId: profile.profileId,
			profiles: [profile],
		};
	}

	public loadEnvelope(): Promise<PluginDataLoadResult> {
		if (this.onBeforeGetActiveProfile) {
			this.onBeforeGetActiveProfile();
		}
		return Promise.resolve({
			kind: 'v4',
			envelope: this.envelope,
		});
	}

	public saveEnvelope(envelope: PluginSettingsEnvelopeV4): Promise<void> {
		this.envelope = envelope;
		return Promise.resolve();
	}
}

class MemorySecretStore implements SecretCredentialPort {
	public readonly tokens = new Map<string, string>();
	public onBeforeGetPat: (() => void) | null = null;

	public getGitHubPat(profileId: string): Promise<string | null> {
		if (this.onBeforeGetPat) {
			this.onBeforeGetPat();
		}
		return Promise.resolve(this.tokens.get(profileId) ?? null);
	}

	public setGitHubPat(profileId: string, token: string): Promise<void> {
		this.tokens.set(profileId, token);
		return Promise.resolve();
	}

	public clearGitHubPat(profileId: string): Promise<void> {
		this.tokens.delete(profileId);
		return Promise.resolve();
	}
}

const yamlCodec: YamlCodecPort = {
	parse: (text) => yaml.load(text),
	stringify: (value) => yaml.dump(value),
};

const passthroughRotator: ImageRotatorPort = {
	rotateUpright: (bytes) => Promise.resolve(makeMinimalPng((bytes[3] ?? 1) + 100)),
};

function jsonResponse(status: number, body: unknown, headers?: Readonly<Record<string, string>>): HttpResponseData {
	return {
		status,
		headers: headers ?? {},
		text: JSON.stringify(body),
		json: body,
	};
}

class RecordingHttpTransport implements HttpTransportPort {
	public readonly calls: HttpRequestOptions[] = [];
	public inFlight = 0;
	public maxInFlight = 0;

	public constructor(
		private readonly handler: (req: HttpRequestOptions) => Promise<HttpResponseData> | HttpResponseData,
	) {}

	public async request(options: HttpRequestOptions): Promise<HttpResponseData> {
		this.calls.push(options);
		this.inFlight += 1;
		if (this.inFlight > this.maxInFlight) {
			this.maxInFlight = this.inFlight;
		}
		try {
			return await this.handler(options);
		} finally {
			this.inFlight -= 1;
		}
	}
}

function makeAssetEntry(
	sourceVaultPath: string,
	targetRepoPath: string,
	bytes: Uint8Array,
): Promise<GitPublishAssetEntry> {
	return Promise.all([sha256Bytes(bytes), gitBlobSha1Bytes(bytes)]).then(([outputSha256, gitBlobSha1]) => ({
		sourceVaultPath: asPosixRelativePath(sourceVaultPath),
		targetRepoPath: asPosixRelativePath(targetRepoPath),
		outputBytes: bytes,
		outputSha256,
		gitBlobSha1,
		transformKind: 'lossless-strip',
		iccRetained: true,
	}));
}

function createHarness(options: {
	readonly profile: AstroSiteProfileV1;
	readonly http: HttpTransportPort;
}) {
	const clock = makeClock();
	const vault = new MemoryVault();
	const indexStorage = new MemoryIndexStorage();
	const indexService = new PublicationIndexService(indexStorage, { clock });
	const profileStore = new MemoryProfileStore(options.profile);
	const secretStore = new MemorySecretStore();
	secretStore.tokens.set(options.profile.profileId, PAT);
	const siteProfileService = new SiteProfileService(profileStore, secretStore);
	const confirmationRegistry = new ConfirmationSessionRegistry(() => clock.nowIso());
	const gitProvider = new GitHubProvider(options.http, clock, confirmationRegistry, 'Baukasten-Press/0.3.0');
	const contentPipeline = new ContentPipeline(vault, yamlCodec, clock);
	const mediaPipeline = new MediaPipeline(passthroughRotator);
	const coordinator = new PublishWorkflowCoordinator({
		vault,
		siteProfileService,
		indexService,
		contentPipeline,
		mediaPipeline,
		gitProvider,
		secretStore,
		confirmationRegistry,
		clock,
		uuidFactory: (() => {
			let counter = 0;
			return () => {
				counter += 1;
				return `batch-intent-${counter}`;
			};
		})(),
	});
	return {
		clock,
		vault,
		indexStorage,
		indexService,
		profileStore,
		secretStore,
		siteProfileService,
		confirmationRegistry,
		gitProvider,
		coordinator,
	};
}

function makeStandardRemoteHandler(state: {
	readonly branchSha?: GitCommitSha1 | null;
	readonly emptyRepo?: boolean;
	readonly treeEntries?: readonly { readonly path: string; readonly mode: string; readonly type: string; readonly sha: string }[];
	readonly fileContents?: Readonly<Record<string, string>>;
	readonly openPrs?: Readonly<Record<number, Record<string, unknown>>>;
	readonly existingBranches?: ReadonlySet<string>;
	readonly onRefPatch?: (body: unknown) => HttpResponseData | null;
	readonly onRefPost?: (body: unknown) => HttpResponseData | null;
	readonly onPullPost?: (body: unknown) => HttpResponseData | null;
}) {
	return (req: HttpRequestOptions): HttpResponseData => {
		const url = new URL(req.url);
		const pathname = url.pathname;
		const method = req.method;

		if (method === 'GET' && /\/repos\/[^/]+\/[^/]+$/.test(pathname)) {
			return jsonResponse(200, { default_branch: 'main', permissions: { push: true } });
		}
		if (method === 'GET' && pathname.includes('/git/ref/heads/')) {
			const branch = decodeURIComponent(pathname.split('/git/ref/heads/')[1] ?? '');
			if (state.emptyRepo && branch === 'main') {
				return jsonResponse(409, { message: 'Git Repository is empty.' });
			}
			if (state.existingBranches?.has(branch)) {
				return jsonResponse(200, { object: { sha: BASE_COMMIT } });
			}
			if (branch === 'main' && state.branchSha !== null) {
				return jsonResponse(200, { object: { sha: state.branchSha ?? BASE_COMMIT } });
			}
			return jsonResponse(404, { message: 'Not Found' });
		}
		if (method === 'GET' && pathname.includes('/git/commits/')) {
			return jsonResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
		}
		if (method === 'GET' && pathname.includes('/git/trees/')) {
			return jsonResponse(200, {
				sha: BASE_TREE,
				truncated: false,
				tree: state.treeEntries ?? [],
			});
		}
		if (method === 'GET' && pathname.includes('/contents/')) {
			const encodedPath = pathname.split('/contents/')[1] ?? '';
			const decodedPath = encodedPath.split('/').map((s) => decodeURIComponent(s)).join('/');
			const content = state.fileContents?.[decodedPath];
			if (content === undefined) {
				return jsonResponse(404, { message: 'Not Found' });
			}
			const blobSha = createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');
			return jsonResponse(200, {
				type: 'file',
				path: decodedPath,
				sha: blobSha,
				content: bytesToBase64(new TextEncoder().encode(content)),
			});
		}
		if (method === 'GET' && /\/pulls\/\d+$/.test(pathname)) {
			const num = Number(pathname.split('/pulls/')[1]);
			const pr = state.openPrs?.[num];
			if (!pr) {
				return jsonResponse(404, { message: 'Not Found' });
			}
			return jsonResponse(200, pr);
		}
		if (method === 'POST' && pathname.endsWith('/git/blobs')) {
			const body = JSON.parse(String(req.body ?? '{}')) as { content: string };
			const decoded = Buffer.from(body.content, 'base64');
			const sha = createHash('sha1').update(`blob ${decoded.byteLength}\0`).update(decoded).digest('hex');
			return jsonResponse(201, { sha });
		}
		if (method === 'POST' && pathname.endsWith('/git/trees')) {
			return jsonResponse(201, { sha: NEW_TREE });
		}
		if (method === 'POST' && pathname.endsWith('/git/commits')) {
			return jsonResponse(201, { sha: NEW_COMMIT });
		}
		if (method === 'PATCH' && pathname.includes('/git/refs/heads/')) {
			if (state.onRefPatch) {
				const custom = state.onRefPatch(JSON.parse(String(req.body ?? '{}')));
				if (custom) return custom;
			}
			return jsonResponse(200, { object: { sha: NEW_COMMIT } });
		}
		if (method === 'POST' && pathname.endsWith('/git/refs')) {
			if (state.onRefPost) {
				const custom = state.onRefPost(JSON.parse(String(req.body ?? '{}')));
				if (custom) return custom;
			}
			return jsonResponse(201, { object: { sha: NEW_COMMIT } });
		}
		if (method === 'POST' && pathname.endsWith('/pulls')) {
			if (state.onPullPost) {
				const custom = state.onPullPost(JSON.parse(String(req.body ?? '{}')));
				if (custom) return custom;
			}
			return jsonResponse(201, {
				number: 77,
				html_url: 'https://github.com/horace/site-alpha/pull/77',
			});
		}
		return jsonResponse(404, { message: `Unhandled mock route: ${method} ${pathname}` });
	};
}

test('batch domain path helpers, safeRepoTargetPath hardening, stripBidiAndControlChars, and validateBatchCommitText', () => {
	const snap = asContentSha256('abcdef0123456789'.repeat(4));
	const branch = deriveDefaultBatchPrBranch(snap);
	assert.equal(branch, 'baukasten/batch-abcdef012345');
	assert.equal(branch.length, 28);
	assert.equal(isValidBatchPrBranch(branch), true);
	assert.equal(isValidBatchPrBranch(`${branch}-intent12`), true);
	assert.equal(isValidBatchPrBranch('baukasten/my-private-note'), false);
	assert.equal(isValidBatchPrBranch('baukasten/batch-short'), false);

	assert.equal(safeRepoTargetPath('src/content/blog/post.md'), true);
	assert.equal(safeRepoTargetPath('src/content/%2e%2e/secret.md'), false);
	assert.equal(safeRepoTargetPath('src/content/%2fsecret.md'), false);
	assert.equal(safeRepoTargetPath('src/content/%5csecret.md'), false);
	assert.equal(safeRepoTargetPath('src/content/cafe\u0301.md'), false);

	assert.equal(isSafeBatchRepoTargetPath('src/content/blog/ok.md'), true);
	assert.equal(isSafeBatchRepoTargetPath('src/content/.env'), false);
	assert.equal(isSafeBatchRepoTargetPath('src/content/.htaccess'), false);
	assert.equal(isSafeBatchRepoTargetPath('.vscode/settings.json'), false);
	assert.equal(isSafeBatchRepoTargetPath('.git/config'), false);
	assert.equal(isSafeBatchRepoTargetPath('.github/workflows/ci.yml'), false);

	assert.equal(stripBidiAndControlChars('note\u202Etxt\u2066\u0007\nname'), 'notetxt name');

	assert.equal(validateBatchCommitText({ commitMessage: 'Publish 2 notes', prTitle: 'Batch publish' }).ok, true);
	assert.equal(validateBatchCommitText({ commitMessage: 'Line 1\n  Baukasten-Publish-Id: spoof' }).ok, false);
	assert.equal(validateBatchCommitText({ commitMessage: 'Token github_pat_abc123' }).ok, false);
	assert.equal(validateBatchCommitText({ commitMessage: 'Token ghp_abc123' }).ok, false);
	assert.equal(validateBatchCommitText({ commitMessage: 'Authorization: Bearer xyz' }).ok, false);
	assert.equal(validateBatchCommitText({ commitMessage: 'Bearer xyz' }).ok, false);
	assert.equal(validateBatchCommitText({ commitMessage: 'ok', prTitle: 'Line1\nLine2' }).ok, false);
	assert.equal(validateBatchCommitText({ commitMessage: 'ok', prTitle: 'x'.repeat(257) }).ok, false);
	assert.equal(validateBatchCommitText({ commitMessage: 'x'.repeat(2001) }).ok, false);
	assert.equal(validateBatchCommitText({ commitMessage: 'bad\0char' }).ok, false);
	assert.equal(validateBatchCommitText({ commitMessage: 'ok', prBody: 'x'.repeat(16385) }).ok, false);
});

test('ConfirmationSessionRegistry pins batch sets, rejects case-insensitive duplicates and >60 pins', () => {
	const registry = new ConfirmationSessionRegistry(() => T0);
	const destination = {
		owner: 'horace',
		repo: 'site-alpha',
		targetBranch: 'main',
		publishMode: 'direct' as const,
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('src/assets/blog'),
	};
	const sha = asContentSha256('a'.repeat(64));
	const blob = asGitBlobSha1('1'.repeat(40));
	const p1 = { repoPath: asPosixRelativePath('src/content/blog/a.md'), contentSha256: sha, gitBlobSha1: blob };
	const p2 = { repoPath: asPosixRelativePath('src/content/blog/b.md'), contentSha256: sha, gitBlobSha1: blob };

	assert.throws(() => registry.issue({
		sessionId: 'dup-case',
		profileId: 'site-alpha',
		destination,
		snapshotHash: sha,
		artifactPins: [p1, { ...p1, repoPath: asPosixRelativePath('src/content/blog/A.md') }],
		issuedAt: T0,
		expiresAt: T1,
	}));

	const tooManyPins = Array.from({ length: MAX_BATCH_TOTAL_FILES + 1 }, (_, i) => ({
		repoPath: asPosixRelativePath(`src/content/blog/n${i}.md`),
		contentSha256: sha,
		gitBlobSha1: blob,
	}));
	assert.throws(() => registry.issue({
		sessionId: 'too-many',
		profileId: 'site-alpha',
		destination,
		snapshotHash: sha,
		artifactPins: tooManyPins,
		issuedAt: T0,
		expiresAt: T1,
	}));

	const session = registry.issue({
		sessionId: 'batch-1',
		profileId: 'site-alpha',
		destination,
		snapshotHash: sha,
		artifactPins: [p1, p2],
		issuedAt: T0,
		expiresAt: T1,
	});
	// Missing pin rejected
	assert.equal(registry.consume(session.sessionId, {
		now: T0,
		profileId: 'site-alpha',
		destination,
		snapshotHash: sha,
		artifactPins: [p1],
	}).ok, false);
	// Order-independent exact match accepted
	assert.equal(registry.consume(session.sessionId, {
		now: T0,
		profileId: 'site-alpha',
		destination,
		snapshotHash: sha,
		artifactPins: [p2, p1],
	}).ok, true);
	// Replay rejected
	assert.equal(registry.consume(session.sessionId, {
		now: T0,
		profileId: 'site-alpha',
		destination,
		snapshotHash: sha,
		artifactPins: [p1, p2],
	}).ok, false);
});

test('computeBatchSnapshotHash is deterministic across ordering and sensitive to edits', async () => {
	const profile = makeProfile();
	const n1 = {
		sourcePath: asPosixRelativePath('Notes/a.md'),
		sourceSha256: asContentSha256('1'.repeat(64)),
		remotePath: asPosixRelativePath('src/content/blog/a.md'),
		noteSha256: asContentSha256('2'.repeat(64)),
		noteGitBlobSha1: asGitBlobSha1('3'.repeat(40)),
		assets: [],
	};
	const n2 = {
		sourcePath: asPosixRelativePath('Notes/b.md'),
		sourceSha256: asContentSha256('4'.repeat(64)),
		remotePath: asPosixRelativePath('src/content/blog/b.md'),
		noteSha256: asContentSha256('5'.repeat(64)),
		noteGitBlobSha1: asGitBlobSha1('6'.repeat(40)),
		assets: [],
	};
	const h1 = await computeBatchSnapshotHash(profile, [n1, n2]);
	const h2 = await computeBatchSnapshotHash(profile, [n2, n1]);
	assert.equal(h1, h2);
	const hChanged = await computeBatchSnapshotHash(profile, [{ ...n1, noteSha256: asContentSha256('9'.repeat(64)) }, n2]);
	assert.notEqual(h1, hChanged);
	const hDestChanged = await computeBatchSnapshotHash(makeProfile({ targetBranch: 'release' }), [n1, n2]);
	assert.notEqual(h1, hDestChanged);
});

test('prepareBatch classifies ready, conflict, unchanged, blocked notes, resolves ready sibling links, and keeps unpublished wikilinks private', async () => {
	const profile = makeProfile();
	const unchangedMd = '---\ntitle: Unchanged\n---\n\nSame content.\n';
	const unchangedBlob = await gitBlobSha1Text(unchangedMd);
	const conflictMd = '---\ntitle: Conflict\n---\n\nRemote drifted.\n';
	const readyMd = '---\ntitle: Ready\n---\n\nFresh note.\n';
	const siblingLinkMd = '---\ntitle: Sibling\n---\n\nSee [[ready-note]].\n';
	const privateLinkMd = '---\ntitle: PrivateLink\n---\n\nSee [[Private-Note]].\n';
	const unsavedMd = '---\ntitle: Unsaved\n---\n\nDirty editor.\n';

	const http = new RecordingHttpTransport(makeStandardRemoteHandler({
		treeEntries: [
			{ path: 'src/content/blog/unchanged-note.md', mode: '100644', type: 'blob', sha: unchangedBlob },
			{ path: 'src/content/blog/conflict-note.md', mode: '100644', type: 'blob', sha: sha1Hex('remote-conflict') },
		],
		fileContents: {
			'src/content/blog/unchanged-note.md': unchangedMd,
			'src/content/blog/conflict-note.md': '---\ntitle: Conflict\n---\n\nOld remote.\n',
		},
	}));
	const h = createHarness({ profile, http });
	h.vault.notes.set('Notes/ready-note.md', readyMd);
	h.vault.notes.set('Notes/unchanged-note.md', unchangedMd);
	h.vault.notes.set('Notes/conflict-note.md', conflictMd);
	h.vault.notes.set('Notes/sibling-link.md', siblingLinkMd);
	h.vault.notes.set('Notes/private-link.md', privateLinkMd);
	h.vault.notes.set('Notes/unsaved-note.md', unsavedMd);
	h.vault.unsaved.set('Notes/unsaved-note.md', ['unsaved-note']);
	h.vault.notes.set('Notes/dest-mismatch.md', '---\ntitle: Mismatch\n---\n\nBody.\n');
	h.vault.notes.set('Notes/pending-note.md', '---\ntitle: Pending\n---\n\nBody.\n');

	await h.indexService.upsertRecord({
		localPath: asPosixRelativePath('Notes/unchanged-note.md'),
		profileId: profile.profileId,
		targetRepo: profile.targetRepo,
		targetBranch: profile.targetBranch,
		remotePath: asPosixRelativePath('src/content/blog/unchanged-note.md'),
		lastMergedBlobSha: unchangedBlob,
		lastSubmittedBlobSha: unchangedBlob,
		lastCommitSha: BASE_COMMIT,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
		lastVerifiedLive: null,
		history: [],
	});

	await h.indexService.upsertRecord({
		localPath: asPosixRelativePath('Notes/dest-mismatch.md'),
		profileId: profile.profileId,
		targetRepo: 'other/repo',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/dest-mismatch.md'),
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: null,
		lastCommitSha: null,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
		lastVerifiedLive: null,
		history: [],
	});
	await h.indexService.setPendingPublish(
		asPosixRelativePath('Notes/pending-note.md'),
		profile.profileId,
		{
			localPath: asPosixRelativePath('Notes/pending-note.md'),
			profileId: profile.profileId,
			targetRepo: profile.targetRepo,
			targetBranch: profile.targetBranch,
			remotePath: asPosixRelativePath('src/content/blog/pending-note.md'),
			lastMergedBlobSha: null,
			lastSubmittedBlobSha: null,
			lastCommitSha: null,
			lastPrNumber: null,
			prBranch: null,
			prHeadSha: null,
			updatedAt: T0,
			lastVerifiedLive: null,
			history: [],
		},
		{
			intentId: 'old-intent',
			publishMode: 'direct',
			targetRepo: profile.targetRepo,
			targetBranch: profile.targetBranch,
			remotePath: asPosixRelativePath('src/content/blog/pending-note.md'),
			expectedBlobSha: asGitBlobSha1('2'.repeat(40)),
			snapshotHash: asContentSha256('b'.repeat(64)),
			prBranch: null,
			startedAt: T0,
			baseCommitSha: BASE_COMMIT,
		},
	);

	const state = await h.coordinator.prepareBatch([
		asPosixRelativePath('Notes/ready-note.md'),
		asPosixRelativePath('Notes/unchanged-note.md'),
		asPosixRelativePath('Notes/conflict-note.md'),
		asPosixRelativePath('Notes/sibling-link.md'),
		asPosixRelativePath('Notes/private-link.md'),
		asPosixRelativePath('Notes/unsaved-note.md'),
		asPosixRelativePath('Notes/dest-mismatch.md'),
		asPosixRelativePath('Notes/pending-note.md'),
	]);
	assert.equal(state.kind, 'review-ready');
	if (state.kind !== 'review-ready') return;

	const byPath = new Map(state.review.notes.map((n) => [n.localPath, n]));
	assert.equal(byPath.get(asPosixRelativePath('Notes/ready-note.md'))?.classification, 'ready');
	assert.equal(byPath.get(asPosixRelativePath('Notes/unchanged-note.md'))?.classification, 'unchanged');
	assert.equal(byPath.get(asPosixRelativePath('Notes/conflict-note.md'))?.classification, 'conflict');
	assert.equal(byPath.get(asPosixRelativePath('Notes/unsaved-note.md'))?.classification, 'blocked');
	assert.equal(byPath.get(asPosixRelativePath('Notes/dest-mismatch.md'))?.classification, 'blocked');
	assert.equal(byPath.get(asPosixRelativePath('Notes/pending-note.md'))?.classification, 'blocked');
	const sibling = byPath.get(asPosixRelativePath('Notes/sibling-link.md'));
	assert.equal(sibling?.classification, 'ready');
	assert.equal(sibling?.intraBatchLinkCount, 1);
	assert.ok(sibling?.processedContent?.derivedMarkdown.includes('[ready-note](/ready-note/)'));
	const priv = byPath.get(asPosixRelativePath('Notes/private-link.md'));
	assert.equal(priv?.classification, 'blocked');
	assert.equal(priv?.blockedByExcludedBatchLink, false);
	assert.ok(priv?.diagnostics.some((d) => d.code === 'PRIVATE_WIKILINK'));
});

test('prepareBatch blocks case-insensitive note collisions and rejects all-unchanged confirmation', async () => {
	const profile = makeProfile();
	const unchangedMd = '---\ntitle: Same\n---\n\nSame.\n';
	const unchangedBlob = await gitBlobSha1Text(unchangedMd);
	const http = new RecordingHttpTransport(makeStandardRemoteHandler({
		treeEntries: [
			{ path: 'src/content/blog/same.md', mode: '100644', type: 'blob', sha: unchangedBlob },
		],
		fileContents: { 'src/content/blog/same.md': unchangedMd },
	}));
	const h = createHarness({ profile, http });
	h.vault.notes.set('Notes/A.md', '---\nslug: collide\n---\n\nOne.\n');
	h.vault.notes.set('Notes/B.md', '---\nslug: COLLIDE\n---\n\nTwo.\n');
	h.vault.notes.set('Notes/Same.md', unchangedMd);

	const state = await h.coordinator.prepareBatch([
		asPosixRelativePath('Notes/A.md'),
		asPosixRelativePath('Notes/B.md'),
		asPosixRelativePath('Notes/Same.md'),
	]);
	assert.equal(state.kind, 'review-ready');
	if (state.kind !== 'review-ready') return;
	const a = state.review.notes.find((n) => n.localPath === 'Notes/A.md');
	const b = state.review.notes.find((n) => n.localPath === 'Notes/B.md');
	assert.equal(a?.classification, 'blocked');
	assert.equal(b?.classification, 'blocked');
	assert.ok(a?.diagnostics.some((d) => d.code === 'BATCH_NOTE_PATH_COLLISION'));
	assert.ok(b?.diagnostics.some((d) => d.code === 'BATCH_NOTE_PATH_COLLISION'));
	await assert.rejects(() => h.coordinator.requestBatchConfirmation([]));
});

test('publishBatch deduplicates identical asset blobs serially, handles direct & PR modes, empty repo, and conflict reuse disable', async () => {
	const profile = makeProfile({ publishMode: 'pr' });
	const imgBytes = makeMinimalPng(7);
	const a1 = await makeAssetEntry('assets/hero.png', 'src/assets/blog/note-a/hero-12345678.png', imgBytes);
	const a2 = await makeAssetEntry('assets/hero.png', 'src/assets/blog/note-b/hero-12345678.png', imgBytes);
	const md1 = '# Note A\n';
	const md2 = '# Note B\n';
	const [md1Sha, md1Blob, md2Sha, md2Blob] = await Promise.all([
		sha256Text(md1),
		gitBlobSha1Text(md1),
		sha256Text(md2),
		gitBlobSha1Text(md2),
	]);
	const snapHash = asContentSha256('c'.repeat(64));
	const expectedPrimary = deriveDefaultBatchPrBranch(snapHash);
	const fallbackBranch = `${expectedPrimary}-intent-1`;
	let createdRefName = '';
	let createdPrBody = '';

	const http = new RecordingHttpTransport(makeStandardRemoteHandler({
		existingBranches: new Set([expectedPrimary]),
		onRefPost: (body) => {
			createdRefName = (body as { ref: string }).ref;
			return jsonResponse(201, { object: { sha: NEW_COMMIT } });
		},
		onPullPost: (body) => {
			createdPrBody = (body as { body: string }).body;
			return jsonResponse(201, { number: 88, html_url: 'https://github.com/horace/site-alpha/pull/88' });
		},
	}));
	const clock = makeClock();
	const registry = new ConfirmationSessionRegistry(() => clock.nowIso());
	const provider = new GitHubProvider(http, clock, registry, 'Baukasten-Press/0.3.0');
	const destination = {
		owner: 'horace',
		repo: 'site-alpha',
		targetBranch: 'main',
		publishMode: 'pr' as const,
		contentDir: profile.contentDir,
		assetsDir: profile.assetsDir,
	};
	const session = registry.issue({
		profileId: profile.profileId,
		destination,
		snapshotHash: snapHash,
		artifactPins: [
			{ repoPath: asPosixRelativePath('src/content/blog/note-a.md'), contentSha256: md1Sha, gitBlobSha1: md1Blob },
			{ repoPath: asPosixRelativePath('src/content/blog/note-b.md'), contentSha256: md2Sha, gitBlobSha1: md2Blob },
			{ repoPath: a1.targetRepoPath, contentSha256: a1.outputSha256, gitBlobSha1: a1.gitBlobSha1 },
			{ repoPath: a2.targetRepoPath, contentSha256: a2.outputSha256, gitBlobSha1: a2.gitBlobSha1 },
		],
		issuedAt: T0,
		expiresAt: T1,
	});

	const res = await provider.publishBatch({
		profile,
		notes: [
			{
				localVaultPath: asPosixRelativePath('PrivateFolder/secret-a.md'),
				remotePath: asPosixRelativePath('src/content/blog/note-a.md'),
				markdownContent: md1,
				markdownSha256: md1Sha,
				markdownBlobSha1: md1Blob,
				snapshotHash: snapHash,
				expectedRemoteBlobSha: null,
				forceOverwriteConflict: false,
			},
			{
				localVaultPath: asPosixRelativePath('PrivateFolder/secret-b.md'),
				remotePath: asPosixRelativePath('src/content/blog/note-b.md'),
				markdownContent: md2,
				markdownSha256: md2Sha,
				markdownBlobSha1: md2Blob,
				snapshotHash: snapHash,
				expectedRemoteBlobSha: null,
				forceOverwriteConflict: false,
			},
		],
		assets: [a1, a2],
		baseCommitSha: BASE_COMMIT,
		baseTreeSha: BASE_TREE,
		commitMessage: 'Batch update',
		prTitle: 'Batch PR',
		intentId: 'intent-1',
		batchSnapshotHash: snapHash,
		confirmationSessionId: session.sessionId,
	}, PAT);

	assert.equal(res.kind, 'succeeded-pr');
	if (res.kind !== 'succeeded-pr') return;
	assert.equal(res.prBranch, fallbackBranch);
	assert.equal(createdRefName, `refs/heads/${fallbackBranch}`);
	assert.equal(res.assetTransfer.totalAssetPaths, 2);
	assert.equal(res.assetTransfer.uploadedBlobs, 1);
	assert.equal(res.assetTransfer.deduplicatedWithinBatch, 1);
	assert.equal(http.maxInFlight, 1);
	assert.equal(createdPrBody.includes('PrivateFolder'), false);
	assert.equal(createdPrBody.includes(PAT), false);

	const blobCalls = http.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/git/blobs'));
	assert.equal(blobCalls.length, 3); // 2 notes + 1 deduped asset

	// Reject reusableRemoteAssetBlobs when ANY note has forceOverwriteConflict: true (0 HTTP calls)
	const zeroHttp = new RecordingHttpTransport(makeStandardRemoteHandler({}));
	const zeroProvider = new GitHubProvider(zeroHttp, clock, registry, 'Baukasten-Press/0.3.0');
	const badReuse = await zeroProvider.publishBatch({
		profile: makeProfile(),
		notes: [{
			localVaultPath: asPosixRelativePath('Notes/a.md'),
			remotePath: asPosixRelativePath('src/content/blog/note-a.md'),
			markdownContent: md1,
			markdownSha256: md1Sha,
			markdownBlobSha1: md1Blob,
			snapshotHash: snapHash,
			expectedRemoteBlobSha: null,
			forceOverwriteConflict: true,
		}],
		assets: [a1],
		reusableRemoteAssetBlobs: { [a1.targetRepoPath]: a1.gitBlobSha1 },
		baseCommitSha: BASE_COMMIT,
		commitMessage: 'Overwrite',
		intentId: 'intent-reuse',
		batchSnapshotHash: snapHash,
		confirmationSessionId: 'unused',
	}, PAT);
	assert.equal(badReuse.kind, 'failed');
	assert.equal(zeroHttp.calls.length, 0);

	// Empty repo direct mode succeeds with POST /git/refs, empty repo PR fails closed
	const emptyDirectHttp = new RecordingHttpTransport(makeStandardRemoteHandler({ emptyRepo: true }));
	const emptyRegistry = new ConfirmationSessionRegistry(() => clock.nowIso());
	const emptyProvider = new GitHubProvider(emptyDirectHttp, clock, emptyRegistry, 'Baukasten-Press/0.3.0');
	const emptySession = emptyRegistry.issue({
		profileId: 'site-alpha',
		destination: { ...destination, publishMode: 'direct' },
		snapshotHash: snapHash,
		artifactPins: [{ repoPath: asPosixRelativePath('src/content/blog/note-a.md'), contentSha256: md1Sha, gitBlobSha1: md1Blob }],
		issuedAt: T0,
		expiresAt: T1,
	});
	const emptyDirectRes = await emptyProvider.publishBatch({
		profile: makeProfile({ publishMode: 'direct' }),
		notes: [{
			localVaultPath: asPosixRelativePath('Notes/a.md'),
			remotePath: asPosixRelativePath('src/content/blog/note-a.md'),
			markdownContent: md1,
			markdownSha256: md1Sha,
			markdownBlobSha1: md1Blob,
			snapshotHash: snapHash,
			expectedRemoteBlobSha: null,
			forceOverwriteConflict: false,
		}],
		assets: [],
		baseCommitSha: null,
		commitMessage: 'Initial batch',
		intentId: 'intent-empty',
		batchSnapshotHash: snapHash,
		confirmationSessionId: emptySession.sessionId,
	}, PAT);
	assert.equal(emptyDirectRes.kind, 'succeeded-direct');
	assert.equal(emptyDirectHttp.calls.some((c) => c.method === 'POST' && c.url.endsWith('/git/refs')), true);

	const emptyPrHttp = new RecordingHttpTransport(makeStandardRemoteHandler({ emptyRepo: true }));
	const emptyPrProvider = new GitHubProvider(emptyPrHttp, clock, emptyRegistry, 'Baukasten-Press/0.3.0');
	const emptyPrRes = await emptyPrProvider.publishBatch({
		profile: makeProfile({ publishMode: 'pr' }),
		notes: [{
			localVaultPath: asPosixRelativePath('Notes/a.md'),
			remotePath: asPosixRelativePath('src/content/blog/note-a.md'),
			markdownContent: md1,
			markdownSha256: md1Sha,
			markdownBlobSha1: md1Blob,
			snapshotHash: snapHash,
			expectedRemoteBlobSha: null,
			forceOverwriteConflict: false,
		}],
		assets: [],
		baseCommitSha: null,
		commitMessage: 'Initial PR batch',
		prTitle: 'Initial PR batch',
		intentId: 'intent-empty-pr',
		batchSnapshotHash: snapHash,
		confirmationSessionId: 'unused',
	}, PAT);
	assert.equal(emptyPrRes.kind, 'failed');
	assert.equal(emptyPrHttp.calls.length, 0);

	const emptyPrHarness = createHarness({ profile: makeProfile({ publishMode: 'pr' }), http: emptyPrHttp });
	emptyPrHarness.vault.notes.set('Notes/a.md', md1);
	const emptyPrPrep = await emptyPrHarness.coordinator.prepareBatch([asPosixRelativePath('Notes/a.md')]);
	assert.equal(emptyPrPrep.kind, 'review-ready');
	if (emptyPrPrep.kind === 'review-ready') {
		assert.equal(emptyPrPrep.review.notes[0]?.classification, 'blocked');
		assert.ok(emptyPrPrep.review.notes[0]?.diagnostics.some((d) => d.code === 'EMPTY_REPOSITORY_PR_UNSUPPORTED'));
	}
});

test('resource ceilings block >20 notes, >1 MiB note, >25 MiB upload, and >5 rotated images', async () => {
	const profile = makeProfile();
	const http = new RecordingHttpTransport(makeStandardRemoteHandler({}));
	const h = createHarness({ profile, http });
	const tooManyPaths = Array.from({ length: MAX_BATCH_NOTES + 1 }, (_, i) => asPosixRelativePath(`Notes/n${i}.md`));
	const tooManyRes = await h.coordinator.prepareBatch(tooManyPaths);
	assert.equal(tooManyRes.kind, 'error');

	// Oversized note (>1 MiB)
	h.vault.notes.set('Notes/huge.md', `# Huge\n\n${'a'.repeat(MAX_BATCH_NOTE_BYTES + 10)}\n`);
	const hugeRes = await h.coordinator.prepareBatch([asPosixRelativePath('Notes/huge.md')]);
	assert.equal(hugeRes.kind, 'review-ready');
	if (hugeRes.kind === 'review-ready') {
		assert.equal(hugeRes.review.notes[0]?.classification, 'blocked');
		assert.ok(hugeRes.review.notes[0]?.diagnostics.some((d) => d.code === 'NOTE_TOO_LARGE'));
	}

	// 6 rotated images -> 6th blocked
	for (let i = 1; i <= MAX_BATCH_ROTATED_IMAGES + 1; i += 1) {
		const imgPath = `assets/rot-${i}.png`;
		h.vault.assets.set(imgPath, makeMinimalPng(i, { orientation: 6 }));
		h.vault.linkMap.set(`rot-${i}.png`, asPosixRelativePath(imgPath));
		h.vault.notes.set(`Notes/rot-${i}.md`, `# Rot ${i}\n\n![[rot-${i}.png]]\n`);
	}
	const rotRes = await h.coordinator.prepareBatch(
		Array.from({ length: MAX_BATCH_ROTATED_IMAGES + 1 }, (_, i) => asPosixRelativePath(`Notes/rot-${i + 1}.md`)),
	);
	assert.equal(rotRes.kind, 'review-ready');
	if (rotRes.kind === 'review-ready') {
		const rotBlocked = rotRes.review.notes.filter((n) => n.diagnostics.some((d) => d.code === 'BATCH_ROTATION_LIMIT_EXCEEDED'));
		assert.equal(rotBlocked.length, 1);
	}

	// >25 MiB upload rejected in publishBatch before HTTP
	const hugeBytes = new Uint8Array(MAX_BATCH_TOTAL_UPLOAD_BYTES + 1);
	const hugeAsset = await makeAssetEntry('assets/big.png', 'src/assets/blog/a/big-12345678.png', hugeBytes);
	const md = '# ok\n';
	const [mdSha, mdBlob] = await Promise.all([sha256Text(md), gitBlobSha1Text(md)]);
	const zeroHttp = new RecordingHttpTransport(makeStandardRemoteHandler({}));
	const provider = new GitHubProvider(zeroHttp, makeClock(), new ConfirmationSessionRegistry(() => T0));
	const failRes = await provider.publishBatch({
		profile,
		notes: [{
			localVaultPath: asPosixRelativePath('Notes/a.md'),
			remotePath: asPosixRelativePath('src/content/blog/a.md'),
			markdownContent: md,
			markdownSha256: mdSha,
			markdownBlobSha1: mdBlob,
			snapshotHash: asContentSha256('d'.repeat(64)),
			expectedRemoteBlobSha: null,
			forceOverwriteConflict: false,
		}],
		assets: [hugeAsset],
		baseCommitSha: BASE_COMMIT,
		commitMessage: 'Too big',
		intentId: 'intent-big',
		batchSnapshotHash: asContentSha256('d'.repeat(64)),
		confirmationSessionId: 'unused',
	}, PAT);
	assert.equal(failRes.kind, 'failed');
	assert.equal(zeroHttp.calls.length, 0);
});

test('atomic single-flush WAL methods enforce intent guards, PR merged-SHA rule, and write-failure containment', async () => {
	const storage = new MemoryIndexStorage();
	const service = new PublicationIndexService(storage, { clock: makeClock() });
	const profile = makeProfile({ publishMode: 'pr' });

	const makeBase = (name: string): PublicationIndexRecordV2 => ({
		localPath: asPosixRelativePath(`Notes/${name}.md`),
		profileId: profile.profileId,
		targetRepo: profile.targetRepo,
		targetBranch: profile.targetBranch,
		remotePath: asPosixRelativePath(`src/content/blog/${name}.md`),
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: null,
		lastCommitSha: null,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
		lastVerifiedLive: null,
		history: [],
	});
	const makePending = (name: string, intentId = 'batch-1', prBranch = 'baukasten/batch-abcdef012345'): PendingPublishIntentV1 => ({
		intentId,
		publishMode: 'pr',
		targetRepo: profile.targetRepo,
		targetBranch: profile.targetBranch,
		remotePath: asPosixRelativePath(`src/content/blog/${name}.md`),
		expectedBlobSha: asGitBlobSha1('1'.repeat(40)),
		snapshotHash: asContentSha256('a'.repeat(64)),
		prBranch,
		startedAt: T0,
		baseCommitSha: BASE_COMMIT,
	});

	await service.setBatchPendingPublish([
		{ localPath: asPosixRelativePath('Notes/a.md'), profileId: profile.profileId, baseRecord: makeBase('a'), pending: makePending('a') },
		{ localPath: asPosixRelativePath('Notes/b.md'), profileId: profile.profileId, baseRecord: makeBase('b'), pending: makePending('b') },
	]);
	assert.equal(storage.primaryWrites, 1);

	const siblings = await service.getRecordsByPendingIntentId('batch-1', profile.profileId);
	assert.equal(siblings.length, 2);

	// Different intentId rejected
	await assert.rejects(() => service.setBatchPendingPublish([
		{ localPath: asPosixRelativePath('Notes/a.md'), profileId: profile.profileId, baseRecord: makeBase('a'), pending: makePending('a', 'batch-2') },
	]));

	// Falsely promoting lastMergedBlobSha on open PR rejected
	await assert.rejects(() => service.applyBatchPublishResult('batch-1', [
		{ ...makeBase('a'), lastMergedBlobSha: asGitBlobSha1('2'.repeat(40)), lastPrNumber: 5 },
		{ ...makeBase('b'), lastPrNumber: 5 },
	]));

	// Valid PR open result writes ONCE atomically
	storage.primaryWrites = 0;
	await service.applyBatchPublishResult('batch-1', [
		{ ...makeBase('a'), lastSubmittedBlobSha: asGitBlobSha1('1'.repeat(40)), lastCommitSha: NEW_COMMIT, lastPrNumber: 5, prBranch: 'baukasten/batch-abcdef012345', prHeadSha: NEW_COMMIT },
		{ ...makeBase('b'), lastSubmittedBlobSha: asGitBlobSha1('1'.repeat(40)), lastCommitSha: NEW_COMMIT, lastPrNumber: 5, prBranch: 'baukasten/batch-abcdef012345', prHeadSha: NEW_COMMIT },
	]);
	assert.equal(storage.primaryWrites, 1);
	assert.equal((await service.getRecord(asPosixRelativePath('Notes/a.md'), profile.profileId))?.lastMergedBlobSha, null);

	// clearBatchPendingPublish enforces expectedIntentId and writes ONCE
	await service.setBatchPendingPublish([
		{ localPath: asPosixRelativePath('Notes/c.md'), profileId: profile.profileId, baseRecord: makeBase('c'), pending: makePending('c', 'batch-3') },
		{ localPath: asPosixRelativePath('Notes/d.md'), profileId: profile.profileId, baseRecord: makeBase('d'), pending: makePending('d', 'batch-3') },
	]);
	await assert.rejects(() => service.clearBatchPendingPublish('wrong', [
		{ localPath: asPosixRelativePath('Notes/c.md'), profileId: profile.profileId },
	]));
	storage.primaryWrites = 0;
	await service.clearBatchPendingPublish('batch-3', [
		{ localPath: asPosixRelativePath('Notes/c.md'), profileId: profile.profileId },
		{ localPath: asPosixRelativePath('Notes/d.md'), profileId: profile.profileId },
	]);
	assert.equal(storage.primaryWrites, 1);

	// Simulated write failure preserves zero partial WAL
	storage.failPrimaryWrites = true;
	await assert.rejects(() => service.setBatchPendingPublish([
		{ localPath: asPosixRelativePath('Notes/e.md'), profileId: profile.profileId, baseRecord: makeBase('e'), pending: makePending('e', 'batch-fail') },
	]));
	storage.failPrimaryWrites = false;
	assert.equal(await service.getRecord(asPosixRelativePath('Notes/e.md'), profile.profileId), null);

	// Partial batch settlement rejected (defense-in-depth count guard)
	await service.setBatchPendingPublish([
		{ localPath: asPosixRelativePath('Notes/p1.md'), profileId: profile.profileId, baseRecord: makeBase('p1'), pending: makePending('p1', 'batch-full') },
		{ localPath: asPosixRelativePath('Notes/p2.md'), profileId: profile.profileId, baseRecord: makeBase('p2'), pending: makePending('p2', 'batch-full') },
	]);
	await assert.rejects(() => service.applyBatchPublishResult('batch-full', [
		{ ...makeBase('p1'), lastSubmittedBlobSha: asGitBlobSha1('1'.repeat(40)), lastCommitSha: NEW_COMMIT, lastPrNumber: 9, prBranch: 'baukasten/batch-abcdef012345', prHeadSha: NEW_COMMIT },
	]));
	await assert.rejects(() => service.clearBatchPendingPublish('batch-full', [
		{ localPath: asPosixRelativePath('Notes/p1.md'), profileId: profile.profileId },
	]));

	// Post-commit applyBatchPublishResult failure keeps ALL WAL entries and enters reconciliation-required with fallback PR historyUrl
	const prFailHttp = new RecordingHttpTransport(makeStandardRemoteHandler({
		onPullPost: () => jsonResponse(201, { number: 91, html_url: 'https://github.com/horace/site-alpha/pull/91' }),
		existingBranches: new Set(),
		onRefPost: (body) => {
			const ref = (body as { ref: string }).ref;
			assert.ok(ref.startsWith('refs/heads/baukasten/batch-'));
			return jsonResponse(201, { object: { sha: NEW_COMMIT } });
		},
	}));
	const postFailHarness = createHarness({ profile: makeProfile({ publishMode: 'pr' }), http: prFailHttp });
	postFailHarness.vault.notes.set('Notes/x.md', '# X\n');
	postFailHarness.vault.notes.set('Notes/y.md', '# Y\n');
	// Force fallback branch by having primary branch exist
	const origPrep = await postFailHarness.coordinator.prepareBatch([
		asPosixRelativePath('Notes/x.md'),
		asPosixRelativePath('Notes/y.md'),
	]);
	assert.equal(origPrep.kind, 'review-ready');
	const confirmFb = await postFailHarness.coordinator.requestBatchConfirmation([]);
	const primaryFbBranch = deriveDefaultBatchPrBranch(confirmFb.batchSnapshotHash);
	const expectedFallbackBranch = `${primaryFbBranch}-batch-in`;
	const origHandler = makeStandardRemoteHandler({
		existingBranches: new Set([primaryFbBranch]),
		onPullPost: () => jsonResponse(201, { number: 92, html_url: 'https://github.com/horace/site-alpha/pull/92' }),
	});
	const fbHttp = new RecordingHttpTransport(origHandler);
	const fbHarness = createHarness({ profile: makeProfile({ publishMode: 'pr' }), http: fbHttp });
	fbHarness.vault.notes.set('Notes/x.md', '# X\n');
	fbHarness.vault.notes.set('Notes/y.md', '# Y\n');
	await fbHarness.coordinator.prepareBatch([
		asPosixRelativePath('Notes/x.md'),
		asPosixRelativePath('Notes/y.md'),
	]);
	const fbConfirm = await fbHarness.coordinator.requestBatchConfirmation([]);
	const origWritePrimary = fbHarness.indexStorage.writePrimary.bind(fbHarness.indexStorage);
	let walWrites = 0;
	fbHarness.indexStorage.writePrimary = (content: string) => {
		walWrites += 1;
		if (walWrites >= 2) {
			return Promise.reject(new Error('Simulated post-commit write failure'));
		}
		return origWritePrimary(content);
	};
	const fbOutcome = await fbHarness.coordinator.executeConfirmedBatchPublish(fbConfirm.session.sessionId, {
		commitMessage: 'Batch PR',
		prTitle: 'Batch PR',
		acknowledgedConflictPaths: [],
	});
	assert.equal(fbOutcome.kind, 'reconciliation-required');
	if (fbOutcome.kind === 'reconciliation-required') {
		assert.equal(fbOutcome.historyUrl.endsWith(`/commits/${expectedFallbackBranch}`), true);
		assert.equal(fbOutcome.pendingRecords.length, 2);
	}
	const diskX = await fbHarness.indexService.getRecord(asPosixRelativePath('Notes/x.md'), profile.profileId);
	const diskY = await fbHarness.indexService.getRecord(asPosixRelativePath('Notes/y.md'), profile.profileId);
	assert.ok(diskX?.pendingPublish);
	assert.ok(diskY?.pendingPublish);
	assert.equal(diskX?.pendingPublish?.intentId, diskY?.pendingPublish?.intentId);
});

test('case-insensitive remote note collision classifies as blocked rather than overwriteable conflict', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const http = new RecordingHttpTransport(makeStandardRemoteHandler({
		treeEntries: [
			{ path: 'src/content/blog/Post.md', mode: '100644', type: 'blob', sha: sha1Hex('remote-Post') },
		],
	}));
	const h = createHarness({ profile, http });
	h.vault.notes.set('Notes/post.md', '---\ntitle: post\n---\n\nBody.\n');
	const res = await h.coordinator.prepareBatch([asPosixRelativePath('Notes/post.md')]);
	assert.equal(res.kind, 'review-ready');
	if (res.kind === 'review-ready') {
		const note = res.review.notes[0];
		assert.equal(note?.classification, 'blocked');
		assert.ok(note?.diagnostics.some((d) => d.code === 'REMOTE_CASE_VARIANT_PATH_COLLISION'));
	}
});

test('crash recovery resolves shared batchIntentId via both reconcilePendingBatch and single-note reconcilePending', async () => {
	const profile = makeProfile({ publishMode: 'pr' });
	const blobA = asGitBlobSha1(sha1Hex('blob-a'));
	const blobB = asGitBlobSha1(sha1Hex('blob-b'));
	const prBranch = 'baukasten/batch-abcdef012345';
	const intentId = 'batch-rec-1';

	const http = new RecordingHttpTransport((req) => {
		const url = new URL(req.url);
		const pathname = url.pathname;
		if (req.method === 'GET' && pathname.includes('/git/ref/heads/')) {
			// Deleted branch after merge
			return jsonResponse(404, { message: 'Not Found' });
		}
		if (req.method === 'GET' && pathname.endsWith('/pulls')) {
			return jsonResponse(200, [{
				number: 42,
				state: 'closed',
				merged: true,
				merged_at: T1,
				merge_commit_sha: MERGE_COMMIT,
				head: { ref: prBranch, sha: NEW_COMMIT, repo: { full_name: profile.targetRepo } },
				base: { ref: 'main', sha: BASE_COMMIT },
			}]);
		}
		if (req.method === 'GET' && pathname.includes(`/commits/${NEW_COMMIT}`)) {
			return jsonResponse(200, { sha: NEW_COMMIT, commit: { message: `Batch\n\nBaukasten-Publish-Id: ${intentId}` } });
		}
		if (req.method === 'GET' && pathname.includes(`/contents/src/content/blog/a.md`)) {
			return jsonResponse(200, { type: 'file', path: 'src/content/blog/a.md', sha: blobA, content: bytesToBase64(new TextEncoder().encode('# A')) });
		}
		if (req.method === 'GET' && pathname.includes(`/git/commits/${MERGE_COMMIT}`)) {
			return jsonResponse(200, { sha: MERGE_COMMIT, tree: { sha: NEW_TREE } });
		}
		if (req.method === 'GET' && pathname.includes(`/git/trees/${NEW_TREE}`)) {
			return jsonResponse(200, {
				sha: NEW_TREE,
				truncated: false,
				tree: [
					{ path: 'src/content/blog/a.md', mode: '100644', type: 'blob', sha: blobA },
					{ path: 'src/content/blog/b.md', mode: '100644', type: 'blob', sha: blobB },
				],
			});
		}
		return jsonResponse(404, { message: 'Not Found' });
	});

	const h = createHarness({ profile, http });
	const makeRec = (name: string, blob: GitBlobSha1): PublicationIndexRecordV2 => ({
		localPath: asPosixRelativePath(`Notes/${name}.md`),
		profileId: profile.profileId,
		targetRepo: profile.targetRepo,
		targetBranch: profile.targetBranch,
		remotePath: asPosixRelativePath(`src/content/blog/${name}.md`),
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: null,
		lastCommitSha: null,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
		lastVerifiedLive: null,
		history: [],
		pendingPublish: {
			intentId,
			publishMode: 'pr',
			targetRepo: profile.targetRepo,
			targetBranch: profile.targetBranch,
			remotePath: asPosixRelativePath(`src/content/blog/${name}.md`),
			expectedBlobSha: blob,
			snapshotHash: asContentSha256('a'.repeat(64)),
			prBranch,
			startedAt: T0,
			baseCommitSha: BASE_COMMIT,
		},
	});
	const recA = makeRec('a', blobA);
	const recB = makeRec('b', blobB);
	const pendingA = recA.pendingPublish;
	const pendingB = recB.pendingPublish;
	assert.ok(pendingA);
	assert.ok(pendingB);
	await h.indexService.setBatchPendingPublish([
		{ localPath: recA.localPath, profileId: profile.profileId, baseRecord: recA, pending: pendingA },
		{ localPath: recB.localPath, profileId: profile.profileId, baseRecord: recB, pending: pendingB },
	]);

	// Single-note select -> reconcilePending resolves BOTH siblings atomically!
	await h.coordinator.selectNote(recA.localPath, { forceRefresh: true });
	const singleOut = await h.coordinator.reconcilePending();
	assert.equal(singleOut.kind, 'completed');
	const afterA = await h.indexService.getRecord(recA.localPath, profile.profileId);
	const afterB = await h.indexService.getRecord(recB.localPath, profile.profileId);
	assert.equal(afterA?.pendingPublish, undefined);
	assert.equal(afterB?.pendingPublish, undefined);
	assert.equal(afterA?.lastMergedBlobSha, blobA);
	assert.equal(afterB?.lastMergedBlobSha, blobB);

	// Direct missing sibling fails closed in reconcilePendingBatch
	const missingHttp = new RecordingHttpTransport((req) => {
		const pathname = new URL(req.url).pathname;
		if (req.method === 'GET' && pathname.includes('/git/ref/heads/main')) {
			return jsonResponse(200, { object: { sha: NEW_COMMIT } });
		}
		if (req.method === 'GET' && pathname.includes('/compare/')) {
			return jsonResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: NEW_COMMIT, commit: { message: `Batch\n\nBaukasten-Publish-Id: ${intentId}` } }],
			});
		}
		if (req.method === 'GET' && pathname.includes('/contents/src/content/blog/a.md')) {
			return jsonResponse(200, { type: 'file', path: 'src/content/blog/a.md', sha: blobA, content: bytesToBase64(new TextEncoder().encode('# A')) });
		}
		if (req.method === 'GET' && pathname.includes(`/git/commits/${NEW_COMMIT}`)) {
			return jsonResponse(200, { sha: NEW_COMMIT, tree: { sha: NEW_TREE } });
		}
		if (req.method === 'GET' && pathname.includes(`/git/trees/${NEW_TREE}`)) {
			return jsonResponse(200, {
				sha: NEW_TREE,
				truncated: false,
				tree: [{ path: 'src/content/blog/a.md', mode: '100644', type: 'blob', sha: blobA }],
			});
		}
		return jsonResponse(404, { message: 'Not Found' });
	});
	const provider = new GitHubProvider(missingHttp, makeClock(), new ConfirmationSessionRegistry(() => T0));
	const directRecA = { ...recA, pendingPublish: { ...pendingA, publishMode: 'direct' as const, prBranch: null } };
	const directRecB = { ...recB, pendingPublish: { ...pendingB, publishMode: 'direct' as const, prBranch: null } };
	const missingRes = await provider.reconcilePendingBatch(makeProfile({ publishMode: 'direct' }), PAT, [directRecA, directRecB]);
	assert.equal(missingRes.status, 'unresolved-reconciliation-required');

	// Non-regular remote tree entry fails closed in checkRemoteSyncStatusBatch
	const symlinkHttp = new RecordingHttpTransport(makeStandardRemoteHandler({
		treeEntries: [
			{ path: 'src/content/blog/sym.md', mode: '120000', type: 'blob', sha: blobA },
		],
	}));
	const symlinkProvider = new GitHubProvider(symlinkHttp, makeClock(), new ConfirmationSessionRegistry(() => T0));
	await assert.rejects(() => symlinkProvider.checkRemoteSyncStatusBatch(
		makeProfile({ publishMode: 'direct' }),
		PAT,
		[{
			localPath: asPosixRelativePath('Notes/sym.md'),
			targetNotePath: asPosixRelativePath('src/content/blog/sym.md'),
			existingRecord: null,
			expectedNoteBlobSha: blobA,
		}],
	));

	// Directory-prefix collision fails closed in publishBatch before HTTP
	const prefixHttp = new RecordingHttpTransport(makeStandardRemoteHandler({}));
	const prefixProvider = new GitHubProvider(prefixHttp, makeClock(), new ConfirmationSessionRegistry(() => T0));
	const mdText = '# X\n';
	const [mdSha, mdBlob] = await Promise.all([sha256Text(mdText), gitBlobSha1Text(mdText)]);
	const prefixRes = await prefixProvider.publishBatch({
		profile: makeProfile({ publishMode: 'direct' }),
		notes: [
			{
				localVaultPath: asPosixRelativePath('Notes/a.md'),
				remotePath: asPosixRelativePath('src/content/blog/a.md'),
				markdownContent: mdText,
				markdownSha256: mdSha,
				markdownBlobSha1: mdBlob,
				snapshotHash: asContentSha256('e'.repeat(64)),
				expectedRemoteBlobSha: null,
				forceOverwriteConflict: false,
			},
			{
				localVaultPath: asPosixRelativePath('Notes/b.md'),
				remotePath: asPosixRelativePath('src/content/blog/a.md/b.md'),
				markdownContent: mdText,
				markdownSha256: mdSha,
				markdownBlobSha1: mdBlob,
				snapshotHash: asContentSha256('e'.repeat(64)),
				expectedRemoteBlobSha: null,
				forceOverwriteConflict: false,
			},
		],
		assets: [],
		baseCommitSha: BASE_COMMIT,
		commitMessage: 'Collision',
		intentId: 'intent-prefix',
		batchSnapshotHash: asContentSha256('e'.repeat(64)),
		confirmationSessionId: 'unused',
	}, PAT);
	assert.equal(prefixRes.kind, 'failed');
	if (prefixRes.kind === 'failed') {
		assert.ok(prefixRes.reason.includes('directory prefix'));
	}
	assert.equal(prefixHttp.calls.length, 0);

	// Open PR note: blocked in PR mode, advisory in direct mode
	const openPrNumber = 19;
	const openPrBranch = 'baukasten/open-note';
	const openPrHttp = new RecordingHttpTransport(makeStandardRemoteHandler({
		existingBranches: new Set([openPrBranch]),
		openPrs: {
			[openPrNumber]: {
				number: openPrNumber,
				state: 'open',
				merged: false,
				merged_at: null,
				merge_commit_sha: null,
				head: { ref: openPrBranch, sha: BASE_COMMIT, repo: { full_name: 'horace/site-alpha' } },
				base: { ref: 'main', sha: BASE_COMMIT },
			},
		},
		fileContents: { 'src/content/blog/open-note.md': '# Open\n' },
	}));
	const openPrFileContent = '# Open\n';
	const actualOpenPrBlob = await gitBlobSha1Text(openPrFileContent);
	const openRecFixed: PublicationIndexRecordV2 = {
		localPath: asPosixRelativePath('Notes/open-note.md'),
		profileId: profile.profileId,
		targetRepo: profile.targetRepo,
		targetBranch: profile.targetBranch,
		remotePath: asPosixRelativePath('src/content/blog/open-note.md'),
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: actualOpenPrBlob,
		lastCommitSha: BASE_COMMIT,
		lastPrNumber: openPrNumber,
		prBranch: openPrBranch,
		prHeadSha: BASE_COMMIT,
		updatedAt: T0,
		lastVerifiedLive: null,
		history: [],
	};
	const openProvider = new GitHubProvider(openPrHttp, makeClock(), new ConfirmationSessionRegistry(() => T0));
	const prModeSync = await openProvider.checkRemoteSyncStatusBatch(
		makeProfile({ publishMode: 'pr' }),
		PAT,
		[{
			localPath: openRecFixed.localPath,
			targetNotePath: openRecFixed.remotePath,
			existingRecord: openRecFixed,
			expectedNoteBlobSha: actualOpenPrBlob,
		}],
	);
	assert.equal(prModeSync.notes[0]?.blockedByOpenPr, true);
	const directModeSync = await openProvider.checkRemoteSyncStatusBatch(
		makeProfile({ publishMode: 'direct' }),
		PAT,
		[{
			localPath: openRecFixed.localPath,
			targetNotePath: openRecFixed.remotePath,
			existingRecord: openRecFixed,
			expectedNoteBlobSha: actualOpenPrBlob,
		}],
	);
	assert.equal(directModeSync.notes[0]?.openPrAdvisory, true);
	assert.equal(directModeSync.notes[0]?.blockedByOpenPr, false);
});

test('C-03 freshness drift, pre-PAT/post-PAT calloutMode/frontmatterFieldMap drift, and coordinator locks', async () => {
	const profile = makeProfile();
	const http = new RecordingHttpTransport(makeStandardRemoteHandler({}));
	const h = createHarness({ profile, http });
	h.vault.notes.set('Notes/one.md', '# One\n\nBody.\n');

	const prep = await h.coordinator.prepareBatch([asPosixRelativePath('Notes/one.md')]);
	assert.equal(prep.kind, 'review-ready');
	assert.equal(h.coordinator.canSwitchProfile().allowed, false);

	const confirm = await h.coordinator.requestBatchConfirmation([]);
	assert.equal(h.coordinator.canSwitchProfile().allowed, false);

	// Drift calloutMode during PAT resolution -> post-PAT abort -> stale, zero WAL, zero GitHub writes!
	const initialCalls = http.calls.length;
	h.secretStore.onBeforeGetPat = () => {
		h.profileStore.envelope = {
			...h.profileStore.envelope,
			profiles: [{ ...profile, calloutMode: 'keep' }],
		};
	};
	const driftRes = await h.coordinator.executeConfirmedBatchPublish(confirm.session.sessionId, {
		commitMessage: 'Should abort',
		acknowledgedConflictPaths: [],
	});
	assert.equal(driftRes.kind, 'stale');
	assert.equal(h.indexStorage.primaryWrites, 0);
	assert.equal(http.calls.length, initialCalls);

	// C-03 note drift abort
	h.secretStore.onBeforeGetPat = null;
	h.profileStore.envelope = { ...h.profileStore.envelope, profiles: [profile] };
	h.coordinator.resetBatchState();
	assert.equal(h.coordinator.canSwitchProfile().allowed, true);
	await h.coordinator.prepareBatch([asPosixRelativePath('Notes/one.md')]);
	const confirm2 = await h.coordinator.requestBatchConfirmation([]);
	h.vault.notes.set('Notes/one.md', '# One\n\nEdited after confirm!\n');
	const staleRes = await h.coordinator.executeConfirmedBatchPublish(confirm2.session.sessionId, {
		commitMessage: 'Should abort stale',
		acknowledgedConflictPaths: [],
	});
	assert.equal(staleRes.kind, 'stale');
	if (staleRes.kind === 'stale') {
		assert.deepEqual(staleRes.driftedPaths, [asPosixRelativePath('Notes/one.md')]);
	}
	assert.equal(h.indexStorage.primaryWrites, 0);
	assert.equal(h.coordinator.getBatchState().kind, 'stale');
	assert.ok(indexRecordKey(asPosixRelativePath('Notes/one.md'), profile.profileId));
});

test('structural UI, CSS, main.ts, and zero node:* hygiene checks', () => {
	const root = process.cwd();
	const uiFiles = ['src/ui/modals.ts', 'src/ui/workspace-view.ts', 'src/main.ts'];
	for (const rel of uiFiles) {
		const content = readFileSync(path.join(root, rel), 'utf8');
		assert.equal(/\.style\./.test(content), false, `${rel} must not assign .style.*`);
		assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(content), false, `${rel} must not use raw HTML sinks`);
		assert.equal(/\bObject\.assign\b|\bglobalThis\b/.test(content), false, `${rel} must not use Object.assign or globalThis`);
		assert.equal(/from\s+['"]node:/.test(content), false, `${rel} must not import node:* modules`);
	}
	const mainContent = readFileSync(path.join(root, 'src/main.ts'), 'utf8');
	assert.equal(/publication-queue|processing-orchestrator|publication-state-machine/.test(mainContent), false);

	const css = readFileSync(path.join(root, 'styles.css'), 'utf8');
	assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'styles.css must not contain hex colors');
	assert.equal(/(?:^|[^a-zA-Z0-9_.-])(:root|body|\.theme-dark|\.theme-light)\b|prefers-color-scheme/.test(css), false, 'styles.css must not override global/theme selectors');
});
