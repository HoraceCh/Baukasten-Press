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
import type {
	BatchNotePublishEntry,
	GitHubBatchPublishPayload,
	GitHubPublishPayload,
	GitPublishAssetEntry,
} from '../src/contracts/git-provider';
import {
	indexRecordKey,
	isVerifiedLiveFresh,
	parsePublicationHistoryEntryV2,
	parsePublicationIndexFileV2,
	type PendingPublishIntentV1,
	type PublicationHistoryEntryV2,
	type PublicationIndexFileV2,
	type PublicationIndexRecordV2,
	type VerifiedLiveEvidenceV2,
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
	MAX_BATCH_TOTAL_FILES,
	hasBidiOrInvisibleChar,
	isSafeDeletableMarkdownPath,
	stripBidiAndControlChars,
	type PublishConfirmationDeletePin,
} from '../src/contracts/v422-security';
import { deriveTargetNoteSlugAndPath } from '../src/domain/astro-paths';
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
	type PosixRelativePath,
} from '../src/domain/v422-types';

const T0 = asIsoUtcTimestamp('2026-12-27T01:00:00.000Z');
const T1 = asIsoUtcTimestamp('2026-12-27T01:05:00.000Z');
const PAT = 'github_pat_migrationSynthetic_1234567890';
const BASE_COMMIT = asGitCommitSha1(sha1Hex('mig-base-commit'));
const BASE_TREE = asGitCommitSha1(sha1Hex('mig-base-tree'));
const PARENT_TREE = asGitCommitSha1(sha1Hex('mig-parent-tree'));
const NEW_TREE = asGitCommitSha1(sha1Hex('mig-new-tree'));
const NEW_COMMIT = asGitCommitSha1(sha1Hex('mig-new-commit'));
const PR_HEAD = asGitCommitSha1(sha1Hex('mig-pr-head'));
const MERGE_COMMIT = asGitCommitSha1(sha1Hex('mig-merge-commit'));
const BLOB_OTHER = asGitBlobSha1(sha1Hex('mig-blob-other'));
const BLOB_DRIFT = asGitBlobSha1(sha1Hex('mig-blob-drift'));
const SNAP_A = asContentSha256('a'.repeat(64));
const SNAP_B = asContentSha256('b'.repeat(64));

function sha1Hex(label: string): string {
	return createHash('sha1').update(label).digest('hex');
}

function syncGitBlobSha1(text: string): GitBlobSha1 {
	const bytes = new TextEncoder().encode(text);
	const digest = createHash('sha1')
		.update(`blob ${bytes.byteLength}\0`)
		.update(bytes)
		.digest('hex');
	return asGitBlobSha1(digest);
}

function makeClock(nowIso = T0): ClockPort {
	return {
		nowIso: () => nowIso,
		nowMs: () => Date.parse(nowIso),
	};
}

function makeProfile(overrides: Partial<AstroSiteProfileV1> = {}): AstroSiteProfileV1 {
	const parsed = parseAstroSiteProfileV1({
		...DEFAULT_ASTRO_SITE_PROFILE,
		profileId: 'site-mig',
		targetRepo: 'horace/site-mig',
		targetBranch: 'main',
		publishMode: 'direct',
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('src/assets/blog'),
		siteBase: '/notes/',
		...overrides,
	});
	if (!parsed.ok) {
		throw new Error(parsed.error);
	}
	return parsed.value;
}

const yamlCodec: YamlCodecPort = {
	parse: (yamlText: string) => yaml.load(yamlText),
	stringify: (value: unknown) => yaml.dump(value, { lineWidth: -1, noRefs: true }),
};

const passthroughRotator: ImageRotatorPort = {
	rotateUpright: async (bytes) => bytes,
};

function makeResponse(
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): HttpResponseData {
	const text = body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
	return { status, headers, text, json: body };
}

class FakeHttpTransport implements HttpTransportPort {
	public readonly calls: HttpRequestOptions[] = [];

	public constructor(
		private readonly handler: (req: HttpRequestOptions) => Promise<HttpResponseData> | HttpResponseData,
	) {}

	public async request(options: HttpRequestOptions): Promise<HttpResponseData> {
		this.calls.push(options);
		return this.handler(options);
	}
}

class MemoryIndexStorage implements IndexStoragePort {
	public primary: string | null = null;
	public backup: string | null = null;

	public readPrimary(): Promise<string | null> {
		return Promise.resolve(this.primary);
	}

	public readBackup(): Promise<string | null> {
		return Promise.resolve(this.backup);
	}

	public writeBackup(content: string): Promise<void> {
		this.backup = content;
		return Promise.resolve();
	}

	public writePrimary(content: string): Promise<void> {
		this.primary = content;
		return Promise.resolve();
	}
}

class MemoryVault implements VaultSourcePort {
	public readonly notes = new Map<string, string>();
	public readonly assets = new Map<string, Uint8Array>();
	public readonly linkMap = new Map<string, PosixRelativePath>();

	public getConfigDir(): string {
		return `.${'obsidian'}`;
	}

	public findUnsavedViews(): readonly string[] {
		return [];
	}

	public readNote(sourcePath: PosixRelativePath): Promise<string | null> {
		return Promise.resolve(this.notes.get(sourcePath) ?? null);
	}

	public readAssetBytes(vaultPath: PosixRelativePath): Promise<Uint8Array | null> {
		const bytes = this.assets.get(vaultPath);
		return Promise.resolve(bytes ? bytes.slice() : null);
	}

	public exists(vaultPath: PosixRelativePath): Promise<boolean> {
		return Promise.resolve(this.notes.has(vaultPath) || this.assets.has(vaultPath));
	}

	public resolveLinkTarget(linkPath: string): PosixRelativePath | null {
		return this.linkMap.get(linkPath) ?? (this.assets.has(linkPath) ? asPosixRelativePath(linkPath) : null);
	}

	public listMarkdownNotes(): readonly PosixRelativePath[] {
		return Array.from(this.notes.keys())
			.map((key) => asPosixRelativePath(key))
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	}
}

class MemoryProfileStore implements SiteProfileStorePort {
	public envelope: PluginSettingsEnvelopeV4;

	public constructor(profile: AstroSiteProfileV1) {
		this.envelope = {
			schemaVersion: 4,
			activeProfileId: profile.profileId,
			profiles: [profile],
		};
	}

	public loadEnvelope(): Promise<PluginDataLoadResult> {
		return Promise.resolve({ kind: 'v4', envelope: this.envelope });
	}

	public saveEnvelope(envelope: PluginSettingsEnvelopeV4): Promise<void> {
		this.envelope = envelope;
		return Promise.resolve();
	}
}

class MemorySecretStore implements SecretCredentialPort {
	public readonly tokens = new Map<string, string>();

