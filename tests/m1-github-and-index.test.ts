import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
	DEFAULT_GITHUB_USER_AGENT,
	GitHubProvider,
	GitHubProviderError,
	computeBlobUploadTimeoutMs,
	evaluateRemoteTreeMatch,
	formatGitHubUserAgent,
	sanitizeUserAgent,
} from '../src/adapters/github/github-provider';
import {
	GET_TIMEOUT_MS,
	MAX_TIMEOUT_MS,
	MIN_TIMEOUT_MS,
	WRITE_TIMEOUT_MS,
	executeGitHubHttpRequest,
	resolveHttpRequestTimeoutMs,
} from '../src/contracts/github-http-transport-core';
import {
	IndexCorruptedError,
	PublicationIndexService,
	type IndexStoragePort,
} from '../src/application/publication-index-service';
import { ContentPipeline } from '../src/application/content-pipeline';
import { SiteProfileService } from '../src/application/site-profile-service';
import type {
	ClockPort,
	HttpRequestOptions,
	HttpResponseData,
	HttpTransportPort,
	SecretCredentialPort,
	SiteProfileStorePort,
	VaultSourcePort,
	YamlCodecPort,
} from '../src/application/ports';
import {
	deriveReusableRemoteAssetBlobs,
	type GitHubPublishPayload,
	type GitPublishAssetEntry,
	type PublishProgressEvent,
} from '../src/contracts/git-provider';
import {
	createEmptyPublicationIndexFile,
	indexRecordKey,
	type PendingPublishIntentV1,
	type PublicationIndexRecordV2,
} from '../src/contracts/publication-index';
import {
	isSafeManifestId,
	resolvePluginDataFromDisk,
} from '../src/contracts/plugin-data-disk-fallback';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	parseAstroSiteProfileV1,
	parsePluginDataEnvelope,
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
	sha256Bytes,
	type ContentSha256,
	type GitBlobSha1,
	type PosixRelativePath,
} from '../src/domain/v422-types';

const T0 = asIsoUtcTimestamp('2026-12-15T10:00:00.000Z');
const T1 = asIsoUtcTimestamp('2026-12-15T10:15:00.000Z');
const SHA_NOTE = asContentSha256('1'.repeat(64));
const SHA_SNAP = asContentSha256('2'.repeat(64));
const SHA_ASSET = asContentSha256('3'.repeat(64));
const COMMIT_BASE = asGitCommitSha1('a'.repeat(40));
const COMMIT_NEXT = asGitCommitSha1('b'.repeat(40));
const COMMIT_PR_HEAD = asGitCommitSha1('c'.repeat(40));
const COMMIT_MERGED = asGitCommitSha1('d'.repeat(40));
const COMMIT_TARGET_ADV = asGitCommitSha1('e'.repeat(40));
const BLOB_OLD = asGitBlobSha1('1'.repeat(40));
const BLOB_DRIFT = asGitBlobSha1('2'.repeat(40));
const BLOB_MERGED = asGitBlobSha1('3'.repeat(40));
const VALID_PAT = 'github_pat_synthetic_test_token_value';

function computeGitBlobSha1Sync(bytes: Uint8Array): GitBlobSha1 {
	const digest = createHash('sha1')
		.update(`blob ${bytes.byteLength}\0`)
		.update(bytes)
		.digest('hex');
	return asGitBlobSha1(digest);
}

function makeFixedClock(): ClockPort {
	return {
		nowIso: () => T0,
		nowMs: () => Date.parse(T0),
	};
}

function makeProfile(overrides: Partial<AstroSiteProfileV1> = {}): AstroSiteProfileV1 {
	const parsed = parseAstroSiteProfileV1({
		...DEFAULT_ASTRO_SITE_PROFILE,
		targetRepo: 'horace/astro-blog',
		publishMode: 'direct',
		...overrides,
	});
	if (!parsed.ok) {
		throw new Error(`Invalid test profile: ${parsed.error}`);
	}
	return parsed.value;
}

function makeResponse(
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): HttpResponseData {
	const text = body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
	return {
		status,
		headers,
		text,
		json: body,
	};
}

class FakeHttpTransport implements HttpTransportPort {
	public readonly calls: HttpRequestOptions[] = [];

	public constructor(
		private readonly handler: (req: HttpRequestOptions, callIndex: number) => Promise<HttpResponseData> | HttpResponseData,
	) {}

	public async request(options: HttpRequestOptions): Promise<HttpResponseData> {
		this.calls.push(options);
		return this.handler(options, this.calls.length - 1);
	}
}

function issueSessionForPayload(
	registry: ConfirmationSessionRegistry,
	profile: AstroSiteProfileV1,
	remotePath: PosixRelativePath,
	markdownSha256: ContentSha256,
	markdownBlobSha1: GitBlobSha1,
	snapshotHash: ContentSha256,
	assets: readonly GitPublishAssetEntry[],
	sessionId = 'session-1',
): string {
	const [owner = '', repo = ''] = profile.targetRepo.split('/');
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
			{
				repoPath: remotePath,
				contentSha256: markdownSha256,
				gitBlobSha1: markdownBlobSha1,
			},
			...assets.map((asset) => ({
				repoPath: asset.targetRepoPath,
				contentSha256: asset.outputSha256,
				gitBlobSha1: asset.gitBlobSha1,
			})),
		],
		issuedAt: T0,
		expiresAt: T1,
	});
	return sessionId;
}

function makePayload(
	profile: AstroSiteProfileV1,
	registry: ConfirmationSessionRegistry,
	overrides: Partial<GitHubPublishPayload> = {},
): GitHubPublishPayload {
	const remotePath = overrides.remotePath ?? asPosixRelativePath('src/content/blog/hello.md');
	const markdownContent = overrides.markdownContent ?? '# Hello\n\nBody.\n';
	const markdownBlobSha1 = overrides.markdownBlobSha1 ?? computeGitBlobSha1Sync(new TextEncoder().encode(markdownContent));
	const assets = overrides.assets ?? [];
	const markdownSha256 = overrides.markdownSha256 ?? SHA_NOTE;
	const snapshotHash = overrides.snapshotHash ?? SHA_SNAP;
	const confirmationSessionId = overrides.confirmationSessionId ?? issueSessionForPayload(
		registry,
		profile,
		remotePath,
		markdownSha256,
		markdownBlobSha1,
		snapshotHash,
		assets,
		`session-${Math.random().toString(16).slice(2)}`,
	);

	return {
		profile,
		localVaultPath: asPosixRelativePath('Notes/Hello.md'),
		remotePath,
		markdownContent,
		markdownSha256,
		markdownBlobSha1,
		assets,
		baseCommitSha: COMMIT_BASE,
		expectedRemoteBlobSha: null,
		forceOverwriteConflict: false,
		commitMessage: 'Publish Hello',
		intentId: 'intent-12345678',
		snapshotHash,
		confirmationSessionId,
		...overrides,
	};
}

function makeFakeRecord(overrides: Partial<PublicationIndexRecordV2> = {}): PublicationIndexRecordV2 {
	return {
		localPath: asPosixRelativePath('Notes/Hello.md'),
		profileId: 'default-astro',
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/hello.md'),
		lastMergedBlobSha: BLOB_OLD,
		lastSubmittedBlobSha: BLOB_OLD,
		lastCommitSha: COMMIT_BASE,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
		lastVerifiedLive: null,
		history: [],
		...overrides,
	};
}

test('P1-00 & checkAccess handle empty repositories (404/409) and valid repo permissions', async () => {
	const profile = makeProfile();
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/hello.md');

	const transport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/repos/horace/astro-blog')) {
			return makeResponse(200, { default_branch: 'main', permissions: { push: true } }, { 'x-oauth-scopes': 'public_repo' });
		}
		if (req.url.includes('/git/ref/heads/main')) {
			return makeResponse(409, { message: 'Git Repository is empty.' });
		}
		throw new Error(`Unexpected request: ${req.method} ${req.url}`);
	});

	const provider = new GitHubProvider(transport, makeFixedClock(), registry);
	const access = await provider.checkAccess(profile, VALID_PAT);
	assert.equal(access.ok, true);
	if (access.ok) {
		assert.equal(access.targetBranchExists, false);
		assert.equal(access.canPush, true);
		assert.equal(access.isFineGrainedToken, true);
		assert.deepEqual(access.oauthScopes, ['public_repo']);
	}

	const sync = await provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, null);
	assert.equal(sync.kind, 'empty-repository');
	if (sync.kind === 'empty-repository') {
		assert.equal(sync.targetBranch, 'main');
		assert.equal(sync.repositoryVisibility, 'unavailable');
	}

	// 404 on branch ref also detects empty repository when repo metadata itself is readable.
	const transport404 = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/repos/horace/astro-blog')) {
			return makeResponse(200, { default_branch: 'main', permissions: { push: true } });
		}
		return makeResponse(404, { message: 'Not Found' });
	});
	const provider404 = new GitHubProvider(transport404, makeFixedClock(), registry);
	const sync404 = await provider404.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, null);
	assert.equal(sync404.kind, 'empty-repository');
	if (sync404.kind === 'empty-repository') {
		assert.equal(sync404.targetBranch, 'main');
		assert.equal(sync404.repositoryVisibility, 'unavailable');
	}
});

test('P1-01 Direct Push executes atomic blob+SHA verify+tree+commit(trailer)+PATCH(force:false) and aborts on blob SHA mismatch', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const markdownContent = '# Hello\n\nDirect body.\n';
	const markdownBlobSha1 = computeGitBlobSha1Sync(new TextEncoder().encode(markdownContent));
	const assetBytes = new Uint8Array([1, 2, 3, 4]);
	const assetBlobSha1 = computeGitBlobSha1Sync(assetBytes);
	const asset: GitPublishAssetEntry = {
		sourceVaultPath: asPosixRelativePath('Assets/img.png'),
		targetRepoPath: asPosixRelativePath('src/assets/blog/hello/img-11111111.png'),
		outputBytes: assetBytes,
		outputSha256: SHA_ASSET,
		gitBlobSha1: assetBlobSha1,
		transformKind: 'lossless-strip',
		iccRetained: true,
	};

	const transport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-base-1' } });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			const parsed = JSON.parse(String(req.body)) as { content: string };
			const expected = parsed.content === bytesToBase64(assetBytes) ? assetBlobSha1 : markdownBlobSha1;
			return makeResponse(201, { sha: expected });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + '1') });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: COMMIT_NEXT });
		}
		if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/main')) {
			return makeResponse(200, { object: { sha: COMMIT_NEXT } });
		}
		throw new Error(`Unexpected call: ${req.method} ${req.url}`);
	});

	const provider = new GitHubProvider(transport, makeFixedClock(), registry);
	const payload = makePayload(profile, registry, {
		markdownContent,
		markdownBlobSha1,
		assets: [asset],
		commitMessage: 'Publish Hello Note',
		intentId: 'intent-direct-01',
	});

	const res = await provider.publish(payload, VALID_PAT);
	assert.equal(res.status, 'succeeded-direct');
	if (res.status === 'succeeded-direct') {
		assert.equal(res.commitSha, COMMIT_NEXT);
		assert.equal(res.publishedBlobSha, markdownBlobSha1);
	}

	const commitReq = transport.calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/commits'));
	assert.ok(commitReq);
	const commitBody = JSON.parse(String(commitReq.body)) as { message: string; tree: string; parents: string[] };
	assert.ok(commitBody.message.endsWith('Baukasten-Publish-Id: intent-direct-01'));
	assert.deepEqual(commitBody.parents, [COMMIT_BASE]);

	const patchReq = transport.calls.find((call) => call.method === 'PATCH' && call.url.endsWith('/git/refs/heads/main'));
	assert.ok(patchReq);
	assert.deepEqual(JSON.parse(String(patchReq.body)), { sha: COMMIT_NEXT, force: false });

	// Blob SHA mismatch must abort immediately before tree/commit/ref writes.
	const badShaTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-base-1' } });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			return makeResponse(201, { sha: BLOB_DRIFT });
		}
		throw new Error(`Should not proceed after SHA mismatch: ${req.method} ${req.url}`);
	});
	const badProvider = new GitHubProvider(badShaTransport, makeFixedClock(), registry);
	const badRes = await badProvider.publish(makePayload(profile, registry, {
		markdownContent,
		markdownBlobSha1,
	}), VALID_PAT);
	assert.equal(badRes.status, 'failed');
	assert.equal(badShaTransport.calls.some((call) => call.url.endsWith('/git/trees') || call.url.endsWith('/git/commits')), false);
});

test('P1-02 & P1-03 checkRemoteSyncStatus handles NO_OP, C-07 asset collisions, baseline drift BEFORE No-Op, and first-time collisions with 0 writes', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/hello.md');
	const markdownContent = '# Hello\n';
	const noteSha = computeGitBlobSha1Sync(new TextEncoder().encode(markdownContent));
	const assetBytes = new Uint8Array([9, 8, 7]);
	const assetSha = computeGitBlobSha1Sync(assetBytes);
	const assetPath = asPosixRelativePath('src/assets/blog/hello/cover-12345678.png');
	const asset: GitPublishAssetEntry = {
		sourceVaultPath: asPosixRelativePath('Assets/cover.png'),
		targetRepoPath: assetPath,
		outputBytes: assetBytes,
		outputSha256: SHA_ASSET,
		gitBlobSha1: assetSha,
		transformKind: 'lossless-strip',
		iccRetained: true,
	};

	// P1-02: Ready direct matching note + assets -> NO_OP with 0 writes.
	const noopTransport = new FakeHttpTransport((req) => {
		assert.equal(req.method, 'GET');
		if (req.url.includes('/git/ref/heads/main')) {
			return makeResponse(200, { object: { sha: COMMIT_BASE } });
		}
		if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-1' } });
		}
		if (req.url.includes('/contents/src/content/blog/hello.md')) {
			return makeResponse(200, {
				type: 'file',
				path: remotePath,
				sha: noteSha,
				content: bytesToBase64(new TextEncoder().encode(markdownContent)),
			});
		}
		if (req.url.includes('/git/trees/tree-1')) {
			return makeResponse(200, {
				tree: [
					{ path: remotePath, type: 'blob', mode: '100644', sha: noteSha },
					{ path: assetPath, type: 'blob', mode: '100644', sha: assetSha },
				],
			});
		}
		throw new Error(`Unexpected GET: ${req.url}`);
	});

	const noopProvider = new GitHubProvider(noopTransport, makeFixedClock(), registry);
	const existing = makeFakeRecord({ lastMergedBlobSha: noteSha, lastSubmittedBlobSha: noteSha });
	const syncReady = await noopProvider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing);
	assert.equal(syncReady.kind, 'ready-direct');
	const match = evaluateRemoteTreeMatch(syncReady, noteSha, [asset]);
	assert.equal(match.isNoOp, true);
	assert.equal(match.assetCollisions.length, 0);
	assert.equal(noopTransport.calls.every((call) => call.method === 'GET'), true);

	// C-07: Asset path exists in remote tree with a different SHA -> collision surfaced before publish.
	const collidingAsset: GitPublishAssetEntry = { ...asset, gitBlobSha1: BLOB_DRIFT };
	const collisionMatch = evaluateRemoteTreeMatch(syncReady, noteSha, [collidingAsset]);
	assert.equal(collisionMatch.isNoOp, false);
	assert.equal(collisionMatch.assetCollisions.length, 1);
	assert.equal(collisionMatch.assetCollisions[0]?.remoteBlobSha, assetSha);

	// P1-03: Even when local note matches remote SHA (potential No-Op), baseline drift triggers CONFLICT FIRST!
	const driftedBaseline = makeFakeRecord({ lastMergedBlobSha: BLOB_OLD, lastSubmittedBlobSha: BLOB_OLD });
	const driftSync = await noopProvider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, driftedBaseline);
	assert.equal(driftSync.kind, 'conflict');
	if (driftSync.kind === 'conflict') {
		assert.equal(driftSync.conflictReason, 'REMOTE_BASELINE_DRIFT');
		assert.equal(driftSync.remoteBlobSha, noteSha);
		assert.equal(driftSync.expectedBaselineBlobSha, BLOB_OLD);
		assert.equal(driftSync.remoteContent, markdownContent);
	}

	// First-time publish when remote file already exists -> CONFLICT.
	const firstTimeConflict = await noopProvider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, null);
	assert.equal(firstTimeConflict.kind, 'conflict');
	if (firstTimeConflict.kind === 'conflict') {
		assert.equal(firstTimeConflict.conflictReason, 'REMOTE_FILE_ALREADY_EXISTS');
		assert.equal(firstTimeConflict.expectedBaselineBlobSha, null);
	}
});

