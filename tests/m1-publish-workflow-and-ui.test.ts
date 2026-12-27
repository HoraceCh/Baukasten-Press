import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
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
	IndexCorruptedError,
	PublicationIndexService,
	type IndexStoragePort,
} from '../src/application/publication-index-service';
import { PublishWorkflowCoordinator } from '../src/application/publish-workflow';
import { SiteProfileService } from '../src/application/site-profile-service';
import {
	createEmptyPublicationIndexFile,
	indexRecordKey,
	type PublicationIndexFileV1,
} from '../src/contracts/publication-index';
import type {
	PublishExecutionResult,
	PublishProgressEvent,
} from '../src/contracts/git-provider';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	parseAstroSiteProfileV1,
	parsePluginDataEnvelope,
	type AstroSiteProfileV1,
	type PluginDataLoadResult,
	type PluginSettingsEnvelopeV4,
} from '../src/contracts/site-profile';
import {
	ConfirmationSessionRegistry,
	isSafeHttpsUrl,
} from '../src/contracts/v422-security';
import {
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	gitBlobSha1Text,
	normalizeLfText,
	sha256Bytes,
	type GitBlobSha1,
	type GitCommitSha1,
	type PosixRelativePath,
} from '../src/domain/v422-types';
import { computeCrc32 } from '../src/domain/png-chunks';

const VALID_PAT = 'github_pat_testtoken0123456789ABCDEFGH';
const T0_ISO = '2026-12-15T12:00:00.000Z';

const yamlCodec: YamlCodecPort = {
	parse: (yamlText: string) => yaml.load(yamlText),
	stringify: (value: unknown) => yaml.dump(value, { lineWidth: -1, noRefs: true }),
};

const passthroughRotator: ImageRotatorPort = {
	rotateUpright: async (bytes) => bytes,
};

function makeSeededSha(label: string): GitCommitSha1 {
	return asGitCommitSha1(createHash('sha1').update(label).digest('hex'));
}

function syncGitBlobSha1Bytes(bytes: Uint8Array): GitBlobSha1 {
	return asGitBlobSha1(
		createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex'),
	);
}

function makeProfile(overrides: Partial<AstroSiteProfileV1> = {}): AstroSiteProfileV1 {
	const res = parseAstroSiteProfileV1({
		...DEFAULT_ASTRO_SITE_PROFILE,
		targetRepo: 'horace/astro-blog',
		targetBranch: 'main',
		publishMode: 'direct',
		...overrides,
	});
	if (!res.ok) {
		throw new Error(res.error);
	}
	return res.value;
}

class FakeVault implements VaultSourcePort {
	public readonly notes = new Map<string, string>();
	public readonly assets = new Map<string, Uint8Array>();
	public unsavedByPath = new Map<string, string[]>();

	public getConfigDir(): string {
		return `.${'obsidian'}`;
	}

	public findUnsavedViews(sourcePath: PosixRelativePath): readonly string[] {
		return this.unsavedByPath.get(sourcePath) ?? [];
	}

	public async saveUnsavedViews(sourcePath: PosixRelativePath): Promise<void> {
		this.unsavedByPath.delete(sourcePath);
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

	public resolveLinkTarget(linkPath: string): PosixRelativePath | null {
		for (const key of this.assets.keys()) {
			if (key === linkPath || key.endsWith(`/${linkPath}`)) {
				return asPosixRelativePath(key);
			}
		}
		for (const key of this.notes.keys()) {
			if (key === linkPath || key.endsWith(`/${linkPath}`) || key.endsWith(`/${linkPath}.md`)) {
				return asPosixRelativePath(key);
			}
		}
		return null;
	}
}

interface StoredCommit {
	readonly sha: GitCommitSha1;
	readonly parentSha: GitCommitSha1 | null;
	readonly treeSha: string;
	readonly message: string;
	readonly committerIso: string;
	readonly files: Readonly<Record<string, { readonly sha: GitBlobSha1; readonly bytes: Uint8Array }>>;
}

interface StoredPr {
	readonly number: number;
	state: 'open' | 'closed';
	merged: boolean;
	mergeCommitSha: GitCommitSha1 | null;
	readonly headBranch: string;
	baseSha: GitCommitSha1;
}

class FakeGitHubRemote implements HttpTransportPort {
	public readonly requests: Array<{ readonly method: string; readonly url: string }> = [];
	public readonly blobs = new Map<string, Uint8Array>();
	public readonly trees = new Map<string, Record<string, { readonly sha: GitBlobSha1; readonly bytes: Uint8Array }>>();
	public readonly commits = new Map<string, StoredCommit>();
	public readonly branches = new Map<string, GitCommitSha1>();
	public readonly pulls = new Map<number, StoredPr>();
	public nextPrNumber = 1;
	public nextCounter = 1;
	public failNextPatchRefAsTimeout = false;

	public constructor(initialFiles: Readonly<Record<string, string>> = {}) {
		const filesRecord: Record<string, { readonly sha: GitBlobSha1; readonly bytes: Uint8Array }> = {};
		for (const [filePath, content] of Object.entries(initialFiles)) {
			const bytes = new TextEncoder().encode(content);
			const sha = syncGitBlobSha1Bytes(bytes);
			this.blobs.set(sha, bytes);
			filesRecord[filePath] = { sha, bytes };
		}
		const initTree = makeSeededSha('tree-init');
		this.trees.set(initTree, filesRecord);
		const initCommit = makeSeededSha('commit-init');
		this.commits.set(initCommit, {
			sha: initCommit,
			parentSha: null,
			treeSha: initTree,
			message: 'Initial commit',
			committerIso: T0_ISO,
			files: filesRecord,
		});
		this.branches.set('main', initCommit);
	}

	public writeCallsCount(): number {
		return this.requests.filter((req) => req.method === 'POST' || req.method === 'PATCH').length;
	}

	public pushExternalCommit(branch: string, filePath: string, content: string, message = 'External edit'): GitCommitSha1 {
		const head = this.branches.get(branch) ?? null;
		const parentFiles = head ? { ...(this.commits.get(head)?.files ?? {}) } : {};
		const bytes = new TextEncoder().encode(content);
		const blobSha = syncGitBlobSha1Bytes(bytes);
		this.blobs.set(blobSha, bytes);
		parentFiles[filePath] = { sha: blobSha, bytes };
		const treeSha = makeSeededSha(`tree-ext-${this.nextCounter++}`);
		this.trees.set(treeSha, parentFiles);
		const commitSha = makeSeededSha(`ext-${this.nextCounter++}`);
		this.commits.set(commitSha, {
			sha: commitSha,
			parentSha: head,
			treeSha,
			message,
			committerIso: T0_ISO,
			files: parentFiles,
		});
		this.branches.set(branch, commitSha);
		return commitSha;
	}