	public getGitHubPat(profileId: string): Promise<string | null> {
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

function makeRecord(overrides: Partial<PublicationIndexRecordV2> = {}): PublicationIndexRecordV2 {
	return {
		localPath: asPosixRelativePath('Notes/Post.md'),
		profileId: 'site-mig',
		targetRepo: 'horace/site-mig',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/old-post.md'),
		lastMergedBlobSha: BLOB_OTHER,
		lastSubmittedBlobSha: BLOB_OTHER,
		lastCommitSha: BASE_COMMIT,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
		lastVerifiedLive: null,
		history: [],
		...overrides,
	};
}

function makeVerifiedLive(overrides: Partial<VerifiedLiveEvidenceV2> = {}): VerifiedLiveEvidenceV2 {
	return {
		commitSha: BASE_COMMIT,
		targetRepo: 'horace/site-mig',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/old-post.md'),
		environment: 'github-pages',
		siteOriginUrl: 'https://horace.github.io',
		siteBase: '/notes/',
		beaconRelativePath: '__baukasten/release.json',
		environmentUrl: 'https://horace.github.io/notes/',
		beaconUrl: 'https://horace.github.io/notes/__baukasten/release.json',
		beaconSchemaVersion: 1,
		verifiedAt: T0,
		treeShaVerified: false,
		...overrides,
	};
}

function makeHistoryEntry(overrides: Partial<PublicationHistoryEntryV2> = {}): PublicationHistoryEntryV2 {
	return {
		entryId: 'hist-1',
		kind: 'committed-direct',
		source: 'publish',
		recordedAt: T0,
		targetRepo: 'horace/site-mig',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/new-post.md'),
		commitSha: NEW_COMMIT,
		blobSha: BLOB_OTHER,
		snapshotHash: SNAP_A,
		prNumber: null,
		prBranch: null,
		intentId: 'intent-mig-1',
		...overrides,
	};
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

function makeMinimalPng(tagByte: number): Uint8Array {
	const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
	const ihdrData = new Uint8Array(13);
	const ihdrView = new DataView(ihdrData.buffer);
	ihdrView.setUint32(0, 1, false);
	ihdrView.setUint32(4, 1, false);
	ihdrData[8] = 8;
	ihdrData[9] = 2;
	const idatData = new Uint8Array([0x78, 0x9c, 0x63, tagByte & 0xff, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
	const chunks: Uint8Array[] = [
		signature,
		makePngChunk('IHDR', ihdrData),
		makePngChunk('IDAT', idatData),
		makePngChunk('IEND', new Uint8Array(0)),
	];
	const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function makeHarness(options: {
	profile?: AstroSiteProfileV1;
	notes?: Record<string, string>;
	assets?: Record<string, Uint8Array>;
	records?: readonly PublicationIndexRecordV2[];
	httpHandler?: (req: HttpRequestOptions) => Promise<HttpResponseData> | HttpResponseData;
	uuidFactory?: () => string;
}) {
	const profile = options.profile ?? makeProfile();
	const clock = makeClock(T0);
	const vault = new MemoryVault();
	for (const [k, v] of Object.entries(options.notes ?? {})) {
		vault.notes.set(k, v);
	}
	for (const [k, v] of Object.entries(options.assets ?? {})) {
		vault.assets.set(k, v);
	}
	const profileStore = new MemoryProfileStore(profile);
	const secretStore = new MemorySecretStore();
	secretStore.tokens.set(profile.profileId, PAT);
	const siteProfileService = new SiteProfileService(profileStore, secretStore);

	const storage = new MemoryIndexStorage();
	const recordsMap: Record<string, PublicationIndexRecordV2> = {};
	for (const rec of options.records ?? []) {
		recordsMap[indexRecordKey(rec.localPath, rec.profileId)] = rec;
	}
	const initialIndex: PublicationIndexFileV2 = {
		schemaVersion: 2,
		records: recordsMap,
	};
	storage.primary = JSON.stringify(initialIndex);

	const indexService = new PublicationIndexService(storage, {
		clock,
		uuidFactory: options.uuidFactory,
	});
	const registry = new ConfirmationSessionRegistry(() => clock.nowIso());
	const transport = new FakeHttpTransport(
		options.httpHandler ?? (() => {
			throw new Error('Unexpected HTTP request');
		}),
	);
	const gitProvider = new GitHubProvider(transport, clock, registry);
	const coordinator = new PublishWorkflowCoordinator({
		vault,
		siteProfileService,
		indexService,
		contentPipeline: new ContentPipeline(vault, yamlCodec, clock),
		mediaPipeline: new MediaPipeline(passthroughRotator),
		gitProvider,
		secretStore,
		confirmationRegistry: registry,
		clock,
		uuidFactory: options.uuidFactory,
	});
	return {
		profile,
		clock,
		vault,
		profileStore,
		secretStore,
		siteProfileService,
		storage,
		indexService,
		registry,
		transport,
		gitProvider,
		coordinator,
	};
}

function makeSinglePayload(
	profile: AstroSiteProfileV1,
	registry: ConfirmationSessionRegistry,
	overrides: Partial<GitHubPublishPayload> & { readonly deletePins?: readonly PublishConfirmationDeletePin[] } = {},
): GitHubPublishPayload {
	const remotePath = overrides.remotePath ?? asPosixRelativePath('src/content/blog/new-post.md');
	const markdownContent = overrides.markdownContent ?? '---\ntitle: New\nslug: new-post\n---\n\nBody.\n';
	const markdownBlobSha1 = overrides.markdownBlobSha1 ?? syncGitBlobSha1(markdownContent);
	const markdownSha256 = overrides.markdownSha256 ?? SNAP_A;
	const snapshotHash = overrides.snapshotHash ?? SNAP_B;
	const assets = overrides.assets ?? [];
	const [owner = '', repo = ''] = profile.targetRepo.split('/');
	const { deletePins, ...payloadOverrides } = overrides;
	const confirmationSessionId = payloadOverrides.confirmationSessionId ?? (() => {
		const sessionId = `sess-${Math.random().toString(16).slice(2)}`;
		registry.issue({
			sessionId,
			profileId: profile.profileId,
			destination: {
				owner,
				repo,
				targetBranch: profile.targetBranch,
				publishMode: profile.publishMode,
				contentDir: profile.contentDir,
				assetsDir: profile.assetsDir,
			},
			snapshotHash,
			artifactPins: [
				{ repoPath: remotePath, contentSha256: markdownSha256, gitBlobSha1: markdownBlobSha1 },
				...assets.map((asset) => ({
					repoPath: asset.targetRepoPath,
					contentSha256: asset.outputSha256,
					gitBlobSha1: asset.gitBlobSha1,
				})),
			],
			...(deletePins !== undefined && deletePins.length > 0 ? { deletePins } : {}),
			issuedAt: T0,
			expiresAt: T1,
		});
		return sessionId;
	})();

	return {
		profile,
		localVaultPath: asPosixRelativePath('Notes/Post.md'),
		remotePath,
		markdownContent,
		markdownSha256,
		markdownBlobSha1,
		assets,
		baseCommitSha: BASE_COMMIT,
		baseTreeSha: BASE_TREE,
		expectedRemoteBlobSha: null,
		forceOverwriteConflict: false,
		commitMessage: 'Publish migrated post',
		intentId: 'intent-mig-direct-1',
		snapshotHash,
		confirmationSessionId,
		...payloadOverrides,
	};
}

// --- 1. Path derivation & content pipeline ---

test('BAP-112 §1: deriveTargetNoteSlugAndPath, rekeyOnRename, contentDir change, MALFORMED_YAML, and case-only block', async () => {
	const profile = makeProfile();
	const existing = makeRecord({
		localPath: asPosixRelativePath('Notes/Old Name.md'),
		remotePath: asPosixRelativePath('src/content/blog/old-name.md'),
		lastPrNumber: 9,
		prBranch: 'baukasten/old-name',
		prHeadSha: PR_HEAD,
		pendingMigration: {
			targetRemotePath: asPosixRelativePath('src/content/blog/pending-name.md'),
			oldPathDisposition: 'keep-old',
			expectedOldRemoteBlobSha: null,
		},
	});

	// Slug edit emits migration without blocking diagnostic.
	const slugEdit = deriveTargetNoteSlugAndPath(
		existing.localPath,
		{ title: 'Old Name', slug: 'new-slug' },
		profile,
		existing,
	);
	assert.equal(slugEdit.diagnostic, null);
	assert.equal(slugEdit.slug, 'new-slug');
	assert.equal(slugEdit.targetPath, 'src/content/blog/new-slug.md');
	assert.deepEqual(slugEdit.migration, {
		oldRemotePath: 'src/content/blog/old-name.md',
		newRemotePath: 'src/content/blog/new-slug.md',
	});

	// rekeyOnRename preserves both remotePath and pendingMigration verbatim.
	const storage = new MemoryIndexStorage();
	storage.primary = JSON.stringify({
		schemaVersion: 2,
		records: { [indexRecordKey(existing.localPath, existing.profileId)]: existing },
	});
	const indexService = new PublicationIndexService(storage, { clock: makeClock(T0) });
	const renamedLocal = asPosixRelativePath('Notes/Renamed Note.md');
	assert.equal(await indexService.rekeyOnRename(existing.localPath, renamedLocal), true);
	const moved = await indexService.getRecord(renamedLocal, profile.profileId);
	assert.equal(moved?.remotePath, 'src/content/blog/old-name.md');
	assert.deepEqual(moved?.pendingMigration, existing.pendingMigration);

	const afterRename = deriveTargetNoteSlugAndPath(renamedLocal, { title: 'Renamed' }, profile, moved);
	assert.equal(afterRename.diagnostic, null);
	assert.deepEqual(afterRename.migration, {
		oldRemotePath: 'src/content/blog/old-name.md',
		newRemotePath: 'src/content/blog/renamed-note.md',
	});

	// contentDir change on same repo/branch triggers migration.
	const relocatedProfile = makeProfile({ contentDir: asPosixRelativePath('src/content/articles') });
	const dirMoved = deriveTargetNoteSlugAndPath(existing.localPath, { slug: 'old-name' }, relocatedProfile, existing);
	assert.equal(dirMoved.diagnostic, null);
	assert.deepEqual(dirMoved.migration, {
		oldRemotePath: 'src/content/blog/old-name.md',
		newRemotePath: 'src/content/articles/old-name.md',
	});

	// Invalid slug frontmatter emits MALFORMED_YAML and migration: null.
	const badSlug = deriveTargetNoteSlugAndPath(existing.localPath, { slug: '../escape' }, profile, existing);
	assert.equal(badSlug.diagnostic?.code, 'MALFORMED_YAML');
	assert.equal(badSlug.migration, null);

	// ContentPipeline: case-only rename emits blocking MIGRATION_CASE_ONLY_COLLISION.
	const vault = new MemoryVault();
	const caseNotePath = asPosixRelativePath('Notes/Case.md');
	vault.notes.set(caseNotePath, '---\ntitle: Case\nslug: my-post\n---\n\nBody.\n');
	const pipeline = new ContentPipeline(vault, yamlCodec, makeClock(T0));
	const caseSnap = await pipeline.captureSnapshot(caseNotePath, profile);
	const caseRecord = makeRecord({
		localPath: caseNotePath,
		remotePath: asPosixRelativePath('src/content/blog/My-Post.md'),
	});
	const caseProcessed = await pipeline.process(caseSnap, profile, {
		publishedSlugMap: {},
		existingRecord: caseRecord,
		processedAssetPathsBySource: {},
		resolveVaultAssetPath: () => null,
	});
	assert.equal(
		caseProcessed.diagnostics.some((d) => d.code === 'MIGRATION_CASE_ONLY_COLLISION' && d.severity === 'blocking'),
		true,
	);
	assert.deepEqual(caseProcessed.migration, {
		oldRemotePath: 'src/content/blog/My-Post.md',
		newRemotePath: 'src/content/blog/my-post.md',
	});

	// Non-case-only migration emits advisory REMOTE_PATH_MIGRATION with exact sanitized text (stripping bidi chars).
	const bidiOldPath = asPosixRelativePath(`src/content/blog/old\u202e\u061c-post.md`);
	const bidiRecord = makeRecord({
		localPath: caseNotePath,
		remotePath: bidiOldPath,
	});
	const bidiProcessed = await pipeline.process(caseSnap, profile, {
		publishedSlugMap: {},
		existingRecord: bidiRecord,
		processedAssetPathsBySource: {},
		resolveVaultAssetPath: () => null,
	});
	const migDiag = bidiProcessed.diagnostics.find((d) => d.code === 'REMOTE_PATH_MIGRATION');
	assert.equal(migDiag?.severity, 'advisory');
	assert.equal(migDiag?.message, 'Remote path migration detected: src/content/blog/old-post.md -> src/content/blog/my-post.md');
});

// --- 2. Preflight matrices (single & batch) + 0 extra GETs ---

test('BAP-112 §2: single-note preflight matrix covers all old-file statuses, open-PR block, claims, case collision, and 0 extra GETs', async () => {
	const notePath = asPosixRelativePath('Notes/Post.md');
	const noteText = '---\ntitle: Post\nslug: new-post\n---\n\nHello.\n';
	const oldPath = asPosixRelativePath('src/content/blog/old-post.md');
	const newPath = asPosixRelativePath('src/content/blog/new-post.md');
	const oldBlobSha = syncGitBlobSha1('old-baseline');

	// Verify 0 extra GETs on non-truncated tree for migrating vs non-migrating check.
	const dummyAsset = asPosixRelativePath('src/assets/blog/dummy.png');
	const runSyncCheck = async (migrating: boolean) => {
		const record = makeRecord({
			localPath: notePath,
			remotePath: migrating ? oldPath : newPath,
			lastMergedBlobSha: oldBlobSha,
			lastSubmittedBlobSha: oldBlobSha,
		});
		const transport = new FakeHttpTransport((req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: BASE_COMMIT } });
			if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			if (req.url.includes(`/contents/${newPath}?ref=${BASE_COMMIT}`)) {
				if (migrating) {
					return makeResponse(404, { message: 'Not Found' });
				}
				return makeResponse(200, {
					type: 'file',
					path: newPath,
					sha: oldBlobSha,
					content: bytesToBase64(new TextEncoder().encode('existing')),
				});
			}
			if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
				return makeResponse(200, {
					truncated: false,
					tree: migrating ? [{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha }] : [],
				});
			}
			throw new Error(`Unexpected request: ${req.method} ${req.url}`);
		});
		const provider = new GitHubProvider(transport, makeClock(T0), new ConfirmationSessionRegistry(() => T0));
		const status = await provider.checkRemoteSyncStatus(makeProfile(), PAT, newPath, record, [dummyAsset]);
		return { status, getCount: transport.calls.length, calls: transport.calls.map((c) => c.url) };
	};
	const nonMigrating = await runSyncCheck(false);
	const migrating = await runSyncCheck(true);
	assert.equal(migrating.getCount, nonMigrating.getCount);
	assert.equal(migrating.calls.some((url) => url.includes(`/contents/${oldPath}`)), false);
	assert.equal(migrating.status.kind, 'ready-direct');
	if (migrating.status.kind === 'ready-direct') {
		assert.equal(migrating.status.migration?.status, 'present-clean');
	}

	// Matrix across old-file statuses via coordinator prepareCurrentNote.
	const matrix: ReadonlyArray<{
		readonly label: string;
		readonly profile?: Partial<AstroSiteProfileV1>;
		readonly record: PublicationIndexRecordV2;
		readonly extraRecords?: readonly PublicationIndexRecordV2[];
		readonly treeEntry: readonly unknown[] | 'empty-repo';
		readonly truncated?: boolean;
		readonly parentTreeEntry?: readonly unknown[] | 'fail';
		readonly expectStatus: string;
		readonly expectDeleteEligible: boolean;
	}> = [
		{
			label: 'present-clean',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
			treeEntry: [{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha }],
			expectStatus: 'present-clean',
			expectDeleteEligible: true,
		},
		{
			label: 'present-drifted',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
			treeEntry: [{ path: oldPath, type: 'blob', mode: '100644', sha: BLOB_DRIFT }],
			expectStatus: 'present-drifted',
			expectDeleteEligible: false,
		},
		{
			label: 'missing',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
			treeEntry: [],
			expectStatus: 'missing',
			expectDeleteEligible: false,
		},
		{
			label: 'empty-repo',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
			treeEntry: 'empty-repo',
			expectStatus: 'missing',
			expectDeleteEligible: false,
		},
		{
			label: 'outside-content-dir',
			record: makeRecord({
				localPath: notePath,
				remotePath: asPosixRelativePath('src/other/old-post.md'),
				lastMergedBlobSha: oldBlobSha,
			}),
			treeEntry: [{ path: 'src/other/old-post.md', type: 'blob', mode: '100644', sha: oldBlobSha }],
			expectStatus: 'outside-content-dir',
			expectDeleteEligible: false,
		},
		{
			label: 'non-regular-100755',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
			treeEntry: [{ path: oldPath, type: 'blob', mode: '100755', sha: oldBlobSha }],
			expectStatus: 'non-regular',
			expectDeleteEligible: false,
		},
		{
			label: 'non-regular-symlink',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
			treeEntry: [{ path: oldPath, type: 'blob', mode: '120000', sha: oldBlobSha }],
			expectStatus: 'non-regular',
			expectDeleteEligible: false,
		},
		{
			label: 'truncated-unverified-mode',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
			treeEntry: [],
			truncated: true,
			parentTreeEntry: 'fail',
			expectStatus: 'non-regular',
			expectDeleteEligible: false,
		},
		{
			label: 'truncated-verified-parent-tree',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
			treeEntry: [],
			truncated: true,
			parentTreeEntry: [{ path: 'old-post.md', type: 'blob', mode: '100644', sha: oldBlobSha }],
			expectStatus: 'present-clean',
			expectDeleteEligible: true,
		},
		{
			label: 'untracked-baseline',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: null, lastSubmittedBlobSha: oldBlobSha }),
			treeEntry: [{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha }],
			expectStatus: 'untracked-baseline',
			expectDeleteEligible: false,
		},
		{
			label: 'old-claimed-by-other-pending',
			record: makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
			extraRecords: [
				makeRecord({
					localPath: asPosixRelativePath('Notes/Other.md'),
					remotePath: asPosixRelativePath('src/content/blog/other.md'),
					lastPrNumber: 5,
					prBranch: 'baukasten/other',
					prHeadSha: PR_HEAD,
					pendingMigration: {
						targetRemotePath: oldPath,
						oldPathDisposition: 'keep-old',
						expectedOldRemoteBlobSha: null,
					},
				}),
			],
			treeEntry: [{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha }],
			expectStatus: 'present-clean',
			expectDeleteEligible: false,
		},
	];

	for (const tc of matrix) {
		const h = makeHarness({
			profile: makeProfile(tc.profile),
			notes: { [notePath]: noteText },
			records: [tc.record, ...(tc.extraRecords ?? [])],
			httpHandler: (req) => {
				if (req.url.endsWith('/git/ref/heads/main')) {
					return tc.treeEntry === 'empty-repo'
						? makeResponse(404, { message: 'Not Found' })
						: makeResponse(200, { object: { sha: BASE_COMMIT } });
				}
				if (req.url.endsWith('/repos/horace/site-mig')) {
					return makeResponse(200, { default_branch: 'main', permissions: { push: true } });
				}
				if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) {
					return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
				}
				if (req.url.includes(`/contents/${newPath}?ref=${BASE_COMMIT}`)) {
					return makeResponse(404, { message: 'Not Found' });
				}
				if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
					return makeResponse(200, {
						truncated: tc.truncated === true,
						tree: tc.treeEntry === 'empty-repo' ? [] : tc.treeEntry,
					});
				}
				if (req.url.endsWith(`/git/trees/${BASE_TREE}`)) {
					return makeResponse(200, {
						truncated: false,
						tree: [
							{ path: 'src', type: 'tree', mode: '040000', sha: PARENT_TREE },
						],
					});
				}
				if (req.url.endsWith(`/git/trees/${PARENT_TREE}`)) {
					return makeResponse(200, {
						truncated: false,
						tree: [
							{ path: 'content', type: 'tree', mode: '040000', sha: sha1Hex('content-tree') },
						],
					});
				}
				if (req.url.endsWith(`/git/trees/${sha1Hex('content-tree')}`)) {
					return makeResponse(200, {
						truncated: false,
						tree: [
							{ path: 'blog', type: 'tree', mode: '040000', sha: sha1Hex('blog-tree') },
						],
					});
				}
				if (req.url.endsWith(`/git/trees/${sha1Hex('blog-tree')}`)) {
					if (tc.parentTreeEntry === 'fail') {
						return makeResponse(500, { message: 'boom' });
					}
					return makeResponse(200, {
						truncated: false,
						tree: tc.parentTreeEntry ?? [],
					});
				}
				throw new Error(`Unexpected request in ${tc.label}: ${req.method} ${req.url}`);
			},
		});
		const state = await h.coordinator.prepareCurrentNote(notePath);
		assert.equal(state.kind, 'review-ready', tc.label);
		if (state.kind === 'review-ready') {
			assert.ok(state.review.migration !== null, tc.label);
			assert.equal(state.review.migration.oldPathDisposition, 'keep-old', tc.label);
			assert.equal(state.review.migration.oldFileStatus.status, tc.expectStatus, tc.label);
			assert.equal(state.review.migration.deleteOldEligible, tc.expectDeleteEligible, tc.label);
			if (!tc.expectDeleteEligible) {
				assert.ok(state.review.migration.deleteOldIneligibleReason !== null, tc.label);
			}
		}
	}

	// Single-note migration where target path already exists with IDENTICAL blob SHA -> conflict, NOT isNoOp.
	const existingSameBytes = '---\ntitle: Post\nslug: new-post\n---\n\nHello.\n';
	const existingSameSha = syncGitBlobSha1(existingSameBytes);
	const conflictHarness = makeHarness({
		notes: { [notePath]: noteText },
		records: [makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha })],
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: BASE_COMMIT } });
			if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			if (req.url.includes(`/contents/${newPath}?ref=${BASE_COMMIT}`)) {
				return makeResponse(200, {
					type: 'file',
					path: newPath,
					sha: existingSameSha,
					content: bytesToBase64(new TextEncoder().encode(existingSameBytes)),
				});
			}
			if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
				return makeResponse(200, {
					truncated: false,
					tree: [
						{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha },
						{ path: newPath, type: 'blob', mode: '100644', sha: existingSameSha },
					],
				});
			}
			throw new Error(`Unexpected: ${req.url}`);
		},
	});
	const conflictState = await conflictHarness.coordinator.prepareCurrentNote(notePath);
	assert.equal(conflictState.kind, 'review-ready');
	if (conflictState.kind === 'review-ready') {
		assert.equal(conflictState.review.isNoOp, false);
		assert.equal(conflictState.review.hasConflict, true);
		assert.equal(conflictState.review.remoteSync.kind, 'conflict');
		if (conflictState.review.remoteSync.kind === 'conflict') {
			assert.equal(conflictState.review.remoteSync.conflictReason, 'REMOTE_FILE_ALREADY_EXISTS');
		}
		assert.equal(conflictState.review.conflictReason?.includes('already exists'), true);
		assert.equal(conflictState.review.requiresExplicitOverwriteAck, true);
	}

	// REMOTE_CASE_VARIANT_PATH_COLLISION blocks migration.
	const caseVariantHarness = makeHarness({
		notes: { [notePath]: noteText },
		records: [makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha })],
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: BASE_COMMIT } });
			if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			if (req.url.includes(`/contents/${newPath}?ref=${BASE_COMMIT}`)) return makeResponse(404, { message: 'Not Found' });
			if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
				return makeResponse(200, {
					truncated: false,
					tree: [
						{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha },
						{ path: 'src/content/blog/New-Post.md', type: 'blob', mode: '100644', sha: BLOB_DRIFT },
					],
				});
			}
			throw new Error(`Unexpected: ${req.url}`);
		},
	});
	const caseBlocked = await caseVariantHarness.coordinator.prepareCurrentNote(notePath);
	assert.equal(caseBlocked.kind, 'preflight-blocked');
	if (caseBlocked.kind === 'preflight-blocked') {
		assert.equal(caseBlocked.diagnostics.some((d) => d.code === 'REMOTE_CASE_VARIANT_PATH_COLLISION'), true);
	}

	// MIGRATION_TARGET_CLAIMED_BY_OTHER_NOTE blocks when another record claims newPath.
	for (const claimKind of ['active-remote', 'pending-migration', 'pending-publish'] as const) {
		const otherRec: PublicationIndexRecordV2 = claimKind === 'active-remote'
			? makeRecord({ localPath: asPosixRelativePath('Notes/Other.md'), remotePath: newPath })
			: claimKind === 'pending-migration'
				? makeRecord({
					localPath: asPosixRelativePath('Notes/Other.md'),
					remotePath: asPosixRelativePath('src/content/blog/other.md'),
					lastPrNumber: 7,
					prBranch: 'baukasten/other',
					prHeadSha: PR_HEAD,
					pendingMigration: { targetRemotePath: newPath, oldPathDisposition: 'keep-old', expectedOldRemoteBlobSha: null },
				})
				: makeRecord({
					localPath: asPosixRelativePath('Notes/Other.md'),
					remotePath: asPosixRelativePath('src/content/blog/other.md'),
					pendingPublish: {
						intentId: 'intent-claim',
						publishMode: 'direct',
						targetRepo: 'horace/site-mig',
						targetBranch: 'main',
						remotePath: newPath,
						expectedBlobSha: BLOB_OTHER,
						snapshotHash: SNAP_A,
						prBranch: null,
						startedAt: T0,
						baseCommitSha: BASE_COMMIT,
					},
				});
		const claimHarness = makeHarness({
			notes: { [notePath]: noteText },
			records: [
				makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha }),
				otherRec,
			],
		});
		const claimBlocked = await claimHarness.coordinator.prepareCurrentNote(notePath);
		assert.equal(claimBlocked.kind, 'preflight-blocked', claimKind);
		if (claimBlocked.kind === 'preflight-blocked') {
			assert.equal(claimBlocked.diagnostics.some((d) => d.code === 'MIGRATION_TARGET_CLAIMED_BY_OTHER_NOTE'), true, claimKind);
		}
	}

	// Single-note PR mode with open PR blocks path change (OPEN_PR_PATH_CHANGE_BLOCKED); direct mode keeps openPrAdvisory.
	const openPrRec = makeRecord({
		localPath: notePath,
		remotePath: oldPath,
		lastMergedBlobSha: oldBlobSha,
		lastSubmittedBlobSha: oldBlobSha,
		lastPrNumber: 12,
		prBranch: 'baukasten/old-post',
		prHeadSha: PR_HEAD,
	});
	const makeOpenPrTransport = () => (req: HttpRequestOptions) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: BASE_COMMIT } });
		if (req.url.endsWith('/git/ref/heads/baukasten/old-post')) return makeResponse(200, { object: { sha: PR_HEAD } });
		if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
		if (req.url.includes(`/contents/${newPath}?ref=${BASE_COMMIT}`)) return makeResponse(404, { message: 'Not Found' });
		if (req.url.includes(`/contents/${oldPath}?ref=${PR_HEAD}`)) {
			return makeResponse(200, {
				type: 'file',
				path: oldPath,
				sha: oldBlobSha,
				content: bytesToBase64(new TextEncoder().encode('old')),
				encoding: 'base64',
			});
		}
		if (req.url.endsWith('/pulls/12')) {
			return makeResponse(200, {
				number: 12,
				state: 'open',
				merged: false,
				head: { ref: 'baukasten/old-post', sha: PR_HEAD },
				base: { ref: 'main', sha: BASE_COMMIT },
			});
		}
		if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
			return makeResponse(200, {
				truncated: false,
				tree: [{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha }],
			});
		}
		throw new Error(`Unexpected open PR req: ${req.url}`);
	};
	const prBlockedHarness = makeHarness({
		profile: makeProfile({ publishMode: 'pr' }),
		notes: { [notePath]: noteText },
		records: [openPrRec],
		httpHandler: makeOpenPrTransport(),
	});
	const prBlockedState = await prBlockedHarness.coordinator.prepareCurrentNote(notePath);
	assert.equal(prBlockedState.kind, 'preflight-blocked');
	if (prBlockedState.kind === 'preflight-blocked') {
		assert.equal(prBlockedState.diagnostics.some((d) => d.code === 'OPEN_PR_PATH_CHANGE_BLOCKED'), true);
	}

	const directAdvisoryHarness = makeHarness({
		profile: makeProfile({ publishMode: 'direct' }),
		notes: { [notePath]: noteText },
		records: [openPrRec],
		httpHandler: makeOpenPrTransport(),
	});
	const directAdvisoryState = await directAdvisoryHarness.coordinator.prepareCurrentNote(notePath);
	assert.equal(directAdvisoryState.kind, 'review-ready');
	if (directAdvisoryState.kind === 'review-ready') {
		assert.equal(directAdvisoryState.review.remoteSync.kind, 'ready-direct');
		if (directAdvisoryState.review.remoteSync.kind === 'ready-direct') {
			assert.ok(directAdvisoryState.review.remoteSync.openPrAdvisory?.includes('#12'));
		}
	}
});

