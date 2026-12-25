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
	ReleaseBeaconTransportPort,
	SecretCredentialPort,
	SiteProfileStorePort,
	VaultSourcePort,
	YamlCodecPort,
} from '../src/application/ports';
import {
	IndexCorruptedError,
	PublicationIndexService,
	type IndexStoragePort,
} from '../src/application/publication-index-service';
import { PublishWorkflowCoordinator } from '../src/application/publish-workflow';
import { SiteProfileService } from '../src/application/site-profile-service';
import {
	DEFAULT_GITHUB_PAGES_ENVIRONMENT,
	type DeploymentVerificationConfigV1,
	type LiveVerificationResult,
} from '../src/contracts/deployment-verification';
import {
	MAX_HISTORY_ENTRIES,
	appendHistoryEntry,
	createEmptyPublicationIndexFile,
	indexRecordKey,
	isSameVerifiedLiveEvidenceTuple,
	isVerifiedLiveFresh,
	migrateV1ToV2,
	parsePublicationHistoryEntryV2,
	parsePublicationIndexFile,
	parsePublicationIndexFileV2,
	parseVerifiedLiveEvidenceV2,
	toVerifiedLiveEvidence,
	type PendingPublishIntentV1,
	type PublicationHistoryEntryV2,
	type PublicationIndexFileV1,
	type PublicationIndexFileV2,
	type PublicationIndexRecordV1,
	type PublicationIndexRecordV2,
	type VerifiedLiveEvidenceV2,
} from '../src/contracts/publication-index';
import type { ReleaseBeaconFetchOutcome } from '../src/contracts/release-beacon-transport-core';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
	type PluginDataLoadResult,
	type PluginSettingsEnvelopeV4,
} from '../src/contracts/site-profile';
import { ConfirmationSessionRegistry } from '../src/contracts/v422-security';
import {
	asContentSha256,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	bytesToBase64,
	gitBlobSha1Text,
	type IsoUtcTimestamp,
	type PosixRelativePath,
} from '../src/domain/v422-types';

const VALID_PAT = 'github_pat_synthetic_history_token_123456';
const T0 = asIsoUtcTimestamp('2026-12-25T09:00:00.000Z');
const T1 = asIsoUtcTimestamp('2026-12-25T09:05:00.000Z');
const T2 = asIsoUtcTimestamp('2026-12-25T09:10:00.000Z');
const T_EARLIER = asIsoUtcTimestamp('2026-12-25T08:50:00.000Z');
const SHA_BASE = asGitCommitSha1(sha1Hex('base'));
const SHA_A = asGitCommitSha1(sha1Hex('commit-a'));
const SHA_B = asGitCommitSha1(sha1Hex('commit-b'));
const SHA_PR = asGitCommitSha1(sha1Hex('pr-head'));
const SHA_MERGED = asGitCommitSha1(sha1Hex('merged'));
const SHA_TARGET_ADV = asGitCommitSha1(sha1Hex('target-adv'));
const TREE_A = asGitCommitSha1(sha1Hex('tree-a'));
const TREE_B = asGitCommitSha1(sha1Hex('tree-b'));
const BLOB_OLD = asGitBlobSha1(sha1Hex('blob-old'));
const BLOB_SUBMITTED = asGitBlobSha1(sha1Hex('blob-submitted'));
const BLOB_MERGED = asGitBlobSha1(sha1Hex('blob-merged'));
const BLOB_DRIFT = asGitBlobSha1(sha1Hex('blob-drift'));
const SNAP_A = asContentSha256('a'.repeat(64));

function sha1Hex(label: string): string {
	return createHash('sha1').update(label).digest('hex');
}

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

const yamlCodec: YamlCodecPort = {
	parse: (yamlText: string) => yaml.load(yamlText),
	stringify: (value: unknown) => yaml.dump(value, { lineWidth: -1, noRefs: true }),
};

const passthroughRotator: ImageRotatorPort = {
	rotateUpright: async (bytes) => bytes,
};

function makeDvConfig(overrides: Partial<DeploymentVerificationConfigV1> = {}): DeploymentVerificationConfigV1 {
	return {
		enabled: true,
		provider: 'github-pages',
		siteOriginUrl: 'https://horace.github.io',
		githubEnvironment: DEFAULT_GITHUB_PAGES_ENVIRONMENT,
		beaconRelativePath: '__baukasten/release.json',
		...overrides,
	};
}

function makeProfile(overrides: Partial<AstroSiteProfileV1> = {}): AstroSiteProfileV1 {
	const candidate: Record<string, unknown> = {
		...DEFAULT_ASTRO_SITE_PROFILE,
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		publishMode: 'direct',
		siteBase: '/press',
		...overrides,
	};
	if (Object.prototype.hasOwnProperty.call(overrides, 'deploymentVerification') && overrides.deploymentVerification === undefined) {
		delete candidate.deploymentVerification;
	}
	const parsed = parseAstroSiteProfileV1(candidate);
	if (!parsed.ok) {
		throw new Error(parsed.error);
	}
	return parsed.value;
}

function makeV1Record(overrides: Partial<PublicationIndexRecordV1> = {}): PublicationIndexRecordV1 {
	return {
		localPath: asPosixRelativePath('Notes/Post.md'),
		profileId: 'default-astro',
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		lastMergedBlobSha: BLOB_OLD,
		lastSubmittedBlobSha: BLOB_OLD,
		lastCommitSha: SHA_A,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
		...overrides,
	};
}

function makeV2Record(overrides: Partial<PublicationIndexRecordV2> = {}): PublicationIndexRecordV2 {
	return {
		...makeV1Record(),
		lastVerifiedLive: null,
		history: [],
		...overrides,
	};
}

function makePendingIntent(overrides: Partial<PendingPublishIntentV1> = {}): PendingPublishIntentV1 {
	return {
		intentId: 'intent-pending-1',
		publishMode: 'pr',
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		expectedBlobSha: BLOB_SUBMITTED,
		snapshotHash: SNAP_A,
		prBranch: 'baukasten/post',
		startedAt: T0,
		baseCommitSha: SHA_BASE,
		...overrides,
	};
}

function makeVerifiedEvidence(overrides: Partial<VerifiedLiveEvidenceV2> = {}): VerifiedLiveEvidenceV2 {
	return {
		commitSha: SHA_A,
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		environment: 'github-pages',
		siteOriginUrl: 'https://horace.github.io',
		siteBase: '/press',
		beaconRelativePath: '__baukasten/release.json',
		environmentUrl: 'https://horace.github.io/press/',
		beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
		beaconSchemaVersion: 1,
		verifiedAt: T0,
		treeShaVerified: false,
		...overrides,
	};
}

function makeHistoryEntry(overrides: Partial<PublicationHistoryEntryV2> = {}): PublicationHistoryEntryV2 {
	return {
		entryId: 'entry-1',
		kind: 'committed-direct',
		source: 'publish',
		recordedAt: T0,
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		commitSha: SHA_A,
		blobSha: BLOB_OLD,
		snapshotHash: SNAP_A,
		prNumber: null,
		prBranch: null,
		intentId: 'intent-1',
		...overrides,
	};
}

class MemoryVault implements VaultSourcePort {
	public readonly notes = new Map<string, string>();
	public readonly assets = new Map<string, Uint8Array>();

	public getConfigDir(): string {
		return `.${'obsidian'}`;
	}

	public findUnsavedViews(): readonly string[] {
		return [];
	}

	public async readNote(sourcePath: PosixRelativePath): Promise<string | null> {
		return this.notes.get(sourcePath) ?? null;
	}

	public async readAssetBytes(vaultPath: PosixRelativePath): Promise<Uint8Array | null> {
		return this.assets.get(vaultPath) ?? null;
	}

	public async exists(vaultPath: PosixRelativePath): Promise<boolean> {
		return this.notes.has(vaultPath) || this.assets.has(vaultPath);
	}

	public resolveLinkTarget(): PosixRelativePath | null {
		return null;
	}
}

class MemoryProfileStore implements SiteProfileStorePort {
	public envelope: PluginSettingsEnvelopeV4;

	public constructor(profile: AstroSiteProfileV1 | null) {
		this.envelope = {
			schemaVersion: 4,
			profiles: profile ? [profile] : [],
			activeProfileId: profile?.profileId ?? null,
		};
	}

	public async loadEnvelope(): Promise<PluginDataLoadResult> {
		return { kind: 'v4', envelope: this.envelope };
	}

	public async saveEnvelope(envelope: PluginSettingsEnvelopeV4): Promise<void> {
		this.envelope = envelope;
	}
}

class MemorySecretStore implements SecretCredentialPort {
	public readonly tokens = new Map<string, string>();

	public async getGitHubPat(profileId: string): Promise<string | null> {
		return this.tokens.get(profileId) ?? null;
	}

	public async setGitHubPat(profileId: string, token: string): Promise<void> {
		this.tokens.set(profileId, token);
	}

	public async clearGitHubPat(profileId: string): Promise<void> {
		this.tokens.delete(profileId);
	}
}

class MemoryIndexStorage implements IndexStoragePort {
	public primaryRaw: string | null = null;
	public backupRaw: string | null = null;
	public primaryWriteCount = 0;
	public backupWriteCount = 0;
	public primaryWriteError: (() => Error) | null = null;
	public backupWriteHook: ((content: string) => void) | null = null;
	public primaryWriteHook: ((content: string) => void) | null = null;

	public async readPrimary(): Promise<string | null> {
		return this.primaryRaw;
	}

	public async readBackup(): Promise<string | null> {
		return this.backupRaw;
	}

	public async writeBackup(content: string): Promise<void> {
		this.backupWriteCount += 1;
		this.backupRaw = content;
		this.backupWriteHook?.(content);
	}

	public async writePrimary(content: string): Promise<void> {
		if (this.primaryWriteError) {
			throw this.primaryWriteError();
		}
		this.primaryWriteCount += 1;
		this.primaryRaw = content;
		this.primaryWriteHook?.(content);
	}
}

