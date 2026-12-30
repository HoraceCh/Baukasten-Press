import {
	isContentSha256,
	isGitBlobSha1,
	isIsoUtcTimestamp,
	isPosixRelativePath,
	sha256TextSync,
	type ContentSha256,
	type GitBlobSha1,
	type IsoUtcTimestamp,
	type PosixRelativePath,
} from '../domain/v422-types';

export const GITHUB_PAT_SECRET_ID = 'baukasten-press-github-pat' as const;
export const GITHUB_PAT_SCOPED_SECRET_PREFIX = 'baukasten-press-pat-' as const;
export const MAX_OBSIDIAN_SECRET_ID_LENGTH = 64 as const;
export const MAX_BATCH_NOTES = 20 as const;
export const MAX_BATCH_TOTAL_FILES = 60 as const;
export const MAX_BATCH_ASSET_READS = 80 as const;
export const MAX_BATCH_NOTE_BYTES = 1 * 1024 * 1024;
export const MAX_BATCH_TOTAL_MARKDOWN_BYTES = 5 * 1024 * 1024;
export const MAX_BATCH_TOTAL_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_BATCH_TOTAL_MEDIA_BYTES = 50 * 1024 * 1024;
export const MAX_BATCH_ROTATED_IMAGES = 5 as const;
export const MAX_COMMIT_MESSAGE_LENGTH = 2_000 as const;
export const MAX_PR_TITLE_LENGTH = 256 as const;
export const MAX_PR_BODY_LENGTH = 16_384 as const;
const HASHED_SECRET_SUFFIX_HEX_LENGTH = 42;

const STATIC_CONFIG_DIR_FALLBACK = `.${'obsidian'}`;
const MAX_DEEP_OBJECT_DEPTH = 64;
const MAX_ERROR_SUMMARY_LENGTH = 500;
const UNEXPECTED_FAILURE_SUMMARY = 'Unexpected operation failure';
const FORBIDDEN_OAUTH_SCOPES: ReadonlySet<string> = new Set([
	'workflow',
	'delete_repo',
	'site_admin',
]);
const GITHUB_REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PROFILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NEW_PROFILE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,42}[a-z0-9])?$/;
const PRINTABLE_ASCII_NO_SPACE_PATTERN = /^[\x21-\x7e]+$/;

export function hasControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) {
			return true;
		}
	}
	return false;
}

function replaceControlCharactersWithSpace(value: string): string {
	let out = '';
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) {
			out += ' ';
		} else {
			out += value[index] ?? '';
		}
	}
	return out;
}

function hasControlCharacterExceptLf(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code === 0x7f || (code <= 0x1f && code !== 0x0a)) {
			return true;
		}
	}
	return false;
}

function isBidiOrInvisibleCode(code: number): boolean {
	return (
		code === 0x061c
		|| (code >= 0x200b && code <= 0x200f)
		|| (code >= 0x202a && code <= 0x202e)
		|| (code >= 0x2066 && code <= 0x2069)
		|| code === 0xfeff
	);
}

export function hasBidiOrInvisibleChar(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f || isBidiOrInvisibleCode(code)) {
			return true;
		}
	}
	return false;
}

export function stripBidiAndControlChars(value: string): string {
	let out = '';
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (isBidiOrInvisibleCode(code)) {
			continue;
		}
		if (code <= 0x1f || code === 0x7f) {
			out += ' ';
		} else {
			out += value[index] ?? '';
		}
	}
	return out.replace(/\s+/g, ' ').trim();
}

const INVISIBLE_FORMAT_RE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

const COMMIT_TEXT_CREDENTIAL_PATTERNS: readonly RegExp[] = [
	/github_pat_[A-Za-z0-9_]+/,
	/gh[pousr]_[A-Za-z0-9_]+/,
	/-----BEGIN (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----/,
	/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/,
	/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/,
	/(?<![A-Za-z0-9])(?:sk|rk)_live_[0-9A-Za-z_]{20,255}(?![A-Za-z0-9])/,
	/(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]{10,255}(?![A-Za-z0-9-])/,
	/(?<![A-Za-z0-9])sk-ant-(?:api|admin|oat|ort)[0-9]{0,2}-[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])/,
	/(?<![A-Za-z0-9])sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])/,
	/(?<![A-Za-z0-9])sk-[A-Za-z0-9]{16,32}T3BlbkFJ[A-Za-z0-9]{16,32}(?![A-Za-z0-9_-])/,
	/(?<![A-Za-z0-9])glpat-[A-Za-z0-9_.-]{20,255}(?![A-Za-z0-9_=-])/,
	/(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,255}(?![A-Za-z0-9])/,
	/(?<![A-Za-z0-9])pypi-AgE[A-Za-z0-9_-]{20,512}(?![A-Za-z0-9_-])/,
	/(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,255}(?![A-Za-z0-9])/,
	/\bAuthorization:/i,
	/\bBearer /i,
];

function hasSpoofedPublishIdTrailer(value: string): boolean {
	for (const line of value.split('\n')) {
		if (line.trim().toLowerCase().startsWith('baukasten-publish-id:')) {
			return true;
		}
	}
	return false;
}

const GENERIC_PYPI_COMMIT_PATTERN = /(?<![A-Za-z0-9])pypi-[A-Za-z0-9_-]{50,512}(?![A-Za-z0-9_-])/g;