	public async request(options: HttpRequestOptions): Promise<HttpResponseData> {
		this.requests.push({ method: options.method, url: options.url });
		const parsedUrl = new URL(options.url);
		const apiPath = parsedUrl.pathname;
		const body = typeof options.body === 'string' && options.body.length > 0
			? JSON.parse(options.body) as Record<string, unknown>
			: {};

		const makeJson = (status: number, payload: unknown): HttpResponseData => ({
			status,
			headers: {},
			text: JSON.stringify(payload),
			json: payload,
		});

		if (options.method === 'GET' && apiPath === '/repos/horace/astro-blog') {
			return makeJson(200, { default_branch: 'main', permissions: { push: true } });
		}

		if (options.method === 'GET' && apiPath.startsWith('/repos/horace/astro-blog/git/ref/heads/')) {
			const branch = decodeURIComponent(apiPath.slice('/repos/horace/astro-blog/git/ref/heads/'.length));
			const sha = this.branches.get(branch);
			if (!sha) {
				return makeJson(404, { message: 'Not Found' });
			}
			return makeJson(200, { object: { sha } });
		}

		if (options.method === 'GET' && apiPath.startsWith('/repos/horace/astro-blog/git/commits/')) {
			const sha = apiPath.slice('/repos/horace/astro-blog/git/commits/'.length);
			const commit = this.commits.get(sha);
			if (!commit) {
				return makeJson(404, { message: 'Not Found' });
			}
			return makeJson(200, { sha: commit.sha, tree: { sha: commit.treeSha } });
		}

		if (options.method === 'GET' && apiPath.startsWith('/repos/horace/astro-blog/git/trees/')) {
			const treeSha = apiPath.slice('/repos/horace/astro-blog/git/trees/'.length);
			const files = this.trees.get(treeSha);
			if (!files) {
				return makeJson(404, { message: 'Not Found' });
			}
			return makeJson(200, {
				tree: Object.entries(files).map(([filePath, entry]) => ({
					path: filePath,
					type: 'blob',
					mode: '100644',
					sha: entry.sha,
				})),
			});
		}

		if (options.method === 'GET' && apiPath.startsWith('/repos/horace/astro-blog/contents/')) {
			const filePath = decodeURIComponent(apiPath.slice('/repos/horace/astro-blog/contents/'.length));
			const ref = parsedUrl.searchParams.get('ref') ?? 'main';
			const commitSha = this.branches.get(ref) ?? ref;
			const commit = this.commits.get(commitSha);
			const entry = commit?.files[filePath];
			if (!entry) {
				return makeJson(404, { message: 'Not Found' });
			}
			return makeJson(200, {
				type: 'file',
				path: filePath,
				sha: entry.sha,
				content: Buffer.from(entry.bytes).toString('base64'),
			});
		}

		if (options.method === 'GET' && apiPath.startsWith('/repos/horace/astro-blog/commits/')) {
			const sha = apiPath.slice('/repos/horace/astro-blog/commits/'.length);
			const commit = this.commits.get(sha);
			if (!commit) {
				return makeJson(404, { message: 'Not Found' });
			}
			return makeJson(200, {
				sha: commit.sha,
				html_url: `https://github.com/horace/astro-blog/commit/${commit.sha}`,
			});
		}

		if (options.method === 'GET' && apiPath === '/repos/horace/astro-blog/commits') {
			const shaOrBranch = parsedUrl.searchParams.get('sha') ?? 'main';
			const perPage = Number(parsedUrl.searchParams.get('per_page') ?? '30');
			const page = Number(parsedUrl.searchParams.get('page') ?? '1');
			const list = this.walkCommits(this.branches.get(shaOrBranch) ?? shaOrBranch);
			const start = (page - 1) * perPage;
			return makeJson(
				200,
				list.slice(start, start + perPage).map((c) => ({
					sha: c.sha,
					commit: {
						message: c.message,
						committer: { date: c.committerIso },
					},
				})),
			);
		}

		if (options.method === 'GET' && apiPath.startsWith('/repos/horace/astro-blog/compare/')) {
			const range = apiPath.slice('/repos/horace/astro-blog/compare/'.length);
			const parts = range.split('...');
			const base = parts[0] ?? '';
			const head = parts[1] ?? '';
			const list = this.walkCommits(head);
			const ahead: StoredCommit[] = [];
			for (const c of list) {
				if (c.sha === base) {
					break;
				}
				ahead.push(c);
			}
			return makeJson(200, {
				status: ahead.length === 0 ? 'identical' : 'ahead',
				ahead_by: ahead.length,
				commits: ahead.map((c) => ({
					sha: c.sha,
					commit: { message: c.message, committer: { date: c.committerIso } },
				})),
			});
		}

		if (options.method === 'GET' && apiPath.startsWith('/repos/horace/astro-blog/pulls/')) {
			const num = Number(apiPath.slice('/repos/horace/astro-blog/pulls/'.length));
			const pr = this.pulls.get(num);
			if (!pr) {
				return makeJson(404, { message: 'Not Found' });
			}
			const headSha = this.branches.get(pr.headBranch) ?? pr.baseSha;
			return makeJson(200, {
				number: pr.number,
				state: pr.state,
				merged: pr.merged,
				merge_commit_sha: pr.mergeCommitSha,
				head: { ref: pr.headBranch, sha: headSha, repo: { full_name: 'horace/astro-blog' } },
				base: { ref: 'main', sha: pr.baseSha },
			});
		}

		if (options.method === 'GET' && apiPath === '/repos/horace/astro-blog/pulls') {
			const headParam = parsedUrl.searchParams.get('head') ?? '';
			const baseFilter = parsedUrl.searchParams.get('base');
			const stateFilter = parsedUrl.searchParams.get('state') ?? 'open';
			const headBranch = headParam.includes(':') ? headParam.split(':')[1] : headParam;
			const matching = Array.from(this.pulls.values()).filter(
				(pr) => (stateFilter === 'all' || pr.state === stateFilter)
					&& pr.headBranch === headBranch
					&& (baseFilter === null || baseFilter === 'main'),
			);
			return makeJson(
				200,
				matching.map((pr) => ({
					number: pr.number,
					state: pr.state,
					merged: pr.merged,
					merge_commit_sha: pr.mergeCommitSha,
					head: {
						ref: pr.headBranch,
						sha: this.branches.get(pr.headBranch) ?? pr.baseSha,
						repo: { full_name: 'horace/astro-blog' },
					},
					base: { ref: 'main', sha: pr.baseSha },
				})),
			);
		}

		if (options.method === 'POST' && apiPath === '/repos/horace/astro-blog/git/blobs') {
			const bytes = new Uint8Array(Buffer.from(String(body.content ?? ''), 'base64'));
			const sha = syncGitBlobSha1Bytes(bytes);
			this.blobs.set(sha, bytes);
			return makeJson(201, { sha });
		}

		if (options.method === 'POST' && apiPath === '/repos/horace/astro-blog/git/trees') {
			const baseTreeSha = typeof body.base_tree === 'string' ? body.base_tree : null;
			const baseFiles = baseTreeSha ? { ...(this.trees.get(baseTreeSha) ?? {}) } : {};
			const entries = Array.isArray(body.tree) ? body.tree : [];
			for (const entry of entries) {
				if (typeof entry === 'object' && entry !== null && 'path' in entry && 'sha' in entry) {
					const entryPath = String(entry.path);
					const entrySha = asGitBlobSha1(String(entry.sha));
					const bytes = this.blobs.get(entrySha) ?? new Uint8Array();
					baseFiles[entryPath] = { sha: entrySha, bytes };
				}
			}
			const nextTreeSha = makeSeededSha(`tree-${this.nextCounter++}`);
			this.trees.set(nextTreeSha, baseFiles);
			return makeJson(201, { sha: nextTreeSha });
		}

		if (options.method === 'POST' && apiPath === '/repos/horace/astro-blog/git/commits') {
			const parents = Array.isArray(body.parents) ? body.parents : [];
			const parentSha = typeof parents[0] === 'string' ? asGitCommitSha1(parents[0]) : null;
			const treeSha = String(body.tree ?? '');
			const files = this.trees.get(treeSha) ?? {};
			const commitSha = makeSeededSha(`commit-${this.nextCounter++}`);
			this.commits.set(commitSha, {
				sha: commitSha,
				parentSha,
				treeSha,
				message: String(body.message ?? ''),
				committerIso: T0_ISO,
				files,
			});
			return makeJson(201, { sha: commitSha });
		}

		if (options.method === 'PATCH' && apiPath.startsWith('/repos/horace/astro-blog/git/refs/heads/')) {
			if (this.failNextPatchRefAsTimeout) {
				this.failNextPatchRefAsTimeout = false;
				throw new Error('Request timed out after 30000 ms.');
			}
			const branch = decodeURIComponent(apiPath.slice('/repos/horace/astro-blog/git/refs/heads/'.length));
			const sha = asGitCommitSha1(String(body.sha ?? ''));
			this.branches.set(branch, sha);
			return makeJson(200, { object: { sha } });
		}

		if (options.method === 'POST' && apiPath === '/repos/horace/astro-blog/git/refs') {
			const fullRef = String(body.ref ?? '');
			const branch = fullRef.startsWith('refs/heads/') ? fullRef.slice('refs/heads/'.length) : fullRef;
			const sha = asGitCommitSha1(String(body.sha ?? ''));
			this.branches.set(branch, sha);
			return makeJson(201, { object: { sha } });
		}

		if (options.method === 'POST' && apiPath === '/repos/horace/astro-blog/pulls') {
			const number = this.nextPrNumber++;
			const headBranch = String(body.head ?? '');
			const baseBranch = String(body.base ?? 'main');
			const baseSha = this.branches.get(baseBranch) ?? makeSeededSha('commit-init');
			this.pulls.set(number, {
				number,
				state: 'open',
				merged: false,
				mergeCommitSha: null,
				headBranch,
				baseSha,
			});
			return makeJson(201, {
				number,
				html_url: `https://github.com/horace/astro-blog/pull/${number}`,
			});
		}

		throw new Error(`Unhandled mock GitHub API call: ${options.method} ${apiPath}`);
	}

	private walkCommits(startSha: string): StoredCommit[] {
		const out: StoredCommit[] = [];
		let cursor: string | null = startSha;
		const seen = new Set<string>();
		while (cursor !== null && !seen.has(cursor)) {
			seen.add(cursor);
			const commit = this.commits.get(cursor);
			if (!commit) {
				break;
			}
			out.push(commit);
			cursor = commit.parentSha;
		}
		return out;
	}
}

function createHarness(options: {
	readonly profile?: AstroSiteProfileV1 | null;
	readonly rawPluginData?: unknown;
	readonly token?: string | null;
	readonly initialIndex?: PublicationIndexFileV1;
	readonly initialRemoteFiles?: Readonly<Record<string, string>>;
} = {}) {
	let nowMs = Date.parse(T0_ISO);
	const clock: ClockPort = {
		nowIso: () => asIsoUtcTimestamp(new Date(nowMs).toISOString()),
		nowMs: () => nowMs,
	};

	const vault = new FakeVault();
	const remote = new FakeGitHubRemote(options.initialRemoteFiles);
	const initialProfile = options.profile === undefined ? makeProfile() : options.profile;
	let storedPluginData: unknown = options.rawPluginData !== undefined
		? options.rawPluginData
		: {
			schemaVersion: 4,
			profiles: initialProfile === null ? [] : [initialProfile],
			activeProfileId: initialProfile?.profileId ?? null,
		};
	const storedPats = new Map<string, string>();
	const initialToken = options.token === undefined ? VALID_PAT : options.token;
	if (initialToken !== null && initialProfile !== null) {
		storedPats.set(initialProfile.profileId, initialToken);
	}

	let primaryIndex: string | null = options.initialIndex
		? JSON.stringify(options.initialIndex)
		: null;
	let backupIndex: string | null = null;
	let primaryWriteCount = 0;
	let plannedWriteFailure: { remainingSuccesses: number; errorFactory: () => Error } | null = null;

	const indexStorage: IndexStoragePort = {
		readPrimary: async () => primaryIndex,
		readBackup: async () => backupIndex,
		writeBackup: async (content) => {
			backupIndex = content;
		},
		writePrimary: async (content) => {
			if (plannedWriteFailure !== null) {
				if (plannedWriteFailure.remainingSuccesses <= 0) {
					const err = plannedWriteFailure.errorFactory();
					plannedWriteFailure = null;
					throw err;
				}
				plannedWriteFailure.remainingSuccesses -= 1;
			}
			primaryWriteCount += 1;
			primaryIndex = content;
		},
	};

	const siteProfileStore: SiteProfileStorePort = {
		loadEnvelope: async (): Promise<PluginDataLoadResult> => parsePluginDataEnvelope(storedPluginData),
		saveEnvelope: async (envelope: PluginSettingsEnvelopeV4): Promise<void> => {
			storedPluginData = envelope;
		},
	};
	const secretStore: SecretCredentialPort = {
		getGitHubPat: async (profileId) => storedPats.get(profileId) ?? null,
		setGitHubPat: async (profileId, token) => {
			storedPats.set(profileId, token);
		},
		clearGitHubPat: async (profileId) => {
			storedPats.delete(profileId);
		},
	};

	const siteProfileService = new SiteProfileService(siteProfileStore, secretStore);
	const indexService = new PublicationIndexService(indexStorage, { clock });
	const contentPipeline = new ContentPipeline(vault, yamlCodec, clock);
	const mediaPipeline = new MediaPipeline(passthroughRotator);
	const confirmationRegistry = new ConfirmationSessionRegistry(() => clock.nowIso());
	const gitProvider = new GitHubProvider(remote, clock, confirmationRegistry);

	let uuidSeq = 1;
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
		uuidFactory: () => `intent-${uuidSeq++}`,
	});

	return {
		vault,
		remote,
		coordinator,
		indexService,
		siteProfileService,
		confirmationRegistry,
		advanceMs: (ms: number) => {
			nowMs += ms;
		},
		setRawIndex: (primary: string | null, backup: string | null) => {
			primaryIndex = primary;
			backupIndex = backup;
		},
		getRawIndex: () => ({ primary: primaryIndex, backup: backupIndex, primaryWriteCount }),
		resetPrimaryWriteCount: () => {
			primaryWriteCount = 0;
		},
		failPrimaryWriteAfterCalls: (remainingSuccesses: number, errorFactory: () => Error) => {
			plannedWriteFailure = { remainingSuccesses, errorFactory };
		},
	};
}

function stripCssComments(css: string): string {
	return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function splitTopLevelSelectors(prelude: string): string[] {
	const result: string[] = [];
	let parenDepth = 0;
	let bracketDepth = 0;
	let quoteChar: string | null = null;
	let start = 0;

	for (let index = 0; index < prelude.length; index += 1) {
		const ch = prelude[index] ?? '';
		if (quoteChar !== null) {
			if (ch === '\\') {
				index += 1;
				continue;
			}
			if (ch === quoteChar) {
				quoteChar = null;
			}
			continue;
		}
		if (ch === '"' || ch === '\'') {
			quoteChar = ch;
			continue;
		}
		if (ch === '(') {
			parenDepth += 1;
		} else if (ch === ')' && parenDepth > 0) {
			parenDepth -= 1;
		} else if (ch === '[') {
			bracketDepth += 1;
		} else if (ch === ']' && bracketDepth > 0) {
			bracketDepth -= 1;
		} else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
			const part = prelude.slice(start, index).trim();
			if (part.length > 0) {
				result.push(part);
			}
			start = index + 1;
		}
	}

	const tail = prelude.slice(start).trim();
	if (tail.length > 0) {
		result.push(tail);
	}
	return result;
}

