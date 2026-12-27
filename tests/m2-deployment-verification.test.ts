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
	PublicationIndexService,
	type IndexStoragePort,
} from '../src/application/publication-index-service';
import {
	DEPLOYMENT_TRUTH_NOTICE,
	PublishWorkflowCoordinator,
} from '../src/application/publish-workflow';
import { SiteProfileService } from '../src/application/site-profile-service';
import {
	DEFAULT_GITHUB_PAGES_ENVIRONMENT,
	aggregateCiObservation,
	isSafeGitHubRepoUrl,
	isValidBeaconRelativePath,
	isValidSiteBase,
	normalizeSiteBaseForUrl,
	parseDeploymentVerificationConfigV1,
	parseReleaseBeaconV1,
	resolveBeaconUrl,
	resolveVerificationTarget,
	sanitizeDisplayText,
	validateEnvironmentUrl,
	validateSiteOriginUrl,
	type DeploymentVerificationConfigV1,
} from '../src/contracts/deployment-verification';
import { executeGitHubHttpRequest } from '../src/contracts/github-http-transport-core';
import {
	createEmptyPublicationIndexFile,
	indexRecordKey,
	parsePublicationIndexFileV1,
	type PendingPublishIntentV1,
	type PublicationIndexFileV2,
	type PublicationIndexRecordV2,
} from '../src/contracts/publication-index';
import {
	BEACON_MAX_RESPONSE_BYTES,
	BEACON_REQUEST_TIMEOUT_MS,
	executeReleaseBeaconRequest,
	generateBeaconNonce,
	type BeaconHttpRequestParams,
	type ReleaseBeaconFetchOutcome,
} from '../src/contracts/release-beacon-transport-core';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
	type PluginDataLoadResult,
	type PluginSettingsEnvelopeV4,
} from '../src/contracts/site-profile';
import {
	ConfirmationSessionRegistry,
	hasForbiddenOAuthScopes,
	isSafeHttpsUrl,
	sanitizeErrorSummary,
} from '../src/contracts/v422-security';
import {
	asContentSha256,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	type GitCommitSha1,
	type PosixRelativePath,
} from '../src/domain/v422-types';

const VALID_PAT = 'github_pat_testtoken0123456789ABCDEFGH';
const T0 = asIsoUtcTimestamp('2026-12-25T08:00:00.000Z');
const SHA_A = asGitCommitSha1(sha1Hex('commit-a'));
const SHA_B = asGitCommitSha1(sha1Hex('commit-b'));
const SHA_C = asGitCommitSha1(sha1Hex('commit-c'));
const TREE_A = asGitCommitSha1(sha1Hex('tree-a'));
const TREE_B = asGitCommitSha1(sha1Hex('tree-b'));
const BLOB_A = asGitBlobSha1(sha1Hex('blob-a'));
const SNAP_A = asContentSha256('a'.repeat(64));

function sha1Hex(label: string): string {
	return createHash('sha1').update(label).digest('hex');
}