function makeCoordinatorHarness(options: {
	profile: AstroSiteProfileV1;
	storage?: MemoryIndexStorage;
	record?: PublicationIndexRecordV2 | null;
	rawPrimary?: string | null;
	rawBackup?: string | null;
	noteText?: string;
	clockIso?: () => IsoUtcTimestamp;
	uuidFactory?: () => string;
	httpHandler?: (req: HttpRequestOptions) => Promise<HttpResponseData> | HttpResponseData;
	beaconHandler?: ReleaseBeaconTransportPort['fetchBeacon'];
}) {
	let currentIso: IsoUtcTimestamp = T0;
	const clock: ClockPort = {
		nowIso: () => (options.clockIso ? options.clockIso() : currentIso),
		nowMs: () => Date.parse(options.clockIso ? options.clockIso() : currentIso),
	};
	const vault = new MemoryVault();
	const notePath = asPosixRelativePath('Notes/Post.md');
	vault.notes.set(notePath, options.noteText ?? '---\ntitle: Post\n---\n\nHello world.\n');

	const profileStore = new MemoryProfileStore(options.profile);
	const secretStore = new MemorySecretStore();
	secretStore.tokens.set(options.profile.profileId, VALID_PAT);
	const siteProfileService = new SiteProfileService(profileStore, secretStore);

	const storage = options.storage ?? new MemoryIndexStorage();
	if (options.rawPrimary !== undefined) {
		storage.primaryRaw = options.rawPrimary;
	} else if (options.record !== undefined && options.storage === undefined) {
		const indexFile: PublicationIndexFileV2 = options.record
			? {
				schemaVersion: 2,
				records: {
					[indexRecordKey(options.record.localPath, options.record.profileId)]: options.record,
				},
			}
			: createEmptyPublicationIndexFile();
		storage.primaryRaw = JSON.stringify(indexFile);
	}
	if (options.rawBackup !== undefined) {
		storage.backupRaw = options.rawBackup;
	}

	const indexService = new PublicationIndexService(storage, {
		sleep: async () => undefined,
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
	const beaconTransport: ReleaseBeaconTransportPort = {
		fetchBeacon: async (input) => {
			if (!options.beaconHandler) {
				throw new Error('Unexpected beacon fetch');
			}
			return options.beaconHandler(input);
		},
	};
	const coordinator = new PublishWorkflowCoordinator({
		vault,
		siteProfileService,
		indexService,
		contentPipeline: new ContentPipeline(vault, yamlCodec, clock),
		mediaPipeline: new MediaPipeline(passthroughRotator),
		gitProvider,
		gitObserver: gitProvider,
		beaconTransport,
		secretStore,
		confirmationRegistry: registry,
		clock,
		uuidFactory: options.uuidFactory,
	});

	return {
		coordinator,
		notePath,
		vault,
		profileStore,
		secretStore,
		storage,
		transport,
		indexService,
		gitProvider,
		registry,
		setClock: (iso: IsoUtcTimestamp) => {
			currentIso = iso;
		},
	};
}

// --- T-HIST-01..08 ---

test('T-HIST-01 & T-HIST-02: bounded 20-entry newest-first pruning, duplicate entryId rejection, and closed cross-field invariants', () => {
	let history: readonly PublicationHistoryEntryV2[] = [];
	for (let i = 1; i <= 25; i += 1) {
		history = appendHistoryEntry(history, makeHistoryEntry({ entryId: `e-${i}`, recordedAt: T0 }));
	}
	assert.equal(history.length, MAX_HISTORY_ENTRIES);
	assert.equal(history[0]?.entryId, 'e-25');
	assert.equal(history[19]?.entryId, 'e-6');
	assert.throws(() => appendHistoryEntry(history, makeHistoryEntry({ entryId: 'e-25' })), /Duplicate history entryId/);

	// Valid variants for all 8 kinds.
	const validEntries: readonly PublicationHistoryEntryV2[] = [
		makeHistoryEntry({ entryId: 'v1', kind: 'committed-direct', source: 'publish' }),
		makeHistoryEntry({ entryId: 'v2', kind: 'pr-opened', source: 'publish', prNumber: 1, prBranch: 'baukasten/post' }),
		makeHistoryEntry({ entryId: 'v3', kind: 'pr-updated', source: 'auto-reconcile', prNumber: 1, prBranch: 'baukasten/post' }),
		makeHistoryEntry({ entryId: 'v4', kind: 'pr-merged', source: 'sync-check', prNumber: 1, prBranch: null, postMergeDrift: true, submittedMismatch: false }),
		makeHistoryEntry({ entryId: 'v5', kind: 'pr-closed', source: 'auto-reconcile', prNumber: 1, prBranch: 'baukasten/post', blobSha: null }),
		makeHistoryEntry({
			entryId: 'v6',
			kind: 'verified-live',
			source: 'live-verify',
			prNumber: null,
			prBranch: null,
			intentId: null,
			environment: 'github-pages',
			treeShaVerified: true,
			releaseId: 'rel-1.0',
		}),
		makeHistoryEntry({
			entryId: 'v7',
			kind: 'reconciled-not-landed',
			source: 'manual-not-landed',
			commitSha: null,
			blobSha: null,
			intentId: 'intent-abc',
		}),
		makeHistoryEntry({
			entryId: 'v8',
			kind: 'manual-relink',
			source: 'manual-relink',
			prNumber: null,
			prBranch: null,
			intentId: null,
		}),
	];
	for (const entry of validEntries) {
		assert.equal(parsePublicationHistoryEntryV2(entry).ok, true, entry.entryId);
	}

	// Cross-field / closed-schema rejections.
	const invalidEntries: readonly [string, unknown][] = [
		['unknown-key', { ...makeHistoryEntry(), extra: 'nope' }],
		['pr-closed-with-blob', makeHistoryEntry({ kind: 'pr-closed', prNumber: 2, blobSha: BLOB_OLD })],
		['verified-live-wrong-source', makeHistoryEntry({ kind: 'verified-live', source: 'publish', environment: 'github-pages', treeShaVerified: false })],
		['verified-live-missing-env', makeHistoryEntry({ kind: 'verified-live', source: 'live-verify', treeShaVerified: false })],
		['verified-live-missing-tree-flag', makeHistoryEntry({ kind: 'verified-live', source: 'live-verify', environment: 'github-pages' })],
		['verified-live-with-pr', makeHistoryEntry({ kind: 'verified-live', source: 'live-verify', prNumber: 1, environment: 'github-pages', treeShaVerified: false })],
		['releaseId-on-direct', makeHistoryEntry({ releaseId: 'rel-1' })],
		['environment-on-direct', makeHistoryEntry({ environment: 'github-pages' })],
		['treeShaVerified-on-direct', makeHistoryEntry({ treeShaVerified: true })],
		['postMergeDrift-on-direct', makeHistoryEntry({ postMergeDrift: false })],
		['submittedMismatch-on-pr-closed', makeHistoryEntry({ kind: 'pr-closed', prNumber: 1, blobSha: null, submittedMismatch: true })],
		['not-landed-with-commit', makeHistoryEntry({ kind: 'reconciled-not-landed', source: 'auto-reconcile', commitSha: SHA_A, blobSha: null, intentId: 'intent-1' })],
		['not-landed-null-intent', makeHistoryEntry({ kind: 'reconciled-not-landed', source: 'auto-reconcile', commitSha: null, blobSha: null, intentId: null })],
		['not-landed-wrong-source', makeHistoryEntry({ kind: 'reconciled-not-landed', source: 'publish', commitSha: null, blobSha: null, intentId: 'intent-1' })],
		['manual-relink-with-pr', makeHistoryEntry({ kind: 'manual-relink', source: 'manual-relink', prNumber: 3, prBranch: null, intentId: null })],
		['manual-relink-with-intent', makeHistoryEntry({ kind: 'manual-relink', source: 'manual-relink', intentId: 'intent-1' })],
		['committed-direct-with-pr', makeHistoryEntry({ kind: 'committed-direct', prNumber: 4 })],
		['pr-opened-missing-branch', makeHistoryEntry({ kind: 'pr-opened', prNumber: 5, prBranch: null })],
		['intent-bp-nonce', makeHistoryEntry({ intentId: 'bp_nonce_abc' })],
		['intent-pat-prefix', makeHistoryEntry({ intentId: 'github_pat_secret' })],
		['intent-ghp-prefix', makeHistoryEntry({ intentId: 'ghp_secret' })],
		['intent-url', makeHistoryEntry({ intentId: 'https://evil.example/x' })],
		['intent-whitespace', makeHistoryEntry({ intentId: 'bad intent' })],
	];
	for (const [label, candidate] of invalidEntries) {
		assert.equal(parsePublicationHistoryEntryV2(candidate).ok, false, label);
	}

	// Reject >20 entries and duplicate entryId in file parser.
	const key = indexRecordKey(asPosixRelativePath('Notes/Post.md'), 'default-astro');
	const over20 = Array.from({ length: 21 }, (_, idx) => makeHistoryEntry({ entryId: `ov-${idx}` }));
	assert.equal(parsePublicationIndexFileV2({ schemaVersion: 2, records: { [key]: makeV2Record({ history: over20 }) } }).ok, false);
	const dupIds = [makeHistoryEntry({ entryId: 'dup-1' }), makeHistoryEntry({ entryId: 'dup-1' })];
	assert.equal(parsePublicationIndexFileV2({ schemaVersion: 2, records: { [key]: makeV2Record({ history: dupIds }) } }).ok, false);
});

test('T-HIST-03: transient pre-ref publish failures do not append or evict history entries', async () => {
	const existingHistory = Array.from({ length: MAX_HISTORY_ENTRIES }, (_, i) =>
		makeHistoryEntry({ entryId: `seed-${i}` }),
	);
	const record = makeV2Record({
		lastMergedBlobSha: await gitBlobSha1Text('---\ntitle: Post\n---\n\nOld.\n'),
		lastSubmittedBlobSha: await gitBlobSha1Text('---\ntitle: Post\n---\n\nOld.\n'),
		lastCommitSha: SHA_BASE,
		history: existingHistory,
	});
	const harness = makeCoordinatorHarness({
		profile: makeProfile({ publishMode: 'direct' }),
		record,
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: SHA_BASE } });
			if (req.url.endsWith(`/git/commits/${SHA_BASE}`)) return makeResponse(200, { sha: SHA_BASE, tree: { sha: TREE_A } });
			if (req.url.includes('/contents/src/content/blog/post.md')) {
				return makeResponse(200, {
					type: 'file',
					path: 'src/content/blog/post.md',
					sha: record.lastMergedBlobSha,
					content: bytesToBase64(new TextEncoder().encode('---\ntitle: Post\n---\n\nOld.\n')),
				});
			}
			if (req.url.includes('/git/trees/')) return makeResponse(200, { tree: [] });
			if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
				return makeResponse(503, { message: 'Temporary outage' });
			}
			throw new Error(`Unexpected: ${req.method} ${req.url}`);
		},
	});
	await harness.coordinator.prepareCurrentNote(harness.notePath);
	const conf = await harness.coordinator.requestConfirmation();
	const failed = await harness.coordinator.executeConfirmedPublish(conf.session.sessionId);
	assert.equal(failed.kind, 'error');
	const after = await harness.indexService.getRecord(harness.notePath, 'default-astro');
	assert.equal(after?.history.length, MAX_HISTORY_ENTRIES);
	assert.equal(after?.history[0]?.entryId, 'seed-0');
});