test('BAP-112 §2b & §7: batch migration collisions (swap, chain, duplicate old, asset), unchanged-body migration, and basePublishedSlugMap seam', async () => {
	const noteA = asPosixRelativePath('Notes/A.md');
	const noteB = asPosixRelativePath('Notes/B.md');
	const noteC = asPosixRelativePath('Notes/C.md');
	const bodyA = '---\ntitle: A\nslug: b\n---\n\nSee [[Notes/B]].\n';
	const bodyB = '---\ntitle: B\nslug: a\n---\n\nBody B.\n';
	const bodyC = '---\ntitle: C\nslug: c-new\n---\n\nBody C.\n';
	const pathA = asPosixRelativePath('src/content/blog/a.md');
	const pathB = asPosixRelativePath('src/content/blog/b.md');
	const pathC = asPosixRelativePath('src/content/blog/c.md');
	const pathCNew = asPosixRelativePath('src/content/blog/c-new.md');
	const pngBytes = makeMinimalPng(42);
	const pngVault = asPosixRelativePath('Assets/img.png');

	// Swap A -> B and B -> A blocks both notes with BATCH_MIGRATION_PATH_COLLISION.
	const swapHarness = makeHarness({
		notes: { [noteA]: bodyA, [noteB]: bodyB },
		records: [
			makeRecord({ localPath: noteA, remotePath: pathA }),
			makeRecord({ localPath: noteB, remotePath: pathB }),
		],
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: BASE_COMMIT } });
			if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) return makeResponse(200, { truncated: false, tree: [] });
			if (req.url.includes('/contents/')) return makeResponse(404, { message: 'Not Found' });
			throw new Error(`Unexpected swap req: ${req.url}`);
		},
	});
	const swapState = await swapHarness.coordinator.prepareBatch([noteA, noteB]);
	assert.equal(swapState.kind, 'review-ready');
	if (swapState.kind === 'review-ready') {
		assert.equal(
			swapState.review.notes.every((n) => n.classification === 'blocked' && n.diagnostics.some((d) => d.code === 'BATCH_MIGRATION_PATH_COLLISION')),
			true,
		);
	}

	// Chain A -> B, B -> CNew blocks colliding A/B; duplicate oldRemotePath blocks both.
	const dupOldHarness = makeHarness({
		notes: {
			[noteA]: '---\ntitle: A\nslug: a-new\n---\n\nA.\n',
			[noteC]: bodyC,
		},
		records: [
			makeRecord({ localPath: noteA, remotePath: pathC }),
			makeRecord({ localPath: noteC, remotePath: pathC }),
		],
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: BASE_COMMIT } });
			if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) return makeResponse(200, { truncated: false, tree: [] });
			if (req.url.includes('/contents/')) return makeResponse(404, { message: 'Not Found' });
			throw new Error(`Unexpected dup req: ${req.url}`);
		},
	});
	const dupState = await dupOldHarness.coordinator.prepareBatch([noteA, noteC]);
	assert.equal(dupState.kind, 'review-ready');
	if (dupState.kind === 'review-ready') {
		assert.equal(
			dupState.review.notes.every((n) => n.diagnostics.some((d) => d.code === 'BATCH_MIGRATION_PATH_COLLISION')),
			true,
		);
	}

	// Asset collision with oldRemotePath via directory prefix (assetsDir === contentDir edge case).
	const sameDirProfile = makeProfile({
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('src/content/blog'),
	});
	const assetColHarness = makeHarness({
		profile: sameDirProfile,
		notes: {
			[noteC]: '---\ntitle: C\nslug: c-new\n---\n\n![[Assets/img.png]]\n',
		},
		assets: { [pngVault]: pngBytes },
		records: [makeRecord({ localPath: noteC, remotePath: asPosixRelativePath('src/content/blog/c-new') })],
	});
	assetColHarness.vault.linkMap.set('Assets/img.png', pngVault);
	const assetColState = await assetColHarness.coordinator.prepareBatch([noteC]);
	assert.equal(assetColState.kind, 'review-ready');
	if (assetColState.kind === 'review-ready') {
		const preparedC = assetColState.review.notes[0];
		assert.ok(preparedC !== undefined);
		assert.equal(preparedC.classification, 'blocked');
		assert.equal(preparedC.diagnostics.some((d) => d.code === 'BATCH_MIGRATION_PATH_COLLISION'), true);
	}

	// Unchanged derived body + migrated path is publishable ('ready', not 'unchanged'),
	// and sibling wikilink still resolves against basePublishedSlugMap (not speculative new slug).
	const unchangedNote = asPosixRelativePath('Notes/LinkSource.md');
	const unchangedTarget = asPosixRelativePath('Notes/Target.md');
	const targetOldPath = asPosixRelativePath('src/content/blog/target-old.md');
	const targetBody = '---\ntitle: Target\nslug: target-new\n---\n\nSame body.\n';
	const probeVault = new MemoryVault();
	probeVault.notes.set(unchangedTarget, targetBody);
	const probePipeline = new ContentPipeline(probeVault, yamlCodec, makeClock(T0));
	const probeSnap = await probePipeline.captureSnapshot(unchangedTarget, makeProfile());
	const probeProcessed = await probePipeline.process(probeSnap, makeProfile(), {
		publishedSlugMap: {},
		existingRecord: null,
		processedAssetPathsBySource: {},
		resolveVaultAssetPath: () => null,
	});
	const targetSha = probeProcessed.noteGitBlobSha1;
	const sourceBody = '---\ntitle: Source\n---\n\nLink to [[Notes/Target]].\n';
	const batchHarness = makeHarness({
		notes: { [unchangedNote]: sourceBody, [unchangedTarget]: targetBody },
		records: [
			makeRecord({ localPath: unchangedTarget, remotePath: targetOldPath, lastMergedBlobSha: targetSha, lastSubmittedBlobSha: targetSha }),
		],
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: BASE_COMMIT } });
			if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			if (req.url.includes('/contents/')) return makeResponse(404, { message: 'Not Found' });
			if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
				return makeResponse(200, {
					truncated: false,
					tree: [{ path: targetOldPath, type: 'blob', mode: '100644', sha: targetSha }],
				});
			}
			throw new Error(`Unexpected batch req: ${req.url}`);
		},
	});
	const batchState = await batchHarness.coordinator.prepareBatch([unchangedNote, unchangedTarget]);
	assert.equal(batchState.kind, 'review-ready');
	if (batchState.kind === 'review-ready') {
		const targetNote = batchState.review.notes.find((n) => n.localPath === unchangedTarget);
		const srcNote = batchState.review.notes.find((n) => n.localPath === unchangedNote);
		assert.equal(targetNote?.classification, 'ready');
		assert.equal(targetNote?.migration?.oldRemotePath, targetOldPath);
		assert.equal(targetNote?.migration?.newRemotePath, 'src/content/blog/target-new.md');
		assert.equal(srcNote?.processedContent?.derivedMarkdown.includes('/notes/target-old/'), true);
		assert.equal(srcNote?.processedContent?.derivedMarkdown.includes('/notes/target-new/'), false);
		assert.equal(pathCNew, 'src/content/blog/c-new.md');
	}

	// prepareBatchInternal marks deleteOldEligible: false when batch write files already reach MAX_BATCH_TOTAL_FILES (60).
	const capNote = asPosixRelativePath('Notes/Cap.md');
	const capOldPath = asPosixRelativePath('src/content/blog/cap-old.md');
	const capOldSha = syncGitBlobSha1('cap-old-baseline');
	const capAssets: Record<string, Uint8Array> = {};
	const capRefs: string[] = [];
	const capLinkPairs: Array<[string, PosixRelativePath]> = [];
	for (let i = 0; i < MAX_BATCH_TOTAL_FILES - 1; i += 1) {
		const assetVault = asPosixRelativePath(`Assets/cap-${i}.png`);
		capAssets[assetVault] = makeMinimalPng(i + 1);
		capRefs.push(`![[${assetVault}]]`);
		capLinkPairs.push([assetVault, assetVault]);
	}
	const capHarness = makeHarness({
		notes: { [capNote]: `---\ntitle: Cap\nslug: cap-new\n---\n\n${capRefs.join('\n')}\n` },
		assets: capAssets,
		records: [makeRecord({ localPath: capNote, remotePath: capOldPath, lastMergedBlobSha: capOldSha, lastSubmittedBlobSha: capOldSha })],
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: BASE_COMMIT } });
			if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			if (req.url.includes('/contents/')) return makeResponse(404, { message: 'Not Found' });
			if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
				return makeResponse(200, {
					truncated: false,
					tree: [{ path: capOldPath, type: 'blob', mode: '100644', sha: capOldSha }],
				});
			}
			throw new Error(`Unexpected cap batch req: ${req.url}`);
		},
	});
	for (const [k, v] of capLinkPairs) {
		capHarness.vault.linkMap.set(k, v);
	}
	const capBatchState = await capHarness.coordinator.prepareBatch([capNote]);
	assert.equal(capBatchState.kind, 'review-ready');
	if (capBatchState.kind === 'review-ready') {
		const preparedCap = capBatchState.review.notes[0];
		assert.equal(preparedCap?.classification, 'ready');
		assert.equal(preparedCap?.processedAssets.length, MAX_BATCH_TOTAL_FILES - 1);
		assert.equal(preparedCap?.migration?.oldFileStatus.status, 'present-clean');
		assert.equal(preparedCap?.migration?.deleteOldEligible, false);
		assert.equal(preparedCap?.migration?.deleteOldIneligibleReason?.includes(String(MAX_BATCH_TOTAL_FILES)), true);
	}
});