function makeClock(iso = T0): ClockPort {
	return {
		nowIso: () => iso,
		nowMs: () => Date.parse(iso),
	};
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

function makeRecord(overrides: Partial<PublicationIndexRecordV2> = {}): PublicationIndexRecordV2 {
	return {
		localPath: asPosixRelativePath('Notes/Post.md'),
		profileId: 'default-astro',
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		lastMergedBlobSha: BLOB_A,
		lastSubmittedBlobSha: BLOB_A,
		lastCommitSha: SHA_A,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
		lastVerifiedLive: null,
		history: [],
		...overrides,
	};
}

function makePendingIntent(overrides: Partial<PendingPublishIntentV1> = {}): PendingPublishIntentV1 {
	return {
		intentId: 'intent-pending-1',
		publishMode: 'direct',
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		expectedBlobSha: BLOB_A,
		snapshotHash: SNAP_A,
		prBranch: null,
		startedAt: T0,
		baseCommitSha: SHA_A,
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
	public writeCount = 0;

	public async readPrimary(): Promise<string | null> {
		return this.primaryRaw;
	}

	public async readBackup(): Promise<string | null> {
		return this.backupRaw;
	}

	public async writeBackup(content: string): Promise<void> {
		this.backupRaw = content;
	}

	public async writePrimary(content: string): Promise<void> {
		this.writeCount += 1;
		this.primaryRaw = content;
	}
}

function makeCoordinatorHarness(options: {
	profile: AstroSiteProfileV1;
	record?: PublicationIndexRecordV2 | null;
	noteText?: string;
	httpHandler?: (req: HttpRequestOptions) => Promise<HttpResponseData> | HttpResponseData;
	beaconHandler?: ReleaseBeaconTransportPort['fetchBeacon'];
	token?: string | null;
}) {
	const vault = new MemoryVault();
	const notePath = asPosixRelativePath('Notes/Post.md');
	vault.notes.set(notePath, options.noteText ?? '---\ntitle: Post\n---\nHello world\n');

	const profileStore = new MemoryProfileStore(options.profile);
	const secretStore = new MemorySecretStore();
	const initToken = options.token === undefined ? VALID_PAT : options.token;
	if (initToken !== null) {
		secretStore.tokens.set(options.profile.profileId, initToken);
	}
	const siteProfileService = new SiteProfileService(profileStore, secretStore);

	const storage = new MemoryIndexStorage();
	const indexFile: PublicationIndexFileV2 = options.record
		? {
			schemaVersion: 2,
			records: {
				[indexRecordKey(options.record.localPath, options.record.profileId)]: options.record,
			},
		}
		: createEmptyPublicationIndexFile();
	storage.primaryRaw = JSON.stringify(indexFile);

	const clock = makeClock();
	const indexService = new PublicationIndexService(storage, {
		sleep: async () => undefined,
		clock,
	});

	const registry = new ConfirmationSessionRegistry(() => clock.nowIso());
	const transport = new FakeHttpTransport(
		options.httpHandler ?? (() => {
			throw new Error('Unexpected HTTP call');
		}),
	);
	const gitProvider = new GitHubProvider(transport, clock, registry);
	const beaconCalls: Parameters<ReleaseBeaconTransportPort['fetchBeacon']>[0][] = [];
	const beaconTransport: ReleaseBeaconTransportPort = {
		fetchBeacon: async (input) => {
			beaconCalls.push(input);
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
	});

	return {
		coordinator,
		notePath,
		vault,
		profileStore,
		secretStore,
		storage,
		transport,
		beaconCalls,
		indexService,
	};
}

// --- Security GAPs 1-3 ---

test('GAP 1-3: forbidden scopes normalize admin:* without reflecting secrets, HTTPS rejects whitespace/backslash/ports, and error sanitizer redacts Cookie/Set-Cookie/bp_nonce', () => {
	assert.deepEqual(
		hasForbiddenOAuthScopes('repo, admin:org, ADMIN:repo_hook, admin:github_pat_SECRET123, workflow, delete_repo, site_admin'),
		['admin:*', 'workflow', 'delete_repo', 'site_admin'],
	);
	const joined = hasForbiddenOAuthScopes('admin:github_pat_SECRET123').join(',');
	assert.equal(joined.includes('SECRET123'), false);

	assert.equal(isSafeHttpsUrl('https://github.com/horace/astro-blog', 'github.com'), true);
	assert.equal(isSafeHttpsUrl(' https://github.com/horace/astro-blog', 'github.com'), false);
	assert.equal(isSafeHttpsUrl('https://github.com/horace/astro-blog ', 'github.com'), false);
	assert.equal(isSafeHttpsUrl('https://github.com\\horace/astro-blog', 'github.com'), false);
	assert.equal(isSafeHttpsUrl('https://github.com:8443/horace/astro-blog', 'github.com'), false);
	assert.equal(isSafeHttpsUrl('https://api.github.com:8443/repos/a/b', 'api.github.com'), false);

	const sanitized = sanitizeErrorSummary(
		'Fetch failed https://horace.github.io/__baukasten/release.json?bp_nonce=abcdef0123456789abcdef0123456789&x=1\n'
		+ 'Set-Cookie: session=supersecret; HttpOnly; Secure\n'
		+ 'Cookie: sid=anothersecret; csrf=tok\n'
		+ 'token=github_pat_SECRET999',
	);
	assert.equal(sanitized.includes('abcdef0123456789abcdef0123456789'), false);
	assert.equal(sanitized.includes('supersecret'), false);
	assert.equal(sanitized.includes('anothersecret'), false);
	assert.equal(sanitized.includes('SECRET999'), false);
	assert.ok(sanitized.includes('bp_nonce=[REDACTED]'));
	assert.ok(sanitized.includes('Cookie: [REDACTED]'));
});

// --- Target resolution & CI observation (T-CI-01..T-CI-16) ---

test('T-CI-01..T-CI-04: resolveVerificationTarget handles open PR, merged commit, missing prHeadSha, and pendingPublish', () => {
	assert.deepEqual(resolveVerificationTarget(null), { kind: 'none', reason: 'no-record-or-pending' });
	assert.deepEqual(resolveVerificationTarget(makeRecord({ pendingPublish: makePendingIntent() })), {
		kind: 'none',
		reason: 'no-record-or-pending',
	});
	assert.deepEqual(
		resolveVerificationTarget(makeRecord({ lastPrNumber: 7, prBranch: 'baukasten/post', prHeadSha: SHA_B, lastCommitSha: SHA_A })),
		{ kind: 'pr-head', commitSha: SHA_B, prNumber: 7 },
	);
	assert.deepEqual(
		resolveVerificationTarget(makeRecord({ lastPrNumber: 7, prBranch: 'baukasten/post', prHeadSha: null, lastCommitSha: SHA_A })),
		{ kind: 'none', reason: 'missing-pr-head-sha' },
	);
	assert.deepEqual(resolveVerificationTarget(makeRecord({ lastCommitSha: SHA_A })), {
		kind: 'merged-commit',
		commitSha: SHA_A,
	});
	assert.deepEqual(resolveVerificationTarget(makeRecord({ lastCommitSha: null })), {
		kind: 'none',
		reason: 'no-commit-sha',
	});
});

test('T-CI-05..T-CI-16: CI aggregation covers rerun dedupe, precedence, empty statuses, partial 403/404, truncation, unknown enum, and safe detailsUrl', () => {
	// Re-run dedupe by (app.id, name) keeps highest numeric id; different app keeps both; bad detailsUrl dropped.
	const rerunResult = aggregateCiObservation({
		targetRepo: 'horace/astro-blog',
		observedCommitSha: SHA_A,
		targetKind: 'merged-commit',
		observedAt: T0,
		checkRuns: {
			ok: true,
			httpStatus: 200,
			kind: 'ok',
			reportedTotalCount: 3,
			items: [
				{ id: 10, name: 'Build\nSite', app: { id: 15368, slug: 'github-actions' }, status: 'completed', conclusion: 'failure', html_url: 'https://evil.example/horace/astro-blog/runs/10' },
				{ id: 20, name: 'Build\nSite', app: { id: 15368, slug: 'github-actions' }, status: 'completed', conclusion: 'success', html_url: 'https://github.com/horace/astro-blog/runs/20' },
				{ id: 15, name: 'Build\nSite', app: { id: 99, slug: 'other-app' }, status: 'completed', conclusion: 'neutral' },
			],
		},
		commitStatus: { ok: true, httpStatus: 200, kind: 'ok', combinedState: 'pending', statuses: [] },
	});
	assert.equal(rerunResult.status, 'success');
	assert.equal(rerunResult.items.length, 2);
	assert.equal(rerunResult.items[0]?.name, 'Build Site');
	assert.equal(rerunResult.items[0]?.detailsUrl, 'https://github.com/horace/astro-blog/runs/20');
	assert.equal(rerunResult.checkRuns.truncated, false);

	// Empty statuses: [] with combined state pending -> neutral-or-none (NOT queued).
	const emptyPending = aggregateCiObservation({
		observedCommitSha: SHA_A,
		targetKind: 'pr-head',
		observedAt: T0,
		checkRuns: { ok: true, httpStatus: 200, kind: 'ok', items: [] },
		commitStatus: { ok: true, httpStatus: 200, kind: 'ok', combinedState: 'pending', statuses: [] },
	});
	assert.equal(emptyPending.status, 'neutral-or-none');

	// Empty statuses: [] with combined state failure -> unavailable.
	const emptyFailure = aggregateCiObservation({
		observedCommitSha: SHA_A,
		targetKind: 'merged-commit',
		observedAt: T0,
		checkRuns: { ok: true, httpStatus: 200, kind: 'ok', items: [] },
		commitStatus: { ok: true, httpStatus: 200, kind: 'ok', combinedState: 'failure', statuses: [] },
	});
	assert.equal(emptyFailure.status, 'unavailable');

	// All neutral/skipped -> neutral-or-none.
	const allNeutral = aggregateCiObservation({
		observedCommitSha: SHA_A,
		targetKind: 'merged-commit',
		observedAt: T0,
		checkRuns: {
			ok: true,
			httpStatus: 200,
			kind: 'ok',
			items: [
				{ id: 1, name: 'docs', status: 'completed', conclusion: 'skipped' },
				{ id: 2, name: 'lint', status: 'completed', conclusion: 'neutral' },
			],
		},
		commitStatus: { ok: true, httpStatus: 200, kind: 'ok', combinedState: 'success', statuses: [] },
	});
	assert.equal(allNeutral.status, 'neutral-or-none');

	// in_progress > queued > success.
	const inProg = aggregateCiObservation({
		observedCommitSha: SHA_A,
		targetKind: 'merged-commit',
		observedAt: T0,
		checkRuns: {
			ok: true,
			httpStatus: 200,
			kind: 'ok',
			items: [
				{ id: 1, name: 'a', status: 'completed', conclusion: 'success' },
				{ id: 2, name: 'b', status: 'queued', conclusion: null },
				{ id: 3, name: 'c', status: 'in_progress', conclusion: null },
			],
		},
		commitStatus: { ok: true, httpStatus: 200, kind: 'ok', statuses: [] },
	});
	assert.equal(inProg.status, 'in_progress');

	// Failure beats permission-missing and unavailable.
	const failureBeats403 = aggregateCiObservation({
		observedCommitSha: SHA_A,
		targetKind: 'merged-commit',
		observedAt: T0,
		checkRuns: {
			ok: true,
			httpStatus: 200,
			kind: 'ok',
			items: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'timed_out' }],
		},
		commitStatus: { ok: false, httpStatus: 403, kind: 'permission-missing', message: 'denied' },
	});
	assert.equal(failureBeats403.status, 'failure');
	assert.deepEqual(failureBeats403.missingCapabilities, ['commit-statuses']);
	assert.deepEqual(failureBeats403.failingNames, ['ci']);

	// Partial 200 success + 403/404 -> permission-missing.
	const partialPerm = aggregateCiObservation({
		observedCommitSha: SHA_A,
		targetKind: 'merged-commit',
		observedAt: T0,
		checkRuns: {
			ok: true,
			httpStatus: 200,
			kind: 'ok',
			items: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success' }],
		},
		commitStatus: { ok: false, httpStatus: 404, kind: 'permission-missing', message: '404' },
	});
	assert.equal(partialPerm.status, 'permission-missing');

	// Truncation or unknown enum -> unavailable.
	const truncated = aggregateCiObservation({
		observedCommitSha: SHA_A,
		targetKind: 'merged-commit',
		observedAt: T0,
		checkRuns: {
			ok: true,
			httpStatus: 200,
			kind: 'ok',
			reportedTotalCount: 2,
			items: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success' }],
		},
		commitStatus: { ok: true, httpStatus: 200, kind: 'ok', statuses: [] },
	});
	assert.equal(truncated.status, 'unavailable');

	const unknownEnum = aggregateCiObservation({
		observedCommitSha: SHA_A,
		targetKind: 'merged-commit',
		observedAt: T0,
		checkRuns: {
			ok: true,
			httpStatus: 200,
			kind: 'ok',
			items: [{ id: 1, name: 'ci', status: 'mystery_state', conclusion: null }],
		},
		commitStatus: { ok: true, httpStatus: 200, kind: 'ok', statuses: [] },
	});
	assert.equal(unknownEnum.status, 'unavailable');

	// Evil/non-HTTPS detailsUrl dropped; other-repo github.com URL dropped.
	const droppedUrls = aggregateCiObservation({
		targetRepo: 'horace/astro-blog',
		observedCommitSha: SHA_A,
		targetKind: 'merged-commit',
		observedAt: T0,
		checkRuns: {
			ok: true,
			httpStatus: 200,
			kind: 'ok',
			items: [
				{ id: 1, name: 'a', status: 'completed', conclusion: 'success', html_url: 'http://github.com/horace/astro-blog/runs/1' },
				{ id: 2, name: 'b', status: 'completed', conclusion: 'success', html_url: 'https://github.com/evil/other/runs/2' },
			],
		},
		commitStatus: {
			ok: true,
			httpStatus: 200,
			kind: 'ok',
			statuses: [{ context: 'ext', state: 'success', target_url: 'javascript:alert(1)' }],
		},
	});
	assert.equal(droppedUrls.items.every((item) => item.detailsUrl === undefined), true);
});