test('T-HIST-04..08: toVerifiedLiveEvidence, restart hydration, ADR-0003 staleness/dedupe, and preservation across relink/WAL/rename', async () => {
	const profile = makeProfile({ deploymentVerification: makeDvConfig() });
	const record = makeV2Record({ lastCommitSha: SHA_A });

	const goodLive: LiveVerificationResult = {
		status: 'verified-live',
		reasonCode: 'VERIFIED',
		targetRepo: profile.targetRepo,
		expectedCommitSha: SHA_A,
		environment: 'github-pages',
		environmentUrl: 'https://horace.github.io/press/',
		beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
		beaconSchemaVersion: 1,
		observedCommitSha: SHA_A,
		observedTreeSha: TREE_A,
		treeShaVerified: true,
		observedReleaseId: 'rel-42',
		verifiedAt: T0,
	};
	assert.ok(toVerifiedLiveEvidence(goodLive, record, profile));
	assert.equal(toVerifiedLiveEvidence({ ...goodLive, status: 'pending-deployment' }, record, profile), null);
	assert.equal(toVerifiedLiveEvidence({ ...goodLive, observedCommitSha: SHA_B }, record, profile), null);
	assert.equal(toVerifiedLiveEvidence({ ...goodLive, beaconUrl: 'https://horace.github.io/press/other.json' }, record, profile), null);
	assert.equal(toVerifiedLiveEvidence({ ...goodLive, environmentUrl: 'http://horace.github.io/press/' }, record, profile), null);
	assert.equal(toVerifiedLiveEvidence({ ...goodLive, observedTreeSha: undefined, treeShaVerified: true }, record, profile), null);
	assert.equal(toVerifiedLiveEvidence(goodLive, makeV2Record({ lastPrNumber: 2, prBranch: 'baukasten/post', prHeadSha: SHA_A }), profile), null);

	// Restart durability + ADR-0003 dedupe preserving original verifiedAt + silent in-place patch (no workflow emit).
	let currentBeacon: ReleaseBeaconFetchOutcome = {
		ok: true,
		beacon: { schemaVersion: 1, commitSha: SHA_A, treeSha: TREE_A, releaseId: 'rel-1' },
		beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
		httpStatus: 200,
	};
	const sharedStorage = new MemoryIndexStorage();
	const harness = makeCoordinatorHarness({
		profile,
		storage: sharedStorage,
		rawPrimary: JSON.stringify({
			schemaVersion: 2,
			records: { [indexRecordKey(record.localPath, record.profileId)]: record },
		}),
		httpHandler: (req) => {
			if (req.url.includes('/deployments?')) return makeResponse(200, [{ id: 10, sha: SHA_A, environment: 'github-pages', created_at: T0 }]);
			if (req.url.includes('/statuses')) return makeResponse(200, [{ id: 20, state: 'success', environment_url: 'https://horace.github.io/press/', created_at: T0 }]);
			if (req.url.includes(`/git/commits/${SHA_A}`)) return makeResponse(200, { sha: SHA_A, tree: { sha: TREE_A } });
			throw new Error(`Unexpected: ${req.url}`);
		},
		beaconHandler: async () => currentBeacon,
	});

	await harness.coordinator.selectNote(harness.notePath);
	let workflowEmits = 0;
	let observationEmits = 0;
	harness.coordinator.subscribe(() => {
		workflowEmits += 1;
	});
	harness.coordinator.subscribeObservation(() => {
		observationEmits += 1;
	});

	const firstSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(firstSnap.verifiedSource, 'persisted');
	assert.equal(firstSnap.persistenceStatus, 'persisted');
	assert.equal(firstSnap.lastVerifiedLive?.verifiedAt, T0);
	assert.equal(workflowEmits, 0);
	assert.ok(observationEmits > 0);
	assert.equal(sharedStorage.primaryWriteCount, 1);

	// Re-verify later with identical tuple -> deduped, preserves T0, 0 extra disk writes, 1 history entry.
	harness.setClock(T1);
	const dedupSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(dedupSnap.lastVerifiedLive?.verifiedAt, T0);
	assert.equal(sharedStorage.primaryWriteCount, 1);
	assert.equal((await harness.indexService.getRecord(harness.notePath, 'default-astro'))?.history.length, 1);

	// Changing observedReleaseId DOES append a second history entry & updates lastVerifiedLive.
	currentBeacon = {
		ok: true,
		beacon: { schemaVersion: 1, commitSha: SHA_A, treeSha: TREE_A, releaseId: 'rel-2' },
		beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
		httpStatus: 200,
	};
	const updatedSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(updatedSnap.lastVerifiedLive?.observedReleaseId, 'rel-2');
	assert.equal(sharedStorage.primaryWriteCount, 2);
	assert.equal((await harness.indexService.getRecord(harness.notePath, 'default-astro'))?.history.length, 2);

	// Fresh coordinator & indexService hydrate durable lastVerifiedLive with 0 network calls!
	const restartHarness = makeCoordinatorHarness({
		profile,
		storage: sharedStorage,
		noteText: '---\ntitle: Post\n---\n\nLocally edited note!\n',
	});
	const hydratedState = await restartHarness.coordinator.selectNote(restartHarness.notePath);
	assert.equal(hydratedState.context.sourceChangedFromBaseline, true);
	const hydratedObs = restartHarness.coordinator.getDeploymentObservation();
	assert.equal(hydratedObs.verifiedSource, 'persisted');
	assert.equal(hydratedObs.isVerifiedLiveFresh, true); // Independent of sourceChangedFromBaseline!
	assert.equal(hydratedObs.lastVerifiedLive?.observedReleaseId, 'rel-2');
	assert.equal(restartHarness.transport.calls.length, 0);

	// T-HIST-06: staleness across every drift dimension.
	assert.ok(hydratedObs.lastVerifiedLive);
	const ev = hydratedObs.lastVerifiedLive;
	assert.equal(isSameVerifiedLiveEvidenceTuple(ev, { ...ev, verifiedAt: T2, deploymentId: 999 }), true);
	assert.equal(isSameVerifiedLiveEvidenceTuple(ev, { ...ev, observedReleaseId: 'rel-3' }), false);
	assert.equal(isVerifiedLiveFresh(ev, record, profile), true);
	assert.equal(isVerifiedLiveFresh(ev, { ...record, lastCommitSha: SHA_B }, profile), false);
	assert.equal(isVerifiedLiveFresh(ev, { ...record, targetRepo: 'other/repo' }, profile), false);
	assert.equal(isVerifiedLiveFresh(ev, { ...record, targetBranch: 'dev' }, profile), false);
	assert.equal(isVerifiedLiveFresh(ev, { ...record, remotePath: asPosixRelativePath('src/content/blog/other.md') }, profile), false);
	assert.equal(isVerifiedLiveFresh(ev, record, makeProfile({ siteBase: '/other', deploymentVerification: makeDvConfig() })), false);
	assert.equal(isVerifiedLiveFresh(ev, record, makeProfile({ targetRepo: 'other/repo', deploymentVerification: makeDvConfig() })), false);
	assert.equal(isVerifiedLiveFresh(ev, record, makeProfile({ targetBranch: 'dev', deploymentVerification: makeDvConfig() })), false);
	assert.equal(isVerifiedLiveFresh(ev, record, makeProfile({ deploymentVerification: makeDvConfig({ siteOriginUrl: 'https://other.example.com' }) })), false);
	assert.equal(isVerifiedLiveFresh(ev, record, makeProfile({ deploymentVerification: makeDvConfig({ githubEnvironment: 'staging' }) })), false);
	assert.equal(isVerifiedLiveFresh(ev, record, makeProfile({ deploymentVerification: makeDvConfig({ beaconRelativePath: 'baukasten/release.json' }) })), false);
	assert.equal(isVerifiedLiveFresh(ev, record, makeProfile({ deploymentVerification: makeDvConfig({ enabled: false, siteOriginUrl: '' }) })), false);
	assert.equal(isVerifiedLiveFresh(ev, { ...record, lastPrNumber: 5, prBranch: 'baukasten/post', prHeadSha: SHA_A }, profile), false);

	// T-HIST-08: preserve lastVerifiedLive & history across setPendingPublish, clearPendingPublish, manualRelink, rekeyOnRename.
	const curRec = (await restartHarness.indexService.getRecord(restartHarness.notePath, 'default-astro'))!;
	await restartHarness.indexService.setPendingPublish(restartHarness.notePath, 'default-astro', curRec, makePendingIntent());
	const withPending = (await restartHarness.indexService.getRecord(restartHarness.notePath, 'default-astro'))!;
	assert.equal(withPending.lastVerifiedLive?.observedReleaseId, 'rel-2');
	assert.equal(withPending.history.length, 2);

	const cleared = await restartHarness.indexService.clearPendingPublish(restartHarness.notePath, 'default-astro');
	assert.equal(cleared?.lastVerifiedLive?.observedReleaseId, 'rel-2');
	assert.equal(cleared?.history.length, 2);

	const relinked = await restartHarness.indexService.manualRelink({
		localPath: restartHarness.notePath,
		remotePath: asPosixRelativePath('src/content/blog/relinked.md'),
		profile,
	});
	assert.equal(relinked.lastVerifiedLive?.observedReleaseId, 'rel-2');
	assert.equal(relinked.history.length, 3);
	assert.equal(relinked.history[0]?.kind, 'manual-relink');
	assert.equal(relinked.history[0]?.source, 'manual-relink');

	const renamedPath = asPosixRelativePath('Notes/Post Renamed.md');
	assert.equal(await restartHarness.indexService.rekeyOnRename(restartHarness.notePath, renamedPath), true);
	const moved = await restartHarness.indexService.getRecord(renamedPath, 'default-astro');
	assert.equal(moved?.lastVerifiedLive?.observedReleaseId, 'rel-2');
	assert.equal(moved?.history.length, 3);
});

// --- T-MIG-01..08 ---