function hasMixedCommitTokenClasses(body: string): boolean {
	let classes = 0;
	if (/[a-z]/.test(body)) classes += 1;
	if (/[A-Z]/.test(body)) classes += 1;
	if (/[0-9]/.test(body)) classes += 1;
	return classes >= 2;
}

function hasCredentialPatternSinglePass(text: string): boolean {
	if (COMMIT_TEXT_CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))) {
		return true;
	}
	GENERIC_PYPI_COMMIT_PATTERN.lastIndex = 0;
	let match: RegExpExecArray | null = GENERIC_PYPI_COMMIT_PATTERN.exec(text);
	while (match !== null) {
		if (hasMixedCommitTokenClasses(match[0].slice('pypi-'.length))) {
			return true;
		}
		match = GENERIC_PYPI_COMMIT_PATTERN.exec(text);
	}
	return false;
}

function hasCredentialPattern(value: string): boolean {
	const cleaned = value.replace(INVISIBLE_FORMAT_RE, '');
	if (hasCredentialPatternSinglePass(cleaned)) {
		return true;
	}
	const nfkc = cleaned.normalize('NFKC');
	if (nfkc !== cleaned && hasCredentialPatternSinglePass(nfkc)) {
		return true;
	}
	return false;
}

export function validateBatchCommitText(input: {
	readonly commitMessage: string;
	readonly prTitle?: string;
	readonly prBody?: string;
}): { readonly ok: true } | { readonly ok: false; readonly error: string } {
	if (typeof input.commitMessage !== 'string') {
		return { ok: false, error: 'Commit message must be a string.' };
	}
	if (hasControlCharacterExceptLf(input.commitMessage)) {
		return { ok: false, error: 'Commit message cannot contain control characters other than line feeds.' };
	}
	if (input.commitMessage.length > MAX_COMMIT_MESSAGE_LENGTH) {
		return { ok: false, error: `Commit message must be ${MAX_COMMIT_MESSAGE_LENGTH} characters or fewer.` };
	}
	if (input.commitMessage.trim().length === 0) {
		return { ok: false, error: 'Commit message cannot be empty.' };
	}
	if (hasSpoofedPublishIdTrailer(input.commitMessage)) {
		return { ok: false, error: 'Commit message cannot contain a Baukasten-Publish-Id trailer line.' };
	}
	if (hasCredentialPattern(input.commitMessage)) {
		return { ok: false, error: 'Commit message cannot contain credential tokens or authorization headers.' };
	}

	if (input.prTitle !== undefined) {
		if (typeof input.prTitle !== 'string') {
			return { ok: false, error: 'Pull request title must be a string.' };
		}
		if (hasControlCharacter(input.prTitle)) {
			return { ok: false, error: 'Pull request title cannot contain line breaks or control characters.' };
		}
		if (input.prTitle.length > MAX_PR_TITLE_LENGTH) {
			return { ok: false, error: `Pull request title must be ${MAX_PR_TITLE_LENGTH} characters or fewer.` };
		}
		if (input.prTitle.trim().length === 0) {
			return { ok: false, error: 'Pull request title cannot be empty.' };
		}
		if (hasSpoofedPublishIdTrailer(input.prTitle)) {
			return { ok: false, error: 'Pull request title cannot contain a Baukasten-Publish-Id trailer.' };
		}
		if (hasCredentialPattern(input.prTitle)) {
			return { ok: false, error: 'Pull request title cannot contain credential tokens or authorization headers.' };
		}
	}

	if (input.prBody !== undefined) {
		if (typeof input.prBody !== 'string') {
			return { ok: false, error: 'Pull request description must be a string.' };
		}
		if (hasControlCharacterExceptLf(input.prBody)) {
			return { ok: false, error: 'Pull request description cannot contain control characters other than line feeds.' };
		}
		if (input.prBody.length > MAX_PR_BODY_LENGTH) {
			return { ok: false, error: `Pull request description must be ${MAX_PR_BODY_LENGTH} characters or fewer.` };
		}
		if (hasSpoofedPublishIdTrailer(input.prBody)) {
			return { ok: false, error: 'Pull request description cannot contain a Baukasten-Publish-Id trailer line.' };
		}
		if (hasCredentialPattern(input.prBody)) {
			return { ok: false, error: 'Pull request description cannot contain credential tokens or authorization headers.' };
		}
	}

	return { ok: true };
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function isValidProfileId(value: unknown): value is string {
	return typeof value === 'string' && PROFILE_ID_PATTERN.test(value) && !value.includes('..');
}

export function isValidNewProfileId(value: unknown): value is string {
	return (
		typeof value === 'string'
		&& NEW_PROFILE_ID_PATTERN.test(value)
		&& !value.includes('--')
		&& !value.startsWith('x-')
		&& value !== GITHUB_PAT_SECRET_ID
	);
}

export function githubPatSecretIdForProfile(profileId: string): string {
	if (!isValidProfileId(profileId) || profileId.toLowerCase() === GITHUB_PAT_SECRET_ID) {
		throw new TypeError('Cannot derive GitHub PAT secret ID for an invalid or reserved profileId.');
	}
	if (
		NEW_PROFILE_ID_PATTERN.test(profileId)
		&& !profileId.includes('--')
		&& !profileId.startsWith('x-')
	) {
		return `${GITHUB_PAT_SCOPED_SECRET_PREFIX}${profileId}`;
	}
	return `${GITHUB_PAT_SCOPED_SECRET_PREFIX}x-${sha256TextSync(profileId).slice(0, HASHED_SECRET_SUFFIX_HEX_LENGTH)}`;
}

export function isValidGitHubRepoSlug(value: unknown): value is string {
	if (typeof value !== 'string' || !GITHUB_REPO_SLUG_PATTERN.test(value)) {
		return false;
	}
	const parts = value.split('/');
	const owner = parts[0];
	const repo = parts[1];
	if (!owner || !repo || parts.length !== 2) {
		return false;
	}
	if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
		return false;
	}
	return owner.length <= 100 && repo.length <= 100;
}

