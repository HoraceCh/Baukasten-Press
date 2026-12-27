import {
	asGitCommitSha1,
	asIsoUtcTimestamp,
	isGitCommitSha1,
	isIsoUtcTimestamp,
	type GitCommitSha1,
	type IsoUtcTimestamp,
} from '../domain/v422-types';
import type {
	PublicationIndexRecordV1,
	PublicationIndexRecordV2,
	VerifiedLiveEvidenceV2,
} from './publication-index';
import {
	hasBidiOrInvisibleChar,
	hasControlCharacter,
	hasUnsafeKeysDeep,
	isPlainRecord,
	isSafeHttpsUrl,
	isValidGitHubRepoSlug,
	sanitizeErrorSummary,
} from './v422-security';

export const DEFAULT_GITHUB_PAGES_ENVIRONMENT = 'github-pages';

export const ALLOWED_BEACON_RELATIVE_PATHS = [
	'__baukasten/release.json',
	'baukasten/release.json',
] as const;

export type BeaconRelativePath = (typeof ALLOWED_BEACON_RELATIVE_PATHS)[number];

export interface DeploymentVerificationConfigV1 {
	readonly enabled: boolean;
	readonly provider: 'github-pages';
	readonly siteOriginUrl: string;
	readonly githubEnvironment: string;
	readonly beaconRelativePath: BeaconRelativePath;
}

export type VerificationTarget =
	| {
		readonly kind: 'none';
		readonly reason: 'no-record-or-pending' | 'missing-pr-head-sha' | 'no-commit-sha';
	}
	| {
		readonly kind: 'pr-head';
		readonly commitSha: GitCommitSha1;
		readonly prNumber: number | null;
	}
	| {
		readonly kind: 'merged-commit';
		readonly commitSha: GitCommitSha1;
	};

export type CiObservationStatus =
	| 'queued'
	| 'in_progress'
	| 'success'
	| 'failure'
	| 'neutral-or-none'
	| 'permission-missing'
	| 'unavailable';

export interface CiObservationItem {
	readonly source: 'check-run' | 'commit-status';
	readonly name: string;
	readonly status: 'queued' | 'in_progress' | 'success' | 'failure' | 'neutral' | 'unavailable';
	readonly conclusion: string | null;
	readonly detailsUrl?: string;
}

export interface CiObservationResult {
	readonly status: CiObservationStatus;
	readonly observedCommitSha: GitCommitSha1;
	readonly targetKind: 'merged-commit' | 'pr-head';
	readonly observedAt: IsoUtcTimestamp;
	readonly checkRuns: {
		readonly ok: boolean;
		readonly httpStatus: number | null;
		readonly count: number;
		readonly truncated: boolean;
	};
	readonly commitStatus: {
		readonly ok: boolean;
		readonly httpStatus: number | null;
		readonly count: number;
	};
	readonly failingNames: readonly string[];
	readonly items: readonly CiObservationItem[];
	readonly missingCapabilities?: readonly ('checks' | 'commit-statuses')[];
	readonly message?: string;
}

export type LiveVerificationStatus =
	| 'verified-live'
	| 'pending-deployment'
	| 'deployment-failed'
	| 'superseded'
	| 'verification-mismatch'
	| 'permission-missing'
	| 'not-eligible'
	| 'unavailable';

export type LiveVerificationReasonCode =
	| 'VERIFIED'
	| 'NO_DEPLOYMENT_FOUND'
	| 'DEPLOYMENT_PENDING'
	| 'DEPLOYMENT_FAILED'
	| 'DEPLOYMENT_INACTIVE'
	| 'SUPERSEDED_BEFORE_VERIFY'
	| 'ENVIRONMENT_URL_MISMATCH'
	| 'VERIFICATION_MISMATCH'
	| 'PERMISSION_MISSING'
	| 'NOT_ELIGIBLE_OPEN_PR'
	| 'NOT_ELIGIBLE_UNCONFIGURED'
	| 'NOT_ELIGIBLE_NO_COMMIT'
	| 'UNAVAILABLE';

export interface ReleaseBeaconV1 {
	readonly schemaVersion: 1;
	readonly commitSha: GitCommitSha1;
	readonly treeSha?: GitCommitSha1;
	readonly releaseId?: string;
	readonly builtAt?: IsoUtcTimestamp;
}

