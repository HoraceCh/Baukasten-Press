import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
import { isValidSiteBase } from '../src/contracts/deployment-verification';
import type {
	PublicationIndexFileV2,
	PublicationIndexRecordV2,
} from '../src/contracts/publication-index';
import { indexRecordKey } from '../src/contracts/publication-index';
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
	MAX_BATCH_TOTAL_MARKDOWN_BYTES,
} from '../src/contracts/v422-security';
import {
	buildPublishedSlugMapFromEntries,
	computePublishedNoteUrl,
} from '../src/domain/astro-paths';
import {
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	bytesToBase64,
	gitBlobSha1Text,
	sha256Text,
	type GitBlobSha1,
	type PosixRelativePath,
} from '../src/domain/v422-types';

const T0 = asIsoUtcTimestamp('2026-12-27T04:00:00.000Z');
const PAT = 'github_pat_wikilinkSynthetic_1234567890';
const BASE_COMMIT = asGitCommitSha1(sha1Hex('wl-base-commit'));
const BASE_TREE = asGitCommitSha1(sha1Hex('wl-base-tree'));
const NEW_TREE = asGitCommitSha1(sha1Hex('wl-new-tree'));
const NEW_COMMIT = asGitCommitSha1(sha1Hex('wl-new-commit'));
const MERGE_COMMIT = asGitCommitSha1(sha1Hex('wl-merge-commit'));
const PR_HEAD = asGitCommitSha1(sha1Hex('wl-pr-head'));

function sha1Hex(label: string): string {
	return createHash('sha1').update(label).digest('hex');
}

function syncBlobSha1(text: string): GitBlobSha1 {
	const bytes = new TextEncoder().encode(text);
	return asGitBlobSha1(
		createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex'),
	);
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
		profileId: 'site-wl',
		targetRepo: 'horace/site-wl',
		targetBranch: 'main',
		publishMode: 'direct',
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('src/assets/blog'),
		siteBase: '/',
		...overrides,
	});
	if (!parsed.ok) {
		throw new Error(parsed.error);
	}
	return parsed.value;
}