test('P1-04..P1-08 & C-01 cover all PR creation, synchronous ref update, merge recovery, closed PR, branch deletion/drift, target advance, and branch collision scenarios', async () => {
	const profile = makeProfile({ publishMode: 'pr' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/hello.md');
	const remoteContent = '# Remote\n';
	const remoteSha = computeGitBlobSha1Sync(new TextEncoder().encode(remoteContent));

	// Scenario 1 + 8: Create new PR; stale baukasten/hello branch already exists -> creates baukasten/hello-<intentId8> without force-push.
	const createTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith('/git/ref/heads/baukasten/hello')) {
			return makeResponse(200, { object: { sha: COMMIT_BASE } });
		}
		if (req.method === 'GET' && req.url.endsWith('/git/ref/heads/baukasten/hello-intent-p')) {
			return makeResponse(404, { message: 'Not Found' });
		}
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-base' } });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			return makeResponse(201, { sha: remoteSha });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + '2') });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: COMMIT_NEXT });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/refs')) {
			return makeResponse(201, { ref: 'refs/heads/baukasten/hello-intent-p' });
		}
		if (req.method === 'POST' && req.url.endsWith('/pulls')) {
			return makeResponse(201, { number: 42, html_url: 'https://github.com/horace/astro-blog/pull/42' });
		}
		throw new Error(`Unexpected call: ${req.method} ${req.url}`);
	});

	const createProvider = new GitHubProvider(createTransport, makeFixedClock(), registry);
	const createRes = await createProvider.publish(makePayload(profile, registry, {
		remotePath,
		markdownContent: remoteContent,
		markdownBlobSha1: remoteSha,
		intentId: 'intent-pr-01',
	}), VALID_PAT);
	assert.equal(createRes.status, 'succeeded-pr');
	if (createRes.status === 'succeeded-pr') {
		assert.equal(createRes.prNumber, 42);
		assert.equal(createRes.prBranch, 'baukasten/hello-intent-p');
	}

	// Scenario 2 + 6: Open PR queries synchronous /git/ref/heads/{prBranch} (never /pulls/{n}/commits), detects target advancement, and updates PR cleanly.
	const openPrTransport = new FakeHttpTransport((req) => {
		if (req.url.includes('/pulls/42/commits')) {
			throw new Error('Must not rely on laggy /pulls/{number}/commits');
		}
		if (req.method === 'GET' && req.url.endsWith('/git/ref/heads/main')) {
			return makeResponse(200, { object: { sha: COMMIT_TARGET_ADV } });
		}
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_TARGET_ADV}`)) {
			return makeResponse(200, { sha: COMMIT_TARGET_ADV, tree: { sha: 'tree-main-adv' } });
		}
		if (req.method === 'GET' && req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_TARGET_ADV}`)) {
			return makeResponse(404, { message: 'Not Found' });
		}
		if (req.method === 'GET' && req.url.endsWith('/pulls/42')) {
			return makeResponse(200, {
				state: 'open',
				merged: false,
				head: { ref: 'baukasten/hello' },
				base: { sha: COMMIT_BASE },
			});
		}
		if (req.method === 'GET' && req.url.endsWith('/git/ref/heads/baukasten/hello')) {
			return makeResponse(200, { object: { sha: openPrHead } });
		}
		if (req.method === 'GET' && req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_PR_HEAD}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_OLD, content: bytesToBase64(new TextEncoder().encode('# Draft')) });
		}
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_PR_HEAD}`)) {
			return makeResponse(200, { sha: COMMIT_PR_HEAD, tree: { sha: 'tree-pr-cur' } });
		}
		if (req.method === 'GET' && req.url.endsWith('/git/trees/tree-pr-cur?recursive=1')) {
			return makeResponse(200, { tree: [{ path: remotePath, type: 'blob', mode: '100644', sha: BLOB_OLD }] });
		}
		if (req.method === 'GET' && req.url.endsWith(`/compare/${COMMIT_PR_HEAD}...${COMMIT_TARGET_ADV}`)) {
			return makeResponse(200, { status: 'ahead', ahead_by: 2, commits: [] });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			return makeResponse(201, { sha: remoteSha });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + '3') });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: COMMIT_NEXT });
		}
		if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/baukasten/hello')) {
			openPrHead = COMMIT_NEXT;
			return makeResponse(200, { object: { sha: COMMIT_NEXT } });
		}
		throw new Error(`Unexpected call: ${req.method} ${req.url}`);
	});
	let openPrHead = COMMIT_PR_HEAD;
	const openPrProvider = new GitHubProvider(openPrTransport, makeFixedClock(), registry);
	const trackedOpenPr = makeFakeRecord({
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: BLOB_OLD,
		lastCommitSha: COMMIT_PR_HEAD,
		lastPrNumber: 42,
		prBranch: 'baukasten/hello',
		prHeadSha: COMMIT_PR_HEAD,
	});
	const openPrSync = await openPrProvider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, trackedOpenPr);
	assert.equal(openPrSync.kind, 'ready-pr');
	if (openPrSync.kind === 'ready-pr') {
		assert.equal(openPrSync.targetAdvancementNotice, true);
		assert.equal(openPrSync.existingOpenPr?.prNumber, 42);
		assert.equal(openPrSync.existingOpenPr?.prHeadSha, COMMIT_PR_HEAD);
	}
	const updatePrRes = await openPrProvider.publish(makePayload(profile, registry, {
		remotePath,
		markdownContent: remoteContent,
		markdownBlobSha1: remoteSha,
		baseCommitSha: COMMIT_PR_HEAD,
		existingPrBranch: 'baukasten/hello',
		existingPrNumber: 42,
	}), VALID_PAT);
	assert.equal(updatePrRes.status, 'succeeded-pr');
	if (updatePrRes.status === 'succeeded-pr') {
		assert.equal(updatePrRes.prHeadSha, COMMIT_NEXT);
	}

	// Scenario 5: Open PR branch modified externally or deleted -> CONFLICT.
	const prDriftTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_BASE } });
		if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-main' } });
		if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_BASE}`)) return makeResponse(404, { message: 'Not Found' });
		if (req.url.endsWith('/pulls/42')) return makeResponse(200, { state: 'open', merged: false, head: { ref: 'baukasten/hello' } });
		if (req.url.endsWith('/git/ref/heads/baukasten/hello')) {
			return prDeleted ? makeResponse(404, { message: 'Not Found' }) : makeResponse(200, { object: { sha: COMMIT_NEXT } });
		}
		if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_NEXT}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_DRIFT, content: bytesToBase64(new TextEncoder().encode('# External')) });
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	let prDeleted = false;
	const prDriftProvider = new GitHubProvider(prDriftTransport, makeFixedClock(), registry);
	const prExternalEdit = await prDriftProvider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, trackedOpenPr);
	assert.equal(prExternalEdit.kind, 'conflict');
	if (prExternalEdit.kind === 'conflict') {
		assert.equal(prExternalEdit.conflictReason, 'PR_BRANCH_EXTERNAL_MODIFICATION');
	}
	prDeleted = true;
	const prBranchDeleted = await prDriftProvider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, trackedOpenPr);
	assert.equal(prBranchDeleted.kind, 'conflict');
	if (prBranchDeleted.kind === 'conflict') {
		assert.equal(prBranchDeleted.conflictReason, 'PR_BRANCH_DELETED');
	}

	// Scenarios 3, 4, 7 (C-01): Squash-merged PR recovers merge_commit_sha baseline; post-merge drift -> CONFLICT; unreachable merge_commit_sha -> CONFLICT; closed unmerged preserves lastMergedBlobSha.
	let targetBlobAtMain = BLOB_MERGED;
	let mergeCommitStatus = 200;
	let prStatePayload: Record<string, unknown> = {
		state: 'closed',
		merged: true,
		merge_commit_sha: COMMIT_MERGED,
		head: { ref: 'baukasten/hello' },
	};
	const mergeC01Transport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_TARGET_ADV } });
		if (req.url.endsWith(`/git/commits/${COMMIT_TARGET_ADV}`)) return makeResponse(200, { sha: COMMIT_TARGET_ADV, tree: { sha: 'tree-main-2' } });
		if (req.url.endsWith('/git/trees/tree-main-2?recursive=1')) {
			return makeResponse(200, { tree: [{ path: remotePath, type: 'blob', mode: '100644', sha: targetBlobAtMain }] });
		}
		if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_TARGET_ADV}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: targetBlobAtMain, content: bytesToBase64(new TextEncoder().encode('# Merged')) });
		}
		if (req.url.endsWith('/pulls/42')) {
			return makeResponse(200, prStatePayload);
		}
		if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_MERGED}`)) {
			return mergeCommitStatus === 200
				? makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_MERGED, content: bytesToBase64(new TextEncoder().encode('# Merged')) })
				: makeResponse(mergeCommitStatus, { message: 'No commit found' });
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	const mergeC01Provider = new GitHubProvider(mergeC01Transport, makeFixedClock(), registry);

	// 3a: Clean squash-merged PR promotes merge_commit_sha blob SHA and clears PR tracking.
	const cleanMergedSync = await mergeC01Provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, trackedOpenPr);
	assert.equal(cleanMergedSync.kind, 'ready-pr');
	if (cleanMergedSync.kind === 'ready-pr') {
		assert.equal(cleanMergedSync.recoveredBaseline?.kind, 'pr-merged');
		if (cleanMergedSync.recoveredBaseline?.kind === 'pr-merged') {
			assert.equal(cleanMergedSync.recoveredBaseline.promotedMergedBlobSha, BLOB_MERGED);
			assert.equal(cleanMergedSync.recoveredBaseline.updatedRecord.lastPrNumber, null);
			assert.equal(cleanMergedSync.recoveredBaseline.updatedRecord.lastMergedBlobSha, BLOB_MERGED);
		}
	}

	// 3b (Scenario 7): Target modified externally AFTER squash merge -> CONFLICT with recoveredBaseline.
	targetBlobAtMain = BLOB_DRIFT;
	const postMergeConflict = await mergeC01Provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, trackedOpenPr);
	assert.equal(postMergeConflict.kind, 'conflict');
	if (postMergeConflict.kind === 'conflict') {
		assert.equal(postMergeConflict.conflictReason, 'POST_MERGE_EXTERNAL_MODIFICATION_DETECTED');
		assert.equal(postMergeConflict.expectedBaselineBlobSha, BLOB_MERGED);
		assert.equal(postMergeConflict.recoveredBaseline?.kind, 'pr-merged');
	}

	// 3c: Unreachable merge_commit_sha (404 / 422) fails closed as CONFLICT.
	for (const failStatus of [404, 422]) {
		mergeCommitStatus = failStatus;
		const unreachable = await mergeC01Provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, trackedOpenPr);
		assert.equal(unreachable.kind, 'conflict');
		if (unreachable.kind === 'conflict') {
			assert.equal(unreachable.conflictReason, 'MERGE_COMMIT_UNREACHABLE');
		}
	}

	// 4: Closed unmerged PR preserves lastMergedBlobSha untouched and clears active PR fields.
	targetBlobAtMain = BLOB_OLD;
	prStatePayload = { state: 'closed', merged: false, merge_commit_sha: null, head: { ref: 'baukasten/hello' } };
	const priorMergedRecord = makeFakeRecord({
		lastMergedBlobSha: BLOB_OLD,
		lastSubmittedBlobSha: BLOB_DRIFT,
		lastPrNumber: 42,
		prBranch: 'baukasten/hello',
		prHeadSha: COMMIT_PR_HEAD,
	});
	const closedUnmerged = await mergeC01Provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, priorMergedRecord);
	assert.equal(closedUnmerged.kind, 'ready-pr');
	if (closedUnmerged.kind === 'ready-pr') {
		assert.equal(closedUnmerged.recoveredBaseline?.kind, 'pr-closed');
		assert.equal(closedUnmerged.recoveredBaseline?.updatedRecord.lastMergedBlobSha, BLOB_OLD);
		assert.equal(closedUnmerged.recoveredBaseline?.updatedRecord.lastPrNumber, null);
	}
});

test('P1-09..P1-11 (C-06) pendingPublish WAL reconciliation, bounded scan cap, zero write retry, and verifyCommitBySha', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/hello.md');
	const intentId = 'intent-c06-99';

	const pending: PendingPublishIntentV1 = {
		intentId,
		publishMode: 'direct',
		targetRepo: profile.targetRepo,
		targetBranch: 'main',
		remotePath,
		expectedBlobSha: BLOB_MERGED,
		snapshotHash: SHA_SNAP,
		prBranch: null,
		startedAt: T0,
		baseCommitSha: COMMIT_BASE,
	};
	const pendingRecord = makeFakeRecord({ pendingPublish: pending });

	// Pre-check short-circuits immediately to reconciliation-required with 0 API calls.
	const zeroCallTransport = new FakeHttpTransport(() => {
		throw new Error('Should not make network calls when pendingPublish exists');
	});
	const zeroCallProvider = new GitHubProvider(zeroCallTransport, makeFixedClock(), registry);
	const preCheck = await zeroCallProvider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, pendingRecord);
	assert.equal(preCheck.kind, 'reconciliation-required');
	assert.equal(zeroCallTransport.calls.length, 0);

	// PATCH timeout/error produces reconciliation-required with ZERO write retries!
	const patchTimeoutTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-base' } });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			return makeResponse(201, { sha: BLOB_MERGED });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + '4') });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: COMMIT_NEXT });
		}
		if (req.method === 'PATCH') {
			throw new Error('Request timed out after 30000 ms');
		}
		throw new Error(`Unexpected: ${req.method} ${req.url}`);
	});
	const timeoutProvider = new GitHubProvider(patchTimeoutTransport, makeFixedClock(), registry);
	const timeoutResult = await timeoutProvider.publish(makePayload(profile, registry, {
		markdownBlobSha1: BLOB_MERGED,
		intentId,
	}), VALID_PAT);
	assert.equal(timeoutResult.status, 'reconciliation-required');
	assert.equal(patchTimeoutTransport.calls.filter((call) => call.method === 'PATCH').length, 1);

	// Case 1: head === base -> not-found-cleared.
	const headMatchesBase = new GitHubProvider(
		new FakeHttpTransport(() => makeResponse(200, { object: { sha: COMMIT_BASE } })),
		makeFixedClock(),
		registry,
	);
	const clearedOutcome = await headMatchesBase.reconcilePending(profile, VALID_PAT, pendingRecord);
	assert.equal(clearedOutcome.status, 'not-found-cleared');

	// Case 2: compare hit (15 commits) -> committed-and-merged.
	const compareCommits = Array.from({ length: 15 }, (_, index) => ({
		sha: index === 14 ? COMMIT_NEXT : asGitCommitSha1(`${(index % 9) + 1}`.repeat(40)),
		commit: {
			message: index === 14 ? `Publish note\n\nBaukasten-Publish-Id: ${intentId}` : `Other commit ${index}`,
		},
	}));
	const compareHitProvider = new GitHubProvider(
		new FakeHttpTransport((req) => {
			assert.equal(req.method, 'GET');
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_NEXT } });
			if (req.url.includes(`/compare/${COMMIT_BASE}...${COMMIT_NEXT}`)) {
				return makeResponse(200, { status: 'ahead', ahead_by: 15, commits: compareCommits });
			}
			if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_NEXT}`)) {
				return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_MERGED, content: bytesToBase64(new TextEncoder().encode('# Sync')) });
			}
			throw new Error(`Unexpected: ${req.url}`);
		}),
		makeFixedClock(),
		registry,
	);
	const compareHit = await compareHitProvider.reconcilePending(profile, VALID_PAT, pendingRecord);
	assert.equal(compareHit.status, 'committed-and-merged');
	if (compareHit.status === 'committed-and-merged') {
		assert.equal(compareHit.commitSha, COMMIT_NEXT);
		assert.equal(compareHit.blobSha, BLOB_MERGED);
	}

	// Case 3: bounded 3-page / 90-commit fallback hit on page 3 when ahead_by > 250.
	const makePage = (pageNum: number, includeMatchAtLast: boolean) => Array.from({ length: 30 }, (_, idx) => ({
		sha: includeMatchAtLast && idx === 29 ? COMMIT_NEXT : asGitCommitSha1(`${pageNum}${idx}`.padEnd(40, '0').slice(0, 40)),
		commit: {
			message: includeMatchAtLast && idx === 29 ? `Msg\n\nBaukasten-Publish-Id: ${intentId}` : 'Unrelated',
			committer: { date: '2026-12-15T10:01:00.000Z' },
		},
	}));
	const paginatedProvider = new GitHubProvider(
		new FakeHttpTransport((req) => {
			assert.equal(req.method, 'GET');
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_TARGET_ADV } });
			if (req.url.includes('/compare/')) return makeResponse(200, { status: 'ahead', ahead_by: 300, commits: [] });
			if (req.url.includes('page=1')) return makeResponse(200, makePage(1, false));
			if (req.url.includes('page=2')) return makeResponse(200, makePage(2, false));
			if (req.url.includes('page=3')) return makeResponse(200, makePage(3, true));
			if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_NEXT}`)) {
				return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_MERGED, content: bytesToBase64(new TextEncoder().encode('# Sync')) });
			}
			throw new Error(`Unexpected: ${req.url}`);
		}),
		makeFixedClock(),
		registry,
	);
	const page3Hit = await paginatedProvider.reconcilePending(profile, VALID_PAT, pendingRecord);
	assert.equal(page3Hit.status, 'committed-and-merged');

	// Case 4: >90 commits without match -> unresolved-reconciliation-required with 0 writes.
	const unresolvedTransport = new FakeHttpTransport((req) => {
		assert.equal(req.method, 'GET');
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_TARGET_ADV } });
		if (req.url.includes('/compare/')) return makeResponse(200, { status: 'ahead', ahead_by: 300, commits: [] });
		if (req.url.includes('page=1')) return makeResponse(200, makePage(1, false));
		if (req.url.includes('page=2')) return makeResponse(200, makePage(2, false));
		if (req.url.includes('page=3')) return makeResponse(200, makePage(3, false));
		throw new Error(`Unexpected: ${req.url}`);
	});
	const unresolvedProvider = new GitHubProvider(unresolvedTransport, makeFixedClock(), registry);
	const unresolved = await unresolvedProvider.reconcilePending(profile, VALID_PAT, pendingRecord);
	assert.equal(unresolved.status, 'unresolved-reconciliation-required');
	if (unresolved.status === 'unresolved-reconciliation-required') {
		assert.equal(unresolved.pagesFetched, 3);
		assert.equal(unresolved.commitsScanned, 90);
		assert.equal(unresolved.historyUrl, 'https://github.com/horace/astro-blog/commits/main');
	}
	assert.equal(unresolvedTransport.calls.every((call) => call.method === 'GET'), true);

	// verifyCommitBySha validates manual pasted commit SHA against GitHub before index update.
	const verifyTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith(`/commits/${COMMIT_NEXT}`)) {
			return makeResponse(200, { sha: COMMIT_NEXT, html_url: `https://github.com/horace/astro-blog/commit/${COMMIT_NEXT}` });
		}
		if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_NEXT}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_MERGED, content: bytesToBase64(new TextEncoder().encode('# Sync')) });
		}
		return makeResponse(404, { message: 'Not Found' });
	});
	const verifyProvider = new GitHubProvider(verifyTransport, makeFixedClock(), registry);
	const verified = await verifyProvider.verifyCommitBySha(profile, VALID_PAT, COMMIT_NEXT, remotePath);
	assert.equal(verified.ok, true);
	if (verified.ok) {
		assert.equal(verified.blobSha, BLOB_MERGED);
	}
	const notFoundCommit = await verifyProvider.verifyCommitBySha(profile, VALID_PAT, COMMIT_PR_HEAD, remotePath);
	assert.equal(notFoundCommit.ok, false);
});