function collectStyleRuleSelectors(cssText: string): string[] {
	const cleaned = stripCssComments(cssText);
	const selectors: string[] = [];

	const scanBlock = (text: string): void => {
		let index = 0;
		while (index < text.length) {
			const openBrace = text.indexOf('{', index);
			if (openBrace === -1) {
				break;
			}
			const prelude = text.slice(index, openBrace).trim();
			let depth = 1;
			let pos = openBrace + 1;
			while (pos < text.length && depth > 0) {
				const ch = text[pos];
				if (ch === '{') depth += 1;
				else if (ch === '}') depth -= 1;
				pos += 1;
			}
			const inner = text.slice(openBrace + 1, pos - 1);
			if (prelude.startsWith('@')) {
				scanBlock(inner);
			} else if (prelude.length > 0) {
				for (const trimmed of splitTopLevelSelectors(prelude)) {
					selectors.push(trimmed);
				}
			}
			index = pos;
		}
	};

	scanBlock(cleaned);
	return selectors;
}

test('Vertical slice: direct publish happy path, unsaved buffer gate, private wikilink gate, and source-change indicator', async () => {
	const harness = createHarness();
	const notePath = asPosixRelativePath('Notes/Hello.md');
	harness.vault.notes.set(
		notePath,
		'---\ntitle: Hello World\n---\n\nSee [[Private Secret|my secret]].\n',
	);
	harness.vault.unsavedByPath.set(notePath, ['Hello.md']);

	const idle = await harness.coordinator.selectNote(notePath);
	assert.equal(idle.kind, 'idle');

	const unsavedState = await harness.coordinator.prepareCurrentNote(notePath);
	assert.equal(unsavedState.kind, 'unsaved-buffer');

	const blocked = await harness.coordinator.saveUnsavedAndContinue(notePath);
	assert.equal(blocked.kind, 'preflight-blocked');
	if (blocked.kind === 'preflight-blocked') {
		assert.equal(blocked.unresolvedPrivateLinks.length, 1);
		assert.equal(blocked.unresolvedPrivateLinks[0]?.rawText, '[[Private Secret|my secret]]');
	}

	const ready = await harness.coordinator.resolvePrivateReferences({
		'wikilink:Private Secret|my secret': 'plain-text-confirmed',
	});
	assert.equal(ready.kind, 'review-ready');
	if (ready.kind === 'review-ready') {
		assert.equal(ready.review.isNoOp, false);
		assert.equal(ready.review.hasConflict, false);
		assert.ok(ready.review.processedContent.derivedMarkdown.includes('See my secret.'));
	}

	const confirmation = await harness.coordinator.requestConfirmation();
	assert.equal(harness.coordinator.getState().kind, 'confirming');

	const completed = await harness.coordinator.executeConfirmedPublish(
		confirmation.session.sessionId,
		'Publish hello post',
	);
	assert.equal(completed.kind, 'completed');
	if (completed.kind === 'completed') {
		assert.equal(completed.result.outcome, 'committed-direct');
		assert.equal(completed.result.updatedRecord.pendingPublish, undefined);
		assert.equal(completed.result.updatedRecord.lastMergedBlobSha, confirmation.noteBlobSha1);
	}

	// Editing local note triggers sourceChangedFromBaseline on explicit refresh.
	harness.vault.notes.set(
		notePath,
		'---\ntitle: Hello World\n---\n\nEdited locally.\n',
	);
	const refreshedIdle = await harness.coordinator.selectNote(notePath, { forceRefresh: true });
	assert.equal(refreshedIdle.kind, 'idle');
	assert.equal(refreshedIdle.context.sourceChangedFromBaseline, true);
});

test('Vertical slice: No-Op completes with zero WAL writes and zero GitHub write calls', async () => {
	const harness = createHarness();
	const notePath = asPosixRelativePath('Notes/Hello.md');
	const sourceContent = '---\ntitle: Exact Match\n---\n\nStatic content.\n';
	harness.vault.notes.set(notePath, sourceContent);

	await harness.coordinator.prepareCurrentNote(notePath);
	const firstConfirm = await harness.coordinator.requestConfirmation();
	const firstDone = await harness.coordinator.executeConfirmedPublish(firstConfirm.session.sessionId);
	assert.equal(firstDone.kind, 'completed');

	const writesBefore = harness.remote.writeCallsCount();
	harness.resetPrimaryWriteCount();

	const secondReady = await harness.coordinator.prepareCurrentNote(notePath);
	assert.equal(secondReady.kind, 'review-ready');
	if (secondReady.kind === 'review-ready') {
		assert.equal(secondReady.review.isNoOp, true);
	}

	const secondConfirm = await harness.coordinator.requestConfirmation();
	const noopDone = await harness.coordinator.executeConfirmedPublish(secondConfirm.session.sessionId);
	assert.equal(noopDone.kind, 'completed');
	if (noopDone.kind === 'completed') {
		assert.equal(noopDone.result.outcome, 'unchanged-noop');
	}
	assert.equal(harness.remote.writeCallsCount(), writesBefore);
	assert.equal(harness.getRawIndex().primaryWriteCount, 0);
});

test('Vertical slice: remote baseline conflict blocks confirmation until explicit overwrite acknowledgement', async () => {
	const notePath = asPosixRelativePath('Notes/Conflict.md');
	const remotePath = asPosixRelativePath('src/content/blog/conflict.md');
	const oldContent = '---\ntitle: Old\n---\n\nOld text.\n';
	const oldBlob = await gitBlobSha1Text(oldContent);
	const profile = makeProfile();

	const harness = createHarness({
		profile,
		initialIndex: {
			schemaVersion: 1,
			records: {
				[indexRecordKey(notePath, profile.profileId)]: {
					localPath: notePath,
					profileId: profile.profileId,
					targetRepo: profile.targetRepo,
					targetBranch: profile.targetBranch,
					remotePath,
					lastMergedBlobSha: oldBlob,
					lastSubmittedBlobSha: oldBlob,
					lastCommitSha: makeSeededSha('commit-init'),
					lastPrNumber: null,
					prBranch: null,
					prHeadSha: null,
					updatedAt: asIsoUtcTimestamp(T0_ISO),
				},
			},
		},
		initialRemoteFiles: {
			[remotePath]: '---\ntitle: Old\n---\n\nEdited on GitHub!\n',
		},
	});
	harness.vault.notes.set(notePath, '---\ntitle: Old\n---\n\nLocal edit.\n');

	const ready = await harness.coordinator.prepareCurrentNote(notePath);
	assert.equal(ready.kind, 'review-ready');
	if (ready.kind === 'review-ready') {
		assert.equal(ready.review.hasConflict, true);
		assert.equal(ready.review.explicitOverwriteAcked, false);
		assert.ok(ready.review.remoteDiffLines.some((line) => line.kind === 'remove'));
		assert.ok(ready.review.remoteDiffLines.some((line) => line.kind === 'add'));
	}

	await assert.rejects(() => harness.coordinator.requestConfirmation(), /acknowledgement/i);

	harness.coordinator.setConflictOverwriteAcknowledged(true);
	const confirmation = await harness.coordinator.requestConfirmation();
	const done = await harness.coordinator.executeConfirmedPublish(confirmation.session.sessionId);
	assert.equal(done.kind, 'completed');
	if (done.kind === 'completed') {
		assert.equal(done.result.outcome, 'committed-direct');
		assert.equal(done.result.updatedRecord.lastMergedBlobSha, confirmation.noteBlobSha1);
	}
});

test('Vertical slice: PR creation leaves lastMergedBlobSha null, updates open PR, and recovers baseline after merge', async () => {
	const prProfile = makeProfile({ publishMode: 'pr' });
	const harness = createHarness({ profile: prProfile });
	const notePath = asPosixRelativePath('Notes/Post.md');
	harness.vault.notes.set(notePath, '---\ntitle: PR Draft\n---\n\nVersion 1.\n');

	await harness.coordinator.prepareCurrentNote(notePath);
	const c1 = await harness.coordinator.requestConfirmation();
	assert.equal(c1.actionLabel, 'Create pull request');
	const done1 = await harness.coordinator.executeConfirmedPublish(c1.session.sessionId);
	assert.equal(done1.kind, 'completed');
	if (done1.kind === 'completed') {
		assert.equal(done1.result.outcome, 'committed-pr');
		assert.equal(done1.result.updatedRecord.lastMergedBlobSha, null);
		assert.equal(done1.result.updatedRecord.lastPrNumber, 1);
	}

	// Update open PR.
	harness.vault.notes.set(notePath, '---\ntitle: PR Draft\n---\n\nVersion 2.\n');
	await harness.coordinator.prepareCurrentNote(notePath);
	const c2 = await harness.coordinator.requestConfirmation();
	assert.equal(c2.actionLabel, 'Update pull request');
	assert.equal(c2.existingPrNumber, 1);
	const done2 = await harness.coordinator.executeConfirmedPublish(c2.session.sessionId);
	assert.equal(done2.kind, 'completed');

	// Squash-merge PR #1 on remote GitHub.
	const pr = harness.remote.pulls.get(1);
	assert.ok(pr);
	const prHead = harness.remote.branches.get(pr.headBranch);
	assert.ok(prHead);
	const prContentBytes = harness.remote.commits.get(prHead)?.files['src/content/blog/post.md']?.bytes;
	assert.ok(prContentBytes);
	const mergeCommitSha = harness.remote.pushExternalCommit(
		'main',
		'src/content/blog/post.md',
		new TextDecoder().decode(prContentBytes),
		'Merge PR #1',
	);
	pr.state = 'closed';
	pr.merged = true;
	pr.mergeCommitSha = mergeCommitSha;

	const postMergeReady = await harness.coordinator.prepareCurrentNote(notePath);
	assert.equal(postMergeReady.kind, 'review-ready');
	assert.equal(postMergeReady.context.existingRecord?.lastPrNumber, null);
	assert.equal(postMergeReady.context.existingRecord?.lastMergedBlobSha, c2.noteBlobSha1);
});

test('C-03 pre-submit drift aborts cleanly into stale with zero WAL and zero remote writes, and invalidates confirmation', async () => {
	const harness = createHarness();
	const notePath = asPosixRelativePath('Notes/Stale.md');
	harness.vault.notes.set(notePath, '---\ntitle: Snapshot One\n---\n\nBody 1.\n');

	await harness.coordinator.prepareCurrentNote(notePath);
	const confirmation = await harness.coordinator.requestConfirmation();
	const remoteWritesBefore = harness.remote.writeCallsCount();
	harness.resetPrimaryWriteCount();

	// Mutate vault note between confirmation and executeConfirmedPublish.
	harness.vault.notes.set(notePath, '---\ntitle: Snapshot Two\n---\n\nBody 2.\n');

	const staleState = await harness.coordinator.executeConfirmedPublish(confirmation.session.sessionId);
	assert.equal(staleState.kind, 'stale');
	if (staleState.kind === 'stale') {
		assert.deepEqual(staleState.driftedPaths, [notePath]);
	}
	assert.equal(harness.remote.writeCallsCount(), remoteWritesBefore);
	assert.equal(harness.getRawIndex().primaryWriteCount, 0);

	// Stale confirmation session cannot be replayed.
	const consumed = harness.confirmationRegistry.consume(confirmation.session.sessionId, {
		profileId: 'default-astro',
		destination: {
			owner: 'horace',
			repo: 'astro-blog',
			targetBranch: 'main',
			publishMode: 'direct',
			contentDir: asPosixRelativePath('src/content/blog'),
			assetsDir: asPosixRelativePath('src/assets/blog'),
		},
		snapshotHash: confirmation.snapshotHash,
		artifactPins: [
			{
				repoPath: confirmation.remoteNotePath,
				contentSha256: confirmation.snapshotHash,
				gitBlobSha1: confirmation.noteBlobSha1,
			},
		],
	});
	assert.equal(consumed.ok, false);
	if (!consumed.ok) {
		assert.equal(consumed.code, 'already_consumed');
	}
});