test('T-MIG-01..08: lazy v1->v2 migration, raw v1 backup, future schema lock, dual recovery, corrupted URL rejection, and clock skew', async () => {
	const notePath = asPosixRelativePath('Notes/Post.md');
	const key = indexRecordKey(notePath, 'default-astro');
	const v1Index: PublicationIndexFileV1 = {
		schemaVersion: 1,
		records: {
			[key]: makeV1Record({
				optionalAnchorId: 'anchor-keep',
				pendingPublish: makePendingIntent({ intentId: 'intent-keep' }),
			}),
		},
	};
	const rawV1 = JSON.stringify(v1Index, null, 2);
	const storage = new MemoryIndexStorage();
	storage.primaryRaw = rawV1;
	const service = new PublicationIndexService(storage, { clock: { nowIso: () => T0, nowMs: () => Date.parse(T0) } });

	// T-MIG-01: read-only methods never write and fabricate zero history entries.
	const loaded = await service.loadWithStatus();
	assert.equal(loaded.migratedFromV1, true);
	assert.equal(loaded.recoveredFromBackup, false);
	assert.equal(storage.primaryWriteCount, 0);
	assert.equal(storage.backupWriteCount, 0);
	assert.equal(loaded.index.schemaVersion, 2);
	assert.equal(loaded.index.records[key]?.lastVerifiedLive, null);
	assert.deepEqual(loaded.index.records[key]?.history, []);
	assert.equal(loaded.index.records[key]?.optionalAnchorId, 'anchor-keep');
	assert.equal(loaded.index.records[key]?.pendingPublish?.intentId, 'intent-keep');
	await service.getRecord(notePath, 'default-astro');
	await service.buildPublishedSlugMap(makeProfile());
	assert.equal(storage.primaryWriteCount, 0);

	// T-MIG-02: first write preserves exact raw v1 bytes in .bak before writing v2 primary.
	await service.clearPendingPublish(notePath, 'default-astro');
	assert.equal(storage.backupRaw, rawV1);
	assert.equal(JSON.parse(storage.primaryRaw!).schemaVersion, 2);

	// T-MIG-03: native v2 load reports migratedFromV1: false.
	const nativeV2 = await service.loadWithStatus();
	assert.equal(nativeV2.migratedFromV1, false);
	assert.equal(nativeV2.recoveredFromBackup, false);

	// T-MIG-04: future schemaVersion: 3 (even with extra future root keys) locks writes without falling back to .bak!
	for (const futureRaw of [
		JSON.stringify({ schemaVersion: 3, records: {} }),
		JSON.stringify({ schemaVersion: 3, records: {}, futureField: true }),
	]) {
		const futureStorage = new MemoryIndexStorage();
		futureStorage.primaryRaw = futureRaw;
		futureStorage.backupRaw = rawV1;
		const futureService = new PublicationIndexService(futureStorage);
		await assert.rejects(() => futureService.loadWithStatus(), IndexCorruptedError);
		await assert.rejects(() => futureService.upsertRecord(makeV2Record()), IndexCorruptedError);
		assert.equal(futureStorage.primaryRaw, futureRaw);
		assert.equal(futureStorage.backupRaw, rawV1);
	}

	// T-MIG-05: corrupted v2 primary + valid v1 or v2 .bak recovers without clobbering .bak.
	for (const validBackup of [rawV1, JSON.stringify(migrateV1ToV2(v1Index))]) {
		const recoverStorage = new MemoryIndexStorage();
		recoverStorage.primaryRaw = '{broken-v2';
		recoverStorage.backupRaw = validBackup;
		const recoverService = new PublicationIndexService(recoverStorage);
		const rec = await recoverService.loadWithStatus();
		assert.equal(rec.recoveredFromBackup, true);
		await recoverService.clearPendingPublish(notePath, 'default-astro');
		assert.equal(recoverStorage.backupRaw, validBackup);
	}

	// T-MIG-06: corrupted VerifiedLiveEvidenceV2 URLs rejected on parse.
	const badEvidenceCases: readonly unknown[] = [
		{ ...makeVerifiedEvidence(), environmentUrl: 'http://horace.github.io/press/' },
		{ ...makeVerifiedEvidence(), environmentUrl: 'https://horace.github.io:8443/press/' },
		{ ...makeVerifiedEvidence(), environmentUrl: 'https://user:pass@horace.github.io/press/' },
		{ ...makeVerifiedEvidence(), environmentUrl: 'https://horace.github.io/press/?bp_nonce=123' },
		{ ...makeVerifiedEvidence(), environmentUrl: 'https://horace.github.io/press/#top' },
		{ ...makeVerifiedEvidence(), environmentUrl: 'https://evil.example/press/' },
		{ ...makeVerifiedEvidence(), environmentUrl: 'https://horace.github.io/other/' },
		{ ...makeVerifiedEvidence(), beaconUrl: 'https://horace.github.io/press/__baukasten/other.json' },
		{ ...makeVerifiedEvidence(), treeShaVerified: true },
		{ ...makeVerifiedEvidence(), observedTreeSha: TREE_A, treeShaVerified: false },
	];
	for (const bad of badEvidenceCases) {
		assert.equal(parseVerifiedLiveEvidenceV2(bad).ok, false);
	}

	// T-MIG-08: non-monotonic recordedAt timestamps (clock skew) load cleanly.
	const skewedFile: PublicationIndexFileV2 = {
		schemaVersion: 2,
		records: {
			[key]: makeV2Record({
				history: [
					makeHistoryEntry({ entryId: 'skew-1', recordedAt: T_EARLIER }),
					makeHistoryEntry({ entryId: 'skew-2', recordedAt: T2 }),
				],
			}),
		},
	};
	assert.equal(parsePublicationIndexFile(skewedFile).ok, true);
});

// --- Concurrency race tests & persistence failure fallback ---

test('Concurrency races & persistence failures: manualRelink/rekey/publish win over late verifyLiveDeployment; EBUSY/IndexCorruptedError fall back cleanly to session-only', async () => {
	const profile = makeProfile({ deploymentVerification: makeDvConfig() });
	const record = makeV2Record({ lastCommitSha: SHA_A });

	const runRace = async (mutateDuringVerify: (h: ReturnType<typeof makeCoordinatorHarness>) => Promise<void>) => {
		let signalStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			signalStarted = resolve;
		});
		let releaseDeploy!: (res: HttpResponseData) => void;
		const harness = makeCoordinatorHarness({
			profile,
			record,
			httpHandler: (req) => {
				if (req.url.includes('/deployments?')) {
					signalStarted();
					return new Promise<HttpResponseData>((resolve) => {
						releaseDeploy = resolve;
					});
				}
				if (req.url.includes('/statuses')) {
					return makeResponse(200, [{ id: 2, state: 'success', environment_url: 'https://horace.github.io/press/', created_at: T0 }]);
				}
				throw new Error(`Unexpected: ${req.url}`);
			},
			beaconHandler: async () => ({
				ok: true,
				beacon: { schemaVersion: 1, commitSha: SHA_A },
				beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
				httpStatus: 200,
			}),
		});
		await harness.coordinator.selectNote(harness.notePath);
		const inFlight = harness.coordinator.verifyLiveDeployment();
		await started;
		await mutateDuringVerify(harness);
		releaseDeploy(makeResponse(200, [{ id: 1, sha: SHA_A, environment: 'github-pages', created_at: T0 }]));
		await inFlight;
		return harness;
	};

	// Race 1: manualRelink changes remotePath while verifyLiveDeployment is in flight.
	const relinkRace = await runRace(async (h) => {
		await h.indexService.manualRelink({
			localPath: h.notePath,
			remotePath: asPosixRelativePath('src/content/blog/relinked-race.md'),
			profile,
		});
	});
	const afterRelink = await relinkRace.indexService.getRecord(relinkRace.notePath, 'default-astro');
	assert.equal(afterRelink?.remotePath, 'src/content/blog/relinked-race.md');
	assert.equal(afterRelink?.lastVerifiedLive, null);

	// Race 2: rekeyOnRename moves record while verifyLiveDeployment is in flight.
	const renamedPath = asPosixRelativePath('Notes/Moved.md');
	const renameRace = await runRace(async (h) => {
		await h.indexService.rekeyOnRename(h.notePath, renamedPath);
	});
	assert.equal(await renameRace.indexService.getRecord(renameRace.notePath, 'default-astro'), null);
	assert.equal((await renameRace.indexService.getRecord(renamedPath, 'default-astro'))?.lastVerifiedLive, null);

	// Race 3: pendingPublish written while verifyLiveDeployment is in flight.
	const pendingRace = await runRace(async (h) => {
		const cur = (await h.indexService.getRecord(h.notePath, 'default-astro'))!;
		await h.indexService.setPendingPublish(h.notePath, 'default-astro', cur, makePendingIntent({ intentId: 'race-wal' }));
	});
	const afterPending = await pendingRace.indexService.getRecord(pendingRace.notePath, 'default-astro');
	assert.equal(afterPending?.pendingPublish?.intentId, 'race-wal');
	assert.equal(afterPending?.lastVerifiedLive, null);

	// Persistence write errors (EBUSY and IndexCorruptedError) keep honest session-only result without losing active review state.
	for (const errFactory of [
		() => Object.assign(new Error('EBUSY locked'), { code: 'EBUSY' }),
		() => new IndexCorruptedError('bad primary', 'bad backup'),
	]) {
		const failStorage = new MemoryIndexStorage();
		failStorage.primaryRaw = JSON.stringify({
			schemaVersion: 2,
			records: { [indexRecordKey(record.localPath, record.profileId)]: record },
		});
		const failHarness = makeCoordinatorHarness({
			profile,
			storage: failStorage,
			httpHandler: (req) => {
				if (req.url.includes('/deployments?')) return makeResponse(200, [{ id: 1, sha: SHA_A, environment: 'github-pages', created_at: T0 }]);
				if (req.url.includes('/statuses')) return makeResponse(200, [{ id: 2, state: 'success', environment_url: 'https://horace.github.io/press/', created_at: T0 }]);
				throw new Error(`Unexpected: ${req.url}`);
			},
			beaconHandler: async () => ({
				ok: true,
				beacon: { schemaVersion: 1, commitSha: SHA_A },
				beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
				httpStatus: 200,
			}),
		});
		await failHarness.coordinator.selectNote(failHarness.notePath);
		failStorage.primaryWriteError = errFactory;
		const snap = await failHarness.coordinator.verifyLiveDeployment();
		assert.equal(snap.live.result?.status, 'verified-live');
		assert.equal(snap.verifiedSource, 'session-only');
		assert.equal(snap.persistenceStatus, 'failed');
		assert.ok(snap.persistenceWarning && snap.persistenceWarning.length > 0);
		assert.equal(snap.lastVerifiedInSession?.commitSha, SHA_A);
		assert.equal(failHarness.coordinator.getState().kind, 'idle');
	}
});

// --- T-REC-01..08 ---