export interface LayerADeploymentResult {
	readonly status:
		| 'ready'
		| 'pending-deployment'
		| 'deployment-failed'
		| 'superseded'
		| 'verification-mismatch'
		| 'permission-missing'
		| 'unavailable';
	readonly reasonCode: LiveVerificationReasonCode;
	readonly deploymentId?: number;
	readonly environment: string;
	readonly deploymentState?: string;
	readonly observedCommitSha?: GitCommitSha1;
	readonly environmentUrl?: string;
	readonly message?: string;
}

export interface LiveVerificationResult {
	readonly status: LiveVerificationStatus;
	readonly reasonCode: LiveVerificationReasonCode;
	readonly targetRepo: string;
	readonly expectedCommitSha: GitCommitSha1 | null;
	readonly expectedTreeSha?: GitCommitSha1;
	readonly environment: string;
	readonly deploymentId?: number;
	readonly deploymentState?: string;
	readonly environmentUrl?: string;
	readonly beaconUrl?: string;
	readonly beaconSchemaVersion?: 1;
	readonly observedCommitSha?: GitCommitSha1;
	readonly observedTreeSha?: GitCommitSha1;
	readonly treeShaVerified: boolean;
	readonly observedReleaseId?: string;
	readonly observedBuiltAt?: IsoUtcTimestamp;
	readonly verifiedAt: IsoUtcTimestamp;
	readonly message?: string;
}

export interface SessionVerifiedEntry {
	readonly commitSha: GitCommitSha1;
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly remotePath: string;
	readonly environment: string;
	readonly environmentUrl: string;
	readonly beaconUrl: string;
	readonly verifiedAt: IsoUtcTimestamp;
	readonly releaseId?: string;
	readonly builtAt?: IsoUtcTimestamp;
	readonly treeShaVerified: boolean;
}

export interface DeploymentObservationSnapshot {
	readonly target: VerificationTarget;
	readonly ci: {
		readonly state: 'not-checked' | 'loading' | 'loaded';
		readonly result?: CiObservationResult;
	};
	readonly live: {
		readonly state: 'not-checked' | 'loading' | 'loaded';
		readonly result?: LiveVerificationResult;
	};
	readonly lastVerifiedLive: VerifiedLiveEvidenceV2 | null;
	readonly isVerifiedLiveFresh: boolean;
	readonly verifiedSource: 'persisted' | 'session-only' | 'none';
	readonly persistenceStatus: 'idle' | 'persisted' | 'failed';
	readonly persistenceWarning: string | null;
	readonly lastVerifiedInSession?: SessionVerifiedEntry;
	readonly isSessionVerificationStale: boolean;
	readonly sourceChangedFromBaseline: boolean;
}

export interface CiEndpointObservationInput {
	readonly ok: boolean;
	readonly httpStatus: number | null;
	readonly kind: 'ok' | 'permission-missing' | 'unavailable';
	readonly count?: number;
	readonly truncated?: boolean;
	readonly message?: string;
}

export interface AggregateCiObservationInput {
	readonly targetRepo?: string;
	readonly observedCommitSha: GitCommitSha1;
	readonly targetKind: 'merged-commit' | 'pr-head';
	readonly observedAt: IsoUtcTimestamp;
	readonly checkRuns: CiEndpointObservationInput & {
		readonly items?: readonly unknown[];
		readonly reportedTotalCount?: number | null;
	};
	readonly commitStatus: CiEndpointObservationInput & {
		readonly combinedState?: unknown;
		readonly statuses?: readonly unknown[];
	};
}

const ASCII_NON_SPACE_PATTERN = /^[\x21-\x7e]+$/;
const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PERCENT_ENCODED_PATH_SEPARATOR_PATTERN = /(?:%2e|%2f|%5c)/i;
const EXPLICIT_HTTPS_PORT_PATTERN = /^https:\/\/[^/?#]*:\d/i;

const RESERVED_HOSTNAME_SUFFIXES = [
	'.localhost',
	'.local',
	'.internal',
	'.home.arpa',
	'.localhost.localdomain',
] as const;

const BLOCKED_EXACT_HOSTNAMES: ReadonlySet<string> = new Set([
	'localhost',
	'api.github.com',
	'raw.githubusercontent.com',
]);

const DEPLOYMENT_CONFIG_KEYS: readonly string[] = [
	'enabled',
	'provider',
	'siteOriginUrl',
	'githubEnvironment',
	'beaconRelativePath',
];

const RELEASE_BEACON_REQUIRED_KEYS: readonly string[] = ['schemaVersion', 'commitSha'];
const RELEASE_BEACON_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	'schemaVersion',
	'commitSha',
	'treeSha',
	'releaseId',
	'builtAt',
]);