test('C-06 timeout enters reconciliation-required and resolves via manualBindCommitSha or manualConfirmNotLanded', async () => {
	const harness = createHarness();
	const notePath = asPosixRelativePath('Notes/Timeout.md');
	harness.vault.notes.set(notePath, '---\ntitle: Timeout Case\n---\n\nContent.\n');

	await harness.coordinator.prepareCurrentNote(notePath);
	const confirmation = await harness.coordinator.requestConfirmation();

	// Trigger network timeout on PATCH ref AND push >90 unrelated commits so auto scan hits cap.
	harness.remote.failNextPatchRefAsTimeout = true;
	const stateAfterTimeout = await harness.coordinator.executeConfirmedPublish(confirmation.session.sessionId);
	// Because FakeGitHubRemote created the commit cleanly but PATCH ref did not update main, head === baseCommitSha, so automatic reconcile clears safely!
	assert.equal(stateAfterTimeout.kind, 'error');

	// Now test pinned unresolved scan (>90 commits ahead without matching trailer) + manual SHA binding.
	await harness.coordinator.prepareCurrentNote(notePath);
	const c2 = await harness.coordinator.requestConfirmation();
	harness.remote.failNextPatchRefAsTimeout = true;
	// Push 260 commits ahead (> 250 compare cap) so reconcile falls back to bounded 3-page/90-commit scan.
	const baseHeadBefore = harness.remote.branches.get('main');
	assert.ok(baseHeadBefore);
	for (let idx = 0; idx < 260; idx += 1) {
		harness.remote.pushExternalCommit('main', 'README.md', `noise-${idx}`, `Noise commit ${idx}`);
	}
	const unresolvedState = await harness.coordinator.executeConfirmedPublish(c2.session.sessionId);
	assert.equal(unresolvedState.kind, 'reconciliation-required');
	if (unresolvedState.kind === 'reconciliation-required') {
		assert.equal(unresolvedState.pagesFetched, 3);
		assert.equal(unresolvedState.commitsScanned, 90);
		assert.equal(isSafeHttpsUrl(unresolvedState.historyUrl, 'github.com'), true);
	}

	// Reject malformed SHA without clearing pendingPublish.
	const badShaState = await harness.coordinator.manualBindCommitSha('not-a-sha');
	assert.equal(badShaState.kind, 'reconciliation-required');
	if (badShaState.kind === 'reconciliation-required') {
		assert.ok(badShaState.actionError);
	}

	// Confirm valid remote commit SHA clears pendingPublish and updates baseline.
	const landedCommitSha = harness.remote.pushExternalCommit(
		'main',
		'src/content/blog/timeout.md',
		'---\ntitle: Timeout Case\n---\n\nContent.\n',
	);
	const boundState = await harness.coordinator.manualBindCommitSha(landedCommitSha);
	assert.equal(boundState.kind, 'completed');
	if (boundState.kind === 'completed') {
		assert.equal(boundState.result.outcome, 'reconciled-success');
		assert.equal(boundState.result.updatedRecord?.pendingPublish, undefined);
		assert.equal(boundState.result.updatedRecord?.lastCommitSha, landedCommitSha);
	}

	// Verify manualConfirmNotLanded clears pendingPublish cleanly into idle.
	harness.vault.notes.set(notePath, '---\ntitle: Timeout Case\n---\n\nSecond try.\n');
	await harness.coordinator.prepareCurrentNote(notePath);
	const c3 = await harness.coordinator.requestConfirmation();
	harness.remote.failNextPatchRefAsTimeout = true;
	for (let idx = 0; idx < 260; idx += 1) {
		harness.remote.pushExternalCommit('main', 'README.md', `noise2-${idx}`, `Noise2 ${idx}`);
	}
	const unresolved2 = await harness.coordinator.executeConfirmedPublish(c3.session.sessionId);
	assert.equal(unresolved2.kind, 'reconciliation-required');
	const clearedIdle = await harness.coordinator.manualConfirmNotLanded();
	assert.equal(clearedIdle.kind, 'idle');
	assert.equal(clearedIdle.context.existingRecord?.pendingPublish, undefined);
});

test('ERRATA-02 dual-corrupt index locks workflow, manualRelink repairs healthy links, and legacy archive notice surfaces', async () => {
	const legacyRaw = {
		schemaVersion: 1,
		queue: [{ sourcePath: 'Notes/Legacy.md', queuedAt: T0_ISO }],
	};
	const harness = createHarness({ rawPluginData: legacyRaw });
	const notePath = asPosixRelativePath('Notes/Recovery.md');
	harness.vault.notes.set(notePath, '---\ntitle: Recovery\n---\n\nBody.\n');

	const legacyIdle = await harness.coordinator.selectNote(notePath);
	assert.equal(legacyIdle.kind, 'idle');
	assert.ok(legacyIdle.context.legacyQueueWarning?.includes('Archived legacy queue data'));

	// Corrupt both primary and backup index files, then forceRefresh to load corrupted state.
	harness.setRawIndex('{broken', '{broken-bak');
	const locked = await harness.coordinator.selectNote(notePath, { forceRefresh: true });
	assert.equal(locked.kind, 'index-corrupted');
	assert.deepEqual(harness.getRawIndex().primary, '{broken');
	assert.deepEqual(harness.getRawIndex().backup, '{broken-bak');

	// manualRelink while dual-corrupted refuses overwrite and keeps index locked.
	const stillLocked = await harness.coordinator.manualRelink(asPosixRelativePath('src/content/blog/recovery.md'));
	assert.equal(stillLocked.kind, 'index-corrupted');
	if (stillLocked.kind === 'index-corrupted') {
		assert.ok(stillLocked.actionError);
	}

	// Once index storage is restored to valid empty JSON, forceRefresh + manualRelink succeeds cleanly.
	harness.setRawIndex(JSON.stringify(createEmptyPublicationIndexFile()), null);
	await harness.siteProfileService.saveProfile(makeProfile());
	await harness.coordinator.selectNote(notePath, { forceRefresh: true });
	const relinked = await harness.coordinator.manualRelink(asPosixRelativePath('src/content/blog/custom-recovery.md'));
	assert.equal(relinked.kind, 'idle');
	assert.equal(relinked.context.existingRecord?.remotePath, 'src/content/blog/custom-recovery.md');
	const loadedIdx = await harness.indexService.load();
	assert.ok(loadedIdx.records);
	assert.throws(() => {
		throw new IndexCorruptedError('test', null);
	}, IndexCorruptedError);
});