test('T-REC-01..08: squash/rebase merge, closed-PR cleanup, truncation, merged_at normalization, speculative merge_commit_sha, and openPrAdvisory', async () => {
	const remotePath = asPosixRelativePath('src/content/blog/post.md');
	const prProfile = makeProfile({ publishMode: 'pr' });
	const directProfile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);

	// T-REC-01: squash merge with submittedMismatch + postMergeDrift + MERGE_COMMIT_UNREACHABLE.
	const mainBlob = BLOB_DRIFT;
	let mergeCommitOk = true;
	const squashTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: SHA_TARGET_ADV } });
		if (req.url.endsWith(`/git/commits/${SHA_TARGET_ADV}`)) return makeResponse(200, { sha: SHA_TARGET_ADV, tree: { sha: TREE_A } });
		if (req.url.includes(`/contents/${remotePath}?ref=${SHA_TARGET_ADV}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: mainBlob, content: bytesToBase64(new TextEncoder().encode('# Drift')) });
		}
		if (req.url.endsWith('/pulls/42')) {
			return makeResponse(200, {
				number: 42,
				state: 'closed',
				merged: true,
				merged_at: '2026-12-25T10:15:00Z',
				merge_commit_sha: SHA_MERGED,
				head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: SHA_BASE },
			});
		}
		if (req.url.includes(`/contents/${remotePath}?ref=${SHA_MERGED}`)) {
			return mergeCommitOk
				? makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_MERGED, content: bytesToBase64(new TextEncoder().encode('# Merged')) })
				: makeResponse(404, { message: 'No commit found' });
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	const prRecord = makeV2Record({
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: BLOB_SUBMITTED,
		lastCommitSha: SHA_PR,
		lastPrNumber: 42,
		prBranch: 'baukasten/post',
		prHeadSha: SHA_PR,
	});
	const squashRes = await new GitHubProvider(squashTransport, { nowIso: () => T0, nowMs: () => Date.parse(T0) }, registry)
		.checkRemoteSyncStatus(prProfile, VALID_PAT, remotePath, prRecord);
	assert.equal(squashRes.kind, 'conflict');
	if (squashRes.kind === 'conflict' && squashRes.recoveredBaseline?.kind === 'pr-merged') {
		assert.equal(squashRes.recoveredBaseline.submittedMismatch, true);
		assert.equal(squashRes.recoveredBaseline.postMergeDrift, true);
		assert.equal(squashRes.recoveredBaseline.updatedRecord.updatedAt, '2026-12-25T10:15:00.000Z'); // T-REC-08 normalized!
		assert.ok(squashRes.recoveredBaseline.advisoryMessage.includes('differed'));
	}
	mergeCommitOk = false;
	const unreachableRes = await new GitHubProvider(squashTransport, { nowIso: () => T0, nowMs: () => Date.parse(T0) }, registry)
		.checkRemoteSyncStatus(prProfile, VALID_PAT, remotePath, prRecord);
	assert.equal(unreachableRes.kind, 'conflict');
	if (unreachableRes.kind === 'conflict') {
		assert.equal(unreachableRes.conflictReason, 'MERGE_COMMIT_UNREACHABLE');
	}

	// T-REC-03 + T-REC-08: closed-unmerged ignores speculative merge_commit_sha, clears abandoned lastCommitSha, prevents slug-map leak.
	const closedTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: SHA_BASE } });
		if (req.url.endsWith(`/git/commits/${SHA_BASE}`)) return makeResponse(200, { sha: SHA_BASE, tree: { sha: TREE_A } });
		if (req.url.includes(`/contents/${remotePath}?ref=${SHA_BASE}`)) return makeResponse(404, { message: 'Not Found' });
		if (req.url.includes('/git/trees/')) return makeResponse(200, { tree: [] });
		if (req.url.endsWith('/pulls/42')) {
			return makeResponse(200, {
				number: 42,
				state: 'closed',
				merged: false,
				merge_commit_sha: SHA_MERGED, // Speculative! MUST be ignored!
				head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: SHA_BASE },
			});
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	const closedRes = await new GitHubProvider(closedTransport, { nowIso: () => T0, nowMs: () => Date.parse(T0) }, registry)
		.checkRemoteSyncStatus(prProfile, VALID_PAT, remotePath, prRecord);
	assert.equal(closedRes.kind, 'ready-pr');
	if (closedRes.kind === 'ready-pr' && closedRes.recoveredBaseline?.kind === 'pr-closed') {
		assert.equal(closedRes.recoveredBaseline.updatedRecord.lastCommitSha, null);
		assert.equal(closedRes.recoveredBaseline.updatedRecord.lastPrNumber, null);
		const slugStorage = new MemoryIndexStorage();
		const slugService = new PublicationIndexService(slugStorage);
		await slugService.upsertRecord(closedRes.recoveredBaseline.updatedRecord);
		const slugMap = await slugService.buildPublishedSlugMap(prProfile);
		assert.equal(slugMap.size, 0);
	}

	// Gap 5: direct mode with existing open PR attaches openPrAdvisory.
	const openPrDirectTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: SHA_BASE } });
		if (req.url.endsWith(`/git/commits/${SHA_BASE}`)) return makeResponse(200, { sha: SHA_BASE, tree: { sha: TREE_A } });
		if (req.url.includes(`/contents/${remotePath}?ref=${SHA_BASE}`)) return makeResponse(404, { message: 'Not Found' });
		if (req.url.endsWith('/pulls/42')) {
			return makeResponse(200, {
				number: 42,
				state: 'open',
				merged: false,
				head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: SHA_BASE },
			});
		}
		if (req.url.endsWith('/git/ref/heads/baukasten/post')) return makeResponse(200, { object: { sha: SHA_PR } });
		if (req.url.includes(`/contents/${remotePath}?ref=${SHA_PR}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_SUBMITTED, content: bytesToBase64(new TextEncoder().encode('# Draft')) });
		}
		if (req.url.includes('/git/trees/')) return makeResponse(200, { tree: [] });
		throw new Error(`Unexpected: ${req.url}`);
	});
	const directOpenPr = await new GitHubProvider(openPrDirectTransport, { nowIso: () => T0, nowMs: () => Date.parse(T0) }, registry)
		.checkRemoteSyncStatus(directProfile, VALID_PAT, remotePath, prRecord);
	assert.equal(directOpenPr.kind, 'ready-direct');
	if (directOpenPr.kind === 'ready-direct') {
		assert.match(directOpenPr.openPrAdvisory ?? '', /#42/);
	}

	// T-REC-04: reconcilePending returns pr-closed-unmerged -> non-success error state + clears abandoned lastCommitSha.
	const closedRecHarness = makeCoordinatorHarness({
		profile: prProfile,
		record: makeV2Record({
			lastMergedBlobSha: null,
			lastSubmittedBlobSha: BLOB_SUBMITTED,
			lastCommitSha: SHA_PR,
			lastPrNumber: 55,
			prBranch: 'baukasten/post',
			prHeadSha: SHA_PR,
			pendingPublish: makePendingIntent({ intentId: 'intent-closed-55' }),
		}),
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/baukasten/post')) return makeResponse(200, { object: { sha: SHA_PR } });
			if (req.url.endsWith('/git/ref/heads/baukasten/post-intent-c')) return makeResponse(404, { message: 'Not Found' });
			if (req.url.includes('/compare/')) {
				return makeResponse(200, {
					status: 'ahead',
					ahead_by: 1,
					commits: [{ sha: SHA_PR, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-closed-55' } }],
				});
			}
			if (req.url.endsWith('/pulls/55')) {
				return makeResponse(200, {
					number: 55,
					state: 'closed',
					merged: false,
					merge_commit_sha: SHA_MERGED,
					head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
					base: { ref: 'main', sha: SHA_BASE },
				});
			}
			if (req.url.includes('/pulls?head=')) return makeResponse(200, []);
			throw new Error(`Unexpected: ${req.url}`);
		},
	});
	await closedRecHarness.coordinator.selectNote(closedRecHarness.notePath);
	const closedRecState = await closedRecHarness.coordinator.reconcilePending();
	assert.equal(closedRecState.kind, 'error');
	assert.match(closedRecState.context.syncAdvisory ?? '', /#55/);
	const afterClosedRec = await closedRecHarness.indexService.getRecord(closedRecHarness.notePath, 'default-astro');
	assert.equal(afterClosedRec?.pendingPublish, undefined);
	assert.equal(afterClosedRec?.lastCommitSha, null);
	assert.equal(afterClosedRec?.lastPrNumber, null);
	assert.equal(afterClosedRec?.history[0]?.kind, 'pr-closed');
	assert.equal(afterClosedRec?.history[0]?.source, 'auto-reconcile');
	assert.equal(afterClosedRec?.history[0]?.blobSha, null);

	// T-REC-05: manualBindCommitSha rejects closed-unmerged PR.
	const bindClosedHarness = makeCoordinatorHarness({
		profile: prProfile,
		record: makeV2Record({
			lastMergedBlobSha: null,
			lastPrNumber: 55,
			prBranch: 'baukasten/post',
			prHeadSha: SHA_BASE,
			pendingPublish: makePendingIntent({ intentId: 'intent-bind-closed' }),
		}),
		httpHandler: (req) => {
			if (req.url.endsWith(`/commits/${SHA_PR}`)) return makeResponse(200, { sha: SHA_PR, html_url: `https://github.com/horace/astro-blog/commit/${SHA_PR}` });
			if (req.url.endsWith('/pulls/55')) {
				return makeResponse(200, {
					number: 55,
					state: 'closed',
					merged: false,
					head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
					base: { ref: 'main', sha: SHA_BASE },
				});
			}
			throw new Error(`Unexpected: ${req.url}`);
		},
	});
	await bindClosedHarness.coordinator.selectNote(bindClosedHarness.notePath);
	const bindClosedState = await bindClosedHarness.coordinator.manualBindCommitSha(SHA_PR);
	assert.equal(bindClosedState.kind, 'reconciliation-required');
	assert.equal((await bindClosedHarness.indexService.getRecord(bindClosedHarness.notePath, 'default-astro'))?.pendingPublish?.intentId, 'intent-bind-closed');

	// T-REC-06: manualConfirmNotLanded preserves prior lastPrNumber/prBranch/prHeadSha and appends reconciled-not-landed.
	const clearState = await bindClosedHarness.coordinator.manualConfirmNotLanded();
	assert.equal(clearState.kind, 'idle');
	const clearedRec = await bindClosedHarness.indexService.getRecord(bindClosedHarness.notePath, 'default-astro');
	assert.equal(clearedRec?.lastPrNumber, 55);
	assert.equal(clearedRec?.prBranch, 'baukasten/post');
	assert.equal(clearedRec?.history[0]?.kind, 'reconciled-not-landed');
	assert.equal(clearedRec?.history[0]?.source, 'manual-not-landed');

	// T-REC-07: truncated PR list (Link: rel="next") fails closed in reconcilePending & verifyCommitBySha.
	const truncatedPrTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/baukasten/post')) return makeResponse(200, { object: { sha: SHA_PR } });
		if (req.url.includes('/compare/')) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: SHA_PR, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-trunc' } }],
			});
		}
		if (req.url.endsWith(`/commits/${SHA_PR}`)) return makeResponse(200, { sha: SHA_PR, html_url: `https://github.com/horace/astro-blog/commit/${SHA_PR}` });
		if (req.url.includes('/pulls?head=')) {
			return makeResponse(200, [], { Link: '<https://api.github.com/repos/horace/astro-blog/pulls?page=2>; rel="next"' });
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	const truncProvider = new GitHubProvider(truncatedPrTransport, { nowIso: () => T0, nowMs: () => Date.parse(T0) }, registry);
	const truncRecon = await truncProvider.reconcilePending(
		prProfile,
		VALID_PAT,
		makeV2Record({ pendingPublish: makePendingIntent({ intentId: 'intent-trunc' }) }),
	);
	assert.equal(truncRecon.status, 'unresolved-reconciliation-required');
	assert.match(truncRecon.reason, /truncated/i);

	const truncVerify = await truncProvider.verifyCommitBySha(
		prProfile,
		VALID_PAT,
		SHA_PR,
		remotePath,
		{
			intentId: 'intent-trunc',
			publishMode: 'pr',
			targetRepo: 'horace/astro-blog',
			targetBranch: 'main',
			prBranch: 'baukasten/post',
			expectedPrNumber: null,
			baseCommitSha: SHA_BASE,
		},
	);
	assert.equal(truncVerify.ok, false);

	// T-REC-02: rebase merge in checkRemoteSyncStatus, reconcilePending, and manualBindCommitSha.
	const rebaseMergedSha = asGitCommitSha1(sha1Hex('rebase-merged-commit'));
	const rebaseBlob = BLOB_MERGED;
	const rebaseTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: rebaseMergedSha } });
		if (req.url.endsWith('/git/ref/heads/baukasten/post')) return makeResponse(200, { object: { sha: SHA_PR } });
		if (req.url.endsWith('/git/ref/heads/baukasten/post-intent-r')) return makeResponse(404, { message: 'Not Found' });
		if (req.url.endsWith(`/git/commits/${rebaseMergedSha}`)) return makeResponse(200, { sha: rebaseMergedSha, tree: { sha: TREE_A } });
		if (req.url.includes('/git/trees/')) return makeResponse(200, { tree: [{ path: remotePath, type: 'blob', mode: '100644', sha: rebaseBlob }] });
		if (req.url.includes(`/contents/${remotePath}?ref=${rebaseMergedSha}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: rebaseBlob, content: bytesToBase64(new TextEncoder().encode('# Rebased')) });
		}
		if (req.url.includes('/compare/')) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: SHA_PR, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-rebase-1' } }],
			});
		}
		if (req.url.endsWith('/pulls/61') || req.url.includes('/pulls?head=')) {
			const prObj = {
				number: 61,
				state: 'closed',
				merged: true,
				merged_at: '2026-12-25T10:30:00Z',
				merge_commit_sha: rebaseMergedSha,
				head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: SHA_BASE },
			};
			return req.url.includes('/pulls?head=') ? makeResponse(200, [prObj]) : makeResponse(200, prObj);
		}
		if (req.url.endsWith(`/commits/${SHA_PR}`)) {
			return makeResponse(200, { sha: SHA_PR, html_url: `https://github.com/horace/astro-blog/commit/${SHA_PR}` });
		}
		throw new Error(`Unexpected rebase request: ${req.url}`);
	});
	const rebaseProvider = new GitHubProvider(rebaseTransport, { nowIso: () => T0, nowMs: () => Date.parse(T0) }, registry);
	const rebaseSync = await rebaseProvider.checkRemoteSyncStatus(
		prProfile,
		VALID_PAT,
		remotePath,
		makeV2Record({ lastMergedBlobSha: null, lastSubmittedBlobSha: BLOB_SUBMITTED, lastPrNumber: 61, prBranch: 'baukasten/post', prHeadSha: SHA_PR }),
	);
	assert.equal(rebaseSync.kind, 'ready-pr');
	if (rebaseSync.kind === 'ready-pr' && rebaseSync.recoveredBaseline?.kind === 'pr-merged') {
		assert.equal(rebaseSync.recoveredBaseline.mergedCommitSha, rebaseMergedSha);
		assert.equal(rebaseSync.recoveredBaseline.promotedMergedBlobSha, rebaseBlob);
	}
	const rebaseRecon = await rebaseProvider.reconcilePending(
		prProfile,
		VALID_PAT,
		makeV2Record({ pendingPublish: makePendingIntent({ intentId: 'intent-rebase-1' }) }),
	);
	assert.equal(rebaseRecon.status, 'pr-merged');
	if (rebaseRecon.status === 'pr-merged') {
		assert.equal(rebaseRecon.commitSha, rebaseMergedSha);
		assert.equal(rebaseRecon.blobSha, rebaseBlob);
	}
	const rebaseBind = await rebaseProvider.verifyCommitBySha(
		prProfile,
		VALID_PAT,
		SHA_PR,
		remotePath,
		{
			intentId: 'intent-rebase-1',
			publishMode: 'pr',
			targetRepo: 'horace/astro-blog',
			targetBranch: 'main',
			prBranch: 'baukasten/post',
			expectedPrNumber: 61,
			baseCommitSha: SHA_BASE,
		},
	);
	assert.equal(rebaseBind.ok, true);
	if (rebaseBind.ok) {
		assert.equal(rebaseBind.associatedPr?.merged, true);
		assert.equal(rebaseBind.associatedPr?.mergeCommitSha, rebaseMergedSha);
	}

	// T-REC-04b: ambiguous multi-PR closed+open match fails closed to unresolved-reconciliation-required.
	const ambiguousTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/baukasten/post')) return makeResponse(200, { object: { sha: SHA_PR } });
		if (req.url.endsWith('/git/ref/heads/baukasten/post-intent-a')) return makeResponse(404, { message: 'Not Found' });
		if (req.url.includes('/compare/')) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: SHA_PR, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-ambig' } }],
			});
		}
		if (req.url.includes('/pulls?head=')) {
			return makeResponse(200, [
				{
					number: 81,
					state: 'closed',
					merged: false,
					head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
					base: { ref: 'main', sha: SHA_BASE },
				},
				{
					number: 82,
					state: 'open',
					merged: false,
					head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
					base: { ref: 'main', sha: SHA_BASE },
				},
			]);
		}
		throw new Error(`Unexpected ambiguous request: ${req.url}`);
	});
	const ambigRes = await new GitHubProvider(ambiguousTransport, { nowIso: () => T0, nowMs: () => Date.parse(T0) }, registry)
		.reconcilePending(prProfile, VALID_PAT, makeV2Record({ pendingPublish: makePendingIntent({ intentId: 'intent-ambig' }) }));
	assert.equal(ambigRes.status, 'unresolved-reconciliation-required');
});

