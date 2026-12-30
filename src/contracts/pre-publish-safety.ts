import {
	sha256TextSync,
	type ContentSha256,
	type PosixRelativePath,
} from '../domain/v422-types';
import {
	isPlainRecord,
	sanitizeErrorSummary,
	stripBidiAndControlChars,
} from './v422-security';

export const PRE_PUBLISH_SAFETY_SCANNER_VERSION = 'bap-115-v1' as const;

export const MAX_SAFETY_FINDINGS_PER_NOTE = 150 as const;

export type RepositoryVisibility = 'public' | 'private' | 'internal' | 'unavailable';

export interface RepositoryVisibilityResolution {
	readonly visibility: RepositoryVisibility;
	readonly reason?: string;
}

export function isRepositoryVisibility(value: unknown): value is RepositoryVisibility {
	return value === 'public' || value === 'private' || value === 'internal' || value === 'unavailable';
}

export function resolveRepositoryVisibility(repoBody: unknown): RepositoryVisibilityResolution {
	if (!isPlainRecord(repoBody)) {
		return {
			visibility: 'unavailable',
			reason: 'Repository metadata did not include visibility information.',
		};
	}

	const rawVisibility = repoBody.visibility;
	const rawPrivate = repoBody.private;
	const hasVisibility = typeof rawVisibility === 'string' && rawVisibility.trim().length > 0;
	const hasPrivate = typeof rawPrivate === 'boolean';

	if (hasVisibility) {
		const normalized = rawVisibility.trim().toLowerCase();
		if (normalized === 'public') {
			if (hasPrivate && rawPrivate !== false) {
				return {
					visibility: 'unavailable',
					reason: 'Repository metadata reported contradictory visibility fields.',
				};
			}
			return { visibility: 'public' };
		}
		if (normalized === 'private') {
			if (hasPrivate && rawPrivate !== true) {
				return {
					visibility: 'unavailable',
					reason: 'Repository metadata reported contradictory visibility fields.',
				};
			}
			return { visibility: 'private' };
		}
		if (normalized === 'internal') {
			if (hasPrivate && rawPrivate !== true) {
				return {
					visibility: 'unavailable',
					reason: 'Repository metadata reported contradictory visibility fields.',
				};
			}
			return { visibility: 'internal' };
		}
		return {
			visibility: 'unavailable',
			reason: 'Repository metadata reported an unrecognized visibility value.',
		};
	}

	if (hasPrivate) {
		return { visibility: rawPrivate ? 'private' : 'public' };
	}

	return {
		visibility: 'unavailable',
		reason: 'Repository visibility fields were omitted by the API response.',
	};
}

export function formatRepositoryVisibilityLabel(visibility: RepositoryVisibility): string {
	switch (visibility) {
		case 'public':
			return 'Public repository';
		case 'private':
			return 'Private repository';
		case 'internal':
			return 'Internal repository';
		case 'unavailable':
			return 'Visibility unavailable (treat as potentially public)';
	}
}

export function buildRepositoryVisibilityWarning(
	visibility: RepositoryVisibility,
	publishMode: 'direct' | 'pr',
): string | null {
	if (visibility === 'public') {
		return publishMode === 'pr'
			? 'Public repository: creating or updating a pull request makes this branch and its content publicly accessible on GitHub immediately, even before merge.'
			: 'Public repository: committing directly makes this content publicly accessible on GitHub immediately.';
	}
	if (visibility === 'unavailable') {
		return 'Repository visibility could not be verified from GitHub. Treat this destination as potentially public and verify visibility before confirming.';
	}
	return null;
}

export type SafetyFindingSeverity = 'blocking' | 'review-required';

export type SafetyFindingLocationKind = 'body' | 'frontmatter' | 'filename' | 'image-alt';

export type SafetyFindingCategory =
	| 'CREDENTIAL_GITHUB_TOKEN'
	| 'CREDENTIAL_PRIVATE_KEY'
	| 'CREDENTIAL_AWS_ACCESS_KEY'
	| 'CREDENTIAL_GOOGLE_API_KEY'
	| 'CREDENTIAL_STRIPE_KEY'
	| 'CREDENTIAL_SLACK_TOKEN'
	| 'CREDENTIAL_ANTHROPIC_KEY'
	| 'CREDENTIAL_OPENAI_KEY'
	| 'CREDENTIAL_GITLAB_TOKEN'
	| 'CREDENTIAL_NPM_TOKEN'
	| 'CREDENTIAL_PYPI_TOKEN'
	| 'CREDENTIAL_HUGGINGFACE_TOKEN'
	| 'REVIEW_LOCAL_PATH'
	| 'REVIEW_PRIVATE_NETWORK'
	| 'REVIEW_EMAIL_ADDRESS'
	| 'REVIEW_PASSWORD_ASSIGNMENT'
	| 'REVIEW_FRONTMATTER_DRAFT'
	| 'REVIEW_FRONTMATTER_PUBLISH_FALSE'
	| 'REVIEW_FRONTMATTER_PRIVATE';

export type OutboundPrivacyFlag = 'draft:true' | 'publish:false' | 'private:true';

export interface SafetyFinding {
	readonly id: string;
	readonly category: SafetyFindingCategory;
	readonly severity: SafetyFindingSeverity;
	readonly locationKind: SafetyFindingLocationKind;
	readonly filePath: string;
	readonly line?: number;
	readonly field?: string;
	readonly summary: string;
}

export interface OutboundSafetyScanInput {
	readonly filePath: PosixRelativePath;
	readonly markdownContent: string;
	readonly remotePath: PosixRelativePath;
	readonly assetPaths?: readonly PosixRelativePath[];
	readonly sourcePath?: PosixRelativePath;
	readonly sourceAssetPaths?: readonly PosixRelativePath[];
	readonly extraFrontmatterFlags?: readonly OutboundPrivacyFlag[];
}