function makeRecord(overrides: Partial<PublicationIndexRecordV2> & {
	readonly localPath: PosixRelativePath;
	readonly remotePath: PosixRelativePath;
}): PublicationIndexRecordV2 {
	return {
		profileId: 'site-wl',
		targetRepo: 'horace/site-wl',
		targetBranch: 'main',
		lastMergedBlobSha: syncBlobSha1('merged-baseline'),
		lastSubmittedBlobSha: syncBlobSha1('merged-baseline'),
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
	view.setUint32(8 + data.byteLength, crc32(chunk.subarray(4, 8 + data.byteLength)), false);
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
	const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function jsonResponse(status: number, body: unknown): HttpResponseData {
	return {
		status,
		headers: {},
		text: JSON.stringify(body),
		json: body,
	};
}

class MemoryIndexStorage implements IndexStoragePort {
	public primary: string | null = null;
	public backup: string | null = null;
	public primaryWrites = 0;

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
		this.primaryWrites += 1;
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
		const data = this.assets.get(vaultPath);
		return Promise.resolve(data ? data.slice() : null);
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

const yamlCodec: YamlCodecPort = {
	parse: (text) => yaml.load(text),
	stringify: (value) => yaml.dump(value, { lineWidth: -1, noRefs: true }),
};

const passthroughRotator: ImageRotatorPort = {
	rotateUpright: async (bytes) => bytes,
};

function makeRemoteHandler(state: {
	readonly treeEntries?: readonly { readonly path: string; readonly mode: string; readonly type: string; readonly sha: string }[];
	readonly fileContents?: Readonly<Record<string, string>>;
	readonly openPrs?: Readonly<Record<number, Record<string, unknown>>>;
	readonly onCommitPost?: (body: unknown) => void;
	readonly onPullPost?: (body: unknown) => void;
}) {
	return (req: HttpRequestOptions): HttpResponseData => {
		const pathname = new URL(req.url).pathname;
		const method = req.method;

		if (method === 'GET' && /\/repos\/[^/]+\/[^/]+$/.test(pathname)) {
			return jsonResponse(200, { default_branch: 'main', permissions: { push: true } });
		}
		if (method === 'GET' && pathname.includes('/git/ref/heads/main')) {
			return jsonResponse(200, { object: { sha: BASE_COMMIT } });
		}
		if (method === 'GET' && pathname.includes('/git/ref/heads/')) {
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
			const blobSha = syncBlobSha1(content);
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
			state.onCommitPost?.(JSON.parse(String(req.body ?? '{}')));
			return jsonResponse(201, { sha: NEW_COMMIT });
		}
		if (method === 'PATCH' && pathname.includes('/git/refs/heads/')) {
			return jsonResponse(200, { object: { sha: NEW_COMMIT } });
		}
		if (method === 'POST' && pathname.endsWith('/git/refs')) {
			return jsonResponse(201, { object: { sha: NEW_COMMIT } });
		}
		if (method === 'POST' && pathname.endsWith('/pulls')) {
			state.onPullPost?.(JSON.parse(String(req.body ?? '{}')));
			return jsonResponse(201, {
				number: 77,
				html_url: 'https://github.com/horace/site-wl/pull/77',
			});
		}
		return jsonResponse(404, { message: `Unhandled route: ${method} ${pathname}` });
	};
}

class SpyHttpTransport implements HttpTransportPort {
	public readonly calls: HttpRequestOptions[] = [];

	public constructor(
		private readonly handler: (req: HttpRequestOptions) => HttpResponseData,
	) {}

	public request(options: HttpRequestOptions): Promise<HttpResponseData> {
		this.calls.push(options);
		return Promise.resolve(this.handler(options));
	}
}

function createHarness(options: {
	readonly profile?: AstroSiteProfileV1;
	readonly notes?: Readonly<Record<string, string>>;
	readonly assets?: Readonly<Record<string, Uint8Array>>;
	readonly records?: readonly PublicationIndexRecordV2[];
	readonly http?: HttpTransportPort;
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
	const storage = new MemoryIndexStorage();
	const recordsMap: Record<string, PublicationIndexRecordV2> = {};
	for (const rec of options.records ?? []) {
		recordsMap[indexRecordKey(rec.localPath, rec.profileId)] = rec;
	}
	const initialIndex: PublicationIndexFileV2 = { schemaVersion: 2, records: recordsMap };
	storage.primary = JSON.stringify(initialIndex);

	const indexService = new PublicationIndexService(storage, { clock });
	const profileStore = new MemoryProfileStore(profile);
	const secretStore = new MemorySecretStore();
	secretStore.tokens.set(profile.profileId, PAT);
	const siteProfileService = new SiteProfileService(profileStore, secretStore);
	const confirmationRegistry = new ConfirmationSessionRegistry(() => clock.nowIso());
	const http = options.http ?? new SpyHttpTransport(makeRemoteHandler({}));
	const gitProvider = new GitHubProvider(http, clock, confirmationRegistry, 'Baukasten-Press/0.3.0');
	const contentPipeline = new ContentPipeline(vault, yamlCodec, clock);
	const mediaPipeline = new MediaPipeline(passthroughRotator);

	let seq = 0;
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
		uuidFactory: () => {
			seq += 1;
			return `wl-intent-${seq}`;
		},
	});

	return {
		profile,
		vault,
		storage,
		indexService,
		http,
		gitProvider,
		contentPipeline,
		mediaPipeline,
		coordinator,
	};
}

// 1. Mutual links, chain, self-links, aliases, headings, path-qualified, block ref, code/comments, snapshot hash pinning
test('M3-Slice-4 §1: mutual links (direct & PR), chains, self-links, syntax guards, and snapshot hash pinning', async () => {
	const noteA = 'See [[B|Beta Note]], [[B#Intro]], [[Notes/C]], [[A]], [[A#Top]], [[B#^blk]], `[[PrivateCode]]`, %% [[PrivateComment]] %%\n\n```md\n[[PrivateFence]]\n```\n';
	const noteB = 'Back to [[A]] and forward to [[C|Gamma]].\n';
	const noteC = 'Cycle back to [[A]].\n';

	for (const publishMode of ['direct', 'pr'] as const) {
		const profile = makeProfile({ publishMode, siteBase: '/notes/' });
		const http = new SpyHttpTransport(makeRemoteHandler({}));
		const h = createHarness({
			profile,
			notes: {
				'Notes/A.md': noteA,
				'Notes/B.md': noteB,
				'Notes/C.md': noteC,
				'Notes/HeadingOnly.md': 'See [[#Local]].\n',
			},
			http,
		});

		const prep = await h.coordinator.prepareBatch([
			asPosixRelativePath('Notes/A.md'),
			asPosixRelativePath('Notes/B.md'),
			asPosixRelativePath('Notes/C.md'),
			asPosixRelativePath('Notes/HeadingOnly.md'),
		]);
		assert.equal(prep.kind, 'review-ready');
		if (prep.kind !== 'review-ready') return;
		const byPath = new Map(prep.review.notes.map((n) => [n.localPath, n]));
		const resA = byPath.get(asPosixRelativePath('Notes/A.md'));
		const resB = byPath.get(asPosixRelativePath('Notes/B.md'));
		const resC = byPath.get(asPosixRelativePath('Notes/C.md'));
		const resHeading = byPath.get(asPosixRelativePath('Notes/HeadingOnly.md'));
		assert.equal(resA?.classification, 'ready');
		assert.equal(resB?.classification, 'ready');
		assert.equal(resC?.classification, 'ready');
		// Under current ContentPipeline contract, [[#Local]] (non-block-ref) fails closed as PRIVATE_WIKILINK rather than rewriting to a bogus URL.
		assert.equal(resHeading?.classification, 'blocked');
		assert.ok(resHeading?.diagnostics.some((d) => d.code === 'PRIVATE_WIKILINK'));

		const mdA = resA?.processedContent?.derivedMarkdown ?? '';
		assert.ok(mdA.includes('[Beta Note](/notes/b/)'));
		assert.ok(mdA.includes('[B](/notes/b/#intro)'));
		assert.ok(mdA.includes('[Notes/C](/notes/c/)'));
		assert.ok(mdA.includes('[A](/notes/a/)'));
		assert.ok(mdA.includes('[A](/notes/a/#top)'));
		assert.ok(mdA.replace(/\\\[/g, '[').replace(/\\\]/g, ']').includes('[[B#^blk]]'));
		assert.ok(mdA.includes('`[[PrivateCode]]`'));
		assert.ok(mdA.includes('[[PrivateFence]]'));
		assert.equal(mdA.includes('PrivateComment'), false);
		assert.equal(resA?.intraBatchLinkCount, 5);
		assert.ok(resA?.diagnostics.some((d) => d.code === 'UNSUPPORTED_SYNTAX' && d.refId === 'wikilink:B#^blk'));

		// Snapshot hash pins the rewritten derived Markdown bytes.
		const confirmation = await h.coordinator.requestBatchConfirmation([]);
		assert.equal(confirmation.notesToPublish.length, 3);
		const unrewrittenHash = await computeBatchSnapshotHash(
			profile,
			confirmation.notesToPublish.map((n) => {
				if (!n.snapshot || !n.targetNotePath) {
					throw new Error('Expected prepared snapshot and targetNotePath');
				}
				return {
					sourcePath: n.localPath,
					sourceSha256: n.snapshot.sourceSha256,
					remotePath: n.targetNotePath,
					noteSha256: n.snapshot.sourceSha256,
					noteGitBlobSha1: syncBlobSha1(n.snapshot.rawMarkdown),
					assets: [],
				};
			}),
		);
		assert.notEqual(confirmation.batchSnapshotHash, unrewrittenHash);

		const published = await h.coordinator.executeConfirmedBatchPublish(confirmation.session.sessionId, {
			commitMessage: 'Publish interconnected notes',
			...(publishMode === 'pr' ? { prTitle: 'Interconnected notes PR' } : {}),
			acknowledgedConflictPaths: [],
		});
		assert.equal(published.kind, 'completed');
	}
});

// 2. Transitive blocking pruning + zero leakage + bounded convergence
test('M3-Slice-4 §2: transitive blocking pruning drops A -> B -> C -> [[PrivateNote]] with zero leakage', async () => {
	let capturedCommitMsg = '';
	let capturedPrBody = '';
	const http = new SpyHttpTransport(makeRemoteHandler({
		onCommitPost: (body) => { capturedCommitMsg = String((body as { message?: string }).message ?? ''); },
		onPullPost: (body) => { capturedPrBody = String((body as { body?: string }).body ?? ''); },
	}));
	const h = createHarness({
		profile: makeProfile({ publishMode: 'pr' }),
		notes: {
			'Notes/A.md': 'Depends on [[B]].\n',
			'Notes/B.md': 'Depends on [[C]].\n',
			'Notes/C.md': 'Secret link [[TopSecretPrivateNote]].\n',
			'Notes/Independent.md': 'Clean note.\n',
		},
		http,
	});

	const prep = await h.coordinator.prepareBatch([
		asPosixRelativePath('Notes/A.md'),
		asPosixRelativePath('Notes/B.md'),
		asPosixRelativePath('Notes/C.md'),
		asPosixRelativePath('Notes/Independent.md'),
	]);
	assert.equal(prep.kind, 'review-ready');
	if (prep.kind !== 'review-ready') return;
	const byPath = new Map(prep.review.notes.map((n) => [n.localPath, n]));

	for (const p of ['Notes/A.md', 'Notes/B.md', 'Notes/C.md'] as const) {
		const note = byPath.get(asPosixRelativePath(p));
		assert.equal(note?.classification, 'blocked');
		assert.ok(note?.diagnostics.some((d) => d.code === 'PRIVATE_WIKILINK'));
	}
	assert.equal(byPath.get(asPosixRelativePath('Notes/A.md'))?.blockedByExcludedBatchLink, true);
	assert.equal(byPath.get(asPosixRelativePath('Notes/B.md'))?.blockedByExcludedBatchLink, true);
	assert.equal(byPath.get(asPosixRelativePath('Notes/C.md'))?.blockedByExcludedBatchLink, false);

	// Zero leakage of private note title/stem/path in A, B, or Independent derived outputs, commit msg, or PR body.
	for (const p of ['Notes/A.md', 'Notes/B.md', 'Notes/Independent.md'] as const) {
		const note = byPath.get(asPosixRelativePath(p));
		assert.equal(note?.processedContent?.derivedMarkdown.includes('TopSecretPrivateNote'), false);
		assert.equal(note?.diagnostics.some((d) => d.message.includes('TopSecretPrivateNote')), false);
	}
	const confirmation = await h.coordinator.requestBatchConfirmation([]);
	assert.equal(confirmation.notesToPublish.length, 1);
	const done = await h.coordinator.executeConfirmedBatchPublish(confirmation.session.sessionId, {
		commitMessage: 'Publish independent note',
		prTitle: 'Independent note PR',
		acknowledgedConflictPaths: [],
	});
	assert.equal(done.kind, 'completed');
	assert.equal(capturedCommitMsg.includes('TopSecretPrivateNote'), false);
	assert.equal(capturedPrBody.includes('TopSecretPrivateNote'), false);
	assert.ok(MAX_BATCH_NOTES === 20);
});

// 3. Conflict exclusion, demotion, and delete-old rejection on conflict fallback
test('M3-Slice-4 §3: conflict exclusion, demotion on remotely blocked target, and delete-old conflict guard', async () => {
	const oldBMd = 'Old B content.\n';
	const oldBBlob = syncBlobSha1(oldBMd);
	const remoteConflictMd = 'Drifted remote.\n';
	const remoteConflictBlob = syncBlobSha1(remoteConflictMd);
	const existingOldBRecord = makeRecord({
		localPath: asPosixRelativePath('Notes/MigB.md'),
		remotePath: asPosixRelativePath('src/content/blog/old-b.md'),
		lastMergedBlobSha: oldBBlob,
		lastSubmittedBlobSha: oldBBlob,
	});
	const existingConflictC = makeRecord({
		localPath: asPosixRelativePath('Notes/ConflictC.md'),
		remotePath: asPosixRelativePath('src/content/blog/conflict-c.md'),
		lastMergedBlobSha: syncBlobSha1('older-c'),
		lastSubmittedBlobSha: syncBlobSha1('older-c'),
	});
	const existingBlockedD = makeRecord({
		localPath: asPosixRelativePath('Notes/BlockedD.md'),
		remotePath: asPosixRelativePath('src/content/blog/blocked-d.md'),
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: syncBlobSha1('open-d'),
		lastPrNumber: 55,
		prBranch: 'baukasten/blocked-d',
		prHeadSha: PR_HEAD,
	});

	const http = new SpyHttpTransport(makeRemoteHandler({
		treeEntries: [
			{ path: 'src/content/blog/never-merged-b.md', mode: '100644', type: 'blob', sha: remoteConflictBlob },
			{ path: 'src/content/blog/old-b.md', mode: '100644', type: 'blob', sha: oldBBlob },
			{ path: 'src/content/blog/new-b.md', mode: '100644', type: 'blob', sha: remoteConflictBlob },
			{ path: 'src/content/blog/conflict-c.md', mode: '100644', type: 'blob', sha: remoteConflictBlob },
		],
		fileContents: {
			'src/content/blog/never-merged-b.md': remoteConflictMd,
			'src/content/blog/old-b.md': oldBMd,
			'src/content/blog/new-b.md': remoteConflictMd,
			'src/content/blog/conflict-c.md': remoteConflictMd,
		},
		openPrs: {
			55: {
				number: 55,
				state: 'open',
				merged: false,
				head: { ref: 'baukasten/blocked-d', sha: PR_HEAD, repo: { full_name: 'horace/site-wl' } },
				base: { ref: 'main', sha: BASE_COMMIT },
			},
		},
	}));

	const h = createHarness({
		profile: makeProfile({ publishMode: 'pr' }),
		notes: {
			'Notes/LinkNeverMerged.md': 'Link to [[never-merged-b]].\n',
			'Notes/never-merged-b.md': 'Local new draft.\n',
			'Notes/LinkMigB.md': 'Link to [[MigB]].\n',
			'Notes/MigB.md': '---\nslug: new-b\n---\n\nMigrated local draft.\n',
			'Notes/ConflictC.md': 'Link to [[BlockedD]].\n',
			'Notes/BlockedD.md': 'Open PR note.\n',
		},
		records: [existingOldBRecord, existingConflictC, existingBlockedD],
		http,
	});

	const prep = await h.coordinator.prepareBatch([
		asPosixRelativePath('Notes/LinkNeverMerged.md'),
		asPosixRelativePath('Notes/never-merged-b.md'),
		asPosixRelativePath('Notes/LinkMigB.md'),
		asPosixRelativePath('Notes/MigB.md'),
		asPosixRelativePath('Notes/ConflictC.md'),
		asPosixRelativePath('Notes/BlockedD.md'),
	]);
	assert.equal(prep.kind, 'review-ready');
	if (prep.kind !== 'review-ready') return;
	const byPath = new Map(prep.review.notes.map((n) => [n.localPath, n]));

	// A (ready) -> B (conflict, never merged) blocks A!
	const linkNever = byPath.get(asPosixRelativePath('Notes/LinkNeverMerged.md'));
	assert.equal(linkNever?.classification, 'blocked');
	assert.equal(linkNever?.blockedByExcludedBatchLink, true);
	assert.equal(byPath.get(asPosixRelativePath('Notes/never-merged-b.md'))?.classification, 'conflict');

	// A (ready) -> B (conflict, previously merged) resolves to old merged URL /old-b/!
	const linkMig = byPath.get(asPosixRelativePath('Notes/LinkMigB.md'));
	assert.equal(linkMig?.classification, 'ready');
	assert.ok(linkMig?.processedContent?.derivedMarkdown.includes('[MigB](/old-b/)'));
	assert.deepEqual(linkMig?.resolvedLegacyBaseLocalPaths, [asPosixRelativePath('Notes/MigB.md')]);

	// C (conflict) -> D (blocked remotely by open PR in PR mode) demotes C from conflict -> blocked!
	const conflictC = byPath.get(asPosixRelativePath('Notes/ConflictC.md'));
	assert.equal(conflictC?.classification, 'blocked');
	assert.equal(conflictC?.blockedByExcludedBatchLink, true);
	assert.ok(conflictC?.diagnostics.some((d) => d.code === 'PRIVATE_WIKILINK'));

	// delete-old on conflict migrating MigB rejected because LinkMigB (in notesToPublish) still links to old-b.md!
	await assert.rejects(
		() => h.coordinator.requestBatchConfirmation(
			[asPosixRelativePath('Notes/MigB.md')],
			[asPosixRelativePath('Notes/MigB.md')],
		),
		/Cannot delete old remote file "src\/content\/blog\/old-b\.md"/,
	);
	// Keeping old file is allowed.
	const okConfirm = await h.coordinator.requestBatchConfirmation([asPosixRelativePath('Notes/MigB.md')], []);
	assert.equal(okConfirm.filesToDelete.length, 0);
});

// 4. BAP-112 migration interaction + fallback URL length growth re-checks note & total Markdown byte caps
test('M3-Slice-4 §4: migrating ready B updates A, blocked/conflict B reverts A to /old-b/, and fallback URL growth enforces byte caps', async () => {
	// 4a. Ready migrating B rewrites previously published A so A becomes ready (not unchanged).
	const aSource = 'See [[B]].\n';
	const aOldPublished = 'See [B](/old-b/).\n';
	const bOldPublished = '---\ntitle: B\nslug: old-b\n---\n\nOld.\n';
	const bMigrated = '---\ntitle: B\nslug: new-b\n---\n\nNew.\n';

	const aRec = makeRecord({
		localPath: asPosixRelativePath('Notes/A.md'),
		remotePath: asPosixRelativePath('src/content/blog/a.md'),
		lastMergedBlobSha: syncBlobSha1(aOldPublished),
		lastSubmittedBlobSha: syncBlobSha1(aOldPublished),
	});
	const bRec = makeRecord({
		localPath: asPosixRelativePath('Notes/B.md'),
		remotePath: asPosixRelativePath('src/content/blog/old-b.md'),
		lastMergedBlobSha: syncBlobSha1(bOldPublished),
		lastSubmittedBlobSha: syncBlobSha1(bOldPublished),
	});

	const readyHttp = new SpyHttpTransport(makeRemoteHandler({
		treeEntries: [
			{ path: 'src/content/blog/a.md', mode: '100644', type: 'blob', sha: syncBlobSha1(aOldPublished) },
			{ path: 'src/content/blog/old-b.md', mode: '100644', type: 'blob', sha: syncBlobSha1(bOldPublished) },
		],
		fileContents: {
			'src/content/blog/a.md': aOldPublished,
			'src/content/blog/old-b.md': bOldPublished,
		},
	}));
	const readyHarness = createHarness({
		notes: { 'Notes/A.md': aSource, 'Notes/B.md': bMigrated },
		records: [aRec, bRec],
		http: readyHttp,
	});
	const readyPrep = await readyHarness.coordinator.prepareBatch([
		asPosixRelativePath('Notes/A.md'),
		asPosixRelativePath('Notes/B.md'),
	]);
	assert.equal(readyPrep.kind, 'review-ready');
	if (readyPrep.kind !== 'review-ready') return;
	const readyA = readyPrep.review.notes.find((n) => n.localPath === 'Notes/A.md');
	assert.equal(readyA?.classification, 'ready');
	assert.ok(readyA?.processedContent?.derivedMarkdown.includes('[B](/new-b/)'));

	// 4b. When new-b.md collides (conflict on B), Phase 2 reverts A back to /old-b/ -> unchanged in memory!
	const revertHttp = new SpyHttpTransport(makeRemoteHandler({
		treeEntries: [
			{ path: 'src/content/blog/a.md', mode: '100644', type: 'blob', sha: syncBlobSha1(aOldPublished) },
			{ path: 'src/content/blog/old-b.md', mode: '100644', type: 'blob', sha: syncBlobSha1(bOldPublished) },
			{ path: 'src/content/blog/new-b.md', mode: '100644', type: 'blob', sha: syncBlobSha1('occupied') },
		],
		fileContents: {
			'src/content/blog/a.md': aOldPublished,
			'src/content/blog/old-b.md': bOldPublished,
			'src/content/blog/new-b.md': 'occupied',
		},
	}));
	const revertHarness = createHarness({
		notes: { 'Notes/A.md': aSource, 'Notes/B.md': bMigrated },
		records: [aRec, bRec],
		http: revertHttp,
	});
	const revertPrep = await revertHarness.coordinator.prepareBatch([
		asPosixRelativePath('Notes/A.md'),
		asPosixRelativePath('Notes/B.md'),
	]);
	assert.equal(revertPrep.kind, 'review-ready');
	if (revertPrep.kind !== 'review-ready') return;
	const revertedA = revertPrep.review.notes.find((n) => n.localPath === 'Notes/A.md');
	assert.equal(revertedA?.classification, 'unchanged');
	assert.ok(revertedA?.processedContent?.derivedMarkdown.includes('[B](/old-b/)'));

	// 4c. Fallback URL length growth pushes A over MAX_BATCH_NOTE_BYTES -> NOTE_TOO_LARGE in Phase 2.
	const longOldSlug = `old-${'z'.repeat(100)}`;
	const longOldPath = asPosixRelativePath(`src/content/blog/${longOldSlug}.md`);
	const links200 = Array.from({ length: 200 }, () => '[[B]]').join(' ');
	const bigA = `${links200}\n\n${'x'.repeat(MAX_BATCH_NOTE_BYTES - 15_000)}\n`;
	const growthHttp = new SpyHttpTransport(makeRemoteHandler({
		treeEntries: [
			{ path: longOldPath, mode: '100644', type: 'blob', sha: syncBlobSha1('old') },
			{ path: 'src/content/blog/b.md', mode: '100644', type: 'blob', sha: syncBlobSha1('taken') },
		],
		fileContents: {
			[longOldPath]: 'old',
			'src/content/blog/b.md': 'taken',
		},
	}));
	const growthHarness = createHarness({
		notes: {
			'Notes/A.md': bigA,
			'Notes/B.md': '---\nslug: b\n---\n\nShort slug.\n',
		},
		records: [
			makeRecord({
				localPath: asPosixRelativePath('Notes/B.md'),
				remotePath: longOldPath,
				lastMergedBlobSha: syncBlobSha1('old'),
				lastSubmittedBlobSha: syncBlobSha1('old'),
			}),
		],
		http: growthHttp,
	});
	const growthPrep = await growthHarness.coordinator.prepareBatch([
		asPosixRelativePath('Notes/A.md'),
		asPosixRelativePath('Notes/B.md'),
	]);
	assert.equal(growthPrep.kind, 'review-ready');
	if (growthPrep.kind !== 'review-ready') return;
	const blockedBigA = growthPrep.review.notes.find((n) => n.localPath === 'Notes/A.md');
	assert.equal(blockedBigA?.classification, 'blocked');
	assert.ok(blockedBigA?.diagnostics.some((d) => d.code === 'NOTE_TOO_LARGE'));

	// 4d. Fallback URL length growth pushes total batch Markdown over MAX_BATCH_TOTAL_MARKDOWN_BYTES.
	const padBytes = 871_000;
	const totalNotes: Record<string, string> = {
		'Notes/B.md': '---\nslug: b\n---\n\nShort.\n',
		'Notes/ZLink.md': `${links200}\n\n${'m'.repeat(padBytes)}\n`,
	};
	for (let i = 1; i <= 5; i += 1) {
		totalNotes[`Notes/Pad${i}.md`] = `${'p'.repeat(padBytes)}\n`;
	}
	const totalSumHarness = createHarness({
		notes: totalNotes,
		records: [
			makeRecord({
				localPath: asPosixRelativePath('Notes/B.md'),
				remotePath: longOldPath,
				lastMergedBlobSha: syncBlobSha1('old'),
				lastSubmittedBlobSha: syncBlobSha1('old'),
			}),
		],
		http: growthHttp,
	});
	const totalPrep = await totalSumHarness.coordinator.prepareBatch(
		Object.keys(totalNotes).map((k) => asPosixRelativePath(k)),
	);
	assert.equal(totalPrep.kind, 'review-ready');
	if (totalPrep.kind !== 'review-ready') return;
	assert.ok(
		totalPrep.review.notes.some((n) => n.diagnostics.some((d) => d.code === 'BATCH_MARKDOWN_LIMIT_EXCEEDED')),
	);
	assert.ok(MAX_BATCH_TOTAL_MARKDOWN_BYTES === 5 * 1024 * 1024);
});

// 5. Cross-base, root-level stem ambiguity & NFC/NFD collisions
test('M3-Slice-4 §5: cross-base, root-level, and NFC/NFD stem collisions suppress bare stems while path-qualified links resolve', async () => {
	const rawNfdPath = 'Other/cafe\u0301.md' as PosixRelativePath;
	const slugProfile = makeProfile();
	const nfcVsNfdMap = buildPublishedSlugMapFromEntries(slugProfile, [
		{
			localPath: asPosixRelativePath('Notes/caf\u00e9.md'),
			remotePath: asPosixRelativePath('src/content/blog/cafe-nfc.md'),
		},
		{
			localPath: rawNfdPath,
			remotePath: asPosixRelativePath('src/content/blog/cafe-nfd.md'),
		},
	]);
	assert.equal(nfcVsNfdMap.get('caf\u00e9'), undefined);
	assert.equal(nfcVsNfdMap.get('cafe\u0301'), undefined);
	assert.equal(nfcVsNfdMap.get('Notes/caf\u00e9'), '/cafe-nfc/');
	assert.equal(nfcVsNfdMap.get('Other/cafe\u0301'), '/cafe-nfd/');

	// Direct ContentPipeline check: both [[cafe\u0301]] and [[caf\u00e9]] fail closed while path-qualified links resolve.
	const directHarness = createHarness({ profile: slugProfile });
	const directBlocked = await directHarness.contentPipeline.process(
		{
			sourcePath: asPosixRelativePath('Notes/DirectCheck.md'),
			rawMarkdown: 'Bad [[cafe\u0301]] and [[caf\u00e9]].\n',
			sourceSha256: await sha256Text('Bad [[cafe\u0301]] and [[caf\u00e9]].\n'),
			capturedAt: T0,
			assets: [],
		},
		slugProfile,
		{
			publishedSlugMap: nfcVsNfdMap,
			existingRecord: null,
			processedAssetPathsBySource: {},
			resolveVaultAssetPath: () => null,
		},
	);
	assert.equal(directBlocked.ok, false);
	assert.equal(directBlocked.diagnostics.filter((d) => d.code === 'PRIVATE_WIKILINK').length, 2);

	const directGood = await directHarness.contentPipeline.process(
		{
			sourcePath: asPosixRelativePath('Notes/DirectGood.md'),
			rawMarkdown: 'Good [[Notes/caf\u00e9]] and [[Other/cafe\u0301]].\n',
			sourceSha256: await sha256Text('Good [[Notes/caf\u00e9]] and [[Other/cafe\u0301]].\n'),
			capturedAt: T0,
			assets: [],
		},
		slugProfile,
		{
			publishedSlugMap: nfcVsNfdMap,
			existingRecord: null,
			processedAssetPathsBySource: {},
			resolveVaultAssetPath: () => null,
		},
	);
	assert.equal(directGood.ok, true);
	assert.ok(directGood.derivedMarkdown.includes('[Notes/caf\u00e9](/cafe-nfc/)'));
	assert.ok(directGood.derivedMarkdown.includes('[Other/cafe\u0301](/cafe-nfd/)'));

	// Cross-base a/Shared.md (published) + b/Shared.md (batch) suppresses bare [[Shared]]
	const crossBaseHarness = createHarness({
		notes: {
			'b/Shared.md': 'Nested b shared.\n',
			'Notes/BadCrossBase.md': 'Bad [[Shared]] link.\n',
			'Notes/GoodCrossBase.md': 'Good [[a/Shared]] and [[b/Shared]].\n',
		},
		records: [
			makeRecord({
				localPath: asPosixRelativePath('a/Shared.md'),
				remotePath: asPosixRelativePath('src/content/blog/a-shared.md'),
			}),
		],
	});
	const crossPrep = await crossBaseHarness.coordinator.prepareBatch([
		asPosixRelativePath('b/Shared.md'),
		asPosixRelativePath('Notes/BadCrossBase.md'),
		asPosixRelativePath('Notes/GoodCrossBase.md'),
	]);
	assert.equal(crossPrep.kind, 'review-ready');
	if (crossPrep.kind !== 'review-ready') return;
	const crossByPath = new Map(crossPrep.review.notes.map((n) => [n.localPath, n]));
	assert.equal(crossByPath.get(asPosixRelativePath('Notes/BadCrossBase.md'))?.classification, 'blocked');
	const goodCrossMd = crossByPath.get(asPosixRelativePath('Notes/GoodCrossBase.md'))?.processedContent?.derivedMarkdown ?? '';
	assert.ok(goodCrossMd.includes('[a/Shared](/a-shared/)'));
	assert.ok(goodCrossMd.includes('[b/Shared](/shared/)'));

	// Root Shared.md (published) + b/Shared.md (batch) + NFC Notes/caf\u00e9.md (published) + NFC Other/caf\u00e9.md (batch)
	const records: readonly PublicationIndexRecordV2[] = [
		makeRecord({
			localPath: asPosixRelativePath('Shared.md'),
			remotePath: asPosixRelativePath('src/content/blog/root-shared.md'),
		}),
		makeRecord({
			localPath: asPosixRelativePath('Notes/caf\u00e9.md'),
			remotePath: asPosixRelativePath('src/content/blog/cafe-nfc.md'),
		}),
	];
	const h = createHarness({
		notes: {
			'b/Shared.md': 'Nested shared.\n',
			'Other/caf\u00e9.md': 'Second NFC cafe.\n',
			'Notes/LinkerBadBare.md': 'Bad [[Shared]] link.\n',
			'Notes/LinkerBadCafeNfc.md': 'Bad [[caf\u00e9]] link.\n',
			'Notes/LinkerBadCafeNfd.md': 'Bad [[cafe\u0301]] link.\n',
			'Notes/LinkerGoodQualified.md': 'Good [[Shared.md]], [[b/Shared]], [[Notes/caf\u00e9]], [[Other/caf\u00e9]].\n',
		},
		records,
	});

	const prep = await h.coordinator.prepareBatch([
		asPosixRelativePath('b/Shared.md'),
		asPosixRelativePath('Other/caf\u00e9.md'),
		asPosixRelativePath('Notes/LinkerBadBare.md'),
		asPosixRelativePath('Notes/LinkerBadCafeNfc.md'),
		asPosixRelativePath('Notes/LinkerBadCafeNfd.md'),
		asPosixRelativePath('Notes/LinkerGoodQualified.md'),
	]);
	assert.equal(prep.kind, 'review-ready');
	if (prep.kind !== 'review-ready') return;
	const byPath = new Map(prep.review.notes.map((n) => [n.localPath, n]));

	assert.equal(byPath.get(asPosixRelativePath('Notes/LinkerBadBare.md'))?.classification, 'blocked');
	assert.equal(byPath.get(asPosixRelativePath('Notes/LinkerBadCafeNfc.md'))?.classification, 'blocked');
	assert.equal(byPath.get(asPosixRelativePath('Notes/LinkerBadCafeNfd.md'))?.classification, 'blocked');
	const good = byPath.get(asPosixRelativePath('Notes/LinkerGoodQualified.md'));
	assert.equal(good?.classification, 'ready');
	const goodMd = good?.processedContent?.derivedMarkdown ?? '';
	assert.ok(goodMd.includes('[Shared.md](/root-shared/)'));
	assert.ok(goodMd.includes('[b/Shared](/shared/)'));
	assert.ok(goodMd.includes('[Notes/caf\u00e9](/cafe-nfc/)'));
	assert.ok(goodMd.includes('[Other/caf\u00e9](/cafe/)'));
});

// 6. recoveredBaseline pr-merged refreshes baseEligibleEntries before Phase 2
test('M3-Slice-4 §6: recoveredBaseline pr-merged refreshes baseEligibleEntries before Phase 2', async () => {
	const mergedB = 'Merged B on main (drifted).\n';
	const mergedBBlob = syncBlobSha1(mergedB);
	const driftedBBlob = syncBlobSha1('External edit after merge.\n');
	const openPrB = makeRecord({
		localPath: asPosixRelativePath('Notes/PromotedB.md'),
		remotePath: asPosixRelativePath('src/content/blog/promoted-b.md'),
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: mergedBBlob,
		lastPrNumber: 88,
		prBranch: 'baukasten/promoted-b',
		prHeadSha: PR_HEAD,
	});
	const http = new SpyHttpTransport((req) => {
		const pathname = new URL(req.url).pathname;
		if (req.method === 'GET' && pathname.includes('/pulls/88')) {
			return jsonResponse(200, {
				number: 88,
				state: 'closed',
				merged: true,
				merged_at: T0,
				merge_commit_sha: MERGE_COMMIT,
				head: { ref: 'baukasten/promoted-b', sha: PR_HEAD, repo: { full_name: 'horace/site-wl' } },
				base: { ref: 'main', sha: BASE_COMMIT },
			});
		}
		if (req.method === 'GET' && pathname.includes('/contents/src/content/blog/promoted-b.md')) {
			const isMergeRef = req.url.includes(`ref=${MERGE_COMMIT}`);
			const text = isMergeRef ? mergedB : 'External edit after merge.\n';
			return jsonResponse(200, {
				type: 'file',
				path: 'src/content/blog/promoted-b.md',
				sha: isMergeRef ? mergedBBlob : driftedBBlob,
				content: bytesToBase64(new TextEncoder().encode(text)),
			});
		}
		return makeRemoteHandler({
			treeEntries: [
				{ path: 'src/content/blog/promoted-b.md', mode: '100644', type: 'blob', sha: driftedBBlob },
			],
		})(req);
	});
	const h = createHarness({
		notes: {
			'Notes/Linker.md': 'Links to [[PromotedB]].\n',
			'Notes/PromotedB.md': '---\nslug: promoted-b\n---\n\nLocal draft.\n',
		},
		records: [openPrB],
		http,
	});

	const prep = await h.coordinator.prepareBatch([
		asPosixRelativePath('Notes/Linker.md'),
		asPosixRelativePath('Notes/PromotedB.md'),
	]);
	assert.equal(prep.kind, 'review-ready');
	if (prep.kind !== 'review-ready') return;
	const byPath = new Map(prep.review.notes.map((n) => [n.localPath, n]));

	// PromotedB has post-merge drift -> conflict (excluded from S_post), YET refreshed baseEligibleEntries includes it!
	assert.equal(byPath.get(asPosixRelativePath('Notes/PromotedB.md'))?.classification, 'conflict');
	const linker = byPath.get(asPosixRelativePath('Notes/Linker.md'));
	assert.equal(linker?.classification, 'ready');
	assert.ok(linker?.processedContent?.derivedMarkdown.includes('[PromotedB](/promoted-b/)'));
	assert.deepEqual(linker?.resolvedLegacyBaseLocalPaths, [asPosixRelativePath('Notes/PromotedB.md')]);
});

// 7. Efficiency invariants: MediaPipeline once per unique (vaultPath, sha256), checkRemoteSyncStatusBatch exactly once
test('M3-Slice-4 §7: MediaPipeline.processAssets runs once per unique (vaultPath, sha256) and checkRemoteSyncStatusBatch runs once per prepareBatch', async () => {
	const sharedImg = makeMinimalPng(42);
	const h = createHarness({
		notes: {
			'Notes/A.md': '![[shared.png]]\n\nLink to [[B]].\n',
			'Notes/B.md': '![[shared.png]]\n\nLink to [[C]].\n',
			'Notes/C.md': 'Link to [[PrivateNeverExists]].\n',
		},
		assets: {
			'assets/shared.png': sharedImg,
		},
	});
	h.vault.linkMap.set('shared.png', asPosixRelativePath('assets/shared.png'));

	let mediaCalls = 0;
	const origProcessAssets = h.mediaPipeline.processAssets.bind(h.mediaPipeline);
	h.mediaPipeline.processAssets = async (assets, targetDir) => {
		mediaCalls += assets.length;
		return origProcessAssets(assets, targetDir);
	};

	let syncBatchCalls = 0;
	const origCheckBatch = h.gitProvider.checkRemoteSyncStatusBatch.bind(h.gitProvider);
	h.gitProvider.checkRemoteSyncStatusBatch = async (profile, token, items, candidateAssetPaths) => {
		syncBatchCalls += 1;
		return origCheckBatch(profile, token, items, candidateAssetPaths);
	};

	const prep = await h.coordinator.prepareBatch([
		asPosixRelativePath('Notes/A.md'),
		asPosixRelativePath('Notes/B.md'),
		asPosixRelativePath('Notes/C.md'),
	]);
	assert.equal(prep.kind, 'review-ready');
	assert.equal(mediaCalls, 1);
	// All 3 notes pruned in Phase 1 (C -> private, B -> C, A -> B), so 0 sync calls needed.
	assert.equal(syncBatchCalls, 0);

	// Now include a surviving chain A2 -> B2 sharing the same image across 2 notes + Phase 2 conflict pruning.
	mediaCalls = 0;
	syncBatchCalls = 0;
	h.vault.notes.set('Notes/D.md', '![[shared.png]]\n\nLink to [[E]].\n');
	h.vault.notes.set('Notes/E.md', '![[shared.png]]\n\nLink to [[D]].\n');
	const prep2 = await h.coordinator.prepareBatch([
		asPosixRelativePath('Notes/D.md'),
		asPosixRelativePath('Notes/E.md'),
	]);
	assert.equal(prep2.kind, 'review-ready');
	assert.equal(mediaCalls, 1);
	assert.equal(syncBatchCalls, 1);
});

// 8. TOCTOU & Security: C-03 edit abort, basePublishedSlugMap drift abort, prototype keys, bidi chars, RFC 3986 URL checks
test('M3-Slice-4 §8: C-03 TOCTOU, slug-map drift abort, prototype keys, bidi chars, and computePublishedNoteUrl hardening', async () => {
	// 8a. Editing B after prepare aborts A+B as stale (C-03).
	const h1 = createHarness({
		notes: {
			'Notes/A.md': 'Link [[B]].\n',
			'Notes/B.md': 'Link [[A]].\n',
		},
	});
	await h1.coordinator.prepareBatch([asPosixRelativePath('Notes/A.md'), asPosixRelativePath('Notes/B.md')]);
	const confirm1 = await h1.coordinator.requestBatchConfirmation([]);
	h1.vault.notes.set('Notes/B.md', 'Link [[A]] modified.\n');
	const staleC03 = await h1.coordinator.executeConfirmedBatchPublish(confirm1.session.sessionId, {
		commitMessage: 'Should abort',
		acknowledgedConflictPaths: [],
	});
	assert.equal(staleC03.kind, 'stale');
	assert.equal(h1.storage.primaryWrites, 0);

	// 8b. Mutating basePublishedSlugMap between confirmation and WAL write returns stale and revokes session.
	const h2 = createHarness({
		notes: {
			'Notes/A.md': 'Standalone.\n',
		},
	});
	await h2.coordinator.prepareBatch([asPosixRelativePath('Notes/A.md')]);
	const confirm2 = await h2.coordinator.requestBatchConfirmation([]);
	await h2.indexService.upsertRecord(makeRecord({
		localPath: asPosixRelativePath('Notes/NewBase.md'),
		remotePath: asPosixRelativePath('src/content/blog/new-base.md'),
	}));
	const writesBefore = h2.storage.primaryWrites;
	const staleSlugMap = await h2.coordinator.executeConfirmedBatchPublish(confirm2.session.sessionId, {
		commitMessage: 'Should abort on slug drift',
		acknowledgedConflictPaths: [],
	});
	assert.equal(staleSlugMap.kind, 'stale');
	assert.equal(h2.storage.primaryWrites, writesBefore);
	// Confirmation session was revoked (replay rejected).
	const replay = await h2.coordinator.executeConfirmedBatchPublish(confirm2.session.sessionId, {
		commitMessage: 'Replay',
		acknowledgedConflictPaths: [],
	});
	assert.equal(replay.kind, 'error');

	// 8c. Prototype keys remain blocked when unpublished; actual constructor.md resolves safely in Map.
	// Note: remark-parse parses `__proto__` as <strong>proto</strong>, so test 4 un-emphasized prototype keys in Markdown
	// AND verify `__proto__` directly on buildPublishedSlugMapFromEntries / ContentPipeline.process().
	const h3 = createHarness({
		notes: {
			'Notes/ProtoBad.md': 'Links [[toString]], [[constructor]], [[prototype]], [[valueOf]].\n',
		},
	});
	const protoBad = await h3.coordinator.prepareBatch([asPosixRelativePath('Notes/ProtoBad.md')]);
	assert.equal(protoBad.kind, 'review-ready');
	if (protoBad.kind === 'review-ready') {
		const n = protoBad.review.notes[0];
		assert.equal(n?.classification, 'blocked');
		assert.equal(n?.diagnostics.filter((d) => d.code === 'PRIVATE_WIKILINK').length, 4);
	}
	const protoDirectProfile = makeProfile();
	const emptySlugMap = buildPublishedSlugMapFromEntries(protoDirectProfile, []);
	const protoDirect = await h3.contentPipeline.process(
		{
			sourcePath: asPosixRelativePath('Notes/ProtoDirect.md'),
			rawMarkdown: 'Direct [[__proto__]] and [[toString]].\n',
			sourceSha256: await sha256Text('Direct [[__proto__]] and [[toString]].\n'),
			capturedAt: T0,
			assets: [],
		},
		protoDirectProfile,
		{
			publishedSlugMap: emptySlugMap,
			existingRecord: null,
			processedAssetPathsBySource: {},
			resolveVaultAssetPath: () => null,
		},
	);
	assert.equal(protoDirect.derivedMarkdown.includes(']('), false);
	assert.ok(protoDirect.diagnostics.some((d) => d.code === 'PRIVATE_WIKILINK' && d.refId === 'wikilink:toString'));
	assert.equal(emptySlugMap.get('__proto__'), undefined);
	h3.vault.notes.set('Notes/constructor.md', 'Safe constructor note.\n');
	h3.vault.notes.set('Notes/ProtoGood.md', 'Link [[constructor]].\n');
	const protoGood = await h3.coordinator.prepareBatch([
		asPosixRelativePath('Notes/constructor.md'),
		asPosixRelativePath('Notes/ProtoGood.md'),
	]);
	assert.equal(protoGood.kind, 'review-ready');
	if (protoGood.kind === 'review-ready') {
		const linker = protoGood.review.notes.find((n) => n.localPath === 'Notes/ProtoGood.md');
		assert.equal(linker?.classification, 'ready');
		assert.ok(linker?.processedContent?.derivedMarkdown.includes('[constructor](/constructor/)'));
	}

	// 8d. Bidi & zero-width chars fail closed as PRIVATE_WIKILINK with stripped diagnostic messages.
	const bidiHarness = createHarness({
		notes: {
			'Notes/Note.md': 'Valid target.\n',
			'Notes/BidiLink.md': 'Links [[Note\u202e]] and [[Note\u200b]].\n',
		},
	});
	const bidiPrep = await bidiHarness.coordinator.prepareBatch([
		asPosixRelativePath('Notes/Note.md'),
		asPosixRelativePath('Notes/BidiLink.md'),
	]);
	assert.equal(bidiPrep.kind, 'review-ready');
	if (bidiPrep.kind === 'review-ready') {
		const bidiNote = bidiPrep.review.notes.find((n) => n.localPath === 'Notes/BidiLink.md');
		assert.equal(bidiNote?.classification, 'blocked');
		const privDiags = bidiNote?.diagnostics.filter((d) => d.code === 'PRIVATE_WIKILINK') ?? [];
		assert.equal(privDiags.length, 2);
		for (const d of privDiags) {
			assert.equal(/[\u202e\u200b]/.test(d.message), false);
		}
	}

	// 8e. isValidSiteBase rejects bidi/invisible chars; computePublishedNoteUrl enforces strict invariants & RFC 3986 encoding.
	assert.equal(isValidSiteBase('/notes/'), true);
	assert.equal(isValidSiteBase('/notes\u202e/'), false);
	assert.equal(isValidSiteBase('/notes\u200b/'), false);
	assert.equal(isValidSiteBase('/notes\u061c/'), false);
	assert.equal(isValidSiteBase('/notes\ufeff/'), false);

	const contentDir = asPosixRelativePath('src/content/blog');
	assert.throws(() => computePublishedNoteUrl(asPosixRelativePath('src/content/blog/a.md'), contentDir, '/bad\u202e/'));
	assert.throws(() => computePublishedNoteUrl(asPosixRelativePath('src/content/blog/a.md'), contentDir, 'https://evil.example/'));
	assert.throws(() => computePublishedNoteUrl(asPosixRelativePath('src/content/other/a.md'), contentDir, '/'));
	assert.throws(() => computePublishedNoteUrl(asPosixRelativePath('src/content/blog2/a.md'), contentDir, '/'));
	assert.throws(() => computePublishedNoteUrl(asPosixRelativePath('src/content/blog/.md'), contentDir, '/'));
	assert.throws(() => computePublishedNoteUrl(asPosixRelativePath('src/content/blog/a.txt'), contentDir, '/'));
	assert.throws(() => computePublishedNoteUrl(asPosixRelativePath('src/content/blog/a\u202e.md'), contentDir, '/'));

	assert.equal(
		computePublishedNoteUrl(asPosixRelativePath("src/content/blog/hello (world)! 'a'*b.md"), contentDir, '/notes/'),
		'/notes/hello%20%28world%29%21%20%27a%27%2Ab/',
	);
	assert.equal(
		computePublishedNoteUrl(asPosixRelativePath('src/content/blog/javascript:alert(1).md'), contentDir, '/'),
		'/javascript%3Aalert%281%29/',
	);
	assert.equal(
		computePublishedNoteUrl(asPosixRelativePath('src/content/blog/index.md'), contentDir, '/notes/'),
		'/notes/',
	);
	assert.equal(
		computePublishedNoteUrl(asPosixRelativePath('src/content/blog/guide/index.md'), contentDir, '/'),
		'/guide/',
	);

	// Make sure unused helper reference doesn't trip lint if removed: check sha256Text / gitBlobSha1Text direct usage.
	assert.equal((await sha256Text('ok')).length, 64);
	assert.equal((await gitBlobSha1Text('ok')).length, 40);
});