test('styles.css and UI source files satisfy strict Obsidian CSS scoping, theme tokens, URL safety, and isolation rules', () => {
	const root = process.cwd();
	const stylesText = readFileSync(path.join(root, 'styles.css'), 'utf8');

	assert.equal(stylesText.includes('prefers-color-scheme'), false);
	assert.equal(stylesText.includes('container-type: inline-size;'), true);
	assert.equal(stylesText.includes('@container (max-width: 560px)'), true);
	assert.equal(/(?:^|[^a-zA-Z0-9_.-])(:root|body|\.theme-dark|\.theme-light)\b/.test(stylesText), false);
	assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stylesText), false);

	const selectors = collectStyleRuleSelectors(stylesText);
	assert.ok(selectors.length > 0);
	for (const selector of selectors) {
		assert.equal(
			selector.startsWith('.baukasten-press'),
			true,
			`Expected selector "${selector}" to start with ".baukasten-press"`,
		);
	}

	const uiFiles = [
		path.join(root, 'src', 'main.ts'),
		path.join(root, 'src', 'ui', 'modals.ts'),
		path.join(root, 'src', 'ui', 'workspace-view.ts'),
		path.join(root, 'src', 'ui', 'settings-tab.ts'),
	];
	for (const filePath of uiFiles) {
		const content = readFileSync(filePath, 'utf8');
		assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(content), false, filePath);
		assert.equal(/publication-queue|durable-ledger|processing-orchestrator|publication-state-machine|domain\/publication/.test(content), false, filePath);
		assert.equal(/['"]\.obsidian/.test(content), false, filePath);
		assert.equal(/globalThis/.test(content), false, filePath);
		assert.equal(/Object\.assign/.test(content), false, filePath);
	}

	assert.equal(isSafeHttpsUrl('https://github.com/horace/astro-blog/commits/main', 'github.com'), true);
	assert.equal(isSafeHttpsUrl('javascript:alert(1)', 'github.com'), false);
	assert.equal(isSafeHttpsUrl('http://github.com/horace/astro-blog', 'github.com'), false);
	assert.equal(isSafeHttpsUrl('https://evil.example/horace/astro-blog', 'github.com'), false);
	assert.equal(isSafeHttpsUrl('https://user:pass@github.com/horace/astro-blog', 'github.com'), false);

	// ADR-0005: pure application coordinator must not import adapters, obsidian, or node modules.
	const workflowSource = readFileSync(path.join(root, 'src', 'application', 'publish-workflow.ts'), 'utf8');
	assert.equal(/['"]\.\.\/adapters\//.test(workflowSource), false);
	assert.equal(/['"]obsidian['"]/.test(workflowSource), false);
	assert.equal(/['"]node:/.test(workflowSource), false);
});

test('selectNote preserves active same-note workflow state unless switching notes or forceRefresh is true', async () => {
	const harness = createHarness();
	const noteA = asPosixRelativePath('Notes/Alpha.md');
	const noteB = asPosixRelativePath('Notes/Beta.md');
	harness.vault.notes.set(noteA, '---\ntitle: Alpha\n---\n\nLink [[Secret A]].\n');
	harness.vault.notes.set(noteB, '---\ntitle: Beta\n---\n\nPlain body.\n');

	await harness.coordinator.selectNote(noteA);
	const blocked = await harness.coordinator.prepareCurrentNote(noteA);
	assert.equal(blocked.kind, 'preflight-blocked');

	// Re-selecting same note without forceRefresh preserves preflight-blocked and pending resolutions.
	const stillBlocked = await harness.coordinator.selectNote(noteA);
	assert.equal(stillBlocked.kind, 'preflight-blocked');

	const ready = await harness.coordinator.resolvePrivateReferences({
		'wikilink:Secret A': 'redact',
	});
	assert.equal(ready.kind, 'review-ready');
	assert.equal((await harness.coordinator.selectNote(noteA)).kind, 'review-ready');

	await harness.coordinator.requestConfirmation();
	assert.equal((await harness.coordinator.selectNote(noteA)).kind, 'confirming');

	// Switching to a different note resets cleanly; switching back clears previous resolutions.
	const onB = await harness.coordinator.selectNote(noteB);
	assert.equal(onB.kind, 'idle');
	assert.equal(onB.context.activeSourcePath, noteB);

	const backOnA = await harness.coordinator.selectNote(noteA);
	assert.equal(backOnA.kind, 'idle');
	const blockedAgain = await harness.coordinator.prepareCurrentNote(noteA);
	assert.equal(blockedAgain.kind, 'preflight-blocked');

	// Explicit forceRefresh resets same-note active state back to idle.
	const forcedIdle = await harness.coordinator.selectNote(noteA, { forceRefresh: true });
	assert.equal(forcedIdle.kind, 'idle');
});

test('Post-commit and manual SHA-bind index write errors recover cleanly without getting stuck in publishing or reconciling', async () => {
	const harness = createHarness();
	const notePath = asPosixRelativePath('Notes/PersistFail.md');
	harness.vault.notes.set(notePath, '---\ntitle: Persist Fail\n---\n\nBody.\n');

	// 1. Transient write error on post-commit upsertRecord exits publishing -> reconciliation-required keeping WAL context.
	await harness.coordinator.prepareCurrentNote(notePath);
	const c1 = await harness.coordinator.requestConfirmation();
	harness.failPrimaryWriteAfterCalls(1, () => new Error('Transient disk write error'));
	const afterTransient = await harness.coordinator.executeConfirmedPublish(c1.session.sessionId);
	assert.equal(afterTransient.kind, 'reconciliation-required');
	if (afterTransient.kind === 'reconciliation-required') {
		assert.ok(afterTransient.pendingPublish);
		assert.equal(afterTransient.context.existingRecord?.pendingPublish?.intentId, afterTransient.pendingPublish.intentId);
		assert.match(afterTransient.actionError ?? '', /Transient disk write error/);
		assert.match(afterTransient.actionError ?? '', /direct commit .* succeeded/i);
	}

	// 2. IndexCorruptedError on post-commit upsertRecord exits publishing -> index-corrupted with actionError.
	const harness2 = createHarness();
	harness2.vault.notes.set(notePath, '---\ntitle: Persist Corrupt\n---\n\nBody.\n');
	await harness2.coordinator.prepareCurrentNote(notePath);
	const c2 = await harness2.coordinator.requestConfirmation();
	harness2.failPrimaryWriteAfterCalls(1, () => new IndexCorruptedError('primary bad', 'backup bad'));
	const afterCorrupt = await harness2.coordinator.executeConfirmedPublish(c2.session.sessionId);
	assert.equal(afterCorrupt.kind, 'index-corrupted');
	if (afterCorrupt.kind === 'index-corrupted') {
		assert.ok(afterCorrupt.actionError);
	}

	// 3. manualBindCommitSha recovers cleanly from transient storage failure and IndexCorruptedError.
	const harness3 = createHarness();
	harness3.vault.notes.set(notePath, '---\ntitle: Bind Fail\n---\n\nBody.\n');
	await harness3.coordinator.prepareCurrentNote(notePath);
	const c3 = await harness3.coordinator.requestConfirmation();
	harness3.remote.failNextPatchRefAsTimeout = true;
	for (let idx = 0; idx < 260; idx += 1) {
		harness3.remote.pushExternalCommit('main', 'README.md', `bind-noise-${idx}`, `Noise ${idx}`);
	}
	const unresolved = await harness3.coordinator.executeConfirmedPublish(c3.session.sessionId);
	assert.equal(unresolved.kind, 'reconciliation-required');

	const landedSha = harness3.remote.pushExternalCommit(
		'main',
		'src/content/blog/persistfail.md',
		'---\ntitle: Bind Fail\n---\n\nBody.\n',
	);
	harness3.failPrimaryWriteAfterCalls(0, () => new Error('Bind index lock timeout'));
	const bindTransientErr = await harness3.coordinator.manualBindCommitSha(landedSha);
	assert.equal(bindTransientErr.kind, 'reconciliation-required');
	if (bindTransientErr.kind === 'reconciliation-required') {
		assert.match(bindTransientErr.actionError ?? '', /Bind index lock timeout/);
	}

	harness3.failPrimaryWriteAfterCalls(0, () => new IndexCorruptedError('bad primary', null));
	const bindCorruptErr = await harness3.coordinator.manualBindCommitSha(landedSha);
	assert.equal(bindCorruptErr.kind, 'index-corrupted');
	if (bindCorruptErr.kind === 'index-corrupted') {
		assert.ok(bindCorruptErr.actionError);
	}
});

test('R3 Defect 5 & Hygiene: manualBindCommitSha rejects commits missing remotePath and setPendingPublish failure consumes confirmation session', async () => {
	// 1. manualBindCommitSha must fail closed when the commit exists on GitHub but does not contain pendingPublish.remotePath.
	const harness = createHarness();
	const notePath = asPosixRelativePath('Notes/MissingPath.md');
	harness.vault.notes.set(notePath, '---\ntitle: Missing Path\n---\n\nBody.\n');
	await harness.coordinator.prepareCurrentNote(notePath);
	const c1 = await harness.coordinator.requestConfirmation();
	harness.remote.failNextPatchRefAsTimeout = true;
	for (let idx = 0; idx < 260; idx += 1) {
		harness.remote.pushExternalCommit('main', 'README.md', `noise-miss-${idx}`, `Noise ${idx}`);
	}
	const unresolved = await harness.coordinator.executeConfirmedPublish(c1.session.sessionId);
	assert.equal(unresolved.kind, 'reconciliation-required');

	const unrelatedCommitSha = harness.remote.pushExternalCommit('main', 'README.md', 'Unrelated commit without note');
	const rejectedBind = await harness.coordinator.manualBindCommitSha(unrelatedCommitSha);
	assert.equal(rejectedBind.kind, 'reconciliation-required');
	if (rejectedBind.kind === 'reconciliation-required') {
		assert.match(rejectedBind.actionError ?? '', /does not contain "src\/content\/blog\/missingpath\.md"/i);
	}

	// 2. setPendingPublish failure consumes the single-use confirmation session so it cannot be replayed.
	const harness2 = createHarness();
	harness2.vault.notes.set(notePath, '---\ntitle: Wal Fail\n---\n\nBody.\n');
	await harness2.coordinator.prepareCurrentNote(notePath);
	const c2 = await harness2.coordinator.requestConfirmation();
	harness2.failPrimaryWriteAfterCalls(0, () => new Error('WAL write denied'));
	const walFailState = await harness2.coordinator.executeConfirmedPublish(c2.session.sessionId);
	assert.equal(walFailState.kind, 'error');
	const replayCheck = harness2.confirmationRegistry.consume(c2.session.sessionId, {
		profileId: 'default-astro',
		destination: {
			owner: 'horace',
			repo: 'astro-blog',
			targetBranch: 'main',
			publishMode: 'direct',
			contentDir: asPosixRelativePath('src/content/blog'),
			assetsDir: asPosixRelativePath('src/assets/blog'),
		},
		snapshotHash: c2.snapshotHash,
		artifactPins: [
			{
				repoPath: c2.remoteNotePath,
				contentSha256: c2.snapshotHash,
				gitBlobSha1: c2.noteBlobSha1,
			},
		],
	});
	assert.equal(replayCheck.ok, false);
	if (!replayCheck.ok) {
		assert.equal(replayCheck.code, 'already_consumed');
	}
});

function buildMinimalValidPng(rgb: readonly [number, number, number]): Uint8Array {
	const u32BE = (value: number): Uint8Array => new Uint8Array([
		(value >>> 24) & 0xff,
		(value >>> 16) & 0xff,
		(value >>> 8) & 0xff,
		value & 0xff,
	]);
	const concat = (chunks: readonly Uint8Array[]): Uint8Array => {
		const total = chunks.reduce((sum, item) => sum + item.byteLength, 0);
		const out = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			out.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return out;
	};
	const makeChunk = (type: string, data: Uint8Array): Uint8Array => {
		const typeBytes = new TextEncoder().encode(type);
		const crc = computeCrc32(concat([typeBytes, data]));
		return concat([u32BE(data.byteLength), typeBytes, data, u32BE(crc)]);
	};
	const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = makeChunk('IHDR', concat([u32BE(1), u32BE(1), new Uint8Array([8, 2, 0, 0, 0])]));
	const idat = makeChunk('IDAT', new Uint8Array(deflateSync(new Uint8Array([0, rgb[0], rgb[1], rgb[2]]))));
	const iend = makeChunk('IEND', new Uint8Array(0));
	return concat([signature, ihdr, idat, iend]);
}

test('Wave 5C: prepareCurrentNote keeps pin-only asset references, detects asset drift, and CRLF line endings normalize cleanly', async () => {
	const harness = createHarness();
	const notePath = asPosixRelativePath('Notes/WithAsset.md');
	const assetPath = asPosixRelativePath('Assets/cover.png');
	const coverBytes = buildMinimalValidPng([12, 34, 56]);
	harness.vault.notes.set(notePath, '---\ntitle: With Asset\n---\n\n![[Assets/cover.png]]\n');
	harness.vault.assets.set(assetPath, coverBytes);

	const ready = await harness.coordinator.prepareCurrentNote(notePath);
	assert.equal(ready.kind, 'review-ready');
	if (ready.kind === 'review-ready') {
		assert.equal(ready.review.processedAssets.length, 1);
		assert.equal(ready.review.snapshot.assets.length, 1);
		const pin = ready.review.snapshot.assets[0];
		assert.ok(pin);
		assert.equal(pin.vaultPath, assetPath);
		assert.equal(pin.assetSha256, await sha256Bytes(coverBytes));
		assert.equal('bytes' in pin, false);
		assert.equal(pin.bytes, undefined);
	}

	// Mutating asset bytes between preparation and publish confirmation triggers C-03 stale abort.
	const confirmation = await harness.coordinator.requestConfirmation();
	harness.vault.assets.set(assetPath, buildMinimalValidPng([99, 100, 101]));
	const stale = await harness.coordinator.executeConfirmedPublish(confirmation.session.sessionId);
	assert.equal(stale.kind, 'stale');
	if (stale.kind === 'stale') {
		assert.deepEqual(stale.driftedPaths, [assetPath]);
	}

	// CRLF on disk vs LF in editor normalizes cleanly; actual text edit diverges cleanly.
	const crlfDisk = '---\r\ntitle: Windows Note\r\n---\r\n\r\nLine 1\r\nLine 2\r\n';
	const lfEditorClean = '---\ntitle: Windows Note\n---\n\nLine 1\nLine 2\n';
	const lfEditorDirty = '---\ntitle: Windows Note\n---\n\nLine 1\nLine 2 edited\n';
	assert.equal(normalizeLfText(lfEditorClean), normalizeLfText(crlfDisk));
	assert.notEqual(normalizeLfText(lfEditorDirty), normalizeLfText(crlfDisk));
});

test('G1.3: manualBindCommitSha enforces profile/record/base guards and uses pendingPublish.publishMode for open and merged PR binds', async () => {
	const notePath = asPosixRelativePath('Notes/PrBind.md');
	const remotePath = asPosixRelativePath('src/content/blog/prbind.md');
	const prProfile = makeProfile({ publishMode: 'pr' });
	const priorMergedSha = await gitBlobSha1Text('---\ntitle: Prior\n---\n\nOld.\n');
	const v2Content = '---\ntitle: PrBind\n---\n\nOpen PR version.\n';
	const v2Blob = await gitBlobSha1Text(v2Content);

	// 1. Seed a note with an existing merged baseline, then simulate an unresolved PR publish whose pending intent is 'pr'.
	const harness = createHarness({ profile: prProfile });
	harness.vault.notes.set(notePath, v2Content);
	const baseMainSha = harness.remote.branches.get('main');
	assert.ok(baseMainSha);
	const prBranch = 'baukasten/prbind';
	const openPrHeadSha = harness.remote.pushExternalCommit(prBranch, remotePath, v2Content, 'PR commit without trailer');
	harness.remote.pulls.set(7, {
		number: 7,
		state: 'open',
		merged: false,
		mergeCommitSha: null,
		headBranch: prBranch,
		baseSha: baseMainSha,
	});
	const pendingPrIntent = {
		intentId: 'intent-pr-bind-1',
		publishMode: 'pr' as const,
		targetRepo: prProfile.targetRepo,
		targetBranch: prProfile.targetBranch,
		remotePath,
		expectedBlobSha: v2Blob,
		snapshotHash: await sha256Bytes(new TextEncoder().encode(v2Content)),
		prBranch,
		startedAt: asIsoUtcTimestamp(T0_ISO),
		baseCommitSha: baseMainSha,
	};
	await harness.indexService.upsertRecord({
		localPath: notePath,
		profileId: prProfile.profileId,
		targetRepo: prProfile.targetRepo,
		targetBranch: prProfile.targetBranch,
		remotePath,
		lastMergedBlobSha: priorMergedSha,
		lastSubmittedBlobSha: priorMergedSha,
		lastCommitSha: baseMainSha,
		lastPrNumber: 7,
		prBranch,
		prHeadSha: baseMainSha,
		updatedAt: asIsoUtcTimestamp(T0_ISO),
		lastVerifiedLive: null,
		history: [],
		pendingPublish: pendingPrIntent,
	});

	const reconState = await harness.coordinator.selectNote(notePath, { forceRefresh: true });
	assert.equal(reconState.kind, 'reconciliation-required');

	// Reject binding baseCommitSha before any network call.
	const reqsBeforeBase = harness.remote.requests.length;
	const baseRejected = await harness.coordinator.manualBindCommitSha(baseMainSha);
	assert.equal(baseRejected.kind, 'reconciliation-required');
	assert.equal(harness.remote.requests.length, reqsBeforeBase);

	// Reject live profile targetRepo drift and targetBranch drift before any network call or index write.
	await harness.siteProfileService.saveProfile(makeProfile({ publishMode: 'pr', targetRepo: 'other/blog' }));
	const repoDriftRejected = await harness.coordinator.manualBindCommitSha(openPrHeadSha);
	assert.equal(repoDriftRejected.kind, 'reconciliation-required');
	assert.equal(harness.remote.requests.length, reqsBeforeBase);

	await harness.siteProfileService.saveProfile(makeProfile({ publishMode: 'pr', targetBranch: 'develop' }));
	const branchDriftRejected = await harness.coordinator.manualBindCommitSha(openPrHeadSha);
	assert.equal(branchDriftRejected.kind, 'reconciliation-required');
	assert.equal(harness.remote.requests.length, reqsBeforeBase);

	// Toggle live profile publishMode to 'direct' (same targetRepo/targetBranch); binding must STILL follow pendingPublish.publishMode ('pr') and keep lastMergedBlobSha unchanged.
	await harness.siteProfileService.saveProfile(makeProfile({ publishMode: 'direct' }));
	const toggledRecon = await harness.coordinator.selectNote(notePath, { forceRefresh: true });
	assert.equal(toggledRecon.kind, 'reconciliation-required');
	assert.equal(toggledRecon.context.profile?.publishMode, 'direct');
	const openBound = await harness.coordinator.manualBindCommitSha(openPrHeadSha);
	assert.equal(openBound.kind, 'completed');
	if (openBound.kind === 'completed') {
		assert.equal(openBound.result.updatedRecord?.pendingPublish, undefined);
		assert.equal(openBound.result.updatedRecord?.lastPrNumber, 7);
		assert.equal(openBound.result.updatedRecord?.prBranch, prBranch);
		assert.equal(openBound.result.updatedRecord?.prHeadSha, openPrHeadSha);
		assert.equal(openBound.result.updatedRecord?.lastSubmittedBlobSha, v2Blob);
		assert.equal(openBound.result.updatedRecord?.lastMergedBlobSha, priorMergedSha);
	}

	// 2. Existing record targetRepo / profileId mismatch is rejected before API call.
	const mismatchHarness = createHarness({ profile: prProfile });
	mismatchHarness.vault.notes.set(notePath, v2Content);
	const mismatchInitHead = mismatchHarness.remote.branches.get('main');
	assert.ok(mismatchInitHead);
	const mismatchRecord = {
		localPath: notePath,
		profileId: prProfile.profileId,
		targetRepo: 'horace/other-repo',
		targetBranch: prProfile.targetBranch,
		remotePath,
		lastMergedBlobSha: priorMergedSha,
		lastSubmittedBlobSha: priorMergedSha,
		lastCommitSha: mismatchInitHead,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: asIsoUtcTimestamp(T0_ISO),
		lastVerifiedLive: null,
		history: [],
		pendingPublish: {
			intentId: 'intent-mismatch-1',
			publishMode: 'direct' as const,
			targetRepo: prProfile.targetRepo,
			targetBranch: prProfile.targetBranch,
			remotePath,
			expectedBlobSha: v2Blob,
			snapshotHash: await sha256Bytes(new TextEncoder().encode(v2Content)),
			prBranch: null,
			startedAt: asIsoUtcTimestamp(T0_ISO),
			baseCommitSha: mismatchInitHead,
		},
	};
	await mismatchHarness.indexService.upsertRecord(mismatchRecord);
	const mismatchRecon = await mismatchHarness.coordinator.selectNote(notePath, { forceRefresh: true });
	assert.equal(mismatchRecon.kind, 'reconciliation-required');
	const mismatchReqsBefore = mismatchHarness.remote.requests.length;
	const newCommitSha = mismatchHarness.remote.pushExternalCommit('main', remotePath, v2Content, 'Commit');
	const mismatchRejected = await mismatchHarness.coordinator.manualBindCommitSha(newCommitSha);
	assert.equal(mismatchRejected.kind, 'reconciliation-required');
	assert.equal(mismatchHarness.remote.requests.length, mismatchReqsBefore);

	// 3. PR-mode already-merged PR bind promotes lastMergedBlobSha strictly from mergeCommitSha and clears PR tracking fields.
	const mergeHarness = createHarness({ profile: prProfile });
	const mergeBaseSha = mergeHarness.remote.branches.get('main');
	assert.ok(mergeBaseSha);
	const mergedText = '---\ntitle: PrBind\n---\n\nSquash-merged version.\n';
	const mergedBlob = await gitBlobSha1Text(mergedText);
	const prHeadForMerge = mergeHarness.remote.pushExternalCommit(prBranch, remotePath, v2Content, 'PR head commit');
	const mergeCommitSha = mergeHarness.remote.pushExternalCommit('main', remotePath, mergedText, 'Squash merge PR #9');
	mergeHarness.remote.pulls.set(9, {
		number: 9,
		state: 'closed',
		merged: true,
		mergeCommitSha,
		headBranch: prBranch,
		baseSha: mergeBaseSha,
	});
	await mergeHarness.indexService.upsertRecord({
		localPath: notePath,
		profileId: prProfile.profileId,
		targetRepo: prProfile.targetRepo,
		targetBranch: prProfile.targetBranch,
		remotePath,
		lastMergedBlobSha: priorMergedSha,
		lastSubmittedBlobSha: priorMergedSha,
		lastCommitSha: mergeBaseSha,
		lastPrNumber: 9,
		prBranch,
		prHeadSha: mergeBaseSha,
		updatedAt: asIsoUtcTimestamp(T0_ISO),
		lastVerifiedLive: null,
		history: [],
		pendingPublish: {
			intentId: 'intent-pr-merge-9',
			publishMode: 'pr',
			targetRepo: prProfile.targetRepo,
			targetBranch: prProfile.targetBranch,
			remotePath,
			expectedBlobSha: v2Blob,
			snapshotHash: await sha256Bytes(new TextEncoder().encode(v2Content)),
			prBranch,
			startedAt: asIsoUtcTimestamp(T0_ISO),
			baseCommitSha: mergeBaseSha,
		},
	});
	const mergeRecon = await mergeHarness.coordinator.selectNote(notePath, { forceRefresh: true });
	assert.equal(mergeRecon.kind, 'reconciliation-required');

	// WARNING-3: liveProfile === null must fail closed without making network calls or clearing pendingPublish.
	const originalGetActiveProfile = mergeHarness.siteProfileService.getActiveProfile.bind(mergeHarness.siteProfileService);
	const mergeReqsBeforeNull = mergeHarness.remote.requests.length;
	mergeHarness.siteProfileService.getActiveProfile = async () => null;
	try {
		const nullProfileRejected = await mergeHarness.coordinator.manualBindCommitSha(prHeadForMerge);
		assert.equal(nullProfileRejected.kind, 'reconciliation-required');
		assert.equal(mergeHarness.remote.requests.length, mergeReqsBeforeNull);
		const preservedRec = await mergeHarness.indexService.getRecord(notePath, prProfile.profileId);
		assert.equal(preservedRec?.pendingPublish?.intentId, 'intent-pr-merge-9');
	} finally {
		mergeHarness.siteProfileService.getActiveProfile = originalGetActiveProfile;
	}

	const mergedBound = await mergeHarness.coordinator.manualBindCommitSha(prHeadForMerge);
	assert.equal(mergedBound.kind, 'completed');
	if (mergedBound.kind === 'completed') {
		assert.equal(mergedBound.result.updatedRecord?.pendingPublish, undefined);
		assert.equal(mergedBound.result.updatedRecord?.lastMergedBlobSha, mergedBlob);
		assert.equal(mergedBound.result.updatedRecord?.lastSubmittedBlobSha, mergedBlob);
		assert.equal(mergedBound.result.updatedRecord?.lastCommitSha, mergeCommitSha);
		assert.equal(mergedBound.result.updatedRecord?.lastPrNumber, null);
		assert.equal(mergedBound.result.updatedRecord?.prBranch, null);
		assert.equal(mergedBound.result.updatedRecord?.prHeadSha, null);
	}
});

test('G2: dependency hygiene, missing CSS state classes, status contrast tokens, and disabled-action aria-describedby contracts', () => {
	const root = process.cwd();
	const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	assert.equal(pkg.devDependencies?.['js-yaml'], '4.3.1');
	assert.equal(pkg.dependencies?.['js-yaml'], undefined);

	const stylesText = readFileSync(path.join(root, 'styles.css'), 'utf8');
	assert.equal(stylesText.includes('.baukasten-press .bp-banner--neutral'), true);
	assert.equal(stylesText.includes('.baukasten-press .bp-panel--highlight'), true);
	assert.equal(stylesText.includes('.baukasten-press .bp-advisory-box'), true);
	assert.equal(stylesText.includes('.baukasten-press .bp-path-label'), true);
	assert.equal(stylesText.includes('.baukasten-press .bp-diag-code'), true);
	assert.equal(stylesText.includes('prefers-color-scheme'), false);
	assert.equal(/(?:^|[^a-zA-Z0-9_.-])(:root|body|\.theme-dark|\.theme-light)\b/.test(stylesText), false);
	assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stylesText), false);
	for (const selector of collectStyleRuleSelectors(stylesText)) {
		assert.equal(
			selector.startsWith('.baukasten-press'),
			true,
			`Expected selector "${selector}" to start with ".baukasten-press"`,
		);
	}

	const workspaceSource = readFileSync(path.join(root, 'src', 'ui', 'workspace-view.ts'), 'utf8');
	assert.equal(workspaceSource.includes('bp-primary-action-disabled-reason'), true);
	assert.equal(workspaceSource.includes("setAttribute('aria-describedby', 'bp-primary-action-disabled-reason')"), true);

	const modalsSource = readFileSync(path.join(root, 'src', 'ui', 'modals.ts'), 'utf8');
	assert.equal(modalsSource.includes('bp-private-link-disabled-reason'), true);
	assert.equal(modalsSource.includes("setAttribute('aria-describedby', 'bp-private-link-disabled-reason')"), true);
	assert.equal(modalsSource.includes('bp-confirm-overwrite-disabled-reason'), true);
	assert.equal(modalsSource.includes('bp-confirm-delete-disabled-reason'), true);
	assert.equal(modalsSource.includes("setAttribute('aria-describedby', describedBy.join(' '))"), true);

	const settingsSource = readFileSync(path.join(root, 'src', 'ui', 'settings-tab.ts'), 'utf8');
	assert.equal(settingsSource.includes('bp-settings-corrupted-reason'), true);
	assert.equal(settingsSource.includes("button.buttonEl.setAttribute('aria-describedby', info.lockReasonId)"), true);
});

test('Section 9: reconcilePending, manualConfirmNotLanded, and post-await TOCTOU profile drift preserve pendingPublish', async () => {
	const notePath = asPosixRelativePath('Notes/DriftGuard.md');
	const remotePath = asPosixRelativePath('src/content/blog/driftguard.md');
	const profile = makeProfile({ publishMode: 'direct' });
	const noteText = '---\ntitle: Drift Guard\n---\n\nBody.\n';
	const noteBlob = await gitBlobSha1Text(noteText);
	const harness = createHarness({ profile });
	harness.vault.notes.set(notePath, noteText);
	const baseSha = harness.remote.branches.get('main');
	assert.ok(baseSha);
	const landedSha = harness.remote.pushExternalCommit(
		'main',
		remotePath,
		noteText,
		'Publish\n\nBaukasten-Publish-Id: intent-drift-guard',
	);
	await harness.indexService.upsertRecord({
		localPath: notePath,
		profileId: profile.profileId,
		targetRepo: profile.targetRepo,
		targetBranch: profile.targetBranch,
		remotePath,
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: null,
		lastCommitSha: baseSha,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: asIsoUtcTimestamp(T0_ISO),
		lastVerifiedLive: null,
		history: [],
		pendingPublish: {
			intentId: 'intent-drift-guard',
			publishMode: 'direct',
			targetRepo: profile.targetRepo,
			targetBranch: profile.targetBranch,
			remotePath,
			expectedBlobSha: noteBlob,
			snapshotHash: await sha256Bytes(new TextEncoder().encode(noteText)),
			prBranch: null,
			startedAt: asIsoUtcTimestamp(T0_ISO),
			baseCommitSha: baseSha,
		},
	});

	const recon = await harness.coordinator.selectNote(notePath, { forceRefresh: true });
	assert.equal(recon.kind, 'reconciliation-required');

	// 1. Pre-flight profile drift blocks reconcilePending and manualConfirmNotLanded with zero network calls.
	const reqsBeforeDrift = harness.remote.requests.length;
	await harness.siteProfileService.saveProfile(makeProfile({ publishMode: 'direct', targetRepo: 'other/repo' }));

	const driftedRecon = await harness.coordinator.reconcilePending();
	assert.equal(driftedRecon.kind, 'reconciliation-required');
	if (driftedRecon.kind === 'reconciliation-required') {
		assert.ok(driftedRecon.actionError);
	}
	assert.equal(harness.remote.requests.length, reqsBeforeDrift);
	assert.equal((await harness.indexService.getRecord(notePath, profile.profileId))?.pendingPublish?.intentId, 'intent-drift-guard');

	const driftedClear = await harness.coordinator.manualConfirmNotLanded();
	assert.equal(driftedClear.kind, 'reconciliation-required');
	if (driftedClear.kind === 'reconciliation-required') {
		assert.ok(driftedClear.actionError);
	}
	assert.equal((await harness.indexService.getRecord(notePath, profile.profileId))?.pendingPublish?.intentId, 'intent-drift-guard');

	// 2. Post-await TOCTOU profile drift inside manualBindCommitSha preserves pendingPublish.
	await harness.siteProfileService.saveProfile(profile);
	const originalGetActiveProfile = harness.siteProfileService.getActiveProfile.bind(harness.siteProfileService);
	let activeProfileCalls = 0;
	harness.siteProfileService.getActiveProfile = async () => {
		activeProfileCalls += 1;
		return activeProfileCalls === 1
			? profile
			: makeProfile({ publishMode: 'direct', targetBranch: 'develop' });
	};
	try {
		const bindToctou = await harness.coordinator.manualBindCommitSha(landedSha);
		assert.equal(bindToctou.kind, 'reconciliation-required');
		if (bindToctou.kind === 'reconciliation-required') {
			assert.ok(bindToctou.actionError);
		}
		assert.equal((await harness.indexService.getRecord(notePath, profile.profileId))?.pendingPublish?.intentId, 'intent-drift-guard');
	} finally {
		harness.siteProfileService.getActiveProfile = originalGetActiveProfile;
	}

	// 3. Post-await TOCTOU profile drift inside reconcilePending preserves pendingPublish.
	activeProfileCalls = 0;
	harness.siteProfileService.getActiveProfile = async () => {
		activeProfileCalls += 1;
		return activeProfileCalls === 1
			? profile
			: makeProfile({ publishMode: 'direct', targetRepo: 'other/repo' });
	};
	try {
		const reconToctou = await harness.coordinator.reconcilePending();
		assert.equal(reconToctou.kind, 'reconciliation-required');
		if (reconToctou.kind === 'reconciliation-required') {
			assert.ok(reconToctou.actionError);
		}
		assert.equal((await harness.indexService.getRecord(notePath, profile.profileId))?.pendingPublish?.intentId, 'intent-drift-guard');
	} finally {
		harness.siteProfileService.getActiveProfile = originalGetActiveProfile;
	}
});

test('BAP-106 workflow: remote media deduplication, no-op transfer summary, conflict disables reuse, stale callback guard, and UI contracts', async () => {
	const harness = createHarness();
	const notePath = asPosixRelativePath('Notes/Gallery.md');
	const imgAPath = asPosixRelativePath('Assets/one.png');
	const imgBPath = asPosixRelativePath('Assets/two.png');
	const imgABytes = buildMinimalValidPng([10, 20, 30]);
	const imgBBytes = buildMinimalValidPng([40, 50, 60]);
	harness.vault.assets.set(imgAPath, imgABytes);
	harness.vault.assets.set(imgBPath, imgBBytes);
	harness.vault.notes.set(
		notePath,
		'---\ntitle: Gallery Post\n---\n\n![[Assets/one.png]]\n\n![[Assets/two.png]]\n\nVersion 1.\n',
	);

	// First publish: 0 reusable assets; note + 2 assets uploaded (3 POST /git/blobs calls).
	const firstReady = await harness.coordinator.prepareCurrentNote(notePath);
	assert.equal(firstReady.kind, 'review-ready');
	if (firstReady.kind === 'review-ready') {
		assert.equal(firstReady.review.processedAssets.length, 2);
		assert.deepEqual(firstReady.review.reusableAssetPaths, []);
	}
	const c1 = await harness.coordinator.requestConfirmation();
	const firstDone = await harness.coordinator.executeConfirmedPublish(c1.session.sessionId);
	assert.equal(firstDone.kind, 'completed');
	if (firstDone.kind === 'completed') {
		assert.equal(firstDone.result.outcome, 'committed-direct');
		assert.deepEqual(firstDone.result.assetTransfer, {
			totalAssets: 2,
			uploadedAssets: 2,
			reusedAssets: 0,
		});
	}
	assert.equal(
		harness.remote.requests.filter((req) => req.method === 'POST' && req.url.endsWith('/git/blobs')).length,
		3,
	);

	// Second publish: edit markdown text only, keeping both images unchanged -> both reused, only note uploaded.
	harness.vault.notes.set(
		notePath,
		'---\ntitle: Gallery Post\n---\n\n![[Assets/one.png]]\n\n![[Assets/two.png]]\n\nVersion 2.\n',
	);
	const secondReady = await harness.coordinator.prepareCurrentNote(notePath);
	assert.equal(secondReady.kind, 'review-ready');
	if (secondReady.kind === 'review-ready') {
		assert.equal(secondReady.review.isNoOp, false);
		assert.equal(secondReady.review.reusableAssetPaths.length, 2);
		for (const asset of secondReady.review.processedAssets) {
			assert.equal(secondReady.review.reusableAssetPaths.includes(asset.targetRepoPath), true);
		}
	}

	const observedPublishingProgress: PublishProgressEvent[] = [];
	const unsubscribe = harness.coordinator.subscribe((state) => {
		if (state.kind === 'publishing' && state.progress) {
			observedPublishingProgress.push(state.progress);
		}
	});
	const blobUploadsBeforeSecond = harness.remote.requests.filter(
		(req) => req.method === 'POST' && req.url.endsWith('/git/blobs'),
	).length;
	const c2 = await harness.coordinator.requestConfirmation();
	const secondDone = await harness.coordinator.executeConfirmedPublish(c2.session.sessionId);
	unsubscribe();
	assert.equal(secondDone.kind, 'completed');
	if (secondDone.kind === 'completed') {
		assert.equal(secondDone.result.outcome, 'committed-direct');
		assert.deepEqual(secondDone.result.assetTransfer, {
			totalAssets: 2,
			uploadedAssets: 0,
			reusedAssets: 2,
		});
	}
	assert.equal(
		harness.remote.requests.filter((req) => req.method === 'POST' && req.url.endsWith('/git/blobs')).length - blobUploadsBeforeSecond,
		1,
	);
	assert.equal(observedPublishingProgress.some((event) => event.phase === 'transferring-assets' && event.currentAssetAction === 'reuse'), true);

	// Re-prepare with no changes -> unchanged-noop includes assetTransfer summary and 0 GitHub/WAL writes.
	const noopReady = await harness.coordinator.prepareCurrentNote(notePath);
	assert.equal(noopReady.kind, 'review-ready');
	if (noopReady.kind === 'review-ready') {
		assert.equal(noopReady.review.isNoOp, true);
		assert.equal(noopReady.review.reusableAssetPaths.length, 2);
	}
	const writesBeforeNoop = harness.remote.writeCallsCount();
	harness.resetPrimaryWriteCount();
	const cNoop = await harness.coordinator.requestConfirmation();
	const noopDone = await harness.coordinator.executeConfirmedPublish(cNoop.session.sessionId);
	assert.equal(noopDone.kind, 'completed');
	if (noopDone.kind === 'completed') {
		assert.equal(noopDone.result.outcome, 'unchanged-noop');
		assert.deepEqual(noopDone.result.assetTransfer, {
			totalAssets: 2,
			uploadedAssets: 0,
			reusedAssets: 2,
		});
	}
	assert.equal(harness.remote.writeCallsCount(), writesBeforeNoop);
	assert.equal(harness.getRawIndex().primaryWriteCount, 0);

	// Mutating a reused asset after confirmation still triggers C-03 stale abort (all assets remain pinned).
	harness.vault.notes.set(
		notePath,
		'---\ntitle: Gallery Post\n---\n\n![[Assets/one.png]]\n\n![[Assets/two.png]]\n\nVersion 3.\n',
	);
	await harness.coordinator.prepareCurrentNote(notePath);
	const cStale = await harness.coordinator.requestConfirmation();
	harness.vault.assets.set(imgAPath, buildMinimalValidPng([77, 88, 99]));
	const staleRes = await harness.coordinator.executeConfirmedPublish(cStale.session.sessionId);
	assert.equal(staleRes.kind, 'stale');
	if (staleRes.kind === 'stale') {
		assert.deepEqual(staleRes.driftedPaths, [imgAPath]);
	}
	harness.vault.assets.set(imgAPath, imgABytes);

	// Conflict overwrite publish must NOT pass reusableRemoteAssetBlobs.
	const capturedPayloads: Array<{ reusableRemoteAssetBlobs?: Readonly<Record<string, GitBlobSha1>> }> = [];
	const clock = {
		nowIso: () => asIsoUtcTimestamp(T0_ISO),
		nowMs: () => Date.parse(T0_ISO),
	};
	const conflictHarness = createHarness();
	conflictHarness.vault.assets.set(imgAPath, imgABytes);
	conflictHarness.vault.notes.set(notePath, '---\ntitle: Gallery Post\n---\n\n![[Assets/one.png]]\n');
	await conflictHarness.coordinator.prepareCurrentNote(notePath);
	const firstConflictConfirm = await conflictHarness.coordinator.requestConfirmation();
	await conflictHarness.coordinator.executeConfirmedPublish(firstConflictConfirm.session.sessionId);
	conflictHarness.remote.pushExternalCommit('main', 'src/content/blog/gallery.md', '# Conflicting edit\n');

	let leakedOnProgress: ((event: PublishProgressEvent) => void) | undefined;
	const spyProgressEvents: PublishProgressEvent[] = [];
	const spyGitProvider = new GitHubProvider(conflictHarness.remote, clock, conflictHarness.confirmationRegistry);
	const spyCoordinator = new PublishWorkflowCoordinator({
		vault: conflictHarness.vault,
		siteProfileService: conflictHarness.siteProfileService,
		indexService: conflictHarness.indexService,
		contentPipeline: new ContentPipeline(conflictHarness.vault, yamlCodec, clock),
		mediaPipeline: new MediaPipeline(passthroughRotator),
		gitProvider: {
			checkAccess: (...args) => spyGitProvider.checkAccess(...args),
			checkRemoteSyncStatus: (...args) => spyGitProvider.checkRemoteSyncStatus(...args),
			reconcilePending: (...args) => spyGitProvider.reconcilePending(...args),
			verifyCommitBySha: (...args) => spyGitProvider.verifyCommitBySha(...args),
			publish: async (payload, token, options): Promise<PublishExecutionResult> => {
				capturedPayloads.push({
					...(payload.reusableRemoteAssetBlobs !== undefined
						? { reusableRemoteAssetBlobs: payload.reusableRemoteAssetBlobs }
						: {}),
				});
				leakedOnProgress = options?.onProgress;
				// Wrong intentId callback must be ignored.
				leakedOnProgress?.({
					intentId: 'wrong-intent-id',
					phase: 'uploading-note',
					totalAssets: 1,
					processedAssets: 0,
					uploadedAssets: 0,
					reusedAssets: 0,
				});
				return spyGitProvider.publish(payload, token, options);
			},
		},
		secretStore: {
			getGitHubPat: async () => VALID_PAT,
			setGitHubPat: async () => {},
			clearGitHubPat: async () => {},
		},
		confirmationRegistry: conflictHarness.confirmationRegistry,
		clock,
		uuidFactory: () => 'intent-stale-guard-1',
	});
	const spyUnsub = spyCoordinator.subscribe((state) => {
		if (state.kind === 'publishing' && state.progress) {
			spyProgressEvents.push(state.progress);
		}
	});
	const preparedConflict = await spyCoordinator.prepareCurrentNote(notePath);
	assert.equal(preparedConflict.kind, 'review-ready');
	if (preparedConflict.kind === 'review-ready') {
		assert.equal(preparedConflict.review.hasConflict, true);
		assert.deepEqual(preparedConflict.review.reusableAssetPaths, []);
	}
	spyCoordinator.setConflictOverwriteAcknowledged(true);
	const spyConfirm = await spyCoordinator.requestConfirmation();
	const spyDone = await spyCoordinator.executeConfirmedPublish(spyConfirm.session.sessionId);
	assert.equal(spyDone.kind, 'completed');
	assert.equal(capturedPayloads.length, 1);
	assert.equal(capturedPayloads[0]?.reusableRemoteAssetBlobs, undefined);
	assert.equal(spyProgressEvents.every((event) => event.intentId === 'intent-stale-guard-1'), true);
	const countAfterCompletion = spyProgressEvents.length;
	// Late callback fired after publish resolved must be ignored.
	leakedOnProgress?.({
		intentId: 'intent-stale-guard-1',
		phase: 'creating-commit',
		totalAssets: 1,
		processedAssets: 1,
		uploadedAssets: 1,
		reusedAssets: 0,
	});
	spyUnsub();
	assert.equal(spyProgressEvents.length, countAfterCompletion);
	assert.equal(spyCoordinator.getState().kind, 'completed');

	// MEDIUM-1 workflow: post-PATCH getBranchHeadSha 503 on PR update preserves pendingPublish WAL.
	const prProfile = makeProfile({ publishMode: 'pr' });
	const prHarness = createHarness({ profile: prProfile });
	const prNotePath = asPosixRelativePath('Notes/PrVerifyFail.md');
	prHarness.vault.notes.set(prNotePath, '---\ntitle: PR Verify Fail\n---\n\nInitial PR.\n');
	await prHarness.coordinator.prepareCurrentNote(prNotePath);
	const initialPrConfirm = await prHarness.coordinator.requestConfirmation();
	const initialPrDone = await prHarness.coordinator.executeConfirmedPublish(initialPrConfirm.session.sessionId);
	assert.equal(initialPrDone.kind, 'completed');
	assert.equal(initialPrDone.kind === 'completed' && initialPrDone.result.outcome, 'committed-pr');

	prHarness.vault.notes.set(prNotePath, '---\ntitle: PR Verify Fail\n---\n\nUpdated PR.\n');
	let failPrHeadReads = false;
	let sawPostPatchHeadRead = false;
	const flakyPrTransport: HttpTransportPort = {
		request: async (options) => {
			if (options.method === 'PATCH' && options.url.includes('/git/refs/heads/baukasten/prverifyfail')) {
				const res = await prHarness.remote.request(options);
				failPrHeadReads = true;
				return res;
			}
			if (failPrHeadReads && options.method === 'GET' && options.url.includes('/git/ref/heads/baukasten/prverifyfail')) {
				sawPostPatchHeadRead = true;
				return {
					status: 503,
					headers: {},
					text: JSON.stringify({ message: 'GitHub temporarily unavailable' }),
					json: { message: 'GitHub temporarily unavailable' },
				};
			}
			return prHarness.remote.request(options);
		},
	};
	const flakyPrProvider = new GitHubProvider(flakyPrTransport, clock, prHarness.confirmationRegistry);
	const flakyCoordinator = new PublishWorkflowCoordinator({
		vault: prHarness.vault,
		siteProfileService: prHarness.siteProfileService,
		indexService: prHarness.indexService,
		contentPipeline: new ContentPipeline(prHarness.vault, yamlCodec, clock),
		mediaPipeline: new MediaPipeline(passthroughRotator),
		gitProvider: flakyPrProvider,
		secretStore: {
			getGitHubPat: async () => VALID_PAT,
			setGitHubPat: async () => {},
			clearGitHubPat: async () => {},
		},
		confirmationRegistry: prHarness.confirmationRegistry,
		clock,
		uuidFactory: () => 'intent-pr-verify-wal-1',
	});
	const prUpdateReady = await flakyCoordinator.prepareCurrentNote(prNotePath);
	assert.equal(prUpdateReady.kind, 'review-ready');
	const prUpdateConfirm = await flakyCoordinator.requestConfirmation();
	const prUpdateDone = await flakyCoordinator.executeConfirmedPublish(prUpdateConfirm.session.sessionId);
	assert.equal(sawPostPatchHeadRead, true);
	assert.equal(prUpdateDone.kind, 'reconciliation-required');
	if (prUpdateDone.kind === 'reconciliation-required') {
		assert.equal(prUpdateDone.pendingPublish.intentId, 'intent-pr-verify-wal-1');
	}
	const preservedRecord = await prHarness.indexService.getRecord(prNotePath, prProfile.profileId);
	assert.equal(preservedRecord?.pendingPublish?.intentId, 'intent-pr-verify-wal-1');
	assert.equal(preservedRecord?.lastMergedBlobSha, null);

	// UI & entry-point structural checks (obsidian has no runtime module in Node contract tests).
	const root = process.cwd();
	const workspaceSource = readFileSync(path.join(root, 'src', 'ui', 'workspace-view.ts'), 'utf8');
	assert.equal(workspaceSource.includes("text: 'Delivery'"), true);
	assert.equal(workspaceSource.includes("attr: { scope: 'col' }"), true);
	assert.equal(workspaceSource.includes("'Reuse existing blob'"), true);
	assert.equal(workspaceSource.includes("'Upload new blob'"), true);
	assert.equal(workspaceSource.includes("'Asset transfer'"), true);
	assert.equal(workspaceSource.includes('Uploading image ${index} of ${total}'), true);
	assert.equal(workspaceSource.includes('Reusing unchanged image ${index} of ${total}'), true);
	assert.equal(workspaceSource.includes('el.style.'), false);
	assert.equal(workspaceSource.includes('.style.'), false);

	const stylesText = readFileSync(path.join(root, 'styles.css'), 'utf8');
	assert.equal(stylesText.includes('.baukasten-press .bp-badge--reuse'), true);
	for (const selector of collectStyleRuleSelectors(stylesText)) {
		assert.equal(selector.startsWith('.baukasten-press'), true);
	}

	const mainSource = readFileSync(path.join(root, 'src', 'main.ts'), 'utf8');
	assert.equal(mainSource.includes('formatGitHubUserAgent(this.manifest.version)'), true);
});