// --- 3. Security, path allowlist, bidi stripping, & confirmation deletePins ---

test('BAP-112 §3: bidi stripping, isSafeDeletableMarkdownPath allowlist, and ConfirmationSessionRegistry deletePins', async () => {
	const bidiSamples = ['\u061c', '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069', '\ufeff', '\u0000', '\u001f', '\u007f'];
	for (const ch of bidiSamples) {
		assert.equal(hasBidiOrInvisibleChar(`a${ch}b`), true, `code=${ch.charCodeAt(0).toString(16)}`);
		assert.equal(stripBidiAndControlChars(`a${ch}b`).includes(ch), false);
	}
	assert.equal(hasBidiOrInvisibleChar('src/content/blog/post.md'), false);
	assert.equal(stripBidiAndControlChars('a\u202e\u200b\u061c\ufeffb'), 'ab');

	const contentDir = 'src/content/blog';
	assert.equal(isSafeDeletableMarkdownPath('src/content/blog/post.md', contentDir), true);
	assert.equal(isSafeDeletableMarkdownPath('src/content/blog/2026/nested.md', contentDir), true);
	const rejectedDeletes = [
		'src/content/blog/post.mdx',
		'src/content/blog/post',
		'src/content/blog/.md',
		'src/content/other/post.md',
		'src/content/blog-extra/post.md',
		'post.md',
		'.github/workflows/ci.md',
		'src/content/blog/%2e%2e/post.md',
		'src/content/blog/a%2fb.md',
		'src/content/blog/a%5cb.md',
		'src/content/blog/__proto__/post.md',
		'src/content/blog/constructor/post.md',
		'src/content/blog/prototype/post.md',
		'src/content/blog/dir./post.md',
		'src/content/blog/dir /post.md',
		'src/content/blog/post.md.',
		'src/content/blog/post.md ',
		`src/content/blog/e\u0301.md`,
		`src/content/blog/bad\u202e.md`,
		`src/content/blog/bad\u200b.md`,
		'',
	];
	for (const bad of rejectedDeletes) {
		assert.equal(isSafeDeletableMarkdownPath(bad, contentDir), false, `should reject: ${JSON.stringify(bad)}`);
	}
	assert.equal(isSafeDeletableMarkdownPath('src/content/blog/post.md', ''), false);
	assert.equal(isSafeDeletableMarkdownPath('src/content/blog/post.md', '.github'), false);

	// ConfirmationSessionRegistry: omit deletePins when empty; delete_mismatch never consumes session.
	const registry = new ConfirmationSessionRegistry(() => T0);
	const dest = {
		owner: 'horace',
		repo: 'site-mig',
		targetBranch: 'main',
		publishMode: 'direct' as const,
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('src/assets/blog'),
	};
	const writePin = {
		repoPath: asPosixRelativePath('src/content/blog/new.md'),
		contentSha256: SNAP_A,
		gitBlobSha1: BLOB_OTHER,
	};
	const delPin: PublishConfirmationDeletePin = {
		repoPath: asPosixRelativePath('src/content/blog/old.md'),
		expectedBlobSha1: BLOB_DRIFT,
	};

	const keepSession = registry.issue({
		sessionId: 'keep-1',
		profileId: 'site-mig',
		destination: dest,
		snapshotHash: SNAP_B,
		artifactPins: [writePin],
		issuedAt: T0,
		expiresAt: T1,
	});
	assert.equal('deletePins' in keepSession, false);

	// Attempting to consume keep-old session with deletePins fails with delete_mismatch WITHOUT consuming.
	const badDeleteAttempt = registry.consume('keep-1', {
		profileId: 'site-mig',
		destination: dest,
		snapshotHash: SNAP_B,
		artifactPins: [writePin],
		deletePins: [delPin],
		now: T0,
	});
	assert.equal(badDeleteAttempt.ok, false);
	if (!badDeleteAttempt.ok) {
		assert.equal(badDeleteAttempt.code, 'delete_mismatch');
	}
	// Invalid deletePins format returns delete_mismatch without throwing or consuming.
	const malformedDeleteAttempt = registry.consume('keep-1', {
		profileId: 'site-mig',
		destination: dest,
		snapshotHash: SNAP_B,
		artifactPins: [writePin],
		deletePins: [{ repoPath: asPosixRelativePath('src/content/blog/bad.mdx'), expectedBlobSha1: BLOB_DRIFT }],
		now: T0,
	});
	assert.equal(malformedDeleteAttempt.ok, false);
	if (!malformedDeleteAttempt.ok) {
		assert.equal(malformedDeleteAttempt.code, 'delete_mismatch');
	}
	const validKeepConsume = registry.consume('keep-1', {
		profileId: 'site-mig',
		destination: dest,
		snapshotHash: SNAP_B,
		artifactPins: [writePin],
		now: T0,
	});
	assert.equal(validKeepConsume.ok, true);

	// delete-old session rejects mismatched SHA / missing deletePins without consuming.
	const delSession = registry.issue({
		sessionId: 'del-1',
		profileId: 'site-mig',
		destination: dest,
		snapshotHash: SNAP_B,
		artifactPins: [writePin],
		deletePins: [delPin],
		issuedAt: T0,
		expiresAt: T1,
	});
	assert.deepEqual(delSession.deletePins, [delPin]);
	const wrongSha = registry.consume('del-1', {
		profileId: 'site-mig',
		destination: dest,
		snapshotHash: SNAP_B,
		artifactPins: [writePin],
		deletePins: [{ ...delPin, expectedBlobSha1: BLOB_OTHER }],
		now: T0,
	});
	assert.equal(wrongSha.ok, false);
	if (!wrongSha.ok) {
		assert.equal(wrongSha.code, 'delete_mismatch');
	}
	assert.equal(
		registry.consume('del-1', {
			profileId: 'site-mig',
			destination: dest,
			snapshotHash: SNAP_B,
			artifactPins: [writePin],
			deletePins: [delPin],
			now: T0,
		}).ok,
		true,
	);

	// Duplicate or colliding deletePins throw on issue().
	assert.throws(() => registry.issue({
		sessionId: 'dup-del',
		profileId: 'site-mig',
		destination: dest,
		snapshotHash: SNAP_B,
		artifactPins: [writePin],
		deletePins: [delPin, { repoPath: asPosixRelativePath('src/content/blog/OLD.md'), expectedBlobSha1: BLOB_DRIFT }],
		issuedAt: T0,
		expiresAt: T1,
	}));
	assert.throws(() => registry.issue({
		sessionId: 'collide-del',
		profileId: 'site-mig',
		destination: dest,
		snapshotHash: SNAP_B,
		artifactPins: [writePin],
		deletePins: [{ repoPath: writePin.repoPath, expectedBlobSha1: BLOB_DRIFT }],
		issuedAt: T0,
		expiresAt: T1,
	}));

	// Coordinator: setMigrationDeleteOldFile, ack enforcement, and reset to keep-old on cancel/refresh/switch.
	const notePath = asPosixRelativePath('Notes/Post.md');
	const oldPath = asPosixRelativePath('src/content/blog/old-post.md');
	const newPath = asPosixRelativePath('src/content/blog/new-post.md');
	const oldBlobSha = syncGitBlobSha1('old-clean');
	const h = makeHarness({
		notes: { [notePath]: '---\ntitle: Post\nslug: new-post\n---\n\nBody.\n' },
		records: [makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha })],
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: BASE_COMMIT } });
			if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			if (req.url.includes(`/contents/${newPath}?ref=${BASE_COMMIT}`)) return makeResponse(404, { message: 'Not Found' });
			if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
				return makeResponse(200, {
					truncated: false,
					tree: [{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha }],
				});
			}
			throw new Error(`Unexpected write/call: ${req.method} ${req.url}`);
		},
	});
	await h.coordinator.prepareCurrentNote(notePath);
	const toggled = h.coordinator.setMigrationDeleteOldFile(true);
	assert.equal(toggled.kind, 'review-ready');
	if (toggled.kind === 'review-ready') {
		assert.equal(toggled.review.migration?.oldPathDisposition, 'delete-old');
	}
	const confirmSummary = await h.coordinator.requestConfirmation();
	assert.deepEqual(confirmSummary.filesToDelete, [oldPath]);
	assert.equal(confirmSummary.deleteOldRemotePath, oldPath);
	// Missing explicit delete acknowledgement rejects with zero writes.
	const unacked = await h.coordinator.executeConfirmedPublish(confirmSummary.session.sessionId, 'msg', 'title', false);
	assert.equal(unacked.kind, 'error');
	assert.equal(h.transport.calls.every((c) => c.method === 'GET'), true);
	// cancelConfirmation resets disposition back to keep-old (never sticky across cancel).
	await h.coordinator.prepareCurrentNote(notePath);
	h.coordinator.setMigrationDeleteOldFile(true);
	await h.coordinator.requestConfirmation();
	const cancelledState = h.coordinator.cancelConfirmation();
	assert.equal(cancelledState.kind, 'review-ready');
	if (cancelledState.kind === 'review-ready') {
		assert.equal(cancelledState.review.migration?.oldPathDisposition, 'keep-old');
		assert.equal(cancelledState.review.migration?.expectedOldRemoteBlobSha, null);
	}
	// Re-preparing resets disposition back to keep-old (never sticky).
	const refreshed = await h.coordinator.prepareCurrentNote(notePath);
	assert.equal(refreshed.kind, 'review-ready');
	if (refreshed.kind === 'review-ready') {
		assert.equal(refreshed.review.migration?.oldPathDisposition, 'keep-old');
	}
});