// --- T-CHAOS-01..09 ---

test('T-CHAOS-01..09: crash recovery across deleted head branches, stripped squash trailers, post-commit write failure, and mid-migration crash', async () => {
	const remotePath = asPosixRelativePath('src/content/blog/post.md');
	const prProfile = makeProfile({ publishMode: 'pr' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const clock: ClockPort = { nowIso: () => T0, nowMs: () => Date.parse(T0) };

	// T-CHAOS-01: direct crash recovery (trailer commit landed on main).
	const directChaosHarness = makeCoordinatorHarness({
		profile: makeProfile({ publishMode: 'direct' }),
		record: makeV2Record({
			lastMergedBlobSha: null,
			lastCommitSha: SHA_BASE,
			pendingPublish: makePendingIntent({ publishMode: 'direct', prBranch: null, intentId: 'intent-chaos-direct' }),
		}),
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: SHA_A } });
			if (req.url.includes('/compare/')) {
				return makeResponse(200, {
					status: 'ahead',
					ahead_by: 1,
					commits: [{ sha: SHA_A, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-chaos-direct' } }],
				});
			}
			if (req.url.includes(`/contents/${remotePath}?ref=${SHA_A}`)) {
				return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_MERGED, content: bytesToBase64(new TextEncoder().encode('# Direct')) });
			}
			throw new Error(`Unexpected chaos-01: ${req.url}`);
		},
	});
	await directChaosHarness.coordinator.selectNote(directChaosHarness.notePath);
	const chaos01 = await directChaosHarness.coordinator.reconcilePending();
	assert.equal(chaos01.kind, 'completed');
	const chaos01Rec = await directChaosHarness.indexService.getRecord(directChaosHarness.notePath, 'default-astro');
	assert.equal(chaos01Rec?.history[0]?.kind, 'committed-direct');
	assert.equal(chaos01Rec?.history[0]?.source, 'auto-reconcile');

	// T-CHAOS-02: new PR crash recovery (branch + PR landed).
	const prChaosHarness = makeCoordinatorHarness({
		profile: prProfile,
		record: makeV2Record({
			lastMergedBlobSha: null,
			lastCommitSha: null,
			pendingPublish: makePendingIntent({ intentId: 'intent-chaos-pr' }),
		}),
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/baukasten/post')) return makeResponse(200, { object: { sha: SHA_PR } });
			if (req.url.includes('/compare/')) {
				return makeResponse(200, {
					status: 'ahead',
					ahead_by: 1,
					commits: [{ sha: SHA_PR, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-chaos-pr' } }],
				});
			}
			if (req.url.includes('/pulls?head=')) {
				return makeResponse(200, [{
					number: 70,
					state: 'open',
					merged: false,
					head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
					base: { ref: 'main', sha: SHA_BASE },
				}]);
			}
			if (req.url.includes(`/contents/${remotePath}?ref=${SHA_PR}`)) {
				return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_SUBMITTED, content: bytesToBase64(new TextEncoder().encode('# PR')) });
			}
			throw new Error(`Unexpected chaos-02: ${req.url}`);
		},
	});
	await prChaosHarness.coordinator.selectNote(prChaosHarness.notePath);
	const chaos02 = await prChaosHarness.coordinator.reconcilePending();
	assert.equal(chaos02.kind, 'completed');
	const chaos02Rec = await prChaosHarness.indexService.getRecord(prChaosHarness.notePath, 'default-astro');
	assert.equal(chaos02Rec?.history[0]?.kind, 'pr-opened');
	assert.equal(chaos02Rec?.history[0]?.source, 'auto-reconcile');

	// T-CHAOS-03: orphan PR branch (POST /pulls timeout, branch alive with trailer, no PR) fails closed.
	const orphanTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/baukasten/post')) return makeResponse(200, { object: { sha: SHA_PR } });
		if (req.url.includes('/compare/')) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: SHA_PR, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-orphan' } }],
			});
		}
		if (req.url.includes('/pulls?head=')) return makeResponse(200, []);
		throw new Error(`Unexpected chaos-03: ${req.url}`);
	});
	const orphanRes = await new GitHubProvider(orphanTransport, clock, registry).reconcilePending(
		prProfile,
		VALID_PAT,
		makeV2Record({ pendingPublish: makePendingIntent({ intentId: 'intent-orphan' }) }),
	);
	assert.equal(orphanRes.status, 'unresolved-reconciliation-required');

	// T-CHAOS-04: fallback suffix branch crash recovery.
	const fallbackTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/baukasten/post')) return makeResponse(404, { message: 'Not Found' });
		if (req.url.endsWith('/git/ref/heads/baukasten/post-intent-f')) return makeResponse(200, { object: { sha: SHA_PR } });
		if (req.url.includes('/compare/')) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: SHA_PR, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-fb-4' } }],
			});
		}
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fpost-intent-f')) {
			return makeResponse(200, [{
				number: 74,
				state: 'open',
				merged: false,
				head: { ref: 'baukasten/post-intent-f', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: SHA_BASE },
			}]);
		}
		if (req.url.includes(`/contents/${remotePath}?ref=${SHA_PR}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_SUBMITTED, content: bytesToBase64(new TextEncoder().encode('# FB')) });
		}
		throw new Error(`Unexpected chaos-04: ${req.url}`);
	});
	const chaos04 = await new GitHubProvider(fallbackTransport, clock, registry).reconcilePending(
		prProfile,
		VALID_PAT,
		makeV2Record({ pendingPublish: makePendingIntent({ intentId: 'intent-fb-4' }) }),
	);
	assert.equal(chaos04.status, 'pr-open');
	if (chaos04.status === 'pr-open') {
		assert.equal(chaos04.prBranch, 'baukasten/post-intent-f');
	}

	// T-CHAOS-05: squash/rebase merge + deleted head branch (404 ref) recovers pr-merged strictly from merge_commit_sha.
	const deletedMergedTransport = new FakeHttpTransport((req) => {
		if (req.url.includes('/git/ref/heads/')) return makeResponse(404, { message: 'Not Found' });
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fpost-intent-d')) return makeResponse(200, []);
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fpost')) {
			return makeResponse(200, [{
				number: 71,
				state: 'closed',
				merged: true,
				merged_at: '2026-12-25T11:00:00Z',
				merge_commit_sha: SHA_MERGED,
				head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: SHA_BASE },
			}]);
		}
		if (req.url.endsWith(`/commits/${SHA_PR}`)) {
			return makeResponse(200, { sha: SHA_PR, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-del-merged' } });
		}
		if (req.url.includes(`/contents/${remotePath}?ref=${SHA_MERGED}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_MERGED, content: bytesToBase64(new TextEncoder().encode('# Merged')) });
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	const delMerged = await new GitHubProvider(deletedMergedTransport, clock, registry).reconcilePending(
		prProfile,
		VALID_PAT,
		makeV2Record({ pendingPublish: makePendingIntent({ intentId: 'intent-del-merged' }) }),
	);
	assert.equal(delMerged.status, 'pr-merged');
	if (delMerged.status === 'pr-merged') {
		assert.equal(delMerged.commitSha, SHA_MERGED);
		assert.equal(delMerged.blobSha, BLOB_MERGED);
		assert.equal(delMerged.updatedAt, '2026-12-25T11:00:00.000Z');
	}

	// T-CHAOS-06: stripped squash trailer + purged head commit fails closed to unresolved-reconciliation-required.
	const strippedTransport = new FakeHttpTransport((req) => {
		if (req.url.includes('/git/ref/heads/')) return makeResponse(404, { message: 'Not Found' });
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fpost-intent-s')) return makeResponse(200, []);
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fpost')) {
			return makeResponse(200, [{
				number: 72,
				state: 'closed',
				merged: true,
				merge_commit_sha: SHA_MERGED,
				head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: SHA_BASE },
			}]);
		}
		if (req.url.endsWith(`/commits/${SHA_PR}`)) return makeResponse(404, { message: 'No commit found' });
		if (req.url.endsWith(`/commits/${SHA_MERGED}`)) {
			return makeResponse(200, { sha: SHA_MERGED, commit: { message: 'Squashed PR #72 without trailer' } });
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	const strippedRes = await new GitHubProvider(strippedTransport, clock, registry).reconcilePending(
		prProfile,
		VALID_PAT,
		makeV2Record({ pendingPublish: makePendingIntent({ intentId: 'intent-stripped' }) }),
	);
	assert.equal(strippedRes.status, 'unresolved-reconciliation-required');

	// T-CHAOS-07: closed-unmerged PR + deleted head branch returns pr-closed-unmerged.
	const deletedClosedTransport = new FakeHttpTransport((req) => {
		if (req.url.includes('/git/ref/heads/')) return makeResponse(404, { message: 'Not Found' });
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fpost-intent-c')) return makeResponse(200, []);
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fpost')) {
			return makeResponse(200, [{
				number: 73,
				state: 'closed',
				merged: false,
				merge_commit_sha: SHA_MERGED,
				head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: SHA_BASE },
			}]);
		}
		if (req.url.endsWith(`/commits/${SHA_PR}`)) {
			return makeResponse(200, { sha: SHA_PR, commit: { message: 'Draft\n\nBaukasten-Publish-Id: intent-closed-del' } });
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	const deletedClosed = await new GitHubProvider(deletedClosedTransport, clock, registry).reconcilePending(
		prProfile,
		VALID_PAT,
		makeV2Record({ pendingPublish: makePendingIntent({ intentId: 'intent-closed-del' }) }),
	);
	assert.equal(deletedClosed.status, 'pr-closed-unmerged');
	if (deletedClosed.status === 'pr-closed-unmerged') {
		assert.equal(deletedClosed.prNumber, 73);
	}

	// T-CHAOS-08: post-commit local write failure enters reconciliation-required with WAL record (not stale error).
	const noteText = '---\ntitle: Post\n---\n\nDirect chaos.\n';
	const noteBlob = await gitBlobSha1Text(noteText);
	const chaosStorage = new MemoryIndexStorage();
	chaosStorage.primaryRaw = JSON.stringify(createEmptyPublicationIndexFile());
	const postCommitHarness = makeCoordinatorHarness({
		profile: makeProfile({ publishMode: 'direct' }),
		storage: chaosStorage,
		noteText,
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: SHA_BASE } });
			if (req.url.endsWith(`/git/commits/${SHA_BASE}`)) return makeResponse(200, { sha: SHA_BASE, tree: { sha: TREE_A } });
			if (req.url.includes(`/contents/${remotePath}?ref=${SHA_BASE}`)) return makeResponse(404, { message: 'Not Found' });
			if (req.url.includes('/git/trees/')) return makeResponse(200, { tree: [] });
			if (req.method === 'POST' && req.url.endsWith('/git/blobs')) return makeResponse(201, { sha: noteBlob });
			if (req.method === 'POST' && req.url.endsWith('/git/trees')) return makeResponse(201, { sha: TREE_B });
			if (req.method === 'POST' && req.url.endsWith('/git/commits')) return makeResponse(201, { sha: SHA_A });
			if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/main')) return makeResponse(200, { object: { sha: SHA_A } });
			throw new Error(`Unexpected: ${req.url}`);
		},
	});
	await postCommitHarness.coordinator.prepareCurrentNote(postCommitHarness.notePath);
	const conf = await postCommitHarness.coordinator.requestConfirmation();
	chaosStorage.primaryWriteHook = () => {
		chaosStorage.primaryWriteError = () => Object.assign(new Error('EBUSY after commit'), { code: 'EBUSY' });
	};
	const postCommitState = await postCommitHarness.coordinator.executeConfirmedPublish(conf.session.sessionId);
	assert.equal(postCommitState.kind, 'reconciliation-required');
	if (postCommitState.kind === 'reconciliation-required') {
		assert.ok(postCommitState.context.existingRecord?.pendingPublish);
		assert.match(postCommitState.actionError ?? '', /succeeded/i);
	}

	// T-CHAOS-08b: IndexCorruptedError on post-commit write enters index-corrupted naming the landed commit.
	const corruptStorage = new MemoryIndexStorage();
	corruptStorage.primaryRaw = JSON.stringify(createEmptyPublicationIndexFile());
	const corruptPostHarness = makeCoordinatorHarness({
		profile: makeProfile({ publishMode: 'direct' }),
		storage: corruptStorage,
		noteText,
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: SHA_BASE } });
			if (req.url.endsWith(`/git/commits/${SHA_BASE}`)) return makeResponse(200, { sha: SHA_BASE, tree: { sha: TREE_A } });
			if (req.url.includes(`/contents/${remotePath}?ref=${SHA_BASE}`)) return makeResponse(404, { message: 'Not Found' });
			if (req.url.includes('/git/trees/')) return makeResponse(200, { tree: [] });
			if (req.method === 'POST' && req.url.endsWith('/git/blobs')) return makeResponse(201, { sha: noteBlob });
			if (req.method === 'POST' && req.url.endsWith('/git/trees')) return makeResponse(201, { sha: TREE_B });
			if (req.method === 'POST' && req.url.endsWith('/git/commits')) return makeResponse(201, { sha: SHA_A });
			if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/main')) return makeResponse(200, { object: { sha: SHA_A } });
			throw new Error(`Unexpected chaos-08b: ${req.url}`);
		},
	});
	await corruptPostHarness.coordinator.prepareCurrentNote(corruptPostHarness.notePath);
	const corruptConf = await corruptPostHarness.coordinator.requestConfirmation();
	corruptStorage.primaryWriteHook = () => {
		corruptStorage.primaryWriteError = () => new IndexCorruptedError('bad primary', 'bad backup');
	};
	const corruptPostState = await corruptPostHarness.coordinator.executeConfirmedPublish(corruptConf.session.sessionId);
	assert.equal(corruptPostState.kind, 'index-corrupted');
	if (corruptPostState.kind === 'index-corrupted') {
		assert.match(corruptPostState.actionError ?? '', new RegExp(SHA_A.slice(0, 8)));
		assert.ok(corruptPostState.context.existingRecord?.pendingPublish);
	}

	// T-CHAOS-09: mid v1->v2 migration crash leaves raw v1 + pendingPublish intact in .bak for recovery.
	const notePath = asPosixRelativePath('Notes/Post.md');
	const key = indexRecordKey(notePath, 'default-astro');
	const rawV1WithWal = JSON.stringify({
		schemaVersion: 1,
		records: {
			[key]: makeV1Record({ pendingPublish: makePendingIntent({ intentId: 'wal-survived' }) }),
		},
	});
	const crashStorage = new MemoryIndexStorage();
	crashStorage.primaryRaw = rawV1WithWal;
	crashStorage.backupWriteHook = () => {
		// Simulate crash corrupting primary immediately after raw v1 was backed up to .bak.
		crashStorage.primaryRaw = '{truncated';
		crashStorage.primaryWriteError = () => new Error('Crash during primary write');
	};
	const crashService = new PublicationIndexService(crashStorage, { sleep: async () => undefined, clock });
	await assert.rejects(() => crashService.upsertRecord(makeV2Record()));
	assert.equal(crashStorage.backupRaw, rawV1WithWal);

	const recoveryService = new PublicationIndexService(crashStorage, { sleep: async () => undefined, clock });
	const recovered = await recoveryService.loadWithStatus();
	assert.equal(recovered.recoveredFromBackup, true);
	assert.equal(recovered.migratedFromV1, true);
	assert.equal(recovered.index.records[key]?.pendingPublish?.intentId, 'wal-survived');
});