test('GitHubProvider enforces path protection, OAuth scope bans, confirmation session pins, GET-only retries, and token redaction', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const zeroCallTransport = new FakeHttpTransport(() => {
		throw new Error('Should not execute HTTP request');
	});
	const zeroProvider = new GitHubProvider(zeroCallTransport, makeFixedClock(), registry);

	// 1. Protected .github/workflows path rejected with 0 API calls.
	await assert.rejects(
		() => zeroProvider.checkRemoteSyncStatus(profile, VALID_PAT, asPosixRelativePath('.github/workflows/ci.yml'), null),
		(err: unknown) => err instanceof GitHubProviderError && err.code === 'validation-error',
	);
	assert.equal(zeroCallTransport.calls.length, 0);

	// 2. Missing / mismatched / replayed ConfirmationSession rejects with 0 API calls.
	const payload = makePayload(profile, registry, {
		confirmationSessionId: 'missing-session',
	});
	const unconfirmed = await zeroProvider.publish(payload, VALID_PAT);
	assert.equal(unconfirmed.status, 'failed');
	assert.equal(zeroCallTransport.calls.length, 0);

	// 3. Forbidden x-oauth-scopes: workflow fails closed with forbidden-scope and zero writes.
	const scopeTransport = new FakeHttpTransport(() =>
		makeResponse(200, { default_branch: 'main', permissions: { push: true } }, { 'x-oauth-scopes': 'repo, workflow' }),
	);
	const scopeProvider = new GitHubProvider(scopeTransport, makeFixedClock(), registry);
	const scopeRes = await scopeProvider.checkAccess(profile, 'ghp_classic_synthetic_token');
	assert.equal(scopeRes.ok, false);
	if (!scopeRes.ok) {
		assert.equal(scopeRes.code, 'forbidden-scope');
		assert.deepEqual(scopeRes.forbiddenScopes, ['workflow']);
	}

	// 4. Bounded GET retries on 503 (max 3 attempts), zero retries on 401/404, zero token leak in error summaries.
	let get503Count = 0;
	const retryTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) {
			get503Count += 1;
			return makeResponse(503, { message: `Upstream error with ${VALID_PAT}` });
		}
		return makeResponse(401, { message: `Bad credentials ${VALID_PAT}` });
	});
	const retryProvider = new GitHubProvider(retryTransport, makeFixedClock(), registry);
	await assert.rejects(
		() => retryProvider.checkRemoteSyncStatus(profile, VALID_PAT, asPosixRelativePath('src/content/blog/a.md'), null),
		(err: unknown) => {
			assert.ok(err instanceof GitHubProviderError);
			assert.equal(err.message.includes(VALID_PAT), false);
			return true;
		},
	);
	assert.equal(get503Count, 3);

	const auth401Transport = new FakeHttpTransport(() => makeResponse(401, { message: `Unauthorized ${VALID_PAT}` }));
	const auth401Provider = new GitHubProvider(auth401Transport, makeFixedClock(), registry);
	const authRes = await auth401Provider.checkAccess(profile, VALID_PAT);
	assert.equal(authRes.ok, false);
	assert.equal(auth401Transport.calls.length, 1);
	if (!authRes.ok) {
		assert.equal(authRes.code, 'unauthorized');
		assert.equal(authRes.summary.includes(VALID_PAT), false);
	}
});

test('ERRATA-02 PublicationIndexService manages backups, EBUSY retries, failover, dual-corrupt lock, rename rekey, relink, and slug map', async () => {
	let primary: string | null = null;
	let backup: string | null = null;
	let ebusyFailuresRemaining = 0;
	const sleepDelays: number[] = [];

	class BusyFileError extends Error {
		public readonly code = 'EBUSY';
	}

	const storage: IndexStoragePort = {
		readPrimary: async () => primary,
		readBackup: async () => backup,
		writeBackup: async (content) => {
			backup = content;
		},
		writePrimary: async (content) => {
			if (ebusyFailuresRemaining > 0) {
				ebusyFailuresRemaining -= 1;
				throw new BusyFileError('EBUSY: resource busy');
			}
			primary = content;
		},
	};

	const service = new PublicationIndexService(storage, {
		sleep: async (ms) => {
			sleepDelays.push(ms);
		},
		clock: makeFixedClock(),
	});

	// Fresh start returns empty index.
	const initial = await service.loadWithStatus();
	assert.deepEqual(initial, { index: createEmptyPublicationIndexFile(), recoveredFromBackup: false, migratedFromV1: false });

	// Upsert #1 writes primary; Upsert #2 backs up valid primary to .bak first and retries 3x EBUSY [100, 300, 800].
	const noteA = asPosixRelativePath('Notes/Public/Alpha.md');
	const recA = makeFakeRecord({
		localPath: noteA,
		remotePath: asPosixRelativePath('src/content/blog/alpha.md'),
		lastMergedBlobSha: BLOB_OLD,
	});
	await service.upsertRecord(recA);
	assert.ok(primary !== null);
	assert.equal(backup, null);

	ebusyFailuresRemaining = 3;
	const noteB = asPosixRelativePath('Notes/Public/Beta.md');
	const recB = makeFakeRecord({
		localPath: noteB,
		remotePath: asPosixRelativePath('src/content/blog/2026/beta.md'),
		lastMergedBlobSha: null,
		lastCommitSha: null,
	});
	await service.upsertRecord(recB);
	assert.deepEqual(sleepDelays, [100, 300, 800]);
	assert.ok(backup !== null);
	assert.equal(JSON.parse(backup).records[indexRecordKey(noteA, 'default-astro')].remotePath, 'src/content/blog/alpha.md');

	// Automatic .bak failover when primary is corrupted; next persist does NOT overwrite .bak with corrupted primary.
	const savedBackupBeforeCorrupt = backup;
	primary = '{corrupted json';
	const recovered = await service.loadWithStatus();
	assert.equal(recovered.recoveredFromBackup, true);
	assert.ok(recovered.index.records[indexRecordKey(noteA, 'default-astro')]);

	// Rekey on rename preserves remotePath and baselines.
	const renamedA = asPosixRelativePath('Notes/Public/Alpha Renamed.md');
	const rekeyed = await service.rekeyOnRename(noteA, renamedA);
	assert.equal(rekeyed, true);
	assert.equal(backup, savedBackupBeforeCorrupt);
	assert.equal(await service.getRecord(noteA, 'default-astro'), null);
	const movedRec = await service.getRecord(renamedA, 'default-astro');
	assert.equal(movedRec?.remotePath, 'src/content/blog/alpha.md');
	assert.equal(movedRec?.lastMergedBlobSha, BLOB_OLD);

	// Manual relink + published slug map (excludes unpublished draft recB).
	const profile = makeProfile({ siteBase: '/notes/' });
	await service.manualRelink({
		localPath: renamedA,
		remotePath: asPosixRelativePath('src/content/blog/custom-alpha.md'),
		profile,
		recoveredMergedBlobSha: BLOB_MERGED,
	});
	const slugMap = await service.buildPublishedSlugMap(profile);
	assert.equal(slugMap.get('Alpha Renamed'), '/notes/custom-alpha/');
	assert.equal(slugMap.get('Notes/Public/Alpha Renamed'), '/notes/custom-alpha/');
	assert.equal(slugMap.get('Beta'), undefined);

	// Dual-corrupt fail-closed lock: files preserved untouched and IndexCorruptedError thrown; subsequent writes refused.
	primary = '{bad primary';
	backup = '{bad backup';
	await assert.rejects(() => service.loadWithStatus(), IndexCorruptedError);
	assert.equal(primary, '{bad primary');
	assert.equal(backup, '{bad backup');
	await assert.rejects(() => service.upsertRecord(recB), IndexCorruptedError);
	assert.equal(primary, '{bad primary');
});

test('SiteProfileService fails closed on corrupted data, preserves legacyQueueArchive, and isolates PAT storage', async () => {
	let storedRaw: unknown = { schemaVersion: 1, queue: [{ sourcePath: 'Notes/Legacy.md', queuedAt: T0 }] };
	const storedSecrets = new Map<string, string>();

	const store: SiteProfileStorePort = {
		loadEnvelope: async (): Promise<PluginDataLoadResult> => parsePluginDataEnvelope(storedRaw),
		saveEnvelope: async (envelope: PluginSettingsEnvelopeV4): Promise<void> => {
			storedRaw = envelope;
		},
	};
	const secrets: SecretCredentialPort = {
		getGitHubPat: async (profileId) => storedSecrets.get(profileId) ?? null,
		setGitHubPat: async (profileId, token) => {
			storedSecrets.set(profileId, token);
		},
		clearGitHubPat: async (profileId) => {
			storedSecrets.delete(profileId);
		},
	};

	const service = new SiteProfileService(store, secrets);
	assert.equal((await service.loadState()).kind, 'legacy-v1');
	assert.equal(await service.getActiveProfile(), null);

	const profile = makeProfile({ targetRepo: 'horace/astro-blog' });
	await service.saveProfile(profile);
	const afterSave = storedRaw as PluginSettingsEnvelopeV4;
	assert.equal(afterSave.schemaVersion, 4);
	assert.equal(afterSave.activeProfileId, profile.profileId);
	assert.deepEqual(afterSave.profiles, [profile]);
	assert.deepEqual(afterSave.legacyQueueArchive, { schemaVersion: 1, queue: [{ sourcePath: 'Notes/Legacy.md', queuedAt: T0 }] });

	// PAT management delegates exclusively to SecretCredentialPort and never touches data.json.
	assert.equal(await service.getPatPresence(profile.profileId), false);
	const badPat = await service.savePat(profile.profileId, 'Bearer ghp_wrong');
	assert.equal(badPat.ok, false);
	const goodPat = await service.savePat(profile.profileId, `  ${VALID_PAT}  `);
	assert.deepEqual(goodPat, { ok: true, isFineGrained: true });
	assert.equal(await service.getPatPresence(profile.profileId), true);
	assert.equal(JSON.stringify(storedRaw).includes(VALID_PAT), false);
	await service.clearPat(profile.profileId);
	assert.equal(await service.getPatPresence(profile.profileId), false);

	// Corrupted envelope never fabricates default profile and refuses overwrite.
	storedRaw = { schemaVersion: 99, corrupted: true };
	assert.equal(await service.getActiveProfile(), null);
	await assert.rejects(() => service.saveProfile(profile), /newer than this version|corrupted/i);
});

test('G4 regression: resolvePluginDataFromDisk and isSafeManifestId fail closed for malformed, empty, or unreadable data.json', async () => {
	const profile = makeProfile({ targetRepo: 'horace/astro-blog' });
	const dataPath = 'vault-cfg/plugins/baukasten-press/data.json';
	const secrets: SecretCredentialPort = {
		getGitHubPat: async () => null,
		setGitHubPat: async () => {},
		clearGitHubPat: async () => {},
	};

	// Safe vs unsafe manifest IDs.
	assert.equal(isSafeManifestId('baukasten-press'), true);
	for (const unsafeId of ['', '.', '..', 'a/b', 'a\\b', 'bad..id', 'bad\nid', 'bad\0id']) {
		assert.equal(isSafeManifestId(unsafeId), false, `expected unsafe manifest id: ${JSON.stringify(unsafeId)}`);
	}

	// Absent file returns null so caller falls back to parsePluginDataEnvelope(rawData).
	const absentResult = await resolvePluginDataFromDisk({
		exists: async () => false,
		read: async () => {
			throw new Error('read must not be called when file does not exist');
		},
	}, dataPath);
	assert.equal(absentResult, null);

	// Literal JSON null on disk fails closed as corrupted (never silently treated as fresh-empty).
	const literalNullResult = await resolvePluginDataFromDisk({
		exists: async () => true,
		read: async () => 'null',
	}, dataPath);
	assert.equal(literalNullResult?.kind, 'corrupted');

	// Valid v3 JSON returns v3 envelope.
	const validV3Json = JSON.stringify({
		schemaVersion: 3,
		activeProfile: profile,
	});
	const validV3Result = await resolvePluginDataFromDisk({
		exists: async () => true,
		read: async () => validV3Json,
	}, dataPath);
	assert.equal(validV3Result?.kind, 'v3');
	if (validV3Result?.kind === 'v3') {
		assert.deepEqual(validV3Result.envelope.activeProfile, profile);
	}

	// Corrupted outcomes (empty/whitespace, malformed JSON, unsupported schema, exists throws, read throws).
	const corruptedCases: Array<{ readonly label: string; readonly run: () => Promise<PluginDataLoadResult | null>; readonly expectRawDataNull?: boolean }> = [
		{
			label: 'empty',
			run: () => resolvePluginDataFromDisk({ exists: async () => true, read: async () => '' }, dataPath),
		},
		{
			label: 'whitespace',
			run: () => resolvePluginDataFromDisk({ exists: async () => true, read: async () => '   \n\t  ' }, dataPath),
		},
		{
			label: 'malformed-json',
			run: () => resolvePluginDataFromDisk({ exists: async () => true, read: async () => '{not-valid-json' }, dataPath),
			expectRawDataNull: true,
		},
		{
			label: 'unsupported-schema',
			run: () => resolvePluginDataFromDisk({ exists: async () => true, read: async () => JSON.stringify({ schemaVersion: 99 }) }, dataPath),
		},
		{
			label: 'exists-throws',
			run: () => resolvePluginDataFromDisk({
				exists: async () => {
					throw new Error('EACCES inspecting data.json');
				},
				read: async () => '{}',
			}, dataPath),
			expectRawDataNull: true,
		},
		{
			label: 'read-throws',
			run: () => resolvePluginDataFromDisk({
				exists: async () => true,
				read: async () => {
					throw new Error('EACCES reading data.json');
				},
			}, dataPath),
			expectRawDataNull: true,
		},
	];

	for (const testCase of corruptedCases) {
		const loaded = await testCase.run();
		assert.ok(loaded !== null, testCase.label);
		assert.equal(loaded.kind, 'corrupted', testCase.label);
		if (testCase.expectRawDataNull && loaded.kind === 'corrupted') {
			assert.equal(loaded.rawData, null, testCase.label);
		}

		let saveCalls = 0;
		const service = new SiteProfileService({
			loadEnvelope: async () => loaded,
			saveEnvelope: async () => {
				saveCalls += 1;
			},
		}, secrets);
		assert.equal(await service.getActiveProfile(), null, testCase.label);
		await assert.rejects(() => service.saveProfile(profile), /corrupted/i, testCase.label);
		assert.equal(saveCalls, 0, testCase.label);
	}
});

