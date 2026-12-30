import assert from 'node:assert/strict';
import test from 'node:test';

import { GitHubProvider } from '../src/adapters/github/github-provider';
import { ContentPipeline } from '../src/application/content-pipeline';
import { MediaPipeline } from '../src/application/media-pipeline';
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
import { PublicationIndexService, type IndexStoragePort } from '../src/application/publication-index-service';
import { PublishWorkflowCoordinator } from '../src/application/publish-workflow';
import { SiteProfileService } from '../src/application/site-profile-service';
import {
	buildRepositoryVisibilityWarning,
	formatRepositoryVisibilityLabel,
	hasBlockingCredentialInCommitText,
	resolveRepositoryVisibility,
	scanOutboundPublicationBatch,
	scanOutboundPublicationContent,
	type RepositoryVisibility,
} from '../src/contracts/pre-publish-safety';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	type AstroSiteProfileV1,
	type PluginSettingsEnvelopeV4,
} from '../src/contracts/site-profile';
import {
	ConfirmationSessionRegistry,
	sanitizeErrorSummary,
	validateBatchCommitText,
} from '../src/contracts/v422-security';
import {
	asContentSha256,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	gitBlobSha1Text,
	sha256Text,
	type GitCommitSha1,
	type IsoUtcTimestamp,
} from '../src/domain/v422-types';

const TEST_PAT = 'github_pat_11A2B3C4D5E6F7G8H9I0J1_K2L3M4N5O6P7Q8R9S0T1U2V3W4X5Y6Z7A8B9C0D1';
const BASE_COMMIT = asGitCommitSha1('1111111111111111111111111111111111111111');
const BASE_TREE = asGitCommitSha1('2222222222222222222222222222222222222222');
const NEW_COMMIT = asGitCommitSha1('3333333333333333333333333333333333333333');
const PR_HEAD_COMMIT = asGitCommitSha1('4444444444444444444444444444444444444444');
const FIXED_NOW_MS = Date.parse('2026-12-29T12:00:00.000Z');

class FixedClock implements ClockPort {
	private currentMs = FIXED_NOW_MS;
	public nowIso(): IsoUtcTimestamp {
		return asIsoUtcTimestamp(new Date(this.currentMs).toISOString());
	}
	public nowMs(): number {
		return this.currentMs;
	}
	public advance(ms: number): void {
		this.currentMs += ms;
	}
}

function makeSimpleYamlCodec(): YamlCodecPort {
	return {
		parse(yamlText: string): unknown {
			const result: Record<string, unknown> = {};
			for (const rawLine of yamlText.split(/\r?\n/)) {
				const trimmed = rawLine.trim();
				if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
				const idx = trimmed.indexOf(':');
				if (idx === -1) continue;
				const key = trimmed.slice(0, idx).trim();
				const rawVal = trimmed.slice(idx + 1).trim();
				if (rawVal === 'true') result[key] = true;
				else if (rawVal === 'false') result[key] = false;
				else if (
					(rawVal.startsWith('"') && rawVal.endsWith('"'))
					|| (rawVal.startsWith("'") && rawVal.endsWith("'"))
				) {
					result[key] = rawVal.slice(1, -1);
				} else {
					result[key] = rawVal;
				}
			}
			return result;
		},
		stringify(value: unknown): string {
			if (typeof value !== 'object' || value === null) return '';
			return Object.entries(value as Record<string, unknown>)
				.map(([k, v]) => `${k}: ${typeof v === 'string' ? JSON.stringify(v) : String(v)}`)
				.join('\n') + '\n';
		},
	};
}

function makeTestProfile(profileId: string, targetRepo: string): AstroSiteProfileV1 {
	return {
		...DEFAULT_ASTRO_SITE_PROFILE,
		profileId,
		targetRepo,
	};
}

function makeTestEnvelope(profile: AstroSiteProfileV1): PluginSettingsEnvelopeV4 {
	return {
		schemaVersion: 4,
		activeProfileId: profile.profileId,
		profiles: [profile],
	};
}