const QUEUED_CHECK_STATUSES: ReadonlySet<string> = new Set([
	'queued',
	'waiting',
	'requested',
	'pending',
]);

const FAILURE_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
	'failure',
	'timed_out',
	'cancelled',
	'action_required',
	'startup_failure',
	'stale',
]);

const NEUTRAL_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
	'neutral',
	'skipped',
]);

const ALLOWED_COMMIT_STATUS_EMPTY_STATES: ReadonlySet<string> = new Set([
	'pending',
	'success',
]);

const FAILURE_COMMIT_STATUS_EMPTY_STATES: ReadonlySet<string> = new Set([
	'failure',
	'error',
]);

export function sanitizeDisplayText(raw: string, maxLength = 160): string {
	let out = '';
	for (let index = 0; index < raw.length; index += 1) {
		const code = raw.charCodeAt(index);
		out += code <= 0x1f || code === 0x7f ? ' ' : (raw[index] ?? '');
	}
	const collapsed = out.replace(/\s+/g, ' ').trim();
	if (maxLength <= 0 || collapsed.length <= maxLength) {
		return collapsed;
	}
	if (maxLength < 4) {
		return collapsed.slice(0, maxLength);
	}
	return `${collapsed.slice(0, maxLength - 3).trimEnd()}...`;
}

export function isValidSiteBase(value: unknown): value is string {
	if (typeof value !== 'string' || !value.startsWith('/')) {
		return false;
	}
	if (
		hasControlCharacter(value)
		|| hasBidiOrInvisibleChar(value)
		|| /\s/.test(value)
		|| value.includes('\\')
		|| value.includes('?')
		|| value.includes('#')
		|| value.includes('//')
		|| PERCENT_ENCODED_PATH_SEPARATOR_PATTERN.test(value)
	) {
		return false;
	}
	for (const segment of value.split('/')) {
		if (segment === '.' || segment === '..') {
			return false;
		}
	}
	return true;
}

export function normalizeSiteBaseForUrl(siteBase: string): string {
	if (!isValidSiteBase(siteBase)) {
		throw new TypeError('siteBase must be a valid leading-slash path without traversal or encoded separators.');
	}
	return siteBase.endsWith('/') ? siteBase : `${siteBase}/`;
}

export function isSafeGitHubRepoUrl(raw: unknown, targetRepo: string): boolean {
	if (typeof raw !== 'string' || !isValidGitHubRepoSlug(targetRepo) || !isSafeHttpsUrl(raw, 'github.com')) {
		return false;
	}
	try {
		const parsed = new URL(raw);
		return parsed.pathname.toLowerCase().startsWith(`/${targetRepo.toLowerCase()}/`);
	} catch {
		return false;
	}
}