test('R3 Defects 4 & 5 (C-01 / C-06): reconcilePending scans deterministic fallback PR branch, refuses expectedBlobSha fabrication, and reads pr-merged strictly from merge_commit_sha', async () => {
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/hello.md');
	const prProfile = makeProfile({ publishMode: 'pr' });
	const directProfile = makeProfile({ publishMode: 'direct' });
	const intentId = '12345678-aaaa-4bbb-8ccc-dddddddddddd';

	// Defect 4a: Primary PR branch collides with unrelated history, while deterministic fallback branch baukasten/hello-12345678 has our commit but no PR yet -> must NOT return not-found-cleared.
	const fallbackUnresolvedTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/baukasten/hello')) {
			return makeResponse(200, { object: { sha: COMMIT_TARGET_ADV } });
		}
		if (req.url.endsWith(`/compare/${COMMIT_BASE}...${COMMIT_TARGET_ADV}`)) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: COMMIT_TARGET_ADV, commit: { message: 'Unrelated colliding branch commit' } }],
			});
		}
		if (req.url.endsWith('/git/ref/heads/baukasten/hello-12345678')) {
			return makeResponse(200, { object: { sha: COMMIT_PR_HEAD } });
		}
		if (req.url.endsWith(`/compare/${COMMIT_BASE}...${COMMIT_PR_HEAD}`)) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: COMMIT_PR_HEAD, commit: { message: `Publish\n\nBaukasten-Publish-Id: ${intentId}` } }],
			});
		}
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fhello-12345678')) {
			return makeResponse(200, []);
		}
		throw new Error(`Unexpected: ${req.method} ${req.url}`);
	});
	const fallbackPendingRecord = makeFakeRecord({
		pendingPublish: {
			intentId,
			publishMode: 'pr',
			targetRepo: prProfile.targetRepo,
			targetBranch: prProfile.targetBranch,
			remotePath,
			expectedBlobSha: BLOB_DRIFT,
			snapshotHash: SHA_SNAP,
			prBranch: 'baukasten/hello',
			startedAt: T0,
			baseCommitSha: COMMIT_BASE,
		},
	});
	const fallbackProvider = new GitHubProvider(fallbackUnresolvedTransport, makeFixedClock(), registry);
	const fallbackUnresolved = await fallbackProvider.reconcilePending(prProfile, VALID_PAT, fallbackPendingRecord);
	assert.equal(fallbackUnresolved.status, 'unresolved-reconciliation-required');
	if (fallbackUnresolved.status === 'unresolved-reconciliation-required') {
		assert.equal(fallbackUnresolved.historyUrl.endsWith('/commits/baukasten/hello-12345678'), true);
	}

	// Defect 4b: Open PR on deterministic fallback branch reconciles to pr-open with fallback prBranch and verified remote blobSha.
	const fallbackOpenPrTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/baukasten/hello')) {
			return makeResponse(404, { message: 'Not Found' });
		}
		if (req.url.endsWith('/git/ref/heads/baukasten/hello-12345678')) {
			return makeResponse(200, { object: { sha: COMMIT_PR_HEAD } });
		}
		if (req.url.endsWith(`/compare/${COMMIT_BASE}...${COMMIT_PR_HEAD}`)) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: COMMIT_PR_HEAD, commit: { message: `Publish\n\nBaukasten-Publish-Id: ${intentId}` } }],
			});
		}
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fhello-12345678')) {
			return makeResponse(200, [{
				number: 77,
				state: 'open',
				merged: false,
				merge_commit_sha: null,
				head: { ref: 'baukasten/hello-12345678', sha: COMMIT_PR_HEAD, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: COMMIT_BASE },
			}]);
		}
		if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_PR_HEAD}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_DRIFT, content: bytesToBase64(new TextEncoder().encode('# Hello')) });
		}
		throw new Error(`Unexpected: ${req.method} ${req.url}`);
	});
	const fallbackOpenPr = await new GitHubProvider(fallbackOpenPrTransport, makeFixedClock(), registry)
		.reconcilePending(prProfile, VALID_PAT, fallbackPendingRecord);
	assert.equal(fallbackOpenPr.status, 'pr-open');
	if (fallbackOpenPr.status === 'pr-open') {
		assert.equal(fallbackOpenPr.prNumber, 77);
		assert.equal(fallbackOpenPr.prBranch, 'baukasten/hello-12345678');
		assert.equal(fallbackOpenPr.blobSha, BLOB_DRIFT);
	}

	// Defect 5a: Direct reconcile where matched commit does NOT contain remotePath must fail closed (never fabricate expectedBlobSha).
	const missingFileDirectTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) {
			return makeResponse(200, { object: { sha: COMMIT_NEXT } });
		}
		if (req.url.endsWith(`/compare/${COMMIT_BASE}...${COMMIT_NEXT}`)) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: COMMIT_NEXT, commit: { message: `Publish\n\nBaukasten-Publish-Id: ${intentId}` } }],
			});
		}
		if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_NEXT}`)) {
			return makeResponse(404, { message: 'Not Found' });
		}
		throw new Error(`Unexpected: ${req.method} ${req.url}`);
	});
	const directPendingRecord = makeFakeRecord({
		pendingPublish: {
			intentId,
			publishMode: 'direct',
			targetRepo: directProfile.targetRepo,
			targetBranch: directProfile.targetBranch,
			remotePath,
			expectedBlobSha: BLOB_DRIFT,
			snapshotHash: SHA_SNAP,
			prBranch: null,
			startedAt: T0,
			baseCommitSha: COMMIT_BASE,
		},
	});
	const directMissingFile = await new GitHubProvider(missingFileDirectTransport, makeFixedClock(), registry)
		.reconcilePending(directProfile, VALID_PAT, directPendingRecord);
	assert.equal(directMissingFile.status, 'unresolved-reconciliation-required');

	// Defect 5b: pr-merged must read remotePath blob SHA strictly from merge_commit_sha (never PR head) and fail closed when merge_commit_sha is null or unreachable.
	let mergeCommitShaValue: string | null = COMMIT_MERGED;
	let mergeCommitFileStatus = 200;
	const prMergedTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/baukasten/hello')) {
			return makeResponse(200, { object: { sha: COMMIT_PR_HEAD } });
		}
		if (req.url.endsWith(`/compare/${COMMIT_BASE}...${COMMIT_PR_HEAD}`)) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: COMMIT_PR_HEAD, commit: { message: `Publish\n\nBaukasten-Publish-Id: ${intentId}` } }],
			});
		}
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fhello')) {
			return makeResponse(200, [{
				number: 88,
				state: 'closed',
				merged: true,
				merge_commit_sha: mergeCommitShaValue,
				head: { ref: 'baukasten/hello', sha: COMMIT_PR_HEAD, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: COMMIT_BASE },
			}]);
		}
		if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_PR_HEAD}`)) {
			throw new Error('pr-merged must not read blob SHA from PR head commit');
		}
		if (req.url.includes(`/contents/src/content/blog/hello.md?ref=${COMMIT_MERGED}`)) {
			return mergeCommitFileStatus === 200
				? makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_MERGED, content: bytesToBase64(new TextEncoder().encode('# Merged')) })
				: makeResponse(mergeCommitFileStatus, { message: 'Not Found' });
		}
		throw new Error(`Unexpected: ${req.method} ${req.url}`);
	});
	const prMergedProvider = new GitHubProvider(prMergedTransport, makeFixedClock(), registry);

	const mergedOk = await prMergedProvider.reconcilePending(prProfile, VALID_PAT, fallbackPendingRecord);
	assert.equal(mergedOk.status, 'pr-merged');
	if (mergedOk.status === 'pr-merged') {
		assert.equal(mergedOk.commitSha, COMMIT_MERGED);
		assert.equal(mergedOk.blobSha, BLOB_MERGED);
	}

	mergeCommitFileStatus = 404;
	const mergedUnreachable = await prMergedProvider.reconcilePending(prProfile, VALID_PAT, fallbackPendingRecord);
	assert.equal(mergedUnreachable.status, 'unresolved-reconciliation-required');

	mergeCommitShaValue = null;
	const mergedNullSha = await prMergedProvider.reconcilePending(prProfile, VALID_PAT, fallbackPendingRecord);
	assert.equal(mergedNullSha.status, 'unresolved-reconciliation-required');

	// Defect 4c: Already-suffixed prBranch must not double-append suffix, and non-alphanumeric intentId sanitizes identically to chooseNonCollidingPrBranch.
	const queriedBranches: string[] = [];
	const suffixedTransport = new FakeHttpTransport((req) => {
		const prefix = '/git/ref/heads/';
		const idx = req.url.indexOf(prefix);
		if (idx >= 0) {
			queriedBranches.push(req.url.slice(idx + prefix.length));
			return makeResponse(404, { message: 'Not Found' });
		}
		if (req.url.includes('/pulls?head=')) {
			return makeResponse(200, []);
		}
		if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-base' } });
		}
		throw new Error(`Unexpected: ${req.method} ${req.url}`);
	});
	const alreadySuffixedRecord = makeFakeRecord({
		pendingPublish: {
			intentId,
			publishMode: 'pr',
			targetRepo: prProfile.targetRepo,
			targetBranch: prProfile.targetBranch,
			remotePath,
			expectedBlobSha: BLOB_DRIFT,
			snapshotHash: SHA_SNAP,
			prBranch: 'baukasten/hello-12345678',
			startedAt: T0,
			baseCommitSha: COMMIT_BASE,
		},
	});
	const suffixedRes = await new GitHubProvider(suffixedTransport, makeFixedClock(), registry)
		.reconcilePending(prProfile, VALID_PAT, alreadySuffixedRecord);
	assert.equal(suffixedRes.status, 'not-found-cleared');
	assert.deepEqual(queriedBranches, ['baukasten/hello-12345678']);

	queriedBranches.length = 0;
	const specialIntentRecord = makeFakeRecord({
		pendingPublish: {
			intentId: 'ab:cd/ef!12-99',
			publishMode: 'pr',
			targetRepo: prProfile.targetRepo,
			targetBranch: prProfile.targetBranch,
			remotePath,
			expectedBlobSha: BLOB_DRIFT,
			snapshotHash: SHA_SNAP,
			prBranch: 'baukasten/hello',
			startedAt: T0,
			baseCommitSha: COMMIT_BASE,
		},
	});
	const specialRes = await new GitHubProvider(suffixedTransport, makeFixedClock(), registry)
		.reconcilePending(prProfile, VALID_PAT, specialIntentRecord);
	assert.equal(specialRes.status, 'not-found-cleared');
	assert.deepEqual(queriedBranches, ['baukasten/hello', 'baukasten/hello-abcdef12']);
});

test('G1.2: truncated recursive trees verify candidate asset paths at pinned commit SHA and fail closed on invalid responses', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/hello.md');
	const noteSha = computeGitBlobSha1Sync(new TextEncoder().encode('# Hello\n'));
	const assetPresent = asPosixRelativePath('src/assets/blog/hello/present-11111111.png');
	const assetMissing = asPosixRelativePath('src/assets/blog/hello/missing-22222222.png');
	const assetInTree = asPosixRelativePath('src/assets/blog/hello/intree-33333333.png');
	const existing = makeFakeRecord({ lastMergedBlobSha: noteSha, lastSubmittedBlobSha: noteSha });

	// Unsafe candidateAssetPaths fail closed with 0 HTTP calls.
	const zeroTransport = new FakeHttpTransport(() => {
		throw new Error('Must not make HTTP calls for unsafe candidateAssetPaths');
	});
	const zeroProvider = new GitHubProvider(zeroTransport, makeFixedClock(), registry);
	for (const unsafePath of ['../escape.png', '.github/workflows/ci.yml', 'src/assets/%2e%2e/x.png']) {
		await assert.rejects(
			() => zeroProvider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, [unsafePath as PosixRelativePath]),
			(err: unknown) => err instanceof GitHubProviderError && err.code === 'validation-error',
		);
	}
	assert.equal(zeroTransport.calls.length, 0);

	// Configurable tree/contents mock.
	let treeResponse: Record<string, unknown> = {
		truncated: true,
		tree: [
			{ path: assetInTree, type: 'blob', mode: '100644', sha: BLOB_OLD },
			{ path: '__proto__', type: 'blob', mode: '100644', sha: BLOB_DRIFT },
			{ path: 'src/assets/blog/hello/link.png', type: 'blob', mode: '120000', sha: BLOB_MERGED },
		],
	};
	let assetPresentHandler = (): HttpResponseData => makeResponse(200, {
		type: 'file',
		path: assetPresent,
		sha: BLOB_DRIFT,
	});
	let assetMissingHandler = (): HttpResponseData => makeResponse(404, { message: 'Not Found' });
	const contentsUrls: string[] = [];

	const transport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) {
			return makeResponse(200, { object: { sha: COMMIT_BASE } });
		}
		if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-big' } });
		}
		if (req.url.includes(`/contents/${remotePath}?ref=${COMMIT_BASE}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: noteSha, content: bytesToBase64(new TextEncoder().encode('# Hello\n')) });
		}
		if (req.url.endsWith('/git/trees/tree-big?recursive=1')) {
			return makeResponse(200, treeResponse);
		}
		if (req.url.includes(`/contents/${assetPresent}`)) {
			contentsUrls.push(req.url);
			return assetPresentHandler();
		}
		if (req.url.includes(`/contents/${assetMissing}`)) {
			contentsUrls.push(req.url);
			return assetMissingHandler();
		}
		throw new Error(`Unexpected request: ${req.method} ${req.url}`);
	});
	const provider = new GitHubProvider(transport, makeFixedClock(), registry);

	// truncated: true without candidateAssetPaths -> fails closed.
	await assert.rejects(
		() => provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing),
		(err: unknown) => err instanceof GitHubProviderError && err.code === 'api-error',
	);

	// truncated: true with candidateAssetPaths: [] -> succeeds with 0 extra /contents calls; ignores __proto__ and symlink mode 120000.
	contentsUrls.length = 0;
	const emptyCandidatesSync = await provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, []);
	assert.equal(emptyCandidatesSync.kind, 'ready-direct');
	assert.equal(contentsUrls.length, 0);
	if (emptyCandidatesSync.kind === 'ready-direct') {
		assert.equal(Object.getPrototypeOf(emptyCandidatesSync.remoteTreeBlobs), null);
		assert.equal(Object.prototype.hasOwnProperty.call(emptyCandidatesSync.remoteTreeBlobs, '__proto__'), false);
		assert.equal(Object.prototype.hasOwnProperty.call(emptyCandidatesSync.remoteTreeBlobs, 'src/assets/blog/hello/link.png'), false);
		assert.equal(emptyCandidatesSync.remoteTreeBlobs?.[assetInTree], BLOB_OLD);
	}

	// truncated: true with colliding omitted asset + missing 404 asset + already-in-tree asset (deduplicated).
	contentsUrls.length = 0;
	const fallbackSync = await provider.checkRemoteSyncStatus(
		profile,
		VALID_PAT,
		remotePath,
		existing,
		[assetPresent, assetPresent, assetMissing, assetInTree],
	);
	assert.equal(fallbackSync.kind, 'ready-direct');
	assert.equal(contentsUrls.length, 2);
	assert.equal(contentsUrls.every((url) => url.endsWith(`?ref=${COMMIT_BASE}`)), true);
	if (fallbackSync.kind === 'ready-direct') {
		assert.equal(fallbackSync.remoteTreeBlobs?.[assetPresent], BLOB_DRIFT);
		assert.equal(Object.prototype.hasOwnProperty.call(fallbackSync.remoteTreeBlobs, assetMissing), false);
		assert.equal(fallbackSync.remoteTreeBlobs?.[assetInTree], BLOB_OLD);
	}

	// 404 indicating missing ref fails closed instead of treating asset as absent.
	assetMissingHandler = () => makeResponse(404, { message: 'No commit found for the ref' });
	await assert.rejects(
		() => provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, [assetMissing]),
		(err: unknown) => err instanceof GitHubProviderError && err.code === 'not-found',
	);
	assetMissingHandler = () => makeResponse(404, { message: 'Not Found' });

	// 200 directory array, symlink, 422, and 500 fail closed.
	for (const badResponse of [
		() => makeResponse(200, [{ type: 'file', path: assetPresent, sha: BLOB_DRIFT }]),
		() => makeResponse(200, { type: 'symlink', path: assetPresent, sha: BLOB_DRIFT }),
		() => makeResponse(422, { message: 'Unprocessable Entity' }),
		() => makeResponse(500, { message: 'Server Error' }),
	]) {
		assetPresentHandler = badResponse;
		await assert.rejects(
			() => provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, [assetPresent]),
			(err: unknown) => err instanceof GitHubProviderError,
		);
	}

	// Non-boolean truncated flag fails closed.
	treeResponse = { truncated: 'true', tree: [] };
	await assert.rejects(
		() => provider.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, []),
		(err: unknown) => err instanceof GitHubProviderError && err.code === 'api-error',
	);

	// Truncated tree on open PR pins exact-path lookup to actualPrHeadSha.
	const prProfile = makeProfile({ publishMode: 'pr' });
	const prContentsUrls: string[] = [];
	const prTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_BASE } });
		if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-main' } });
		if (req.url.includes(`/contents/${remotePath}?ref=${COMMIT_BASE}`)) return makeResponse(404, { message: 'Not Found' });
		if (req.url.endsWith('/pulls/42')) return makeResponse(200, { state: 'open', merged: false, head: { ref: 'baukasten/hello' }, base: { sha: COMMIT_BASE } });
		if (req.url.endsWith('/git/ref/heads/baukasten/hello')) return makeResponse(200, { object: { sha: COMMIT_PR_HEAD } });
		if (req.url.includes(`/contents/${remotePath}?ref=${COMMIT_PR_HEAD}`)) return makeResponse(200, { type: 'file', path: remotePath, sha: noteSha, content: bytesToBase64(new TextEncoder().encode('# Draft')) });
		if (req.url.endsWith(`/git/commits/${COMMIT_PR_HEAD}`)) return makeResponse(200, { sha: COMMIT_PR_HEAD, tree: { sha: 'tree-pr' } });
		if (req.url.endsWith('/git/trees/tree-pr?recursive=1')) return makeResponse(200, { truncated: true, tree: [] });
		if (req.url.includes(`/contents/${assetPresent}`)) {
			prContentsUrls.push(req.url);
			return makeResponse(200, { type: 'file', path: assetPresent, sha: BLOB_MERGED });
		}
		if (req.url.includes('/compare/')) return makeResponse(200, { status: 'identical', ahead_by: 0, commits: [] });
		throw new Error(`Unexpected PR request: ${req.method} ${req.url}`);
	});
	const prRecord = makeFakeRecord({
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: noteSha,
		lastPrNumber: 42,
		prBranch: 'baukasten/hello',
		prHeadSha: COMMIT_PR_HEAD,
	});
	const prSync = await new GitHubProvider(prTransport, makeFixedClock(), registry)
		.checkRemoteSyncStatus(prProfile, VALID_PAT, remotePath, prRecord, [assetPresent]);
	assert.equal(prSync.kind, 'ready-pr');
	assert.deepEqual(prContentsUrls, [`https://api.github.com/repos/horace/astro-blog/contents/${assetPresent}?ref=${COMMIT_PR_HEAD}`]);
	if (prSync.kind === 'ready-pr') {
		assert.equal(prSync.remoteTreeBlobs?.[assetPresent], BLOB_MERGED);
	}
});