export function isValidGitBranchName(value: unknown): value is string {
	if (typeof value !== 'string' || value.length === 0 || value.length > 255) {
		return false;
	}
	if (hasControlCharacter(value) || /\s/.test(value)) {
		return false;
	}
	if (value.startsWith('-') || value.startsWith('/') || value.endsWith('/') || value.startsWith('.') || value.endsWith('.')) {
		return false;
	}
	if (value.includes('//') || value.includes('..') || value.includes('@{') || value.includes('\\')) {
		return false;
	}
	if (/[~^:?*[]/.test(value) || value.endsWith('.lock')) {
		return false;
	}
	return !value.split('/').some((segment) => segment.length === 0 || segment.startsWith('.') || segment.endsWith('.lock'));
}

export function safeVaultContentPath(vaultPath: unknown, vaultConfigDir: unknown): vaultPath is PosixRelativePath {
	if (!isPosixRelativePath(vaultConfigDir) || !isPosixRelativePath(vaultPath)) {
		return false;
	}
	if (/%(?:2e%2e|2f|5c)/i.test(vaultPath)) {
		return false;
	}

	const normalizedPath = vaultPath.normalize('NFC');
	const normalizedConfigDir = vaultConfigDir.normalize('NFC');
	const lowerPath = normalizedPath.toLowerCase();
	const lowerConfigDir = normalizedConfigDir.toLowerCase();
	const segments = normalizedPath.split('/');

	for (const segment of segments) {
		if (segment.toLowerCase() === STATIC_CONFIG_DIR_FALLBACK) {
			return false;
		}
	}

	if (lowerPath === lowerConfigDir || lowerPath.startsWith(`${lowerConfigDir}/`)) {
		return false;
	}

	if (!lowerConfigDir.includes('/')) {
		for (const segment of segments) {
			if (segment.toLowerCase() === lowerConfigDir) {
				return false;
			}
		}
	}

	return true;
}

export function safeRepoTargetPath(
	repoPath: unknown,
	options?: { readonly allowEmptyRoot?: boolean },
): boolean {
	if (repoPath === '') {
		return options?.allowEmptyRoot === true;
	}
	if (!isPosixRelativePath(repoPath)) {
		return false;
	}
	if (/%(?:2e%2e|2f|5c)/i.test(repoPath)) {
		return false;
	}
	if (repoPath !== repoPath.normalize('NFC')) {
		return false;
	}
	for (const segment of repoPath.split('/')) {
		const lower = segment.toLowerCase();
		if (lower === '.git' || lower === '.github') {
			return false;
		}
	}
	return true;
}

export function isSafeBatchRepoTargetPath(value: unknown): value is PosixRelativePath {
	if (typeof value !== 'string' || !safeRepoTargetPath(value)) {
		return false;
	}
	return !value.split('/').some((segment) => segment.startsWith('.'));
}

const UNSAFE_PATH_SEGMENTS: ReadonlySet<string> = new Set([
	'__proto__',
	'constructor',
	'prototype',
]);

export function isSafeDeletableMarkdownPath(candidate: unknown, contentDir: unknown): candidate is PosixRelativePath {
	if (typeof candidate !== 'string' || candidate.length === 0 || candidate !== candidate.normalize('NFC')) {
		return false;
	}
	if (hasBidiOrInvisibleChar(candidate)) {
		return false;
	}
	if (!isPosixRelativePath(candidate)) {
		return false;
	}
	if (/(?:%2e|%2f|%5c)/i.test(candidate)) {
		return false;
	}
	if (!safeRepoTargetPath(candidate) || !isSafeBatchRepoTargetPath(candidate)) {
		return false;
	}
	if (UNSAFE_PATH_SEGMENTS.has(candidate)) {
		return false;
	}
	const segments = candidate.split('/');
	for (const segment of segments) {
		if (UNSAFE_PATH_SEGMENTS.has(segment) || segment.endsWith('.') || segment.endsWith(' ')) {
			return false;
		}
	}
	const base = segments[segments.length - 1] ?? '';
	const dotIndex = base.lastIndexOf('.');
	if (dotIndex <= 0 || base.slice(dotIndex).toLowerCase() !== '.md') {
		return false;
	}
	if (
		typeof contentDir !== 'string'
		|| contentDir.length === 0
		|| hasBidiOrInvisibleChar(contentDir)
		|| !safeRepoTargetPath(contentDir)
	) {
		return false;
	}
	const prefix = `${contentDir}/`;
	return candidate.startsWith(prefix) && candidate.length > prefix.length;
}

export function detectBatchPathCollisions(paths: readonly PosixRelativePath[]): string | null {
	const exactSeen = new Set<string>();
	const lowerSeen = new Map<string, string>();
	const fileLowerSet = new Set<string>();
	const dirPrefixLowerSet = new Set<string>();

	for (const p of paths) {
		if (exactSeen.has(p)) {
			return `Duplicate target path "${p}" in batch payload.`;
		}
		exactSeen.add(p);
		const lower = p.normalize('NFC').toLowerCase();
		const existingCanonical = lowerSeen.get(lower);
		if (existingCanonical !== undefined) {
			return `Case-insensitive target path collision between "${existingCanonical}" and "${p}".`;
		}
		lowerSeen.set(lower, p);
		fileLowerSet.add(lower);

		const segments = lower.split('/');
		for (let index = 1; index < segments.length; index += 1) {
			dirPrefixLowerSet.add(segments.slice(0, index).join('/'));
		}
	}

	for (const fileLower of fileLowerSet) {
		if (dirPrefixLowerSet.has(fileLower)) {
			const canonical = lowerSeen.get(fileLower) ?? fileLower;
			return `Target path "${canonical}" collides with a directory prefix of another file in the batch.`;
		}
	}

	return null;
}

export function hasUnsafeKeysDeep(
	value: unknown,
	options?: { readonly allowValidDate?: boolean },
): boolean {
	const ancestors = new WeakSet<object>();
	const safeSubtreeHeight = new WeakMap<object, number>();
	const allowValidDate = options?.allowValidDate === true;

	const inspect = (node: unknown, depth: number): { readonly unsafe: boolean; readonly height: number } => {
		if (depth > MAX_DEEP_OBJECT_DEPTH) {
			return { unsafe: true, height: 0 };
		}
		if (
			node === null
			|| node === undefined
			|| typeof node === 'boolean'
			|| typeof node === 'number'
			|| typeof node === 'string'
		) {
			return { unsafe: false, height: 0 };
		}
		if (typeof node !== 'object') {
			return { unsafe: true, height: 0 };
		}

		if (ancestors.has(node)) {
			return { unsafe: true, height: 0 };
		}

		const cachedHeight = safeSubtreeHeight.get(node);
		if (cachedHeight !== undefined) {
			return {
				unsafe: depth + cachedHeight > MAX_DEEP_OBJECT_DEPTH,
				height: cachedHeight,
			};
		}

		if (allowValidDate && node instanceof Date) {
			if (
				Object.getPrototypeOf(node) !== Date.prototype
				|| !Number.isFinite(node.getTime())
				|| Reflect.ownKeys(node).length > 0
			) {
				return { unsafe: true, height: 0 };
			}
			safeSubtreeHeight.set(node, 0);
			return { unsafe: false, height: 0 };
		}

		const proto: unknown = Object.getPrototypeOf(node);
		if (Array.isArray(node)) {
			if (proto !== Array.prototype) {
				return { unsafe: true, height: 0 };
			}
		} else if (proto !== Object.prototype && proto !== null) {
			return { unsafe: true, height: 0 };
		}

		ancestors.add(node);
		let maxChildHeight = 0;

		try {
			for (const key of Reflect.ownKeys(node)) {
				if (typeof key === 'symbol') {
					return { unsafe: true, height: 0 };
				}
				if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
					return { unsafe: true, height: 0 };
				}
				const descriptor = Object.getOwnPropertyDescriptor(node, key);
				if (!descriptor || descriptor.get !== undefined || descriptor.set !== undefined) {
					return { unsafe: true, height: 0 };
				}
				const child = inspect(descriptor.value, depth + 1);
				if (child.unsafe) {
					return { unsafe: true, height: 0 };
				}
				const nextHeight = child.height + 1;
				if (nextHeight > maxChildHeight) {
					maxChildHeight = nextHeight;
				}
			}
		} finally {
			ancestors.delete(node);
		}

		safeSubtreeHeight.set(node, maxChildHeight);
		return { unsafe: false, height: maxChildHeight };
	};

	return inspect(value, 0).unsafe;
}