export function validateSiteOriginUrl(
	raw: unknown,
): { readonly ok: true; readonly origin: string } | { readonly ok: false; readonly error: string } {
	if (typeof raw !== 'string' || raw.length === 0) {
		return { ok: false, error: 'Site origin URL must be a non-empty HTTPS origin.' };
	}
	if (raw.length > 255) {
		return { ok: false, error: 'Site origin URL must be 255 characters or fewer.' };
	}
	if (raw.trim() !== raw || hasControlCharacter(raw) || /\s/.test(raw)) {
		return { ok: false, error: 'Site origin URL cannot contain whitespace or control characters.' };
	}
	if (
		raw.includes('\\')
		|| raw.includes('?')
		|| raw.includes('#')
		|| raw.includes('@')
		|| raw.endsWith('/')
		|| !ASCII_NON_SPACE_PATTERN.test(raw)
	) {
		return {
			ok: false,
			error: 'Site origin URL must be an ASCII HTTPS origin without credentials, path, query, fragment, or trailing slash.',
		};
	}

	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return { ok: false, error: 'Site origin URL is not a valid URL.' };
	}

	if (
		parsed.protocol !== 'https:'
		|| parsed.username !== ''
		|| parsed.password !== ''
		|| parsed.port !== ''
		|| parsed.pathname !== '/'
		|| parsed.search !== ''
		|| parsed.hash !== ''
		|| raw !== parsed.origin
	) {
		return {
			ok: false,
			error: 'Site origin URL must match canonical lowercase https://hostname origin with default port only.',
		};
	}

	const hostname = parsed.hostname;
	if (
		hostname.length === 0
		|| hostname.length > 253
		|| hostname.startsWith('.')
		|| hostname.endsWith('.')
		|| hostname.includes('%')
		|| hostname.includes('..')
		|| !hostname.includes('.')
	) {
		return { ok: false, error: 'Site origin URL must use a multi-label DNS hostname.' };
	}

	if (
		BLOCKED_EXACT_HOSTNAMES.has(hostname)
		|| RESERVED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
	) {
		return { ok: false, error: 'Site origin URL hostname is not permitted for live verification.' };
	}

	if (
		IPV4_LITERAL_PATTERN.test(hostname)
		|| hostname.startsWith('[')
		|| hostname.endsWith(']')
		|| hostname.includes(':')
	) {
		return { ok: false, error: 'Site origin URL cannot use IP address literals.' };
	}

	for (const label of hostname.split('.')) {
		if (!DNS_LABEL_PATTERN.test(label)) {
			return { ok: false, error: 'Site origin URL hostname contains an invalid DNS label.' };
		}
	}

	return { ok: true, origin: parsed.origin };
}

export function isValidGitHubEnvironment(raw: unknown): raw is string {
	return (
		typeof raw === 'string'
		&& raw.length > 0
		&& raw.length <= 255
		&& raw.trim() === raw
		&& !hasControlCharacter(raw)
	);
}

export function isValidBeaconRelativePath(raw: unknown): raw is BeaconRelativePath {
	return raw === '__baukasten/release.json' || raw === 'baukasten/release.json';
}

export function isValidReleaseId(raw: unknown): raw is string {
	return typeof raw === 'string' && RELEASE_ID_PATTERN.test(raw);
}

export function parseDeploymentVerificationConfigV1(raw: unknown): DeploymentVerificationConfigV1 {
	if (hasUnsafeKeysDeep(raw) || !isPlainRecord(raw)) {
		throw new TypeError('Deployment verification config must be a plain object without unsafe keys.');
	}
	const actualKeys = Object.keys(raw);
	if (
		actualKeys.length !== DEPLOYMENT_CONFIG_KEYS.length
		|| !DEPLOYMENT_CONFIG_KEYS.every((key) => Object.prototype.hasOwnProperty.call(raw, key))
	) {
		throw new TypeError('Deployment verification config must contain exact schema v1 fields.');
	}
	if (typeof raw.enabled !== 'boolean') {
		throw new TypeError('Deployment verification enabled must be a boolean.');
	}
	if (raw.provider !== 'github-pages') {
		throw new TypeError('Deployment verification provider must be github-pages.');
	}
	if (typeof raw.siteOriginUrl !== 'string') {
		throw new TypeError('Deployment verification siteOriginUrl must be a string.');
	}
	if (raw.enabled) {
		const validated = validateSiteOriginUrl(raw.siteOriginUrl);
		if (!validated.ok) {
			throw new TypeError(validated.error);
		}
	} else if (raw.siteOriginUrl !== '') {
		const validated = validateSiteOriginUrl(raw.siteOriginUrl);
		if (!validated.ok) {
			throw new TypeError(validated.error);
		}
	}
	if (!isValidGitHubEnvironment(raw.githubEnvironment)) {
		throw new TypeError('Deployment verification githubEnvironment must be a non-empty trimmed string.');
	}
	if (!isValidBeaconRelativePath(raw.beaconRelativePath)) {
		throw new TypeError('Deployment verification beaconRelativePath must be __baukasten/release.json or baukasten/release.json.');
	}

	return {
		enabled: raw.enabled,
		provider: 'github-pages',
		siteOriginUrl: raw.siteOriginUrl,
		githubEnvironment: raw.githubEnvironment,
		beaconRelativePath: raw.beaconRelativePath,
	};
}