test('G1.3: verifyCommitBySha PR association validation, base/repo/branch guards, URL pinning, and exact trailer matching', async () => {
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/hello.md');
	const prProfile = makeProfile({ publishMode: 'pr' });
	const intentId = 'intent-1';

	// Exact trailer matching: intent-1 must NOT match intent-10 in reconcilePending.
	const trailerRecord = makeFakeRecord({
		pendingPublish: {
			intentId,
			publishMode: 'direct',
			targetRepo: 'horace/astro-blog',
			targetBranch: 'main',
			remotePath,
			expectedBlobSha: BLOB_MERGED,
			snapshotHash: SHA_SNAP,
			prBranch: null,
			startedAt: T0,
			baseCommitSha: COMMIT_BASE,
		},
	});
	const prefixTrailerTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_NEXT } });
		if (req.url.includes(`/compare/${COMMIT_BASE}...${COMMIT_NEXT}`)) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: COMMIT_NEXT, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-10' } }],
			});
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	const trailerRes = await new GitHubProvider(prefixTrailerTransport, makeFixedClock(), registry)
		.reconcilePending(makeProfile({ publishMode: 'direct' }), VALID_PAT, trailerRecord);
	assert.equal(trailerRes.status, 'not-found-cleared');

	const prContext = {
		intentId: 'intent-pr-verify',
		publishMode: 'pr' as const,
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		prBranch: 'baukasten/hello',
		expectedPrNumber: null as number | null,
		baseCommitSha: COMMIT_BASE,
	};

	// Target repo/branch mismatch and baseCommitSha rejection happen with 0 HTTP calls.
	const zeroTransport = new FakeHttpTransport(() => {
		throw new Error('Should not make HTTP calls on mismatched context');
	});
	const zeroProvider = new GitHubProvider(zeroTransport, makeFixedClock(), registry);
	const driftedRepo = await zeroProvider.verifyCommitBySha(
		makeProfile({ publishMode: 'pr', targetRepo: 'other/repo' }),
		VALID_PAT,
		COMMIT_PR_HEAD,
		remotePath,
		prContext,
	);
	assert.equal(driftedRepo.ok, false);
	const baseShaRejected = await zeroProvider.verifyCommitBySha(
		prProfile,
		VALID_PAT,
		COMMIT_BASE,
		remotePath,
		prContext,
	);
	assert.equal(baseShaRejected.ok, false);
	assert.equal(zeroTransport.calls.length, 0);

	// Configurable PR verification mock.
	let pullsListStatus = 200;
	let pullsListBody: unknown = [];
	let liveBranchHead: string | null = COMMIT_PR_HEAD;
	let commitHtmlUrl = `https://github.com/evil/repo/commit/${COMMIT_PR_HEAD}`;
	const verifyPrTransport = new FakeHttpTransport((req) => {
		if (req.url.endsWith(`/commits/${COMMIT_PR_HEAD}`) || req.url.endsWith(`/commits/${COMMIT_MERGED}`)) {
			const requestedSha = req.url.endsWith(COMMIT_MERGED) ? COMMIT_MERGED : COMMIT_PR_HEAD;
			return makeResponse(200, { sha: requestedSha, html_url: commitHtmlUrl });
		}
		if (req.url.includes('/pulls?head=')) {
			return makeResponse(pullsListStatus, pullsListBody);
		}
		if (req.url.endsWith('/git/ref/heads/baukasten/hello')) {
			return liveBranchHead === null
				? makeResponse(404, { message: 'Not Found' })
				: makeResponse(200, { object: { sha: liveBranchHead } });
		}
		if (req.url.includes(`/contents/${remotePath}?ref=${COMMIT_PR_HEAD}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_OLD, content: bytesToBase64(new TextEncoder().encode('# Open')) });
		}
		if (req.url.includes(`/contents/${remotePath}?ref=${COMMIT_MERGED}`)) {
			return makeResponse(200, { type: 'file', path: remotePath, sha: BLOB_MERGED, content: bytesToBase64(new TextEncoder().encode('# Merged')) });
		}
		throw new Error(`Unexpected PR verify request: ${req.url}`);
	});
	const verifyPrProvider = new GitHubProvider(verifyPrTransport, makeFixedClock(), registry);

	// 1. Open PR valid tip pins spoofed html_url and returns associatedPr.
	pullsListBody = [{
		number: 12,
		state: 'open',
		merged: false,
		merge_commit_sha: null,
		head: { ref: 'baukasten/hello', sha: COMMIT_PR_HEAD, repo: { full_name: 'horace/astro-blog' } },
		base: { ref: 'main', sha: COMMIT_BASE },
	}];
	const openOk = await verifyPrProvider.verifyCommitBySha(prProfile, VALID_PAT, COMMIT_PR_HEAD, remotePath, prContext);
	assert.equal(openOk.ok, true);
	if (openOk.ok) {
		assert.equal(openOk.commitUrl, `https://github.com/horace/astro-blog/commit/${COMMIT_PR_HEAD}`);
		assert.equal(openOk.associatedPr?.prNumber, 12);
		assert.equal(openOk.associatedPr?.state, 'open');
		assert.equal(openOk.associatedPr?.merged, false);
		assert.equal(openOk.blobSha, BLOB_OLD);
	}

	// 2. Reject stale non-tip SHA on open PR.
	liveBranchHead = COMMIT_NEXT;
	const staleRes = await verifyPrProvider.verifyCommitBySha(prProfile, VALID_PAT, COMMIT_PR_HEAD, remotePath, prContext);
	assert.equal(staleRes.ok, false);
	liveBranchHead = COMMIT_PR_HEAD;

	// 3. Reject fork PR.
	pullsListBody = [{
		number: 13,
		state: 'open',
		merged: false,
		merge_commit_sha: null,
		head: { ref: 'baukasten/hello', sha: COMMIT_PR_HEAD, repo: { full_name: 'forker/astro-blog' } },
		base: { ref: 'main', sha: COMMIT_BASE },
	}];
	const forkRes = await verifyPrProvider.verifyCommitBySha(prProfile, VALID_PAT, COMMIT_PR_HEAD, remotePath, prContext);
	assert.equal(forkRes.ok, false);

	// 4. Reject closed-unmerged PR.
	pullsListBody = [{
		number: 14,
		state: 'closed',
		merged: false,
		merge_commit_sha: null,
		head: { ref: 'baukasten/hello', sha: COMMIT_PR_HEAD, repo: { full_name: 'horace/astro-blog' } },
		base: { ref: 'main', sha: COMMIT_BASE },
	}];
	const closedRes = await verifyPrProvider.verifyCommitBySha(prProfile, VALID_PAT, COMMIT_PR_HEAD, remotePath, prContext);
	assert.equal(closedRes.ok, false);

	// 5. Reject unrelated commit (no PR matches).
	pullsListBody = [{
		number: 15,
		state: 'open',
		merged: false,
		merge_commit_sha: null,
		head: { ref: 'baukasten/hello', sha: COMMIT_TARGET_ADV, repo: { full_name: 'horace/astro-blog' } },
		base: { ref: 'main', sha: COMMIT_BASE },
	}];
	liveBranchHead = COMMIT_TARGET_ADV;
	const unrelatedRes = await verifyPrProvider.verifyCommitBySha(prProfile, VALID_PAT, COMMIT_PR_HEAD, remotePath, prContext);
	assert.equal(unrelatedRes.ok, false);
	liveBranchHead = COMMIT_PR_HEAD;

	// 6. Reject missing merge_commit_sha on merged PR.
	pullsListBody = [{
		number: 16,
		state: 'closed',
		merged: true,
		merge_commit_sha: null,
		head: { ref: 'baukasten/hello', sha: COMMIT_PR_HEAD, repo: { full_name: 'horace/astro-blog' } },
		base: { ref: 'main', sha: COMMIT_BASE },
	}];
	const missingMergeShaRes = await verifyPrProvider.verifyCommitBySha(prProfile, VALID_PAT, COMMIT_PR_HEAD, remotePath, prContext);
	assert.equal(missingMergeShaRes.ok, false);

	// 7. Merged PR promotes mergedBlobSha strictly from merge_commit_sha.
	pullsListBody = [{
		number: 17,
		state: 'closed',
		merged: true,
		merge_commit_sha: COMMIT_MERGED,
		head: { ref: 'baukasten/hello', sha: COMMIT_PR_HEAD, repo: { full_name: 'horace/astro-blog' } },
		base: { ref: 'main', sha: COMMIT_BASE },
	}];
	commitHtmlUrl = `https://github.com/horace/astro-blog/commit/${COMMIT_PR_HEAD}`;
	const mergedRes = await verifyPrProvider.verifyCommitBySha(prProfile, VALID_PAT, COMMIT_PR_HEAD, remotePath, prContext);
	assert.equal(mergedRes.ok, true);
	if (mergedRes.ok) {
		assert.equal(mergedRes.associatedPr?.merged, true);
		assert.equal(mergedRes.associatedPr?.mergeCommitSha, COMMIT_MERGED);
		assert.equal(mergedRes.associatedPr?.mergedBlobSha, BLOB_MERGED);
	}

	// 8. Reject PR lookup HTTP error (must not swallow to null).
	pullsListStatus = 500;
	pullsListBody = { message: 'GitHub outage' };
	const prHttpErrRes = await verifyPrProvider.verifyCommitBySha(prProfile, VALID_PAT, COMMIT_PR_HEAD, remotePath, prContext);
	assert.equal(prHttpErrRes.ok, false);
	if (!prHttpErrRes.ok) {
		assert.equal(prHttpErrRes.code, 'api-error');
	}
});

test('Section 9: symlink/submodule contents & tree ancestor guards, 404 disambiguation, and strict reconcilePending PR/trailer checks', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const prProfile = makeProfile({ publishMode: 'pr' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/hello.md');
	const assetPath = asPosixRelativePath('src/assets/blog/hello/img.png');
	const noteSha = computeGitBlobSha1Sync(new TextEncoder().encode('# Hello\n'));
	const existing = makeFakeRecord({ lastMergedBlobSha: noteSha, lastSubmittedBlobSha: noteSha });

	// 1. Followed-symlink /contents/ responses fail closed in both getTreeBlobs and decodeRemoteFileBody.
	for (const badAssetBody of [
		{ type: 'file', path: 'README.md', sha: BLOB_DRIFT },
		{ type: 'file', sha: BLOB_DRIFT },
		{ type: 'file', path: assetPath, sha: BLOB_DRIFT, target: '../secret.png' },
		{ type: 'file', path: assetPath, sha: BLOB_DRIFT, submodule_git_url: 'https://example.com/sub.git' },
	]) {
		const transport = new FakeHttpTransport((req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_BASE } });
			if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-s9' } });
			if (req.url.includes(`/contents/${remotePath}`)) {
				return makeResponse(200, { type: 'file', path: remotePath, sha: noteSha, content: bytesToBase64(new TextEncoder().encode('# Hello\n')) });
			}
			if (req.url.includes('/git/trees/tree-s9')) return makeResponse(200, { truncated: true, tree: [] });
			if (req.url.includes(`/contents/${assetPath}`)) return makeResponse(200, badAssetBody);
			throw new Error(`Unexpected: ${req.url}`);
		});
		await assert.rejects(
			() => new GitHubProvider(transport, makeFixedClock(), registry).checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, [assetPath]),
			(err: unknown) => err instanceof GitHubProviderError && err.code === 'api-error',
		);
	}

	for (const badNoteBody of [
		{ type: 'file', path: 'README.md', sha: noteSha, content: bytesToBase64(new TextEncoder().encode('# Evil\n')) },
		{ path: remotePath, sha: noteSha, content: bytesToBase64(new TextEncoder().encode('# Missing type\n')) },
		{ type: 'file', sha: noteSha, content: bytesToBase64(new TextEncoder().encode('# Missing path\n')) },
		{ type: 'file', path: remotePath, sha: noteSha, target: '../secret.md', content: bytesToBase64(new TextEncoder().encode('# Evil\n')) },
		{ type: 'file', path: remotePath, sha: noteSha, submodule_git_url: 'https://example.com/sub.git', content: bytesToBase64(new TextEncoder().encode('# Evil\n')) },
	]) {
		const transport = new FakeHttpTransport((req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_BASE } });
			if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-s9' } });
			if (req.url.includes(`/contents/${remotePath}`)) return makeResponse(200, badNoteBody);
			throw new Error(`Unexpected: ${req.url}`);
		});
		await assert.rejects(
			() => new GitHubProvider(transport, makeFixedClock(), registry).checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, []),
			(err: unknown) => err instanceof GitHubProviderError && err.code === 'api-error',
		);
	}

	// 2. Parent-directory symlink and submodule block descendant assets in both non-truncated and truncated trees.
	for (const truncated of [false, true]) {
		for (const treeEntry of [
			{ path: 'src/assets/blog', type: 'blob', mode: '120000', sha: BLOB_OLD },
			{ path: 'src/assets/blog', type: 'commit', mode: '160000', sha: COMMIT_BASE },
		]) {
			const transport = new FakeHttpTransport((req) => {
				if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_BASE } });
				if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-sym' } });
				if (req.url.includes(`/contents/${remotePath}`)) {
					return makeResponse(200, { type: 'file', path: remotePath, sha: noteSha, content: bytesToBase64(new TextEncoder().encode('# Hello\n')) });
				}
				if (req.url.includes('/git/trees/tree-sym')) return makeResponse(200, { truncated, tree: [treeEntry] });
				throw new Error(`Should not fall back to /contents/ for non-directory ancestor: ${req.url}`);
			});
			await assert.rejects(
				() => new GitHubProvider(transport, makeFixedClock(), registry).checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, [assetPath]),
				(err: unknown) => err instanceof GitHubProviderError && err.code === 'api-error',
			);
		}
	}

	// 3. Ambiguous HTML 404 on /contents/ and permission-masked 404 on /repos or /git/commits/{base} fail closed.
	const html404Transport = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_BASE } });
		if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-html' } });
		if (req.url.includes(`/contents/${remotePath}`)) {
			return { status: 404, headers: {}, text: '<html><body>404 Not Found</body></html>', json: undefined };
		}
		throw new Error(`Unexpected: ${req.url}`);
	});
	await assert.rejects(
		() => new GitHubProvider(html404Transport, makeFixedClock(), registry).checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, []),
		(err: unknown) => err instanceof GitHubProviderError && err.code === 'not-found',
	);

	const maskedRepoTransport = new FakeHttpTransport(() => makeResponse(404, { message: 'Not Found' }));
	await assert.rejects(
		() => new GitHubProvider(maskedRepoTransport, makeFixedClock(), registry).checkRemoteSyncStatus(profile, VALID_PAT, remotePath, null),
		(err: unknown) => err instanceof GitHubProviderError && err.code === 'not-found',
	);

	const prPendingRecord = makeFakeRecord({
		pendingPublish: {
			intentId: 'intent-s9-pr',
			publishMode: 'pr',
			targetRepo: 'horace/astro-blog',
			targetBranch: 'main',
			remotePath,
			expectedBlobSha: BLOB_MERGED,
			snapshotHash: SHA_SNAP,
			prBranch: 'baukasten/hello',
			startedAt: T0,
			baseCommitSha: COMMIT_BASE,
		},
	});
	const maskedCommitReconcile = await new GitHubProvider(maskedRepoTransport, makeFixedClock(), registry)
		.reconcilePending(prProfile, VALID_PAT, prPendingRecord);
	assert.equal(maskedCommitReconcile.status, 'failed');

	// 4. reconcilePending rejects fork PRs, stale merged PRs from reused branch names, profile drift, and CRLF intentId trailers.
	const baseReconcilePrTransport = (pullsBody: unknown) => new FakeHttpTransport((req) => {
		if (req.url.endsWith('/git/ref/heads/baukasten/hello')) return makeResponse(200, { object: { sha: COMMIT_PR_HEAD } });
		if (req.url.endsWith(`/compare/${COMMIT_BASE}...${COMMIT_PR_HEAD}`)) {
			return makeResponse(200, {
				status: 'ahead',
				ahead_by: 1,
				commits: [{ sha: COMMIT_PR_HEAD, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-s9-pr' } }],
			});
		}
		if (req.url.includes('/pulls?head=horace%3Abaukasten%2Fhello')) {
			return makeResponse(200, pullsBody);
		}
		throw new Error(`Unexpected: ${req.url}`);
	});

	const forkPrOutcome = await new GitHubProvider(
		baseReconcilePrTransport([{
			number: 91,
			state: 'open',
			merged: false,
			merge_commit_sha: null,
			head: { ref: 'baukasten/hello', sha: COMMIT_PR_HEAD, repo: { full_name: 'forker/astro-blog' } },
			base: { ref: 'main', sha: COMMIT_BASE },
		}]),
		makeFixedClock(),
		registry,
	).reconcilePending(prProfile, VALID_PAT, prPendingRecord);
	assert.equal(forkPrOutcome.status, 'unresolved-reconciliation-required');

	const staleMergedOutcome = await new GitHubProvider(
		baseReconcilePrTransport([{
			number: 92,
			state: 'closed',
			merged: true,
			merge_commit_sha: COMMIT_TARGET_ADV,
			head: { ref: 'baukasten/hello', sha: COMMIT_NEXT, repo: { full_name: 'horace/astro-blog' } },
			base: { ref: 'main', sha: COMMIT_BASE },
		}]),
		makeFixedClock(),
		registry,
	).reconcilePending(prProfile, VALID_PAT, prPendingRecord);
	assert.equal(staleMergedOutcome.status, 'unresolved-reconciliation-required');

	const multiOpenOutcome = await new GitHubProvider(
		baseReconcilePrTransport([
			{
				number: 93,
				state: 'open',
				merged: false,
				merge_commit_sha: null,
				head: { ref: 'baukasten/hello', sha: COMMIT_PR_HEAD, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: COMMIT_BASE },
			},
			{
				number: 94,
				state: 'open',
				merged: false,
				merge_commit_sha: null,
				head: { ref: 'baukasten/hello', sha: COMMIT_PR_HEAD, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: COMMIT_BASE },
			},
		]),
		makeFixedClock(),
		registry,
	).reconcilePending(prProfile, VALID_PAT, prPendingRecord);
	assert.equal(multiOpenOutcome.status, 'unresolved-reconciliation-required');
	if (multiOpenOutcome.status === 'unresolved-reconciliation-required') {
		assert.match(multiOpenOutcome.reason, /Multiple pull requests/i);
	}

	const zeroTransport = new FakeHttpTransport(() => {
		throw new Error('Must not call network on drifted profile');
	});
	const driftedProfileOutcome = await new GitHubProvider(zeroTransport, makeFixedClock(), registry)
		.reconcilePending(makeProfile({ publishMode: 'pr', targetRepo: 'other/repo' }), VALID_PAT, prPendingRecord);
	assert.equal(driftedProfileOutcome.status, 'failed');
	assert.equal(zeroTransport.calls.length, 0);

	const crlfTrailerRecord = makeFakeRecord({
		pendingPublish: {
			intentId: 'intent-a\nBaukasten-Publish-Id: spoof',
			publishMode: 'direct',
			targetRepo: 'horace/astro-blog',
			targetBranch: 'main',
			remotePath,
			expectedBlobSha: BLOB_MERGED,
			snapshotHash: SHA_SNAP,
			prBranch: null,
			startedAt: T0,
			baseCommitSha: COMMIT_BASE,
		},
	});
	const crlfTrailerOutcome = await new GitHubProvider(
		new FakeHttpTransport((req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_NEXT } });
			if (req.url.includes(`/compare/${COMMIT_BASE}...${COMMIT_NEXT}`)) {
				return makeResponse(200, {
					status: 'ahead',
					ahead_by: 1,
					commits: [{ sha: COMMIT_NEXT, commit: { message: 'Publish\n\nBaukasten-Publish-Id: intent-a\nBaukasten-Publish-Id: spoof' } }],
				});
			}
			throw new Error(`Unexpected: ${req.url}`);
		}),
		makeFixedClock(),
		registry,
	).reconcilePending(profile, VALID_PAT, crlfTrailerRecord);
	assert.equal(crlfTrailerOutcome.status, 'not-found-cleared');
});