export function sanitizeErrorSummary(raw: unknown): string {
	const base = typeof raw === 'string'
		? raw
		: raw instanceof Error
			? raw.message
			: UNEXPECTED_FAILURE_SUMMARY;

	let sanitized = base.replace(INVISIBLE_FORMAT_RE, '');
	sanitized = sanitized.replace(/\r?\n\s*at\s+[\s\S]*$/, '');
	sanitized = sanitized.replace(
		/\s+at\s+(?:(?:(?:async|new)\s+)?[^\s()]+\s+\([^)]+:\d+:\d+\)|\([^)]+:\d+:\d+\)|[^\s()]+:\d+:\d+)/g,
		' ',
	);
	sanitized = sanitized.replace(/\bstack\s*trace\b/gi, ' ');
	sanitized = sanitized.replace(
		/-----BEGIN (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----|$)/g,
		'[REDACTED_PRIVATE_KEY]',
	);
	sanitized = sanitized.replace(/github_pat_[A-Za-z0-9_]+/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16,}/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])(?:sk|rk)_live_[0-9A-Za-z_]+/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]+/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])sk-ant-(?:api|admin|oat|ort)[0-9]{0,2}-[A-Za-z0-9_-]+/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]+/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9]{16,32}T3BlbkFJ[A-Za-z0-9]+/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])glpat-[A-Za-z0-9_.-]+/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])npm_[A-Za-z0-9]{20,}/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])pypi-(?:AgE[A-Za-z0-9_-]+|[A-Za-z0-9_-]{32,})/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/(?<![A-Za-z0-9])hf_[A-Za-z0-9]{20,}/g, '[REDACTED_TOKEN]');
	sanitized = sanitized.replace(/https?:\/\/[^/\s:@]+(?::[^/\s@]*)?@/gi, 'https://[REDACTED]@');
	sanitized = sanitized.replace(/\b(?:Set-)?Cookie\s*:\s*[^\r\n]+/gi, 'Cookie: [REDACTED]');
	sanitized = sanitized.replace(/\bbp_nonce=[^&\s#;]+/gi, 'bp_nonce=[REDACTED]');
	sanitized = sanitized.replace(/\bAuthorization\s*[:=]\s*[^\s,;]+(?:\s+[^\s,;]+)?/gi, 'Authorization: [REDACTED]');
	sanitized = sanitized.replace(/\b(?:Bearer|Basic|token)\s+\S+/gi, '[REDACTED_AUTH]');
	sanitized = sanitized.replace(
		/(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,40}(?:access_token|refresh_token|token|password|passwd|secret_key|api_secret|client_secret|private_key|secret|api_key|apikey|x-api-key|pat)\s*[:=：＝]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,\]]+)/gi,
		'[REDACTED_CREDENTIAL]',
	);
	sanitized = replaceControlCharactersWithSpace(sanitized);
	sanitized = sanitized.replace(/\s+/g, ' ').trim();

	if (sanitized.length === 0) {
		return UNEXPECTED_FAILURE_SUMMARY;
	}
	if (sanitized.length <= MAX_ERROR_SUMMARY_LENGTH) {
		return sanitized;
	}
	return `${sanitized.slice(0, MAX_ERROR_SUMMARY_LENGTH - 3).trimEnd()}...`;
}