// --- 4. GitHubProvider.publish & publishBatch ---

test('BAP-112 §4: GitHubProvider atomic sha:null deletion, TOCTOU abort, invalid delete rejections, MAX_BATCH_TOTAL_FILES, and PR body sanitization', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const oldPath = asPosixRelativePath('src/content/blog/old-post.md');
	const newPath = asPosixRelativePath('src/content/blog/new-post.md');
	const oldSha = syncGitBlobSha1('old-file');
	const newText = '---\ntitle: New\nslug: new-post\n---\n\nNew.\n';
	const newSha = syncGitBlobSha1(newText);

	// 1. delete-old emits { path, mode: '100644', type: 'blob', sha: null } with base_tree in exact same commit.
	let capturedTreeBody: { base_tree?: string; tree: Array<{ path: string; mode: string; type: string; sha: string | null }> } | null = null;
	const deleteTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) {
			return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
		}
		if (req.method === 'GET' && req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
			return makeResponse(200, {
				truncated: false,
				tree: [{ path: oldPath, type: 'blob', mode: '100644', sha: oldSha }],
			});
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			return makeResponse(201, { sha: newSha });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			capturedTreeBody = JSON.parse(String(req.body)) as typeof capturedTreeBody;
			return makeResponse(201, { sha: NEW_TREE });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: NEW_COMMIT });
		}
		if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/main')) {
			return makeResponse(200, { object: { sha: NEW_COMMIT } });
		}
		throw new Error(`Unexpected delete call: ${req.method} ${req.url}`);
	});
	const deleteRes = await new GitHubProvider(deleteTransport, makeClock(T0), registry).publish(
		makeSinglePayload(profile, registry, {
			remotePath: newPath,
			markdownContent: newText,
			markdownBlobSha1: newSha,
			deletePins: [{ repoPath: oldPath, expectedBlobSha1: oldSha }],
			deletePaths: [{ newRemotePath: newPath, oldRemotePath: oldPath, expectedOldRemoteBlobSha: oldSha }],
			migration: { oldRemotePath: oldPath, newRemotePath: newPath, oldPathDisposition: 'delete-old', expectedOldRemoteBlobSha: oldSha },
		}),
		PAT,
	);
	assert.equal(deleteRes.status, 'succeeded-direct');
	assert.equal(capturedTreeBody?.base_tree, BASE_TREE);
	assert.deepEqual(
		capturedTreeBody?.tree.find((e) => e.path === oldPath),
		{ path: oldPath, mode: '100644', type: 'blob', sha: null },
	);
	assert.equal(capturedTreeBody?.tree.find((e) => e.path === newPath)?.sha, newSha);

	// 2. keep-old emits zero sha:null entries.
	let keepTreeBody: { tree: Array<{ sha: string | null }> } | null = null;
	const keepTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) {
			return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			return makeResponse(201, { sha: newSha });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			keepTreeBody = JSON.parse(String(req.body)) as typeof keepTreeBody;
			return makeResponse(201, { sha: NEW_TREE });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: NEW_COMMIT });
		}
		if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/main')) {
			return makeResponse(200, { object: { sha: NEW_COMMIT } });
		}
		throw new Error(`Unexpected keep call: ${req.method} ${req.url}`);
	});
	const keepRes = await new GitHubProvider(keepTransport, makeClock(T0), registry).publish(
		makeSinglePayload(profile, registry, {
			remotePath: newPath,
			markdownContent: newText,
			markdownBlobSha1: newSha,
			migration: { oldRemotePath: oldPath, newRemotePath: newPath, oldPathDisposition: 'keep-old', expectedOldRemoteBlobSha: null },
		}),
		PAT,
	);
	assert.equal(keepRes.status, 'succeeded-direct');
	assert.equal(keepTreeBody?.tree.some((e) => e.sha === null), false);

	// 3. Pre-upload TOCTOU drift, disappearance, or mode change aborts with conflict & 0 blob uploads.
	for (const liveTree of [
		[{ path: oldPath, type: 'blob', mode: '100644', sha: BLOB_DRIFT }],
		[],
		[{ path: oldPath, type: 'blob', mode: '100755', sha: oldSha }],
	]) {
		const toctouTransport = new FakeHttpTransport((req) => {
			if (req.method === 'GET' && req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) {
				return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			}
			if (req.method === 'GET' && req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
				return makeResponse(200, { truncated: false, tree: liveTree });
			}
			throw new Error(`Must not upload/write on TOCTOU failure: ${req.method} ${req.url}`);
		});
		const toctouRes = await new GitHubProvider(toctouTransport, makeClock(T0), registry).publish(
			makeSinglePayload(profile, registry, {
				remotePath: newPath,
				markdownContent: newText,
				markdownBlobSha1: newSha,
				deletePins: [{ repoPath: oldPath, expectedBlobSha1: oldSha }],
				deletePaths: [{ newRemotePath: newPath, oldRemotePath: oldPath, expectedOldRemoteBlobSha: oldSha }],
			}),
			PAT,
		);
		assert.equal(toctouRes.status, 'conflict');
		assert.equal(toctouTransport.calls.every((c) => c.method === 'GET'), true);
	}

	// 4. Reject non-.md, outside contentDir, asset deletion, asset newRemotePath, baseTreeSha null, and open-PR update with deletePaths.
	const zeroTransport = new FakeHttpTransport(() => {
		throw new Error('Zero HTTP calls permitted on invalid deletePaths');
	});
	const zeroProvider = new GitHubProvider(zeroTransport, makeClock(T0), registry);
	const singleAssetBytes = new Uint8Array([9, 8, 7]);
	const singleAssetPath = asPosixRelativePath('src/assets/blog/a.png');
	const singleAssetEntry: GitPublishAssetEntry = {
		sourceVaultPath: asPosixRelativePath('Assets/a.png'),
		targetRepoPath: singleAssetPath,
		outputBytes: singleAssetBytes,
		outputSha256: await sha256Bytes(singleAssetBytes),
		gitBlobSha1: await gitBlobSha1Bytes(singleAssetBytes),
		transformKind: 'lossless-strip',
		iccRetained: true,
	};
	for (const bad of [
		{ label: 'mdx', deletePaths: [{ newRemotePath: newPath, oldRemotePath: asPosixRelativePath('src/content/blog/old.mdx'), expectedOldRemoteBlobSha: oldSha }] },
		{ label: 'outside-dir', deletePaths: [{ newRemotePath: newPath, oldRemotePath: asPosixRelativePath('src/other/old.md'), expectedOldRemoteBlobSha: oldSha }] },
		{ label: 'asset-del', deletePaths: [{ newRemotePath: newPath, oldRemotePath: singleAssetPath, expectedOldRemoteBlobSha: oldSha }] },
		{ label: 'asset-as-new-remote-path', assets: [singleAssetEntry], deletePaths: [{ newRemotePath: singleAssetPath, oldRemotePath: oldPath, expectedOldRemoteBlobSha: oldSha }] },
		{ label: 'null-base-tree', baseTreeSha: null, deletePaths: [{ newRemotePath: newPath, oldRemotePath: oldPath, expectedOldRemoteBlobSha: oldSha }] },
		{ label: 'open-pr-update', existingPrNumber: 4, existingPrBranch: 'baukasten/old-post', deletePaths: [{ newRemotePath: newPath, oldRemotePath: oldPath, expectedOldRemoteBlobSha: oldSha }] },
	]) {
		const res = await zeroProvider.publish(
			makeSinglePayload(profile, registry, {
				remotePath: newPath,
				markdownContent: newText,
				markdownBlobSha1: newSha,
				...(bad.assets !== undefined ? { assets: bad.assets } : {}),
				baseTreeSha: bad.baseTreeSha === null ? undefined : BASE_TREE,
				...(bad.baseTreeSha === null ? { baseCommitSha: null } : {}),
				existingPrNumber: bad.existingPrNumber,
				existingPrBranch: bad.existingPrBranch,
				deletePaths: bad.deletePaths,
			}),
			PAT,
		);
		assert.equal(res.status, 'failed', bad.label);
	}
	assert.equal(zeroTransport.calls.length, 0);

	// 5. MAX_BATCH_TOTAL_FILES includes delete entries (59 assets + 1 note + 1 delete = 61 > 60).
	const fillerBytes = new Uint8Array([1, 2, 3]);
	const fillerSha256 = await sha256Bytes(fillerBytes);
	const fillerBlob = await gitBlobSha1Bytes(fillerBytes);
	const assets59: GitPublishAssetEntry[] = Array.from({ length: MAX_BATCH_TOTAL_FILES - 1 }, (_, i) => ({
		sourceVaultPath: asPosixRelativePath(`Assets/f-${i}.png`),
		targetRepoPath: asPosixRelativePath(`src/assets/blog/f-${i}.png`),
		outputBytes: fillerBytes,
		outputSha256: fillerSha256,
		gitBlobSha1: fillerBlob,
		transformKind: 'lossless-strip',
		iccRetained: true,
	}));
	const capRes = await zeroProvider.publish(
		makeSinglePayload(profile, registry, {
			remotePath: newPath,
			markdownContent: newText,
			markdownBlobSha1: newSha,
			assets: assets59,
			deletePaths: [{ newRemotePath: newPath, oldRemotePath: oldPath, expectedOldRemoteBlobSha: oldSha }],
		}),
		PAT,
	);
	assert.equal(capRes.status, 'failed');
	assert.equal(zeroTransport.calls.length, 0);

	// 6. PR body (single & batch) strips bidi chars and escapes backticks/tildes.
	const prProfile = makeProfile({ publishMode: 'pr' });
	const trickyOld = asPosixRelativePath('src/content/blog/old`~~\u202e.md');
	let capturedSinglePrBody = '';
	const singlePrTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
		if (req.method === 'GET' && req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
			return makeResponse(200, { truncated: false, tree: [{ path: trickyOld, type: 'blob', mode: '100644', sha: oldSha }] });
		}
		if (req.method === 'GET' && req.url.includes('/git/ref/heads/baukasten/')) return makeResponse(404, { message: 'Not Found' });
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) return makeResponse(201, { sha: newSha });
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) return makeResponse(201, { sha: NEW_TREE });
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) return makeResponse(201, { sha: PR_HEAD });
		if (req.method === 'POST' && req.url.endsWith('/git/refs')) return makeResponse(201, { object: { sha: PR_HEAD } });
		if (req.method === 'POST' && req.url.endsWith('/pulls')) {
			capturedSinglePrBody = String((JSON.parse(String(req.body)) as { body?: string }).body ?? '');
			return makeResponse(201, { number: 21, html_url: 'https://github.com/horace/site-mig/pull/21' });
		}
		throw new Error(`Unexpected single PR req: ${req.method} ${req.url}`);
	});
	const singlePrRes = await new GitHubProvider(singlePrTransport, makeClock(T0), registry).publish(
		makeSinglePayload(prProfile, registry, {
			remotePath: newPath,
			markdownContent: newText,
			markdownBlobSha1: newSha,
			migration: { oldRemotePath: trickyOld, newRemotePath: newPath, oldPathDisposition: 'keep-old', expectedOldRemoteBlobSha: null },
		}),
		PAT,
	);
	assert.equal(singlePrRes.status, 'succeeded-pr');
	assert.equal(capturedSinglePrBody.includes('\u202e'), false);
	assert.equal(capturedSinglePrBody.includes('&#96;'), true);
	assert.equal(capturedSinglePrBody.includes('&#126;'), true);

	// Batch publishBranch emits sha:null and sanitizes PR body.
	let capturedBatchTree: { base_tree?: string; tree: Array<{ path: string; sha: string | null }> } | null = null;
	let capturedBatchPrBody = '';
	const noteEntry: BatchNotePublishEntry = {
		localVaultPath: asPosixRelativePath('Notes/Post.md'),
		remotePath: newPath,
		markdownContent: newText,
		markdownSha256: await sha256Text(newText),
		markdownBlobSha1: newSha,
		snapshotHash: SNAP_A,
		expectedRemoteBlobSha: null,
		forceOverwriteConflict: false,
		migration: {
			oldRemotePath: oldPath,
			newRemotePath: newPath,
			oldPathDisposition: 'delete-old',
			expectedOldRemoteBlobSha: oldSha,
		},
	};
	const batchSnap = await computeBatchSnapshotHash(prProfile, [{
		sourcePath: noteEntry.localVaultPath,
		sourceSha256: SNAP_A,
		remotePath: noteEntry.remotePath,
		noteSha256: noteEntry.markdownSha256,
		noteGitBlobSha1: noteEntry.markdownBlobSha1,
		assets: [],
		migration: noteEntry.migration,
	}]);
	const batchSession = registry.issue({
		sessionId: 'batch-del-1',
		profileId: prProfile.profileId,
		destination: {
			owner: 'horace',
			repo: 'site-mig',
			targetBranch: 'main',
			publishMode: 'pr',
			contentDir: prProfile.contentDir,
			assetsDir: prProfile.assetsDir,
		},
		snapshotHash: batchSnap,
		artifactPins: [{ repoPath: newPath, contentSha256: noteEntry.markdownSha256, gitBlobSha1: newSha }],
		deletePins: [{ repoPath: oldPath, expectedBlobSha1: oldSha }],
		issuedAt: T0,
		expiresAt: T1,
	});
	const batchPayload: GitHubBatchPublishPayload = {
		profile: prProfile,
		notes: [noteEntry],
		assets: [],
		baseCommitSha: BASE_COMMIT,
		baseTreeSha: BASE_TREE,
		commitMessage: 'Batch migrate',
		prTitle: 'Batch migrate',
		intentId: 'intent-batch-mig-1',
		batchSnapshotHash: batchSnap,
		confirmationSessionId: batchSession.sessionId,
		deletePaths: [{ newRemotePath: newPath, oldRemotePath: oldPath, expectedOldRemoteBlobSha: oldSha }],
	};
	const batchTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
		if (req.method === 'GET' && req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
			return makeResponse(200, { truncated: false, tree: [{ path: oldPath, type: 'blob', mode: '100644', sha: oldSha }] });
		}
		if (req.method === 'GET' && req.url.includes('/git/ref/heads/baukasten/batch-')) return makeResponse(404, { message: 'Not Found' });
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) return makeResponse(201, { sha: newSha });
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			capturedBatchTree = JSON.parse(String(req.body)) as typeof capturedBatchTree;
			return makeResponse(201, { sha: NEW_TREE });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) return makeResponse(201, { sha: PR_HEAD });
		if (req.method === 'POST' && req.url.endsWith('/git/refs')) return makeResponse(201, { object: { sha: PR_HEAD } });
		if (req.method === 'POST' && req.url.endsWith('/pulls')) {
			capturedBatchPrBody = String((JSON.parse(String(req.body)) as { body?: string }).body ?? '');
			return makeResponse(201, { number: 22, html_url: 'https://github.com/horace/site-mig/pull/22' });
		}
		throw new Error(`Unexpected batch PR req: ${req.method} ${req.url}`);
	});
	const batchRes = await new GitHubProvider(batchTransport, makeClock(T0), registry).publishBatch(batchPayload, PAT);
	assert.equal(
		batchRes.kind,
		'succeeded-pr',
		batchRes.kind === 'failed' || batchRes.kind === 'conflict' || batchRes.kind === 'reconciliation-required'
			? batchRes.reason
			: '',
	);
	assert.equal(capturedBatchTree?.base_tree, BASE_TREE);
	assert.equal(capturedBatchTree?.tree.find((e) => e.path === oldPath)?.sha, null);
	assert.equal(capturedBatchPrBody.includes(oldPath), true);
	assert.equal(capturedBatchPrBody.includes(newPath), true);
});