test('BAP-106: remote media SHA deduplication, matchedAssetPaths, deriveReusableRemoteAssetBlobs, and PR/direct reuse flows', async () => {
	const directProfile = makeProfile({ publishMode: 'direct' });
	const prProfile = makeProfile({ publishMode: 'pr' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/media.md');
	const markdownContent = '# Updated note\n';
	const markdownBlobSha1 = computeGitBlobSha1Sync(new TextEncoder().encode(markdownContent));
	const markdownSha256 = await sha256Bytes(new TextEncoder().encode(markdownContent));
	const baseTreeSha = asGitCommitSha1('f'.repeat(40));

	const reusedBytes = new Uint8Array([10, 20, 30, 40]);
	const reusedSha256 = await sha256Bytes(reusedBytes);
	const reusedBlobSha1 = computeGitBlobSha1Sync(reusedBytes);
	const reusedAsset: GitPublishAssetEntry = {
		sourceVaultPath: asPosixRelativePath('Assets/reused.png'),
		targetRepoPath: asPosixRelativePath('src/assets/blog/media/reused-11111111.png'),
		outputBytes: reusedBytes,
		outputSha256: reusedSha256,
		gitBlobSha1: reusedBlobSha1,
		transformKind: 'lossless-strip',
		iccRetained: true,
	};

	const newBytes = new Uint8Array([50, 60, 70, 80]);
	const newSha256 = await sha256Bytes(newBytes);
	const newBlobSha1 = computeGitBlobSha1Sync(newBytes);
	const newAsset: GitPublishAssetEntry = {
		sourceVaultPath: asPosixRelativePath('Assets/new.png'),
		targetRepoPath: asPosixRelativePath('src/assets/blog/media/new-22222222.png'),
		outputBytes: newBytes,
		outputSha256: newSha256,
		gitBlobSha1: newBlobSha1,
		transformKind: 'lossless-strip',
		iccRetained: true,
	};

	// evaluateRemoteTreeMatch populates matchedAssetPaths only for ready-direct / ready-pr.
	const inheritedProto = { [reusedAsset.targetRepoPath]: reusedBlobSha1 };
	const pollutedTreeMap = Object.create(inheritedProto) as Record<string, GitBlobSha1>;
	pollutedTreeMap[newAsset.targetRepoPath] = newBlobSha1;
	const readyDirectSync = {
		kind: 'ready-direct' as const,
		baseCommitSha: COMMIT_BASE,
		baseTreeSha,
		remoteBlobSha: BLOB_OLD,
		remoteContent: '# Old note\n',
		remoteTreeBlobs: pollutedTreeMap,
	};
	const matchResult = evaluateRemoteTreeMatch(readyDirectSync, markdownBlobSha1, [reusedAsset, newAsset]);
	assert.deepEqual(matchResult.matchedAssetPaths, [newAsset.targetRepoPath]);
	assert.deepEqual(matchResult.missingOrChangedAssetPaths, [reusedAsset.targetRepoPath]);

	// deriveReusableRemoteAssetBlobs returns null-prototype object and ignores inherited props and non-ready states.
	const derivedPolluted = deriveReusableRemoteAssetBlobs(readyDirectSync, [reusedAsset, newAsset]);
	assert.equal(Object.getPrototypeOf(derivedPolluted), null);
	assert.deepEqual(Object.keys(derivedPolluted), [newAsset.targetRepoPath]);
	assert.equal(derivedPolluted[newAsset.targetRepoPath], newBlobSha1);
	assert.equal(Object.keys(deriveReusableRemoteAssetBlobs({ kind: 'empty-repository', targetBranch: 'main' }, [reusedAsset])).length, 0);
	assert.equal(
		Object.keys(deriveReusableRemoteAssetBlobs({
			kind: 'conflict',
			baseCommitSha: COMMIT_BASE,
			remoteBlobSha: BLOB_OLD,
			remoteContent: '# Old\n',
			expectedBaselineBlobSha: BLOB_DRIFT,
		}, [reusedAsset])).length,
		0,
	);
	assert.equal(
		evaluateRemoteTreeMatch({
			kind: 'conflict',
			baseCommitSha: COMMIT_BASE,
			remoteBlobSha: BLOB_OLD,
			remoteContent: '# Old\n',
			expectedBaselineBlobSha: BLOB_DRIFT,
		}, markdownBlobSha1, [reusedAsset]).matchedAssetPaths.length,
		0,
	);

	// Unsafe key in asset path is skipped by deriveReusableRemoteAssetBlobs.
	const protoAsset: GitPublishAssetEntry = {
		...reusedAsset,
		targetRepoPath: '__proto__' as PosixRelativePath,
	};
	const protoTree = Object.create(null) as Record<string, GitBlobSha1>;
	protoTree['__proto__'] = reusedBlobSha1;
	assert.equal(
		Object.keys(deriveReusableRemoteAssetBlobs({
			...readyDirectSync,
			remoteTreeBlobs: protoTree,
		}, [protoAsset])).length,
		0,
	);

	// Direct publish with mixed reused + new asset skips POST /git/blobs for reused asset and emits monotonic progress.
	const blobUploads: string[] = [];
	let capturedTreeEntries: Array<{ path: string; sha: string }> = [];
	const directTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: baseTreeSha } });
		}
		if (req.method === 'GET' && req.url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
			return makeResponse(200, {
				truncated: false,
				tree: [
					{ path: remotePath, type: 'blob', mode: '100644', sha: BLOB_OLD },
					{ path: reusedAsset.targetRepoPath, type: 'blob', mode: '100644', sha: reusedBlobSha1 },
				],
			});
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			const parsed = JSON.parse(String(req.body)) as { content: string };
			blobUploads.push(parsed.content);
			if (parsed.content === bytesToBase64(newBytes)) {
				return makeResponse(201, { sha: newBlobSha1 });
			}
			if (parsed.content === bytesToBase64(new TextEncoder().encode(markdownContent))) {
				return makeResponse(201, { sha: markdownBlobSha1 });
			}
			throw new Error('Must not upload reused asset blob!');
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			const parsed = JSON.parse(String(req.body)) as { tree: Array<{ path: string; sha: string }> };
			capturedTreeEntries = parsed.tree;
			return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + '5') });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: COMMIT_NEXT });
		}
		if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/main')) {
			return makeResponse(200, { object: { sha: COMMIT_NEXT } });
		}
		throw new Error(`Unexpected direct request: ${req.method} ${req.url}`);
	});

	const progressEvents: PublishProgressEvent[] = [];
	const reusableMap = Object.create(null) as Record<string, GitBlobSha1>;
	reusableMap[reusedAsset.targetRepoPath] = reusedBlobSha1;
	const directResult = await new GitHubProvider(directTransport, makeFixedClock(), registry).publish(
		makePayload(directProfile, registry, {
			remotePath,
			markdownContent,
			markdownSha256,
			markdownBlobSha1,
			assets: [reusedAsset, newAsset],
			reusableRemoteAssetBlobs: reusableMap,
			baseTreeSha,
			intentId: 'intent-dedup-direct',
		}),
		VALID_PAT,
		{
			onProgress: (event) => {
				progressEvents.push(event);
			},
		},
	);
	assert.equal(directResult.status, 'succeeded-direct');
	if (directResult.status === 'succeeded-direct') {
		assert.deepEqual(directResult.assetTransfer, {
			totalAssets: 2,
			uploadedAssets: 1,
			reusedAssets: 1,
		});
	}
	assert.equal(blobUploads.length, 2);
	assert.equal(capturedTreeEntries.length, 3);
	assert.equal(capturedTreeEntries.find((entry) => entry.path === reusedAsset.targetRepoPath)?.sha, reusedBlobSha1);
	assert.equal(capturedTreeEntries.find((entry) => entry.path === newAsset.targetRepoPath)?.sha, newBlobSha1);
	assert.deepEqual(
		progressEvents.map((event) => event.phase),
		['validating', 'verifying-base-tree', 'uploading-note', 'transferring-assets', 'transferring-assets', 'creating-tree', 'creating-commit', 'updating-ref'],
	);
	assert.equal(progressEvents.every((event) => !('sourceVaultPath' in event)), true);
	assert.equal(progressEvents.every((event) => !JSON.stringify(event).includes(VALID_PAT)), true);
	assert.equal(progressEvents[3]?.currentAssetAction, 'reuse');
	assert.equal(progressEvents[3]?.currentAssetIndex, 1);
	assert.equal(progressEvents[3]?.currentAssetPath, reusedAsset.targetRepoPath);
	assert.equal(progressEvents[4]?.currentAssetAction, 'upload');
	assert.equal(progressEvents[4]?.currentAssetIndex, 2);
	assert.equal(progressEvents[4]?.currentAssetPath, newAsset.targetRepoPath);
	for (let i = 1; i < progressEvents.length; i += 1) {
		const prev = progressEvents[i - 1]!;
		const curr = progressEvents[i]!;
		assert.ok(curr.processedAssets >= prev.processedAssets);
		assert.ok(curr.uploadedAssets >= prev.uploadedAssets);
		assert.ok(curr.reusedAssets >= prev.reusedAssets);
		assert.equal(curr.uploadedAssets + curr.reusedAssets, curr.processedAssets);
	}

	// Throwing onProgress observer must not abort publish.
	blobUploads.length = 0;
	const isolatedResult = await new GitHubProvider(directTransport, makeFixedClock(), registry).publish(
		makePayload(directProfile, registry, {
			remotePath,
			markdownContent,
			markdownSha256,
			markdownBlobSha1,
			assets: [reusedAsset, newAsset],
			reusableRemoteAssetBlobs: reusableMap,
			baseTreeSha,
			intentId: 'intent-observer-throw',
		}),
		VALID_PAT,
		{
			onProgress: () => {
				throw new Error('Observer crashed');
			},
		},
	);
	assert.equal(isolatedResult.status, 'succeeded-direct');

	// All-reused assets + changed note markdown uploads only the note blob (0 asset blob uploads).
	const allReusedUploads: string[] = [];
	const allReusedTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: baseTreeSha } });
		}
		if (req.method === 'GET' && req.url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
			return makeResponse(200, {
				truncated: false,
				tree: [{ path: reusedAsset.targetRepoPath, type: 'blob', mode: '100644', sha: reusedBlobSha1 }],
			});
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			allReusedUploads.push(String(req.body));
			return makeResponse(201, { sha: markdownBlobSha1 });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + '6') });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: COMMIT_NEXT });
		}
		if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/main')) {
			return makeResponse(200, { object: { sha: COMMIT_NEXT } });
		}
		throw new Error(`Unexpected all-reused request: ${req.method} ${req.url}`);
	});
	const allReusedRes = await new GitHubProvider(allReusedTransport, makeFixedClock(), registry).publish(
		makePayload(directProfile, registry, {
			remotePath,
			markdownContent,
			markdownSha256,
			markdownBlobSha1,
			assets: [reusedAsset],
			reusableRemoteAssetBlobs: reusableMap,
			baseTreeSha,
		}),
		VALID_PAT,
	);
	assert.equal(allReusedRes.status, 'succeeded-direct');
	assert.equal(allReusedUploads.length, 1);
	if (allReusedRes.status === 'succeeded-direct') {
		assert.deepEqual(allReusedRes.assetTransfer, {
			totalAssets: 1,
			uploadedAssets: 0,
			reusedAssets: 1,
		});
	}

	// PR create & PR update reuse flow emit creating-pr / verifying-pr-head and return assetTransfer.
	let prHeadSha = COMMIT_BASE;
	const prEvents: PublishProgressEvent[] = [];
	const prTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: baseTreeSha } });
		}
		if (req.method === 'GET' && req.url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
			return makeResponse(200, {
				truncated: false,
				tree: [{ path: reusedAsset.targetRepoPath, type: 'blob', mode: '100644', sha: reusedBlobSha1 }],
			});
		}
		if (req.method === 'GET' && req.url.endsWith('/git/ref/heads/baukasten/media')) {
			return prHeadSha === COMMIT_BASE
				? makeResponse(404, { message: 'Not Found' })
				: makeResponse(200, { object: { sha: prHeadSha } });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			return makeResponse(201, { sha: markdownBlobSha1 });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + '7') });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: COMMIT_NEXT });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/refs')) {
			prHeadSha = COMMIT_NEXT;
			return makeResponse(201, { ref: 'refs/heads/baukasten/media' });
		}
		if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/baukasten/media')) {
			prHeadSha = COMMIT_NEXT;
			return makeResponse(200, { object: { sha: COMMIT_NEXT } });
		}
		if (req.method === 'POST' && req.url.endsWith('/pulls')) {
			return makeResponse(201, { number: 55, html_url: 'https://github.com/horace/astro-blog/pull/55' });
		}
		throw new Error(`Unexpected PR request: ${req.method} ${req.url}`);
	});
	const prCreateRes = await new GitHubProvider(prTransport, makeFixedClock(), registry).publish(
		makePayload(prProfile, registry, {
			remotePath,
			markdownContent,
			markdownSha256,
			markdownBlobSha1,
			assets: [reusedAsset],
			reusableRemoteAssetBlobs: reusableMap,
			baseTreeSha,
		}),
		VALID_PAT,
		{ onProgress: (event) => { prEvents.push(event); } },
	);
	assert.equal(prCreateRes.status, 'succeeded-pr');
	assert.equal(prEvents[prEvents.length - 1]?.phase, 'creating-pr');
	if (prCreateRes.status === 'succeeded-pr') {
		assert.deepEqual(prCreateRes.assetTransfer, { totalAssets: 1, uploadedAssets: 0, reusedAssets: 1 });
	}

	const prUpdateEvents: PublishProgressEvent[] = [];
	const prUpdateRes = await new GitHubProvider(prTransport, makeFixedClock(), registry).publish(
		makePayload(prProfile, registry, {
			remotePath,
			markdownContent,
			markdownSha256,
			markdownBlobSha1,
			assets: [reusedAsset],
			reusableRemoteAssetBlobs: reusableMap,
			baseTreeSha,
			existingPrBranch: 'baukasten/media',
			existingPrNumber: 55,
		}),
		VALID_PAT,
		{ onProgress: (event) => { prUpdateEvents.push(event); } },
	);
	assert.equal(prUpdateRes.status, 'succeeded-pr');
	assert.equal(prUpdateEvents[prUpdateEvents.length - 1]?.phase, 'verifying-pr-head');
	if (prUpdateRes.status === 'succeeded-pr') {
		assert.deepEqual(prUpdateRes.assetTransfer, { totalAssets: 1, uploadedAssets: 0, reusedAssets: 1 });
	}

	// MEDIUM-1: post-PATCH getBranchHeadSha throw (timeout or 5xx) on PR update returns reconciliation-required.
	for (const failureMode of ['timeout', 'http-503'] as const) {
		const postPatchFailTransport = new FakeHttpTransport((req) => {
			if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
				return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: baseTreeSha } });
			}
			if (req.method === 'GET' && req.url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
				return makeResponse(200, {
					truncated: false,
					tree: [{ path: reusedAsset.targetRepoPath, type: 'blob', mode: '100644', sha: reusedBlobSha1 }],
				});
			}
			if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
				return makeResponse(201, { sha: markdownBlobSha1 });
			}
			if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
				return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + '8') });
			}
			if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
				return makeResponse(201, { sha: COMMIT_NEXT });
			}
			if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/baukasten/media')) {
				return makeResponse(200, { object: { sha: COMMIT_NEXT } });
			}
			if (req.method === 'GET' && req.url.endsWith('/git/ref/heads/baukasten/media')) {
				if (failureMode === 'timeout') {
					throw new Error('GitHub API request timed out after 15000 ms.');
				}
				return makeResponse(503, { message: 'Service unavailable' });
			}
			throw new Error(`Unexpected post-PATCH failure request (${failureMode}): ${req.method} ${req.url}`);
		});
		const postPatchRes = await new GitHubProvider(postPatchFailTransport, makeFixedClock(), registry).publish(
			makePayload(prProfile, registry, {
				remotePath,
				markdownContent,
				markdownSha256,
				markdownBlobSha1,
				assets: [reusedAsset],
				reusableRemoteAssetBlobs: reusableMap,
				baseTreeSha,
				existingPrBranch: 'baukasten/media',
				existingPrNumber: 55,
			}),
			VALID_PAT,
		);
		assert.equal(postPatchRes.status, 'reconciliation-required', failureMode);
		if (postPatchRes.status === 'reconciliation-required') {
			assert.equal(postPatchRes.partialCommitSha, COMMIT_NEXT, failureMode);
			assert.equal(postPatchRes.prNumber, 55, failureMode);
			assert.equal(postPatchRes.prBranch, 'baukasten/media', failureMode);
			assert.equal(postPatchRes.prHeadSha, COMMIT_NEXT, failureMode);
		}
		assert.equal(
			postPatchFailTransport.calls.filter((call) => call.method === 'PATCH').length,
			1,
			failureMode,
		);
	}

	// Truncated tree exact-path /contents verification succeeds during publish when regular file SHA matches.
	const truncatedVerifyUrls: string[] = [];
	const truncatedPublishTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: baseTreeSha } });
		}
		if (req.method === 'GET' && req.url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
			return makeResponse(200, { truncated: true, tree: [] });
		}
		if (req.method === 'GET' && req.url.includes(`/contents/${reusedAsset.targetRepoPath}?ref=${COMMIT_BASE}`)) {
			truncatedVerifyUrls.push(req.url);
			return makeResponse(200, { type: 'file', path: reusedAsset.targetRepoPath, sha: reusedBlobSha1 });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			return makeResponse(201, { sha: markdownBlobSha1 });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + '9') });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: COMMIT_NEXT });
		}
		if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/main')) {
			return makeResponse(200, { object: { sha: COMMIT_NEXT } });
		}
		throw new Error(`Unexpected truncated publish request: ${req.method} ${req.url}`);
	});
	const truncPublishRes = await new GitHubProvider(truncatedPublishTransport, makeFixedClock(), registry).publish(
		makePayload(directProfile, registry, {
			remotePath,
			markdownContent,
			markdownSha256,
			markdownBlobSha1,
			assets: [reusedAsset],
			reusableRemoteAssetBlobs: reusableMap,
			baseTreeSha,
		}),
		VALID_PAT,
	);
	assert.equal(truncPublishRes.status, 'succeeded-direct');
	assert.equal(truncatedVerifyUrls.length, 1);
});