test('Provider observeCommitChecks never calls /actions/runs, handles rate-limit 403, 401, 5xx, forbidden admin:* scope, and 3-page truncation', async () => {
	const registry = new ConfirmationSessionRegistry(() => T0);

	// Rate-limit 403 -> unavailable (NOT permission-missing).
	const rateLimitTransport = new FakeHttpTransport((req) => {
		assert.equal(req.url.includes('/actions/runs'), false);
		if (req.url.includes('/check-runs')) {
			return makeResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
		}
		return makeResponse(200, { state: 'success', statuses: [] });
	});
	const rateRes = await new GitHubProvider(rateLimitTransport, makeClock(), registry).observeCommitChecks({
		targetRepo: 'horace/astro-blog',
		commitSha: SHA_A,
		targetKind: 'merged-commit',
		token: VALID_PAT,
	});
	assert.equal(rateRes.status, 'unavailable');

	// Non-rate-limit 403 -> permission-missing.
	const permTransport = new FakeHttpTransport((req) => {
		if (req.url.includes('/check-runs')) {
			return makeResponse(403, { message: 'Resource not accessible by personal access token' });
		}
		return makeResponse(200, { state: 'success', statuses: [] });
	});
	const permRes = await new GitHubProvider(permTransport, makeClock(), registry).observeCommitChecks({
		targetRepo: 'horace/astro-blog',
		commitSha: SHA_A,
		targetKind: 'merged-commit',
		token: VALID_PAT,
	});
	assert.equal(permRes.status, 'permission-missing');
	assert.deepEqual(permRes.missingCapabilities, ['checks']);

	// Forbidden admin:* scope fails closed to unavailable without reflecting secret suffix.
	const scopeTransport = new FakeHttpTransport(() =>
		makeResponse(200, { total_count: 0, check_runs: [] }, { 'x-oauth-scopes': 'admin:github_pat_SECRET123' }),
	);
	const scopeRes = await new GitHubProvider(scopeTransport, makeClock(), registry).observeCommitChecks({
		targetRepo: 'horace/astro-blog',
		commitSha: SHA_A,
		targetKind: 'merged-commit',
		token: VALID_PAT,
	});
	assert.equal(scopeRes.status, 'unavailable');
	assert.equal((scopeRes.message ?? '').includes('SECRET123'), false);

	// 502 single-shot returns unavailable immediately (no retry loop).
	const fail502Transport = new FakeHttpTransport(() => makeResponse(502, { message: 'Bad Gateway' }));
	const fail502Res = await new GitHubProvider(fail502Transport, makeClock(), registry).observeCommitChecks({
		targetRepo: 'horace/astro-blog',
		commitSha: SHA_A,
		targetKind: 'merged-commit',
		token: VALID_PAT,
	});
	assert.equal(fail502Res.status, 'unavailable');
	assert.equal(fail502Transport.calls.length, 2);

	// 3-page pagination cap marks truncated: true -> unavailable.
	const bigPageTransport = new FakeHttpTransport((req) => {
		if (req.url.includes('/check-runs')) {
			const pageMatch = req.url.match(/page=(\d+)/);
			const page = Number(pageMatch?.[1] ?? '1');
			const items = Array.from({ length: 100 }, (_, i) => ({
				id: page * 1000 + i,
				name: `check-${page}-${i}`,
				status: 'completed',
				conclusion: 'success',
			}));
			return makeResponse(200, { total_count: 350, check_runs: items }, { link: '<https://api.github.com/next>; rel="next"' });
		}
		return makeResponse(200, { state: 'success', statuses: [] });
	});
	const bigRes = await new GitHubProvider(bigPageTransport, makeClock(), registry).observeCommitChecks({
		targetRepo: 'horace/astro-blog',
		commitSha: SHA_A,
		targetKind: 'merged-commit',
		token: VALID_PAT,
	});
	assert.equal(bigRes.status, 'unavailable');
	assert.equal(bigRes.checkRuns.truncated, true);
	assert.equal(bigPageTransport.calls.filter((c) => c.url.includes('/check-runs')).length, 3);

	// Non-SHA ref rejected with 0 calls.
	const zeroTransport = new FakeHttpTransport(() => {
		throw new Error('Must not call network for non-SHA ref');
	});
	const badShaRes = await new GitHubProvider(zeroTransport, makeClock(), registry).observeCommitChecks({
		targetRepo: 'horace/astro-blog',
		commitSha: 'main' as GitCommitSha1,
		targetKind: 'merged-commit',
		token: VALID_PAT,
	});
	assert.equal(badShaRes.status, 'unavailable');
	assert.equal(zeroTransport.calls.length, 0);
});

// --- Layer A (T-LA-01..T-LA-10, N22..N23) ---