// --- UI / CSS static contracts ---

test('UI and CSS contracts: Check status copy fix, native details history panel, forced-colors focus, and zero unsafe patterns', () => {
	const root = process.cwd();
	const viewSource = readFileSync(path.join(root, 'src', 'ui', 'workspace-view.ts'), 'utf8');
	const stylesSource = readFileSync(path.join(root, 'styles.css'), 'utf8');

	assert.equal(viewSource.includes('Check CI'), false);
	assert.equal(viewSource.includes('Check status'), true);
	assert.equal(viewSource.includes('Recent publication history'), true);
	assert.equal(viewSource.includes('No recorded publication events yet. Prepare and publish this note to start tracking history.'), true);
	assert.equal(viewSource.includes("createEl('details'"), true);
	assert.equal(viewSource.includes("createEl('summary'"), true);
	assert.equal(viewSource.includes('patchHistoryPanel'), true);
	assert.equal(viewSource.includes('interface HistoryPanelDom'), true);
	assert.equal(viewSource.includes('dom.signature === signature'), true);
	assert.equal(viewSource.includes('entry.environment === live.environment'), true);
	assert.equal(viewSource.includes('entry.releaseId === live.observedReleaseId'), true);
	assert.equal(viewSource.includes('bp-advisory'), true);
	assert.equal(viewSource.includes('Session only — failed to save locally:'), true);
	assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|el\.style\.|globalThis|Object\.assign/.test(viewSource), false);

	const pubIndexSource = readFileSync(path.join(root, 'src', 'contracts', 'publication-index.ts'), 'utf8');
	assert.equal(pubIndexSource.includes('isUnsupportedFutureSchemaVersion'), true);
	assert.equal(pubIndexSource.includes('isSupportedFutureSchemaVersion'), false);

	assert.equal(stylesSource.includes('.baukasten-press summary:focus-visible'), true);
	assert.equal(stylesSource.includes('.baukasten-press .bp-history-panel'), true);
	assert.equal(stylesSource.includes('.baukasten-press .bp-history-summary'), true);
	assert.equal(stylesSource.includes('.baukasten-press .bp-history-row'), true);
	assert.equal(stylesSource.includes('.baukasten-press .bp-advisory'), true);
	assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stylesSource), false);
	assert.equal(stylesSource.includes('prefers-color-scheme'), false);
	assert.equal(/(?:^|[^a-zA-Z0-9_.-])(:root|body|\.theme-dark|\.theme-light)\b/.test(stylesSource), false);

	// Zero node:* imports in src/.
	for (const rel of [
		'src/contracts/publication-index.ts',
		'src/contracts/deployment-verification.ts',
		'src/contracts/git-provider.ts',
		'src/application/ports.ts',
		'src/application/publication-index-service.ts',
		'src/application/publish-workflow.ts',
		'src/adapters/github/github-provider.ts',
		'src/ui/workspace-view.ts',
	]) {
		const text = readFileSync(path.join(root, rel), 'utf8');
		assert.equal(/['"]node:/.test(text), false, rel);
	}
});