export function resolveBeaconUrl(
	siteOriginUrl: string,
	siteBase: string,
	beaconRelativePath: BeaconRelativePath,
): string {
	const originResult = validateSiteOriginUrl(siteOriginUrl);
	if (!originResult.ok) {
		throw new TypeError(originResult.error);
	}
	if (!isValidBeaconRelativePath(beaconRelativePath)) {
		throw new TypeError('Beacon relative path is not allowed.');
	}
	const normalizedBase = normalizeSiteBaseForUrl(siteBase);
	const expectedPathname = `${normalizedBase}${beaconRelativePath}`;
	const url = new URL(expectedPathname, originResult.origin);

	if (
		url.protocol !== 'https:'
		|| url.origin !== originResult.origin
		|| url.port !== ''
		|| url.username !== ''
		|| url.password !== ''
		|| url.pathname !== expectedPathname
		|| url.search !== ''
		|| url.hash !== ''
	) {
		throw new TypeError('Resolved release beacon URL failed origin or path invariants.');
	}

	return url.href;
}

export function validateEnvironmentUrl(
	rawUrl: unknown,
	validatedSiteOriginUrl: string,
	siteBase: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string } {
	const originResult = validateSiteOriginUrl(validatedSiteOriginUrl);
	if (!originResult.ok) {
		return { ok: false, error: originResult.error };
	}
	if (!isValidSiteBase(siteBase)) {
		return { ok: false, error: 'Configured siteBase is invalid.' };
	}
	if (
		typeof rawUrl !== 'string'
		|| rawUrl.length === 0
		|| rawUrl.trim() !== rawUrl
		|| hasControlCharacter(rawUrl)
		|| rawUrl.includes('\\')
		|| PERCENT_ENCODED_PATH_SEPARATOR_PATTERN.test(rawUrl)
		|| EXPLICIT_HTTPS_PORT_PATTERN.test(rawUrl)
		|| !isSafeHttpsUrl(rawUrl)
	) {
		return { ok: false, error: 'GitHub deployment environment URL is not a safe HTTPS URL.' };
	}

	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return { ok: false, error: 'GitHub deployment environment URL could not be parsed.' };
	}

	if (
		parsed.protocol !== 'https:'
		|| parsed.port !== ''
		|| parsed.username !== ''
		|| parsed.password !== ''
		|| parsed.search !== ''
		|| parsed.hash !== ''
	) {
		return { ok: false, error: 'GitHub deployment environment URL cannot contain port, credentials, query, or fragment.' };
	}

	if (parsed.origin !== originResult.origin) {
		return { ok: false, error: 'GitHub deployment environment URL origin does not match configured site origin.' };
	}

	const normalizedBase = normalizeSiteBaseForUrl(siteBase);
	const envPathWithSlash = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
	if (!envPathWithSlash.startsWith(normalizedBase)) {
		return { ok: false, error: 'GitHub deployment environment URL path is outside configured site base path.' };
	}

	return { ok: true, url: parsed.href };
}

export function parseReleaseBeaconV1(
	raw: unknown,
): { readonly ok: true; readonly beacon: ReleaseBeaconV1 } | { readonly ok: false; readonly error: string } {
	if (hasUnsafeKeysDeep(raw) || !isPlainRecord(raw)) {
		return { ok: false, error: 'Release beacon must be a plain JSON object without unsafe keys.' };
	}
	const actualKeys = Object.keys(raw);
	if (
		!RELEASE_BEACON_REQUIRED_KEYS.every((key) => Object.prototype.hasOwnProperty.call(raw, key))
		|| actualKeys.some((key) => !RELEASE_BEACON_ALLOWED_KEYS.has(key))
	) {
		return { ok: false, error: 'Release beacon has missing required fields or unexpected extra fields.' };
	}
	if (raw.schemaVersion !== 1) {
		return { ok: false, error: 'Release beacon schemaVersion must be 1.' };
	}
	if (!isGitCommitSha1(raw.commitSha)) {
		return { ok: false, error: 'Release beacon commitSha must be a 40-char lowercase hex SHA-1.' };
	}

	let treeSha: GitCommitSha1 | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'treeSha')) {
		if (!isGitCommitSha1(raw.treeSha)) {
			return { ok: false, error: 'Release beacon treeSha must be a 40-char lowercase hex SHA-1.' };
		}
		treeSha = asGitCommitSha1(raw.treeSha);
	}

	let releaseId: string | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'releaseId')) {
		if (!isValidReleaseId(raw.releaseId)) {
			return { ok: false, error: 'Release beacon releaseId contains invalid characters or exceeds 128 bytes.' };
		}
		releaseId = raw.releaseId;
	}

	let builtAt: IsoUtcTimestamp | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'builtAt')) {
		if (!isIsoUtcTimestamp(raw.builtAt)) {
			return { ok: false, error: 'Release beacon builtAt must be a strict UTC ISO-8601 timestamp (.sssZ).' };
		}
		builtAt = asIsoUtcTimestamp(raw.builtAt);
	}

	const beacon: ReleaseBeaconV1 = {
		schemaVersion: 1,
		commitSha: asGitCommitSha1(raw.commitSha),
		...(treeSha !== undefined ? { treeSha } : {}),
		...(releaseId !== undefined ? { releaseId } : {}),
		...(builtAt !== undefined ? { builtAt } : {}),
	};

	return { ok: true, beacon };
}