export type GitHubPatValidationResult =
	| { readonly ok: true; readonly token: string; readonly isFineGrained: boolean }
	| { readonly ok: false; readonly error: string };

export function validateGitHubPatInput(raw: unknown): GitHubPatValidationResult {
	if (typeof raw !== 'string') {
		return { ok: false, error: 'GitHub token must be a string.' };
	}
	if (hasControlCharacter(raw)) {
		return { ok: false, error: 'GitHub token cannot contain control characters or line breaks.' };
	}
	const token = raw.trim();
	if (token.length === 0) {
		return { ok: false, error: 'GitHub token cannot be empty.' };
	}
	if (/^bearer(?:\s|$)/i.test(token)) {
		return { ok: false, error: 'Enter the raw token without a Bearer prefix.' };
	}
	if (!PRINTABLE_ASCII_NO_SPACE_PATTERN.test(token)) {
		return { ok: false, error: 'GitHub token must contain only printable ASCII characters without whitespace.' };
	}
	return {
		ok: true,
		token,
		isFineGrained: token.startsWith('github_pat_'),
	};
}

export function hasForbiddenOAuthScopes(headerValue: string | null | undefined): readonly string[] {
	if (typeof headerValue !== 'string' || headerValue.trim().length === 0) {
		return [];
	}
	const flagged: string[] = [];
	const seen = new Set<string>();
	for (const part of headerValue.split(',')) {
		const scope = part.trim().toLowerCase();
		if (scope.length === 0) {
			continue;
		}
		if (FORBIDDEN_OAUTH_SCOPES.has(scope)) {
			if (!seen.has(scope)) {
				seen.add(scope);
				flagged.push(scope);
			}
		} else if (scope.startsWith('admin:') && !seen.has('admin:*')) {
			// Normalize admin:* matches so attacker-controlled suffixes are never reflected.
			seen.add('admin:*');
			flagged.push('admin:*');
		}
	}
	return flagged;
}

export function isSafeHttpsUrl(raw: unknown, requiredHost?: string): boolean {
	if (
		typeof raw !== 'string'
		|| raw.length === 0
		|| raw.trim() !== raw
		|| /\s/.test(raw)
		|| hasControlCharacter(raw)
		|| raw.includes('\\')
		|| /^https:\/\/[^/?#]*@/i.test(raw)
	) {
		return false;
	}
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'https:' || parsed.hostname.length === 0) {
			return false;
		}
		if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
			return false;
		}
		if (
			requiredHost !== undefined
			&& parsed.hostname.toLowerCase() !== requiredHost.toLowerCase()
		) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

export interface PublishConfirmationArtifactPin {
	readonly repoPath: PosixRelativePath;
	readonly contentSha256: ContentSha256;
	readonly gitBlobSha1: GitBlobSha1;
}

export interface PublishConfirmationDeletePin {
	readonly repoPath: PosixRelativePath;
	readonly expectedBlobSha1: GitBlobSha1;
}

export interface PublishConfirmationDestination {
	readonly owner: string;
	readonly repo: string;
	readonly targetBranch: string;
	readonly publishMode: 'direct' | 'pr';
	readonly contentDir: PosixRelativePath;
	readonly assetsDir: PosixRelativePath;
	readonly repositoryVisibility?: 'public' | 'private' | 'internal' | 'unavailable';
}