test('T-LA-01..T-LA-10 & N22..N23: Layer A deployment observation enforces environment encoding, SHA matching, status mapping, and environment_url boundaries', async () => {
	const registry = new ConfirmationSessionRegistry(() => T0);

	// Empty array -> NO_DEPLOYMENT_FOUND; query string has encoded env and NO sha=.
	const emptyTransport = new FakeHttpTransport((req) => {
		assert.ok(req.url.includes('environment=prod%2Fpages'));
		assert.equal(req.url.includes('sha='), false);
		return makeResponse(200, []);
	});
	const emptyRes = await new GitHubProvider(emptyTransport, makeClock(), registry).observeLatestDeployment({
		targetRepo: 'horace/astro-blog',
		commitSha: SHA_A,
		environment: 'prod/pages',
		siteOriginUrl: 'https://horace.github.io',
		siteBase: '/press',
		token: VALID_PAT,
	});
	assert.equal(emptyRes.status, 'pending-deployment');
	assert.equal(emptyRes.reasonCode, 'NO_DEPLOYMENT_FOUND');

	// Superseded newer deployment -> SUPERSEDED_BEFORE_VERIFY.
	const supersededTransport = new FakeHttpTransport(() => makeResponse(200, [
		{ id: 10, sha: SHA_A, environment: 'github-pages', created_at: '2026-12-25T07:00:00Z' },
		{ id: 11, sha: SHA_B, environment: 'github-pages', created_at: '2026-12-25T07:05:00Z' },
	]));
	const supRes = await new GitHubProvider(supersededTransport, makeClock(), registry).observeLatestDeployment({
		targetRepo: 'horace/astro-blog',
		commitSha: SHA_A,
		environment: 'github-pages',
		siteOriginUrl: 'https://horace.github.io',
		siteBase: '/press',
		token: VALID_PAT,
	});
	assert.equal(supRes.status, 'superseded');
	assert.equal(supRes.reasonCode, 'SUPERSEDED_BEFORE_VERIFY');

	// Duplicate SHA picks newest id; empty statuses -> pending; inactive -> deployment-failed/DEPLOYMENT_INACTIVE.
	for (const [statuses, expectedStatus, expectedReason] of [
		[[], 'pending-deployment', 'DEPLOYMENT_PENDING'],
		[[{ id: 1, state: 'queued', created_at: '2026-12-25T07:01:00Z' }], 'pending-deployment', 'DEPLOYMENT_PENDING'],
		[[{ id: 1, state: 'in_progress', created_at: '2026-12-25T07:01:00Z' }], 'pending-deployment', 'DEPLOYMENT_PENDING'],
		[[{ id: 1, state: 'pending', created_at: '2026-12-25T07:01:00Z' }], 'pending-deployment', 'DEPLOYMENT_PENDING'],
		[[{ id: 1, state: 'waiting', created_at: '2026-12-25T07:01:00Z' }], 'pending-deployment', 'DEPLOYMENT_PENDING'],
		[[{ id: 1, state: 'failure', created_at: '2026-12-25T07:01:00Z' }], 'deployment-failed', 'DEPLOYMENT_FAILED'],
		[[{ id: 1, state: 'error', created_at: '2026-12-25T07:01:00Z' }], 'deployment-failed', 'DEPLOYMENT_FAILED'],
		[[{ id: 1, state: 'inactive', created_at: '2026-12-25T07:01:00Z' }], 'deployment-failed', 'DEPLOYMENT_INACTIVE'],
		[[{ id: 1, state: 'bogus', created_at: '2026-12-25T07:01:00Z' }], 'unavailable', 'UNAVAILABLE'],
	] as const) {
		const t = new FakeHttpTransport((req) => {
			if (req.url.includes('/statuses')) {
				assert.ok(req.url.includes('/deployments/22/statuses'));
				return makeResponse(200, statuses);
			}
			return makeResponse(200, [
				{ id: 21, sha: SHA_A, environment: 'github-pages', created_at: '2026-12-25T07:00:00Z' },
				{ id: 22, sha: SHA_A, environment: 'github-pages', created_at: '2026-12-25T07:00:00Z' },
			]);
		});
		const res = await new GitHubProvider(t, makeClock(), registry).observeLatestDeployment({
			targetRepo: 'horace/astro-blog',
			commitSha: SHA_A,
			environment: 'github-pages',
			siteOriginUrl: 'https://horace.github.io',
			siteBase: '/press',
			token: VALID_PAT,
		});
		assert.equal(res.status, expectedStatus);
		assert.equal(res.reasonCode, expectedReason);
	}

	// Non-rate-limit 403 / 404 -> permission-missing; rate-limit 403 -> unavailable.
	const p404 = await new GitHubProvider(
		new FakeHttpTransport(() => makeResponse(404, { message: 'Not Found' })),
		makeClock(),
		registry,
	).observeLatestDeployment({
		targetRepo: 'horace/astro-blog',
		commitSha: SHA_A,
		environment: 'github-pages',
		siteOriginUrl: 'https://horace.github.io',
		siteBase: '/press',
		token: VALID_PAT,
	});
	assert.equal(p404.status, 'permission-missing');

	const pRate = await new GitHubProvider(
		new FakeHttpTransport(() => makeResponse(403, { message: 'rate limit' }, { 'x-ratelimit-remaining': '0' })),
		makeClock(),
		registry,
	).observeLatestDeployment({
		targetRepo: 'horace/astro-blog',
		commitSha: SHA_A,
		environment: 'github-pages',
		siteOriginUrl: 'https://horace.github.io',
		siteBase: '/press',
		token: VALID_PAT,
	});
	assert.equal(pRate.status, 'unavailable');

	// Malformed / wrong environment / non-integer id -> unavailable.
	for (const badPayload of [
		[{ id: 1.5, sha: SHA_A, environment: 'github-pages' }],
		[{ id: 1, sha: SHA_A, environment: 'staging' }],
		[{ id: 1, sha: 'main', environment: 'github-pages' }],
	]) {
		const badRes = await new GitHubProvider(
			new FakeHttpTransport(() => makeResponse(200, badPayload)),
			makeClock(),
			registry,
		).observeLatestDeployment({
			targetRepo: 'horace/astro-blog',
			commitSha: SHA_A,
			environment: 'github-pages',
			siteOriginUrl: 'https://horace.github.io',
			siteBase: '/press',
			token: VALID_PAT,
		});
		assert.equal(badRes.status, 'unavailable');
	}

	// environment_url path boundaries.
	assert.equal(validateEnvironmentUrl('https://horace.github.io/press', 'https://horace.github.io', '/press').ok, true);
	assert.equal(validateEnvironmentUrl('https://horace.github.io/press/', 'https://horace.github.io', '/press').ok, true);
	assert.equal(validateEnvironmentUrl('https://horace.github.io/press/index.html', 'https://horace.github.io', '/press').ok, true);
	for (const badEnvUrl of [
		'https://horace.github.io/press-evil/',
		'https://horace.github.io/',
		'https://evil.github.io/press/',
		'https://horace.github.io:8443/press/',
		'https://horace.github.io:443/press/',
		'http://horace.github.io/press/',
		'https://user:pass@horace.github.io/press/',
		'https://horace.github.io/press/?a=1',
		'https://horace.github.io/press/#top',
		'https://horace.github.io/press/%2e%2e/other',
	]) {
		assert.equal(validateEnvironmentUrl(badEnvUrl, 'https://horace.github.io', '/press').ok, false, badEnvUrl);
	}
});

// --- Layer B & Transport (T-LB-01..T-LB-10, N8..N21, N24) ---