test('BAP-106 security negative matrix: tree mode/duplicate poisoning, pre-consume reuse validation, pin bypass, live mismatch, and local digest tampering', async () => {
	const profile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const remotePath = asPosixRelativePath('src/content/blog/sec.md');
	const markdownContent = '# Security\n';
	const markdownBlobSha1 = computeGitBlobSha1Sync(new TextEncoder().encode(markdownContent));
	const markdownSha256 = await sha256Bytes(new TextEncoder().encode(markdownContent));
	const baseTreeSha = asGitCommitSha1('a'.repeat(40));
	const altTreeSha = asGitCommitSha1('b'.repeat(40));
	const assetBytes = new Uint8Array([1, 3, 5, 7]);
	const assetSha256 = await sha256Bytes(assetBytes);
	const assetBlobSha1 = computeGitBlobSha1Sync(assetBytes);
	const asset: GitPublishAssetEntry = {
		sourceVaultPath: asPosixRelativePath('Assets/sec.png'),
		targetRepoPath: asPosixRelativePath('src/assets/blog/sec/sec-11111111.png'),
		outputBytes: assetBytes,
		outputSha256: assetSha256,
		gitBlobSha1: assetBlobSha1,
		transformKind: 'lossless-strip',
		iccRetained: true,
	};
	const validReuse = Object.create(null) as Record<string, GitBlobSha1>;
	validReuse[asset.targetRepoPath] = assetBlobSha1;
	const existing = makeFakeRecord({ remotePath, lastMergedBlobSha: markdownBlobSha1, lastSubmittedBlobSha: markdownBlobSha1 });

	// 1-7: getTreeBlobs rejects missing mode, 120000, 160000, 040000, and duplicate poisoning (regular+non-regular, non-regular+regular, conflicting SHAs).
	const badTrees: Array<{ readonly label: string; readonly truncated: boolean; readonly tree: readonly unknown[] }> = [
		{ label: 'missing-mode-non-truncated', truncated: false, tree: [{ path: asset.targetRepoPath, type: 'blob', sha: assetBlobSha1 }] },
		{ label: 'missing-mode-truncated', truncated: true, tree: [{ path: asset.targetRepoPath, type: 'blob', sha: assetBlobSha1 }] },
		{ label: 'symlink-mode-120000', truncated: false, tree: [{ path: asset.targetRepoPath, type: 'blob', mode: '120000', sha: assetBlobSha1 }] },
		{ label: 'submodule-mode-160000', truncated: false, tree: [{ path: asset.targetRepoPath, type: 'commit', mode: '160000', sha: COMMIT_BASE }] },
		{ label: 'tree-mode-040000', truncated: false, tree: [{ path: asset.targetRepoPath, type: 'tree', mode: '040000', sha: COMMIT_BASE }] },
		{
			label: 'dup-regular-then-symlink',
			truncated: true,
			tree: [
				{ path: asset.targetRepoPath, type: 'blob', mode: '100644', sha: assetBlobSha1 },
				{ path: asset.targetRepoPath, type: 'blob', mode: '120000', sha: BLOB_DRIFT },
			],
		},
		{
			label: 'dup-symlink-then-regular',
			truncated: false,
			tree: [
				{ path: asset.targetRepoPath, type: 'blob', mode: '120000', sha: BLOB_DRIFT },
				{ path: asset.targetRepoPath, type: 'blob', mode: '100644', sha: assetBlobSha1 },
			],
		},
		{
			label: 'dup-regular-then-missing-mode',
			truncated: false,
			tree: [
				{ path: asset.targetRepoPath, type: 'blob', mode: '100644', sha: assetBlobSha1 },
				{ path: asset.targetRepoPath, type: 'blob', sha: assetBlobSha1 },
			],
		},
		{
			label: 'dup-conflicting-sha',
			truncated: false,
			tree: [
				{ path: asset.targetRepoPath, type: 'blob', mode: '100644', sha: assetBlobSha1 },
				{ path: asset.targetRepoPath, type: 'blob', mode: '100644', sha: BLOB_DRIFT },
			],
		},
	];
	for (const tc of badTrees) {
		const treeTransport = new FakeHttpTransport((req) => {
			if (req.url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: COMMIT_BASE } });
			if (req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: baseTreeSha } });
			if (req.url.includes(`/contents/${remotePath}?ref=${COMMIT_BASE}`)) {
				return makeResponse(200, { type: 'file', path: remotePath, sha: markdownBlobSha1, content: bytesToBase64(new TextEncoder().encode(markdownContent)) });
			}
			if (req.url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
				return makeResponse(200, { truncated: tc.truncated, tree: tc.tree });
			}
			throw new Error(`Unexpected request for ${tc.label}: ${req.url}`);
		});
		await assert.rejects(
			() => new GitHubProvider(treeTransport, makeFixedClock(), registry)
				.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, existing, [asset.targetRepoPath]),
			(err: unknown) => err instanceof GitHubProviderError && err.code === 'api-error',
			tc.label,
		);
	}

	// 8-16: Pre-consume validation rejects malformed reusableRemoteAssetBlobs, unsafe keys, base/overwrite conflicts, invalid baseTreeSha, duplicate assets with 0 HTTP calls and unconsumed sessions.
	const zeroTransport = new FakeHttpTransport(() => {
		throw new Error('Zero HTTP calls permitted on pre-consume validation failure');
	});
	const zeroProvider = new GitHubProvider(zeroTransport, makeFixedClock(), registry);

	class CustomMap {}
	const getterMap: Record<string, GitBlobSha1> = {};
	Object.defineProperty(getterMap, asset.targetRepoPath, {
		enumerable: true,
		get: () => assetBlobSha1,
	});
	const symMap: Record<PropertyKey, unknown> = { [asset.targetRepoPath]: assetBlobSha1, [Symbol('bad')]: 'x' };
	const protoOwnMap = JSON.parse(`{"__proto__":"${assetBlobSha1}"}`) as Record<string, GitBlobSha1>;
	const ctorMap = Object.create(null) as Record<string, GitBlobSha1>;
	ctorMap['constructor'] = assetBlobSha1;
	const prototypeKeyMap = Object.create(null) as Record<string, GitBlobSha1>;
	prototypeKeyMap['prototype'] = assetBlobSha1;

	const preConsumeCases: Array<{ readonly label: string; readonly overrides: Partial<GitHubPublishPayload> }> = [
		{ label: 'array', overrides: { reusableRemoteAssetBlobs: [] as unknown as Record<string, GitBlobSha1> } },
		{ label: 'map-instance', overrides: { reusableRemoteAssetBlobs: new Map() as unknown as Record<string, GitBlobSha1> } },
		{ label: 'class-instance', overrides: { reusableRemoteAssetBlobs: new CustomMap() as unknown as Record<string, GitBlobSha1> } },
		{ label: 'null', overrides: { reusableRemoteAssetBlobs: null as unknown as Record<string, GitBlobSha1> } },
		{ label: 'getter-accessor', overrides: { reusableRemoteAssetBlobs: getterMap } },
		{ label: 'symbol-key', overrides: { reusableRemoteAssetBlobs: symMap as Record<string, GitBlobSha1> } },
		{ label: 'proto-own-key', overrides: { reusableRemoteAssetBlobs: protoOwnMap } },
		{ label: 'constructor-key', overrides: { reusableRemoteAssetBlobs: ctorMap } },
		{ label: 'prototype-key', overrides: { reusableRemoteAssetBlobs: prototypeKeyMap } },
		{ label: 'empty-repo-null-base', overrides: { baseCommitSha: null, reusableRemoteAssetBlobs: validReuse } },
		{ label: 'force-overwrite-conflict', overrides: { forceOverwriteConflict: true, reusableRemoteAssetBlobs: validReuse } },
		{ label: 'note-path-in-reuse', overrides: { reusableRemoteAssetBlobs: { [remotePath]: markdownBlobSha1 } } },
		{ label: 'traversal-path', overrides: { reusableRemoteAssetBlobs: { '../escape.png': assetBlobSha1 } } },
		{ label: 'protected-github-path', overrides: { reusableRemoteAssetBlobs: { '.github/workflows/ci.yml': assetBlobSha1 } } },
		{ label: 'encoded-traversal-path', overrides: { reusableRemoteAssetBlobs: { 'src/assets/%2e%2e/x.png': assetBlobSha1 } } },
		{ label: 'path-not-in-assets', overrides: { reusableRemoteAssetBlobs: { 'src/assets/blog/sec/other.png': assetBlobSha1 } } },
		{ label: 'invalid-sha-format', overrides: { reusableRemoteAssetBlobs: { [asset.targetRepoPath]: 'NOT_A_SHA' as GitBlobSha1 } } },
		{ label: 'mismatched-sha', overrides: { reusableRemoteAssetBlobs: { [asset.targetRepoPath]: BLOB_DRIFT } } },
		{ label: 'invalid-base-tree-sha', overrides: { baseTreeSha: 'not-a-hex-tree-sha', reusableRemoteAssetBlobs: validReuse } },
		{ label: 'duplicate-asset-path', overrides: { assets: [asset, asset] } },
	];

	for (const tc of preConsumeCases) {
		const sessionId = `pre-consume-${tc.label}`;
		const payloadAssets = tc.overrides.assets ?? [asset];
		if (tc.label !== 'duplicate-asset-path') {
			issueSessionForPayload(registry, profile, remotePath, markdownSha256, markdownBlobSha1, SHA_SNAP, payloadAssets, sessionId);
		}
		const res = await zeroProvider.publish(
			{
				...makePayload(profile, registry, {
					remotePath,
					markdownContent,
					markdownSha256,
					markdownBlobSha1,
					assets: payloadAssets,
					confirmationSessionId: tc.label === 'duplicate-asset-path' ? 'unused-dup-session' : sessionId,
					...tc.overrides,
				}),
			},
			VALID_PAT,
		);
		assert.equal(res.status, 'failed', tc.label);
		if (res.status === 'failed') {
			assert.equal(res.code, 'validation-error', tc.label);
			assert.equal(res.retryable, false, tc.label);
			assert.equal('assetTransfer' in res, false, tc.label);
		}
		if (tc.label !== 'duplicate-asset-path') {
			// Verify confirmation session remained unconsumed.
			const replay = registry.consume(sessionId, {
				now: T0,
				profileId: profile.profileId,
				destination: {
					owner: 'horace',
					repo: 'astro-blog',
					targetBranch: 'main',
					publishMode: 'direct',
					contentDir: profile.contentDir,
					assetsDir: profile.assetsDir,
				},
				snapshotHash: SHA_SNAP,
				artifactPins: [
					{ repoPath: remotePath, contentSha256: markdownSha256, gitBlobSha1: markdownBlobSha1 },
					{ repoPath: asset.targetRepoPath, contentSha256: assetSha256, gitBlobSha1: assetBlobSha1 },
				],
			});
			assert.equal(replay.ok, true, `${tc.label}: session should stay unconsumed`);
		}
	}
	assert.equal(zeroTransport.calls.length, 0);

	// 17: Pin bypass — omitting reused asset from confirmation session artifactPins fails with 0 HTTP calls.
	const missingPinSession = issueSessionForPayload(registry, profile, remotePath, markdownSha256, markdownBlobSha1, SHA_SNAP, [], 'missing-reused-pin');
	const pinBypassRes = await zeroProvider.publish(
		makePayload(profile, registry, {
			remotePath,
			markdownContent,
			markdownSha256,
			markdownBlobSha1,
			assets: [asset],
			reusableRemoteAssetBlobs: validReuse,
			confirmationSessionId: missingPinSession,
		}),
		VALID_PAT,
	);
	assert.equal(pinBypassRes.status, 'failed');
	assert.equal(zeroTransport.calls.length, 0);

	// 18: Supplied baseTreeSha mismatch & invalid live base tree SHA fail closed with 0 writes.
	const mismatchTreeTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: altTreeSha } });
		}
		throw new Error(`Must not write after baseTreeSha mismatch: ${req.method} ${req.url}`);
	});
	const treeMismatchRes = await new GitHubProvider(mismatchTreeTransport, makeFixedClock(), registry).publish(
		makePayload(profile, registry, {
			remotePath,
			markdownContent,
			markdownSha256,
			markdownBlobSha1,
			assets: [asset],
			reusableRemoteAssetBlobs: validReuse,
			baseTreeSha,
		}),
		VALID_PAT,
	);
	assert.equal(treeMismatchRes.status, 'failed');
	if (treeMismatchRes.status === 'failed') {
		assert.equal(treeMismatchRes.code, 'validation-error');
	}

	const invalidLiveTreeTransport = new FakeHttpTransport((req) => {
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'non-hex-tree-id' } });
		}
		throw new Error(`Must not proceed on invalid live tree SHA: ${req.method} ${req.url}`);
	});
	const invalidLiveTreeRes = await new GitHubProvider(invalidLiveTreeTransport, makeFixedClock(), registry).publish(
		makePayload(profile, registry, {
			remotePath,
			markdownContent,
			markdownSha256,
			markdownBlobSha1,
			assets: [asset],
			reusableRemoteAssetBlobs: validReuse,
		}),
		VALID_PAT,
	);
	assert.equal(invalidLiveTreeRes.status, 'failed');

	// 19: Live base tree missing/changed/symlinked asset fails closed before any POST/PATCH writes.
	for (const liveEntry of [
		[],
		[{ path: asset.targetRepoPath, type: 'blob', mode: '100644', sha: BLOB_DRIFT }],
		[{ path: asset.targetRepoPath, type: 'blob', mode: '120000', sha: assetBlobSha1 }],
	]) {
		const driftedLiveTransport = new FakeHttpTransport((req) => {
			if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
				return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: baseTreeSha } });
			}
			if (req.method === 'GET' && req.url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
				return makeResponse(200, { truncated: false, tree: liveEntry });
			}
			throw new Error(`Must not write when live tree verification fails: ${req.method} ${req.url}`);
		});
		const driftedRes = await new GitHubProvider(driftedLiveTransport, makeFixedClock(), registry).publish(
			makePayload(profile, registry, {
				remotePath,
				markdownContent,
				markdownSha256,
				markdownBlobSha1,
				assets: [asset],
				reusableRemoteAssetBlobs: validReuse,
				baseTreeSha,
			}),
			VALID_PAT,
		);
		assert.equal(driftedRes.status, 'failed');
		assert.equal(driftedLiveTransport.calls.every((call) => call.method === 'GET'), true);
	}

	// 20: Local byte tampering on reused asset (mutated bytes or non-Uint8Array) fails closed with ZERO POST calls (no orphan note blob).
	for (const tamperedBytes of [new Uint8Array([9, 9, 9, 9]), 'not-bytes' as unknown as Uint8Array]) {
		const tamperAsset: GitPublishAssetEntry = { ...asset, outputBytes: tamperedBytes };
		const tamperTransport = new FakeHttpTransport((req) => {
			if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
				return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: baseTreeSha } });
			}
			if (req.method === 'GET' && req.url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
				return makeResponse(200, {
					truncated: false,
					tree: [{ path: asset.targetRepoPath, type: 'blob', mode: '100644', sha: assetBlobSha1 }],
				});
			}
			throw new Error(`Must not perform any write/blob upload on local tamper: ${req.method} ${req.url}`);
		});
		const tamperRes = await new GitHubProvider(tamperTransport, makeFixedClock(), registry).publish(
			makePayload(profile, registry, {
				remotePath,
				markdownContent,
				markdownSha256,
				markdownBlobSha1,
				assets: [tamperAsset],
				reusableRemoteAssetBlobs: validReuse,
				baseTreeSha,
			}),
			VALID_PAT,
		);
		assert.equal(tamperRes.status, 'failed');
		if (tamperRes.status === 'failed') {
			assert.equal(tamperRes.code, 'validation-error');
		}
		assert.equal(tamperTransport.calls.every((call) => call.method === 'GET'), true);
		assert.equal(tamperTransport.calls.filter((call) => call.method === 'POST').length, 0);
	}
});