export interface PublishConfirmationSession {
	readonly sessionId: string;
	readonly profileId: string;
	readonly destination: PublishConfirmationDestination;
	readonly snapshotHash: ContentSha256;
	readonly artifactPins: readonly PublishConfirmationArtifactPin[];
	readonly deletePins?: readonly PublishConfirmationDeletePin[];
	readonly safetyReviewHash?: ContentSha256;
	readonly issuedAt: IsoUtcTimestamp;
	readonly expiresAt: IsoUtcTimestamp;
	readonly consumed: boolean;
}

export interface IssueConfirmationSessionInput {
	readonly sessionId?: string;
	readonly profileId: string;
	readonly destination: PublishConfirmationDestination;
	readonly snapshotHash: ContentSha256;
	readonly artifactPins: readonly PublishConfirmationArtifactPin[];
	readonly deletePins?: readonly PublishConfirmationDeletePin[];
	readonly safetyReviewHash?: ContentSha256;
	readonly issuedAt: IsoUtcTimestamp;
	readonly expiresAt: IsoUtcTimestamp;
}

export interface PublishConfirmationVerifier {
	readonly now?: IsoUtcTimestamp;
	readonly profileId: string;
	readonly destination: PublishConfirmationDestination;
	readonly snapshotHash: ContentSha256;
	readonly artifactPins: readonly PublishConfirmationArtifactPin[];
	readonly deletePins?: readonly PublishConfirmationDeletePin[];
	readonly safetyReviewHash?: ContentSha256;
}

export type ConfirmationConsumeErrorCode =
	| 'not_found'
	| 'already_consumed'
	| 'expired'
	| 'invalid_verifier'
	| 'destination_mismatch'
	| 'snapshot_mismatch'
	| 'artifact_mismatch'
	| 'delete_mismatch'
	| 'safety_review_mismatch';

export type ConsumeConfirmationResult =
	| { readonly ok: true; readonly session: PublishConfirmationSession }
	| { readonly ok: false; readonly code: ConfirmationConsumeErrorCode; readonly reason: string };

interface StoredConfirmationSession {
	readonly sessionId: string;
	readonly profileId: string;
	readonly destination: PublishConfirmationDestination;
	readonly snapshotHash: ContentSha256;
	readonly artifactPins: readonly PublishConfirmationArtifactPin[];
	readonly deletePins: readonly PublishConfirmationDeletePin[];
	readonly safetyReviewHash: ContentSha256 | undefined;
	readonly issuedAt: IsoUtcTimestamp;
	readonly expiresAt: IsoUtcTimestamp;
	consumed: boolean;
}

function isValidRepositoryVisibilityValue(value: unknown): boolean {
	return (
		value === undefined
		|| value === 'public'
		|| value === 'private'
		|| value === 'internal'
		|| value === 'unavailable'
	);
}

function isValidDestination(destination: PublishConfirmationDestination): boolean {
	return (
		typeof destination.owner === 'string'
		&& destination.owner.length > 0
		&& !hasControlCharacter(destination.owner)
		&& typeof destination.repo === 'string'
		&& destination.repo.length > 0
		&& !hasControlCharacter(destination.repo)
		&& isValidGitHubRepoSlug(`${destination.owner}/${destination.repo}`)
		&& isValidGitBranchName(destination.targetBranch)
		&& (destination.publishMode === 'direct' || destination.publishMode === 'pr')
		&& isPosixRelativePath(destination.contentDir)
		&& safeRepoTargetPath(destination.contentDir)
		&& isPosixRelativePath(destination.assetsDir)
		&& safeRepoTargetPath(destination.assetsDir)
		&& isValidRepositoryVisibilityValue(destination.repositoryVisibility)
	);
}

function cloneDestination(destination: PublishConfirmationDestination): PublishConfirmationDestination {
	return {
		owner: destination.owner,
		repo: destination.repo,
		targetBranch: destination.targetBranch,
		publishMode: destination.publishMode,
		contentDir: destination.contentDir,
		assetsDir: destination.assetsDir,
		...(destination.repositoryVisibility !== undefined
			? { repositoryVisibility: destination.repositoryVisibility }
			: {}),
	};
}

function normalizeArtifactPins(pins: readonly PublishConfirmationArtifactPin[]): readonly PublishConfirmationArtifactPin[] | null {
	const rawPins: unknown = pins;
	if (!Array.isArray(rawPins) || pins.length === 0 || pins.length > MAX_BATCH_TOTAL_FILES) {
		return null;
	}
	const seenPaths = new Set<string>();
	const seenLowerPaths = new Set<string>();
	const copied: PublishConfirmationArtifactPin[] = [];
	for (const pin of pins) {
		const rawPin: unknown = pin;
		if (
			!isPlainRecord(rawPin)
			|| !isPosixRelativePath(pin.repoPath)
			|| !safeRepoTargetPath(pin.repoPath)
			|| !isContentSha256(pin.contentSha256)
			|| !isGitBlobSha1(pin.gitBlobSha1)
			|| seenPaths.has(pin.repoPath)
		) {
			return null;
		}
		const lowerPath = pin.repoPath.normalize('NFC').toLowerCase();
		if (seenLowerPaths.has(lowerPath)) {
			return null;
		}
		seenPaths.add(pin.repoPath);
		seenLowerPaths.add(lowerPath);
		copied.push({
			repoPath: pin.repoPath,
			contentSha256: pin.contentSha256,
			gitBlobSha1: pin.gitBlobSha1,
		});
	}
	copied.sort((left, right) => (left.repoPath < right.repoPath ? -1 : left.repoPath > right.repoPath ? 1 : 0));
	return copied;
}