// --- 5. Index v2 schema & PR lifecycle + lastVerifiedLive staleness ---

test('BAP-112 §5: index v2 backward compatibility, cross-field rejection, service guards, and PR/direct lifecycles', async () => {
	const oldPath = asPosixRelativePath('src/content/blog/old-post.md');
	const newPath = asPosixRelativePath('src/content/blog/new-post.md');
	const notePath = asPosixRelativePath('Notes/Post.md');
	const key = indexRecordKey(notePath, 'site-mig');

	// Legacy v2 file without new optional keys parses cleanly.
	const legacyV2 = { schemaVersion: 2, records: { [key]: makeRecord({ localPath: notePath, remotePath: oldPath }) } };
	assert.equal(parsePublicationIndexFileV2(legacyV2).ok, true);

	// Invalid history cross-field combinations rejected.
	const badHistoryCases: readonly unknown[] = [
		makeHistoryEntry({ kind: 'verified-live', source: 'live-verify', environment: 'github-pages', treeShaVerified: false, migratedFromRemotePath: oldPath, oldPathDisposition: 'keep-old' }),
		makeHistoryEntry({ kind: 'manual-relink', source: 'manual-relink', migratedFromRemotePath: oldPath, oldPathDisposition: 'keep-old' }),
		makeHistoryEntry({ migratedFromRemotePath: oldPath }),
		makeHistoryEntry({ oldPathDisposition: 'keep-old' }),
		makeHistoryEntry({ oldPathDeleted: false }),
		makeHistoryEntry({ migratedFromRemotePath: oldPath, oldPathDisposition: 'keep-old', oldPathDeleted: true }),
		makeHistoryEntry({ kind: 'pr-opened', prNumber: 5, prBranch: 'baukasten/p', migratedFromRemotePath: oldPath, oldPathDisposition: 'delete-old', oldPathDeleted: true }),
		makeHistoryEntry({ migratedFromRemotePath: asPosixRelativePath('src/content/blog/NEW-POST.md'), oldPathDisposition: 'keep-old' }),
	];
	for (const entry of badHistoryCases) {
		assert.equal(parsePublicationHistoryEntryV2(entry).ok, false);
	}

	// Invalid pendingMigration & pendingPublish cross-field combinations rejected.
	const badRecords: readonly unknown[] = [
		makeRecord({ lastPrNumber: null, pendingMigration: { targetRemotePath: newPath, oldPathDisposition: 'keep-old', expectedOldRemoteBlobSha: null } }),
		makeRecord({ lastPrNumber: 3, prBranch: 'b', prHeadSha: PR_HEAD, pendingMigration: { targetRemotePath: newPath, oldPathDisposition: 'delete-old', expectedOldRemoteBlobSha: null } }),
		makeRecord({ lastPrNumber: 3, prBranch: 'b', prHeadSha: PR_HEAD, pendingMigration: { targetRemotePath: newPath, oldPathDisposition: 'keep-old', expectedOldRemoteBlobSha: BLOB_OTHER } }),
		makeRecord({
			pendingPublish: {
				intentId: 'i1',
				publishMode: 'direct',
				targetRepo: 'horace/site-mig',
				targetBranch: 'main',
				remotePath: newPath,
				expectedBlobSha: BLOB_OTHER,
				snapshotHash: SNAP_A,
				prBranch: null,
				startedAt: T0,
				migratedFromRemotePath: oldPath,
				oldPathDisposition: 'delete-old',
				expectedOldRemoteBlobSha: null,
			},
		}),
		makeRecord({
			pendingPublish: {
				intentId: 'i2',
				publishMode: 'direct',
				targetRepo: 'horace/site-mig',
				targetBranch: 'main',
				remotePath: newPath,
				expectedBlobSha: BLOB_OTHER,
				snapshotHash: SNAP_A,
				prBranch: null,
				startedAt: T0,
				migratedFromRemotePath: oldPath,
				oldPathDisposition: 'keep-old',
				expectedOldRemoteBlobSha: BLOB_OTHER,
			},
		}),
	];
	for (const rec of badRecords) {
		assert.equal(parsePublicationIndexFileV2({ schemaVersion: 2, records: { [key]: rec } }).ok, false);
	}

	// setBatchPendingPublish rejects NFC-lowercase collision across remotePath + migratedFromRemotePath.
	const svcStorage = new MemoryIndexStorage();
	const svc = new PublicationIndexService(svcStorage, { clock: makeClock(T0) });
	const recA = makeRecord({ localPath: asPosixRelativePath('Notes/A.md'), remotePath: oldPath });
	const recB = makeRecord({ localPath: asPosixRelativePath('Notes/B.md'), remotePath: asPosixRelativePath('src/content/blog/b.md') });
	await assert.rejects(() => svc.setBatchPendingPublish([
		{
			localPath: recA.localPath,
			profileId: recA.profileId,
			baseRecord: recA,
			pending: {
				intentId: 'bat-col',
				publishMode: 'direct',
				targetRepo: 'horace/site-mig',
				targetBranch: 'main',
				remotePath: newPath,
				expectedBlobSha: BLOB_OTHER,
				snapshotHash: SNAP_A,
				prBranch: null,
				startedAt: T0,
				migratedFromRemotePath: oldPath,
				oldPathDisposition: 'keep-old',
				expectedOldRemoteBlobSha: null,
			},
		},
		{
			localPath: recB.localPath,
			profileId: recB.profileId,
			baseRecord: recB,
			pending: {
				intentId: 'bat-col',
				publishMode: 'direct',
				targetRepo: 'horace/site-mig',
				targetBranch: 'main',
				remotePath: asPosixRelativePath('src/content/blog/OLD-POST.md'),
				expectedBlobSha: BLOB_OTHER,
				snapshotHash: SNAP_B,
				prBranch: null,
				startedAt: T0,
			},
		},
	]));

	// applyBatchPublishResult rejects advancing remotePath while a PR is open.
	const openPending: PendingPublishIntentV1 = {
		intentId: 'bat-open',
		publishMode: 'pr',
		targetRepo: 'horace/site-mig',
		targetBranch: 'main',
		remotePath: newPath,
		expectedBlobSha: BLOB_OTHER,
		snapshotHash: SNAP_A,
		prBranch: 'baukasten/batch-1',
		startedAt: T0,
		migratedFromRemotePath: oldPath,
		oldPathDisposition: 'keep-old',
		expectedOldRemoteBlobSha: null,
	};
	await svc.setBatchPendingPublish([{ localPath: recA.localPath, profileId: recA.profileId, baseRecord: recA, pending: openPending }]);
	await assert.rejects(() => svc.applyBatchPublishResult('bat-open', [{
		...recA,
		remotePath: newPath,
		lastPrNumber: 15,
		prBranch: 'baukasten/batch-1',
		prHeadSha: PR_HEAD,
	}]));

	// Full PR lifecycle through coordinator: open keeps oldPath & buildPublishedSlugMap serves oldPath;
	// merged advances remotePath, clears pendingMigration, sets oldPathDeleted from merge tree, and invalidates lastVerifiedLive.
	const noteText = '---\ntitle: Post\nslug: new-post\n---\n\nBody.\n';
	const oldBlobSha = syncGitBlobSha1('old-file');
	const newBlobSha = await gitBlobSha1Text(noteText);
	const verifiedEv = makeVerifiedLive({ remotePath: oldPath });
	let prMerged = false;
	let prClosed = false;
	let oldStillInMergeTree = false;
	const prProfile = makeProfile({ publishMode: 'pr' });
	const prHarness = makeHarness({
		profile: prProfile,
		notes: { [notePath]: noteText },
		records: [makeRecord({ localPath: notePath, remotePath: oldPath, lastMergedBlobSha: oldBlobSha, lastVerifiedLive: verifiedEv })],
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: prMerged ? MERGE_COMMIT : BASE_COMMIT } });
			if (req.url.endsWith(`/git/commits/${BASE_COMMIT}`)) return makeResponse(200, { sha: BASE_COMMIT, tree: { sha: BASE_TREE } });
			if (req.url.endsWith(`/git/commits/${MERGE_COMMIT}`)) return makeResponse(200, { sha: MERGE_COMMIT, tree: { sha: NEW_TREE } });
			if (req.url.includes(`/contents/${newPath}?ref=${BASE_COMMIT}`)) return makeResponse(404, { message: 'Not Found' });
			if (req.url.includes(`/contents/${newPath}?ref=${MERGE_COMMIT}`)) {
				return makeResponse(200, { type: 'file', path: newPath, sha: newBlobSha, content: bytesToBase64(new TextEncoder().encode(noteText)) });
			}
			if (req.url.endsWith(`/git/trees/${BASE_TREE}?recursive=1`)) {
				return makeResponse(200, { truncated: false, tree: [{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha }] });
			}
			if (req.url.endsWith(`/git/trees/${NEW_TREE}?recursive=1`)) {
				return makeResponse(200, {
					truncated: false,
					tree: [
						{ path: newPath, type: 'blob', mode: '100644', sha: newBlobSha },
						...(oldStillInMergeTree ? [{ path: oldPath, type: 'blob', mode: '100644', sha: oldBlobSha }] : []),
					],
				});
			}
			if (req.method === 'GET' && req.url.includes('/git/ref/heads/baukasten/')) return makeResponse(404, { message: 'Not Found' });
			if (req.method === 'POST' && req.url.endsWith('/git/blobs')) return makeResponse(201, { sha: newBlobSha });
			if (req.method === 'POST' && req.url.endsWith('/git/trees')) return makeResponse(201, { sha: NEW_TREE });
			if (req.method === 'POST' && req.url.endsWith('/git/commits')) return makeResponse(201, { sha: PR_HEAD });
			if (req.method === 'POST' && req.url.endsWith('/git/refs')) return makeResponse(201, { object: { sha: PR_HEAD } });
			if (req.method === 'POST' && req.url.endsWith('/pulls')) {
				return makeResponse(201, { number: 33, html_url: 'https://github.com/horace/site-mig/pull/33' });
			}
			if (req.method === 'GET' && req.url.endsWith('/pulls/33')) {
				return makeResponse(200, {
					number: 33,
					state: prMerged || prClosed ? 'closed' : 'open',
					merged: prMerged,
					merge_commit_sha: prMerged ? MERGE_COMMIT : null,
					head: { ref: 'baukasten/new-post', sha: PR_HEAD },
					base: { sha: BASE_COMMIT },
				});
			}
			throw new Error(`Unexpected lifecycle req: ${req.method} ${req.url}`);
		},
	});
	await prHarness.coordinator.prepareCurrentNote(notePath);
	prHarness.coordinator.setMigrationDeleteOldFile(true);
	const prConf = await prHarness.coordinator.requestConfirmation();
	const openedState = await prHarness.coordinator.executeConfirmedPublish(prConf.session.sessionId, 'Open mig PR', 'Mig PR', true);
	assert.equal(openedState.kind, 'completed');
	const afterOpen = await prHarness.indexService.getRecord(notePath, prProfile.profileId);
	assert.equal(afterOpen?.remotePath, oldPath);
	assert.deepEqual(afterOpen?.pendingMigration, {
		targetRemotePath: newPath,
		oldPathDisposition: 'delete-old',
		expectedOldRemoteBlobSha: oldBlobSha,
	});
	assert.equal(afterOpen?.history[0]?.oldPathDeleted, false);
	const slugMapWhileOpen = await prHarness.indexService.buildPublishedSlugMap(prProfile);
	assert.equal(slugMapWhileOpen.get('Post'), '/notes/old-post/');

	// Simulate merge where old file is still present -> oldPathDeleted: false + advisory, remotePath advances, lastVerifiedLive preserved & stale.
	prMerged = true;
	oldStillInMergeTree = true;
	const postMerge = await prHarness.coordinator.prepareCurrentNote(notePath);
	assert.equal(postMerge.kind, 'review-ready');
	const afterMerge = await prHarness.indexService.getRecord(notePath, prProfile.profileId);
	assert.equal(afterMerge?.remotePath, newPath);
	assert.equal(afterMerge?.pendingMigration, undefined);
	assert.equal(afterMerge?.history[0]?.oldPathDeleted, false);
	assert.equal(afterMerge?.lastVerifiedLive?.remotePath, oldPath);
	assert.equal(afterMerge !== null && isVerifiedLiveFresh(afterMerge.lastVerifiedLive, afterMerge, prProfile), false);
	if (postMerge.kind === 'review-ready') {
		assert.ok(postMerge.context.syncAdvisory?.includes('still present'));
	}

	// manualRelink clears pendingMigration.
	await prHarness.indexService.upsertRecord({
		...afterMerge!,
		lastPrNumber: 40,
		prBranch: 'baukasten/x',
		prHeadSha: PR_HEAD,
		pendingMigration: { targetRemotePath: oldPath, oldPathDisposition: 'keep-old', expectedOldRemoteBlobSha: null },
	});
	const relinked = await prHarness.indexService.manualRelink({ localPath: notePath, remotePath: newPath, profile: prProfile });
	assert.equal(relinked.pendingMigration, undefined);

	// PR closed keeps oldPath and clears pendingMigration.
	prMerged = false;
	prClosed = true;
	const closedRecord = makeRecord({
		localPath: notePath,
		remotePath: oldPath,
		lastMergedBlobSha: oldBlobSha,
		lastPrNumber: 33,
		prBranch: 'baukasten/new-post',
		prHeadSha: PR_HEAD,
		pendingMigration: { targetRemotePath: newPath, oldPathDisposition: 'delete-old', expectedOldRemoteBlobSha: oldBlobSha },
	});
	await prHarness.indexService.upsertRecord(closedRecord);
	await prHarness.coordinator.prepareCurrentNote(notePath);
	const afterClose = await prHarness.indexService.getRecord(notePath, prProfile.profileId);
	assert.equal(afterClose?.remotePath, oldPath);
	assert.equal(afterClose?.pendingMigration, undefined);
});