test('R3 remediation F-1, F-4, F-6: session-only drift staleness, failure clears persistence warning, invariant mismatch fails closed, openPrAdvisory in confirmation, and RFC 8288 Link header', async () => {
	const profile = makeProfile({ deploymentVerification: makeDvConfig() });
	const record = makeV2Record({ lastCommitSha: SHA_A });

	// F-1a & F-1b: persistenceStatus 'failed' becomes stale after relink/profile drift, and clears on subsequent deployment-failed / verification-mismatch.
	let deployState: 'success' | 'failure' = 'success';
	let beaconCommit = SHA_A;
	const failStorage = new MemoryIndexStorage();
	failStorage.primaryRaw = JSON.stringify({
		schemaVersion: 2,
		records: { [indexRecordKey(record.localPath, record.profileId)]: record },
	});
	const harness = makeCoordinatorHarness({
		profile,
		storage: failStorage,
		httpHandler: (req) => {
			if (req.url.includes('/deployments?')) return makeResponse(200, [{ id: 10, sha: SHA_A, environment: 'github-pages', created_at: T0 }]);
			if (req.url.includes('/statuses')) {
				return makeResponse(200, [{ id: 20, state: deployState, environment_url: 'https://horace.github.io/press/', created_at: T0 }]);
			}
			throw new Error(`Unexpected: ${req.url}`);
		},
		beaconHandler: async () => ({
			ok: true,
			beacon: { schemaVersion: 1, commitSha: beaconCommit },
			beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
			httpStatus: 200,
		}),
	});
	await harness.coordinator.selectNote(harness.notePath);
	failStorage.primaryWriteError = () => Object.assign(new Error('EBUSY locked'), { code: 'EBUSY' });

	const failedPersistSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(failedPersistSnap.live.result?.status, 'verified-live');
	assert.equal(failedPersistSnap.persistenceStatus, 'failed');
	assert.equal(failedPersistSnap.isVerifiedLiveFresh, true);

	// Subsequent verification-mismatch resets persistenceStatus to 'idle' and clears persistenceWarning.
	beaconCommit = SHA_B;
	const mismatchSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(mismatchSnap.live.result?.status, 'verification-mismatch');
	assert.equal(mismatchSnap.persistenceStatus, 'idle');
	assert.equal(mismatchSnap.persistenceWarning, null);

	// Trigger failed persistence again, then confirm subsequent deployment-failed clears warning.
	beaconCommit = SHA_A;
	await harness.coordinator.verifyLiveDeployment();
	assert.equal(harness.coordinator.getDeploymentObservation().persistenceStatus, 'failed');
	deployState = 'failure';
	const deployFailSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(deployFailSnap.live.result?.status, 'deployment-failed');
	assert.equal(deployFailSnap.persistenceStatus, 'idle');
	assert.equal(deployFailSnap.persistenceWarning, null);

	// Trigger failed persistence again, then confirm profile drift marks session-only result stale (isVerifiedLiveFresh === false).
	deployState = 'success';
	const againSessionOnly = await harness.coordinator.verifyLiveDeployment();
	assert.equal(againSessionOnly.persistenceStatus, 'failed');
	assert.equal(againSessionOnly.isVerifiedLiveFresh, true);
	failStorage.primaryWriteError = null;
	const nextEnvProfile = makeProfile({ deploymentVerification: makeDvConfig({ githubEnvironment: 'production' }) });
	harness.profileStore.envelope = {
		schemaVersion: 4,
		profiles: [nextEnvProfile],
		activeProfileId: nextEnvProfile.profileId,
	};
	await harness.coordinator.selectNote(harness.notePath, { forceRefresh: true });
	const driftedSessionOnly = harness.coordinator.getDeploymentObservation();
	assert.equal(driftedSessionOnly.isVerifiedLiveFresh, false);

	// F-1c: invariant mismatch (record.targetRepo !== profile.targetRepo) fails closed to verification-mismatch, never green session-only.
	const mismatchRepoHarness = makeCoordinatorHarness({
		profile: makeProfile({ targetRepo: 'horace/other-blog', deploymentVerification: makeDvConfig() }),
		record: makeV2Record({ targetRepo: 'horace/astro-blog', lastCommitSha: SHA_A }),
		httpHandler: (req) => {
			if (req.url.includes('/deployments?')) return makeResponse(200, [{ id: 10, sha: SHA_A, environment: 'github-pages', created_at: T0 }]);
			if (req.url.includes('/statuses')) return makeResponse(200, [{ id: 20, state: 'success', environment_url: 'https://horace.github.io/press/', created_at: T0 }]);
			throw new Error(`Unexpected: ${req.url}`);
		},
		beaconHandler: async () => ({
			ok: true,
			beacon: { schemaVersion: 1, commitSha: SHA_A },
			beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
			httpStatus: 200,
		}),
	});
	await mismatchRepoHarness.coordinator.selectNote(mismatchRepoHarness.notePath);
	const invFailSnap = await mismatchRepoHarness.coordinator.verifyLiveDeployment();
	assert.equal(invFailSnap.live.result?.status, 'verification-mismatch');
	assert.equal(invFailSnap.persistenceStatus, 'idle');
	assert.equal(invFailSnap.lastVerifiedInSession, undefined);

	// F-4: openPrAdvisory in direct mode is surfaced inside confirmation.advisories.
	const remotePath = asPosixRelativePath('src/content/blog/post.md');
	const openPrDirectHarness = makeCoordinatorHarness({
		profile: makeProfile({ publishMode: 'direct' }),
		record: makeV2Record({
			lastMergedBlobSha: null,
			lastSubmittedBlobSha: BLOB_SUBMITTED,
			lastCommitSha: SHA_PR,
			lastPrNumber: 42,
			prBranch: 'baukasten/post',
			prHeadSha: SHA_PR,
		}),
		httpHandler: (req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: SHA_BASE } });
			if (req.url.endsWith(`/git/commits/${SHA_BASE}`)) return makeResponse(200, { sha: SHA_BASE, tree: { sha: TREE_A } });
			if (req.url.includes(`/contents/${remotePath}?ref=${SHA_BASE}`)) return makeResponse(404, { message: 'Not Found' });
			if (req.url.endsWith('/pulls/42')) {
				return makeResponse(200, {
					number: 42,
					state: 'open',
					merged: false,
					head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
					base: { ref: 'main', sha: SHA_BASE },
				});
			}
			if (req.url.endsWith('/git/ref/heads/baukasten/post')) return makeResponse(200, { object: { sha: SHA_PR } });
			if (req.url.includes(`/contents/${remotePath}?ref=${SHA_PR}`)) {
				return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_SUBMITTED, content: bytesToBase64(new TextEncoder().encode('# Draft')) });
			}
			if (req.url.includes('/git/trees/')) return makeResponse(200, { tree: [] });
			throw new Error(`Unexpected: ${req.url}`);
		},
	});
	const prepared = await openPrDirectHarness.coordinator.prepareCurrentNote(openPrDirectHarness.notePath);
	assert.equal(prepared.kind, 'review-ready');
	const confirmation = await openPrDirectHarness.coordinator.requestConfirmation();
	const openPrDiag = confirmation.advisories.find((item) => item.code === 'OPEN_PR_ADVISORY');
	assert.ok(openPrDiag);
	assert.match(openPrDiag.message, /#42/);

	// F-6: RFC 8288 unquoted rel=next with extra params triggers truncation, and merged:false ignores merged_at.
	const registry = new ConfirmationSessionRegistry(() => T0);
	const unquotedLinkProvider = new GitHubProvider(
		new FakeHttpTransport((req) => {
			if (req.url.includes('/git/ref/heads/')) return makeResponse(404, { message: 'Not Found' });
			if (req.url.includes('/pulls?head=')) {
				return makeResponse(200, [], {
					link: '<https://api.github.com/repos/horace/astro-blog/pulls?page=2>; title="next"; rel=next; type="application/json"',
				});
			}
			throw new Error(`Unexpected: ${req.url}`);
		}),
		{ nowIso: () => T0, nowMs: () => Date.parse(T0) },
		registry,
	);
	const unquotedTrunc = await unquotedLinkProvider.reconcilePending(
		makeProfile({ publishMode: 'pr' }),
		VALID_PAT,
		makeV2Record({ pendingPublish: makePendingIntent({ intentId: 'intent-rfc8288' }) }),
	);
	assert.equal(unquotedTrunc.status, 'unresolved-reconciliation-required');
	assert.match(unquotedTrunc.reason, /truncated/i);

	const explicitFalseMergedProvider = new GitHubProvider(
		new FakeHttpTransport((req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: SHA_BASE } });
			if (req.url.endsWith(`/git/commits/${SHA_BASE}`)) return makeResponse(200, { sha: SHA_BASE, tree: { sha: TREE_A } });
			if (req.url.includes(`/contents/${remotePath}?ref=${SHA_BASE}`)) return makeResponse(404, { message: 'Not Found' });
			if (req.url.includes('/git/trees/')) return makeResponse(200, { tree: [] });
			if (req.url.endsWith('/pulls/99')) {
				return makeResponse(200, {
					number: 99,
					state: 'closed',
					merged: false,
					merged_at: '2026-12-25T10:15:00Z',
					merge_commit_sha: SHA_MERGED,
					head: { ref: 'baukasten/post', sha: SHA_PR, repo: { full_name: 'horace/astro-blog' } },
					base: { ref: 'main', sha: SHA_BASE },
				});
			}
			throw new Error(`Unexpected: ${req.url}`);
		}),
		{ nowIso: () => T0, nowMs: () => Date.parse(T0) },
		registry,
	);
	const notMergedSync = await explicitFalseMergedProvider.checkRemoteSyncStatus(
		makeProfile({ publishMode: 'pr' }),
		VALID_PAT,
		remotePath,
		makeV2Record({ lastMergedBlobSha: null, lastPrNumber: 99, prBranch: 'baukasten/post', prHeadSha: SHA_PR }),
	);
	assert.equal(notMergedSync.kind, 'ready-pr');
	if (notMergedSync.kind === 'ready-pr') {
		assert.equal(notMergedSync.recoveredBaseline?.kind, 'pr-closed');
	}
});