export function resolveVerificationTarget(
	record: PublicationIndexRecordV1 | PublicationIndexRecordV2 | null,
): VerificationTarget {
	if (record === null || record.pendingPublish !== undefined) {
		return { kind: 'none', reason: 'no-record-or-pending' };
	}

	if (record.lastPrNumber !== null || record.prHeadSha !== null || record.prBranch !== null) {
		if (record.prHeadSha !== null && isGitCommitSha1(record.prHeadSha)) {
			return {
				kind: 'pr-head',
				commitSha: asGitCommitSha1(record.prHeadSha),
				prNumber: record.lastPrNumber,
			};
		}
		return { kind: 'none', reason: 'missing-pr-head-sha' };
	}

	if (record.lastCommitSha !== null && isGitCommitSha1(record.lastCommitSha)) {
		return {
			kind: 'merged-commit',
			commitSha: asGitCommitSha1(record.lastCommitSha),
		};
	}

	return { kind: 'none', reason: 'no-commit-sha' };
}

interface ParsedCheckRunCandidate {
	readonly dedupeKey: string;
	readonly id: number;
	readonly timestampMs: number;
	readonly item: CiObservationItem;
}

function parseFiniteTimestampMs(value: unknown): number {
	if (typeof value !== 'string' || value.length === 0) {
		return Number.NEGATIVE_INFINITY;
	}
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function resolveCheckRunAppKey(rawApp: unknown): string {
	if (!isPlainRecord(rawApp)) {
		return 'app:unknown';
	}
	if (typeof rawApp.id === 'number' && Number.isSafeInteger(rawApp.id) && rawApp.id >= 0) {
		return `appId:${rawApp.id}`;
	}
	if (typeof rawApp.slug === 'string' && rawApp.slug.trim().length > 0) {
		return `appSlug:${rawApp.slug.trim().toLowerCase()}`;
	}
	return 'app:unknown';
}

function pickSafeCiDetailsUrl(rawCandidates: readonly unknown[], targetRepo?: string): string | undefined {
	for (const candidate of rawCandidates) {
		if (typeof candidate !== 'string' || candidate.length === 0) {
			continue;
		}
		const valid = targetRepo !== undefined
			? isSafeGitHubRepoUrl(candidate, targetRepo)
			: isSafeHttpsUrl(candidate, 'github.com');
		if (valid) {
			return candidate;
		}
	}
	return undefined;
}

function mapCheckRunState(
	rawStatus: unknown,
	rawConclusion: unknown,
): { readonly status: CiObservationItem['status']; readonly conclusion: string | null } {
	if (typeof rawStatus !== 'string') {
		return { status: 'unavailable', conclusion: null };
	}
	if (QUEUED_CHECK_STATUSES.has(rawStatus)) {
		return { status: 'queued', conclusion: null };
	}
	if (rawStatus === 'in_progress') {
		return { status: 'in_progress', conclusion: null };
	}
	if (rawStatus === 'completed') {
		if (rawConclusion === 'success') {
			return { status: 'success', conclusion: 'success' };
		}
		if (typeof rawConclusion === 'string' && NEUTRAL_CHECK_CONCLUSIONS.has(rawConclusion)) {
			return { status: 'neutral', conclusion: rawConclusion };
		}
		if (typeof rawConclusion === 'string' && FAILURE_CHECK_CONCLUSIONS.has(rawConclusion)) {
			return { status: 'failure', conclusion: rawConclusion };
		}
		return {
			status: 'unavailable',
			conclusion: typeof rawConclusion === 'string' ? sanitizeDisplayText(rawConclusion, 64) : null,
		};
	}
	return { status: 'unavailable', conclusion: null };
}

function shouldReplaceCheckRun(existing: ParsedCheckRunCandidate, candidate: ParsedCheckRunCandidate): boolean {
	if (candidate.id !== existing.id) {
		return candidate.id > existing.id;
	}
	if (candidate.timestampMs !== existing.timestampMs) {
		return candidate.timestampMs > existing.timestampMs;
	}
	return false;
}

export function aggregateCiObservation(input: AggregateCiObservationInput): CiObservationResult {
	const dedupedCheckRuns = new Map<string, ParsedCheckRunCandidate>();
	const statusItems: CiObservationItem[] = [];
	const missingCapabilities: ('checks' | 'commit-statuses')[] = [];
	const messageParts: string[] = [];

	let hasMalformedData = false;
	let hasAnomalousEmptyStatusFailure = false;

	if (input.checkRuns.kind === 'permission-missing') {
		missingCapabilities.push('checks');
		if (input.checkRuns.message) {
			messageParts.push(sanitizeErrorSummary(input.checkRuns.message));
		}
	} else if (input.checkRuns.kind === 'unavailable') {
		if (input.checkRuns.message) {
			messageParts.push(sanitizeErrorSummary(input.checkRuns.message));
		}
	}

	if (input.commitStatus.kind === 'permission-missing') {
		missingCapabilities.push('commit-statuses');
		if (input.commitStatus.message) {
			messageParts.push(sanitizeErrorSummary(input.commitStatus.message));
		}
	} else if (input.commitStatus.kind === 'unavailable') {
		if (input.commitStatus.message) {
			messageParts.push(sanitizeErrorSummary(input.commitStatus.message));
		}
	}

	let rawCheckRunCount = input.checkRuns.count ?? 0;
	if (input.checkRuns.ok) {
		if (input.checkRuns.items !== undefined) {
			if (!Array.isArray(input.checkRuns.items)) {
				hasMalformedData = true;
			} else {
				rawCheckRunCount = input.checkRuns.items.length;
				for (const rawItem of input.checkRuns.items) {
					if (!isPlainRecord(rawItem) || typeof rawItem.name !== 'string' || rawItem.name.trim().length === 0) {
						hasMalformedData = true;
						continue;
					}
					const sanitizedName = sanitizeDisplayText(rawItem.name, 160);
					const mapped = mapCheckRunState(rawItem.status, rawItem.conclusion);
					const detailsUrl = pickSafeCiDetailsUrl([rawItem.html_url, rawItem.details_url], input.targetRepo);
					const candidateId = typeof rawItem.id === 'number' && Number.isSafeInteger(rawItem.id) && rawItem.id > 0
						? rawItem.id
						: 0;
					const completedMs = parseFiniteTimestampMs(rawItem.completed_at);
					const startedMs = parseFiniteTimestampMs(rawItem.started_at);
					const timestampMs = completedMs !== Number.NEGATIVE_INFINITY ? completedMs : startedMs;
					const dedupeKey = `${resolveCheckRunAppKey(rawItem.app)}\0${rawItem.name.trim().toLowerCase()}`;

					const candidate: ParsedCheckRunCandidate = {
						dedupeKey,
						id: candidateId,
						timestampMs,
						item: {
							source: 'check-run',
							name: sanitizedName,
							status: mapped.status,
							conclusion: mapped.conclusion,
							...(detailsUrl !== undefined ? { detailsUrl } : {}),
						},
					};

					const existing = dedupedCheckRuns.get(dedupeKey);
					if (existing === undefined || shouldReplaceCheckRun(existing, candidate)) {
						dedupedCheckRuns.set(dedupeKey, candidate);
					}
				}
			}
		}
	}

	let rawCommitStatusCount = input.commitStatus.count ?? 0;
	if (input.commitStatus.ok) {
		if (input.commitStatus.statuses !== undefined) {
			if (!Array.isArray(input.commitStatus.statuses)) {
				hasMalformedData = true;
			} else {
				rawCommitStatusCount = input.commitStatus.statuses.length;
				if (input.commitStatus.statuses.length === 0) {
					const combined = input.commitStatus.combinedState;
					if (typeof combined === 'string') {
						if (FAILURE_COMMIT_STATUS_EMPTY_STATES.has(combined)) {
							hasAnomalousEmptyStatusFailure = true;
							messageParts.push('GitHub reported a combined failing commit status without individual status entries.');
						} else if (!ALLOWED_COMMIT_STATUS_EMPTY_STATES.has(combined)) {
							hasMalformedData = true;
						}
					} else if (combined !== undefined && combined !== null) {
						hasMalformedData = true;
					}
				} else {
					for (const rawStatus of input.commitStatus.statuses) {
						if (!isPlainRecord(rawStatus) || typeof rawStatus.context !== 'string' || rawStatus.context.trim().length === 0) {
							hasMalformedData = true;
							continue;
						}
						const name = sanitizeDisplayText(rawStatus.context, 160);
						const detailsUrl = pickSafeCiDetailsUrl([rawStatus.target_url], input.targetRepo);
						let mappedStatus: CiObservationItem['status'];
						let conclusion: string | null = null;
						if (rawStatus.state === 'success') {
							mappedStatus = 'success';
							conclusion = 'success';
						} else if (rawStatus.state === 'pending') {
							mappedStatus = 'queued';
						} else if (rawStatus.state === 'failure' || rawStatus.state === 'error') {
							mappedStatus = 'failure';
							conclusion = rawStatus.state;
						} else {
							mappedStatus = 'unavailable';
							conclusion = typeof rawStatus.state === 'string' ? sanitizeDisplayText(rawStatus.state, 64) : null;
						}
						statusItems.push({
							source: 'commit-status',
							name,
							status: mappedStatus,
							conclusion,
							...(detailsUrl !== undefined ? { detailsUrl } : {}),
						});
					}
				}
			}
		}
	}

	const checkRunItems = Array.from(dedupedCheckRuns.values(), (entry) => entry.item);
	const items: CiObservationItem[] = [...checkRunItems, ...statusItems];
	const failingNames = items.filter((item) => item.status === 'failure').map((item) => item.name);

	const reportedTotal = input.checkRuns.reportedTotalCount;
	const truncated = input.checkRuns.truncated === true
		|| (typeof reportedTotal === 'number' && Number.isFinite(reportedTotal) && reportedTotal > rawCheckRunCount);

	if (truncated) {
		messageParts.push('GitHub returned more check runs than the bounded observation limit.');
	}
	if (hasMalformedData) {
		messageParts.push('GitHub returned malformed CI status data.');
	}

	let status: CiObservationStatus;
	if (items.some((item) => item.status === 'failure')) {
		status = 'failure';
	} else if (missingCapabilities.length > 0) {
		status = 'permission-missing';
	} else if (
		input.checkRuns.kind === 'unavailable'
		|| input.commitStatus.kind === 'unavailable'
		|| truncated
		|| hasMalformedData
		|| hasAnomalousEmptyStatusFailure
		|| items.some((item) => item.status === 'unavailable')
	) {
		status = 'unavailable';
	} else if (items.some((item) => item.status === 'in_progress')) {
		status = 'in_progress';
	} else if (items.some((item) => item.status === 'queued')) {
		status = 'queued';
	} else if (
		input.checkRuns.ok
		&& input.commitStatus.ok
		&& !truncated
		&& items.length > 0
		&& items.some((item) => item.status === 'success')
	) {
		status = 'success';
	} else {
		status = 'neutral-or-none';
	}

	const message = messageParts.length > 0 ? sanitizeErrorSummary(messageParts.join(' ')) : undefined;

	return {
		status,
		observedCommitSha: input.observedCommitSha,
		targetKind: input.targetKind,
		observedAt: input.observedAt,
		checkRuns: {
			ok: input.checkRuns.ok,
			httpStatus: input.checkRuns.httpStatus,
			count: rawCheckRunCount,
			truncated,
		},
		commitStatus: {
			ok: input.commitStatus.ok,
			httpStatus: input.commitStatus.httpStatus,
			count: rawCommitStatusCount,
		},
		failingNames,
		items,
		...(missingCapabilities.length > 0 ? { missingCapabilities } : {}),
		...(message !== undefined ? { message } : {}),
	};
}