// --- 6. Reconciliation (single, manual bind, not-found-cleared) ---

test('BAP-112 §6: reconciliation reports truthful verifiedOldPathDeleted, fails closed on ambiguity, and retains oldPath on not-found-cleared', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const oldPath = asPosixRelativePath('src/content/blog/old-post.md');
	const newPath = asPosixRelativePath('src/content/blog/new-post.md');
	const oldSha = syncGitBlobSha1('old-body');
	const newSha = syncGitBlobSha1('new-body');
	const pending: PendingPublishIntentV1 = {
		intentId: 'intent-rec-mig',
		publishMode: 'direct',
		targetRepo: profile.targetRepo,
		targetBranch: 'main',
		remotePath: newPath,
		expectedBlobSha: newSha,
		snapshotHash: SNAP_A,
		prBranch: null,
		startedAt: T0,
		baseCommitSha: BASE_COMMIT,
		migratedFromRemotePath: oldPath,
		oldPathDisposition: 'delete-old',
		expectedOldRemoteBlobSha: oldSha,
	};
	const pendingRecord = makeRecord({ remotePath: oldPath, pendingPublish: pending });

	// 1. Confirmed absent in matched commit tree -> verifiedOldPathDeleted: true.
	const absentTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: NEW_COMMIT } });
		if (req.url.includes(`/compare/${BASE_COMMIT}...${NEW_COMMIT}`)) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: NEW_COMMIT, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-rec-mig' } }],
			});
		}
		if (req.url.includes(`/contents/${newPath}?ref=${NEW_COMMIT}`)) {
			return makeResponse(200, { type: 'file', path: newPath, sha: newSha, content: bytesToBase64(new TextEncoder().encode('new-body')) });
		}
		if (req.url.endsWith(`/git/commits/${NEW_COMMIT}`)) return makeResponse(200, { sha: NEW_COMMIT, tree: { sha: NEW_TREE } });
		if (req.url.endsWith(`/git/trees/${NEW_TREE}?recursive=1`)) {
			return makeResponse(200, { truncated: false, tree: [{ path: newPath, type: 'blob', mode: '100644', sha: newSha }] });
		}
		throw new Error(`Unexpected absent rec req: ${req.url}`);
	});
	const absentRes = await new GitHubProvider(absentTransport, makeClock(T0), registry).reconcilePending(profile, PAT, pendingRecord);
	assert.equal(absentRes.status, 'committed-and-merged');
	if (absentRes.status === 'committed-and-merged') {
		assert.equal(absentRes.verifiedOldPathDeleted, true);
	}

	// 2. Old file check hits 500 -> unresolved-reconciliation-required (never falsifies deleted).
	const ambigTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: NEW_COMMIT } });
		if (req.url.includes(`/compare/${BASE_COMMIT}...${NEW_COMMIT}`)) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: NEW_COMMIT, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-rec-mig' } }],
			});
		}
		if (req.url.includes(`/contents/${newPath}?ref=${NEW_COMMIT}`)) {
			return makeResponse(200, { type: 'file', path: newPath, sha: newSha, content: bytesToBase64(new TextEncoder().encode('new-body')) });
		}
		if (req.url.endsWith(`/git/commits/${NEW_COMMIT}`)) return makeResponse(500, { message: 'Server error' });
		throw new Error(`Unexpected ambig rec req: ${req.url}`);
	});
	const ambigRes = await new GitHubProvider(ambigTransport, makeClock(T0), registry).reconcilePending(profile, PAT, pendingRecord);
	assert.equal(ambigRes.status, 'unresolved-reconciliation-required');

	// 3. manualBindCommitSha refuses delete-old when verifyCommitBySha marks oldPathCheckAmbiguous: true.
	const manualHarness = makeHarness({
		profile,
		notes: { [pendingRecord.localPath]: '---\ntitle: Post\nslug: new-post\n---\n\nnew-body\n' },
		records: [pendingRecord],
		httpHandler: (req) => {
			if (req.url.endsWith(`/git/commits/${NEW_COMMIT}`)) {
				return makeResponse(500, { message: 'Unavailable' });
			}
			if (req.url.endsWith(`/commits/${NEW_COMMIT}`)) {
				return makeResponse(200, { sha: NEW_COMMIT, html_url: `https://github.com/horace/site-mig/commit/${NEW_COMMIT}` });
			}
			if (req.url.includes(`/contents/${newPath}?ref=${NEW_COMMIT}`)) {
				return makeResponse(200, { type: 'file', path: newPath, sha: newSha, content: bytesToBase64(new TextEncoder().encode('new-body')) });
			}
			throw new Error(`Unexpected manual req: ${req.url}`);
		},
	});
	await manualHarness.coordinator.prepareCurrentNote(pendingRecord.localPath);
	const refusedBind = await manualHarness.coordinator.manualBindCommitSha(NEW_COMMIT);
	assert.equal(refusedBind.kind, 'reconciliation-required');
	if (refusedBind.kind === 'reconciliation-required') {
		assert.ok(refusedBind.actionError?.includes('unambiguously'));
	}

	// 4. manualConfirmNotLanded retains oldPath and records oldPathDeleted: false.
	const clearedState = await manualHarness.coordinator.manualConfirmNotLanded();
	assert.equal(clearedState.kind, 'idle');
	const afterClear = await manualHarness.indexService.getRecord(pendingRecord.localPath, profile.profileId);
	assert.equal(afterClear?.remotePath, oldPath);
	assert.equal(afterClear?.pendingPublish, undefined);
	assert.equal(afterClear?.history[0]?.kind, 'reconciled-not-landed');
	assert.equal(afterClear?.history[0]?.migratedFromRemotePath, oldPath);
	assert.equal(afterClear?.history[0]?.oldPathDeleted, false);
});