function destinationsEqual(left: PublishConfirmationDestination, right: PublishConfirmationDestination): boolean {
	return (
		left.owner === right.owner
		&& left.repo === right.repo
		&& left.targetBranch === right.targetBranch
		&& left.publishMode === right.publishMode
		&& left.contentDir === right.contentDir
		&& left.assetsDir === right.assetsDir
		&& left.repositoryVisibility === right.repositoryVisibility
	);
}

function artifactPinsEqual(
	expected: readonly PublishConfirmationArtifactPin[],
	actual: readonly PublishConfirmationArtifactPin[],
): boolean {
	if (expected.length !== actual.length) {
		return false;
	}
	for (let index = 0; index < expected.length; index += 1) {
		const left = expected[index];
		const right = actual[index];
		if (!left || !right) {
			return false;
		}
		if (
			left.repoPath !== right.repoPath
			|| left.contentSha256 !== right.contentSha256
			|| left.gitBlobSha1 !== right.gitBlobSha1
		) {
			return false;
		}
	}
	return true;
}

function normalizeDeletePins(
	pins: unknown,
	contentDir: string,
	artifactPins: readonly PublishConfirmationArtifactPin[],
): readonly PublishConfirmationDeletePin[] | null {
	if (pins === undefined) {
		return [];
	}
	if (!Array.isArray(pins)) {
		return null;
	}
	if (pins.length > MAX_BATCH_NOTES || artifactPins.length + pins.length > MAX_BATCH_TOTAL_FILES) {
		return null;
	}
	const seenPaths = new Set<string>();
	const seenLowerPaths = new Set<string>();
	const copied: PublishConfirmationDeletePin[] = [];
	for (const rawPin of pins as readonly unknown[]) {
		if (!isPlainRecord(rawPin)) {
			return null;
		}
		const keys = Object.keys(rawPin);
		if (
			keys.length !== 2
			|| !Object.prototype.hasOwnProperty.call(rawPin, 'repoPath')
			|| !Object.prototype.hasOwnProperty.call(rawPin, 'expectedBlobSha1')
		) {
			return null;
		}
		const repoPath = rawPin.repoPath;
		const expectedBlobSha1 = rawPin.expectedBlobSha1;
		if (!isSafeDeletableMarkdownPath(repoPath, contentDir) || !isGitBlobSha1(expectedBlobSha1)) {
			return null;
		}
		if (seenPaths.has(repoPath)) {
			return null;
		}
		const lowerPath = repoPath.normalize('NFC').toLowerCase();
		if (seenLowerPaths.has(lowerPath)) {
			return null;
		}
		seenPaths.add(repoPath);
		seenLowerPaths.add(lowerPath);
		copied.push({
			repoPath,
			expectedBlobSha1,
		});
	}
	if (copied.length > 0) {
		const combined: PosixRelativePath[] = [
			...artifactPins.map((pin) => pin.repoPath),
			...copied.map((pin) => pin.repoPath),
		];
		if (detectBatchPathCollisions(combined) !== null) {
			return null;
		}
	}
	copied.sort((left, right) => (left.repoPath < right.repoPath ? -1 : left.repoPath > right.repoPath ? 1 : 0));
	return copied;
}

function deletePinsEqual(
	expected: readonly PublishConfirmationDeletePin[],
	actual: readonly PublishConfirmationDeletePin[],
): boolean {
	if (expected.length !== actual.length) {
		return false;
	}
	for (let index = 0; index < expected.length; index += 1) {
		const left = expected[index];
		const right = actual[index];
		if (!left || !right) {
			return false;
		}
		if (left.repoPath !== right.repoPath || left.expectedBlobSha1 !== right.expectedBlobSha1) {
			return false;
		}
	}
	return true;
}

function snapshotSession(entry: StoredConfirmationSession): PublishConfirmationSession {
	return {
		sessionId: entry.sessionId,
		profileId: entry.profileId,
		destination: cloneDestination(entry.destination),
		snapshotHash: entry.snapshotHash,
		artifactPins: entry.artifactPins.map((pin) => ({
			repoPath: pin.repoPath,
			contentSha256: pin.contentSha256,
			gitBlobSha1: pin.gitBlobSha1,
		})),
		...(entry.deletePins.length > 0
			? {
				deletePins: entry.deletePins.map((pin) => ({
					repoPath: pin.repoPath,
					expectedBlobSha1: pin.expectedBlobSha1,
				})),
			}
			: {}),
		...(entry.safetyReviewHash !== undefined ? { safetyReviewHash: entry.safetyReviewHash } : {}),
		issuedAt: entry.issuedAt,
		expiresAt: entry.expiresAt,
		consumed: entry.consumed,
	};
}

export class ConfirmationSessionRegistry {
	private readonly sessions = new Map<string, StoredConfirmationSession>();
	private readonly nowProvider: () => IsoUtcTimestamp;

	public constructor(nowProvider?: () => IsoUtcTimestamp) {
		this.nowProvider = nowProvider ?? (() => new Date().toISOString() as IsoUtcTimestamp);
	}

