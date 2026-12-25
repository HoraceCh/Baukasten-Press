import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
	GitHubProvider,
	GitHubProviderError,
	evaluateRemoteTreeMatch,
} from '../src/adapters/github/github-provider';
import {
	IndexCorruptedError,
	PublicationIndexService,
	type IndexStoragePort,
} from '../src/application/publication-index-service';
import { SiteProfileService } from '../src/application/site-profile-service';
import type {
	ClockPort,
	HttpRequestOptions,
	HttpResponseData,
	HttpTransportPort,
	SecretCredentialPort,
	SiteProfileStorePort,
} from '../src/application/ports';
import type { GitHubPublishPayload, GitPublishAssetEntry } from '../src/contracts/git-provider';
import {
	createEmptyPublicationIndexFile,
	indexRecordKey,
	type PendingPublishIntentV1,
	type PublicationIndexRecordV1,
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
	type PluginSettingsEnvelopeV3,
} from '../src/contracts/site-profile';
import { ConfirmationSessionRegistry } from '../src/contracts/v422-security';
import {
	asContentSha256,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	bytesToBase64,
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

function makeFakeRecord(overrides: Partial<PublicationIndexRecordV1> = {}): PublicationIndexRecordV1 {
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
	assert.deepEqual(sync, {
		kind: 'empty-repository',
		targetBranch: 'main',
	});

	// 404 on branch ref also detects empty repository when repo metadata itself is readable.
	const transport404 = new FakeHttpTransport((req) => {
		if (req.url.endsWith('/repos/horace/astro-blog')) {
			return makeResponse(200, { default_branch: 'main', permissions: { push: true } });
		}
		return makeResponse(404, { message: 'Not Found' });
	});
	const provider404 = new GitHubProvider(transport404, makeFixedClock(), registry);
	assert.deepEqual(await provider404.checkRemoteSyncStatus(profile, VALID_PAT, remotePath, null), {
		kind: 'empty-repository',
		targetBranch: 'main',
	});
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
			return makeResponse(201, { sha: 'tree-next-1' });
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
					{ path: remotePath, type: 'blob', sha: noteSha },
					{ path: assetPath, type: 'blob', sha: assetSha },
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
			return makeResponse(201, { sha: 'tree-pr-1' });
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
			return makeResponse(200, { tree: [{ path: remotePath, type: 'blob', sha: BLOB_OLD }] });
		}
		if (req.method === 'GET' && req.url.endsWith(`/compare/${COMMIT_PR_HEAD}...${COMMIT_TARGET_ADV}`)) {
			return makeResponse(200, { status: 'ahead', ahead_by: 2, commits: [] });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
			return makeResponse(201, { sha: remoteSha });
		}
		if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
			return makeResponse(201, { sha: 'tree-pr-next' });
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
			return makeResponse(200, { tree: [{ path: remotePath, type: 'blob', sha: targetBlobAtMain }] });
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
			return makeResponse(201, { sha: 'tree-next' });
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
	assert.deepEqual(initial, { index: createEmptyPublicationIndexFile(), recoveredFromBackup: false });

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
	let storedSecret: string | null = null;

	const store: SiteProfileStorePort = {
		loadEnvelope: async (): Promise<PluginDataLoadResult> => parsePluginDataEnvelope(storedRaw),
		saveEnvelope: async (envelope: PluginSettingsEnvelopeV3): Promise<void> => {
			storedRaw = envelope;
		},
	};
	const secrets: SecretCredentialPort = {
		getGitHubPat: async () => storedSecret,
		setGitHubPat: async (token) => {
			storedSecret = token;
		},
		clearGitHubPat: async () => {
			storedSecret = null;
		},
	};

	const service = new SiteProfileService(store, secrets);
	assert.equal((await service.loadState()).kind, 'legacy-v1');
	assert.equal(await service.getActiveProfile(), null);

	const profile = makeProfile({ targetRepo: 'horace/astro-blog' });
	await service.saveProfile(profile);
	const afterSave = storedRaw as PluginSettingsEnvelopeV3;
	assert.equal(afterSave.schemaVersion, 3);
	assert.deepEqual(afterSave.legacyQueueArchive, { schemaVersion: 1, queue: [{ sourcePath: 'Notes/Legacy.md', queuedAt: T0 }] });

	// PAT management delegates exclusively to SecretCredentialPort and never touches data.json.
	assert.equal(await service.getPatPresence(), false);
	const badPat = await service.savePat('Bearer ghp_wrong');
	assert.equal(badPat.ok, false);
	const goodPat = await service.savePat(`  ${VALID_PAT}  `);
	assert.deepEqual(goodPat, { ok: true, isFineGrained: true });
	assert.equal(await service.getPatPresence(), true);
	assert.equal(JSON.stringify(storedRaw).includes(VALID_PAT), false);
	await service.clearPat();
	assert.equal(await service.getPatPresence(), false);

	// Corrupted envelope never fabricates default profile and refuses overwrite.
	storedRaw = { schemaVersion: 99, corrupted: true };
	assert.equal(await service.getActiveProfile(), null);
	await assert.rejects(() => service.saveProfile(profile), /corrupted/i);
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

	// Literal JSON null returns fresh-empty.
	const literalNullResult = await resolvePluginDataFromDisk({
		exists: async () => true,
		read: async () => 'null',
	}, dataPath);
	assert.equal(literalNullResult?.kind, 'fresh-empty');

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