export interface OutboundSafetyScanResult {
	readonly scannerVersion: typeof PRE_PUBLISH_SAFETY_SCANNER_VERSION;
	readonly findings: readonly SafetyFinding[];
	readonly blockingFindings: readonly SafetyFinding[];
	readonly reviewFindings: readonly SafetyFinding[];
	readonly truncated: boolean;
	readonly safetyReviewHash: ContentSha256;
}

const INVISIBLE_FORMAT_PATTERN = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const MARKDOWN_ESCAPE_PATTERN = /\\([\\`*_{}[\]()#+\-.!@~])/g;

function hasNonAscii(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		if (value.charCodeAt(index) > 0x7f) {
			return true;
		}
	}
	return false;
}

interface BlockingCredentialRule {
	readonly category: SafetyFindingCategory;
	readonly label: string;
	readonly pattern: RegExp;
	readonly stripPrefixLength: number;
	readonly skipPlaceholderFilter?: boolean;
	readonly requireMixedCharClasses?: boolean;
	readonly trimTrailingDot?: boolean;
}

const BLOCKING_CREDENTIAL_RULES: readonly BlockingCredentialRule[] = [
	{
		category: 'CREDENTIAL_PRIVATE_KEY',
		label: 'private key header',
		pattern: /-----BEGIN (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----/g,
		stripPrefixLength: 0,
		skipPlaceholderFilter: true,
	},
	{
		category: 'CREDENTIAL_GITHUB_TOKEN',
		label: 'GitHub fine-grained personal access token',
		pattern: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,255}(?![A-Za-z0-9_])/g,
		stripPrefixLength: 'github_pat_'.length,
	},
	{
		category: 'CREDENTIAL_GITHUB_TOKEN',
		label: 'GitHub token',
		pattern: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{30,255}(?![A-Za-z0-9_])/g,
		stripPrefixLength: 4,
	},
	{
		category: 'CREDENTIAL_AWS_ACCESS_KEY',
		label: 'AWS access key ID',
		pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
		stripPrefixLength: 4,
	},
	{
		category: 'CREDENTIAL_GOOGLE_API_KEY',
		label: 'Google API key',
		pattern: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
		stripPrefixLength: 4,
	},
	{
		category: 'CREDENTIAL_STRIPE_KEY',
		label: 'Stripe live or restricted API key',
		pattern: /(?<![A-Za-z0-9])(?:sk|rk)_live_[0-9A-Za-z_]{20,255}(?![A-Za-z0-9])/g,
		stripPrefixLength: 'sk_live_'.length,
	},
	{
		category: 'CREDENTIAL_SLACK_TOKEN',
		label: 'Slack token',
		pattern: /(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]{10,255}(?![A-Za-z0-9-])/g,
		stripPrefixLength: 5,
	},
	{
		category: 'CREDENTIAL_ANTHROPIC_KEY',
		label: 'Anthropic API key',
		pattern: /(?<![A-Za-z0-9])sk-ant-(?:api|admin|oat|ort)[0-9]{0,2}-[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])/g,
		stripPrefixLength: 10,
	},
	{
		category: 'CREDENTIAL_OPENAI_KEY',
		label: 'OpenAI API key',
		pattern: /(?<![A-Za-z0-9])sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])/g,
		stripPrefixLength: 8,
	},
	{
		category: 'CREDENTIAL_OPENAI_KEY',
		label: 'OpenAI legacy API key',
		pattern: /(?<![A-Za-z0-9])sk-[A-Za-z0-9]{16,32}T3BlbkFJ[A-Za-z0-9]{16,32}(?![A-Za-z0-9_-])/g,
		stripPrefixLength: 3,
	},
	{
		category: 'CREDENTIAL_GITLAB_TOKEN',
		label: 'GitLab personal access token',
		pattern: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_.-]{20,255}(?![A-Za-z0-9_=-])/g,
		stripPrefixLength: 'glpat-'.length,
		trimTrailingDot: true,
	},
	{
		category: 'CREDENTIAL_NPM_TOKEN',
		label: 'npm access token',
		pattern: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,255}(?![A-Za-z0-9])/g,
		stripPrefixLength: 4,
	},
	{
		category: 'CREDENTIAL_PYPI_TOKEN',
		label: 'PyPI API token',
		pattern: /(?<![A-Za-z0-9])pypi-AgE[A-Za-z0-9_-]{20,512}(?![A-Za-z0-9_-])/g,
		stripPrefixLength: 'pypi-'.length,
	},
	{
		category: 'CREDENTIAL_PYPI_TOKEN',
		label: 'PyPI API token',
		pattern: /(?<![A-Za-z0-9])pypi-[A-Za-z0-9_-]{50,512}(?![A-Za-z0-9_-])/g,
		stripPrefixLength: 'pypi-'.length,
		requireMixedCharClasses: true,
	},
	{
		category: 'CREDENTIAL_HUGGINGFACE_TOKEN',
		label: 'Hugging Face token',
		pattern: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,255}(?![A-Za-z0-9])/g,
		stripPrefixLength: 3,
	},
];

const KNOWN_PLACEHOLDER_TOKENS: ReadonlySet<string> = new Set([
	'AKIAIOSFODNN7EXAMPLE',
	'ASIAIOSFODNN7EXAMPLE',
	'AKIAI44QH8DHBEXAMPLE',
]);

const TOKEN_PLACEHOLDER_MARKER_PATTERN =
	/(?:^|[_-])(?:EXAMPLE|PLACEHOLDER|DUMMY|FAKE|SAMPLE|REDACTED|REPLACE[_-]?ME|CHANGEME|TEST[_-]?TOKEN|TOKEN[_-]?HERE|INSERT[_-]?HERE|MY[_-]?TOKEN|YOUR[_-]?(?:TOKEN|KEY|API[_-]?KEY|SECRET|PAT|VALUE|CREDENTIAL|HERE))(?:$|[_-])|EXAMPLE$|PLACEHOLDER$|REDACTED$/i;

const PLACEHOLDER_USERNAMES: ReadonlySet<string> = new Set([
	'user',
	'username',
	'your-user',
	'your_user',
	'your-username',
	'your_username',
	'yourname',
	'you',
	'name',
	'example',
	'sample',
	'placeholder',
	'redacted',
	'<user>',
	'<username>',
	'[user]',
	'[username]',
	'{user}',
	'{username}',
	'...',
]);

const PLACEHOLDER_EMAIL_DOMAINS: readonly string[] = [
	'example.com',
	'example.org',
	'example.net',
	'test.com',
	'domain.com',
	'yourdomain.com',
	'invalid',
	'localhost',
	'users.noreply.github.com',
];

const RETINA_ASSET_DOMAIN_PATTERN = /^(?:1|2|3|4)x\.(?:png|jpe?g|webp|gif|svg|avif|ico)$/i;

const PASSWORD_TYPE_OR_LITERAL_EXCLUSIONS: ReadonlySet<string> = new Set([
	'string',
	'str',
	'number',
	'int',
	'integer',
	'float',
	'boolean',
	'bool',
	'true',
	'false',
	'null',
	'nil',
	'none',
	'undefined',
	'unknown',
	'any',
	'never',
	'void',
	'object',
	'secret',
	'password',
	'passwd',
	'changeme',
	'change_me',
	'change-me',
	'changeit',
	'your_password',
	'your-password',
	'your_secret',
	'your-secret',
	'your_api_secret',
	'your-api-secret',
	'your_password_here',
	'your-password-here',
	'redacted',
	'placeholder',
	'example',
	'sample',
	'dummy',
	'fake',
	'todo',
	'tbd',
	'replace_me',
	'replace-me',
	'...',
]);

const PASSWORD_ENV_OR_TEMPLATE_PATTERNS: readonly RegExp[] = [
	/^\$[A-Za-z_][A-Za-z0-9_]*$/,
	/^\$\{[^}]+\}$/,
	/^\$\{\{[^}]+\}\}$/,
	/^\$\([^)]+\)$/,
	/^%[A-Za-z_][A-Za-z0-9_]*%$/,
	/^\$env:[A-Za-z_][A-Za-z0-9_]*$/i,
	/^(?:process\.env|import\.meta\.env)\.[A-Za-z_][A-Za-z0-9_]*$/,
	/^(?:os\.getenv|os\.environ\.get|Deno\.env\.get)\s*\(/,
	/^(?:os\.environ|ENV)\s*\[/,
	/^\{\{\s*[A-Za-z0-9_.-]+\s*\}\}$/,
	/^<[A-Za-z0-9_.\s-]{1,40}>$/,
	/^\[[A-Za-z0-9_.\s-]{1,40}\]$/,
	/^\{[A-Za-z0-9_.\s-]{1,40}\}$/,
	/^[*\u2022xX.#-]{3,}$/,
	/^(?:z\.string|Option<String>|Optional\[str\])/i,
];

const WINDOWS_USER_PATH_PATTERN =
	/(?<![A-Za-z0-9_.-])[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([^\s\\/:*?"<>|，。；：、（）【】「」『』`']{1,64})/gi;
const POSIX_HOME_PATH_PATTERN =
	/(?<![A-Za-z0-9_.\-/])\/(?:Users|home)\/([^\s\\/:*?"<>|，。；：、（）【】「」『』`']{1,64})/g;
const WSL_USER_PATH_PATTERN =
	/(?<![A-Za-z0-9_.\-/])\/mnt\/[a-zA-Z]\/Users\/([^\s\\/:*?"<>|，。；：、（）【】「」『』`']{1,64})/g;
const FILE_URI_PATTERN = /file:\/\/(?:localhost)?\/[^\s"'<>`)\]]{1,200}/gi;

const IPV4_CANDIDATE_PATTERN = /(?<![0-9.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![0-9.])/g;
const INTRANET_HOST_PATTERN =
	/(?<![A-Za-z0-9.-])[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.(?:local|internal|lan|home\.arpa)(?![A-Za-z0-9-]|\.[A-Za-z0-9])/gi;

const EMAIL_PATTERN =
	/(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24})(?![A-Za-z0-9.-])/g;

const PASSWORD_ASSIGNMENT_PATTERN =
	/(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,40}(?:password|passwd|secret_key|api_secret|client_secret|access_secret|secret_access_key|db_pass))\s*(?:\?\s*)?[:=：＝]\s*([^\r\n;,]{1,256})/gi;

const HTTP_URL_SPAN_PATTERN = /https?:\/\/[^\s"'<>`)\]]+/gi;
const MARKDOWN_IMAGE_ALT_PATTERN = /!\[([^\]]{1,500})\]\([^)]*\)/g;
const HTML_IMAGE_ALT_PATTERN = /<img\b[^>]{0,1000}\balt\s*=\s*(?:"([^"]{1,500})"|'([^']{1,500})')/gi;

function stripInvisibleFormatChars(value: string): string {
	return value.replace(INVISIBLE_FORMAT_PATTERN, '');
}

function normalizeScanLine(line: string): string {
	return stripInvisibleFormatChars(line).replace(MARKDOWN_ESCAPE_PATTERN, '$1');
}

function safeDecodeUriComponentOnce(value: string): string {
	if (!value.includes('%')) {
		return value;
	}
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function isLowEntropyOrSequential(body: string): boolean {
	if (body.length === 0) {
		return true;
	}
	const freq = new Map<string, number>();
	let maxFreq = 0;
	for (let index = 0; index < body.length; index += 1) {
		const ch = body[index] ?? '';
		const next = (freq.get(ch) ?? 0) + 1;
		freq.set(ch, next);
		if (next > maxFreq) {
			maxFreq = next;
		}
	}
	if (freq.size <= 4) {
		return true;
	}
	if (maxFreq / body.length >= 0.8) {
		return true;
	}
	const lower = body.toLowerCase();
	if (/^(?:0123456789|1234567890|abcdef|abcdef0123456789)+/.test(lower)) {
		const stripped = lower.replace(/(?:0123456789|1234567890|abcdef0123456789|abcdef)/g, '');
		if (stripped.length <= 4) {
			return true;
		}
	}
	return false;
}

function hasMixedCharClasses(value: string): boolean {
	let classes = 0;
	if (/[a-z]/.test(value)) classes += 1;
	if (/[A-Z]/.test(value)) classes += 1;
	if (/[0-9]/.test(value)) classes += 1;
	return classes >= 2;
}

function isPlaceholderToken(rawMatch: string, rule: BlockingCredentialRule): boolean {
	if (rule.skipPlaceholderFilter) {
		return false;
	}
	const trimmed = rule.trimTrailingDot ? rawMatch.replace(/\.+$/, '') : rawMatch;
	if (KNOWN_PLACEHOLDER_TOKENS.has(trimmed.toUpperCase())) {
		return true;
	}
	const body = trimmed.slice(rule.stripPrefixLength);
	if (body.length < 8) {
		return true;
	}
	if (rule.requireMixedCharClasses && !hasMixedCharClasses(body)) {
		return true;
	}
	if (TOKEN_PLACEHOLDER_MARKER_PATTERN.test(body)) {
		return true;
	}
	if (isLowEntropyOrSequential(body)) {
		return true;
	}
	return false;
}

function isPlaceholderUsername(rawSegment: string): boolean {
	const cleaned = rawSegment.trim().replace(/[.,;:'")\]}>]+$/, '').toLowerCase();
	if (cleaned.length === 0) {
		return true;
	}
	if (PLACEHOLDER_USERNAMES.has(cleaned)) {
		return true;
	}
	if (/^x{3,}$/.test(cleaned)) {
		return true;
	}
	return false;
}

function isPlaceholderEmailDomain(rawDomain: string): boolean {
	const normalized = rawDomain.toLowerCase().replace(/\.+$/, '');
	if (RETINA_ASSET_DOMAIN_PATTERN.test(normalized)) {
		return true;
	}
	for (const domain of PLACEHOLDER_EMAIL_DOMAINS) {
		if (normalized === domain || normalized.endsWith(`.${domain}`)) {
			return true;
		}
	}
	return false;
}

function isPrivateIpv4(a: number, b: number, c: number, d: number): boolean {
	if (a > 255 || b > 255 || c > 255 || d > 255) {
		return false;
	}
	if (a === 10) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 169 && b === 254) return true;
	return false;
}

function extractAssignedValue(rawRhs: string): string {
	const trimmed = rawRhs.trim();
	if (trimmed.length === 0) {
		return '';
	}
	const first = trimmed[0] ?? '';
	const quotePairs: Readonly<Record<string, string>> = {
		'"': '"',
		"'": "'",
		'`': '`',
		'\u201c': '\u201d',
		'\u2018': '\u2019',
		'\u300c': '\u300d',
		'\u300e': '\u300f',
	};
	const closingQuote = quotePairs[first];
	if (closingQuote !== undefined) {
		const closeIdx = trimmed.indexOf(closingQuote, 1);
		if (closeIdx !== -1) {
			return trimmed.slice(1, closeIdx).trim();
		}
		return trimmed.slice(1).trim();
	}
	// Unquoted value: strip trailing inline comment (` # ...`, ` // ...`) or trailing `,` / `;` / `}` / `)`
	const commentIdx = trimmed.search(/\s+(?:#|\/\/)/);
	const withoutComment = commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx);
	return withoutComment.replace(/[\s,;})]+$/, '').trim();
}

function isExcludedPasswordValue(value: string): boolean {
	if (value.length === 0) {
		return true;
	}
	const lower = value.toLowerCase();
	if (PASSWORD_TYPE_OR_LITERAL_EXCLUSIONS.has(lower)) {
		return true;
	}
	for (const pattern of PASSWORD_ENV_OR_TEMPLATE_PATTERNS) {
		if (pattern.test(value)) {
			return true;
		}
	}
	return false;
}

function findHttpUrlSpans(text: string): readonly (readonly [number, number])[] {
	const spans: Array<readonly [number, number]> = [];
	HTTP_URL_SPAN_PATTERN.lastIndex = 0;
	let match: RegExpExecArray | null = HTTP_URL_SPAN_PATTERN.exec(text);
	while (match !== null) {
		spans.push([match.index, match.index + match[0].length]);
		match = HTTP_URL_SPAN_PATTERN.exec(text);
	}
	return spans;
}

function isInsideSpans(index: number, spans: readonly (readonly [number, number])[]): boolean {
	for (const [start, end] of spans) {
		if (index >= start && index < end) {
			return true;
		}
	}
	return false;
}

function sanitizeFindingMetadataField(raw: string): string {
	const cleaned = stripBidiAndControlChars(raw);
	if (cleaned.length === 0) {
		return '[field]';
	}
	if (hasBlockingCredentialText(cleaned) || EMAIL_PATTERN.test(cleaned)) {
		EMAIL_PATTERN.lastIndex = 0;
		return '[REDACTED_KEY]';
	}
	EMAIL_PATTERN.lastIndex = 0;
	return sanitizeErrorSummary(cleaned).slice(0, 80);
}

function sanitizeFindingFilePath(raw: string): string {
	const cleaned = stripBidiAndControlChars(raw);
	if (hasBlockingCredentialText(cleaned)) {
		return '[REDACTED_FILENAME]';
	}
	EMAIL_PATTERN.lastIndex = 0;
	const hasEmail = EMAIL_PATTERN.test(cleaned);
	EMAIL_PATTERN.lastIndex = 0;
	if (hasEmail) {
		return cleaned.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');
	}
	return sanitizeErrorSummary(cleaned).slice(0, 200);
}

function hasBlockingCredentialText(text: string): boolean {
	const normalized = normalizeScanLine(text);
	for (const rule of BLOCKING_CREDENTIAL_RULES) {
		rule.pattern.lastIndex = 0;
		let match: RegExpExecArray | null = rule.pattern.exec(normalized);
		while (match !== null) {
			if (!isPlaceholderToken(match[0], rule)) {
				return true;
			}
			match = rule.pattern.exec(normalized);
		}
	}
	return false;
}

export function hasBlockingCredentialInCommitText(text: string): boolean {
	if (typeof text !== 'string' || text.length === 0) {
		return false;
	}
	const stripped = stripInvisibleFormatChars(text);
	if (
		/github_pat_[A-Za-z0-9_]+/.test(stripped)
		|| /gh[pousr]_[A-Za-z0-9_]+/.test(stripped)
		|| /\bAuthorization:/i.test(stripped)
		|| /\bBearer /i.test(stripped)
	) {
		return true;
	}
	if (hasBlockingCredentialText(stripped)) {
		return true;
	}
	if (hasNonAscii(stripped)) {
		return hasBlockingCredentialText(stripped.normalize('NFKC'));
	}
	return false;
}

function parseYamlBooleanFlag(rawValue: string): boolean | null {
	const value = extractAssignedValue(rawValue).toLowerCase();
	if (value === 'true') return true;
	if (value === 'false') return false;
	return null;
}

export function extractRawFrontmatterPrivacyFlags(
	rawFrontmatter: Readonly<Record<string, unknown>>,
): readonly OutboundPrivacyFlag[] {
	const flags: OutboundPrivacyFlag[] = [];
	const parseVal = (val: unknown): boolean | null => {
		if (typeof val === 'boolean') return val;
		if (typeof val === 'string') {
			const trimmed = val.trim().toLowerCase();
			if (trimmed === 'true') return true;
			if (trimmed === 'false') return false;
		}
		return null;
	};
	if (Object.prototype.hasOwnProperty.call(rawFrontmatter, 'draft') && parseVal(rawFrontmatter.draft) === true) {
		flags.push('draft:true');
	}
	if (Object.prototype.hasOwnProperty.call(rawFrontmatter, 'publish') && parseVal(rawFrontmatter.publish) === false) {
		flags.push('publish:false');
	}
	if (Object.prototype.hasOwnProperty.call(rawFrontmatter, 'private') && parseVal(rawFrontmatter.private) === true) {
		flags.push('private:true');
	}
	return flags;
}

interface FindingCollector {
	readonly safeFilePath: string;
	readonly dedupKeys: Set<string>;
	readonly blocking: SafetyFinding[];
	readonly review: SafetyFinding[];
	readonly occurrenceCounter: Map<string, number>;
	truncated: boolean;
}

function createCollector(filePath: string): FindingCollector {
	return {
		safeFilePath: sanitizeFindingFilePath(filePath),
		dedupKeys: new Set<string>(),
		blocking: [],
		review: [],
		occurrenceCounter: new Map<string, number>(),
		truncated: false,
	};
}

function recordFinding(
	collector: FindingCollector,
	entry: {
		readonly category: SafetyFindingCategory;
		readonly severity: SafetyFindingSeverity;
		readonly locationKind: SafetyFindingLocationKind;
		readonly line?: number;
		readonly field?: string;
		readonly summary: string;
	},
): void {
	const dedupKey = `${entry.category}|${entry.locationKind}|${entry.line ?? ''}|${entry.field ?? ''}`;
	if (collector.dedupKeys.has(dedupKey)) {
		return;
	}
	collector.dedupKeys.add(dedupKey);

	const totalCount = collector.blocking.length + collector.review.length;
	if (totalCount >= MAX_SAFETY_FINDINGS_PER_NOTE) {
		if (entry.severity === 'blocking' && collector.review.length > 0) {
			// Never evict blocking findings; drop last review finding to keep blocking visible.
			collector.review.pop();
			collector.truncated = true;
		} else {
			collector.truncated = true;
			return;
		}
	}

	const countKey = `${entry.category}|${entry.locationKind}|${entry.field ?? ''}`;
	const occurrence = collector.occurrenceCounter.get(countKey) ?? 0;
	collector.occurrenceCounter.set(countKey, occurrence + 1);

	const id = `sf_${sha256TextSync(JSON.stringify([
		PRE_PUBLISH_SAFETY_SCANNER_VERSION,
		entry.category,
		entry.severity,
		entry.locationKind,
		collector.safeFilePath,
		entry.line ?? null,
		entry.field ?? null,
		occurrence,
	])).slice(0, 16)}`;

	const finding: SafetyFinding = {
		id,
		category: entry.category,
		severity: entry.severity,
		locationKind: entry.locationKind,
		filePath: collector.safeFilePath,
		...(entry.line !== undefined ? { line: entry.line } : {}),
		...(entry.field !== undefined ? { field: entry.field } : {}),
		summary: entry.summary,
	};

	if (entry.severity === 'blocking') {
		collector.blocking.push(finding);
	} else {
		collector.review.push(finding);
	}
}

function scanSegmentForRules(
	collector: FindingCollector,
	rawText: string,
	locationKind: SafetyFindingLocationKind,
	line?: number,
	field?: string,
): void {
	const scanPass = (text: string): void => {
		// 1. Blocking credential & private-key rules
		for (const rule of BLOCKING_CREDENTIAL_RULES) {
			rule.pattern.lastIndex = 0;
			let match: RegExpExecArray | null = rule.pattern.exec(text);
			while (match !== null) {
				if (!isPlaceholderToken(match[0], rule)) {
					const locDesc = locationKind === 'frontmatter' && field
						? `frontmatter field "${field}"`
						: locationKind === 'filename'
							? 'filename'
							: locationKind === 'image-alt'
								? 'image alt text'
								: 'Markdown body';
					recordFinding(collector, {
						category: rule.category,
						severity: 'blocking',
						locationKind,
						...(line !== undefined ? { line } : {}),
						...(field !== undefined ? { field } : {}),
						summary: `Detected a ${rule.label} in ${locDesc}. Remove credentials before publishing.`,
					});
					break;
				}
				match = rule.pattern.exec(text);
			}
		}

		// 2. Review-required: local absolute paths
		const urlSpans = findHttpUrlSpans(text);
		let foundLocalPath = false;

		WINDOWS_USER_PATH_PATTERN.lastIndex = 0;
		let pathMatch: RegExpExecArray | null = WINDOWS_USER_PATH_PATTERN.exec(text);
		while (pathMatch !== null) {
			if (!isPlaceholderUsername(pathMatch[1] ?? '')) {
				foundLocalPath = true;
				break;
			}
			pathMatch = WINDOWS_USER_PATH_PATTERN.exec(text);
		}

		if (!foundLocalPath) {
			POSIX_HOME_PATH_PATTERN.lastIndex = 0;
			pathMatch = POSIX_HOME_PATH_PATTERN.exec(text);
			while (pathMatch !== null) {
				if (!isInsideSpans(pathMatch.index, urlSpans) && !isPlaceholderUsername(pathMatch[1] ?? '')) {
					foundLocalPath = true;
					break;
				}
				pathMatch = POSIX_HOME_PATH_PATTERN.exec(text);
			}
		}

		if (!foundLocalPath) {
			WSL_USER_PATH_PATTERN.lastIndex = 0;
			pathMatch = WSL_USER_PATH_PATTERN.exec(text);
			while (pathMatch !== null) {
				if (!isPlaceholderUsername(pathMatch[1] ?? '')) {
					foundLocalPath = true;
					break;
				}
				pathMatch = WSL_USER_PATH_PATTERN.exec(text);
			}
		}

		if (!foundLocalPath) {
			FILE_URI_PATTERN.lastIndex = 0;
			pathMatch = FILE_URI_PATTERN.exec(text);
			while (pathMatch !== null) {
				const decoded = safeDecodeUriComponentOnce(pathMatch[0]);
				const userMatch = /\/(?:Users|home)\/([^/\s]+)/i.exec(decoded);
				if (!userMatch || !isPlaceholderUsername(userMatch[1] ?? '')) {
					foundLocalPath = true;
					break;
				}
				pathMatch = FILE_URI_PATTERN.exec(text);
			}
		}

		if (foundLocalPath) {
			recordFinding(collector, {
				category: 'REVIEW_LOCAL_PATH',
				severity: 'review-required',
				locationKind,
				...(line !== undefined ? { line } : {}),
				...(field !== undefined ? { field } : {}),
				summary: 'Contains a local filesystem path. Verify no private machine path or username is exposed.',
			});
		}

		// 3. Review-required: private network addresses
		let foundPrivateNet = false;
		IPV4_CANDIDATE_PATTERN.lastIndex = 0;
		let ipMatch: RegExpExecArray | null = IPV4_CANDIDATE_PATTERN.exec(text);
		while (ipMatch !== null) {
			const a = Number(ipMatch[1]);
			const b = Number(ipMatch[2]);
			const c = Number(ipMatch[3]);
			const d = Number(ipMatch[4]);
			if (isPrivateIpv4(a, b, c, d)) {
				foundPrivateNet = true;
				break;
			}
			ipMatch = IPV4_CANDIDATE_PATTERN.exec(text);
		}
		if (!foundPrivateNet) {
			INTRANET_HOST_PATTERN.lastIndex = 0;
			if (INTRANET_HOST_PATTERN.test(text)) {
				foundPrivateNet = true;
			}
		}
		if (foundPrivateNet) {
			recordFinding(collector, {
				category: 'REVIEW_PRIVATE_NETWORK',
				severity: 'review-required',
				locationKind,
				...(line !== undefined ? { line } : {}),
				...(field !== undefined ? { field } : {}),
				summary: 'Contains a private network IP or intranet hostname. Confirm it is safe to publish.',
			});
		}

		// 4. Review-required: email addresses (also decode mailto: percent-encoding)
		const emailScanText = text.includes('mailto:') ? safeDecodeUriComponentOnce(text) : text;
		EMAIL_PATTERN.lastIndex = 0;
		let emailMatch: RegExpExecArray | null = EMAIL_PATTERN.exec(emailScanText);
		while (emailMatch !== null) {
			const domain = emailMatch[2] ?? '';
			if (!isPlaceholderEmailDomain(domain)) {
				recordFinding(collector, {
					category: 'REVIEW_EMAIL_ADDRESS',
					severity: 'review-required',
					locationKind,
					...(line !== undefined ? { line } : {}),
					...(field !== undefined ? { field } : {}),
					summary: 'Contains an email address. Confirm it is intended for publication.',
				});
				break;
			}
			emailMatch = EMAIL_PATTERN.exec(emailScanText);
		}

		// 5. Review-required: password-like assignments (skip filenames to avoid noise; check all assignments per line)
		if (locationKind !== 'filename') {
			PASSWORD_ASSIGNMENT_PATTERN.lastIndex = 0;
			let pwMatch: RegExpExecArray | null = PASSWORD_ASSIGNMENT_PATTERN.exec(text);
			while (pwMatch !== null) {
				const rhsValue = extractAssignedValue(pwMatch[2] ?? '');
				if (!isExcludedPasswordValue(rhsValue)) {
					recordFinding(collector, {
						category: 'REVIEW_PASSWORD_ASSIGNMENT',
						severity: 'review-required',
						locationKind,
						...(line !== undefined ? { line } : {}),
						...(field !== undefined ? { field } : {}),
						summary: 'Contains a password-like or secret assignment. Verify it is a placeholder and not a real secret.',
					});
					break;
				}
				pwMatch = PASSWORD_ASSIGNMENT_PATTERN.exec(text);
			}
		}
	};

	const normalized = normalizeScanLine(rawText);
	scanPass(normalized);
	if (hasNonAscii(normalized)) {
		const nfkc = normalized.normalize('NFKC');
		if (nfkc !== normalized) {
			scanPass(nfkc);
		}
	}
}

export function computeSafetyReviewHash(findings: readonly SafetyFinding[]): ContentSha256 {
	const blockingCount = findings.filter((f) => f.severity === 'blocking').length;
	const reviewCanonical = findings
		.filter((f) => f.severity === 'review-required')
		.map((f) => [
			f.id,
			f.category,
			f.locationKind,
			f.filePath,
			f.line ?? null,
			f.field ?? null,
		])
		.sort((left, right) => {
			const a = String(left[0]);
			const b = String(right[0]);
			return a < b ? -1 : a > b ? 1 : 0;
		});

	return sha256TextSync(JSON.stringify({
		version: PRE_PUBLISH_SAFETY_SCANNER_VERSION,
		blockingCount,
		review: reviewCanonical,
	}));
}

export function scanOutboundPublicationContent(input: OutboundSafetyScanInput): OutboundSafetyScanResult {
	const collector = createCollector(input.filePath);
	const normalizedContent = input.markdownContent.replace(/\r\n?/g, '\n');
	const lines = normalizedContent.split('\n');

	// 1. Scan filenames (outbound remotePath, outbound assets, and source paths before slugification)
	const filenamesToScan = new Set<string>();
	filenamesToScan.add(input.remotePath);
	if (input.sourcePath !== undefined) {
		filenamesToScan.add(input.sourcePath);
	}
	if (input.assetPaths !== undefined) {
		for (const assetPath of input.assetPaths) {
			filenamesToScan.add(assetPath);
		}
	}
	if (input.sourceAssetPaths !== undefined) {
		for (const sourceAssetPath of input.sourceAssetPaths) {
			filenamesToScan.add(sourceAssetPath);
		}
	}
	for (const candidatePath of filenamesToScan) {
		scanSegmentForRules(collector, candidatePath, 'filename');
	}

	// 2. Scan frontmatter block (lines 1..fmEndLine) if present
	let bodyStartIndex = 0;
	const detectedFlags = new Set<OutboundPrivacyFlag>();
	if (lines[0]?.trim() === '---') {
		let closingIndex = -1;
		for (let i = 1; i < lines.length; i += 1) {
			const trimmed = lines[i]?.trim() ?? '';
			if (trimmed === '---' || trimmed === '...') {
				closingIndex = i;
				break;
			}
		}
		if (closingIndex !== -1) {
			bodyStartIndex = closingIndex + 1;
			let activeBlockField: string | undefined;
			let activeBlockIndent = -1;

			for (let i = 1; i < closingIndex; i += 1) {
				const rawLine = lines[i] ?? '';
				const lineNumber = i + 1;
				const trimmed = rawLine.trim();
				if (trimmed.length === 0) {
					continue;
				}
				const indentMatch = /^(\s*)/.exec(rawLine);
				const indent = indentMatch?.[1]?.length ?? 0;

				if (activeBlockField !== undefined && indent > activeBlockIndent) {
					scanSegmentForRules(collector, rawLine, 'frontmatter', lineNumber, activeBlockField);
					continue;
				}
				activeBlockField = undefined;
				activeBlockIndent = -1;
				if (trimmed.startsWith('#')) {
					continue;
				}

				const kvMatch = /^\s*([^:\n]{1,120}):(?:\s*(.*))?$/.exec(rawLine);
				if (kvMatch) {
					const rawKey = (kvMatch[1] ?? '').trim();
					const rawVal = (kvMatch[2] ?? '').trim();
					const safeField = sanitizeFindingMetadataField(rawKey);

					if (indent === 0) {
						const lowerKey = rawKey.toLowerCase();
						if (lowerKey === 'draft' && parseYamlBooleanFlag(rawVal) === true) {
							detectedFlags.add('draft:true');
							recordFinding(collector, {
								category: 'REVIEW_FRONTMATTER_DRAFT',
								severity: 'review-required',
								locationKind: 'frontmatter',
								line: lineNumber,
								field: 'draft',
								summary: 'Frontmatter marks this note as "draft: true". Confirm you intend to publish a draft.',
							});
						} else if (lowerKey === 'publish' && parseYamlBooleanFlag(rawVal) === false) {
							detectedFlags.add('publish:false');
							recordFinding(collector, {
								category: 'REVIEW_FRONTMATTER_PUBLISH_FALSE',
								severity: 'review-required',
								locationKind: 'frontmatter',
								line: lineNumber,
								field: 'publish',
								summary: 'Frontmatter marks this note as "publish: false". Confirm you intend to publish it.',
							});
						} else if (lowerKey === 'private' && parseYamlBooleanFlag(rawVal) === true) {
							detectedFlags.add('private:true');
							recordFinding(collector, {
								category: 'REVIEW_FRONTMATTER_PRIVATE',
								severity: 'review-required',
								locationKind: 'frontmatter',
								line: lineNumber,
								field: 'private',
								summary: 'Frontmatter marks this note as "private: true". Confirm you intend to publish a private note.',
							});
						}
					}

					if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-' || rawVal === '|+' || rawVal === '>+') {
						activeBlockField = safeField;
						activeBlockIndent = indent;
					}
					scanSegmentForRules(collector, rawLine, 'frontmatter', lineNumber, safeField);
				} else {
					scanSegmentForRules(collector, rawLine, 'frontmatter', lineNumber);
				}
			}
		}
	}

	// Include raw pre-mapping frontmatter flags if frontmatterFieldMap renamed them away
	if (input.extraFrontmatterFlags !== undefined) {
		for (const flag of input.extraFrontmatterFlags) {
			if (detectedFlags.has(flag)) {
				continue;
			}
			detectedFlags.add(flag);
			if (flag === 'draft:true') {
				recordFinding(collector, {
					category: 'REVIEW_FRONTMATTER_DRAFT',
					severity: 'review-required',
					locationKind: 'frontmatter',
					field: 'draft',
					summary: 'Source frontmatter marks this note as "draft: true". Confirm you intend to publish a draft.',
				});
			} else if (flag === 'publish:false') {
				recordFinding(collector, {
					category: 'REVIEW_FRONTMATTER_PUBLISH_FALSE',
					severity: 'review-required',
					locationKind: 'frontmatter',
					field: 'publish',
					summary: 'Source frontmatter marks this note as "publish: false". Confirm you intend to publish it.',
				});
			} else if (flag === 'private:true') {
				recordFinding(collector, {
					category: 'REVIEW_FRONTMATTER_PRIVATE',
					severity: 'review-required',
					locationKind: 'frontmatter',
					field: 'private',
					summary: 'Source frontmatter marks this note as "private: true". Confirm you intend to publish a private note.',
				});
			}
		}
	}

	// 3. Scan Markdown body & image alt text line-by-line
	for (let i = bodyStartIndex; i < lines.length; i += 1) {
		const rawLine = lines[i] ?? '';
		if (rawLine.length === 0) {
			continue;
		}
		const lineNumber = i + 1;

		// Scan image alt text explicitly (`![alt](url)` and `<img alt="...">`)
		let lineWithoutAlt = rawLine;
		MARKDOWN_IMAGE_ALT_PATTERN.lastIndex = 0;
		let imgMatch: RegExpExecArray | null = MARKDOWN_IMAGE_ALT_PATTERN.exec(rawLine);
		while (imgMatch !== null) {
			const altText = imgMatch[1] ?? '';
			if (altText.trim().length > 0) {
				scanSegmentForRules(collector, altText, 'image-alt', lineNumber);
			}
			imgMatch = MARKDOWN_IMAGE_ALT_PATTERN.exec(rawLine);
		}
		if (rawLine.includes('![')) {
			lineWithoutAlt = lineWithoutAlt.replace(MARKDOWN_IMAGE_ALT_PATTERN, (full, alt: string) => (
				full.replace(`![${alt}]`, '![]')
			));
		}

		if (rawLine.includes('<img') || rawLine.includes('<IMG')) {
			HTML_IMAGE_ALT_PATTERN.lastIndex = 0;
			let htmlImgMatch: RegExpExecArray | null = HTML_IMAGE_ALT_PATTERN.exec(rawLine);
			while (htmlImgMatch !== null) {
				const altText = htmlImgMatch[1] ?? htmlImgMatch[2] ?? '';
				if (altText.trim().length > 0) {
					scanSegmentForRules(collector, altText, 'image-alt', lineNumber);
				}
				htmlImgMatch = HTML_IMAGE_ALT_PATTERN.exec(rawLine);
			}
			lineWithoutAlt = lineWithoutAlt.replace(HTML_IMAGE_ALT_PATTERN, '<img alt=""');
		}

		scanSegmentForRules(collector, lineWithoutAlt, 'body', lineNumber);
	}

	const findings: readonly SafetyFinding[] = [...collector.blocking, ...collector.review];
	return {
		scannerVersion: PRE_PUBLISH_SAFETY_SCANNER_VERSION,
		findings,
		blockingFindings: [...collector.blocking],
		reviewFindings: [...collector.review],
		truncated: collector.truncated,
		safetyReviewHash: computeSafetyReviewHash(findings),
	};
}

export interface BatchAssetFilenameScanInput {
	readonly targetRepoPath: PosixRelativePath;
	readonly sourceVaultPath?: PosixRelativePath;
}

export function scanOutboundPublicationBatch(
	inputs: readonly OutboundSafetyScanInput[],
	batchAssets?: readonly BatchAssetFilenameScanInput[],
): OutboundSafetyScanResult {
	const blockingFindings: SafetyFinding[] = [];
	const reviewFindings: SafetyFinding[] = [];
	let truncated = false;

	const sortedInputs = [...inputs].sort((left, right) => (
		left.filePath < right.filePath ? -1 : left.filePath > right.filePath ? 1 : 0
	));

	for (const item of sortedInputs) {
		const res = scanOutboundPublicationContent(item);
		blockingFindings.push(...res.blockingFindings);
		reviewFindings.push(...res.reviewFindings);
		if (res.truncated) {
			truncated = true;
		}
	}

	if (batchAssets !== undefined && batchAssets.length > 0) {
		const sortedAssets = [...batchAssets].sort((left, right) => (
			left.targetRepoPath < right.targetRepoPath ? -1 : left.targetRepoPath > right.targetRepoPath ? 1 : 0
		));
		for (const asset of sortedAssets) {
			const collector = createCollector(asset.targetRepoPath);
			scanSegmentForRules(collector, asset.targetRepoPath, 'filename');
			if (asset.sourceVaultPath !== undefined) {
				scanSegmentForRules(collector, asset.sourceVaultPath, 'filename');
			}
			blockingFindings.push(...collector.blocking);
			reviewFindings.push(...collector.review);
			if (collector.truncated) {
				truncated = true;
			}
		}
	}

	const findings: readonly SafetyFinding[] = [...blockingFindings, ...reviewFindings];
	return {
		scannerVersion: PRE_PUBLISH_SAFETY_SCANNER_VERSION,
		findings,
		blockingFindings,
		reviewFindings,
		truncated,
		safetyReviewHash: computeSafetyReviewHash(findings),
	};
}