// --- 8. CSS .baukasten-press strict scoping ---

test('BAP-112 §8: styles.css remains strictly scoped to .baukasten-press with zero forbidden selectors', () => {
	const cssPath = path.resolve('styles.css');
	const css = readFileSync(cssPath, 'utf8');
	assert.equal(/(?:^|[\s,{])(?::root|body|\.theme-dark|\.theme-light)(?=[\s,{.:#[])/.test(css), false);
	assert.equal(css.includes('prefers-color-scheme'), false);

	// Strip comments and check every rule header outside @-wrappers using parenthesis-aware comma splitting.
	const splitSelectorsTopLevel = (header: string): string[] => {
		const out: string[] = [];
		let depth = 0;
		let start = 0;
		for (let i = 0; i < header.length; i += 1) {
			const ch = header[i];
			if (ch === '(') {
				depth += 1;
			} else if (ch === ')' && depth > 0) {
				depth -= 1;
			} else if (ch === ',' && depth === 0) {
				const part = header.slice(start, i).trim();
				if (part.length > 0) {
					out.push(part);
				}
				start = i + 1;
			}
		}
		const tail = header.slice(start).trim();
		if (tail.length > 0) {
			out.push(tail);
		}
		return out;
	};
	const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
	const ruleHeaders = noComments.match(/[^{}]+\{/g) ?? [];
	for (const rawHeader of ruleHeaders) {
		const header = rawHeader.slice(0, -1).trim();
		if (header.startsWith('@') || header === 'from' || header === 'to' || /^\d+%$/.test(header)) {
			continue;
		}
		for (const selector of splitSelectorsTopLevel(header)) {
			assert.equal(
				selector.includes('.baukasten-press'),
				true,
				`Unscoped CSS selector found: ${selector}`,
			);
		}
	}
});