test('N8..N12: GitHub transport stays pinned to api.github.com; validateSiteOriginUrl and siteBase reject SSRF/bypass vectors', async () => {
	await assert.rejects(() =>
		executeGitHubHttpRequest(
			{ url: 'https://horace.github.io/__baukasten/release.json', method: 'GET' },
			{
				requestFn: async () => ({ status: 200, headers: {}, text: '{}' }),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		),
	);

	assert.equal(validateSiteOriginUrl('https://horace.github.io').ok, true);
	assert.equal(validateSiteOriginUrl('https://docs.example.com').ok, true);

	for (const badOrigin of [
		'',
		'http://horace.github.io',
		'https://user:pass@horace.github.io',
		'https://horace.github.io/press',
		'https://horace.github.io/',
		'https://horace.github.io?a=1',
		'https://horace.github.io#h',
		'https://horace.github.io:8443',
		'https://horace.github.io:443',
		'https://HORACE.github.io',
		'https://horace.github.io\r\n',
		' https://horace.github.io',
		'https://localhost',
		'https://app.localhost',
		'https://host.local',
		'https://svc.internal',
		'https://router.home.arpa',
		'https://intranet',
		'https://api.github.com',
		'https://raw.githubusercontent.com',
		'https://horace.github.io.',
		'https://127.0.0.1',
		'https://127.1',
		'https://0177.0.0.1',
		'https://0x7f000001',
		'https://2130706433',
		'https://10.0.0.1',
		'https://169.254.169.254',
		'https://8.8.8.8',
		'https://[::1]',
		'https://[::ffff:127.0.0.1]',
		'https://bücher.example',
		'https://bad%20host.example',
		'https://bad\\host.example',
	]) {
		assert.equal(validateSiteOriginUrl(badOrigin).ok, false, `Expected rejected origin: ${badOrigin}`);
	}

	assert.equal(isValidSiteBase('/blog'), true);
	assert.equal(isValidSiteBase('/blog/%2e%2e/x'), false);
	assert.equal(isValidSiteBase('/blog%2fadmin'), false);
	assert.equal(isValidSiteBase('/blog%5cadmin'), false);
	assert.equal(isValidBeaconRelativePath('__baukasten/release.json'), true);
	assert.equal(isValidBeaconRelativePath('baukasten/release.json'), true);
	assert.equal(isValidBeaconRelativePath('other/release.json'), false);
	assert.equal(normalizeSiteBaseForUrl('/blog'), '/blog/');
	assert.equal(
		resolveBeaconUrl('https://horace.github.io', '/blog', '__baukasten/release.json'),
		'https://horace.github.io/blog/__baukasten/release.json',
	);
});

test('N13..N21 & N24: release beacon transport enforces GET, minimal headers, CSPRNG nonce, redirect/content-type/size/utf8/schema/timeout guards', async () => {
	const nonce = generateBeaconNonce();
	assert.match(nonce, /^[a-f0-9]{32}$/);

	const captured: BeaconHttpRequestParams[] = [];
	const okOutcome = await executeReleaseBeaconRequest(
		{
			siteOriginUrl: 'https://horace.github.io',
			siteBase: '/blog',
			beaconRelativePath: '__baukasten/release.json',
		},
		{
			nonceFn: () => '0123456789abcdef0123456789abcdef',
			requestFn: async (params) => {
				captured.push(params);
				return {
					status: 200,
					headers: { 'Content-Type': 'application/json; charset=utf-8' },
					text: JSON.stringify({ schemaVersion: 1, commitSha: SHA_A }),
					finalUrl: params.url,
				};
			},
			setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
			clearTimeoutFn: (id) => clearTimeout(id),
		},
	);
	assert.equal(okOutcome.ok, true);
	if (okOutcome.ok) {
		assert.equal(okOutcome.beaconUrl, 'https://horace.github.io/blog/__baukasten/release.json');
		assert.equal(okOutcome.beaconUrl.includes('bp_nonce'), false);
		assert.equal(okOutcome.beacon.commitSha, SHA_A);
	}
	assert.equal(captured[0]?.method, 'GET');
	assert.deepEqual(Object.keys(captured[0]?.headers ?? {}).sort(), ['Accept', 'Cache-Control']);
	assert.ok(captured[0]?.url.includes('bp_nonce=0123456789abcdef0123456789abcdef'));

	// Redirect 302 and mismatched finalUrl rejected.
	const r302 = await executeReleaseBeaconRequest(
		{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
		{
			requestFn: async () => ({ status: 302, headers: { location: 'https://evil.example/' }, text: '' }),
			setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
			clearTimeoutFn: (id) => clearTimeout(id),
		},
	);
	assert.equal(r302.ok, false);
	if (!r302.ok) assert.equal(r302.code, 'unexpected-redirect');

	const rFinalMismatch = await executeReleaseBeaconRequest(
		{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
		{
			requestFn: async () => ({
				status: 200,
				headers: { 'content-type': 'application/json' },
				text: JSON.stringify({ schemaVersion: 1, commitSha: SHA_A }),
				finalUrl: 'https://evil.example/__baukasten/release.json',
			}),
			setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
			clearTimeoutFn: (id) => clearTimeout(id),
		},
	);
	assert.equal(rFinalMismatch.ok, false);
	if (!rFinalMismatch.ok) assert.equal(rFinalMismatch.code, 'unexpected-redirect');

	// Non-200 (204/206), non-JSON Content-Type, bad Content-Length, oversized UTF-8 body, invalid UTF-8, bad JSON, __proto__.
	const failCases: Array<[string, () => Promise<ReleaseBeaconFetchOutcome>, string]> = [
		['status 204', () => executeReleaseBeaconRequest(
			{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
			{
				requestFn: async () => ({ status: 204, headers: { 'content-type': 'application/json' }, text: '' }),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		), 'http-error'],
		['status 206', () => executeReleaseBeaconRequest(
			{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
			{
				requestFn: async () => ({ status: 206, headers: { 'content-type': 'application/json' }, text: '{}' }),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		), 'http-error'],
		['text/html', () => executeReleaseBeaconRequest(
			{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
			{
				requestFn: async () => ({ status: 200, headers: { 'content-type': 'text/html' }, text: '<html></html>' }),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		), 'invalid-content-type'],
		['content-length > cap', () => executeReleaseBeaconRequest(
			{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
			{
				requestFn: async () => ({
					status: 200,
					headers: { 'content-type': 'application/json', 'content-length': String(BEACON_MAX_RESPONSE_BYTES + 1) },
					text: '{}',
				}),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		), 'response-too-large'],
		['malformed content-length', () => executeReleaseBeaconRequest(
			{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
			{
				requestFn: async () => ({
					status: 200,
					headers: { 'content-type': 'application/json', 'content-length': '12, 34' },
					text: '{}',
				}),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		), 'response-too-large'],
		['oversized multibyte utf8', () => executeReleaseBeaconRequest(
			{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
			{
				requestFn: async () => ({
					status: 200,
					headers: { 'content-type': 'application/json' },
					text: 'é'.repeat(9_000),
				}),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		), 'response-too-large'],
		['invalid utf8 bytes', () => executeReleaseBeaconRequest(
			{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
			{
				requestFn: async () => ({
					status: 200,
					headers: { 'content-type': 'application/json' },
					text: '',
					arrayBuffer: new Uint8Array([0xff, 0xfe]).buffer,
				}),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		), 'invalid-utf8'],
		['bad json', () => executeReleaseBeaconRequest(
			{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
			{
				requestFn: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, text: '{bad' }),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		), 'invalid-json'],
		['__proto__', () => executeReleaseBeaconRequest(
			{ siteOriginUrl: 'https://horace.github.io', siteBase: '/', beaconRelativePath: '__baukasten/release.json' },
			{
				requestFn: async () => ({
					status: 200,
					headers: { 'content-type': 'application/json' },
					text: `{"schemaVersion":1,"commitSha":"${SHA_A}","__proto__":{"polluted":true}}`,
				}),
				setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
				clearTimeoutFn: (id) => clearTimeout(id),
			},
		), 'unsafe-keys'],
	];

	for (const [label, run, expectedCode] of failCases) {
		const res = await run();
		assert.equal(res.ok, false, label);
		if (!res.ok) assert.equal(res.code, expectedCode, label);
	}

	// Timeout clears timer in finally.
	let cleared = false;
	const timeoutRes = await executeReleaseBeaconRequest(
		{
			siteOriginUrl: 'https://horace.github.io',
			siteBase: '/',
			beaconRelativePath: '__baukasten/release.json',
			timeoutMs: BEACON_REQUEST_TIMEOUT_MS,
		},
		{
			requestFn: async () => new Promise(() => undefined),
			setTimeoutFn: (fn) => {
				fn();
				return 42;
			},
			clearTimeoutFn: (id) => {
				if (id === 42) cleared = true;
			},
		},
	);
	assert.equal(timeoutRes.ok, false);
	if (!timeoutRes.ok) assert.equal(timeoutRes.code, 'timeout');
	assert.equal(cleared, true);

	// Release beacon schema validation.
	assert.equal(parseReleaseBeaconV1({ schemaVersion: 1, commitSha: SHA_A }).ok, true);
	assert.equal(
		parseReleaseBeaconV1({ schemaVersion: 1, commitSha: SHA_A, treeSha: TREE_A, releaseId: 'rel-1.0:a', builtAt: T0 }).ok,
		true,
	);
	for (const badBeacon of [
		{ schemaVersion: 2, commitSha: SHA_A },
		{ schemaVersion: 1, commitSha: 'not-a-sha' },
		{ schemaVersion: 1, commitSha: SHA_A, treeSha: null },
		{ schemaVersion: 1, commitSha: SHA_A, extraKey: 'nope' },
		{ schemaVersion: 1, commitSha: SHA_A, builtAt: '2026-12-25T08:00:00Z' },
		{ schemaVersion: 1, commitSha: SHA_A, releaseId: 'bad space' },
	]) {
		assert.equal(parseReleaseBeaconV1(badBeacon).ok, false);
	}
});

// --- Coordinator, session-scoped invariants, legacy compat (N1..N7, T-E2E-01..10 adapted) ---

test('Coordinator: open PR and unconfigured profiles short-circuit to not-eligible with 0 network calls', async () => {
	const openPrHarness = makeCoordinatorHarness({
		profile: makeProfile({ deploymentVerification: makeDvConfig() }),
		record: makeRecord({ lastPrNumber: 12, prBranch: 'baukasten/post', prHeadSha: SHA_B, lastCommitSha: SHA_A }),
	});
	await openPrHarness.coordinator.selectNote(openPrHarness.notePath);
	const prSnap = await openPrHarness.coordinator.verifyLiveDeployment();
	assert.equal(prSnap.live.result?.status, 'not-eligible');
	assert.equal(prSnap.live.result?.reasonCode, 'NOT_ELIGIBLE_OPEN_PR');
	assert.equal(openPrHarness.transport.calls.length, 0);
	assert.equal(openPrHarness.beaconCalls.length, 0);

	const uncfgHarness = makeCoordinatorHarness({
		profile: makeProfile(),
		record: makeRecord({ lastCommitSha: SHA_A }),
	});
	await uncfgHarness.coordinator.selectNote(uncfgHarness.notePath);
	const uncfgSnap = await uncfgHarness.coordinator.verifyLiveDeployment();
	assert.equal(uncfgSnap.live.result?.status, 'not-eligible');
	assert.equal(uncfgSnap.live.result?.reasonCode, 'NOT_ELIGIBLE_UNCONFIGURED');
	assert.equal(uncfgHarness.transport.calls.length, 0);
	assert.equal(uncfgHarness.beaconCalls.length, 0);
});

test('Coordinator: Layer A + Layer B minimal/full verification, tree/commit/releaseId mismatches, index frozen, non-pass preserves prior session verification, stale detection, and ObservationPin drift guard', async () => {
	let currentTreeSha: GitCommitSha1 = TREE_A;
	let beaconOutcome: ReleaseBeaconFetchOutcome = {
		ok: true,
		beacon: { schemaVersion: 1, commitSha: SHA_A },
		beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
		httpStatus: 200,
	};

	const harness = makeCoordinatorHarness({
		profile: makeProfile({ deploymentVerification: makeDvConfig() }),
		record: makeRecord({ lastCommitSha: SHA_A }),
		httpHandler: (req) => {
			if (req.url.includes('/deployments?')) {
				return makeResponse(200, [{ id: 100, sha: SHA_A, environment: 'github-pages', created_at: T0 }]);
			}
			if (req.url.includes('/deployments/100/statuses')) {
				return makeResponse(200, [{ id: 200, state: 'success', environment_url: 'https://horace.github.io/press/', created_at: T0 }]);
			}
			if (req.url.includes(`/git/commits/${SHA_A}`)) {
				return makeResponse(200, { sha: SHA_A, tree: { sha: currentTreeSha } });
			}
			throw new Error(`Unexpected call: ${req.url}`);
		},
		beaconHandler: async () => beaconOutcome,
	});

	await harness.coordinator.selectNote(harness.notePath);
	const initialWrites = harness.storage.writeCount;

	// Minimal beacon passes with treeShaVerified: false and persists durable v2 evidence + history entry.
	const minimalSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(minimalSnap.live.state, 'loaded');
	assert.equal(minimalSnap.live.result?.status, 'verified-live');
	assert.equal(minimalSnap.live.result?.treeShaVerified, false);
	assert.equal(minimalSnap.lastVerifiedInSession?.commitSha, SHA_A);
	assert.equal(minimalSnap.lastVerifiedLive?.commitSha, SHA_A);
	assert.equal(minimalSnap.verifiedSource, 'persisted');
	assert.equal(minimalSnap.persistenceStatus, 'persisted');
	assert.equal(minimalSnap.lastVerifiedInSession?.beaconUrl.includes('bp_nonce'), false);
	assert.equal(harness.storage.writeCount, initialWrites + 1);
	assert.equal(JSON.stringify(minimalSnap).includes(VALID_PAT), false);

	// Re-verifying the exact same evidence tuple deduplicates with 0 additional disk writes (ADR-0003).
	const dedupedMinimalSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(dedupedMinimalSnap.live.result?.status, 'verified-live');
	assert.equal(harness.storage.writeCount, initialWrites + 1);

	// Full beacon with matching treeSha & releaseId passes with treeShaVerified: true.
	beaconOutcome = {
		ok: true,
		beacon: { schemaVersion: 1, commitSha: SHA_A, treeSha: TREE_A, releaseId: 'rel-1', builtAt: T0 },
		beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
		httpStatus: 200,
	};
	const fullSnap = await harness.coordinator.verifyLiveDeployment({ expectedReleaseId: 'rel-1' });
	assert.equal(fullSnap.live.result?.status, 'verified-live');
	assert.equal(fullSnap.live.result?.treeShaVerified, true);

	// releaseId mismatch fails closed AND preserves prior lastVerifiedInSession.
	const badRelSnap = await harness.coordinator.verifyLiveDeployment({ expectedReleaseId: 'rel-other' });
	assert.equal(badRelSnap.live.result?.status, 'verification-mismatch');
	assert.equal(badRelSnap.lastVerifiedInSession?.commitSha, SHA_A);

	// treeSha mismatch fails closed AND preserves prior lastVerifiedInSession.
	currentTreeSha = TREE_B;
	const badTreeSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(badTreeSnap.live.result?.status, 'verification-mismatch');
	assert.equal(badTreeSnap.lastVerifiedInSession?.commitSha, SHA_A);

	// commitSha mismatch fails closed.
	currentTreeSha = TREE_A;
	beaconOutcome = {
		ok: true,
		beacon: { schemaVersion: 1, commitSha: SHA_C },
		beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
		httpStatus: 200,
	};
	const badCommitSnap = await harness.coordinator.verifyLiveDeployment();
	assert.equal(badCommitSnap.live.result?.status, 'verification-mismatch');
	assert.equal(badCommitSnap.lastVerifiedInSession?.commitSha, SHA_A);

	// Newer commit marks previous session verification stale.
	await harness.indexService.upsertRecord(makeRecord({ lastCommitSha: SHA_B }));
	await harness.coordinator.selectNote(harness.notePath, { forceRefresh: true });
	const staleSnap = harness.coordinator.getDeploymentObservation();
	assert.equal(staleSnap.isSessionVerificationStale, true);
	assert.equal(staleSnap.lastVerifiedInSession?.commitSha, SHA_A);

	// DEPLOYMENT_TRUTH_NOTICE stays Git-scoped.
	assert.ok(DEPLOYMENT_TRUTH_NOTICE.includes('does not confirm the Astro website is live'));

	// ObservationPin discards late response when target drifts mid-flight.
	let resolveRequestStarted!: () => void;
	const requestStarted = new Promise<void>((resolve) => {
		resolveRequestStarted = resolve;
	});
	let resolveLateCheck!: (res: HttpResponseData) => void;
	const driftHarness = makeCoordinatorHarness({
		profile: makeProfile({ deploymentVerification: makeDvConfig() }),
		record: makeRecord({ lastCommitSha: SHA_A }),
		httpHandler: (req) => {
			if (req.url.includes('/check-runs')) {
				resolveRequestStarted();
				return new Promise<HttpResponseData>((resolve) => {
					resolveLateCheck = resolve;
				});
			}
			return makeResponse(200, { state: 'success', statuses: [] });
		},
	});
	await driftHarness.coordinator.selectNote(driftHarness.notePath);
	const inFlight = driftHarness.coordinator.observeActionsStatus();
	await requestStarted;
	// Change active note to null (drifts targetVersion & enters locked empty state).
	await driftHarness.coordinator.selectNote(null);
	resolveLateCheck(makeResponse(200, { total_count: 1, check_runs: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success' }] }));
	const driftedResult = await inFlight;
	assert.equal(driftedResult.ci.result, undefined);

	// LOW #6: single-encoded dot segment, empty userinfo, and internal whitespace rejected.
	assert.equal(isValidSiteBase('/blog/%2e./x'), false);
	assert.equal(isSafeHttpsUrl('https://@github.com/o/r'), false);
	assert.equal(isSafeHttpsUrl('https://github.com/o/r a'), false);

	// LOW #4: switching beaconRelativePath marks prior session verification stale.
	const beaconDriftHarness = makeCoordinatorHarness({
		profile: makeProfile({ deploymentVerification: makeDvConfig({ beaconRelativePath: '__baukasten/release.json' }) }),
		record: makeRecord({ lastCommitSha: SHA_A }),
		httpHandler: (req) => {
			if (req.url.includes('/deployments?')) {
				return makeResponse(200, [{ id: 100, sha: SHA_A, environment: 'github-pages', created_at: T0 }]);
			}
			if (req.url.includes('/deployments/100/statuses')) {
				return makeResponse(200, [{ id: 200, state: 'success', environment_url: 'https://horace.github.io/press/', created_at: T0 }]);
			}
			throw new Error(`Unexpected call: ${req.url}`);
		},
		beaconHandler: async () => ({
			ok: true,
			beacon: { schemaVersion: 1, commitSha: SHA_A },
			beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
			httpStatus: 200,
		}),
	});
	await beaconDriftHarness.coordinator.selectNote(beaconDriftHarness.notePath);
	const beforePathSwitch = await beaconDriftHarness.coordinator.verifyLiveDeployment();
	assert.equal(beforePathSwitch.live.result?.status, 'verified-live');
	assert.equal(beforePathSwitch.isSessionVerificationStale, false);
	const nextBeaconProfile = makeProfile({ deploymentVerification: makeDvConfig({ beaconRelativePath: 'baukasten/release.json' }) });
	beaconDriftHarness.profileStore.envelope = {
		schemaVersion: 4,
		profiles: [nextBeaconProfile],
		activeProfileId: nextBeaconProfile.profileId,
	};
	await beaconDriftHarness.coordinator.selectNote(beaconDriftHarness.notePath, { forceRefresh: true });
	assert.equal(beaconDriftHarness.coordinator.getDeploymentObservation().isSessionVerificationStale, true);

	// LOW #5: timeout/network-error/5xx beacon failures map to unavailable; getCommitTreeSha rejection maps to verification-mismatch.
	let nextBeaconFail: ReleaseBeaconFetchOutcome = { ok: false, code: 'timeout', message: 'timed out' };
	let failTreeLookup = false;
	const failureClassHarness = makeCoordinatorHarness({
		profile: makeProfile({ deploymentVerification: makeDvConfig() }),
		record: makeRecord({ lastCommitSha: SHA_A }),
		httpHandler: (req) => {
			if (req.url.includes('/deployments?')) {
				return makeResponse(200, [{ id: 100, sha: SHA_A, environment: 'github-pages', created_at: T0 }]);
			}
			if (req.url.includes('/deployments/100/statuses')) {
				return makeResponse(200, [{ id: 200, state: 'success', environment_url: 'https://horace.github.io/press/', created_at: T0 }]);
			}
			if (req.url.includes(`/git/commits/${SHA_A}`)) {
				if (failTreeLookup) {
					return makeResponse(500, { message: 'tree lookup failed' });
				}
				return makeResponse(200, { sha: SHA_A, tree: { sha: TREE_A } });
			}
			throw new Error(`Unexpected call: ${req.url}`);
		},
		beaconHandler: async () => nextBeaconFail,
	});
	await failureClassHarness.coordinator.selectNote(failureClassHarness.notePath);
	const timeoutSnap = await failureClassHarness.coordinator.verifyLiveDeployment();
	assert.equal(timeoutSnap.live.result?.status, 'unavailable');
	assert.equal(timeoutSnap.live.result?.reasonCode, 'UNAVAILABLE');
	nextBeaconFail = { ok: false, code: 'network-error', message: 'offline' };
	const networkSnap = await failureClassHarness.coordinator.verifyLiveDeployment();
	assert.equal(networkSnap.live.result?.status, 'unavailable');
	assert.equal(networkSnap.live.result?.reasonCode, 'UNAVAILABLE');
	nextBeaconFail = { ok: false, code: 'http-error', httpStatus: 503, message: 'service unavailable' };
	const http503Snap = await failureClassHarness.coordinator.verifyLiveDeployment();
	assert.equal(http503Snap.live.result?.status, 'unavailable');
	assert.equal(http503Snap.live.result?.reasonCode, 'UNAVAILABLE');
	nextBeaconFail = { ok: false, code: 'http-error', httpStatus: 404, message: 'not found' };
	const http404Snap = await failureClassHarness.coordinator.verifyLiveDeployment();
	assert.equal(http404Snap.live.result?.status, 'verification-mismatch');
	assert.equal(http404Snap.live.result?.reasonCode, 'VERIFICATION_MISMATCH');
	failTreeLookup = true;
	nextBeaconFail = {
		ok: true,
		beacon: { schemaVersion: 1, commitSha: SHA_A, treeSha: TREE_A },
		beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
		httpStatus: 200,
	};
	const treeErrSnap = await failureClassHarness.coordinator.verifyLiveDeployment();
	assert.equal(treeErrSnap.live.result?.status, 'verification-mismatch');
	assert.equal(treeErrSnap.live.result?.reasonCode, 'VERIFICATION_MISMATCH');

	// Concurrent in-flight deduplication on observeActionsStatus and verifyLiveDeployment.
	let resolveDedupCheckStarted!: () => void;
	const dedupCheckStarted = new Promise<void>((resolve) => {
		resolveDedupCheckStarted = resolve;
	});
	let resolveDedupDeployStarted!: () => void;
	const dedupDeployStarted = new Promise<void>((resolve) => {
		resolveDedupDeployStarted = resolve;
	});
	let resolveDedupCheck!: (res: HttpResponseData) => void;
	let resolveDedupDeploy!: (res: HttpResponseData) => void;
	const dedupHarness = makeCoordinatorHarness({
		profile: makeProfile({ deploymentVerification: makeDvConfig() }),
		record: makeRecord({ lastCommitSha: SHA_A }),
		httpHandler: (req) => {
			if (req.url.includes('/check-runs')) {
				resolveDedupCheckStarted();
				return new Promise<HttpResponseData>((resolve) => {
					resolveDedupCheck = resolve;
				});
			}
			if (req.url.includes('/deployments?')) {
				resolveDedupDeployStarted();
				return new Promise<HttpResponseData>((resolve) => {
					resolveDedupDeploy = resolve;
				});
			}
			if (req.url.includes('/deployments/100/statuses')) {
				return makeResponse(200, [{ id: 200, state: 'success', environment_url: 'https://horace.github.io/press/', created_at: T0 }]);
			}
			return makeResponse(200, { state: 'success', statuses: [] });
		},
		beaconHandler: async () => ({
			ok: true,
			beacon: { schemaVersion: 1, commitSha: SHA_A },
			beaconUrl: 'https://horace.github.io/press/__baukasten/release.json',
			httpStatus: 200,
		}),
	});
	await dedupHarness.coordinator.selectNote(dedupHarness.notePath);
	const ci1 = dedupHarness.coordinator.observeActionsStatus();
	const ci2 = dedupHarness.coordinator.observeActionsStatus();
	const live1 = dedupHarness.coordinator.verifyLiveDeployment();
	const live2 = dedupHarness.coordinator.verifyLiveDeployment();
	assert.equal(ci1, ci2);
	assert.equal(live1, live2);
	await Promise.all([dedupCheckStarted, dedupDeployStarted]);
	resolveDedupCheck(makeResponse(200, { total_count: 1, check_runs: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success' }] }));
	resolveDedupDeploy(makeResponse(200, [{ id: 100, sha: SHA_A, environment: 'github-pages', created_at: T0 }]));
	const [ciRes, , liveRes] = await Promise.all([ci1, ci2, live1, live2]);
	assert.equal(ciRes.ci.result?.status, 'success');
	assert.equal(liveRes.live.result?.status, 'verified-live');
	assert.equal(dedupHarness.transport.calls.filter((c) => c.url.includes('/check-runs')).length, 1);
	assert.equal(dedupHarness.transport.calls.filter((c) => c.url.includes('/deployments?')).length, 1);
	assert.equal(dedupHarness.beaconCalls.length, 1);
});

// --- Legacy compatibility, UI helpers, docs static check (N25..N28) ---

test('Legacy 12-key AstroSiteProfileV1 & PublicationIndexFileV1 parse cleanly; deploymentVerification config rejects null/extra keys', () => {
	const legacyProfile = parseAstroSiteProfileV1({
		...DEFAULT_ASTRO_SITE_PROFILE,
		targetRepo: 'horace/astro-blog',
	});
	assert.equal(legacyProfile.ok, true);
	if (legacyProfile.ok) {
		assert.equal('deploymentVerification' in legacyProfile.value, false);
	}

	assert.throws(() => parseDeploymentVerificationConfigV1(null));
	assert.throws(() => parseDeploymentVerificationConfigV1({ ...makeDvConfig(), extra: 1 }));
	assert.equal(
		parseAstroSiteProfileV1({ ...DEFAULT_ASTRO_SITE_PROFILE, targetRepo: 'horace/astro-blog', deploymentVerification: null }).ok,
		false,
	);
	assert.equal(
		parseAstroSiteProfileV1({ ...DEFAULT_ASTRO_SITE_PROFILE, targetRepo: 'horace/astro-blog', deploymentVerification: makeDvConfig({ enabled: false, siteOriginUrl: '' }) }).ok,
		true,
	);
	assert.equal(
		parseAstroSiteProfileV1({ ...DEFAULT_ASTRO_SITE_PROFILE, targetRepo: 'horace/astro-blog', deploymentVerification: makeDvConfig({ enabled: true, siteOriginUrl: '' }) }).ok,
		false,
	);

	const idx = parsePublicationIndexFileV1({
		schemaVersion: 1,
		records: {
			[indexRecordKey(asPosixRelativePath('Notes/Post.md'), 'default-astro')]: {
				localPath: asPosixRelativePath('Notes/Post.md'),
				profileId: 'default-astro',
				targetRepo: 'horace/astro-blog',
				targetBranch: 'main',
				remotePath: asPosixRelativePath('src/content/blog/post.md'),
				lastMergedBlobSha: BLOB_A,
				lastSubmittedBlobSha: BLOB_A,
				lastCommitSha: SHA_A,
				lastPrNumber: null,
				prBranch: null,
				prHeadSha: null,
				updatedAt: T0,
			},
		},
	});
	assert.equal(idx.ok, true);
});

test('N25..N26: GitHub repo URL guard and display text sanitizer neutralize phishing links and control characters', () => {
	assert.equal(isSafeGitHubRepoUrl('https://github.com/horace/astro-blog/commit/abc', 'horace/astro-blog'), true);
	assert.equal(isSafeGitHubRepoUrl('https://github.com/horace/astro-blog-evil/commit/abc', 'horace/astro-blog'), false);
	assert.equal(isSafeGitHubRepoUrl('https://github.com/other/repo/runs/1', 'horace/astro-blog'), false);
	assert.equal(isSafeGitHubRepoUrl('http://github.com/horace/astro-blog/commit/abc', 'horace/astro-blog'), false);
	assert.equal(sanitizeDisplayText('Check\x00\r\n\t<img src=x>', 120), 'Check <img src=x>');
	assert.equal(sanitizeDisplayText('x'.repeat(200), 20).length, 20);
});

test('N28: docs/guides/GITHUB_PAGES_RELEASE_BEACON.md workflow template satisfies security hardening invariants', () => {
	const guidePath = path.resolve(process.cwd(), 'docs/guides/GITHUB_PAGES_RELEASE_BEACON.md');
	const guide = readFileSync(guidePath, 'utf8');
	assert.ok(guide.includes('Checks'));
	assert.ok(guide.includes('Commit statuses'));
	assert.ok(guide.includes('Deployments'));
	assert.ok(guide.includes('never creates, reads, or modifies `.github/workflows/*.yml`'));

	const yamlMatch = guide.match(/```yaml\r?\n([\s\S]*?)```/);
	assert.ok(yamlMatch && yamlMatch[1], 'Expected fenced YAML workflow template');
	const workflowYaml = yamlMatch[1];

	assert.match(workflowYaml, /^permissions:\s*\{\s*\}\s*$/m);
	assert.ok(workflowYaml.includes('contents: read'));
	assert.ok(workflowYaml.includes('pages: write'));
	assert.ok(workflowYaml.includes('id-token: write'));
	assert.ok(workflowYaml.includes('cancel-in-progress: false'));
	assert.ok(workflowYaml.includes('persist-credentials: false'));
	assert.equal(/pull_request_target/.test(workflowYaml), false);

	const usesLines = workflowYaml.match(/uses:\s*\S+/g) ?? [];
	assert.ok(usesLines.length >= 4);
	for (const line of usesLines) {
		assert.match(line, /uses:\s*[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[a-f0-9]{40}$/, line);
	}

	const runBlocks = workflowYaml.match(/run:\s*(?:\|\r?\n(?:[ ]{10,}.*\r?\n)+|.*)/g) ?? [];
	assert.ok(runBlocks.length >= 1);
	for (const block of runBlocks) {
		assert.equal(/\$\{\{/.test(block), false, `Untrusted interpolation in run block: ${block}`);
	}
});