	public issue(input: IssueConfirmationSessionInput): PublishConfirmationSession {
		const sessionId = input.sessionId ?? crypto.randomUUID();
		if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || hasControlCharacter(sessionId)) {
			throw new TypeError('Confirmation sessionId must be a non-empty string without control characters');
		}
		if (this.sessions.has(sessionId)) {
			throw new Error('Confirmation sessionId already exists');
		}
		if (!isValidProfileId(input.profileId)) {
			throw new TypeError('Confirmation session requires a valid profileId');
		}
		if (!isValidDestination(input.destination)) {
			throw new TypeError('Confirmation session destination is invalid or targets a protected path');
		}
		if (!isContentSha256(input.snapshotHash)) {
			throw new TypeError('Confirmation session requires a valid SHA-256 snapshotHash');
		}
		if (!isIsoUtcTimestamp(input.issuedAt) || !isIsoUtcTimestamp(input.expiresAt)) {
			throw new TypeError('Confirmation session requires strict UTC ISO timestamps');
		}
		if (Date.parse(input.expiresAt) < Date.parse(input.issuedAt)) {
			throw new RangeError('Confirmation session expiresAt cannot precede issuedAt');
		}
		const normalizedPins = normalizeArtifactPins(input.artifactPins);
		if (!normalizedPins) {
			throw new TypeError('Confirmation session requires at least one valid unique artifact pin');
		}
		const normalizedDeletePins = normalizeDeletePins(
			input.deletePins,
			input.destination.contentDir,
			normalizedPins,
		);
		if (!normalizedDeletePins) {
			throw new TypeError('Confirmation session deletePins are invalid or collide with artifact pins');
		}

		if (input.safetyReviewHash !== undefined && !isContentSha256(input.safetyReviewHash)) {
			throw new TypeError('Confirmation session safetyReviewHash must be a valid SHA-256 digest when provided');
		}

		const stored: StoredConfirmationSession = {
			sessionId,
			profileId: input.profileId,
			destination: cloneDestination(input.destination),
			snapshotHash: input.snapshotHash,
			artifactPins: normalizedPins,
			deletePins: normalizedDeletePins,
			safetyReviewHash: input.safetyReviewHash,
			issuedAt: input.issuedAt,
			expiresAt: input.expiresAt,
			consumed: false,
		};
		this.sessions.set(sessionId, stored);
		return snapshotSession(stored);
	}

	public consume(sessionId: string, verifier: PublishConfirmationVerifier): ConsumeConfirmationResult {
		if (typeof sessionId !== 'string' || sessionId.length === 0) {
			return { ok: false, code: 'not_found', reason: 'Confirmation session was not found.' };
		}
		const entry = this.sessions.get(sessionId);
		if (!entry) {
			return { ok: false, code: 'not_found', reason: 'Confirmation session was not found.' };
		}
		if (entry.consumed) {
			return { ok: false, code: 'already_consumed', reason: 'Confirmation session has already been consumed.' };
		}

		const nowTimestamp = verifier.now ?? this.nowProvider();
		if (!isIsoUtcTimestamp(nowTimestamp)) {
			return { ok: false, code: 'invalid_verifier', reason: 'Current verification timestamp is invalid.' };
		}
		if (Date.parse(nowTimestamp) > Date.parse(entry.expiresAt)) {
			return { ok: false, code: 'expired', reason: 'Confirmation session has expired; preview and confirm again.' };
		}

		if (!isValidProfileId(verifier.profileId) || verifier.profileId !== entry.profileId) {
			return { ok: false, code: 'destination_mismatch', reason: 'Profile ID does not match confirmation session.' };
		}
		if (!isValidDestination(verifier.destination) || !destinationsEqual(entry.destination, verifier.destination)) {
			return { ok: false, code: 'destination_mismatch', reason: 'Target destination does not match confirmation session.' };
		}
		if (!isContentSha256(verifier.snapshotHash) || verifier.snapshotHash !== entry.snapshotHash) {
			return { ok: false, code: 'snapshot_mismatch', reason: 'Snapshot hash does not match confirmation session.' };
		}

		const normalizedVerifierPins = normalizeArtifactPins(verifier.artifactPins);
		if (!normalizedVerifierPins || !artifactPinsEqual(entry.artifactPins, normalizedVerifierPins)) {
			return { ok: false, code: 'artifact_mismatch', reason: 'Artifact pins do not match confirmation session.' };
		}

		const normalizedVerifierDeletePins = normalizeDeletePins(
			verifier.deletePins,
			verifier.destination.contentDir,
			normalizedVerifierPins,
		);
		if (!normalizedVerifierDeletePins || !deletePinsEqual(entry.deletePins, normalizedVerifierDeletePins)) {
			return { ok: false, code: 'delete_mismatch', reason: 'Delete pins do not match confirmation session.' };
		}
		if (
			entry.safetyReviewHash !== undefined
			|| verifier.safetyReviewHash !== undefined
		) {
			if (
				entry.safetyReviewHash === undefined
				|| verifier.safetyReviewHash === undefined
				|| !isContentSha256(verifier.safetyReviewHash)
				|| entry.safetyReviewHash !== verifier.safetyReviewHash
			) {
				return {
					ok: false,
					code: 'safety_review_mismatch',
					reason: 'Pre-publication safety review findings do not match confirmation session.',
				};
			}
		}

		// Synchronously mark single-use session consumed before returning to prevent TOCTOU replay.
		entry.consumed = true;
		return { ok: true, session: snapshotSession(entry) };
	}
}