function makeSyntheticHarness(options?: {
	readonly notes?: Record<string, string>;
	readonly profileOverrides?: Partial<AstroSiteProfileV1>;
	readonly repoVisibilityResponse?: { readonly status?: number; readonly body?: unknown };
	readonly existingOpenPr?: { readonly prNumber: number; readonly prBranch: string; readonly prHeadSha: GitCommitSha1 } | null;
	readonly failOnCreateCommit?: boolean;
}) {
	const clock = new FixedClock();
	const notes = new Map<string, string>(Object.entries(options?.notes ?? {
		'notes/hello.md': '---\ntitle: Hello\n---\n\nClean synthetic article.\n',
	}));
	let currentProfile: AstroSiteProfileV1 = {
		...makeTestProfile('default', 'octocat/synthetic-blog'),
		publishMode: 'pr',
		targetBranch: 'main',
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('public/images/blog'),
		...(options?.profileOverrides ?? {}),
	};
	let envelope: PluginSettingsEnvelopeV4 = makeTestEnvelope(currentProfile);
	let repoVisibilityState: { status?: number; body?: unknown } = options?.repoVisibilityResponse ?? {
		status: 200,
		body: {
			default_branch: 'main',
			private: true,
			visibility: 'private',
			permissions: { push: true },
		},
	};
	let failOnCreateCommit = options?.failOnCreateCommit === true;
	let networkOffline = false;
	let existingOpenPr = options?.existingOpenPr ? { ...options.existingOpenPr } : null;

	const writeRequests: HttpRequestOptions[] = [];
	const allRequests: HttpRequestOptions[] = [];

	const http: HttpTransportPort = {
		async request(req: HttpRequestOptions): Promise<HttpResponseData> {
			allRequests.push(req);
			if (req.method !== 'GET') {
				writeRequests.push(req);
			}
			if (networkOffline) {
				throw new Error('Simulated network offline after uncertain ref update');
			}
			const url = new URL(req.url);
			const p = url.pathname;

			if (req.method === 'GET' && /^\/repos\/[^/]+\/[^/]+$/.test(p)) {
				const status = repoVisibilityState.status ?? 200;
				const body = repoVisibilityState.body ?? { default_branch: 'main', private: true, visibility: 'private' };
				return { status, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'GET' && p.includes('/git/ref/heads/')) {
				if (p.endsWith(`/git/ref/heads/${currentProfile.targetBranch}`)) {
					const body = { object: { sha: BASE_COMMIT } };
					return { status: 200, headers: {}, text: JSON.stringify(body), json: body };
				}
				if (existingOpenPr && p.endsWith(`/git/ref/heads/${existingOpenPr.prBranch}`)) {
					const body = { object: { sha: existingOpenPr.prHeadSha } };
					return { status: 200, headers: {}, text: JSON.stringify(body), json: body };
				}
				return { status: 404, headers: {}, text: '{"message":"Not Found"}', json: { message: 'Not Found' } };
			}
			if (req.method === 'GET' && p.includes('/git/commits/')) {
				const commitSha = p.split('/').pop() ?? BASE_COMMIT;
				const body = { sha: commitSha, tree: { sha: BASE_TREE } };
				return { status: 200, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'GET' && p.includes('/git/trees/')) {
				const body = { sha: BASE_TREE, truncated: false, tree: [] };
				return { status: 200, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'GET' && p.includes('/contents/')) {
				if (existingOpenPr && url.searchParams.get('ref') === existingOpenPr.prHeadSha) {
					const oldText = '---\ntitle: Previous\n---\n\nOld body.\n';
					const oldSha = await gitBlobSha1Text(oldText);
					const body = {
						type: 'file',
						path: decodeURIComponent(p.split('/contents/')[1] ?? ''),
						sha: oldSha,
						encoding: 'base64',
						content: Buffer.from(oldText, 'utf8').toString('base64'),
					};
					return { status: 200, headers: {}, text: JSON.stringify(body), json: body };
				}
				const body = { message: 'Not Found' };
				return { status: 404, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'GET' && p.endsWith('/pulls')) {
				const body = existingOpenPr
					? [{
						number: existingOpenPr.prNumber,
						state: 'open',
						merged: false,
						head: {
							ref: existingOpenPr.prBranch,
							sha: existingOpenPr.prHeadSha,
							repo: { full_name: currentProfile.targetRepo },
						},
						base: { ref: currentProfile.targetBranch, sha: BASE_COMMIT },
					}]
					: [];
				return { status: 200, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'GET' && /\/pulls\/\d+$/.test(p) && existingOpenPr) {
				const body = {
					number: existingOpenPr.prNumber,
					state: 'open',
					merged: false,
					head: {
						ref: existingOpenPr.prBranch,
						sha: existingOpenPr.prHeadSha,
						repo: { full_name: currentProfile.targetRepo },
					},
					base: { ref: currentProfile.targetBranch, sha: BASE_COMMIT },
				};
				return { status: 200, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'GET' && p.includes('/compare/')) {
				const body = { status: 'ahead', ahead_by: 1, behind_by: 0, commits: [] };
				return { status: 200, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'GET' && p.endsWith('/commits')) {
				return { status: 200, headers: {}, text: '[]', json: [] };
			}
			if (req.method === 'POST' && p.endsWith('/git/blobs')) {
				const parsed = JSON.parse(String(req.body ?? '{}')) as { content?: string; encoding?: string };
				const raw = parsed.encoding === 'base64' && typeof parsed.content === 'string'
					? Buffer.from(parsed.content, 'base64').toString('utf8')
					: String(parsed.content ?? '');
				const sha = await gitBlobSha1Text(raw);
				return { status: 201, headers: {}, text: JSON.stringify({ sha }), json: { sha } };
			}
			if (req.method === 'POST' && p.endsWith('/git/trees')) {
				const body = { sha: BASE_TREE };
				return { status: 201, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'POST' && p.endsWith('/git/commits')) {
				const body = {
					sha: NEW_COMMIT,
					html_url: `https://github.com/${currentProfile.targetRepo}/commit/${NEW_COMMIT}`,
				};
				return { status: 201, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'POST' && p.endsWith('/git/refs')) {
				const body = { object: { sha: NEW_COMMIT } };
				return { status: 201, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'PATCH' && p.includes('/git/refs/heads/')) {
				if (failOnCreateCommit) {
					networkOffline = true;
					throw new Error('Simulated network timeout during ref update');
				}
				if (existingOpenPr && p.endsWith(`/git/refs/heads/${existingOpenPr.prBranch}`)) {
					existingOpenPr = { ...existingOpenPr, prHeadSha: NEW_COMMIT };
				}
				const body = { object: { sha: NEW_COMMIT } };
				return { status: 200, headers: {}, text: JSON.stringify(body), json: body };
			}
			if (req.method === 'POST' && p.endsWith('/pulls')) {
				const parsed = JSON.parse(String(req.body ?? '{}')) as { head?: string };
				const body = {
					number: 42,
					html_url: `https://github.com/${currentProfile.targetRepo}/pull/42`,
					head: { ref: parsed.head ?? 'baukasten/hello', sha: NEW_COMMIT },
				};
				return { status: 201, headers: {}, text: JSON.stringify(body), json: body };
			}
			return { status: 404, headers: {}, text: '{"message":"Not Found"}', json: { message: 'Not Found' } };
		},
	};

	const vault: VaultSourcePort = {
		getConfigDir: () => '.obsidian',
		findUnsavedViews: () => [],
		readNote: async (sourcePath) => notes.get(sourcePath) ?? null,
		readAssetBytes: async () => null,
		exists: async (vaultPath) => notes.has(vaultPath),
		resolveLinkTarget: (linkPath) => {
			for (const key of notes.keys()) {
				if (key === linkPath || key.endsWith(`/${linkPath}.md`) || key === `${linkPath}.md`) {
					return asPosixRelativePath(key);
				}
			}
			return null;
		},
		listMarkdownNotes: () => Array.from(notes.keys()).map((k) => asPosixRelativePath(k)),
	};

	const profileStore: SiteProfileStorePort = {
		loadEnvelope: async () => ({ kind: 'v4', envelope }),
		saveEnvelope: async (next) => {
			envelope = next;
		},
	};

	const secretStore: SecretCredentialPort = {
		getGitHubPat: async () => TEST_PAT,
		setGitHubPat: async () => undefined,
		clearGitHubPat: async () => undefined,
	};

	let primaryIndexText: string | null = null;
	let backupIndexText: string | null = null;
	const indexStorage: IndexStoragePort = {
		readPrimary: async () => primaryIndexText,
		readBackup: async () => backupIndexText,
		writePrimary: async (content) => {
			primaryIndexText = content;
		},
		writeBackup: async (content) => {
			backupIndexText = content;
		},
	};

	const confirmationRegistry = new ConfirmationSessionRegistry(() => clock.nowIso());
	const siteProfileService = new SiteProfileService(profileStore, secretStore);
	const indexService = new PublicationIndexService(indexStorage, { clock });
	const contentPipeline = new ContentPipeline(vault, makeSimpleYamlCodec(), clock);
	const mediaPipeline = new MediaPipeline();
	const gitProvider = new GitHubProvider(http, clock, confirmationRegistry, 'Baukasten-Press/test');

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
		uuidFactory: () => `intent-bap115-${uuidSeq++}`,
	});

	return {
		coordinator,
		gitProvider,
		confirmationRegistry,
		indexService,
		notes,
		writeRequests,
		allRequests,
		clock,
		setProfile(next: AstroSiteProfileV1) {
			currentProfile = next;
			envelope = makeTestEnvelope(next);
		},
		setRepoVisibility(next: { status?: number; body?: unknown }) {
			repoVisibilityState = next;
		},
		setFailOnCreateCommit(next: boolean) {
			failOnCreateCommit = next;
			if (!next) {
				networkOffline = false;
			}
		},
	};
}

test('BAP-115 scanner hard-blocks recognizable credentials and private keys across all four surfaces without leaking values', () => {
	const syntheticToken = (...parts: string[]): string => parts.join('');
	const realTokens: readonly [string, string][] = [
		['CREDENTIAL_GITHUB_TOKEN', syntheticToken('github_', 'pat_', '11ABCDEFG2345678901234_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef')],
		['CREDENTIAL_GITHUB_TOKEN', syntheticToken('ghp_', '9aBcDeFgHiJkLmNoPqRsTuVwXyZ1234567890')],
		['CREDENTIAL_PRIVATE_KEY', syntheticToken('-----BEGIN ', 'OPENSSH PRIVATE KEY-----')],
		['CREDENTIAL_PRIVATE_KEY', syntheticToken('-----BEGIN ', 'RSA PRIVATE KEY-----')],
		['CREDENTIAL_PRIVATE_KEY', syntheticToken('-----BEGIN ', 'PGP PRIVATE KEY BLOCK-----')],
		['CREDENTIAL_AWS_ACCESS_KEY', syntheticToken('AKIA', '9Q8W7E6R5T4Y3U2I')],
		['CREDENTIAL_GOOGLE_API_KEY', syntheticToken('AIza', 'SyD4k9LmN2pQ7rS8tU1vW3xY5zA6bC8dE0f')],
		['CREDENTIAL_STRIPE_KEY', syntheticToken('sk_', 'live_', '51N9k2Lm8Pq3Rs4Tu5Vw6Xy7Z8aB9cD0eF')],
		['CREDENTIAL_STRIPE_KEY', syntheticToken('rk_', 'live_', '51N9k2Lm8Pq3Rs4Tu5Vw6Xy7Z8aB9cD0eF')],
		['CREDENTIAL_SLACK_TOKEN', syntheticToken('xoxb-', '123456789012-', '1234567890123-', 'aBcDeFgHiJkLmNoPqRsTuVwX')],
		['CREDENTIAL_ANTHROPIC_KEY', syntheticToken('sk-ant-', 'api03-', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-')],
		['CREDENTIAL_OPENAI_KEY', syntheticToken('sk-proj-', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-')],
		['CREDENTIAL_OPENAI_KEY', syntheticToken('sk-', 'aBcDeFgHiJkLmNoPqRsT', 'T3BlbkFJ', 'uVwXyZ0123456789abcd')],
		['CREDENTIAL_GITLAB_TOKEN', syntheticToken('glpat-', 'aBcDeFgHiJkLmNoPqRsT1234')],
		['CREDENTIAL_NPM_TOKEN', syntheticToken('npm_', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789')],
		['CREDENTIAL_PYPI_TOKEN', syntheticToken('pypi-', 'AgEIcHlwaS5vcmcCJGE4ZjI5Y2Q1LWFiY2QtMTIzNC01Njc4')],
		['CREDENTIAL_HUGGINGFACE_TOKEN', syntheticToken('hf_', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789')],
	];

	for (const [expectedCategory, secret] of realTokens) {
		const res = scanOutboundPublicationContent({
			filePath: asPosixRelativePath('src/content/blog/test.md'),
			remotePath: asPosixRelativePath('src/content/blog/test.md'),
			markdownContent: `---\ntitle: Test\n---\n\nLeaked: ${secret}\n`,
		});
		assert.equal(res.blockingFindings.length >= 1, true, `Expected blocking finding for ${expectedCategory}`);
		assert.equal(res.blockingFindings[0]?.category, expectedCategory);
		assert.equal(res.blockingFindings[0]?.locationKind, 'body');
		assert.equal(res.blockingFindings[0]?.line, 5);
		// Zero-leak assertion: serialized finding JSON must never contain the matched secret
		assert.equal(JSON.stringify(res).includes(secret), false, `Secret leaked in findings for ${expectedCategory}`);
	}

	// Frontmatter, filename (including raw source path), and image-alt surfaces
	const fmSecret = syntheticToken('ghp_', '9aBcDeFgHiJkLmNoPqRsTuVwXyZ1234567890');
	const fnSecret = syntheticToken('AKIA', '9Q8W7E6R5T4Y3U2I');
	const altSecret = syntheticToken('sk_', 'live_', '51N9k2Lm8Pq3Rs4Tu5Vw6Xy7Z8aB9cD0eF');
	const surfaceScan = scanOutboundPublicationContent({
		filePath: asPosixRelativePath('src/content/blog/post.md'),
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		sourcePath: asPosixRelativePath(`notes/dump-${fnSecret}.md`),
		markdownContent: [
			'---',
			`token: "${fmSecret}"`,
			'---',
			'',
			`![Screenshot showing ${altSecret}](./img.png)`,
			`<img src="./b.png" alt="html alt ${altSecret}" />`,
		].join('\n'),
	});

	assert.equal(surfaceScan.blockingFindings.some((f) => f.locationKind === 'frontmatter' && f.field === 'token'), true);
	assert.equal(surfaceScan.blockingFindings.some((f) => f.locationKind === 'filename'), true);
	assert.equal(surfaceScan.blockingFindings.some((f) => f.locationKind === 'image-alt' && f.line === 5), true);
	assert.equal(surfaceScan.blockingFindings.some((f) => f.locationKind === 'image-alt' && f.line === 6), true);
	const serialized = JSON.stringify(surfaceScan);
	assert.equal(serialized.includes(fmSecret), false);
	assert.equal(serialized.includes(fnSecret), false);
	assert.equal(serialized.includes(altSecret), false);
});

test('BAP-115 scanner avoids false positives in technical tutorials, placeholders, and Authorization/Bearer docs', () => {
	const tutorialDoc = [
		'---',
		'title: REST API Auth Tutorial',
		'draft: false',
		'publish: true',
		'private: false',
		'---',
		'',
		'Send an HTTP header:',
		'',
		'```http',
		'Authorization: Bearer your-jwt-token',
		'```',
		'',
		'Official AWS example key: `AKIAIOSFODNN7EXAMPLE`',
		'Placeholder GitHub token: `github_pat_YOUR_TOKEN_HERE_PLACEHOLDER_1234`',
		'Repeated dummy token: `ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`',
		`Stripe test key: \`${['sk', 'test', '51N9k2Lm8Pq3Rs4Tu5Vw6Xy7Z8aB9cD0eF'].join('_')}\``,
		'Public key header: `-----BEGIN PUBLIC KEY-----`',
		'Doc ellipsis: `-----BEGIN ... PRIVATE KEY-----`',
		'npm env var: `npm_config_registry_override_value_1234567890`',
		'Placeholder paths: `/Users/username/project`, `/home/user/app`, `C:\\Users\\username\\docs`',
		'Web routes: `https://example.com/home/about`, `/api/users/alice`',
		'Localhost and RFC 5737 docs: `http://localhost:3000`, `127.0.0.1`, `192.0.2.1`, `198.51.100.1`, `203.0.113.1`',
		'Windows build version: `10.0.19045.4529` and config file `settings.local.json`',
		'Placeholder emails: `alice@example.com`, `dev@sub.example.org`, `12345+user@users.noreply.github.com`',
		'Retina image: `icon@2x.png` and `logo@3x.webp`',
		'TypeScript & env passwords:',
		'```ts',
		'interface Login { password: string; }',
		'const db_password = process.env.DB_PASSWORD;',
		'const api_secret = "${API_SECRET}";',
		'const passwd = "changeme";',
		'password: "" # intentionally empty',
		'password: true',
		'```',
	].join('\n');

	const res = scanOutboundPublicationContent({
		filePath: asPosixRelativePath('src/content/blog/tutorial.md'),
		remotePath: asPosixRelativePath('src/content/blog/tutorial.md'),
		markdownContent: tutorialDoc,
	});
	assert.equal(res.blockingFindings.length, 0, `Unexpected blocking findings: ${JSON.stringify(res.blockingFindings)}`);
	assert.equal(res.reviewFindings.length, 0, `Unexpected review findings: ${JSON.stringify(res.reviewFindings)}`);

	// Meanwhile commit text validation STILL rejects Authorization: / Bearer / private keys
	assert.equal(hasBlockingCredentialInCommitText('Authorization: Bearer secret'), true);
	assert.equal(validateBatchCommitText({ commitMessage: '-----BEGIN RSA PRIVATE KEY-----' }).ok, false);
});

test('BAP-115 scanner flags all review-required categories, mixed CJK/English, obfuscation, and resists placeholder bypasses', () => {
	const mixedDoc = [
		'---',
		'title: Mixed CJK & English Review Test',
		'draft: "true"',
		'publish: FALSE',
		'private: true',
		'---',
		'',
		'本地路径在 C:\\Users\\张三\\Documents\\notes.md 以及 /Users/张三/文档/demo.md',
		'内网服务器地址 192.168.10.25 和 nas.local。',
		'联系邮箱 alice@notexample.com 谢谢。',
		'测试密码 password：SuperSecret99!',
		'Safe CJK quoted placeholder: password = “changeme”',
	].join('\n');

	const res = scanOutboundPublicationContent({
		filePath: asPosixRelativePath('src/content/blog/mixed.md'),
		remotePath: asPosixRelativePath('src/content/blog/mixed.md'),
		markdownContent: mixedDoc,
	});

	assert.equal(res.blockingFindings.length, 0);
	const categories = new Set(res.reviewFindings.map((f) => f.category));
	assert.equal(categories.has('REVIEW_FRONTMATTER_DRAFT'), true);
	assert.equal(categories.has('REVIEW_FRONTMATTER_PUBLISH_FALSE'), true);
	assert.equal(categories.has('REVIEW_FRONTMATTER_PRIVATE'), true);
	assert.equal(categories.has('REVIEW_LOCAL_PATH'), true);
	assert.equal(categories.has('REVIEW_PRIVATE_NETWORK'), true);
	assert.equal(categories.has('REVIEW_EMAIL_ADDRESS'), true);
	assert.equal(categories.has('REVIEW_PASSWORD_ASSIGNMENT'), true);
	// Safe CJK quoted placeholder on line 12 must NOT trigger password assignment
	assert.equal(res.reviewFindings.some((f) => f.category === 'REVIEW_PASSWORD_ASSIGNMENT' && f.line === 12), false);
	// Password value itself must never appear in findings
	assert.equal(JSON.stringify(res).includes('SuperSecret99!'), false);

	// Placeholder bypass regressions + zero-width / fullwidth / markdown-escape evasion
	const bypassDoc = [
		'Real key next to comment: AKIA9Q8W7E6R5T4Y3U2I # EXAMPLE',
		'Zero-width split: g\u200bhp_9aBcDeFgHiJkLmNoPqRsTuVwXyZ1234567890',
		'Fullwidth IME: ＡＫＩＡ９Ｑ８Ｗ７Ｅ６Ｒ５Ｔ４Ｙ３Ｕ２Ｉ',
		'Markdown escaped: github\\_pat\\_11ABCDEFG2345678901234\\_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef',
	].join('\n');
	const bypassRes = scanOutboundPublicationContent({
		filePath: asPosixRelativePath('src/content/blog/bypass.md'),
		remotePath: asPosixRelativePath('src/content/blog/bypass.md'),
		markdownContent: bypassDoc,
	});
	assert.equal(bypassRes.blockingFindings.length, 4);
});

test('BAP-115 sanitizeErrorSummary redacts cloud keys, private key blocks, zero-width splits, and handles adversarial ReDoS inputs linearly', () => {
	const keyBlock = 'Error: -----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretbase64material\n-----END RSA PRIVATE KEY-----';
	const redactedKey = sanitizeErrorSummary(keyBlock);
	assert.equal(redactedKey.includes('secretbase64material'), false);
	assert.equal(redactedKey.includes('[REDACTED_PRIVATE_KEY]'), true);

	const truncatedKey = 'Error: -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAACm5vbmU=';
	assert.equal(sanitizeErrorSummary(truncatedKey).includes('b3BlbnNzaC1rZXk'), false);

	const longToken = `Failed with sk-proj-${'aB3d'.repeat(80)} in response`;
	const redactedLong = sanitizeErrorSummary(longToken);
	assert.equal(redactedLong.includes('aB3daB3d'), false);
	assert.equal(redactedLong.includes('[REDACTED_TOKEN]'), true);

	const zwToken = 'Failed with g\u200bhp_9aBcDeFgHiJkLmNoPqRsTuVwXyZ1234567890';
	assert.equal(sanitizeErrorSummary(zwToken).includes('9aBcDeFg'), false);

	const compoundPw = 'Config failed POSTGRES_PASSWORD："my secret value" end';
	assert.equal(sanitizeErrorSummary(compoundPw).includes('my secret value'), false);

	// Linear-time ReDoS check on 200 KiB adversarial payload
	const start = Date.now();
	const adversarial = [
		'sk-'.repeat(20_000),
		'a.'.repeat(20_000),
		'user@' + 'a.'.repeat(5_000),
		'-----BEGIN PRIVATE KEY-----' + 'A'.repeat(50_000),
	].join('\n');
	scanOutboundPublicationContent({
		filePath: asPosixRelativePath('src/content/blog/perf.md'),
		remotePath: asPosixRelativePath('src/content/blog/perf.md'),
		markdownContent: adversarial,
	});
	sanitizeErrorSummary(`Set-Cookie: a=1${'; '.repeat(20_000)}`);
	const elapsedMs = Date.now() - start;
	assert.equal(elapsedMs < 2000, true, `Expected linear-time scan (<2000ms), took ${elapsedMs}ms`);
});

test('BAP-115 repository visibility resolution handles public, private, internal, and unavailable explicitly without misrepresenting unknown as private', () => {
	assert.equal(resolveRepositoryVisibility({ visibility: 'public', private: false }).visibility, 'public');
	assert.equal(resolveRepositoryVisibility({ visibility: 'private', private: true }).visibility, 'private');
	assert.equal(resolveRepositoryVisibility({ visibility: 'internal', private: true }).visibility, 'internal');
	assert.equal(resolveRepositoryVisibility({ private: false }).visibility, 'public');
	assert.equal(resolveRepositoryVisibility({ private: true }).visibility, 'private');
	// Contradictory or omitted metadata must degrade to 'unavailable', NEVER 'private'
	assert.equal(resolveRepositoryVisibility({ visibility: 'public', private: true }).visibility, 'unavailable');
	assert.equal(resolveRepositoryVisibility({ default_branch: 'main' }).visibility, 'unavailable');
	assert.equal(resolveRepositoryVisibility(null).visibility, 'unavailable');

	assert.match(formatRepositoryVisibilityLabel('public'), /public/i);
	assert.match(formatRepositoryVisibilityLabel('unavailable'), /unavailable/i);
	assert.match(buildRepositoryVisibilityWarning('public', 'pr') ?? '', /publicly accessible/i);
	assert.match(buildRepositoryVisibilityWarning('unavailable', 'pr') ?? '', /could not be verified/i);
	assert.equal(buildRepositoryVisibilityWarning('private', 'pr'), null);
});

test('BAP-115 ConfirmationSessionRegistry binds repositoryVisibility and safetyReviewHash strictly', () => {
	const registry = new ConfirmationSessionRegistry(() => asIsoUtcTimestamp('2026-12-29T12:00:00.000Z'));
	const baseInput = {
		profileId: 'default',
		destination: {
			owner: 'octocat',
			repo: 'blog',
			targetBranch: 'main',
			publishMode: 'pr' as const,
			contentDir: asPosixRelativePath('src/content/blog'),
			assetsDir: asPosixRelativePath('public/images/blog'),
			repositoryVisibility: 'private' as RepositoryVisibility,
		},
		snapshotHash: asContentSha256('a'.repeat(64)),
		artifactPins: [{
			repoPath: asPosixRelativePath('src/content/blog/hello.md'),
			contentSha256: asContentSha256('b'.repeat(64)),
			gitBlobSha1: asGitBlobSha1('c'.repeat(40)),
		}],
		safetyReviewHash: asContentSha256('d'.repeat(64)),
		issuedAt: asIsoUtcTimestamp('2026-12-29T12:00:00.000Z'),
		expiresAt: asIsoUtcTimestamp('2026-12-29T12:05:00.000Z'),
	};

	const s1 = registry.issue(baseInput);
	const visFlip = registry.consume(s1.sessionId, {
		...baseInput,
		destination: { ...baseInput.destination, repositoryVisibility: 'public' },
	});
	assert.equal(visFlip.ok, false);
	if (!visFlip.ok) assert.equal(visFlip.code, 'destination_mismatch');

	const s2 = registry.issue(baseInput);
	const hashFlip = registry.consume(s2.sessionId, {
		...baseInput,
		safetyReviewHash: asContentSha256('e'.repeat(64)),
	});
	assert.equal(hashFlip.ok, false);
	if (!hashFlip.ok) assert.equal(hashFlip.code, 'safety_review_mismatch');
});

test('BAP-115 single-note workflow: blocking credential, review-required acks, public/unavailable visibility, cancellation, content/destination drift, and zero remote writes', async () => {
	// 1. Blocking credential stops in preflight-blocked with zero remote writes
	const blockedHarness = makeSyntheticHarness({
		notes: {
			'notes/secret.md': '---\ntitle: Secret\n---\n\nToken: ghp_9aBcDeFgHiJkLmNoPqRsTuVwXyZ1234567890\n',
		},
	});
	const blockedState = await blockedHarness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/secret.md'));
	assert.equal(blockedState.kind, 'preflight-blocked');
	assert.equal(blockedHarness.writeRequests.length, 0);

	// 2. Public repo + draft: true + local path -> requires explicit acks; missing acks perform zero remote writes
	const publicHarness = makeSyntheticHarness({
		notes: {
			'notes/draft.md': '---\ntitle: Draft\ndraft: true\n---\n\nPath: /Users/alice/private/file.txt\n',
		},
		repoVisibilityResponse: {
			status: 200,
			body: { default_branch: 'main', private: false, visibility: 'public', permissions: { push: true } },
		},
	});
	const reviewState = await publicHarness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/draft.md'));
	assert.equal(reviewState.kind, 'review-ready');
	if (reviewState.kind === 'review-ready') {
		assert.equal(reviewState.review.repositoryVisibility, 'public');
		assert.equal(reviewState.review.safetyScan.reviewFindings.length, 2);
	}
	const summary = await publicHarness.coordinator.requestConfirmation();
	assert.equal(summary.owner, 'octocat');
	assert.equal(summary.repo, 'synthetic-blog');
	assert.equal(summary.targetBranch, 'main');
	assert.equal(summary.repositoryVisibility, 'public');
	assert.equal(summary.safetyReviewFindings.length, 2);

	// Missing acks -> refused with zero remote writes
	const missingAckState = await publicHarness.coordinator.executeConfirmedPublish(
		summary.session.sessionId,
		'Publish draft',
		'Publish draft',
		false,
		[],
	);
	assert.equal(missingAckState.kind, 'error');
	assert.equal(publicHarness.writeRequests.length, 0);

	// Cancellation -> zero remote writes
	await publicHarness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/draft.md'));
	await publicHarness.coordinator.requestConfirmation();
	publicHarness.coordinator.cancelConfirmation();
	assert.equal(publicHarness.writeRequests.length, 0);

	// Content change after confirmation -> stale, zero remote writes
	const summary2 = await publicHarness.coordinator.requestConfirmation();
	publicHarness.notes.set('notes/draft.md', '---\ntitle: Draft\ndraft: true\n---\n\nEdited after confirmation!\n');
	const staleContent = await publicHarness.coordinator.executeConfirmedPublish(
		summary2.session.sessionId,
		'Publish draft',
		'Publish draft',
		false,
		summary2.safetyReviewFindings.map((f) => f.id),
	);
	assert.equal(staleContent.kind, 'stale');
	assert.equal(publicHarness.writeRequests.length, 0);

	// Visibility flip (private -> public) after confirmation -> stale, zero remote writes
	publicHarness.setRepoVisibility({
		status: 200,
		body: { default_branch: 'main', private: true, visibility: 'private', permissions: { push: true } },
	});
	await publicHarness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/draft.md'));
	const summary3 = await publicHarness.coordinator.requestConfirmation();
	assert.equal(summary3.repositoryVisibility, 'private');
	publicHarness.setRepoVisibility({
		status: 200,
		body: { default_branch: 'main', private: false, visibility: 'public', permissions: { push: true } },
	});
	const staleVis = await publicHarness.coordinator.executeConfirmedPublish(
		summary3.session.sessionId,
		'Publish draft',
		'Publish draft',
		false,
		summary3.safetyReviewFindings.map((f) => f.id),
	);
	assert.equal(staleVis.kind, 'stale');
	assert.equal(publicHarness.writeRequests.length, 0);

	// Destination change (branch changed) after confirmation -> stale, zero remote writes
	await publicHarness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/draft.md'));
	const summary4 = await publicHarness.coordinator.requestConfirmation();
	publicHarness.setProfile({
		...makeTestProfile('default', 'octocat/synthetic-blog'),
		publishMode: 'pr',
		targetBranch: 'develop',
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('public/images/blog'),
	});
	const staleDest = await publicHarness.coordinator.executeConfirmedPublish(
		summary4.session.sessionId,
		'Publish draft',
		'Publish draft',
		false,
		summary4.safetyReviewFindings.map((f) => f.id),
	);
	assert.equal(staleDest.kind, 'stale');
	assert.equal(publicHarness.writeRequests.length, 0);

	// Unknown visibility (HTTP 500 on /repos/...) -> explicitly 'unavailable', never 'private', succeeds with explicit acks
	const unknownHarness = makeSyntheticHarness({
		notes: {
			'notes/draft.md': '---\ntitle: Draft\ndraft: true\n---\n\nSafe body.\n',
		},
		repoVisibilityResponse: { status: 500, body: { message: 'Internal Server Error' } },
	});
	await unknownHarness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/draft.md'));
	const unknownSummary = await unknownHarness.coordinator.requestConfirmation();
	assert.equal(unknownSummary.repositoryVisibility, 'unavailable');
	const okUnknown = await unknownHarness.coordinator.executeConfirmedPublish(
		unknownSummary.session.sessionId,
		'Publish draft',
		'Publish draft',
		false,
		unknownSummary.safetyReviewFindings.map((f) => f.id),
	);
	assert.equal(okUnknown.kind, 'completed');
});

test('BAP-115 existing PR update and retry after uncertain remote response use the same validation path without silent retries', async () => {
	const harness = makeSyntheticHarness({
		notes: {
			'notes/update.md': '---\ntitle: Update PR\nprivate: true\n---\n\nBody for existing PR.\n',
		},
		existingOpenPr: {
			prNumber: 77,
			prBranch: 'baukasten/update',
			prHeadSha: PR_HEAD_COMMIT,
		},
		failOnCreateCommit: true,
	});

	// Seed an existing open PR record in the local index
	const previousPrBlobSha = await gitBlobSha1Text('---\ntitle: Previous\n---\n\nOld body.\n');
	await harness.indexService.upsertRecord({
		localPath: asPosixRelativePath('notes/update.md'),
		profileId: 'default',
		targetRepo: 'octocat/synthetic-blog',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/update.md'),
		lastMergedBlobSha: null,
		lastSubmittedBlobSha: previousPrBlobSha,
		lastCommitSha: PR_HEAD_COMMIT,
		lastPrNumber: 77,
		prBranch: 'baukasten/update',
		prHeadSha: PR_HEAD_COMMIT,
		updatedAt: asIsoUtcTimestamp('2026-12-29T11:00:00.000Z'),
		lastVerifiedLive: null,
		history: [],
	});

	const prep = await harness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/update.md'));
	assert.equal(prep.kind, 'review-ready', prep.kind === 'error' ? prep.summary : prep.kind);
	const summary = await harness.coordinator.requestConfirmation();
	assert.equal(summary.actionLabel, 'Update pull request');
	assert.equal(summary.existingPrNumber, 77);
	assert.equal(summary.safetyReviewFindings.length, 1);

	// Simulated incomplete remote response -> enters reconciliation-required (no silent retry!)
	const uncertain = await harness.coordinator.executeConfirmedPublish(
		summary.session.sessionId,
		'Update PR',
		'Update PR',
		false,
		summary.safetyReviewFindings.map((f) => f.id),
	);
	assert.equal(uncertain.kind, 'reconciliation-required', uncertain.kind === 'error' ? uncertain.summary : uncertain.kind);

	// Re-preparing while reconciliation is required must NOT silently retry or write remotely
	const writesBeforeRetry = harness.writeRequests.length;
	const blockedRetry = await harness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/update.md'));
	assert.equal(blockedRetry.kind, 'reconciliation-required');
	assert.equal(harness.writeRequests.length, writesBeforeRetry);

	// After confirming did not land, fresh prepare + safety review + confirmation succeeds
	await harness.coordinator.manualConfirmNotLanded();
	harness.setFailOnCreateCommit(false);
	await harness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/update.md'));
	const freshSummary = await harness.coordinator.requestConfirmation();
	const completed = await harness.coordinator.executeConfirmedPublish(
		freshSummary.session.sessionId,
		'Update PR after reconcile',
		'Update PR',
		false,
		freshSummary.safetyReviewFindings.map((f) => f.id),
	);
	assert.equal(completed.kind, 'completed');
});

test('BAP-115 batch publication isolates affected files, blocks credentialed notes, and enforces zero remote writes on rejection', async () => {
	const harness = makeSyntheticHarness({
		notes: {
			'notes/clean.md': '---\ntitle: Clean Note\n---\n\nCompletely clean content.\n',
			'notes/flagged.md': '---\ntitle: Flagged Note\ndraft: true\n---\n\nContact ops@acme-corp.io for access.\n',
			'notes/blocked.md': '---\ntitle: Blocked Note\n---\n\nLeaked AWS key: AKIA9Q8W7E6R5T4Y3U2I\n',
		},
		repoVisibilityResponse: {
			status: 200,
			body: { default_branch: 'main', private: false, visibility: 'public', permissions: { push: true } },
		},
	});

	const prep = await harness.coordinator.prepareBatch([
		asPosixRelativePath('notes/clean.md'),
		asPosixRelativePath('notes/flagged.md'),
		asPosixRelativePath('notes/blocked.md'),
	]);
	assert.equal(prep.kind, 'review-ready');
	if (prep.kind !== 'review-ready') return;

	assert.equal(prep.review.repositoryVisibility, 'public');
	const cleanNote = prep.review.notes.find((n) => n.localPath === 'notes/clean.md');
	const flaggedNote = prep.review.notes.find((n) => n.localPath === 'notes/flagged.md');
	const blockedNote = prep.review.notes.find((n) => n.localPath === 'notes/blocked.md');
	assert.equal(cleanNote?.classification, 'ready');
	assert.equal(cleanNote?.safetyReviewFindings.length, 0);
	assert.equal(flaggedNote?.classification, 'ready');
	assert.equal(flaggedNote?.safetyReviewFindings.length, 2);
	assert.equal(blockedNote?.classification, 'blocked');

	const confirm = await harness.coordinator.requestBatchConfirmation([]);
	assert.equal(confirm.repositoryVisibility, 'public');
	// Only the affected file appears in safetyReviewFindings (unaffected clean.md is not listed!)
	assert.equal(confirm.safetyReviewFindings.length, 2);
	assert.equal(confirm.safetyReviewFindings.every((f) => f.filePath.includes('flagged')), true);

	// Missing acks -> refused with zero remote writes
	const refused = await harness.coordinator.executeConfirmedBatchPublish(confirm.session.sessionId, {
		commitMessage: 'Batch publish',
		prTitle: 'Batch publish',
		acknowledgedConflictPaths: [],
		acknowledgedSafetyFindingIds: [],
	});
	assert.equal(refused.kind, 'error');
	assert.equal(harness.writeRequests.length, 0);

	// Re-prepare & confirm with exact acks -> succeeds
	await harness.coordinator.prepareBatch([
		asPosixRelativePath('notes/clean.md'),
		asPosixRelativePath('notes/flagged.md'),
		asPosixRelativePath('notes/blocked.md'),
	]);
	const confirm2 = await harness.coordinator.requestBatchConfirmation([]);
	const ok = await harness.coordinator.executeConfirmedBatchPublish(confirm2.session.sessionId, {
		commitMessage: 'Batch publish',
		prTitle: 'Batch publish',
		acknowledgedConflictPaths: [],
		acknowledgedSafetyFindingIds: confirm2.safetyReviewFindings.map((f) => f.id),
	});
	assert.equal(ok.kind, 'completed');
});

test('BAP-115 GitHubProvider defense-in-depth blocks direct publish/publishBatch calls with secrets or unacknowledged warnings with zero HTTP requests', async () => {
	const harness = makeSyntheticHarness();
	const profile = makeTestProfile('default', 'octocat/synthetic-blog');
	const secretMd = '---\ntitle: Secret\n---\n\nAKIA9Q8W7E6R5T4Y3U2I\n';
	const mdSha = await sha256Text(secretMd);
	const mdBlob = await gitBlobSha1Text(secretMd);
	const session = harness.confirmationRegistry.issue({
		profileId: profile.profileId,
		destination: {
			owner: 'octocat',
			repo: 'synthetic-blog',
			targetBranch: profile.targetBranch,
			publishMode: profile.publishMode,
			contentDir: profile.contentDir,
			assetsDir: profile.assetsDir,
			repositoryVisibility: 'private',
		},
		snapshotHash: mdSha,
		artifactPins: [{
			repoPath: asPosixRelativePath('src/content/blog/secret.md'),
			contentSha256: mdSha,
			gitBlobSha1: mdBlob,
		}],
		issuedAt: harness.clock.nowIso(),
		expiresAt: asIsoUtcTimestamp(new Date(harness.clock.nowMs() + 60_000).toISOString()),
	});

	const singleRes = await harness.gitProvider.publish({
		profile,
		localVaultPath: asPosixRelativePath('notes/secret.md'),
		remotePath: asPosixRelativePath('src/content/blog/secret.md'),
		markdownContent: secretMd,
		markdownSha256: mdSha,
		markdownBlobSha1: mdBlob,
		assets: [],
		baseCommitSha: BASE_COMMIT,
		expectedRemoteBlobSha: null,
		forceOverwriteConflict: false,
		commitMessage: 'Direct bypass attempt',
		intentId: 'bypass-1',
		snapshotHash: mdSha,
		confirmationSessionId: session.sessionId,
		repositoryVisibility: 'private',
	}, TEST_PAT);
	assert.equal(singleRes.status, 'failed');
	assert.equal(harness.allRequests.length, 0);

	// Batch defense-in-depth with unacknowledged review-required warning -> zero HTTP requests
	const draftMd = '---\ntitle: Draft\ndraft: true\n---\n\nBody.\n';
	const draftSha = await sha256Text(draftMd);
	const draftBlob = await gitBlobSha1Text(draftMd);
	const batchScan = scanOutboundPublicationBatch([{
		filePath: asPosixRelativePath('src/content/blog/draft.md'),
		remotePath: asPosixRelativePath('src/content/blog/draft.md'),
		markdownContent: draftMd,
	}]);
	assert.equal(batchScan.reviewFindings.length, 1);

	const batchRes = await harness.gitProvider.publishBatch({
		profile,
		notes: [{
			localVaultPath: asPosixRelativePath('notes/draft.md'),
			remotePath: asPosixRelativePath('src/content/blog/draft.md'),
			markdownContent: draftMd,
			markdownSha256: draftSha,
			markdownBlobSha1: draftBlob,
			snapshotHash: draftSha,
			expectedRemoteBlobSha: null,
			forceOverwriteConflict: false,
		}],
		assets: [],
		baseCommitSha: BASE_COMMIT,
		commitMessage: 'Batch bypass attempt',
		intentId: 'bypass-batch-1',
		batchSnapshotHash: draftSha,
		confirmationSessionId: session.sessionId,
		repositoryVisibility: 'private',
		safetyReviewHash: batchScan.safetyReviewHash,
		acknowledgedSafetyFindingIds: [],
	}, TEST_PAT);
	assert.equal(batchRes.kind, 'failed');
	assert.equal(harness.allRequests.length, 0);
});

test('BAP-115 P2 hardening: multi-assignment line, NFKC/generic PyPI commit text, and >150 findings truncation flag', () => {
	// P2 #6: second real password assignment after placeholder on the same line must be caught
	const multiAssign = scanOutboundPublicationContent({
		filePath: asPosixRelativePath('src/content/blog/multi.md'),
		remotePath: asPosixRelativePath('src/content/blog/multi.md'),
		markdownContent: 'password = "changeme"; db_password = "RealProdSecret99!"\n',
	});
	assert.equal(multiAssign.reviewFindings.some((f) => f.category === 'REVIEW_PASSWORD_ASSIGNMENT'), true);
	assert.equal(JSON.stringify(multiAssign).includes('RealProdSecret99!'), false);

	// P2 #4: NFKC fullwidth token and generic 50+ mixed-class PyPI token rejected in commit text
	const fullwidthAws = 'ＡＫＩＡ９Ｑ８Ｗ７Ｅ６Ｒ５Ｔ４Ｙ３Ｕ２Ｉ';
	assert.equal(validateBatchCommitText({ commitMessage: `Publish ${fullwidthAws}` }).ok, false);
	const genericPypi = `pypi-${'aB3dE5fG7h'.repeat(6)}`;
	assert.equal(validateBatchCommitText({ commitMessage: `Publish ${genericPypi}` }).ok, false);
	// Lowercase-only hyphenated slug with pypi- prefix must NOT false-positive in commit text
	assert.equal(validateBatchCommitText({ commitMessage: 'Publish pypi-packaging-and-distribution-best-practices-guide-for-beginners' }).ok, true);

	// P2 #5: >150 reviewable findings sets truncated=true without evicting blocking findings
	const manyEmails = Array.from({ length: 160 }, (_, idx) => `Contact person${idx}@corp-example.io`).join('\n');
	const withTrailingSecret = `${manyEmails}\nAKIA9Q8W7E6R5T4Y3U2I\n`;
	const truncRes = scanOutboundPublicationContent({
		filePath: asPosixRelativePath('src/content/blog/many.md'),
		remotePath: asPosixRelativePath('src/content/blog/many.md'),
		markdownContent: withTrailingSecret,
	});
	assert.equal(truncRes.truncated, true);
	assert.equal(truncRes.blockingFindings.length, 1);
	assert.equal(truncRes.blockingFindings[0]?.category, 'CREDENTIAL_AWS_ACCESS_KEY');
});

test('BAP-115 synthetic private-Blog repository compatibility (PR-only, notes/assets paths, strict frontmatter, untouched editorial overlay)', async () => {
	const cleanBlogArticle = [
		'---',
		'title: "Synthetic Private Blog Article"',
		'description: "Verifies PR-only compatibility with private Astro notes layout."',
		'language: "en"',
		'date: "2026-12-30"',
		'category: "engineering"',
		'contentType: "note"',
		'draft: false',
		'---',
		'',
		'Standard technical note with `Authorization: Bearer placeholder-jwt` example.',
		'',
	].join('\n');

	const harness = makeSyntheticHarness({
		notes: {
			'notes/synthetic-blog-entry.md': cleanBlogArticle,
		},
		profileOverrides: {
			targetRepo: 'synthetic-owner/private-blog-fixture',
			targetBranch: 'main',
			publishMode: 'pr',
			contentDir: asPosixRelativePath('src/content/notes'),
			assetsDir: asPosixRelativePath('astro-public/notes-assets'),
		},
		repoVisibilityResponse: {
			status: 200,
			body: { default_branch: 'main', private: true, visibility: 'private', permissions: { push: true } },
		},
	});

	const prep = await harness.coordinator.prepareCurrentNote(asPosixRelativePath('notes/synthetic-blog-entry.md'));
	assert.equal(prep.kind, 'review-ready');
	if (prep.kind !== 'review-ready') return;
	assert.equal(prep.review.repositoryVisibility, 'private');
	assert.equal(prep.review.safetyScan.blockingFindings.length, 0);
	assert.equal(prep.review.safetyScan.reviewFindings.length, 0);
	// No unexpected frontmatter keys injected (compatible with additionalProperties: false contract)
	assert.deepEqual(Object.keys(prep.review.processedContent.frontmatter).sort(), [
		'category',
		'contentType',
		'date',
		'description',
		'draft',
		'language',
		'title',
	]);

	const summary = await harness.coordinator.requestConfirmation();
	assert.equal(summary.publishMode, 'pr');
	assert.equal(summary.repositoryVisibility, 'private');
	assert.equal(summary.remoteNotePath, 'src/content/notes/synthetic-blog-entry.md');
	// Editorial overlay path is never touched
	assert.equal(summary.filesToWrite.some((f) => f.includes('blog-editorial-overrides.json')), false);
	assert.equal(summary.filesToDelete.length, 0);

	const completed = await harness.coordinator.executeConfirmedPublish(
		summary.session.sessionId,
		'Publish synthetic blog entry',
		'Publish synthetic blog entry',
		false,
		[],
	);
	assert.equal(completed.kind, 'completed');
	// Verify zero direct pushes to main: ref write targeted only a baukasten/* PR branch
	const refWrites = harness.writeRequests.filter((r) => r.url.includes('/git/refs'));
	assert.equal(refWrites.length >= 1, true);
	assert.equal(refWrites.every((r) => !String(r.body ?? '').includes('refs/heads/main')), true);
});