test('BAP-106 F1 & F3: tiered blob timeouts, zero write retries, transport clamping/CRLF guards, and User-Agent sanitization', async () => {
	// F1 timeout tier boundaries and invalid-input guards (LOW-5).
	assert.equal(computeBlobUploadTimeoutMs(0), 30_000);
	assert.equal(computeBlobUploadTimeoutMs(1_048_576), 30_000);
	assert.equal(computeBlobUploadTimeoutMs(1_048_577), 60_000);
	assert.equal(computeBlobUploadTimeoutMs(5_242_880), 60_000);
	assert.equal(computeBlobUploadTimeoutMs(5_242_881), 90_000);
	assert.equal(computeBlobUploadTimeoutMs(10_485_760), 90_000);
	assert.equal(computeBlobUploadTimeoutMs(10_485_761), 120_000);
	assert.equal(computeBlobUploadTimeoutMs(20_000_000), 120_000);
	for (const badLength of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, '100' as unknown as number]) {
		assert.throws(() => computeBlobUploadTimeoutMs(badLength), TypeError, `bad length: ${String(badLength)}`);
	}

	// F3 User-Agent formatting and sanitization.
	assert.equal(DEFAULT_GITHUB_USER_AGENT, 'Baukasten-Press/unknown');
	assert.equal(formatGitHubUserAgent('0.1.1'), 'Baukasten-Press/0.1.1');
	assert.equal(formatGitHubUserAgent('1.2'), 'Baukasten-Press/1.2');
	assert.equal(formatGitHubUserAgent('1.2.3.4'), 'Baukasten-Press/1.2.3.4');
	assert.equal(formatGitHubUserAgent('1.2.3-beta.1+build.42'), 'Baukasten-Press/1.2.3-beta.1+build.42');
	for (const badVersion of ['', ' 0.1.1', '0.1.1 ', '0.1.1\r\nX: y', 'v0.1.1', '0', '0.1.1;evil', '1'.repeat(65), null, undefined, 42]) {
		assert.equal(formatGitHubUserAgent(badVersion), DEFAULT_GITHUB_USER_AGENT, `version: ${String(badVersion)}`);
	}
	assert.equal(sanitizeUserAgent('Baukasten-Press/0.1.1'), 'Baukasten-Press/0.1.1');
	assert.equal(sanitizeUserAgent('Baukasten-Press/1.0 (desktop)'), 'Baukasten-Press/1.0 (desktop)');
	for (const badUa of ['', ' Leading', 'Trailing ', 'Double  space', 'Bad\r\nHeader: 1', 'Bad\n', 'x'.repeat(129), null, undefined, {}]) {
		assert.equal(sanitizeUserAgent(badUa), DEFAULT_GITHUB_USER_AGENT, `ua: ${String(badUa)}`);
	}

	// Constructor default & sanitization + request timeoutMs propagation + zero retry on POST /git/blobs.
	const profile = makeProfile({ publishMode: 'direct' });
	const registry = new ConfirmationSessionRegistry(() => T0);
	const largeBytes = new Uint8Array(800_000); // base64 > 1_048_576 bytes -> 60_000 ms tier.
	const largeBlobSha1 = computeGitBlobSha1Sync(largeBytes);
	const largeSha256 = await sha256Bytes(largeBytes);
	const largeAsset: GitPublishAssetEntry = {
		sourceVaultPath: asPosixRelativePath('Assets/large.png'),
		targetRepoPath: asPosixRelativePath('src/assets/blog/t/large-11111111.png'),
		outputBytes: largeBytes,
		outputSha256: largeSha256,
		gitBlobSha1: largeBlobSha1,
		transformKind: 'lossless-strip',
		iccRetained: true,
	};
	const noteText = '# Timeout test\n';
	const noteBlobSha1 = computeGitBlobSha1Sync(new TextEncoder().encode(noteText));

	const observedTimeouts: Array<{ method: string; url: string; timeoutMs?: number; userAgent?: string }> = [];
	const timeoutTransport = new FakeHttpTransport((req) => {
		observedTimeouts.push({
			method: req.method,
			url: req.url,
			timeoutMs: req.timeoutMs,
			userAgent: req.headers?.['User-Agent'],
		});
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-t' } });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			const parsed = JSON.parse(String(req.body)) as { content: string };
			if (parsed.content.length > 1_048_576) {
				return makeResponse(201, { sha: largeBlobSha1 });
			}
			return makeResponse(201, { sha: noteBlobSha1 });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			return makeResponse(201, { sha: asGitCommitSha1('9'.repeat(39) + 'a') });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
			return makeResponse(201, { sha: COMMIT_NEXT });
		}
		if (req.method === 'PATCH' && req.url.endsWith('/git/refs/heads/main')) {
			return makeResponse(200, { object: { sha: COMMIT_NEXT } });
		}
		throw new Error(`Unexpected timeout test request: ${req.method} ${req.url}`);
	});

	const defaultUaProvider = new GitHubProvider(timeoutTransport, makeFixedClock(), registry);
	const res1 = await defaultUaProvider.publish(
		makePayload(profile, registry, {
			markdownContent: noteText,
			markdownBlobSha1: noteBlobSha1,
			assets: [largeAsset],
		}),
		VALID_PAT,
	);
	assert.equal(res1.status, 'succeeded-direct');
	assert.equal(observedTimeouts.every((entry) => entry.userAgent === DEFAULT_GITHUB_USER_AGENT), true);
	assert.equal(observedTimeouts.find((entry) => entry.method === 'GET')?.timeoutMs, 15_000);
	const blobCalls = observedTimeouts.filter((entry) => entry.url.endsWith('/git/blobs'));
	assert.equal(blobCalls[0]?.timeoutMs, 30_000);
	assert.equal(blobCalls[1]?.timeoutMs, 60_000);
	assert.equal(observedTimeouts.find((entry) => entry.url.endsWith('/git/trees'))?.timeoutMs, 30_000);
	assert.equal(observedTimeouts.find((entry) => entry.url.endsWith('/git/commits') && entry.method === 'POST')?.timeoutMs, 30_000);
	assert.equal(observedTimeouts.find((entry) => entry.method === 'PATCH')?.timeoutMs, 30_000);

	// Poisoned constructor User-Agent is sanitized; POST /git/blobs never retries on 503.
	let blobAttempts = 0;
	let sawUserAgent = '';
	const noRetryBlobTransport = new FakeHttpTransport((req) => {
		sawUserAgent = req.headers?.['User-Agent'] ?? '';
		if (req.method === 'GET' && req.url.endsWith(`/git/commits/${COMMIT_BASE}`)) {
			return makeResponse(200, { sha: COMMIT_BASE, tree: { sha: 'tree-t' } });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			blobAttempts += 1;
			return makeResponse(503, { message: 'Temporary overload' });
		}
		throw new Error(`Unexpected: ${req.method} ${req.url}`);
	});
	const poisonedProvider = new GitHubProvider(
		noRetryBlobTransport,
		makeFixedClock(),
		registry,
		'Baukasten-Press/1.0\r\nX-Injected: bad',
	);
	const failedBlob = await poisonedProvider.publish(
		makePayload(profile, registry, {
			markdownContent: noteText,
			markdownBlobSha1: noteBlobSha1,
		}),
		VALID_PAT,
	);
	assert.equal(failedBlob.status, 'failed');
	assert.equal('assetTransfer' in failedBlob, false);
	assert.equal(blobAttempts, 1);
	assert.equal(sawUserAgent, DEFAULT_GITHUB_USER_AGENT);

	// MEDIUM-2: Real executed tests against pure Obsidian-free github-http-transport-core.
	assert.equal(MIN_TIMEOUT_MS, 1_000);
	assert.equal(GET_TIMEOUT_MS, 15_000);
	assert.equal(WRITE_TIMEOUT_MS, 30_000);
	assert.equal(MAX_TIMEOUT_MS, 120_000);
	assert.equal(resolveHttpRequestTimeoutMs('GET'), 15_000);
	assert.equal(resolveHttpRequestTimeoutMs('POST'), 30_000);
	assert.equal(resolveHttpRequestTimeoutMs('PATCH'), 30_000);
	assert.equal(resolveHttpRequestTimeoutMs('PUT'), 30_000);
	assert.equal(resolveHttpRequestTimeoutMs('DELETE'), 30_000);
	assert.equal(resolveHttpRequestTimeoutMs('GET', 0.1), 1_000);
	assert.equal(resolveHttpRequestTimeoutMs('GET', 1), 1_000);
	assert.equal(resolveHttpRequestTimeoutMs('POST', 500), 1_000);
	assert.equal(resolveHttpRequestTimeoutMs('POST', 1_500.2), 1_501);
	assert.equal(resolveHttpRequestTimeoutMs('POST', 120_000), 120_000);
	assert.equal(resolveHttpRequestTimeoutMs('POST', 999_999_999), 120_000);
	assert.equal(resolveHttpRequestTimeoutMs('POST', 2 ** 32), 120_000);
	for (const badTimeout of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, '5000' as unknown as number, null as unknown as number]) {
		assert.throws(() => resolveHttpRequestTimeoutMs('GET', badTimeout), TypeError, `bad timeoutMs: ${String(badTimeout)}`);
	}

	let requestCalls = 0;
	let timeoutCalls = 0;
	const neverDeps = {
		requestFn: async () => {
			requestCalls += 1;
			return { status: 200, headers: {}, text: '' };
		},
		setTimeoutFn: () => {
			timeoutCalls += 1;
			return 1;
		},
		clearTimeoutFn: () => {},
	};

	// Non-https://api.github.com URLs rejected even when custom timeoutMs is supplied.
	for (const badUrl of ['https://evil.example/repos/a/b', 'http://api.github.com/repos/a/b', 'https://api.github.com.evil/x']) {
		await assert.rejects(
			() => executeGitHubHttpRequest({ url: badUrl, method: 'GET', timeoutMs: 45_000 }, neverDeps),
			TypeError,
			badUrl,
		);
	}
	// CRLF / control-character header keys and values rejected without echoing secret values.
	await assert.rejects(
		() => executeGitHubHttpRequest({
			url: 'https://api.github.com/repos/a/b',
			method: 'GET',
			headers: { 'X-Bad\r\nKey': 'value' },
		}, neverDeps),
		(err: unknown) => err instanceof TypeError && !err.message.includes('value'),
	);
	await assert.rejects(
		() => executeGitHubHttpRequest({
			url: 'https://api.github.com/repos/a/b',
			method: 'GET',
			headers: { Authorization: 'Bearer secret_pat\r\nInjected: 1' },
		}, neverDeps),
		(err: unknown) => err instanceof TypeError && !err.message.includes('secret_pat'),
	);
	assert.equal(requestCalls, 0);
	assert.equal(timeoutCalls, 0);

	// Success path: Content-Type extraction, Uint8Array buffer copy, header lowercasing, safe JSON parsing, clearTimeout called with timerId 0.
	const sourceBytes = new Uint8Array([1, 2, 3, 4]);
	let capturedParams: { contentType?: string; headers: Record<string, string>; body?: string | ArrayBuffer; throw: false } | null = null;
	let clearedIds: number[] = [];
	let scheduledMs = -1;
	const okResponse = await executeGitHubHttpRequest<number>(
		{
			url: 'https://api.github.com/repos/horace/astro-blog/git/blobs',
			method: 'POST',
			headers: {
				'Content-Type': 'application/octet-stream',
				'User-Agent': 'Baukasten-Press/0.1.1',
			},
			body: sourceBytes,
			timeoutMs: 45_000.2,
		},
		{
			requestFn: async (params) => {
				capturedParams = params;
				sourceBytes[0] = 99;
				return {
					status: 201,
					headers: { 'X-RateLimit-Remaining': '4999' },
					text: '{"ok":true}',
				};
			},
			setTimeoutFn: (_fn, ms) => {
				scheduledMs = ms;
				return 0;
			},
			clearTimeoutFn: (id) => {
				clearedIds.push(id);
			},
		},
	);
	assert.equal(scheduledMs, 45_001);
	assert.deepEqual(clearedIds, [0]);
	assert.equal(capturedParams?.throw, false);
	assert.equal(capturedParams?.contentType, 'application/octet-stream');
	assert.equal(capturedParams?.headers['Content-Type'], undefined);
	assert.equal(capturedParams?.headers['User-Agent'], 'Baukasten-Press/0.1.1');
	assert.ok(capturedParams?.body instanceof ArrayBuffer);
	assert.deepEqual(Array.from(new Uint8Array(capturedParams.body)), [1, 2, 3, 4]);
	assert.equal(okResponse.status, 201);
	assert.deepEqual(okResponse.headers, { 'x-ratelimit-remaining': '4999' });
	assert.deepEqual(okResponse.json, { ok: true });

	// Timeout path: rejects with sanitized timeout message and always clears timer in finally.
	clearedIds = [];
	await assert.rejects(
		() => executeGitHubHttpRequest<number>(
			{
				url: 'https://api.github.com/repos/horace/astro-blog/git/blobs',
				method: 'POST',
				timeoutMs: 250,
			},
			{
				requestFn: () => new Promise(() => {
					// intentionally unresolved to exercise timeout race
				}),
				setTimeoutFn: (fn, ms) => {
					scheduledMs = ms;
					queueMicrotask(fn);
					return 77;
				},
				clearTimeoutFn: (id) => {
					clearedIds.push(id);
				},
			},
		),
		(err: unknown) => err instanceof Error && err.message === 'GitHub API request timed out after 1000 ms.',
	);
	assert.equal(scheduledMs, 1_000);
	assert.deepEqual(clearedIds, [77]);
});

test('BAP-108 / BAP-112 / BAP-113: buildPublishedSlugMap strict eligibility, root stem ambiguity, rekey cleanup, and lookupPublishedUrl multi-match fail-closed', async () => {
	let primary: string | null = null;
	let backup: string | null = null;
	const storage: IndexStoragePort = {
		readPrimary: async () => primary,
		readBackup: async () => backup,
		writeBackup: async (content) => { backup = content; },
		writePrimary: async (content) => { primary = content; },
	};
	const service = new PublicationIndexService(storage, { clock: makeFixedClock() });
	const profile = makeProfile({ siteBase: '/notes/' });

	// 1. First-time open PR (lastMergedBlobSha: null) is excluded.
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/OpenPrOnly.md'),
		remotePath: asPosixRelativePath('src/content/blog/open-pr-only.md'),
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: BLOB_OLD,
		lastPrNumber: 12,
		prBranch: 'baukasten/open-pr-only',
		prHeadSha: COMMIT_PR_HEAD,
	}));

	// 2. Migrating note with pendingMigration uses merged remotePath, NEVER pendingMigration.targetRemotePath.
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/Migrating.md'),
		remotePath: asPosixRelativePath('src/content/blog/old-mig.md'),
		lastMergedBlobSha: BLOB_OLD,
		lastPrNumber: 15,
		prBranch: 'baukasten/mig',
		prHeadSha: COMMIT_PR_HEAD,
		pendingMigration: {
			targetRemotePath: asPosixRelativePath('src/content/blog/new-mig.md'),
			oldPathDisposition: 'keep-old',
			expectedOldRemoteBlobSha: null,
		},
	}));

	// 3. Non-.md, dotfile, outside-contentDir records are excluded.
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/NotMd.txt'),
		remotePath: asPosixRelativePath('src/content/blog/not-md.md'),
		lastMergedBlobSha: BLOB_OLD,
	}));
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/.md'),
		remotePath: asPosixRelativePath('src/content/blog/dot-local.md'),
		lastMergedBlobSha: BLOB_OLD,
	}));
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/Outside.md'),
		remotePath: asPosixRelativePath('src/content/other/outside.md'),
		lastMergedBlobSha: BLOB_OLD,
	}));
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/DotRemote.md'),
		remotePath: asPosixRelativePath('src/content/blog/.md'),
		lastMergedBlobSha: BLOB_OLD,
	}));
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/HiddenDir.md'),
		remotePath: asPosixRelativePath('src/content/blog/.hidden/file.md'),
		lastMergedBlobSha: BLOB_OLD,
	}));

	// 4. Root-level Shared.md + nested b/Shared.md suppress bare "Shared" while keeping path-qualified & .md keys.
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Shared.md'),
		remotePath: asPosixRelativePath('src/content/blog/root-shared.md'),
		lastMergedBlobSha: BLOB_OLD,
	}));
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('b/Shared.md'),
		remotePath: asPosixRelativePath('src/content/blog/b-shared.md'),
		lastMergedBlobSha: BLOB_MERGED,
	}));

	// 5. Index note URL handling.
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/Home.md'),
		remotePath: asPosixRelativePath('src/content/blog/index.md'),
		lastMergedBlobSha: BLOB_OLD,
	}));
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/Guide.md'),
		remotePath: asPosixRelativePath('src/content/blog/guide/index.md'),
		lastMergedBlobSha: BLOB_OLD,
	}));

	// 6. Pending publish intent remotePath is ignored; merged remotePath wins.
	await service.upsertRecord(makeFakeRecord({
		localPath: asPosixRelativePath('Notes/PendingUpdate.md'),
		remotePath: asPosixRelativePath('src/content/blog/merged-update.md'),
		lastMergedBlobSha: BLOB_OLD,
		pendingPublish: {
			intentId: 'pending-slug-intent',
			publishMode: 'direct',
			targetRepo: profile.targetRepo,
			targetBranch: profile.targetBranch,
			remotePath: asPosixRelativePath('src/content/blog/pending-target.md'),
			expectedBlobSha: BLOB_DRIFT,
			snapshotHash: SHA_SNAP,
			prBranch: null,
			startedAt: T0,
			baseCommitSha: COMMIT_BASE,
		},
	}));

	const slugMap = await service.buildPublishedSlugMap(profile);
	assert.equal(slugMap.get('OpenPrOnly'), undefined);
	assert.equal(slugMap.get('Migrating'), '/notes/old-mig/');
	assert.equal(Array.from(slugMap.values()).includes('/notes/new-mig/'), false);
	assert.equal(slugMap.get('NotMd'), undefined);
	assert.equal(slugMap.get('Notes/NotMd.txt'), undefined);
	assert.equal(slugMap.get('Outside'), undefined);
	assert.equal(slugMap.get('DotRemote'), undefined);
	assert.equal(slugMap.get('HiddenDir'), undefined);
	assert.equal(slugMap.get('Shared'), undefined);
	assert.equal(slugMap.get('Shared.md'), '/notes/root-shared/');
	assert.equal(slugMap.get('b/Shared'), '/notes/b-shared/');
	assert.equal(slugMap.get('b/Shared.md'), '/notes/b-shared/');
	assert.equal(slugMap.get('Home'), '/notes/');
	assert.equal(slugMap.get('Guide'), '/notes/guide/');
	assert.equal(slugMap.get('PendingUpdate'), '/notes/merged-update/');
	assert.equal(Array.from(slugMap.values()).includes('/notes/pending-target/'), false);

	// 7. rekeyOnRename leaves zero stale keys in slug map.
	await service.rekeyOnRename(
		asPosixRelativePath('Notes/Migrating.md'),
		asPosixRelativePath('Notes/Migrating Renamed.md'),
	);
	const afterRekey = await service.buildPublishedSlugMap(profile);
	assert.equal(afterRekey.get('Migrating'), undefined);
	assert.equal(afterRekey.get('Notes/Migrating'), undefined);
	assert.equal(afterRekey.get('Notes/Migrating.md'), undefined);
	assert.equal(afterRekey.get('Migrating Renamed'), '/notes/old-mig/');
	assert.equal(afterRekey.get('Notes/Migrating Renamed.md'), '/notes/old-mig/');

	// 8. lookupPublishedUrl fails closed on multi-match case-insensitive / NFC-NFD ambiguity.
	const vault: VaultSourcePort = {
		getConfigDir: () => `.${'obsidian'}`,
		findUnsavedViews: () => [],
		readNote: async () => '---\ntitle: Test\n---\n\nLink [[CAFE]] and [[caf\u00e9]].\n',
		readAssetBytes: async () => null,
		exists: async () => false,
		resolveLinkTarget: () => null,
	};
	const yamlCodec: YamlCodecPort = {
		parse: () => ({ title: 'Test' }),
		stringify: () => 'title: Test\n',
	};
	const pipeline = new ContentPipeline(vault, yamlCodec, makeFixedClock());
	const ambiguousMap = new Map<string, string>([
		['cafe', '/notes/cafe-lower/'],
		['Cafe', '/notes/cafe-title/'],
	]);
	const processed = await pipeline.process(
		{
			sourcePath: asPosixRelativePath('Notes/Test.md'),
			rawMarkdown: 'See [[CAFE]] and [[normal]].\n',
			sourceSha256: SHA_NOTE,
			capturedAt: T0,
			assets: [],
		},
		profile,
		{
			publishedSlugMap: new Map<string, string>([
				...ambiguousMap.entries(),
				['Normal', '/notes/normal/'],
				['Normal.md', '/notes/normal/'],
			]),
			existingRecord: null,
			processedAssetPathsBySource: {},
			resolveVaultAssetPath: () => null,
		},
	);
	assert.equal(processed.ok, false);
	assert.ok(processed.diagnostics.some((d) => d.code === 'PRIVATE_WIKILINK' && d.refId === 'wikilink:CAFE'));
	assert.ok(processed.derivedMarkdown.includes('[normal](/notes/normal/)'));
});
