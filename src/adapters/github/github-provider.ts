import {
	deriveBranchSlug,
	deriveDefaultBatchPrBranch,
	isValidBatchPrBranch,
	posixExtname,
} from '../../domain/astro-paths';
import {
	GIT_SHA1_PATTERN,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	base64ToBytes,
	bytesToBase64,
	gitBlobSha1Bytes,
	gitBlobSha1Text,
	isContentSha256,
	isGitBlobSha1,
	isGitCommitSha1,
	isPosixRelativePath,
	normalizeLfText,
	sha256Bytes,
	sha256Text,
	type GitBlobSha1,
	type GitCommitSha1,
	type IsoUtcTimestamp,
	type PosixRelativePath,
} from '../../domain/v422-types';
import {
	ConfirmationSessionRegistry,
	MAX_BATCH_NOTES,
	MAX_BATCH_NOTE_BYTES,
	MAX_BATCH_TOTAL_FILES,
	MAX_BATCH_TOTAL_MARKDOWN_BYTES,
	MAX_BATCH_TOTAL_MEDIA_BYTES,
	MAX_BATCH_TOTAL_UPLOAD_BYTES,
	detectBatchPathCollisions,
	hasControlCharacter,
	hasForbiddenOAuthScopes,
	hasUnsafeKeysDeep,
	isPlainRecord,
	isSafeBatchRepoTargetPath,
	isSafeDeletableMarkdownPath,
	isSafeHttpsUrl,
	isValidGitBranchName,
	isValidGitHubRepoSlug,
	safeRepoTargetPath,
	sanitizeErrorSummary,
	stripBidiAndControlChars,
	validateBatchCommitText,
	validateGitHubPatInput,
	type PublishConfirmationArtifactPin,
	type PublishConfirmationDeletePin,
} from '../../contracts/v422-security';
import {
	evaluateRemoteTreeMatch,
	type BatchAssetTransferSummary,
	type BatchCommitVerificationResult,
	type BatchNotePublishEntry,
	type BatchNoteSyncInput,
	type BatchPublishExecutionResult,
	type BatchPublishProgressEvent,
	type BatchReconcileResult,
	type BatchRemoteSyncNoteResult,
	type BatchRemoteSyncResult,
	type CommitVerificationResult,
	type GitHubBatchPublishPayload,
	type GitHubPublishPayload,
	type GitProviderErrorCode,
	type ManualReconcileOutcome,
	type PendingCommitVerificationContext,
	type PublishExecutionResult,
	type PublishProgressEvent,
	type PublishProgressPhase,
	type RecoveredBaselineCleanup,
	type RemoteMigrationOldFileStatus,
	type RemoteSyncStatus,
	type RemoteTreeAssetCollision,
	type RemoteTreeMatchResult,
	type RepositoryAccessCheckResult,
} from '../../contracts/git-provider';

export {
	evaluateRemoteTreeMatch,
	type RemoteTreeAssetCollision,
	type RemoteTreeMatchResult,
};
import {
	aggregateCiObservation,
	isValidGitHubEnvironment,
	isValidSiteBase,
	sanitizeDisplayText,
	validateEnvironmentUrl,
	validateSiteOriginUrl,
	type CiEndpointObservationInput,
	type CiObservationResult,
	type LayerADeploymentResult,
} from '../../contracts/deployment-verification';
import type {
	PublicationHistoryEntryV2,
	PublicationIndexRecordV1,
	PublicationIndexRecordV2,
	VerifiedLiveEvidenceV2,
} from '../../contracts/publication-index';
import {
	isRepositoryVisibility,
	resolveRepositoryVisibility,
	scanOutboundPublicationBatch,
	scanOutboundPublicationContent,
	type OutboundSafetyScanResult,
	type RepositoryVisibilityResolution,
} from '../../contracts/pre-publish-safety';
import { parseAstroSiteProfileV1, type AstroSiteProfileV1 } from '../../contracts/site-profile';
import type {
	ClockPort,
	GitHubObservationPort,
	GitProviderPort,
	HttpRequestOptions,
	HttpResponseData,
	HttpTransportPort,
} from '../../application/ports';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const GITHUB_API_HOST = 'api.github.com';
const MAX_GET_RETRIES = 2;
const RETRYABLE_GET_STATUSES = new Set([502, 503, 504]);
const MAX_RECONCILE_PAGES = 3;
const RECONCILE_PER_PAGE = 30;
const RECONCILE_LOOKBACK_GRACE_MS = 10 * 60 * 1000;
const MAX_COMPARE_AHEAD_BY = 250;
const MAX_CHECK_RUN_PAGES = 3;
const CHECK_RUNS_PER_PAGE = 100;
const DEPLOYMENTS_PER_PAGE = 30;
const LINK_NEXT_PATTERN = /<[^>]+>(?:\s*;\s*[^,;]+)*;\s*rel\s*=\s*"?next"?(?:\s*;|\s*,|$)/i;
const PENDING_DEPLOYMENT_STATES: ReadonlySet<string> = new Set([
	'queued',
	'in_progress',
	'pending',
	'waiting',
]);
const FAILED_DEPLOYMENT_STATES: ReadonlySet<string> = new Set([
	'failure',
	'error',
]);
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const SUPPORTED_BATCH_ASSET_EXTENSIONS: ReadonlySet<string> = new Set(['.jpg', '.jpeg', '.png']);

export const DEFAULT_GITHUB_USER_AGENT = 'Baukasten-Press/unknown';

const STRICT_USER_AGENT_VERSION_PATTERN = /^[0-9]+(?:\.[0-9]+){1,3}(?:-[A-Za-z0-9][A-Za-z0-9.-]*)?(?:\+[A-Za-z0-9][A-Za-z0-9.-]*)?$/;
const SAFE_USER_AGENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/+()-]*(?: [A-Za-z0-9._/+()-]+)*$/;

export function formatGitHubUserAgent(rawVersion: unknown): string {
	if (
		typeof rawVersion !== 'string'
		|| rawVersion.length < 1
		|| rawVersion.length > 64
		|| rawVersion.trim() !== rawVersion
		|| hasControlCharacter(rawVersion)
		|| !STRICT_USER_AGENT_VERSION_PATTERN.test(rawVersion)
	) {
		return DEFAULT_GITHUB_USER_AGENT;
	}
	return `Baukasten-Press/${rawVersion}`;
}

export function sanitizeUserAgent(raw: unknown): string {
	if (
		typeof raw !== 'string'
		|| raw.length < 1
		|| raw.length > 128
		|| raw.trim() !== raw
		|| hasControlCharacter(raw)
		|| !SAFE_USER_AGENT_PATTERN.test(raw)
	) {
		return DEFAULT_GITHUB_USER_AGENT;
	}
	return raw;
}

export function computeBlobUploadTimeoutMs(base64ByteLength: number): number {
	if (
		typeof base64ByteLength !== 'number'
		|| !Number.isFinite(base64ByteLength)
		|| base64ByteLength < 0
	) {
		throw new TypeError('base64ByteLength must be a non-negative finite number.');
	}
	if (base64ByteLength <= 1_048_576) {
		return 30_000;
	}
	if (base64ByteLength <= 5_242_880) {
		return 60_000;
	}
	if (base64ByteLength <= 10_485_760) {
		return 90_000;
	}
	return 120_000;
}

export class GitHubProviderError extends Error {
	public readonly code: GitProviderErrorCode;
	public readonly httpStatus?: number;
	public readonly forbiddenScopes?: readonly string[];

	public constructor(
		code: GitProviderErrorCode,
		message: string,
		options?: { readonly httpStatus?: number; readonly forbiddenScopes?: readonly string[] },
	) {
		super(sanitizeErrorSummary(message));
		this.name = 'GitHubProviderError';
		this.code = code;
		if (options?.httpStatus !== undefined) {
			this.httpStatus = options.httpStatus;
		}
		if (options?.forbiddenScopes !== undefined) {
			this.forbiddenScopes = options.forbiddenScopes;
		}
	}
}

interface ParsedRepoSlug {
	readonly owner: string;
	readonly repo: string;
	readonly encodedOwner: string;
	readonly encodedRepo: string;
}

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
	'__proto__',
	'constructor',
	'prototype',
]);

interface RemoteFileSnapshot {
	readonly blobSha: GitBlobSha1;
	readonly content: string;
}

interface PullRequestSummary {
	readonly number: number;
	readonly state: 'open' | 'closed';
	readonly merged: boolean;
	readonly mergedAt: string | null;
	readonly mergeCommitSha: GitCommitSha1 | null;
	readonly headRef: string | null;
	readonly headSha: GitCommitSha1 | null;
	readonly baseRef: string | null;
	readonly baseSha: GitCommitSha1 | null;
	readonly headRepoFullName: string | null;
}

function ensureRecordV2Fields(record: PublicationIndexRecordV1 | PublicationIndexRecordV2): {
	readonly lastVerifiedLive: VerifiedLiveEvidenceV2 | null;
	readonly history: readonly PublicationHistoryEntryV2[];
} {
	return {
		lastVerifiedLive: 'lastVerifiedLive' in record && record.lastVerifiedLive !== undefined
			? record.lastVerifiedLive
			: null,
		history: 'history' in record && Array.isArray(record.history)
			? record.history
			: [],
	};
}

function normalizeGitHubTimestampOrFallback(raw: unknown, fallbackIso: IsoUtcTimestamp): IsoUtcTimestamp {
	if (typeof raw === 'string' && raw.length > 0) {
		const ms = Date.parse(raw);
		if (Number.isFinite(ms)) {
			return asIsoUtcTimestamp(new Date(ms).toISOString());
		}
	}
	return fallbackIso;
}

function hasDifferentPublishIntentTrailer(message: string, intentId: string): boolean {
	const prefix = 'Baukasten-Publish-Id: ';
	const expectedLine = `${prefix}${intentId}`;
	for (const line of message.split('\n')) {
		const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
		if (normalized.startsWith(prefix) && normalized !== expectedLine) {
			return true;
		}
	}
	return false;
}

function isSafeCandidateAssetPath(value: unknown): value is PosixRelativePath {
	return (
		typeof value === 'string'
		&& !UNSAFE_OBJECT_KEYS.has(value)
		&& safeRepoTargetPath(value)
		&& !/%(?:2e%2e|2f|5c)/i.test(value)
	);
}

function buildCandidatePrBranches(prBranch: string, intentId: string): string[] {
	const candidates: string[] = [];
	if (isValidGitBranchName(prBranch)) {
		candidates.push(prBranch);
		const suffix = intentId.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 8) || 'publish';
		const fallbackBranch = `${prBranch}-${suffix}`;
		if (
			!prBranch.endsWith(`-${suffix}`)
			&& fallbackBranch !== prBranch
			&& isValidGitBranchName(fallbackBranch)
		) {
			candidates.push(fallbackBranch);
		}
	}
	return candidates;
}

function isStandardGitHubNotFound(body: unknown): boolean {
	return isPlainRecord(body) && typeof body.message === 'string' && /^not found$/i.test(body.message.trim());
}

function isMissingCommitRefNotFound(body: unknown): boolean {
	return isPlainRecord(body)
		&& typeof body.message === 'string'
		&& /^no commit found(?: for the ref\b.*)?$/i.test(body.message.trim());
}

function assertRegularTreeCandidatePath(
	assetPath: PosixRelativePath,
	nonRegularPaths: ReadonlySet<string>,
	nonDirectoryPrefixPaths: ReadonlySet<string>,
): void {
	if (nonRegularPaths.has(assetPath)) {
		throw new GitHubProviderError(
			'api-error',
			`Remote path "${assetPath}" is not a regular file in the repository tree.`,
		);
	}
	const segments = assetPath.split('/');
	for (let index = 1; index < segments.length; index += 1) {
		const prefix = segments.slice(0, index).join('/');
		if (nonDirectoryPrefixPaths.has(prefix)) {
			throw new GitHubProviderError(
				'api-error',
				`Remote ancestor path "${prefix}" for "${assetPath}" is not a directory in the repository tree.`,
			);
		}
	}
}

function hasExactPublishIntentTrailer(message: string, intentId: string): boolean {
	if (intentId.trim().length === 0 || /[\r\n]/.test(intentId)) {
		return false;
	}
	const expectedLine = `Baukasten-Publish-Id: ${intentId}`;
	for (const line of message.split('\n')) {
		const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
		if (normalized === expectedLine) {
			return true;
		}
	}
	return false;
}

function parsePullRequestSummary(raw: unknown, expectedNumber?: number): PullRequestSummary | null {
	if (!isPlainRecord(raw) || (raw.state !== 'open' && raw.state !== 'closed')) {
		return null;
	}
	if (expectedNumber !== undefined && typeof raw.number === 'number' && raw.number !== expectedNumber) {
		return null;
	}
	const rawNumber = typeof raw.number === 'number' ? raw.number : expectedNumber;
	if (typeof rawNumber !== 'number' || !Number.isSafeInteger(rawNumber) || rawNumber < 1) {
		return null;
	}
	const merged = raw.merged === true || (
		raw.merged !== false
		&& typeof raw.merged_at === 'string'
		&& raw.merged_at.length > 0
		&& Number.isFinite(Date.parse(raw.merged_at))
	);
	const mergedAt = merged && typeof raw.merged_at === 'string' ? raw.merged_at : null;
	// Never trust GitHub's speculative merge_commit_sha unless the PR is actually merged.
	const mergeCommitSha = merged && isGitCommitSha1(raw.merge_commit_sha)
		? asGitCommitSha1(raw.merge_commit_sha)
		: null;
	const headRecord = isPlainRecord(raw.head) ? raw.head : null;
	const baseRecord = isPlainRecord(raw.base) ? raw.base : null;
	const headRef = headRecord && typeof headRecord.ref === 'string' ? headRecord.ref : null;
	const headSha = headRecord && isGitCommitSha1(headRecord.sha) ? asGitCommitSha1(headRecord.sha) : null;
	const headRepoFullName = headRecord && isPlainRecord(headRecord.repo) && typeof headRecord.repo.full_name === 'string'
		? headRecord.repo.full_name
		: null;
	const baseRef = baseRecord && typeof baseRecord.ref === 'string' ? baseRecord.ref : null;
	const baseSha = baseRecord && isGitCommitSha1(baseRecord.sha) ? asGitCommitSha1(baseRecord.sha) : null;

	return {
		number: rawNumber,
		state: raw.state,
		merged,
		mergedAt,
		mergeCommitSha,
		headRef,
		headSha,
		baseRef,
		baseSha,
		headRepoFullName,
	};
}

function parseRepoSlug(targetRepo: string): ParsedRepoSlug {
	if (!isValidGitHubRepoSlug(targetRepo)) {
		throw new GitHubProviderError('validation-error', 'Target repository must be a valid owner/repo slug.');
	}
	const parts = targetRepo.split('/');
	const owner = parts[0] ?? '';
	const repo = parts[1] ?? '';
	return {
		owner,
		repo,
		encodedOwner: encodeURIComponent(owner),
		encodedRepo: encodeURIComponent(repo),
	};
}

function encodePathSegments(path: string): string {
	return path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

function getHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, headerName: string): string | undefined {
	const target = headerName.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target) {
			return value;
		}
	}
	return undefined;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}

function parseJsonBodySafely(response: HttpResponseData): unknown {
	if (response.json !== undefined && response.json !== null) {
		return response.json;
	}
	if (response.text.trim().length === 0) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(response.text);
		return parsed;
	} catch {
		return null;
	}
}

function extractApiMessage(body: unknown, fallback: string): string {
	if (isPlainRecord(body) && typeof body.message === 'string' && body.message.trim().length > 0) {
		return sanitizeErrorSummary(body.message);
	}
	return sanitizeErrorSummary(fallback);
}

function mapHttpErrorCode(status: number, headers: Readonly<Record<string, string>>, message: string): GitProviderErrorCode {
	if (status === 401) {
		return 'unauthorized';
	}
	if (status === 403) {
		const remaining = getHeaderCaseInsensitive(headers, 'x-ratelimit-remaining');
		if (remaining === '0' || /rate limit/i.test(message)) {
			return 'rate-limited';
		}
		return 'forbidden';
	}
	if (status === 404) {
		return 'not-found';
	}
	if (status === 422) {
		return 'validation-error';
	}
	return 'api-error';
}

function formatCommitMessageWithIntent(commitMessage: string, intentId: string): string {
	const trimmed = commitMessage.trimEnd();
	const base = trimmed.length > 0 ? trimmed : 'Publish note via Baukasten Press';
	return `${base}\n\nBaukasten-Publish-Id: ${intentId}`;
}

function buildConfirmationPins(payload: GitHubPublishPayload): PublishConfirmationArtifactPin[] {
	const pins: PublishConfirmationArtifactPin[] = [
		{
			repoPath: payload.remotePath,
			contentSha256: payload.markdownSha256,
			gitBlobSha1: payload.markdownBlobSha1,
		},
	];
	for (const asset of payload.assets) {
		pins.push({
			repoPath: asset.targetRepoPath,
			contentSha256: asset.outputSha256,
			gitBlobSha1: asset.gitBlobSha1,
		});
	}
	return pins;
}

function buildBatchConfirmationPins(payload: GitHubBatchPublishPayload): PublishConfirmationArtifactPin[] {
	const pins: PublishConfirmationArtifactPin[] = [];
	for (const note of payload.notes) {
		pins.push({
			repoPath: note.remotePath,
			contentSha256: note.markdownSha256,
			gitBlobSha1: note.markdownBlobSha1,
		});
	}
	for (const asset of payload.assets) {
		pins.push({
			repoPath: asset.targetRepoPath,
			contentSha256: asset.outputSha256,
			gitBlobSha1: asset.gitBlobSha1,
		});
	}
	return pins;
}

interface TreeBlobsWithMetaResult {
	readonly blobs: Readonly<Record<string, GitBlobSha1>>;
	readonly blobModes: Readonly<Record<string, string>>;
	readonly nonRegularPaths: ReadonlySet<string>;
	readonly truncated: boolean;
}

type PathModeInspectionResult =
	| { readonly state: 'missing' }
	| { readonly state: 'regular'; readonly sha: GitBlobSha1; readonly mode: '100644' }
	| { readonly state: 'non-regular'; readonly mode: string | null; readonly sha: GitBlobSha1 | null }
	| { readonly state: 'unverified' };

function sanitizePrMarkdownPath(value: string): string {
	return stripBidiAndControlChars(value).replace(/`/g, '&#96;').replace(/~/g, '&#126;');
}

function hasRemoteCaseVariantCollision(
	treeResult: TreeBlobsWithMetaResult,
	exactPath: PosixRelativePath,
	lowerPath: string,
): boolean {
	for (const repoPath of Object.keys(treeResult.blobs)) {
		if (repoPath !== exactPath && repoPath.normalize('NFC').toLowerCase() === lowerPath) {
			return true;
		}
	}
	for (const nonRegPath of treeResult.nonRegularPaths) {
		if (nonRegPath !== exactPath && nonRegPath.normalize('NFC').toLowerCase() === lowerPath) {
			return true;
		}
	}
	return false;
}

function stripPendingMigrationField(
	record: PublicationIndexRecordV1 | PublicationIndexRecordV2,
): Omit<PublicationIndexRecordV2, 'pendingMigration'> {
	const v2Fields = ensureRecordV2Fields(record);
	return {
		localPath: record.localPath,
		profileId: record.profileId,
		targetRepo: record.targetRepo,
		targetBranch: record.targetBranch,
		remotePath: record.remotePath,
		lastMergedBlobSha: record.lastMergedBlobSha,
		lastSubmittedBlobSha: record.lastSubmittedBlobSha,
		lastCommitSha: record.lastCommitSha,
		lastPrNumber: record.lastPrNumber,
		prBranch: record.prBranch,
		prHeadSha: record.prHeadSha,
		updatedAt: record.updatedAt,
		...(Object.prototype.hasOwnProperty.call(record, 'optionalAnchorId')
			? { optionalAnchorId: record.optionalAnchorId }
			: {}),
		...(record.pendingPublish !== undefined ? { pendingPublish: record.pendingPublish } : {}),
		...v2Fields,
	};
}

function validateDeletePaths(input: {
	readonly deletePaths: unknown;
	readonly contentDir: PosixRelativePath;
	readonly noteWritePaths: readonly PosixRelativePath[];
	readonly writePaths: readonly PosixRelativePath[];
	readonly reusablePaths: ReadonlySet<string>;
	readonly maxCount: number;
	readonly baseCommitSha: GitCommitSha1 | null;
	readonly baseTreeSha: string | null | undefined;
	readonly isUpdatingOpenPr?: boolean;
}): { readonly ok: true; readonly deletePins: readonly PublishConfirmationDeletePin[] } | { readonly ok: false; readonly error: string } {
	if (input.deletePaths === undefined) {
		return { ok: true, deletePins: [] };
	}
	if (!Array.isArray(input.deletePaths)) {
		return { ok: false, error: 'Publish deletePaths must be an array.' };
	}
	if (input.deletePaths.length === 0) {
		return { ok: true, deletePins: [] };
	}
	if (input.deletePaths.length > input.maxCount) {
		return { ok: false, error: `Publish deletePaths exceeds maximum count of ${input.maxCount}.` };
	}
	if (input.writePaths.length + input.deletePaths.length > MAX_BATCH_TOTAL_FILES) {
		return { ok: false, error: `Publish exceeds ${MAX_BATCH_TOTAL_FILES} total files including deletions.` };
	}
	if (input.isUpdatingOpenPr === true) {
		return { ok: false, error: 'Cannot delete an old remote file while updating an open pull request.' };
	}
	if (input.baseCommitSha === null) {
		return { ok: false, error: 'Cannot delete remote files without a pinned baseCommitSha.' };
	}
	if (input.baseTreeSha === null) {
		return { ok: false, error: 'Cannot delete remote files without a pinned baseTreeSha.' };
	}

	const noteWritePathSet = new Set<string>(input.noteWritePaths);
	const reusableLowerSet = new Set<string>();
	for (const reusablePath of input.reusablePaths) {
		reusableLowerSet.add(reusablePath.normalize('NFC').toLowerCase());
	}
	const seenExact = new Set<string>();
	const seenLower = new Set<string>();
	const deletePins: PublishConfirmationDeletePin[] = [];
	const deleteOldPaths: PosixRelativePath[] = [];

	for (const rawEntry of input.deletePaths as readonly unknown[]) {
		if (!isPlainRecord(rawEntry)) {
			return { ok: false, error: 'Each deletePaths entry must be a plain object.' };
		}
		const keys = Object.keys(rawEntry);
		if (
			keys.length !== 3
			|| !Object.prototype.hasOwnProperty.call(rawEntry, 'newRemotePath')
			|| !Object.prototype.hasOwnProperty.call(rawEntry, 'oldRemotePath')
			|| !Object.prototype.hasOwnProperty.call(rawEntry, 'expectedOldRemoteBlobSha')
		) {
			return { ok: false, error: 'Each deletePaths entry must contain exact newRemotePath, oldRemotePath, and expectedOldRemoteBlobSha fields.' };
		}
		const newRemotePath = rawEntry.newRemotePath;
		const oldRemotePath = rawEntry.oldRemotePath;
		const expectedOldRemoteBlobSha = rawEntry.expectedOldRemoteBlobSha;
		if (typeof newRemotePath !== 'string' || !noteWritePathSet.has(newRemotePath)) {
			return { ok: false, error: 'Each deletePaths entry newRemotePath must match a Markdown note being written in this commit.' };
		}
		if (!isSafeDeletableMarkdownPath(oldRemotePath, input.contentDir)) {
			return { ok: false, error: 'Delete target path is not a safe Markdown file inside the active content directory.' };
		}
		if (!isGitBlobSha1(expectedOldRemoteBlobSha)) {
			return { ok: false, error: 'Delete target expectedOldRemoteBlobSha must be a 40-char lowercase hex SHA-1.' };
		}
		const oldLower = oldRemotePath.normalize('NFC').toLowerCase();
		if (oldLower === newRemotePath.normalize('NFC').toLowerCase()) {
			return { ok: false, error: 'Delete target path cannot match its migration destination path.' };
		}
		if (seenExact.has(oldRemotePath) || seenLower.has(oldLower)) {
			return { ok: false, error: `Duplicate or colliding delete target path "${stripBidiAndControlChars(oldRemotePath)}".` };
		}
		if (input.reusablePaths.has(oldRemotePath) || reusableLowerSet.has(oldLower)) {
			return { ok: false, error: `Delete target path "${stripBidiAndControlChars(oldRemotePath)}" collides with a reused asset path.` };
		}
		seenExact.add(oldRemotePath);
		seenLower.add(oldLower);
		deleteOldPaths.push(oldRemotePath);
		deletePins.push({
			repoPath: oldRemotePath,
			expectedBlobSha1: expectedOldRemoteBlobSha,
		});
	}

	const collisionError = detectBatchPathCollisions([...input.writePaths, ...deleteOldPaths]);
	if (collisionError !== null) {
		return { ok: false, error: collisionError };
	}

	deletePins.sort((left, right) => (left.repoPath < right.repoPath ? -1 : left.repoPath > right.repoPath ? 1 : 0));
	return { ok: true, deletePins };
}

function buildSafeSinglePrBody(
	payload: GitHubPublishPayload,
	deletedPins: readonly PublishConfirmationDeletePin[],
): string {
	const lines: string[] = [
		`Published via Baukasten Press (${payload.intentId}).`,
	];
	if (payload.migration !== undefined) {
		lines.push(
			'',
			'Remote path migration:',
			`- \`${sanitizePrMarkdownPath(payload.migration.oldRemotePath)}\` -> \`${sanitizePrMarkdownPath(payload.migration.newRemotePath)}\` (${payload.migration.oldPathDisposition})`,
		);
	}
	if (deletedPins.length > 0) {
		lines.push(
			'',
			'Files deleted in this pull request:',
			...deletedPins.map((pin) => `- \`${sanitizePrMarkdownPath(pin.repoPath)}\``),
		);
	}
	return lines.join('\n');
}

function buildSafeBatchPrBody(
	notes: readonly BatchNotePublishEntry[],
	assetTransfer: BatchAssetTransferSummary,
	intentId: string,
	deletedPins: readonly PublishConfirmationDeletePin[] = [],
): string {
	const sortedRemotePaths = [...notes]
		.map((note) => note.remotePath)
		.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
	const migratedNotes = [...notes]
		.filter((note): note is BatchNotePublishEntry & { readonly migration: NonNullable<BatchNotePublishEntry['migration']> } => (
			note.migration !== undefined
		))
		.sort((left, right) => (left.remotePath < right.remotePath ? -1 : left.remotePath > right.remotePath ? 1 : 0));
	const lines: string[] = [
		`Batch publish of ${sortedRemotePaths.length} Markdown note(s) via Baukasten Press.`,
		'',
		'Published repository files:',
		...sortedRemotePaths.map((remotePath) => `- \`${sanitizePrMarkdownPath(remotePath)}\``),
	];
	if (migratedNotes.length > 0) {
		lines.push(
			'',
			'Remote path migrations:',
			...migratedNotes.map((note) => (
				`- \`${sanitizePrMarkdownPath(note.migration.oldRemotePath)}\` -> \`${sanitizePrMarkdownPath(note.migration.newRemotePath)}\` (${note.migration.oldPathDisposition})`
			)),
		);
	}
	if (deletedPins.length > 0) {
		lines.push(
			'',
			'Files deleted in this pull request:',
			...deletedPins.map((pin) => `- \`${sanitizePrMarkdownPath(pin.repoPath)}\``),
		);
	}
	lines.push(
		'',
		`Assets: ${assetTransfer.totalAssetPaths} path(s) (${assetTransfer.uploadedBlobs} uploaded, ${assetTransfer.reusedRemoteBlobs} reused remotely, ${assetTransfer.deduplicatedWithinBatch} deduplicated within batch).`,
		`Intent: ${intentId}`,
	);
	return lines.join('\n');
}

function buildBatchHistoryUrl(slug: ParsedRepoSlug, branch: string): string {
	const candidate = `https://github.com/${slug.encodedOwner}/${slug.encodedRepo}/commits/${encodePathSegments(branch)}`;
	return isSafeHttpsUrl(candidate, 'github.com') ? candidate : 'https://github.com';
}

function validateOutboundSafetyForPublish(
	scan: OutboundSafetyScanResult,
	expectedSafetyReviewHash: unknown,
	acknowledgedFindingIds: unknown,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
	if (scan.blockingFindings.length > 0) {
		return {
			ok: false,
			error: `Blocked by local pre-publication safety checks (${scan.blockingFindings.length} blocking finding(s)). Remove detected credentials or private keys before publishing.`,
		};
	}
	if (expectedSafetyReviewHash !== undefined) {
		if (!isContentSha256(expectedSafetyReviewHash) || expectedSafetyReviewHash !== scan.safetyReviewHash) {
			return {
				ok: false,
				error: 'Pre-publication safety review does not match the current outbound content. Refresh pre-flight and confirm again.',
			};
		}
	}
	if (acknowledgedFindingIds !== undefined) {
		if (!Array.isArray(acknowledgedFindingIds)) {
			return { ok: false, error: 'acknowledgedSafetyFindingIds must be an array.' };
		}
		const ackSet = new Set<string>();
		for (const item of acknowledgedFindingIds as readonly unknown[]) {
			if (typeof item !== 'string' || item.trim().length === 0 || hasControlCharacter(item) || ackSet.has(item)) {
				return { ok: false, error: 'acknowledgedSafetyFindingIds contains invalid or duplicate entries.' };
			}
			ackSet.add(item);
		}
		const requiredIds = new Set(scan.reviewFindings.map((finding) => finding.id));
		if (ackSet.size !== requiredIds.size) {
			return {
				ok: false,
				error: 'Explicit acknowledgement is required for every pre-publication privacy warning before publishing.',
			};
		}
		for (const requiredId of requiredIds) {
			if (!ackSet.has(requiredId)) {
				return {
					ok: false,
					error: 'Explicit acknowledgement is required for every pre-publication privacy warning before publishing.',
				};
			}
		}
	} else if (scan.reviewFindings.length > 0) {
		return {
			ok: false,
			error: `Explicit acknowledgement is required for ${scan.reviewFindings.length} pre-publication privacy warning(s) before publishing.`,
		};
	}
	return { ok: true };
}

function attachVisibilityToSyncStatus(
	status: RemoteSyncStatus,
	resolution: RepositoryVisibilityResolution,
): RemoteSyncStatus {
	if (status.kind === 'reconciliation-required') {
		return status;
	}
	return {
		...status,
		repositoryVisibility: resolution.visibility,
		...(resolution.reason !== undefined ? { repositoryVisibilityReason: resolution.reason } : {}),
	};
}

function toProviderError(error: unknown): GitHubProviderError {
	if (error instanceof GitHubProviderError) {
		return error;
	}
	return new GitHubProviderError('network-error', sanitizeErrorSummary(error));
}

function hasNextLinkPage(headers: Readonly<Record<string, string>>): boolean {
	const linkHeader = getHeaderCaseInsensitive(headers, 'link');
	return linkHeader !== undefined && LINK_NEXT_PATTERN.test(linkHeader);
}

function classifyObservationHttpError(
	status: number,
	headers: Readonly<Record<string, string>>,
	body: unknown,
	capabilityLabel: string,
): { readonly kind: 'permission-missing' | 'unavailable'; readonly message: string } {
	const fallback = `GitHub ${capabilityLabel} check failed (HTTP ${status}).`;
	const message = extractApiMessage(body, fallback);
	if (status === 403) {
		const remaining = getHeaderCaseInsensitive(headers, 'x-ratelimit-remaining');
		if (remaining === '0' || /rate limit/i.test(message)) {
			return {
				kind: 'unavailable',
				message: `GitHub API rate limit reached while checking ${capabilityLabel}.`,
			};
		}
		return {
			kind: 'permission-missing',
			message: `Token may lack read permission for ${capabilityLabel} (HTTP 403).`,
		};
	}
	if (status === 404) {
		return {
			kind: 'permission-missing',
			message: `GitHub returned HTTP 404 for ${capabilityLabel}; confirm repository access and read permission.`,
		};
	}
	return { kind: 'unavailable', message };
}

function parseTimestampMs(raw: unknown): number | null {
	if (typeof raw !== 'string' || raw.length === 0) {
		return null;
	}
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : null;
}

export class GitHubProvider implements GitProviderPort, GitHubObservationPort {
	private readonly userAgent: string;

	public constructor(
		private readonly http: HttpTransportPort,
		private readonly clock: ClockPort,
		private readonly confirmationRegistry: ConfirmationSessionRegistry,
		userAgent: string = DEFAULT_GITHUB_USER_AGENT,
	) {
		this.userAgent = sanitizeUserAgent(userAgent);
	}

	public async checkAccess(profile: AstroSiteProfileV1, token: string): Promise<RepositoryAccessCheckResult> {
		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return {
				ok: false,
				code: 'invalid-token',
				summary: validatedToken.error,
			};
		}
		const parsedProfile = parseAstroSiteProfileV1(profile);
		if (!parsedProfile.ok) {
			return {
				ok: false,
				code: 'validation-error',
				summary: parsedProfile.error,
			};
		}

		const slug = parseRepoSlug(parsedProfile.value.targetRepo);

		try {
			const repoResponse = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}`,
				validatedToken.token,
			);
			if (repoResponse.status >= 400) {
				const message = extractApiMessage(repoResponse.body, `GitHub API returned HTTP ${repoResponse.status}.`);
				return {
					ok: false,
					code: mapHttpErrorCode(repoResponse.status, repoResponse.headers, message),
					summary: message,
				};
			}
			if (!isPlainRecord(repoResponse.body) || typeof repoResponse.body.default_branch !== 'string') {
				return {
					ok: false,
					code: 'api-error',
					summary: 'GitHub repository response did not include expected metadata.',
				};
			}

			const canPush = isPlainRecord(repoResponse.body.permissions)
				? repoResponse.body.permissions.push === true
				: false;
			const oauthScopes = this.parseScopesHeader(repoResponse.headers);

			const refResponse = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/ref/heads/${encodePathSegments(parsedProfile.value.targetBranch)}`,
				validatedToken.token,
			);
			let targetBranchExists = false;
			if (refResponse.status === 200) {
				targetBranchExists = true;
			} else if (refResponse.status === 409 || (refResponse.status === 404 && isStandardGitHubNotFound(refResponse.body))) {
				targetBranchExists = false;
			} else {
				const message = extractApiMessage(
					refResponse.body,
					refResponse.status === 404
						? 'GitHub returned an ambiguous HTTP 404 response.'
						: `GitHub branch check failed with HTTP ${refResponse.status}.`,
				);
				return {
					ok: false,
					code: mapHttpErrorCode(refResponse.status, refResponse.headers, message),
					summary: message,
				};
			}

			const visibilityRes = resolveRepositoryVisibility(repoResponse.body);
			return {
				ok: true,
				owner: slug.owner,
				repo: slug.repo,
				defaultBranch: repoResponse.body.default_branch,
				targetBranchExists,
				canPush,
				oauthScopes,
				isFineGrainedToken: validatedToken.isFineGrained,
				repositoryVisibility: visibilityRes.visibility,
			};
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return {
				ok: false,
				code: providerError.code,
				summary: providerError.message,
				...(providerError.forbiddenScopes !== undefined ? { forbiddenScopes: providerError.forbiddenScopes } : {}),
			};
		}
	}

	public async getRepositoryVisibility(
		profile: AstroSiteProfileV1,
		token: string,
	): Promise<RepositoryVisibilityResolution> {
		const validatedToken = this.requireValidToken(token);
		const validProfile = this.requireValidProfile(profile);
		const slug = parseRepoSlug(validProfile.targetRepo);
		return this.fetchRepositoryVisibilityNonFatal(slug, validatedToken);
	}

	public async checkRemoteSyncStatus(
		profile: AstroSiteProfileV1,
		token: string,
		remotePath: PosixRelativePath,
		existingRecord: PublicationIndexRecordV1 | PublicationIndexRecordV2 | null,
		candidateAssetPaths?: readonly PosixRelativePath[],
	): Promise<RemoteSyncStatus> {
		const validatedToken = this.requireValidToken(token);
		const validProfile = this.requireValidProfile(profile);
		if (!safeRepoTargetPath(remotePath)) {
			throw new GitHubProviderError('validation-error', 'Target remotePath is invalid or targets a protected directory.');
		}
		if (candidateAssetPaths !== undefined) {
			for (const assetPath of candidateAssetPaths) {
				if (!isSafeCandidateAssetPath(assetPath)) {
					throw new GitHubProviderError('validation-error', 'Candidate asset path is invalid or targets a protected directory.');
				}
			}
		}

		if (existingRecord?.pendingPublish !== undefined) {
			return {
				kind: 'reconciliation-required',
				pendingIntent: existingRecord.pendingPublish,
				reason: 'A previous publish attempt is pending reconciliation; reconcile before publishing again.',
				remoteHeadCommitSha: existingRecord.prHeadSha ?? existingRecord.lastCommitSha,
				remoteBlobSha: existingRecord.lastSubmittedBlobSha ?? existingRecord.lastMergedBlobSha,
				openPrNumber: existingRecord.lastPrNumber,
			};
		}

		try {
			const slug = parseRepoSlug(validProfile.targetRepo);
			const targetLookup = await this.getBranchHeadLookup(slug, validProfile.targetBranch, validatedToken);
			if (targetLookup.kind === 'empty-repo-409') {
				const visibilityRes = await this.fetchRepositoryVisibilityNonFatal(slug, validatedToken);
				return attachVisibilityToSyncStatus({
					kind: 'empty-repository',
					targetBranch: validProfile.targetBranch,
				}, visibilityRes);
			}
			if (targetLookup.kind === 'missing-branch-404') {
				const visibilityRes = await this.assertRepositoryReadable(slug, validatedToken);
				return attachVisibilityToSyncStatus({
					kind: 'empty-repository',
					targetBranch: validProfile.targetBranch,
				}, visibilityRes);
			}
			const visibilityRes = await this.fetchRepositoryVisibilityNonFatal(slug, validatedToken);
			const result = await this.checkRemoteSyncStatusWithBaseRef(
				validProfile,
				validatedToken,
				slug,
				remotePath,
				existingRecord,
				targetLookup.sha,
				candidateAssetPaths,
			);
			return attachVisibilityToSyncStatus(result, visibilityRes);
		} catch (error: unknown) {
			throw toProviderError(error);
		}
	}

	private async checkRemoteSyncStatusWithBaseRef(
		validProfile: AstroSiteProfileV1,
		validatedToken: string,
		slug: ParsedRepoSlug,
		remotePath: PosixRelativePath,
		existingRecord: PublicationIndexRecordV1 | PublicationIndexRecordV2 | null,
		targetRef: GitCommitSha1,
		candidateAssetPaths?: readonly PosixRelativePath[],
	): Promise<RemoteSyncStatus> {
		try {
			const targetTreeSha = await this.fetchCommitTreeSha(slug, targetRef, validatedToken);
			const targetRemoteFile = await this.getRemoteFileAtRef(slug, remotePath, targetRef, validatedToken);

			let recoveredBaseline: RecoveredBaselineCleanup | undefined;
			let openPrAdvisory: string | undefined;
			let effectiveLastMergedBlobSha: GitBlobSha1 | null = existingRecord?.lastMergedBlobSha ?? null;
			let effectiveRecord: PublicationIndexRecordV1 | PublicationIndexRecordV2 | null = existingRecord;

			if (existingRecord !== null && existingRecord.lastPrNumber !== null) {
				const prState = await this.getPullRequest(slug, existingRecord.lastPrNumber, validatedToken);
				const v2Record = 'history' in existingRecord ? existingRecord : null;
				const pendingMigration = v2Record?.pendingMigration;
				const prTrackedPath = pendingMigration?.targetRemotePath ?? existingRecord.remotePath;

				if (prState.merged) {
					const mergeCommitSha = prState.mergeCommitSha;
					if (mergeCommitSha === null) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastMergedBlobSha,
							conflictReason: 'MERGE_COMMIT_UNREACHABLE',
						};
					}

					const mergeFile = await this.tryGetRemoteFileAtRefStrict(slug, prTrackedPath, mergeCommitSha, validatedToken);
					if (mergeFile === null) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastMergedBlobSha,
							conflictReason: 'MERGE_COMMIT_UNREACHABLE',
						};
					}

					let verifiedOldPathDeleted: boolean | undefined;
					let oldPathCheckAmbiguous: boolean | undefined;
					if (pendingMigration !== undefined) {
						const oldCheck = await this.inspectOldPathAbsenceInCommit(
							slug,
							mergeCommitSha,
							existingRecord.remotePath,
							validatedToken,
						);
						if (oldCheck.ambiguous) {
							oldPathCheckAmbiguous = true;
							verifiedOldPathDeleted = false;
						} else {
							verifiedOldPathDeleted = oldCheck.deleted;
						}
					}

					const targetFileAtPrPath = prTrackedPath === remotePath
						? targetRemoteFile
						: await this.getRemoteFileAtRef(slug, prTrackedPath, targetRef, validatedToken);
					const submittedMismatch = existingRecord.lastSubmittedBlobSha !== null
						&& mergeFile.blobSha !== existingRecord.lastSubmittedBlobSha;
					const postMergeDrift = (targetFileAtPrPath?.blobSha ?? null) !== mergeFile.blobSha;
					const advisoryMessage = postMergeDrift && submittedMismatch
						? `Pull request #${existingRecord.lastPrNumber} was merged (${mergeCommitSha.slice(0, 8)}); the merged content differed from your last submitted draft and the target branch changed afterward.`
						: postMergeDrift
							? `Pull request #${existingRecord.lastPrNumber} was merged (${mergeCommitSha.slice(0, 8)}), and the target branch was modified afterward. Review remote drift before republishing.`
							: submittedMismatch
								? `Pull request #${existingRecord.lastPrNumber} was merged (${mergeCommitSha.slice(0, 8)}); the merged file differed from your last submitted draft. Local baseline updated to the merged commit.`
								: `Pull request #${existingRecord.lastPrNumber} was merged (${mergeCommitSha.slice(0, 8)}). Local baseline updated to match the merged commit.`;

					const updatedRecord: PublicationIndexRecordV2 = {
						...stripPendingMigrationField(existingRecord),
						remotePath: prTrackedPath,
						lastMergedBlobSha: mergeFile.blobSha,
						lastSubmittedBlobSha: mergeFile.blobSha,
						lastCommitSha: mergeCommitSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: normalizeGitHubTimestampOrFallback(prState.mergedAt, this.clock.nowIso()),
					};
					recoveredBaseline = {
						kind: 'pr-merged',
						prNumber: existingRecord.lastPrNumber,
						prBranch: existingRecord.prBranch ?? prState.headRef,
						prHeadSha: existingRecord.prHeadSha ?? prState.headSha,
						mergedCommitSha: mergeCommitSha,
						promotedMergedBlobSha: mergeFile.blobSha,
						submittedMismatch,
						postMergeDrift,
						advisoryMessage,
						updatedRecord,
						...(verifiedOldPathDeleted !== undefined ? { verifiedOldPathDeleted } : {}),
						...(oldPathCheckAmbiguous !== undefined ? { oldPathCheckAmbiguous } : {}),
					};
					effectiveLastMergedBlobSha = mergeFile.blobSha;
					effectiveRecord = updatedRecord;

					if (postMergeDrift && prTrackedPath === remotePath) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: mergeFile.blobSha,
							conflictReason: 'POST_MERGE_EXTERNAL_MODIFICATION_DETECTED',
							recoveredBaseline,
						};
					}
				} else if (prState.state === 'closed') {
					const shouldClearLastCommitSha = existingRecord.lastMergedBlobSha === null
						|| existingRecord.lastCommitSha === existingRecord.prHeadSha
						|| existingRecord.prHeadSha === null;
					const advisoryMessage = `Pull request #${existingRecord.lastPrNumber} was closed without merging. Stale pull request tracking was cleared; nothing was merged or republished automatically.`;
					const updatedRecord: PublicationIndexRecordV2 = {
						...stripPendingMigrationField(existingRecord),
						lastSubmittedBlobSha: existingRecord.lastMergedBlobSha,
						lastCommitSha: shouldClearLastCommitSha ? null : existingRecord.lastCommitSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: this.clock.nowIso(),
					};
					recoveredBaseline = {
						kind: 'pr-closed',
						prNumber: existingRecord.lastPrNumber,
						prBranch: existingRecord.prBranch ?? prState.headRef,
						prHeadSha: existingRecord.prHeadSha ?? prState.headSha,
						advisoryMessage,
						updatedRecord,
					};
					effectiveLastMergedBlobSha = existingRecord.lastMergedBlobSha;
					effectiveRecord = updatedRecord;
				} else if (prState.state === 'open') {
					const prBranch = existingRecord.prBranch ?? prState.headRef;
					if (!prBranch || !isValidGitBranchName(prBranch)) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
							conflictReason: 'PR_BRANCH_DELETED',
						};
					}

					// Synchronously query git ref heads rather than laggy /pulls/{number}/commits.
					const actualPrHeadSha = await this.getBranchHeadSha(slug, prBranch, validatedToken);
					if (actualPrHeadSha === null) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
							conflictReason: 'PR_BRANCH_DELETED',
						};
					}

					const prFile = await this.getRemoteFileAtRef(slug, prTrackedPath, actualPrHeadSha, validatedToken);
					const prBlobDrifted = existingRecord.lastSubmittedBlobSha !== null
						&& (prFile?.blobSha ?? null) !== existingRecord.lastSubmittedBlobSha;
					const prHeadDrifted = existingRecord.prHeadSha !== null && actualPrHeadSha !== existingRecord.prHeadSha;

					if (prBlobDrifted || prHeadDrifted) {
						return {
							kind: 'conflict',
							baseCommitSha: actualPrHeadSha,
							remoteBlobSha: prFile?.blobSha ?? null,
							remoteContent: prFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
							conflictReason: 'PR_BRANCH_EXTERNAL_MODIFICATION',
						};
					}

					if (validProfile.publishMode === 'pr') {
						if (existingRecord.remotePath !== remotePath) {
							return {
								kind: 'conflict',
								baseCommitSha: targetRef,
								remoteBlobSha: prFile?.blobSha ?? null,
								remoteContent: prFile?.content ?? null,
								expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
								conflictReason: 'OPEN_PR_PATH_CHANGE_BLOCKED',
							};
						}
						const prTreeSha = await this.fetchCommitTreeSha(slug, actualPrHeadSha, validatedToken);
						const remoteTreeBlobs = await this.getTreeBlobs(
							slug,
							prTreeSha,
							actualPrHeadSha,
							validatedToken,
							candidateAssetPaths,
						);
						const targetAdvancementNotice = await this.hasTargetBranchAdvanced(
							slug,
							actualPrHeadSha,
							targetRef,
							prState.baseSha,
							validatedToken,
						);

						return {
							kind: 'ready-pr',
							baseCommitSha: actualPrHeadSha,
							baseTreeSha: prTreeSha,
							remoteBlobSha: prFile?.blobSha ?? null,
							remoteContent: prFile?.content ?? null,
							currentPrBlobSha: prFile?.blobSha ?? null,
							targetAdvancementNotice,
							remoteTreeBlobs,
							existingOpenPr: {
								prNumber: existingRecord.lastPrNumber,
								prBranch,
								prHeadSha: actualPrHeadSha,
							},
						};
					}

					openPrAdvisory = `Open pull request #${existingRecord.lastPrNumber} on "${prBranch}" is still open on GitHub. Publishing in direct mode will not close or update that pull request.`;
				}
			}

			const isMigrating = effectiveRecord !== null && effectiveRecord.remotePath !== remotePath;
			if (isMigrating && effectiveRecord !== null) {
				const oldRemotePath = effectiveRecord.remotePath;
				const canInspectOldInTree = isSafeDeletableMarkdownPath(oldRemotePath, validProfile.contentDir);
				const mergedCandidates = canInspectOldInTree
					? [...(candidateAssetPaths ?? []), oldRemotePath]
					: candidateAssetPaths;
				const exactModePaths = canInspectOldInTree ? new Set<string>([oldRemotePath]) : undefined;
				const treeResult = await this.getTreeBlobsWithMeta(
					slug,
					targetTreeSha,
					targetRef,
					validatedToken,
					mergedCandidates,
					exactModePaths !== undefined ? { exactModePaths } : undefined,
				);
				const migrationStatus = await this.classifyOldRemoteFile(
					slug,
					oldRemotePath,
					validProfile.contentDir,
					targetTreeSha,
					effectiveLastMergedBlobSha,
					treeResult,
					validatedToken,
				);

				const lowerNew = remotePath.normalize('NFC').toLowerCase();
				const hasCaseVariant = hasRemoteCaseVariantCollision(treeResult, remotePath, lowerNew);
				if (hasCaseVariant) {
					return {
						kind: 'conflict',
						baseCommitSha: targetRef,
						remoteBlobSha: null,
						remoteContent: null,
						expectedBaselineBlobSha: effectiveLastMergedBlobSha,
						conflictReason: 'REMOTE_CASE_VARIANT_PATH_COLLISION',
						migration: migrationStatus,
						...(recoveredBaseline ? { recoveredBaseline } : {}),
					};
				}

				if (targetRemoteFile !== null) {
					return {
						kind: 'conflict',
						baseCommitSha: targetRef,
						remoteBlobSha: targetRemoteFile.blobSha,
						remoteContent: targetRemoteFile.content,
						expectedBaselineBlobSha: null,
						conflictReason: 'REMOTE_FILE_ALREADY_EXISTS',
						migration: migrationStatus,
						...(recoveredBaseline ? { recoveredBaseline } : {}),
					};
				}

				if (validProfile.publishMode === 'pr') {
					return {
						kind: 'ready-pr',
						baseCommitSha: targetRef,
						baseTreeSha: targetTreeSha,
						remoteBlobSha: null,
						remoteContent: null,
						remoteTreeBlobs: treeResult.blobs,
						existingOpenPr: null,
						migration: migrationStatus,
						...(recoveredBaseline ? { recoveredBaseline } : {}),
					};
				}

				return {
					kind: 'ready-direct',
					baseCommitSha: targetRef,
					baseTreeSha: targetTreeSha,
					remoteBlobSha: null,
					remoteContent: null,
					remoteTreeBlobs: treeResult.blobs,
					migration: migrationStatus,
					...(openPrAdvisory !== undefined ? { openPrAdvisory } : {}),
					...(recoveredBaseline ? { recoveredBaseline } : {}),
				};
			}

			if (effectiveLastMergedBlobSha === null && targetRemoteFile !== null) {
				return {
					kind: 'conflict',
					baseCommitSha: targetRef,
					remoteBlobSha: targetRemoteFile.blobSha,
					remoteContent: targetRemoteFile.content,
					expectedBaselineBlobSha: null,
					conflictReason: 'REMOTE_FILE_ALREADY_EXISTS',
					...(recoveredBaseline ? { recoveredBaseline } : {}),
				};
			}

			if (effectiveLastMergedBlobSha !== null && (targetRemoteFile?.blobSha ?? null) !== effectiveLastMergedBlobSha) {
				return {
					kind: 'conflict',
					baseCommitSha: targetRef,
					remoteBlobSha: targetRemoteFile?.blobSha ?? null,
					remoteContent: targetRemoteFile?.content ?? null,
					expectedBaselineBlobSha: effectiveLastMergedBlobSha,
					conflictReason: 'REMOTE_BASELINE_DRIFT',
					...(recoveredBaseline ? { recoveredBaseline } : {}),
				};
			}

			const remoteTreeBlobs = await this.getTreeBlobs(
				slug,
				targetTreeSha,
				targetRef,
				validatedToken,
				candidateAssetPaths,
			);

			if (validProfile.publishMode === 'pr') {
				return {
					kind: 'ready-pr',
					baseCommitSha: targetRef,
					baseTreeSha: targetTreeSha,
					remoteBlobSha: targetRemoteFile?.blobSha ?? null,
					remoteContent: targetRemoteFile?.content ?? null,
					remoteTreeBlobs,
					existingOpenPr: null,
					...(recoveredBaseline ? { recoveredBaseline } : {}),
				};
			}

			return {
				kind: 'ready-direct',
				baseCommitSha: targetRef,
				baseTreeSha: targetTreeSha,
				remoteBlobSha: targetRemoteFile?.blobSha ?? null,
				remoteContent: targetRemoteFile?.content ?? null,
				remoteTreeBlobs,
				...(openPrAdvisory !== undefined ? { openPrAdvisory } : {}),
				...(recoveredBaseline ? { recoveredBaseline } : {}),
			};
		} catch (error: unknown) {
			throw toProviderError(error);
		}
	}

	public async publish(
		payload: GitHubPublishPayload,
		token: string,
		options?: { readonly onProgress?: (event: PublishProgressEvent) => void },
	): Promise<PublishExecutionResult> {
		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return {
				status: 'failed',
				code: 'invalid-token',
				summary: validatedToken.error,
				retryable: false,
			};
		}

		const parsedProfile = parseAstroSiteProfileV1(payload.profile);
		if (!parsedProfile.ok) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: parsedProfile.error,
				retryable: false,
			};
		}
		const profile = parsedProfile.value;

		if (!safeRepoTargetPath(payload.remotePath)) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Target remotePath is invalid or targets a protected path.',
				retryable: false,
			};
		}
		const assetByRepoPath = new Map<string, GitHubPublishPayload['assets'][number]>();
		for (const asset of payload.assets) {
			if (!safeRepoTargetPath(asset.targetRepoPath)) {
				return {
					status: 'failed',
					code: 'validation-error',
					summary: `Asset path "${asset.targetRepoPath}" is invalid or targets a protected path.`,
					retryable: false,
				};
			}
			if (assetByRepoPath.has(asset.targetRepoPath)) {
				return {
					status: 'failed',
					code: 'validation-error',
					summary: `Duplicate asset target path "${asset.targetRepoPath}" in publish payload.`,
					retryable: false,
				};
			}
			assetByRepoPath.set(asset.targetRepoPath, asset);
		}
		if (
			!isContentSha256(payload.markdownSha256)
			|| !isGitBlobSha1(payload.markdownBlobSha1)
			|| !isContentSha256(payload.snapshotHash)
		) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Publish payload digests are invalid.',
				retryable: false,
			};
		}
		if (payload.baseCommitSha !== null && !isGitCommitSha1(payload.baseCommitSha)) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Publish payload baseCommitSha is invalid.',
				retryable: false,
			};
		}
		if (
			payload.baseTreeSha !== undefined
			&& payload.baseTreeSha !== null
			&& !GIT_SHA1_PATTERN.test(payload.baseTreeSha)
		) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Publish payload baseTreeSha is invalid.',
				retryable: false,
			};
		}
		if (
			payload.existingPrBranch !== undefined
			&& payload.existingPrBranch !== null
			&& !isValidGitBranchName(payload.existingPrBranch)
		) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Publish payload existingPrBranch is invalid.',
				retryable: false,
			};
		}

		const candidateReusablePaths: PosixRelativePath[] = [];
		const candidateReusableShas = new Map<PosixRelativePath, GitBlobSha1>();
		if (payload.reusableRemoteAssetBlobs !== undefined) {
			const rawMap: unknown = payload.reusableRemoteAssetBlobs;
			if (!isPlainRecord(rawMap) || hasUnsafeKeysDeep(rawMap)) {
				return {
					status: 'failed',
					code: 'validation-error',
					summary: 'Publish payload reusableRemoteAssetBlobs must be a plain safe object.',
					retryable: false,
				};
			}
			const reusableEntries = Object.entries(rawMap);
			if (reusableEntries.length > 0) {
				if (payload.baseCommitSha === null) {
					return {
						status: 'failed',
						code: 'validation-error',
						summary: 'Cannot reuse remote asset blobs without a pinned baseCommitSha.',
						retryable: false,
					};
				}
				if (payload.forceOverwriteConflict !== false) {
					return {
						status: 'failed',
						code: 'validation-error',
						summary: 'Cannot reuse remote asset blobs during a conflict overwrite.',
						retryable: false,
					};
				}
				for (const [repoPath, sha] of reusableEntries) {
					if (!isSafeCandidateAssetPath(repoPath)) {
						return {
							status: 'failed',
							code: 'validation-error',
							summary: 'Reusable remote asset path is invalid or targets a protected path.',
							retryable: false,
						};
					}
					if (repoPath === payload.remotePath) {
						return {
							status: 'failed',
							code: 'validation-error',
							summary: 'Note markdown path cannot be reused as a remote asset blob.',
							retryable: false,
						};
					}
					const matchingAsset = assetByRepoPath.get(repoPath);
					if (!matchingAsset) {
						return {
							status: 'failed',
							code: 'validation-error',
							summary: `Reusable remote asset path "${repoPath}" is not present in payload assets.`,
							retryable: false,
						};
					}
					if (!isGitBlobSha1(sha) || sha !== matchingAsset.gitBlobSha1) {
						return {
							status: 'failed',
							code: 'validation-error',
							summary: `Reusable remote asset SHA for "${repoPath}" does not match payload asset digest.`,
							retryable: false,
						};
					}
					candidateReusablePaths.push(repoPath);
					candidateReusableShas.set(repoPath, asGitBlobSha1(sha));
				}
			}
		}

		const commitTextCheck = validateBatchCommitText({
			commitMessage: payload.commitMessage,
			...(payload.prTitle !== undefined ? { prTitle: payload.prTitle } : {}),
			...(payload.prBody !== undefined ? { prBody: payload.prBody } : {}),
		});
		if (!commitTextCheck.ok) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: commitTextCheck.error,
				retryable: false,
			};
		}

		const existingOpenPrNumber = payload.existingPrNumber ?? null;
		const existingOpenPrBranch = payload.existingPrBranch ?? null;
		const isUpdatingOpenPr = profile.publishMode === 'pr'
			&& existingOpenPrNumber !== null
			&& existingOpenPrBranch !== null;

		const singleWritePaths: PosixRelativePath[] = [
			payload.remotePath,
			...payload.assets.map((asset) => asset.targetRepoPath),
		];
		const deleteValidation = validateDeletePaths({
			deletePaths: payload.deletePaths,
			contentDir: profile.contentDir,
			noteWritePaths: [payload.remotePath],
			writePaths: singleWritePaths,
			reusablePaths: candidateReusableShas.size > 0 ? new Set(candidateReusableShas.keys()) : new Set(),
			maxCount: 1,
			baseCommitSha: payload.baseCommitSha,
			baseTreeSha: payload.baseTreeSha,
			isUpdatingOpenPr,
		});
		if (!deleteValidation.ok) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: deleteValidation.error,
				retryable: false,
			};
		}

		if (payload.repositoryVisibility !== undefined && !isRepositoryVisibility(payload.repositoryVisibility)) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Publish payload repositoryVisibility is invalid.',
				retryable: false,
			};
		}
		const safetyScan = scanOutboundPublicationContent({
			filePath: payload.remotePath,
			markdownContent: payload.markdownContent,
			remotePath: payload.remotePath,
			assetPaths: payload.assets.map((asset) => asset.targetRepoPath),
			sourcePath: payload.localVaultPath,
			sourceAssetPaths: payload.assets.map((asset) => asset.sourceVaultPath),
			...(payload.extraFrontmatterFlags !== undefined
				? { extraFrontmatterFlags: payload.extraFrontmatterFlags }
				: {}),
		});
		const safetyCheck = validateOutboundSafetyForPublish(
			safetyScan,
			payload.safetyReviewHash,
			payload.acknowledgedSafetyFindingIds,
		);
		if (!safetyCheck.ok) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: safetyCheck.error,
				retryable: false,
			};
		}

		const slug = parseRepoSlug(profile.targetRepo);
		const consumed = this.confirmationRegistry.consume(payload.confirmationSessionId, {
			now: this.clock.nowIso(),
			profileId: profile.profileId,
			destination: {
				owner: slug.owner,
				repo: slug.repo,
				targetBranch: profile.targetBranch,
				publishMode: profile.publishMode,
				contentDir: profile.contentDir,
				assetsDir: profile.assetsDir,
				...(payload.repositoryVisibility !== undefined
					? { repositoryVisibility: payload.repositoryVisibility }
					: {}),
			},
			snapshotHash: payload.snapshotHash,
			artifactPins: buildConfirmationPins(payload),
			...(deleteValidation.deletePins.length > 0 ? { deletePins: deleteValidation.deletePins } : {}),
			...(payload.safetyReviewHash !== undefined ? { safetyReviewHash: payload.safetyReviewHash } : {}),
		});
		if (!consumed.ok) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: consumed.reason,
				retryable: false,
			};
		}
		const consumedDeletePins = consumed.session.deletePins ?? [];

		if (profile.publishMode === 'pr' && payload.baseCommitSha === null) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Cannot open a pull request on an empty repository before the target branch exists.',
				retryable: false,
			};
		}

		const totalAssets = payload.assets.length;
		let processedAssets = 0;
		let uploadedAssets = 0;
		let reusedAssets = 0;
		const emitProgress = (
			phase: PublishProgressPhase,
			assetInfo?: {
				readonly currentAssetPath: PosixRelativePath;
				readonly currentAssetAction: 'upload' | 'reuse';
				readonly currentAssetIndex: number;
			},
		): void => {
			const onProgress = options?.onProgress;
			if (!onProgress) {
				return;
			}
			const event: PublishProgressEvent = {
				intentId: payload.intentId,
				phase,
				totalAssets,
				processedAssets,
				uploadedAssets,
				reusedAssets,
				...(assetInfo !== undefined ? assetInfo : {}),
			};
			try {
				onProgress(event);
			} catch {
				// Observer isolation: progress listener failures must never abort publishing.
			}
		};

		try {
			emitProgress('validating');

			let baseTreeSha: string | null = payload.baseTreeSha ?? null;
			const verifiedReusablePaths = new Set<PosixRelativePath>();

			if ((candidateReusablePaths.length > 0 || consumedDeletePins.length > 0) && payload.baseCommitSha !== null) {
				emitProgress('verifying-base-tree');
				const verifiedBaseTreeSha = await this.fetchCommitTreeSha(slug, payload.baseCommitSha, validatedToken.token);
				if (!GIT_SHA1_PATTERN.test(verifiedBaseTreeSha)) {
					return {
						status: 'failed',
						code: 'validation-error',
						summary: 'Verified base commit tree SHA is invalid.',
						retryable: false,
					};
				}
				if (payload.baseTreeSha !== undefined && payload.baseTreeSha !== null && payload.baseTreeSha !== verifiedBaseTreeSha) {
					return {
						status: 'failed',
						code: 'validation-error',
						summary: 'Supplied baseTreeSha does not match the pinned base commit tree on GitHub.',
						retryable: false,
					};
				}
				baseTreeSha = verifiedBaseTreeSha;

				const deletePinPaths = consumedDeletePins.map((pin) => pin.repoPath);
				const liveTreeResult = await this.getTreeBlobsWithMeta(
					slug,
					verifiedBaseTreeSha,
					payload.baseCommitSha,
					validatedToken.token,
					[...candidateReusablePaths, ...deletePinPaths],
					deletePinPaths.length > 0 ? { exactModePaths: new Set(deletePinPaths) } : undefined,
				);
				const liveTreeBlobs = liveTreeResult.blobs;
				for (const repoPath of candidateReusablePaths) {
					const expectedSha = candidateReusableShas.get(repoPath);
					const remoteSha = Object.prototype.hasOwnProperty.call(liveTreeBlobs, repoPath)
						? liveTreeBlobs[repoPath]
						: undefined;
					if (expectedSha === undefined || remoteSha === undefined || remoteSha !== expectedSha) {
						return {
							status: 'failed',
							code: 'validation-error',
							summary: `Reusable remote asset "${repoPath}" could not be re-verified in the base commit tree.`,
							retryable: false,
						};
					}
					verifiedReusablePaths.add(repoPath);
				}

				if (consumedDeletePins.length > 0) {
					const deleteCheck = await this.verifyDeletePinsInBaseTree(
						slug,
						verifiedBaseTreeSha,
						consumedDeletePins,
						liveTreeResult,
						validatedToken.token,
					);
					if (!deleteCheck.ok) {
						return {
							status: 'conflict',
							reason: deleteCheck.reason,
							remoteCommitSha: payload.baseCommitSha,
							remoteBlobSha: deleteCheck.observedBlobSha,
						};
					}
				}
			} else if (baseTreeSha === null && payload.baseCommitSha !== null) {
				baseTreeSha = await this.fetchCommitTreeSha(slug, payload.baseCommitSha, validatedToken.token);
			}

			let prBranch: string | null = null;
			if (profile.publishMode === 'pr') {
				if (isUpdatingOpenPr) {
					prBranch = existingOpenPrBranch;
				} else {
					prBranch = await this.chooseNonCollidingPrBranch(
						slug,
						payload.remotePath,
						payload.intentId,
						validatedToken.token,
					);
				}
			}

			for (const asset of payload.assets) {
				if (!verifiedReusablePaths.has(asset.targetRepoPath)) {
					continue;
				}
				if (!(asset.outputBytes instanceof Uint8Array)) {
					return {
						status: 'failed',
						code: 'validation-error',
						summary: `Reusable asset "${asset.targetRepoPath}" is missing byte content for integrity verification.`,
						retryable: false,
					};
				}
				const [actualBlobSha, actualSha256] = await Promise.all([
					gitBlobSha1Bytes(asset.outputBytes),
					sha256Bytes(asset.outputBytes),
				]);
				if (actualBlobSha !== asset.gitBlobSha1 || actualSha256 !== asset.outputSha256) {
					return {
						status: 'failed',
						code: 'validation-error',
						summary: `Local integrity check failed for reusable asset "${asset.targetRepoPath}".`,
						retryable: false,
					};
				}
			}

			emitProgress('uploading-note');
			const noteContentBase64 = bytesToBase64(new TextEncoder().encode(payload.markdownContent));
			const createdNoteBlobSha = await this.createGitBlob(
				slug,
				noteContentBase64,
				payload.markdownBlobSha1,
				validatedToken.token,
			);

			const treeEntries: Array<{
				readonly path: string;
				readonly mode: '100644';
				readonly type: 'blob';
				readonly sha: GitBlobSha1 | null;
			}> = [
				{
					path: payload.remotePath,
					mode: '100644',
					type: 'blob',
					sha: createdNoteBlobSha,
				},
			];

			for (let index = 0; index < payload.assets.length; index += 1) {
				const asset = payload.assets[index];
				if (!asset) {
					continue;
				}
				const currentAssetIndex = index + 1;
				if (verifiedReusablePaths.has(asset.targetRepoPath)) {
					emitProgress('transferring-assets', {
						currentAssetPath: asset.targetRepoPath,
						currentAssetAction: 'reuse',
						currentAssetIndex,
					});
					treeEntries.push({
						path: asset.targetRepoPath,
						mode: '100644',
						type: 'blob',
						sha: asset.gitBlobSha1,
					});
					reusedAssets += 1;
					processedAssets += 1;
				} else {
					emitProgress('transferring-assets', {
						currentAssetPath: asset.targetRepoPath,
						currentAssetAction: 'upload',
						currentAssetIndex,
					});
					const assetBlobSha = await this.createGitBlob(
						slug,
						bytesToBase64(asset.outputBytes),
						asset.gitBlobSha1,
						validatedToken.token,
					);
					treeEntries.push({
						path: asset.targetRepoPath,
						mode: '100644',
						type: 'blob',
						sha: assetBlobSha,
					});
					uploadedAssets += 1;
					processedAssets += 1;
				}
			}

			for (const deletePin of consumedDeletePins) {
				treeEntries.push({
					path: deletePin.repoPath,
					mode: '100644',
					type: 'blob',
					sha: null,
				});
			}

			emitProgress('creating-tree');
			const createdTreeSha = await this.createGitTree(slug, baseTreeSha, treeEntries, validatedToken.token);
			emitProgress('creating-commit');
			const createdCommitSha = await this.createGitCommit(
				slug,
				formatCommitMessageWithIntent(payload.commitMessage, payload.intentId),
				createdTreeSha,
				payload.baseCommitSha !== null ? [payload.baseCommitSha] : [],
				validatedToken.token,
			);

			const assetTransfer = {
				totalAssets,
				uploadedAssets,
				reusedAssets,
			};

			if (profile.publishMode === 'direct') {
				emitProgress('updating-ref');
				if (payload.baseCommitSha === null) {
					const refOutcome = await this.createGitRefWithOutcome(
						slug,
						`refs/heads/${profile.targetBranch}`,
						createdCommitSha,
						validatedToken.token,
					);
					if (refOutcome.kind === 'conflict') {
						return this.buildPublishConflict(slug, profile.targetBranch, payload.remotePath, createdCommitSha, payload.markdownBlobSha1, validatedToken.token, refOutcome.reason);
					}
					if (refOutcome.kind === 'uncertain') {
						return {
							status: 'reconciliation-required',
							reason: refOutcome.reason,
							partialCommitSha: createdCommitSha,
							prNumber: null,
							prBranch: null,
							prHeadSha: null,
						};
					}
				} else {
					const patchOutcome = await this.patchGitRefWithOutcome(
						slug,
						profile.targetBranch,
						createdCommitSha,
						validatedToken.token,
					);
					if (patchOutcome.kind === 'conflict') {
						return this.buildPublishConflict(slug, profile.targetBranch, payload.remotePath, createdCommitSha, payload.markdownBlobSha1, validatedToken.token, patchOutcome.reason);
					}
					if (patchOutcome.kind === 'uncertain') {
						return {
							status: 'reconciliation-required',
							reason: patchOutcome.reason,
							partialCommitSha: createdCommitSha,
							prNumber: null,
							prBranch: null,
							prHeadSha: null,
						};
					}
				}

				return {
					status: 'succeeded-direct',
					commitSha: createdCommitSha,
					publishedBlobSha: createdNoteBlobSha,
					commitUrl: `https://github.com/${slug.owner}/${slug.repo}/commit/${createdCommitSha}`,
					updatedAt: this.clock.nowIso(),
					assetTransfer,
				};
			}

			if (prBranch === null) {
				return {
					status: 'failed',
					code: 'validation-error',
					summary: 'PR branch could not be determined.',
					retryable: false,
				};
			}

			if (isUpdatingOpenPr && existingOpenPrNumber !== null) {
				emitProgress('updating-ref');
				const patchOutcome = await this.patchGitRefWithOutcome(
					slug,
					prBranch,
					createdCommitSha,
					validatedToken.token,
				);
				if (patchOutcome.kind === 'conflict') {
					return this.buildPublishConflict(slug, prBranch, payload.remotePath, createdCommitSha, payload.markdownBlobSha1, validatedToken.token, patchOutcome.reason);
				}
				if (patchOutcome.kind === 'uncertain') {
					return {
						status: 'reconciliation-required',
						reason: patchOutcome.reason,
						partialCommitSha: createdCommitSha,
						prNumber: existingOpenPrNumber,
						prBranch,
						prHeadSha: createdCommitSha,
					};
				}

				emitProgress('verifying-pr-head');
				let verifiedHeadSha: GitCommitSha1 | null;
				try {
					verifiedHeadSha = await this.getBranchHeadSha(slug, prBranch, validatedToken.token);
				} catch (error: unknown) {
					return {
						status: 'reconciliation-required',
						reason: toProviderError(error).message,
						partialCommitSha: createdCommitSha,
						prNumber: existingOpenPrNumber,
						prBranch,
						prHeadSha: createdCommitSha,
					};
				}
				if (verifiedHeadSha === null || verifiedHeadSha !== createdCommitSha) {
					return {
						status: 'reconciliation-required',
						reason: 'PR branch head could not be synchronously verified after update.',
						partialCommitSha: createdCommitSha,
						prNumber: existingOpenPrNumber,
						prBranch,
						prHeadSha: verifiedHeadSha ?? createdCommitSha,
					};
				}

				return {
					status: 'succeeded-pr',
					commitSha: createdCommitSha,
					publishedBlobSha: createdNoteBlobSha,
					prNumber: existingOpenPrNumber,
					prBranch,
					prHeadSha: verifiedHeadSha,
					prUrl: `https://github.com/${slug.owner}/${slug.repo}/pull/${existingOpenPrNumber}`,
					updatedAt: this.clock.nowIso(),
					assetTransfer,
				};
			}

			emitProgress('updating-ref');
			const createRefOutcome = await this.createGitRefWithOutcome(
				slug,
				`refs/heads/${prBranch}`,
				createdCommitSha,
				validatedToken.token,
			);
			if (createRefOutcome.kind === 'conflict') {
				return this.buildPublishConflict(slug, prBranch, payload.remotePath, createdCommitSha, payload.markdownBlobSha1, validatedToken.token, createRefOutcome.reason);
			}
			if (createRefOutcome.kind === 'uncertain') {
				return {
					status: 'reconciliation-required',
					reason: createRefOutcome.reason,
					partialCommitSha: createdCommitSha,
					prNumber: null,
					prBranch,
					prHeadSha: createdCommitSha,
				};
			}

			try {
				emitProgress('creating-pr');
				const createdPr = await this.createPullRequest(
					slug,
					{
						title: payload.prTitle && payload.prTitle.trim().length > 0
							? payload.prTitle.trim()
							: `Publish ${payload.remotePath}`,
						head: prBranch,
						base: profile.targetBranch,
						body: payload.prBody ?? buildSafeSinglePrBody(payload, consumedDeletePins),
					},
					validatedToken.token,
				);

				return {
					status: 'succeeded-pr',
					commitSha: createdCommitSha,
					publishedBlobSha: createdNoteBlobSha,
					prNumber: createdPr.prNumber,
					prBranch,
					prHeadSha: createdCommitSha,
					prUrl: createdPr.prUrl,
					updatedAt: this.clock.nowIso(),
					assetTransfer,
				};
			} catch (error: unknown) {
				const providerError = toProviderError(error);
				return {
					status: 'reconciliation-required',
					reason: providerError.message,
					partialCommitSha: createdCommitSha,
					prNumber: null,
					prBranch,
					prHeadSha: createdCommitSha,
				};
			}
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return {
				status: 'failed',
				code: providerError.code,
				summary: providerError.message,
				retryable: providerError.code === 'network-error' || providerError.code === 'api-error',
				...(providerError.httpStatus !== undefined ? { httpStatus: providerError.httpStatus } : {}),
			};
		}
	}

	public async reconcilePending(
		profile: AstroSiteProfileV1,
		token: string,
		record: PublicationIndexRecordV1 | PublicationIndexRecordV2,
	): Promise<ManualReconcileOutcome> {
		const pending = record.pendingPublish;
		if (!pending) {
			return {
				status: 'failed',
				summary: 'No pending publish intent exists on this publication index record.',
				retryable: false,
			};
		}

		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return {
				status: 'failed',
				summary: validatedToken.error,
				retryable: false,
			};
		}
		const parsedProfile = parseAstroSiteProfileV1(profile);
		if (!parsedProfile.ok) {
			return {
				status: 'failed',
				summary: parsedProfile.error,
				retryable: false,
			};
		}
		if (
			parsedProfile.value.targetRepo !== pending.targetRepo
			|| parsedProfile.value.targetBranch === undefined
			|| parsedProfile.value.targetBranch !== pending.targetBranch
		) {
			return {
				status: 'failed',
				summary: 'Active site profile destination does not match pending publish target repository or branch.',
				retryable: false,
			};
		}

		const activeBranch = pending.publishMode === 'pr' && pending.prBranch
			? pending.prBranch
			: pending.targetBranch;
		if (!safeRepoTargetPath(pending.remotePath)) {
			return {
				status: 'failed',
				summary: 'Pending publish remotePath is invalid or targets a protected directory.',
				retryable: false,
			};
		}
		if (!isValidGitBranchName(activeBranch)) {
			return {
				status: 'failed',
				summary: 'Pending publish active branch name is invalid.',
				retryable: false,
			};
		}

		try {
			const slug = parseRepoSlug(pending.targetRepo);
			const candidateBranches: string[] = pending.publishMode === 'pr' && pending.prBranch !== null
				? buildCandidatePrBranches(pending.prBranch, pending.intentId)
				: [activeBranch];

			const baseCommitSha = pending.baseCommitSha ?? null;
			const startedAtMs = Date.parse(pending.startedAt);
			const cutoffMs = Number.isFinite(startedAtMs)
				? startedAtMs - RECONCILE_LOOKBACK_GRACE_MS
				: Number.NEGATIVE_INFINITY;

			let matchedCommitSha: GitCommitSha1 | null = null;
			let matchedBranch: string = activeBranch;
			let pagesFetched = 0;
			let commitsScanned = 0;
			let sawExistingBranch = false;
			let sawMovedBranch = false;
			let anyBranchInconclusive = false;

			for (const candidateBranch of candidateBranches) {
				const currentHeadSha = await this.getBranchHeadSha(slug, candidateBranch, validatedToken.token);
				if (currentHeadSha === null) {
					continue;
				}
				sawExistingBranch = true;

				if (baseCommitSha !== null && currentHeadSha === baseCommitSha) {
					continue;
				}
				sawMovedBranch = true;

				let branchDefinitivelyExhausted = false;
				if (baseCommitSha !== null) {
					const compareResult = await this.tryCompareCommits(slug, baseCommitSha, currentHeadSha, validatedToken.token);
					if (compareResult !== null && compareResult.aheadBy <= MAX_COMPARE_AHEAD_BY) {
						commitsScanned += compareResult.commits.length;
						for (const item of compareResult.commits) {
							if (hasExactPublishIntentTrailer(item.message, pending.intentId)) {
								matchedCommitSha = item.sha;
								matchedBranch = candidateBranch;
								break;
							}
						}
						if (matchedCommitSha === null && (compareResult.status === 'ahead' || compareResult.status === 'identical')) {
							branchDefinitivelyExhausted = true;
						}
					}
				}

				if (matchedCommitSha === null && !branchDefinitivelyExhausted) {
					let stoppedEarly = false;
					for (let page = 1; page <= MAX_RECONCILE_PAGES; page += 1) {
						const pageCommits = await this.listBranchCommitsPage(
							slug,
							candidateBranch,
							page,
							RECONCILE_PER_PAGE,
							validatedToken.token,
						);
						pagesFetched += 1;

						for (const item of pageCommits) {
							commitsScanned += 1;
							if (baseCommitSha !== null && item.sha === baseCommitSha) {
								stoppedEarly = true;
								break;
							}
							if (hasExactPublishIntentTrailer(item.message, pending.intentId)) {
								matchedCommitSha = item.sha;
								matchedBranch = candidateBranch;
								break;
							}
							if (item.committerDateMs !== null && item.committerDateMs < cutoffMs) {
								stoppedEarly = true;
								break;
							}
						}

						if (matchedCommitSha !== null || stoppedEarly || pageCommits.length < RECONCILE_PER_PAGE) {
							if (matchedCommitSha === null && (stoppedEarly || pageCommits.length < RECONCILE_PER_PAGE)) {
								branchDefinitivelyExhausted = true;
							}
							break;
						}
					}
				}

				if (matchedCommitSha !== null) {
					break;
				}
				if (!branchDefinitivelyExhausted) {
					anyBranchInconclusive = true;
				}
			}

			const historyUrl = `https://github.com/${slug.owner}/${slug.repo}/commits/${encodePathSegments(matchedBranch)}`;

			if (pending.publishMode === 'direct') {
				if (matchedCommitSha === null) {
					if (!anyBranchInconclusive) {
						if (!sawExistingBranch) {
							if (baseCommitSha !== null) {
								await this.fetchCommitTreeSha(slug, baseCommitSha, validatedToken.token);
							} else {
								await this.assertRepositoryReadable(slug, validatedToken.token);
							}
						}
						const reason = !sawExistingBranch
							? 'Target branch does not exist on GitHub.'
							: !sawMovedBranch
								? 'Remote branch head still matches the pre-publish base commit.'
								: 'Pending publish intent trailer was not found in remote history.';
						return {
							status: 'not-found-cleared',
							reason,
							updatedAt: this.clock.nowIso(),
						};
					}
					return {
						status: 'unresolved-reconciliation-required',
						reason: `Scanned ${commitsScanned} commits across ${pagesFetched} page(s) without finding the pending publish trailer.`,
						historyUrl,
						pagesFetched,
						commitsScanned,
						updatedAt: this.clock.nowIso(),
					};
				}

				const committedFile = await this.getRemoteFileAtRef(slug, pending.remotePath, matchedCommitSha, validatedToken.token);
				if (committedFile === null) {
					return {
						status: 'unresolved-reconciliation-required',
						reason: `Matched commit ${matchedCommitSha.slice(0, 8)} does not contain "${pending.remotePath}"; cannot verify remote baseline blob SHA.`,
						historyUrl,
						pagesFetched,
						commitsScanned,
						updatedAt: this.clock.nowIso(),
					};
				}
				let verifiedOldPathDeleted: boolean | undefined;
				if (pending.migratedFromRemotePath !== undefined) {
					const oldCheck = await this.inspectOldPathAbsenceInCommit(
						slug,
						matchedCommitSha,
						pending.migratedFromRemotePath,
						validatedToken.token,
					);
					if (oldCheck.ambiguous) {
						return {
							status: 'unresolved-reconciliation-required',
							reason: `Matched commit ${matchedCommitSha.slice(0, 8)} verified "${pending.remotePath}", but deletion status of "${stripBidiAndControlChars(pending.migratedFromRemotePath)}" could not be verified unambiguously.`,
							historyUrl,
							pagesFetched,
							commitsScanned,
							updatedAt: this.clock.nowIso(),
						};
					}
					verifiedOldPathDeleted = oldCheck.deleted;
				}
				return {
					status: 'committed-and-merged',
					commitSha: matchedCommitSha,
					blobSha: committedFile.blobSha,
					updatedAt: this.clock.nowIso(),
					...(verifiedOldPathDeleted !== undefined ? { verifiedOldPathDeleted } : {}),
				};
			}

			// PR mode: inspect PRs even when head branch lookup returns 404 (e.g. auto-deleted head branches after merge/close).
			const prByNumber = new Map<number, PullRequestSummary>();
			const addPrCandidate = (pr: PullRequestSummary): void => {
				if (!prByNumber.has(pr.number)) {
					prByNumber.set(pr.number, pr);
				}
			};
			if (record.lastPrNumber !== null) {
				addPrCandidate(await this.getPullRequest(slug, record.lastPrNumber, validatedToken.token));
			}

			const branchesToQueryPrs = matchedCommitSha !== null ? [matchedBranch] : candidateBranches;
			for (const branch of branchesToQueryPrs) {
				const prListResult = await this.listPullRequestsForHeadStrict(
					slug,
					branch,
					pending.targetBranch,
					validatedToken.token,
				);
				if (prListResult.truncated) {
					return {
						status: 'unresolved-reconciliation-required',
						reason: `GitHub returned a truncated pull request list for branch "${branch}"; reconcile manually.`,
						historyUrl,
						pagesFetched,
						commitsScanned,
						updatedAt: this.clock.nowIso(),
					};
				}
				for (const pr of prListResult.prs) {
					addPrCandidate(pr);
				}
			}

			const commitMessageCache = new Map<string, string | null>();
			const getCachedCommitMessage = async (sha: GitCommitSha1): Promise<string | null> => {
				if (commitMessageCache.has(sha)) {
					return commitMessageCache.get(sha) ?? null;
				}
				const message = await this.tryFetchCommitMessage(slug, sha, validatedToken.token);
				commitMessageCache.set(sha, message);
				return message;
			};

			const expectedRepoLower = pending.targetRepo.toLowerCase();
			const allowedBranchSet = new Set<string>(candidateBranches);
			const matchingOpenPrs: Array<{ readonly pr: PullRequestSummary; readonly commitSha: GitCommitSha1 }> = [];
			const matchingMergedPrs: PullRequestSummary[] = [];
			const matchingClosedUnmergedPrs: PullRequestSummary[] = [];
			let sawUnprovedPrCandidate = false;

			for (const pr of prByNumber.values()) {
				if (
					pr.headRepoFullName === null
					|| pr.headRepoFullName.toLowerCase() !== expectedRepoLower
					|| pr.baseRef !== pending.targetBranch
					|| pr.headRef === null
					|| !allowedBranchSet.has(pr.headRef)
				) {
					continue;
				}

				if (pr.state === 'open' && !pr.merged) {
					if (matchedCommitSha !== null) {
						if (pr.headSha === null || pr.headSha === matchedCommitSha) {
							matchingOpenPrs.push({ pr, commitSha: matchedCommitSha });
						}
					} else if (pr.headSha !== null && pr.headSha !== baseCommitSha) {
						const headMsg = await getCachedCommitMessage(pr.headSha);
						if (headMsg !== null && hasExactPublishIntentTrailer(headMsg, pending.intentId)) {
							matchingOpenPrs.push({ pr, commitSha: pr.headSha });
						}
					}
					continue;
				}

				if (pr.merged) {
					const matchesBase = baseCommitSha !== null && pr.mergeCommitSha === baseCommitSha;
					if (matchesBase) {
						continue;
					}
					if (matchedCommitSha !== null) {
						if (pr.headSha === matchedCommitSha || pr.mergeCommitSha === matchedCommitSha) {
							matchingMergedPrs.push(pr);
						}
						continue;
					}

					const headMsg = pr.headSha !== null && pr.headSha !== baseCommitSha
						? await getCachedCommitMessage(pr.headSha)
						: null;
					if (headMsg !== null && hasExactPublishIntentTrailer(headMsg, pending.intentId)) {
						matchingMergedPrs.push(pr);
						continue;
					}
					const mergeMsg = pr.mergeCommitSha !== null && pr.mergeCommitSha !== baseCommitSha
						? await getCachedCommitMessage(pr.mergeCommitSha)
						: null;
					if (mergeMsg !== null && hasExactPublishIntentTrailer(mergeMsg, pending.intentId)) {
						matchingMergedPrs.push(pr);
						continue;
					}
					if (
						(headMsg !== null && hasDifferentPublishIntentTrailer(headMsg, pending.intentId))
						|| (mergeMsg !== null && hasDifferentPublishIntentTrailer(mergeMsg, pending.intentId))
					) {
						continue;
					}
					if (
						pr.mergeCommitSha !== null
						&& pr.mergeCommitSha !== baseCommitSha
						&& (pr.headSha === null || headMsg === null || pr.number === record.lastPrNumber)
					) {
						sawUnprovedPrCandidate = true;
					}
					continue;
				}

				if (pr.state === 'closed') {
					if (matchedCommitSha !== null) {
						if (pr.headSha === matchedCommitSha) {
							matchingClosedUnmergedPrs.push(pr);
						}
					} else if (pr.headSha !== null && pr.headSha !== baseCommitSha) {
						const headMsg = await getCachedCommitMessage(pr.headSha);
						if (headMsg !== null && hasExactPublishIntentTrailer(headMsg, pending.intentId)) {
							matchingClosedUnmergedPrs.push(pr);
						} else if (headMsg === null) {
							sawUnprovedPrCandidate = true;
						}
					}
				}
			}

			const totalMatches = matchingOpenPrs.length + matchingMergedPrs.length + matchingClosedUnmergedPrs.length;
			if (totalMatches > 1) {
				return {
					status: 'unresolved-reconciliation-required',
					reason: 'Multiple pull requests matched the pending publish commit; reconcile manually.',
					historyUrl,
					pagesFetched,
					commitsScanned,
					updatedAt: this.clock.nowIso(),
				};
			}

			if (matchingOpenPrs.length === 1) {
				const openMatch = matchingOpenPrs[0];
				if (openMatch) {
					const openBranch = openMatch.pr.headRef ?? matchedBranch;
					const committedFile = await this.getRemoteFileAtRef(
						slug,
						pending.remotePath,
						openMatch.commitSha,
						validatedToken.token,
					);
					if (committedFile === null) {
						return {
							status: 'unresolved-reconciliation-required',
							reason: `Matched PR commit ${openMatch.commitSha.slice(0, 8)} does not contain "${pending.remotePath}"; cannot verify remote blob SHA.`,
							historyUrl,
							pagesFetched,
							commitsScanned,
							updatedAt: this.clock.nowIso(),
						};
					}
					return {
						status: 'pr-open',
						prNumber: openMatch.pr.number,
						prBranch: openBranch,
						prHeadSha: openMatch.commitSha,
						blobSha: committedFile.blobSha,
						updatedAt: this.clock.nowIso(),
					};
				}
			}

			if (matchingMergedPrs.length === 1) {
				const matchedPr = matchingMergedPrs[0];
				if (matchedPr) {
					if (matchedPr.mergeCommitSha === null) {
						return {
							status: 'unresolved-reconciliation-required',
							reason: `Pull request #${matchedPr.number} is marked merged, but GitHub did not return a merge commit SHA.`,
							historyUrl,
							pagesFetched,
							commitsScanned,
							updatedAt: this.clock.nowIso(),
						};
					}
					const mergedFile = await this.tryGetRemoteFileAtRefStrict(
						slug,
						pending.remotePath,
						matchedPr.mergeCommitSha,
						validatedToken.token,
					);
					if (mergedFile === null) {
						return {
							status: 'unresolved-reconciliation-required',
							reason: `Merged pull request #${matchedPr.number} commit ${matchedPr.mergeCommitSha.slice(0, 8)} is unreachable or does not contain "${pending.remotePath}".`,
							historyUrl,
							pagesFetched,
							commitsScanned,
							updatedAt: this.clock.nowIso(),
						};
					}
					let verifiedOldPathDeleted: boolean | undefined;
					if (pending.migratedFromRemotePath !== undefined) {
						const oldCheck = await this.inspectOldPathAbsenceInCommit(
							slug,
							matchedPr.mergeCommitSha,
							pending.migratedFromRemotePath,
							validatedToken.token,
						);
						if (oldCheck.ambiguous) {
							return {
								status: 'unresolved-reconciliation-required',
								reason: `Merged pull request #${matchedPr.number} verified "${pending.remotePath}", but deletion status of "${stripBidiAndControlChars(pending.migratedFromRemotePath)}" could not be verified unambiguously.`,
								historyUrl,
								pagesFetched,
								commitsScanned,
								updatedAt: this.clock.nowIso(),
							};
						}
						verifiedOldPathDeleted = oldCheck.deleted;
					}
					return {
						status: 'pr-merged',
						prNumber: matchedPr.number,
						prBranch: matchedPr.headRef ?? matchedBranch,
						prHeadSha: matchedPr.headSha,
						commitSha: matchedPr.mergeCommitSha,
						blobSha: mergedFile.blobSha,
						updatedAt: normalizeGitHubTimestampOrFallback(matchedPr.mergedAt, this.clock.nowIso()),
						...(verifiedOldPathDeleted !== undefined ? { verifiedOldPathDeleted } : {}),
					};
				}
			}

			if (matchingClosedUnmergedPrs.length === 1) {
				const closedPr = matchingClosedUnmergedPrs[0];
				if (closedPr) {
					return {
						status: 'pr-closed-unmerged',
						prNumber: closedPr.number,
						prBranch: closedPr.headRef ?? matchedBranch,
						prHeadSha: closedPr.headSha,
						reason: `Pull request #${closedPr.number} was closed without merging.`,
						updatedAt: this.clock.nowIso(),
					};
				}
			}

			if (matchedCommitSha !== null) {
				return {
					status: 'unresolved-reconciliation-required',
					reason: 'Commit was pushed to the PR branch, but no open, merged, or closed pull request was found.',
					historyUrl,
					pagesFetched,
					commitsScanned,
					updatedAt: this.clock.nowIso(),
				};
			}

			if (anyBranchInconclusive || sawUnprovedPrCandidate) {
				return {
					status: 'unresolved-reconciliation-required',
					reason: sawUnprovedPrCandidate
						? 'A pull request exists for the pending branch, but its publish intent trailer could not be verified automatically; reconcile manually.'
						: `Scanned ${commitsScanned} commits across ${pagesFetched} page(s) without finding the pending publish trailer.`,
					historyUrl,
					pagesFetched,
					commitsScanned,
					updatedAt: this.clock.nowIso(),
				};
			}

			if (!sawExistingBranch) {
				if (baseCommitSha !== null) {
					await this.fetchCommitTreeSha(slug, baseCommitSha, validatedToken.token);
				} else {
					await this.assertRepositoryReadable(slug, validatedToken.token);
				}
			}
			const reason = !sawExistingBranch
				? 'Pending pull request branch does not exist on GitHub.'
				: !sawMovedBranch
					? 'Remote branch head still matches the pre-publish base commit.'
					: 'Pending publish intent trailer was not found in remote history.';
			return {
				status: 'not-found-cleared',
				reason,
				updatedAt: this.clock.nowIso(),
			};
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return {
				status: 'failed',
				summary: providerError.message,
				retryable: providerError.code === 'network-error' || providerError.code === 'api-error',
			};
		}
	}

	public async verifyCommitBySha(
		profile: AstroSiteProfileV1,
		token: string,
		commitSha: GitCommitSha1,
		remotePath: PosixRelativePath,
		pendingContext?: PendingCommitVerificationContext,
	): Promise<CommitVerificationResult> {
		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return { ok: false, code: 'invalid-token', summary: validatedToken.error };
		}
		const parsedProfile = parseAstroSiteProfileV1(profile);
		if (!parsedProfile.ok) {
			return { ok: false, code: 'validation-error', summary: parsedProfile.error };
		}
		if (!isGitCommitSha1(commitSha)) {
			return { ok: false, code: 'validation-error', summary: 'Commit SHA must be a 40-character lowercase hex SHA-1.' };
		}
		if (!safeRepoTargetPath(remotePath)) {
			return { ok: false, code: 'validation-error', summary: 'Remote path is invalid or targets a protected path.' };
		}
		if (pendingContext !== undefined) {
			if (
				parsedProfile.value.targetRepo !== pendingContext.targetRepo
				|| parsedProfile.value.targetBranch !== pendingContext.targetBranch
			) {
				return {
					ok: false,
					code: 'validation-error',
					summary: 'Active site profile destination does not match the pending publish target repository or branch.',
				};
			}
			if (pendingContext.baseCommitSha !== null && commitSha === pendingContext.baseCommitSha) {
				return {
					ok: false,
					code: 'validation-error',
					summary: 'Commit SHA matches the pre-publish base commit and cannot be bound as the new publish result.',
				};
			}
			if (pendingContext.publishMode === 'pr') {
				if (pendingContext.prBranch === null || !isValidGitBranchName(pendingContext.prBranch)) {
					return {
						ok: false,
						code: 'validation-error',
						summary: 'Pending pull request branch metadata is missing or invalid; cannot verify PR commit.',
					};
				}
				if (
					pendingContext.expectedPrNumber !== null
					&& (!Number.isSafeInteger(pendingContext.expectedPrNumber) || pendingContext.expectedPrNumber < 1)
				) {
					return {
						ok: false,
						code: 'validation-error',
						summary: 'Pending pull request number is invalid.',
					};
				}
			}
		}

		const slug = parseRepoSlug(parsedProfile.value.targetRepo);
		try {
			const commitResponse = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/commits/${commitSha}`,
				validatedToken.token,
			);
			if (commitResponse.status >= 400) {
				const message = extractApiMessage(commitResponse.body, `Commit verification failed with HTTP ${commitResponse.status}.`);
				return {
					ok: false,
					code: mapHttpErrorCode(commitResponse.status, commitResponse.headers, message),
					summary: message,
				};
			}
			if (!isPlainRecord(commitResponse.body) || commitResponse.body.sha !== commitSha) {
				return {
					ok: false,
					code: 'api-error',
					summary: 'GitHub commit verification returned unexpected commit metadata.',
				};
			}

			const expectedCommitUrl = `https://github.com/${slug.encodedOwner}/${slug.encodedRepo}/commit/${commitSha}`;
			const rawHtmlUrl = commitResponse.body.html_url;
			const htmlUrl = (
				typeof rawHtmlUrl === 'string'
				&& isSafeHttpsUrl(rawHtmlUrl, 'github.com')
				&& (
					rawHtmlUrl === expectedCommitUrl
					|| rawHtmlUrl.startsWith(`${expectedCommitUrl}?`)
					|| rawHtmlUrl.startsWith(`${expectedCommitUrl}#`)
				)
			)
				? rawHtmlUrl
				: expectedCommitUrl;

			if (pendingContext?.publishMode === 'pr') {
				return await this.verifyPrCommitAssociation(
					slug,
					validatedToken.token,
					commitSha,
					remotePath,
					htmlUrl,
					pendingContext,
				);
			}

			const remoteFile = await this.getRemoteFileAtRef(slug, remotePath, commitSha, validatedToken.token);
			let verifiedOldPathDeleted: boolean | undefined;
			let oldPathCheckAmbiguous: boolean | undefined;
			if (pendingContext?.migratedFromRemotePath !== undefined && remoteFile !== null) {
				const oldCheck = await this.inspectOldPathAbsenceInCommit(
					slug,
					commitSha,
					pendingContext.migratedFromRemotePath,
					validatedToken.token,
				);
				if (oldCheck.ambiguous) {
					oldPathCheckAmbiguous = true;
					verifiedOldPathDeleted = false;
				} else {
					verifiedOldPathDeleted = oldCheck.deleted;
				}
			}
			return {
				ok: true,
				commitSha,
				blobSha: remoteFile?.blobSha ?? null,
				commitUrl: htmlUrl,
				...(verifiedOldPathDeleted !== undefined ? { verifiedOldPathDeleted } : {}),
				...(oldPathCheckAmbiguous !== undefined ? { oldPathCheckAmbiguous } : {}),
			};
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return {
				ok: false,
				code: providerError.code,
				summary: providerError.message,
			};
		}
	}

	private async verifyPrCommitAssociation(
		slug: ParsedRepoSlug,
		token: string,
		commitSha: GitCommitSha1,
		remotePath: PosixRelativePath,
		commitUrl: string,
		pendingContext: PendingCommitVerificationContext,
	): Promise<CommitVerificationResult> {
		if (pendingContext.prBranch === null) {
			return {
				ok: false,
				code: 'validation-error',
				summary: 'Pending pull request branch metadata is missing; cannot verify PR commit.',
			};
		}
		const candidateBranches = buildCandidatePrBranches(pendingContext.prBranch, pendingContext.intentId);
		if (candidateBranches.length === 0) {
			return {
				ok: false,
				code: 'validation-error',
				summary: 'No valid candidate pull request branches exist for verification.',
			};
		}
		const allowedBranchSet = new Set<string>(candidateBranches);

		let candidatePrs: PullRequestSummary[];
		if (pendingContext.expectedPrNumber !== null) {
			candidatePrs = [await this.getPullRequest(slug, pendingContext.expectedPrNumber, token)];
		} else {
			const byPrNumber = new Map<number, PullRequestSummary>();
			for (const branch of candidateBranches) {
				const listResult = await this.listPullRequestsForHeadStrict(slug, branch, pendingContext.targetBranch, token);
				if (listResult.truncated) {
					return {
						ok: false,
						code: 'api-error',
						summary: `GitHub returned a truncated pull request list for branch "${branch}"; cannot verify PR association unambiguously.`,
					};
				}
				for (const pr of listResult.prs) {
					if (!byPrNumber.has(pr.number)) {
						byPrNumber.set(pr.number, pr);
					}
				}
			}
			candidatePrs = Array.from(byPrNumber.values());
		}

		const branchHeadCache = new Map<string, GitCommitSha1 | null>();
		const getCachedBranchHead = async (branch: string): Promise<GitCommitSha1 | null> => {
			if (branchHeadCache.has(branch)) {
				return branchHeadCache.get(branch) ?? null;
			}
			const head = await this.getBranchHeadSha(slug, branch, token);
			branchHeadCache.set(branch, head);
			return head;
		};

		const expectedRepoLower = pendingContext.targetRepo.toLowerCase();
		const matchedPrs: PullRequestSummary[] = [];

		for (const pr of candidatePrs) {
			if (
				!Number.isSafeInteger(pr.number)
				|| pr.number < 1
				|| pr.headRepoFullName === null
				|| pr.headRepoFullName.toLowerCase() !== expectedRepoLower
				|| pr.baseRef !== pendingContext.targetBranch
				|| pr.headRef === null
				|| !allowedBranchSet.has(pr.headRef)
			) {
				continue;
			}

			let matchesCommit = false;
			if (pr.merged) {
				matchesCommit = (pr.headSha !== null && commitSha === pr.headSha)
					|| (pr.mergeCommitSha !== null && commitSha === pr.mergeCommitSha);
			} else if (pr.state === 'open') {
				const liveHeadSha = await getCachedBranchHead(pr.headRef);
				matchesCommit = (pr.headSha !== null && commitSha === pr.headSha)
					|| (liveHeadSha !== null && commitSha === liveHeadSha);
			} else {
				matchesCommit = pr.headSha !== null && commitSha === pr.headSha;
			}

			if (matchesCommit) {
				matchedPrs.push(pr);
			}
		}

		if (matchedPrs.length === 0) {
			return {
				ok: false,
				code: 'validation-error',
				summary: `Commit ${commitSha.slice(0, 8)} does not match any non-fork pull request for "${pendingContext.targetBranch}".`,
			};
		}
		if (matchedPrs.length > 1) {
			return {
				ok: false,
				code: 'validation-error',
				summary: `Commit ${commitSha.slice(0, 8)} matched multiple pull requests; cannot bind unambiguously.`,
			};
		}

		const matchedPr = matchedPrs[0];
		if (!matchedPr || matchedPr.headRef === null || matchedPr.baseRef === null) {
			return {
				ok: false,
				code: 'validation-error',
				summary: 'Matched pull request response was missing required branch metadata.',
			};
		}

		if (matchedPr.merged) {
			if (matchedPr.headSha === null) {
				return {
					ok: false,
					code: 'validation-error',
					summary: `Merged pull request #${matchedPr.number} did not include a valid head SHA.`,
				};
			}
			if (matchedPr.mergeCommitSha === null) {
				return {
					ok: false,
					code: 'validation-error',
					summary: `Merged pull request #${matchedPr.number} did not include a merge commit SHA.`,
				};
			}
			if (pendingContext.baseCommitSha !== null && matchedPr.mergeCommitSha === pendingContext.baseCommitSha) {
				return {
					ok: false,
					code: 'validation-error',
					summary: `Merged pull request #${matchedPr.number} merge commit matches the pre-publish base commit.`,
				};
			}
			const mergedFile = await this.tryGetRemoteFileAtRefStrict(
				slug,
				remotePath,
				matchedPr.mergeCommitSha,
				token,
			);
			if (mergedFile === null) {
				return {
					ok: false,
					code: 'validation-error',
					summary: `Merged pull request #${matchedPr.number} commit ${matchedPr.mergeCommitSha.slice(0, 8)} does not contain "${remotePath}" on GitHub.`,
				};
			}
			let verifiedOldPathDeleted: boolean | undefined;
			let oldPathCheckAmbiguous: boolean | undefined;
			if (pendingContext.migratedFromRemotePath !== undefined) {
				const oldCheck = await this.inspectOldPathAbsenceInCommit(
					slug,
					matchedPr.mergeCommitSha,
					pendingContext.migratedFromRemotePath,
					token,
				);
				if (oldCheck.ambiguous) {
					oldPathCheckAmbiguous = true;
					verifiedOldPathDeleted = false;
				} else {
					verifiedOldPathDeleted = oldCheck.deleted;
				}
			}
			return {
				ok: true,
				commitSha,
				blobSha: mergedFile.blobSha,
				commitUrl,
				associatedPr: {
					prNumber: matchedPr.number,
					state: 'closed',
					merged: true,
					headRef: matchedPr.headRef,
					headSha: matchedPr.headSha,
					baseRef: matchedPr.baseRef,
					mergeCommitSha: matchedPr.mergeCommitSha,
					mergedBlobSha: mergedFile.blobSha,
				},
				...(verifiedOldPathDeleted !== undefined ? { verifiedOldPathDeleted } : {}),
				...(oldPathCheckAmbiguous !== undefined ? { oldPathCheckAmbiguous } : {}),
			};
		}

		if (matchedPr.state === 'open') {
			const actualPrHeadSha = await getCachedBranchHead(matchedPr.headRef);
			if (actualPrHeadSha === null) {
				return {
					ok: false,
					code: 'validation-error',
					summary: `Pull request #${matchedPr.number} branch "${matchedPr.headRef}" no longer exists on GitHub.`,
				};
			}
			if (actualPrHeadSha !== commitSha) {
				return {
					ok: false,
					code: 'validation-error',
					summary: `Commit ${commitSha.slice(0, 8)} is stale and does not match the current head of pull request #${matchedPr.number}.`,
				};
			}
			const remoteFile = await this.getRemoteFileAtRef(slug, remotePath, actualPrHeadSha, token);
			return {
				ok: true,
				commitSha,
				blobSha: remoteFile?.blobSha ?? null,
				commitUrl,
				associatedPr: {
					prNumber: matchedPr.number,
					state: 'open',
					merged: false,
					headRef: matchedPr.headRef,
					headSha: actualPrHeadSha,
					baseRef: matchedPr.baseRef,
					mergeCommitSha: null,
					mergedBlobSha: null,
				},
			};
		}

		return {
			ok: false,
			code: 'validation-error',
			summary: `Associated pull request #${matchedPr.number} was closed without merging.`,
		};
	}

	public async observeCommitChecks(input: {
		readonly targetRepo: string;
		readonly commitSha: GitCommitSha1;
		readonly targetKind: 'merged-commit' | 'pr-head';
		readonly token: string;
	}): Promise<CiObservationResult> {
		const observedAt = this.clock.nowIso();
		const buildUnavailable = (message: string): CiObservationResult => aggregateCiObservation({
			...(isValidGitHubRepoSlug(input.targetRepo) ? { targetRepo: input.targetRepo } : {}),
			observedCommitSha: input.commitSha,
			targetKind: input.targetKind,
			observedAt,
			checkRuns: { ok: false, httpStatus: null, kind: 'unavailable', message },
			commitStatus: { ok: false, httpStatus: null, kind: 'unavailable' },
		});

		const validatedToken = validateGitHubPatInput(input.token);
		if (!validatedToken.ok) {
			return buildUnavailable(validatedToken.error);
		}
		if (!isGitCommitSha1(input.commitSha)) {
			return buildUnavailable('Commit SHA must be a 40-character lowercase hex SHA-1.');
		}
		let slug: ParsedRepoSlug;
		try {
			slug = parseRepoSlug(input.targetRepo);
		} catch (error: unknown) {
			return buildUnavailable(toProviderError(error).message);
		}

		let checkRunsInput: CiEndpointObservationInput & {
			readonly items?: readonly unknown[];
			readonly reportedTotalCount?: number | null;
		};
		try {
			const collected: unknown[] = [];
			let lastStatus: number | null = null;
			let reportedTotalCount: number | null = null;
			let truncated = false;
			let endpointError: { readonly kind: 'permission-missing' | 'unavailable'; readonly message: string } | null = null;

			for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page += 1) {
				const res = await this.requestJson(
					'GET',
					`/repos/${slug.encodedOwner}/${slug.encodedRepo}/commits/${input.commitSha}/check-runs?per_page=${CHECK_RUNS_PER_PAGE}&page=${page}`,
					validatedToken.token,
					undefined,
					15_000,
					1,
				);
				lastStatus = res.status;
				if (res.status >= 400) {
					endpointError = classifyObservationHttpError(res.status, res.headers, res.body, 'checks');
					break;
				}
				if (!isPlainRecord(res.body) || !isUnknownArray(res.body.check_runs)) {
					endpointError = {
						kind: 'unavailable',
						message: 'GitHub check-runs response was malformed.',
					};
					break;
				}
				if (res.body.total_count !== undefined) {
					if (
						typeof res.body.total_count !== 'number'
						|| !Number.isSafeInteger(res.body.total_count)
						|| res.body.total_count < 0
					) {
						endpointError = {
							kind: 'unavailable',
							message: 'GitHub check-runs total_count was invalid.',
						};
						break;
					}
					reportedTotalCount = res.body.total_count;
				}

				for (const item of res.body.check_runs) {
					collected.push(item);
				}

				const hasMore = hasNextLinkPage(res.headers)
					|| (reportedTotalCount !== null && collected.length < reportedTotalCount);
				if (!hasMore || res.body.check_runs.length < CHECK_RUNS_PER_PAGE) {
					if (reportedTotalCount !== null && collected.length < reportedTotalCount) {
						truncated = true;
					}
					break;
				}
				if (page === MAX_CHECK_RUN_PAGES) {
					truncated = true;
				}
			}

			if (endpointError !== null) {
				checkRunsInput = {
					ok: false,
					httpStatus: lastStatus,
					kind: endpointError.kind,
					message: endpointError.message,
				};
			} else {
				checkRunsInput = {
					ok: true,
					httpStatus: lastStatus,
					kind: 'ok',
					count: collected.length,
					truncated,
					items: collected,
					reportedTotalCount,
				};
			}
		} catch (error: unknown) {
			checkRunsInput = {
				ok: false,
				httpStatus: null,
				kind: 'unavailable',
				message: toProviderError(error).message,
			};
		}

		let commitStatusInput: CiEndpointObservationInput & {
			readonly combinedState?: unknown;
			readonly statuses?: readonly unknown[];
		};
		try {
			const res = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/commits/${input.commitSha}/status?per_page=${CHECK_RUNS_PER_PAGE}`,
				validatedToken.token,
				undefined,
				15_000,
				1,
			);
			if (res.status >= 400) {
				const classified = classifyObservationHttpError(res.status, res.headers, res.body, 'commit statuses');
				commitStatusInput = {
					ok: false,
					httpStatus: res.status,
					kind: classified.kind,
					message: classified.message,
				};
			} else if (!isPlainRecord(res.body) || !isUnknownArray(res.body.statuses)) {
				commitStatusInput = {
					ok: false,
					httpStatus: res.status,
					kind: 'unavailable',
					message: 'GitHub commit status response was malformed.',
				};
			} else if (
				hasNextLinkPage(res.headers)
				|| (typeof res.body.total_count === 'number' && Number.isSafeInteger(res.body.total_count) && res.body.total_count > res.body.statuses.length)
			) {
				commitStatusInput = {
					ok: false,
					httpStatus: res.status,
					kind: 'unavailable',
					count: res.body.statuses.length,
					truncated: true,
					message: 'GitHub returned more commit statuses than the single-page limit.',
				};
			} else {
				commitStatusInput = {
					ok: true,
					httpStatus: res.status,
					kind: 'ok',
					count: res.body.statuses.length,
					combinedState: res.body.state,
					statuses: res.body.statuses,
				};
			}
		} catch (error: unknown) {
			commitStatusInput = {
				ok: false,
				httpStatus: null,
				kind: 'unavailable',
				message: toProviderError(error).message,
			};
		}

		return aggregateCiObservation({
			targetRepo: input.targetRepo,
			observedCommitSha: input.commitSha,
			targetKind: input.targetKind,
			observedAt,
			checkRuns: checkRunsInput,
			commitStatus: commitStatusInput,
		});
	}

	public async observeLatestDeployment(input: {
		readonly targetRepo: string;
		readonly commitSha: GitCommitSha1;
		readonly environment: string;
		readonly siteOriginUrl: string;
		readonly siteBase: string;
		readonly token: string;
	}): Promise<LayerADeploymentResult> {
		const env = input.environment;
		const failUnavailable = (message: string, deploymentId?: number, deploymentState?: string, observedCommitSha?: GitCommitSha1): LayerADeploymentResult => ({
			status: 'unavailable',
			reasonCode: 'UNAVAILABLE',
			environment: env,
			...(deploymentId !== undefined ? { deploymentId } : {}),
			...(deploymentState !== undefined ? { deploymentState } : {}),
			...(observedCommitSha !== undefined ? { observedCommitSha } : {}),
			message: sanitizeErrorSummary(message),
		});

		const validatedToken = validateGitHubPatInput(input.token);
		if (!validatedToken.ok) {
			return failUnavailable(validatedToken.error);
		}
		if (!isGitCommitSha1(input.commitSha)) {
			return failUnavailable('Commit SHA must be a 40-character lowercase hex SHA-1.');
		}
		if (!isValidGitHubEnvironment(env)) {
			return failUnavailable('Configured GitHub environment name is invalid.');
		}
		const originCheck = validateSiteOriginUrl(input.siteOriginUrl);
		if (!originCheck.ok) {
			return failUnavailable(originCheck.error);
		}
		if (!isValidSiteBase(input.siteBase)) {
			return failUnavailable('Configured site base path is invalid.');
		}

		let slug: ParsedRepoSlug;
		try {
			slug = parseRepoSlug(input.targetRepo);
		} catch (error: unknown) {
			return failUnavailable(toProviderError(error).message);
		}

		try {
			const deploymentsRes = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/deployments?environment=${encodeURIComponent(env)}&per_page=${DEPLOYMENTS_PER_PAGE}`,
				validatedToken.token,
				undefined,
				15_000,
				1,
			);
			if (deploymentsRes.status >= 400) {
				const classified = classifyObservationHttpError(deploymentsRes.status, deploymentsRes.headers, deploymentsRes.body, 'deployments');
				if (classified.kind === 'permission-missing') {
					return {
						status: 'permission-missing',
						reasonCode: 'PERMISSION_MISSING',
						environment: env,
						message: classified.message,
					};
				}
				return failUnavailable(classified.message);
			}
			if (!isUnknownArray(deploymentsRes.body)) {
				return failUnavailable('GitHub deployments response was not an array.');
			}
			if (deploymentsRes.body.length === 0) {
				return {
					status: 'pending-deployment',
					reasonCode: 'NO_DEPLOYMENT_FOUND',
					environment: env,
					message: `No GitHub deployment has been recorded yet for environment "${sanitizeDisplayText(env, 80)}".`,
				};
			}

			interface DeploymentCandidate {
				readonly id: number;
				readonly sha: GitCommitSha1;
				readonly createdAtMs: number;
			}

			const candidates: DeploymentCandidate[] = [];
			for (const entry of deploymentsRes.body) {
				if (!isPlainRecord(entry)) {
					return failUnavailable('GitHub deployments response contained a malformed entry.');
				}
				if (typeof entry.id !== 'number' || !Number.isSafeInteger(entry.id) || entry.id < 1) {
					return failUnavailable('GitHub deployment entry contained an invalid deployment ID.');
				}
				if (typeof entry.environment !== 'string' || entry.environment.toLowerCase() !== env.toLowerCase()) {
					return failUnavailable('GitHub deployment entry environment did not match the configured environment.');
				}
				if (!isGitCommitSha1(entry.sha)) {
					return failUnavailable('GitHub deployment entry contained an invalid commit SHA.');
				}
				const createdAtMs = parseTimestampMs(entry.created_at);
				if (entry.created_at !== undefined && createdAtMs === null) {
					return failUnavailable('GitHub deployment entry contained an invalid created_at timestamp.');
				}
				candidates.push({
					id: entry.id,
					sha: asGitCommitSha1(entry.sha),
					createdAtMs: createdAtMs ?? Number.NEGATIVE_INFINITY,
				});
			}

			candidates.sort((left, right) => {
				if (right.createdAtMs !== left.createdAtMs) {
					return right.createdAtMs - left.createdAtMs;
				}
				return right.id - left.id;
			});

			const latest = candidates[0];
			if (!latest) {
				return {
					status: 'pending-deployment',
					reasonCode: 'NO_DEPLOYMENT_FOUND',
					environment: env,
				};
			}

			if (latest.sha !== input.commitSha) {
				return {
					status: 'superseded',
					reasonCode: 'SUPERSEDED_BEFORE_VERIFY',
					deploymentId: latest.id,
					environment: env,
					observedCommitSha: latest.sha,
					message: `A newer deployment (${latest.sha.slice(0, 8)}) superseded commit ${input.commitSha.slice(0, 8)} for environment "${sanitizeDisplayText(env, 80)}".`,
				};
			}

			const statusesRes = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/deployments/${latest.id}/statuses?per_page=${DEPLOYMENTS_PER_PAGE}`,
				validatedToken.token,
				undefined,
				15_000,
				1,
			);
			if (statusesRes.status >= 400) {
				const classified = classifyObservationHttpError(statusesRes.status, statusesRes.headers, statusesRes.body, 'deployments');
				if (classified.kind === 'permission-missing') {
					return {
						status: 'permission-missing',
						reasonCode: 'PERMISSION_MISSING',
						deploymentId: latest.id,
						environment: env,
						observedCommitSha: latest.sha,
						message: classified.message,
					};
				}
				return failUnavailable(classified.message, latest.id, undefined, latest.sha);
			}
			if (!isUnknownArray(statusesRes.body)) {
				return failUnavailable('GitHub deployment statuses response was not an array.', latest.id, undefined, latest.sha);
			}
			if (statusesRes.body.length === 0) {
				return {
					status: 'pending-deployment',
					reasonCode: 'DEPLOYMENT_PENDING',
					deploymentId: latest.id,
					environment: env,
					observedCommitSha: latest.sha,
					message: 'Deployment exists on GitHub, waiting for its first status update.',
				};
			}

			interface DeploymentStatusCandidate {
				readonly index: number;
				readonly id: number;
				readonly createdAtMs: number;
				readonly state: string;
				readonly environmentUrl: unknown;
			}

			const parsedStatuses: DeploymentStatusCandidate[] = [];
			for (let index = 0; index < statusesRes.body.length; index += 1) {
				const entry = statusesRes.body[index];
				if (!isPlainRecord(entry) || typeof entry.state !== 'string') {
					return failUnavailable('GitHub deployment status entry was malformed.', latest.id, undefined, latest.sha);
				}
				const id = typeof entry.id === 'number' && Number.isSafeInteger(entry.id) && entry.id >= 1
					? entry.id
					: 0;
				const createdAtMs = parseTimestampMs(entry.created_at);
				if (entry.created_at !== undefined && createdAtMs === null) {
					return failUnavailable('GitHub deployment status entry contained an invalid created_at timestamp.', latest.id, undefined, latest.sha);
				}
				parsedStatuses.push({
					index,
					id,
					createdAtMs: createdAtMs ?? Number.NEGATIVE_INFINITY,
					state: entry.state,
					environmentUrl: entry.environment_url,
				});
			}

			parsedStatuses.sort((left, right) => {
				if (right.createdAtMs !== left.createdAtMs) {
					return right.createdAtMs - left.createdAtMs;
				}
				if (right.id !== left.id) {
					return right.id - left.id;
				}
				return left.index - right.index;
			});

			const newest = parsedStatuses[0];
			if (!newest) {
				return {
					status: 'pending-deployment',
					reasonCode: 'DEPLOYMENT_PENDING',
					deploymentId: latest.id,
					environment: env,
					observedCommitSha: latest.sha,
				};
			}

			if (PENDING_DEPLOYMENT_STATES.has(newest.state)) {
				return {
					status: 'pending-deployment',
					reasonCode: 'DEPLOYMENT_PENDING',
					deploymentId: latest.id,
					environment: env,
					deploymentState: newest.state,
					observedCommitSha: latest.sha,
					message: `GitHub deployment is currently ${newest.state}.`,
				};
			}
			if (FAILED_DEPLOYMENT_STATES.has(newest.state)) {
				return {
					status: 'deployment-failed',
					reasonCode: 'DEPLOYMENT_FAILED',
					deploymentId: latest.id,
					environment: env,
					deploymentState: newest.state,
					observedCommitSha: latest.sha,
					message: `GitHub deployment reported status "${newest.state}".`,
				};
			}
			if (newest.state === 'inactive') {
				return {
					status: 'deployment-failed',
					reasonCode: 'DEPLOYMENT_INACTIVE',
					deploymentId: latest.id,
					environment: env,
					deploymentState: 'inactive',
					observedCommitSha: latest.sha,
					message: 'GitHub deployment is marked inactive and is no longer serving the site.',
				};
			}
			if (newest.state === 'success') {
				const envUrlCheck = validateEnvironmentUrl(newest.environmentUrl, originCheck.origin, input.siteBase);
				if (!envUrlCheck.ok) {
					return {
						status: 'verification-mismatch',
						reasonCode: 'ENVIRONMENT_URL_MISMATCH',
						deploymentId: latest.id,
						environment: env,
						deploymentState: 'success',
						observedCommitSha: latest.sha,
						message: envUrlCheck.error,
					};
				}
				return {
					status: 'ready',
					reasonCode: 'VERIFIED',
					deploymentId: latest.id,
					environment: env,
					deploymentState: 'success',
					observedCommitSha: latest.sha,
					environmentUrl: envUrlCheck.url,
				};
			}

			return failUnavailable(
				`GitHub deployment returned unrecognized status "${sanitizeDisplayText(newest.state, 64)}".`,
				latest.id,
				sanitizeDisplayText(newest.state, 64),
				latest.sha,
			);
		} catch (error: unknown) {
			return failUnavailable(toProviderError(error).message);
		}
	}

	public async getCommitTreeSha(input: {
		readonly targetRepo: string;
		readonly commitSha: GitCommitSha1;
		readonly token: string;
	}): Promise<GitCommitSha1> {
		const validatedToken = this.requireValidToken(input.token);
		if (!isGitCommitSha1(input.commitSha)) {
			throw new GitHubProviderError('validation-error', 'Commit SHA must be a 40-character lowercase hex SHA-1.');
		}
		const slug = parseRepoSlug(input.targetRepo);
		const treeSha = await this.fetchCommitTreeSha(slug, input.commitSha, validatedToken, 1);
		if (!isGitCommitSha1(treeSha)) {
			throw new GitHubProviderError('api-error', 'GitHub commit response did not contain a valid SHA-1 tree digest.');
		}
		return asGitCommitSha1(treeSha);
	}

	private requireValidToken(token: string): string {
		const validated = validateGitHubPatInput(token);
		if (!validated.ok) {
			throw new GitHubProviderError('invalid-token', validated.error);
		}
		return validated.token;
	}

	private requireValidProfile(profile: AstroSiteProfileV1): AstroSiteProfileV1 {
		const parsed = parseAstroSiteProfileV1(profile);
		if (!parsed.ok) {
			throw new GitHubProviderError('validation-error', parsed.error);
		}
		return parsed.value;
	}

	private parseScopesHeader(headers: Readonly<Record<string, string>>): readonly string[] {
		const raw = getHeaderCaseInsensitive(headers, 'x-oauth-scopes');
		if (!raw || raw.trim().length === 0) {
			return [];
		}
		return raw
			.split(',')
			.map((scope) => scope.trim())
			.filter((scope) => scope.length > 0);
	}

	private async requestJson(
		method: HttpRequestOptions['method'],
		path: string,
		token: string,
		bodyObj?: unknown,
		timeoutMs?: number,
		maxGetAttemptsOverride?: number,
	): Promise<{ readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: unknown }> {
		const url = `${GITHUB_API_BASE}${path}`;
		if (!isSafeHttpsUrl(url, GITHUB_API_HOST)) {
			throw new GitHubProviderError('validation-error', 'Refusing request outside api.github.com.');
		}

		const headers: Record<string, string> = {
			Accept: 'application/vnd.github+json',
			Authorization: `Bearer ${token}`,
			'X-GitHub-Api-Version': GITHUB_API_VERSION,
			'User-Agent': this.userAgent,
		};
		let bodyText: string | undefined;
		if (bodyObj !== undefined) {
			headers['Content-Type'] = 'application/json';
			bodyText = JSON.stringify(bodyObj);
		}

		const resolvedTimeoutMs = timeoutMs !== undefined
			? timeoutMs
			: method === 'GET'
				? 15_000
				: 30_000;
		const maxAttempts = method === 'GET'
			? (maxGetAttemptsOverride ?? (1 + MAX_GET_RETRIES))
			: 1;
		let lastResponse: { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: unknown } | null = null;

		for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
			const response = await this.http.request({
				url,
				method,
				headers,
				...(bodyText !== undefined ? { body: bodyText } : {}),
				throwOnHttpError: false,
				timeoutMs: resolvedTimeoutMs,
			});

			const scopesHeader = getHeaderCaseInsensitive(response.headers, 'x-oauth-scopes');
			const forbiddenScopes = hasForbiddenOAuthScopes(scopesHeader);
			if (forbiddenScopes.length > 0) {
				throw new GitHubProviderError(
					'forbidden-scope',
					`GitHub token carries forbidden OAuth scope(s): ${forbiddenScopes.join(', ')}.`,
					{ httpStatus: response.status, forbiddenScopes },
				);
			}

			const parsedBody = parseJsonBodySafely(response);
			if (parsedBody !== null && hasUnsafeKeysDeep(parsedBody)) {
				throw new GitHubProviderError('api-error', 'GitHub API response contained unsafe keys.', {
					httpStatus: response.status,
				});
			}

			lastResponse = {
				status: response.status,
				headers: response.headers,
				body: parsedBody,
			};

			if (method !== 'GET' || !RETRYABLE_GET_STATUSES.has(response.status) || attempt === maxAttempts - 1) {
				return lastResponse;
			}
		}

		if (lastResponse === null) {
			throw new GitHubProviderError('network-error', 'GitHub API request produced no response.');
		}
		return lastResponse;
	}

	private async assertRepositoryReadable(slug: ParsedRepoSlug, token: string): Promise<RepositoryVisibilityResolution> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}`,
			token,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to verify repository access (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || typeof res.body.default_branch !== 'string') {
			throw new GitHubProviderError('api-error', 'GitHub repository response did not include expected metadata.');
		}
		return resolveRepositoryVisibility(res.body);
	}

	private async fetchRepositoryVisibilityNonFatal(
		slug: ParsedRepoSlug,
		token: string,
	): Promise<RepositoryVisibilityResolution> {
		try {
			const res = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}`,
				token,
			);
			if (res.status === 401) {
				const message = extractApiMessage(res.body, 'GitHub authentication failed while verifying repository visibility.');
				throw new GitHubProviderError('unauthorized', message, { httpStatus: res.status });
			}
			if (res.status >= 400) {
				return {
					visibility: 'unavailable',
					reason: `Could not read repository visibility from GitHub (HTTP ${res.status}).`,
				};
			}
			return resolveRepositoryVisibility(res.body);
		} catch (error: unknown) {
			if (error instanceof GitHubProviderError && (error.code === 'forbidden-scope' || error.code === 'unauthorized')) {
				throw error;
			}
			return {
				visibility: 'unavailable',
				reason: 'Could not read repository visibility from GitHub.',
			};
		}
	}

	private async getBranchHeadLookup(
		slug: ParsedRepoSlug,
		branch: string,
		token: string,
	): Promise<{ readonly kind: 'found'; readonly sha: GitCommitSha1 } | { readonly kind: 'empty-repo-409' } | { readonly kind: 'missing-branch-404' }> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/ref/heads/${encodePathSegments(branch)}`,
			token,
		);
		if (res.status === 409) {
			return { kind: 'empty-repo-409' };
		}
		if (res.status === 404) {
			if (!isStandardGitHubNotFound(res.body)) {
				throw new GitHubProviderError(
					'not-found',
					extractApiMessage(res.body, 'GitHub returned an ambiguous HTTP 404 response.'),
					{ httpStatus: 404 },
				);
			}
			return { kind: 'missing-branch-404' };
		}
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read branch "${branch}" (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isPlainRecord(res.body.object) || !isGitCommitSha1(res.body.object.sha)) {
			throw new GitHubProviderError('api-error', 'GitHub branch ref response did not contain a valid commit SHA.');
		}
		return { kind: 'found', sha: asGitCommitSha1(res.body.object.sha) };
	}

	private async getBranchHeadSha(
		slug: ParsedRepoSlug,
		branch: string,
		token: string,
	): Promise<GitCommitSha1 | null> {
		const lookup = await this.getBranchHeadLookup(slug, branch, token);
		return lookup.kind === 'found' ? lookup.sha : null;
	}

	private async fetchCommitTreeSha(
		slug: ParsedRepoSlug,
		commitSha: GitCommitSha1,
		token: string,
		maxGetAttemptsOverride?: number,
	): Promise<string> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/commits/${commitSha}`,
			token,
			undefined,
			15_000,
			maxGetAttemptsOverride,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read commit ${commitSha} (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isPlainRecord(res.body.tree) || typeof res.body.tree.sha !== 'string') {
			throw new GitHubProviderError('api-error', 'GitHub commit response did not contain a tree SHA.');
		}
		return res.body.tree.sha;
	}

	private async getRemoteFileAtRef(
		slug: ParsedRepoSlug,
		remotePath: PosixRelativePath,
		refSha: GitCommitSha1,
		token: string,
	): Promise<RemoteFileSnapshot | null> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/contents/${encodePathSegments(remotePath)}?ref=${encodeURIComponent(refSha)}`,
			token,
		);
		if (res.status === 404) {
			if (!isStandardGitHubNotFound(res.body)) {
				throw new GitHubProviderError(
					'not-found',
					extractApiMessage(res.body, 'GitHub returned an ambiguous HTTP 404 response.'),
					{ httpStatus: 404 },
				);
			}
			return null;
		}
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read remote file "${remotePath}" (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		return this.decodeRemoteFileBody(slug, res.body, token, remotePath);
	}

	private async tryGetRemoteFileAtRefStrict(
		slug: ParsedRepoSlug,
		remotePath: PosixRelativePath,
		refSha: GitCommitSha1,
		token: string,
	): Promise<RemoteFileSnapshot | null> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/contents/${encodePathSegments(remotePath)}?ref=${encodeURIComponent(refSha)}`,
			token,
		);
		if (res.status === 404) {
			if (!isStandardGitHubNotFound(res.body) && !isMissingCommitRefNotFound(res.body)) {
				throw new GitHubProviderError(
					'not-found',
					extractApiMessage(res.body, 'GitHub returned an ambiguous HTTP 404 response.'),
					{ httpStatus: 404 },
				);
			}
			return null;
		}
		if (res.status === 422) {
			return null;
		}
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read merge commit file "${remotePath}" (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		return this.decodeRemoteFileBody(slug, res.body, token, remotePath);
	}

	private async decodeRemoteFileBody(
		slug: ParsedRepoSlug,
		body: unknown,
		token: string,
		expectedPath: PosixRelativePath,
	): Promise<RemoteFileSnapshot> {
		if (!isPlainRecord(body) || !isGitBlobSha1(body.sha)) {
			throw new GitHubProviderError('api-error', 'GitHub contents response did not contain a valid blob SHA.');
		}
		if (body.target !== undefined || body.submodule_git_url !== undefined) {
			throw new GitHubProviderError('api-error', 'GitHub contents response did not describe a regular file.');
		}
		if (body.type !== 'file') {
			throw new GitHubProviderError('api-error', 'GitHub contents response did not describe a regular file.');
		}
		if (typeof body.path !== 'string' || body.path !== expectedPath) {
			throw new GitHubProviderError(
				'api-error',
				`GitHub contents response path did not match requested path "${expectedPath}".`,
			);
		}
		const blobSha = asGitBlobSha1(body.sha);
		if (typeof body.content === 'string') {
			return {
				blobSha,
				content: normalizeLfText(textDecoder.decode(base64ToBytes(body.content))),
			};
		}

		const blobRes = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/blobs/${blobSha}`,
			token,
		);
		if (blobRes.status >= 400 || !isPlainRecord(blobRes.body) || typeof blobRes.body.content !== 'string') {
			throw new GitHubProviderError('api-error', 'GitHub blob fetch failed for remote file content.');
		}
		return {
			blobSha,
			content: normalizeLfText(textDecoder.decode(base64ToBytes(blobRes.body.content))),
		};
	}

	public async checkRemoteSyncStatusBatch(
		profile: AstroSiteProfileV1,
		token: string,
		items: readonly BatchNoteSyncInput[],
		candidateAssetPaths?: readonly PosixRelativePath[],
	): Promise<BatchRemoteSyncResult> {
		const validatedToken = this.requireValidToken(token);
		const validProfile = this.requireValidProfile(profile);
		const rawItems: unknown = items;
		if (!Array.isArray(rawItems) || items.length === 0 || items.length > MAX_BATCH_NOTES) {
			throw new GitHubProviderError('validation-error', `Batch sync requires between 1 and ${MAX_BATCH_NOTES} notes.`);
		}

		const seenLocal = new Set<string>();
		const seenRemoteLower = new Set<string>();
		const allCandidatePaths: PosixRelativePath[] = [];
		const exactModePaths = new Set<string>();

		for (const item of items) {
			if (!isSafeBatchRepoTargetPath(item.targetNotePath)) {
				throw new GitHubProviderError('validation-error', 'Batch target note path is invalid or targets a hidden/protected directory.');
			}
			if (!isGitBlobSha1(item.expectedNoteBlobSha)) {
				throw new GitHubProviderError('validation-error', 'Batch expectedNoteBlobSha must be a valid SHA-1.');
			}
			if (seenLocal.has(item.localPath)) {
				throw new GitHubProviderError('validation-error', `Duplicate localPath "${item.localPath}" in batch sync.`);
			}
			seenLocal.add(item.localPath);
			const lowerRemote = item.targetNotePath.normalize('NFC').toLowerCase();
			if (seenRemoteLower.has(lowerRemote)) {
				throw new GitHubProviderError('validation-error', `Colliding target note path "${item.targetNotePath}" in batch sync.`);
			}
			seenRemoteLower.add(lowerRemote);
			allCandidatePaths.push(item.targetNotePath);
			const candidateOldPath = item.oldRemotePath
				?? (item.existingRecord !== null && item.existingRecord.remotePath !== item.targetNotePath
					? item.existingRecord.remotePath
					: null);
			if (candidateOldPath !== null && isSafeDeletableMarkdownPath(candidateOldPath, validProfile.contentDir)) {
				allCandidatePaths.push(candidateOldPath);
				exactModePaths.add(candidateOldPath);
			}
		}

		if (candidateAssetPaths !== undefined) {
			for (const assetPath of candidateAssetPaths) {
				if (!isSafeBatchRepoTargetPath(assetPath)) {
					throw new GitHubProviderError('validation-error', 'Batch candidate asset path is invalid or targets a hidden/protected directory.');
				}
				allCandidatePaths.push(assetPath);
			}
		}

		try {
			const slug = parseRepoSlug(validProfile.targetRepo);
			const targetLookup = await this.getBranchHeadLookup(slug, validProfile.targetBranch, validatedToken);
			if (targetLookup.kind === 'empty-repo-409') {
				const visibilityRes = await this.fetchRepositoryVisibilityNonFatal(slug, validatedToken);
				return {
					baseCommitSha: null,
					baseTreeSha: null,
					isEmptyRepository: true,
					remoteTreeTruncated: false,
					remoteTreeBlobs: new Map(),
					repositoryVisibility: visibilityRes.visibility,
					...(visibilityRes.reason !== undefined ? { repositoryVisibilityReason: visibilityRes.reason } : {}),
					notes: items.map((item) => {
						const oldPath = item.oldRemotePath
							?? (item.existingRecord !== null && item.existingRecord.remotePath !== item.targetNotePath
								? item.existingRecord.remotePath
								: null);
						const migration: RemoteMigrationOldFileStatus | undefined = oldPath !== null
							? {
								oldRemotePath: oldPath,
								status: isSafeDeletableMarkdownPath(oldPath, validProfile.contentDir)
									? 'missing'
									: 'outside-content-dir',
								remoteBlobSha: null,
								expectedBaselineBlobSha: item.existingRecord?.lastMergedBlobSha ?? null,
								mode: null,
							}
							: undefined;
						const remoteSync: RemoteSyncStatus = item.existingRecord?.pendingPublish !== undefined
							? {
								kind: 'reconciliation-required',
								pendingIntent: item.existingRecord.pendingPublish,
								reason: 'A previous publish attempt is pending reconciliation; reconcile before publishing again.',
								remoteHeadCommitSha: item.existingRecord.prHeadSha ?? item.existingRecord.lastCommitSha,
								remoteBlobSha: item.existingRecord.lastSubmittedBlobSha ?? item.existingRecord.lastMergedBlobSha,
								openPrNumber: item.existingRecord.lastPrNumber,
							}
							: {
								kind: 'empty-repository',
								targetBranch: validProfile.targetBranch,
							};
						return {
							localPath: item.localPath,
							remoteSync,
							treeMatch: evaluateRemoteTreeMatch(remoteSync, item.expectedNoteBlobSha, []),
							openPrAdvisory: false,
							blockedByOpenPr: false,
							...(migration !== undefined ? { migration } : {}),
						};
					}),
				};
			}
			if (targetLookup.kind === 'missing-branch-404') {
				const visibilityRes = await this.assertRepositoryReadable(slug, validatedToken);
				return {
					baseCommitSha: null,
					baseTreeSha: null,
					isEmptyRepository: true,
					remoteTreeTruncated: false,
					remoteTreeBlobs: new Map(),
					repositoryVisibility: visibilityRes.visibility,
					...(visibilityRes.reason !== undefined ? { repositoryVisibilityReason: visibilityRes.reason } : {}),
					notes: items.map((item) => {
						const oldPath = item.oldRemotePath
							?? (item.existingRecord !== null && item.existingRecord.remotePath !== item.targetNotePath
								? item.existingRecord.remotePath
								: null);
						const migration: RemoteMigrationOldFileStatus | undefined = oldPath !== null
							? {
								oldRemotePath: oldPath,
								status: isSafeDeletableMarkdownPath(oldPath, validProfile.contentDir)
									? 'missing'
									: 'outside-content-dir',
								remoteBlobSha: null,
								expectedBaselineBlobSha: item.existingRecord?.lastMergedBlobSha ?? null,
								mode: null,
							}
							: undefined;
						const remoteSync: RemoteSyncStatus = item.existingRecord?.pendingPublish !== undefined
							? {
								kind: 'reconciliation-required',
								pendingIntent: item.existingRecord.pendingPublish,
								reason: 'A previous publish attempt is pending reconciliation; reconcile before publishing again.',
								remoteHeadCommitSha: item.existingRecord.prHeadSha ?? item.existingRecord.lastCommitSha,
								remoteBlobSha: item.existingRecord.lastSubmittedBlobSha ?? item.existingRecord.lastMergedBlobSha,
								openPrNumber: item.existingRecord.lastPrNumber,
							}
							: {
								kind: 'empty-repository',
								targetBranch: validProfile.targetBranch,
							};
						return {
							localPath: item.localPath,
							remoteSync,
							treeMatch: evaluateRemoteTreeMatch(remoteSync, item.expectedNoteBlobSha, []),
							openPrAdvisory: false,
							blockedByOpenPr: false,
							...(migration !== undefined ? { migration } : {}),
						};
					}),
				};
			}

			const targetRef = targetLookup.sha;
			const targetTreeShaRaw = await this.fetchCommitTreeSha(slug, targetRef, validatedToken);
			if (!isGitCommitSha1(targetTreeShaRaw)) {
				throw new GitHubProviderError('api-error', 'GitHub commit response did not contain a valid SHA-1 tree digest.');
			}
			const baseTreeSha = asGitCommitSha1(targetTreeShaRaw);

			const treeResult = await this.getTreeBlobsWithMeta(
				slug,
				baseTreeSha,
				targetRef,
				validatedToken,
				allCandidatePaths,
				exactModePaths.size > 0 ? { exactModePaths } : undefined,
			);
			const remoteTreeBlobsRecord = treeResult.blobs;
			const remoteTreeBlobsMap = new Map<PosixRelativePath, GitBlobSha1>();
			const remoteLowerToCanonical = new Map<string, string>();
			for (const [repoPath, blobSha] of Object.entries(remoteTreeBlobsRecord)) {
				if (isPosixRelativePath(repoPath)) {
					remoteTreeBlobsMap.set(repoPath, blobSha);
				}
				const lower = repoPath.normalize('NFC').toLowerCase();
				if (!remoteLowerToCanonical.has(lower)) {
					remoteLowerToCanonical.set(lower, repoPath);
				}
			}
			for (const nonRegPath of treeResult.nonRegularPaths) {
				const lower = nonRegPath.normalize('NFC').toLowerCase();
				if (!remoteLowerToCanonical.has(lower)) {
					remoteLowerToCanonical.set(lower, nonRegPath);
				}
			}

			const noteResults: BatchRemoteSyncNoteResult[] = [];
			for (const item of items) {
				const existingRecord = item.existingRecord;
				if (existingRecord?.pendingPublish !== undefined) {
					const pendingSync: RemoteSyncStatus = {
						kind: 'reconciliation-required',
						pendingIntent: existingRecord.pendingPublish,
						reason: 'A previous publish attempt is pending reconciliation; reconcile before publishing again.',
						remoteHeadCommitSha: existingRecord.prHeadSha ?? existingRecord.lastCommitSha,
						remoteBlobSha: existingRecord.lastSubmittedBlobSha ?? existingRecord.lastMergedBlobSha,
						openPrNumber: existingRecord.lastPrNumber,
					};
					noteResults.push({
						localPath: item.localPath,
						remoteSync: pendingSync,
						treeMatch: evaluateRemoteTreeMatch(pendingSync, item.expectedNoteBlobSha, []),
						openPrAdvisory: false,
						blockedByOpenPr: false,
					});
					continue;
				}

				const lowerNotePath = item.targetNotePath.normalize('NFC').toLowerCase();
				const canonicalRemoteMatch = remoteLowerToCanonical.get(lowerNotePath);
				if (canonicalRemoteMatch !== undefined && canonicalRemoteMatch !== item.targetNotePath) {
					const caseConflictSync: RemoteSyncStatus = {
						kind: 'conflict',
						baseCommitSha: targetRef,
						remoteBlobSha: null,
						remoteContent: null,
						expectedBaselineBlobSha: existingRecord?.lastMergedBlobSha ?? null,
						conflictReason: 'REMOTE_CASE_VARIANT_PATH_COLLISION',
					};
					noteResults.push({
						localPath: item.localPath,
						remoteSync: caseConflictSync,
						treeMatch: evaluateRemoteTreeMatch(caseConflictSync, item.expectedNoteBlobSha, []),
						openPrAdvisory: false,
						blockedByOpenPr: false,
					});
					continue;
				}

				let treeBlobSha: GitBlobSha1 | null = Object.prototype.hasOwnProperty.call(remoteTreeBlobsRecord, item.targetNotePath)
					? (remoteTreeBlobsRecord[item.targetNotePath] ?? null)
					: null;
				let loadedRemoteFile: RemoteFileSnapshot | null | undefined;
				const loadRemoteFile = async (): Promise<RemoteFileSnapshot | null> => {
					if (loadedRemoteFile === undefined) {
						loadedRemoteFile = await this.getRemoteFileAtRef(slug, item.targetNotePath, targetRef, validatedToken);
						if (loadedRemoteFile !== null) {
							treeBlobSha = loadedRemoteFile.blobSha;
						}
					}
					return loadedRemoteFile;
				};

				if (treeResult.truncated && treeBlobSha === null) {
					await loadRemoteFile();
				}

				let recoveredBaseline: RecoveredBaselineCleanup | undefined;
				let openPrAdvisoryText: string | undefined;
				let openPrAdvisory = false;
				let blockedByOpenPr = false;
				let existingOpenPrRef: { readonly prNumber: number; readonly prBranch: string; readonly prHeadSha: GitCommitSha1 } | null = null;
				let effectiveLastMergedBlobSha: GitBlobSha1 | null = existingRecord?.lastMergedBlobSha ?? null;
				let effectiveRecord: PublicationIndexRecordV2 | null = existingRecord;
				let earlyConflict: RemoteSyncStatus | null = null;

				if (existingRecord !== null && existingRecord.lastPrNumber !== null) {
					const prState = await this.getPullRequest(slug, existingRecord.lastPrNumber, validatedToken);
					const pendingMigration = existingRecord.pendingMigration;
					const prTrackedPath = pendingMigration?.targetRemotePath ?? existingRecord.remotePath;

					if (prState.merged) {
						const mergeCommitSha = prState.mergeCommitSha;
						if (mergeCommitSha === null) {
							const remoteSnap = treeBlobSha !== null ? await loadRemoteFile() : null;
							earlyConflict = {
								kind: 'conflict',
								baseCommitSha: targetRef,
								remoteBlobSha: remoteSnap?.blobSha ?? treeBlobSha,
								remoteContent: remoteSnap?.content ?? null,
								expectedBaselineBlobSha: existingRecord.lastMergedBlobSha,
								conflictReason: 'MERGE_COMMIT_UNREACHABLE',
							};
						} else {
							const mergeFile = await this.tryGetRemoteFileAtRefStrict(slug, prTrackedPath, mergeCommitSha, validatedToken);
							if (mergeFile === null) {
								const remoteSnap = treeBlobSha !== null ? await loadRemoteFile() : null;
								earlyConflict = {
									kind: 'conflict',
									baseCommitSha: targetRef,
									remoteBlobSha: remoteSnap?.blobSha ?? treeBlobSha,
									remoteContent: remoteSnap?.content ?? null,
									expectedBaselineBlobSha: existingRecord.lastMergedBlobSha,
									conflictReason: 'MERGE_COMMIT_UNREACHABLE',
								};
							} else {
								let verifiedOldPathDeleted: boolean | undefined;
								let oldPathCheckAmbiguous: boolean | undefined;
								if (pendingMigration !== undefined) {
									const oldCheck = await this.inspectOldPathAbsenceInCommit(
										slug,
										mergeCommitSha,
										existingRecord.remotePath,
										validatedToken,
									);
									if (oldCheck.ambiguous) {
										oldPathCheckAmbiguous = true;
										verifiedOldPathDeleted = false;
									} else {
										verifiedOldPathDeleted = oldCheck.deleted;
									}
								}
								let targetBlobAtPrPath: GitBlobSha1 | null = treeBlobSha;
								if (prTrackedPath !== item.targetNotePath) {
									if (Object.prototype.hasOwnProperty.call(remoteTreeBlobsRecord, prTrackedPath)) {
										targetBlobAtPrPath = remoteTreeBlobsRecord[prTrackedPath] ?? null;
									} else {
										const fetched = await this.getRemoteFileAtRef(slug, prTrackedPath, targetRef, validatedToken);
										targetBlobAtPrPath = fetched?.blobSha ?? null;
									}
								}
								const submittedMismatch = existingRecord.lastSubmittedBlobSha !== null
									&& mergeFile.blobSha !== existingRecord.lastSubmittedBlobSha;
								const postMergeDrift = targetBlobAtPrPath !== mergeFile.blobSha;
								const advisoryMessage = postMergeDrift && submittedMismatch
									? `Pull request #${existingRecord.lastPrNumber} was merged (${mergeCommitSha.slice(0, 8)}); the merged content differed from your last submitted draft and the target branch changed afterward.`
									: postMergeDrift
										? `Pull request #${existingRecord.lastPrNumber} was merged (${mergeCommitSha.slice(0, 8)}), and the target branch was modified afterward. Review remote drift before republishing.`
										: submittedMismatch
											? `Pull request #${existingRecord.lastPrNumber} was merged (${mergeCommitSha.slice(0, 8)}); the merged file differed from your last submitted draft. Local baseline updated to the merged commit.`
											: `Pull request #${existingRecord.lastPrNumber} was merged (${mergeCommitSha.slice(0, 8)}). Local baseline updated to match the merged commit.`;
								const updatedRecord: PublicationIndexRecordV2 = {
									...stripPendingMigrationField(existingRecord),
									remotePath: prTrackedPath,
									lastMergedBlobSha: mergeFile.blobSha,
									lastSubmittedBlobSha: mergeFile.blobSha,
									lastCommitSha: mergeCommitSha,
									lastPrNumber: null,
									prBranch: null,
									prHeadSha: null,
									updatedAt: normalizeGitHubTimestampOrFallback(prState.mergedAt, this.clock.nowIso()),
								};
								recoveredBaseline = {
									kind: 'pr-merged',
									prNumber: existingRecord.lastPrNumber,
									prBranch: existingRecord.prBranch ?? prState.headRef,
									prHeadSha: existingRecord.prHeadSha ?? prState.headSha,
									mergedCommitSha: mergeCommitSha,
									promotedMergedBlobSha: mergeFile.blobSha,
									submittedMismatch,
									postMergeDrift,
									advisoryMessage,
									updatedRecord,
									...(verifiedOldPathDeleted !== undefined ? { verifiedOldPathDeleted } : {}),
									...(oldPathCheckAmbiguous !== undefined ? { oldPathCheckAmbiguous } : {}),
								};
								effectiveLastMergedBlobSha = mergeFile.blobSha;
								effectiveRecord = updatedRecord;
								if (postMergeDrift && prTrackedPath === item.targetNotePath) {
									const remoteSnap = treeBlobSha !== null ? await loadRemoteFile() : null;
									earlyConflict = {
										kind: 'conflict',
										baseCommitSha: targetRef,
										remoteBlobSha: remoteSnap?.blobSha ?? treeBlobSha,
										remoteContent: remoteSnap?.content ?? null,
										expectedBaselineBlobSha: mergeFile.blobSha,
										conflictReason: 'POST_MERGE_EXTERNAL_MODIFICATION_DETECTED',
										recoveredBaseline,
									};
								}
							}
						}
					} else if (prState.state === 'closed') {
						const shouldClearLastCommitSha = existingRecord.lastMergedBlobSha === null
							|| existingRecord.lastCommitSha === existingRecord.prHeadSha
							|| existingRecord.prHeadSha === null;
						const advisoryMessage = `Pull request #${existingRecord.lastPrNumber} was closed without merging. Stale pull request tracking was cleared; nothing was merged or republished automatically.`;
						const updatedRecord: PublicationIndexRecordV2 = {
							...stripPendingMigrationField(existingRecord),
							lastSubmittedBlobSha: existingRecord.lastMergedBlobSha,
							lastCommitSha: shouldClearLastCommitSha ? null : existingRecord.lastCommitSha,
							lastPrNumber: null,
							prBranch: null,
							prHeadSha: null,
							updatedAt: this.clock.nowIso(),
						};
						recoveredBaseline = {
							kind: 'pr-closed',
							prNumber: existingRecord.lastPrNumber,
							prBranch: existingRecord.prBranch ?? prState.headRef,
							prHeadSha: existingRecord.prHeadSha ?? prState.headSha,
							advisoryMessage,
							updatedRecord,
						};
						effectiveLastMergedBlobSha = existingRecord.lastMergedBlobSha;
						effectiveRecord = updatedRecord;
					} else if (prState.state === 'open') {
						const prBranch = existingRecord.prBranch ?? prState.headRef;
						if (!prBranch || !isValidGitBranchName(prBranch)) {
							const remoteSnap = treeBlobSha !== null ? await loadRemoteFile() : null;
							earlyConflict = {
								kind: 'conflict',
								baseCommitSha: targetRef,
								remoteBlobSha: remoteSnap?.blobSha ?? treeBlobSha,
								remoteContent: remoteSnap?.content ?? null,
								expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
								conflictReason: 'PR_BRANCH_DELETED',
							};
						} else {
							const actualPrHeadSha = await this.getBranchHeadSha(slug, prBranch, validatedToken);
							if (actualPrHeadSha === null) {
								const remoteSnap = treeBlobSha !== null ? await loadRemoteFile() : null;
								earlyConflict = {
									kind: 'conflict',
									baseCommitSha: targetRef,
									remoteBlobSha: remoteSnap?.blobSha ?? treeBlobSha,
									remoteContent: remoteSnap?.content ?? null,
									expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
									conflictReason: 'PR_BRANCH_DELETED',
								};
							} else {
								const prFile = await this.getRemoteFileAtRef(slug, prTrackedPath, actualPrHeadSha, validatedToken);
								const prBlobDrifted = existingRecord.lastSubmittedBlobSha !== null
									&& (prFile?.blobSha ?? null) !== existingRecord.lastSubmittedBlobSha;
								const prHeadDrifted = existingRecord.prHeadSha !== null && actualPrHeadSha !== existingRecord.prHeadSha;
								if (prBlobDrifted || prHeadDrifted) {
									earlyConflict = {
										kind: 'conflict',
										baseCommitSha: actualPrHeadSha,
										remoteBlobSha: prFile?.blobSha ?? null,
										remoteContent: prFile?.content ?? null,
										expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
										conflictReason: 'PR_BRANCH_EXTERNAL_MODIFICATION',
									};
								} else if (validProfile.publishMode === 'pr') {
									blockedByOpenPr = true;
									existingOpenPrRef = {
										prNumber: existingRecord.lastPrNumber,
										prBranch,
										prHeadSha: actualPrHeadSha,
									};
								} else {
									openPrAdvisory = true;
									openPrAdvisoryText = `Open pull request #${existingRecord.lastPrNumber} on "${prBranch}" is still open on GitHub. Publishing in direct mode will not close or update that pull request.`;
								}
							}
						}
					}
				}

				const isMigrating = effectiveRecord !== null && effectiveRecord.remotePath !== item.targetNotePath;
				let migrationStatus: RemoteMigrationOldFileStatus | undefined;
				if (isMigrating && effectiveRecord !== null) {
					migrationStatus = await this.classifyOldRemoteFile(
						slug,
						effectiveRecord.remotePath,
						validProfile.contentDir,
						baseTreeSha,
						effectiveLastMergedBlobSha,
						treeResult,
						validatedToken,
					);
				}

				if (earlyConflict !== null) {
					const conflictWithMigration: RemoteSyncStatus = migrationStatus !== undefined && earlyConflict.kind === 'conflict'
						? { ...earlyConflict, migration: migrationStatus }
						: earlyConflict;
					noteResults.push({
						localPath: item.localPath,
						remoteSync: conflictWithMigration,
						treeMatch: evaluateRemoteTreeMatch(conflictWithMigration, item.expectedNoteBlobSha, []),
						openPrAdvisory: false,
						blockedByOpenPr: false,
						...(migrationStatus !== undefined ? { migration: migrationStatus } : {}),
					});
					continue;
				}

				if (blockedByOpenPr && existingOpenPrRef !== null) {
					const blockedPrSync: RemoteSyncStatus = {
						kind: 'ready-pr',
						baseCommitSha: targetRef,
						baseTreeSha,
						remoteBlobSha: treeBlobSha,
						remoteContent: null,
						remoteTreeBlobs: remoteTreeBlobsRecord,
						existingOpenPr: existingOpenPrRef,
						...(migrationStatus !== undefined ? { migration: migrationStatus } : {}),
					};
					noteResults.push({
						localPath: item.localPath,
						remoteSync: blockedPrSync,
						treeMatch: evaluateRemoteTreeMatch(blockedPrSync, item.expectedNoteBlobSha, []),
						openPrAdvisory: false,
						blockedByOpenPr: true,
						...(migrationStatus !== undefined ? { migration: migrationStatus } : {}),
					});
					continue;
				}

				if (isMigrating && treeBlobSha !== null) {
					const remoteSnap = await loadRemoteFile();
					const conflictSync: RemoteSyncStatus = {
						kind: 'conflict',
						baseCommitSha: targetRef,
						remoteBlobSha: remoteSnap?.blobSha ?? treeBlobSha,
						remoteContent: remoteSnap?.content ?? null,
						expectedBaselineBlobSha: null,
						conflictReason: 'REMOTE_FILE_ALREADY_EXISTS',
						...(migrationStatus !== undefined ? { migration: migrationStatus } : {}),
						...(recoveredBaseline ? { recoveredBaseline } : {}),
					};
					noteResults.push({
						localPath: item.localPath,
						remoteSync: conflictSync,
						treeMatch: evaluateRemoteTreeMatch(conflictSync, item.expectedNoteBlobSha, []),
						openPrAdvisory,
						blockedByOpenPr: false,
						...(migrationStatus !== undefined ? { migration: migrationStatus } : {}),
					});
					continue;
				}

				if (!isMigrating && effectiveLastMergedBlobSha === null && treeBlobSha !== null) {
					const remoteSnap = await loadRemoteFile();
					const conflictSync: RemoteSyncStatus = {
						kind: 'conflict',
						baseCommitSha: targetRef,
						remoteBlobSha: remoteSnap?.blobSha ?? treeBlobSha,
						remoteContent: remoteSnap?.content ?? null,
						expectedBaselineBlobSha: null,
						conflictReason: 'REMOTE_FILE_ALREADY_EXISTS',
						...(recoveredBaseline ? { recoveredBaseline } : {}),
					};
					noteResults.push({
						localPath: item.localPath,
						remoteSync: conflictSync,
						treeMatch: evaluateRemoteTreeMatch(conflictSync, item.expectedNoteBlobSha, []),
						openPrAdvisory,
						blockedByOpenPr: false,
					});
					continue;
				}

				if (!isMigrating && effectiveLastMergedBlobSha !== null && treeBlobSha !== effectiveLastMergedBlobSha) {
					const remoteSnap = treeBlobSha !== null ? await loadRemoteFile() : null;
					const conflictSync: RemoteSyncStatus = {
						kind: 'conflict',
						baseCommitSha: targetRef,
						remoteBlobSha: remoteSnap?.blobSha ?? treeBlobSha,
						remoteContent: remoteSnap?.content ?? null,
						expectedBaselineBlobSha: effectiveLastMergedBlobSha,
						conflictReason: 'REMOTE_BASELINE_DRIFT',
						...(recoveredBaseline ? { recoveredBaseline } : {}),
					};
					noteResults.push({
						localPath: item.localPath,
						remoteSync: conflictSync,
						treeMatch: evaluateRemoteTreeMatch(conflictSync, item.expectedNoteBlobSha, []),
						openPrAdvisory,
						blockedByOpenPr: false,
					});
					continue;
				}

				const noteDiffers = !isMigrating && treeBlobSha !== null && treeBlobSha !== item.expectedNoteBlobSha;
				const remoteSnap = noteDiffers ? await loadRemoteFile() : null;
				const effectiveRemoteBlobSha = isMigrating ? null : treeBlobSha;
				const readySync: RemoteSyncStatus = validProfile.publishMode === 'pr'
					? {
						kind: 'ready-pr',
						baseCommitSha: targetRef,
						baseTreeSha,
						remoteBlobSha: effectiveRemoteBlobSha,
						remoteContent: remoteSnap?.content ?? null,
						remoteTreeBlobs: remoteTreeBlobsRecord,
						existingOpenPr: null,
						...(migrationStatus !== undefined ? { migration: migrationStatus } : {}),
						...(recoveredBaseline ? { recoveredBaseline } : {}),
					}
					: {
						kind: 'ready-direct',
						baseCommitSha: targetRef,
						baseTreeSha,
						remoteBlobSha: effectiveRemoteBlobSha,
						remoteContent: remoteSnap?.content ?? null,
						remoteTreeBlobs: remoteTreeBlobsRecord,
						...(migrationStatus !== undefined ? { migration: migrationStatus } : {}),
						...(openPrAdvisoryText !== undefined ? { openPrAdvisory: openPrAdvisoryText } : {}),
						...(recoveredBaseline ? { recoveredBaseline } : {}),
					};
				noteResults.push({
					localPath: item.localPath,
					remoteSync: readySync,
					treeMatch: evaluateRemoteTreeMatch(readySync, item.expectedNoteBlobSha, []),
					openPrAdvisory,
					blockedByOpenPr: false,
					...(migrationStatus !== undefined ? { migration: migrationStatus } : {}),
				});
			}

			const visibilityRes = await this.fetchRepositoryVisibilityNonFatal(slug, validatedToken);
			return {
				baseCommitSha: targetRef,
				baseTreeSha,
				isEmptyRepository: false,
				remoteTreeTruncated: treeResult.truncated,
				remoteTreeBlobs: remoteTreeBlobsMap,
				repositoryVisibility: visibilityRes.visibility,
				...(visibilityRes.reason !== undefined ? { repositoryVisibilityReason: visibilityRes.reason } : {}),
				notes: noteResults,
			};
		} catch (error: unknown) {
			throw toProviderError(error);
		}
	}

	public async publishBatch(
		payload: GitHubBatchPublishPayload,
		token: string,
		options?: {
			readonly onProgress?: (event: BatchPublishProgressEvent) => void;
			readonly shouldAbortBeforeTree?: () => boolean;
		},
	): Promise<BatchPublishExecutionResult> {
		const fail = (category: GitProviderErrorCode, reason: string): BatchPublishExecutionResult => ({
			kind: 'failed',
			category,
			reason: sanitizeErrorSummary(reason),
		});

		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return fail('invalid-token', validatedToken.error);
		}

		const parsedProfile = parseAstroSiteProfileV1(payload.profile);
		if (!parsedProfile.ok) {
			return fail('validation-error', parsedProfile.error);
		}
		const profile = parsedProfile.value;

		const commitTextCheck = validateBatchCommitText({
			commitMessage: payload.commitMessage,
			...(payload.prTitle !== undefined ? { prTitle: payload.prTitle } : {}),
			...(payload.prBody !== undefined ? { prBody: payload.prBody } : {}),
		});
		if (!commitTextCheck.ok) {
			return fail('validation-error', commitTextCheck.error);
		}

		if (
			typeof payload.intentId !== 'string'
			|| payload.intentId.trim().length === 0
			|| hasControlCharacter(payload.intentId)
		) {
			return fail('validation-error', 'Batch publish intentId is invalid.');
		}
		if (!isContentSha256(payload.batchSnapshotHash)) {
			return fail('validation-error', 'Batch publish batchSnapshotHash is invalid.');
		}
		const rawNotes: unknown = payload.notes;
		if (!Array.isArray(rawNotes) || payload.notes.length === 0 || payload.notes.length > MAX_BATCH_NOTES) {
			return fail('validation-error', `Batch publish requires between 1 and ${MAX_BATCH_NOTES} notes.`);
		}
		const rawAssets: unknown = payload.assets;
		if (!Array.isArray(rawAssets)) {
			return fail('validation-error', 'Batch publish assets must be an array.');
		}
		if (payload.notes.length + payload.assets.length > MAX_BATCH_TOTAL_FILES) {
			return fail('validation-error', `Batch publish exceeds ${MAX_BATCH_TOTAL_FILES} total files.`);
		}
		if (payload.baseCommitSha !== null && !isGitCommitSha1(payload.baseCommitSha)) {
			return fail('validation-error', 'Batch publish baseCommitSha is invalid.');
		}
		if (
			payload.baseTreeSha !== undefined
			&& payload.baseTreeSha !== null
			&& !isGitCommitSha1(payload.baseTreeSha)
		) {
			return fail('validation-error', 'Batch publish baseTreeSha is invalid.');
		}
		if (profile.publishMode === 'pr' && payload.baseCommitSha === null) {
			return fail('validation-error', 'Cannot open a batch pull request on an empty repository before the target branch exists.');
		}

		const contentPrefix = `${profile.contentDir}/`;
		const assetsPrefix = `${profile.assetsDir}/`;
		const allRepoPaths: PosixRelativePath[] = [];
		const notePathsLower = new Set<string>();
		let totalMarkdownBytes = 0;
		let anyForceOverwrite = false;

		for (const note of payload.notes) {
			const rawNotePath: string = note.remotePath;
			if (!isSafeBatchRepoTargetPath(rawNotePath)) {
				return fail('validation-error', `Note target path "${rawNotePath}" is invalid or targets a hidden/protected path.`);
			}
			if (!note.remotePath.startsWith(contentPrefix) || !note.remotePath.toLowerCase().endsWith('.md')) {
				return fail('validation-error', `Note target path "${note.remotePath}" must be a Markdown file inside "${profile.contentDir}/".`);
			}
			if (
				!isContentSha256(note.markdownSha256)
				|| !isGitBlobSha1(note.markdownBlobSha1)
				|| !isContentSha256(note.snapshotHash)
			) {
				return fail('validation-error', `Note "${note.remotePath}" has invalid digest metadata.`);
			}
			const noteBytes = textEncoder.encode(note.markdownContent).byteLength;
			if (noteBytes > MAX_BATCH_NOTE_BYTES) {
				return fail('validation-error', `Note "${note.remotePath}" exceeds the 1 MiB batch note size limit.`);
			}
			totalMarkdownBytes += noteBytes;
			if (totalMarkdownBytes > MAX_BATCH_TOTAL_MARKDOWN_BYTES) {
				return fail('validation-error', `Batch Markdown exceeds the ${MAX_BATCH_TOTAL_MARKDOWN_BYTES} byte limit.`);
			}
			if (note.forceOverwriteConflict) {
				anyForceOverwrite = true;
			}
			allRepoPaths.push(note.remotePath);
			notePathsLower.add(note.remotePath.normalize('NFC').toLowerCase());
		}

		const assetByRepoPath = new Map<string, GitHubBatchPublishPayload['assets'][number]>();
		let totalMediaBytes = 0;
		for (const asset of payload.assets) {
			const rawAssetPath: string = asset.targetRepoPath;
			if (!isSafeBatchRepoTargetPath(rawAssetPath)) {
				return fail('validation-error', `Asset target path "${rawAssetPath}" is invalid or targets a hidden/protected path.`);
			}
			if (!asset.targetRepoPath.startsWith(assetsPrefix)) {
				return fail('validation-error', `Asset target path "${asset.targetRepoPath}" must be inside "${profile.assetsDir}/".`);
			}
			if (!SUPPORTED_BATCH_ASSET_EXTENSIONS.has(posixExtname(asset.targetRepoPath))) {
				return fail('validation-error', `Asset target path "${asset.targetRepoPath}" must be a JPEG or PNG image.`);
			}
			if (!isContentSha256(asset.outputSha256) || !isGitBlobSha1(asset.gitBlobSha1)) {
				return fail('validation-error', `Asset "${asset.targetRepoPath}" has invalid digest metadata.`);
			}
			if (!(asset.outputBytes instanceof Uint8Array)) {
				return fail('validation-error', `Asset "${asset.targetRepoPath}" is missing binary output bytes.`);
			}
			totalMediaBytes += asset.outputBytes.byteLength;
			if (totalMediaBytes > MAX_BATCH_TOTAL_MEDIA_BYTES) {
				return fail('validation-error', `Batch media exceeds the ${MAX_BATCH_TOTAL_MEDIA_BYTES} byte limit.`);
			}
			assetByRepoPath.set(asset.targetRepoPath, asset);
			allRepoPaths.push(asset.targetRepoPath);
		}

		const collisionError = detectBatchPathCollisions(allRepoPaths);
		if (collisionError !== null) {
			return fail('validation-error', collisionError);
		}

		const candidateReusablePaths: PosixRelativePath[] = [];
		const candidateReusableShas = new Map<PosixRelativePath, GitBlobSha1>();
		if (payload.reusableRemoteAssetBlobs !== undefined) {
			const rawMap: unknown = payload.reusableRemoteAssetBlobs;
			if (!isPlainRecord(rawMap) || hasUnsafeKeysDeep(rawMap)) {
				return fail('validation-error', 'Batch reusableRemoteAssetBlobs must be a plain safe object.');
			}
			const reusableEntries = Object.entries(rawMap);
			if (reusableEntries.length > 0) {
				if (anyForceOverwrite) {
					return fail('validation-error', 'Cannot reuse remote asset blobs when any note in the batch overwrites a remote conflict.');
				}
				if (payload.baseCommitSha === null) {
					return fail('validation-error', 'Cannot reuse remote asset blobs without a pinned baseCommitSha.');
				}
				for (const [repoPath, sha] of reusableEntries) {
					if (!isSafeBatchRepoTargetPath(repoPath)) {
						return fail('validation-error', 'Reusable remote asset path is invalid or targets a hidden/protected path.');
					}
					if (notePathsLower.has(repoPath.normalize('NFC').toLowerCase())) {
						return fail('validation-error', 'Note Markdown path cannot be reused as a remote asset blob.');
					}
					const matchingAsset = assetByRepoPath.get(repoPath);
					if (!matchingAsset) {
						return fail('validation-error', `Reusable remote asset path "${repoPath}" is not present in batch assets.`);
					}
					if (!isGitBlobSha1(sha) || sha !== matchingAsset.gitBlobSha1) {
						return fail('validation-error', `Reusable remote asset SHA for "${repoPath}" does not match batch asset digest.`);
					}
					candidateReusablePaths.push(repoPath);
					candidateReusableShas.set(repoPath, asGitBlobSha1(sha));
				}
			}
		}

		const seenUploadDigests = new Set<string>();
		let uploadBytes = totalMarkdownBytes;
		for (const asset of payload.assets) {
			if (candidateReusableShas.has(asset.targetRepoPath)) {
				continue;
			}
			if (seenUploadDigests.has(asset.gitBlobSha1)) {
				continue;
			}
			seenUploadDigests.add(asset.gitBlobSha1);
			uploadBytes += asset.outputBytes.byteLength;
			if (uploadBytes > MAX_BATCH_TOTAL_UPLOAD_BYTES) {
				return fail('validation-error', `Batch upload payload exceeds the ${MAX_BATCH_TOTAL_UPLOAD_BYTES} byte limit.`);
			}
		}

		const deleteValidation = validateDeletePaths({
			deletePaths: payload.deletePaths,
			contentDir: profile.contentDir,
			noteWritePaths: payload.notes.map((note) => note.remotePath),
			writePaths: allRepoPaths,
			reusablePaths: candidateReusableShas.size > 0 ? new Set(candidateReusableShas.keys()) : new Set(),
			maxCount: MAX_BATCH_NOTES,
			baseCommitSha: payload.baseCommitSha,
			baseTreeSha: payload.baseTreeSha,
		});
		if (!deleteValidation.ok) {
			return fail('validation-error', deleteValidation.error);
		}

		if (payload.repositoryVisibility !== undefined && !isRepositoryVisibility(payload.repositoryVisibility)) {
			return fail('validation-error', 'Batch publish repositoryVisibility is invalid.');
		}
		const batchSafetyScan = scanOutboundPublicationBatch(
			payload.notes.map((note) => ({
				filePath: note.remotePath,
				markdownContent: note.markdownContent,
				remotePath: note.remotePath,
				sourcePath: note.localVaultPath,
				...(note.extraFrontmatterFlags !== undefined
					? { extraFrontmatterFlags: note.extraFrontmatterFlags }
					: {}),
			})),
			payload.assets.map((asset) => ({
				targetRepoPath: asset.targetRepoPath,
				sourceVaultPath: asset.sourceVaultPath,
			})),
		);
		const batchSafetyCheck = validateOutboundSafetyForPublish(
			batchSafetyScan,
			payload.safetyReviewHash,
			payload.acknowledgedSafetyFindingIds,
		);
		if (!batchSafetyCheck.ok) {
			return fail('validation-error', batchSafetyCheck.error);
		}

		const slug = parseRepoSlug(profile.targetRepo);
		const consumed = this.confirmationRegistry.consume(payload.confirmationSessionId, {
			now: this.clock.nowIso(),
			profileId: profile.profileId,
			destination: {
				owner: slug.owner,
				repo: slug.repo,
				targetBranch: profile.targetBranch,
				publishMode: profile.publishMode,
				contentDir: profile.contentDir,
				assetsDir: profile.assetsDir,
				...(payload.repositoryVisibility !== undefined
					? { repositoryVisibility: payload.repositoryVisibility }
					: {}),
			},
			snapshotHash: payload.batchSnapshotHash,
			artifactPins: buildBatchConfirmationPins(payload),
			...(deleteValidation.deletePins.length > 0 ? { deletePins: deleteValidation.deletePins } : {}),
			...(payload.safetyReviewHash !== undefined ? { safetyReviewHash: payload.safetyReviewHash } : {}),
		});
		if (!consumed.ok) {
			return fail('validation-error', consumed.reason);
		}
		const consumedDeletePins = consumed.session.deletePins ?? [];

		const totalCount = payload.notes.length + payload.assets.length;
		const emitProgress = (
			phase: BatchPublishProgressEvent['phase'],
			currentIndex: number,
			label: string,
		): void => {
			const onProgress = options?.onProgress;
			if (!onProgress) {
				return;
			}
			try {
				onProgress({ phase, currentIndex, totalCount, label });
			} catch {
				// Observer isolation: progress listener failures must never abort publishing.
			}
		};

		try {
			emitProgress('checking-base', 0, 'Verifying base commit tree...');
			let baseTreeSha: string | null = payload.baseTreeSha ?? null;
			const verifiedReusablePaths = new Set<PosixRelativePath>();

			if ((candidateReusablePaths.length > 0 || consumedDeletePins.length > 0) && payload.baseCommitSha !== null) {
				const verifiedBaseTreeSha = await this.fetchCommitTreeSha(slug, payload.baseCommitSha, validatedToken.token);
				if (!GIT_SHA1_PATTERN.test(verifiedBaseTreeSha)) {
					return fail('validation-error', 'Verified base commit tree SHA is invalid.');
				}
				if (payload.baseTreeSha !== undefined && payload.baseTreeSha !== null && payload.baseTreeSha !== verifiedBaseTreeSha) {
					return fail('validation-error', 'Supplied baseTreeSha does not match the pinned base commit tree on GitHub.');
				}
				baseTreeSha = verifiedBaseTreeSha;
				const deletePinPaths = consumedDeletePins.map((pin) => pin.repoPath);
				const liveTreeResult = await this.getTreeBlobsWithMeta(
					slug,
					verifiedBaseTreeSha,
					payload.baseCommitSha,
					validatedToken.token,
					[...candidateReusablePaths, ...deletePinPaths],
					deletePinPaths.length > 0 ? { exactModePaths: new Set(deletePinPaths) } : undefined,
				);
				const liveTreeBlobs = liveTreeResult.blobs;
				for (const repoPath of candidateReusablePaths) {
					const expectedSha = candidateReusableShas.get(repoPath);
					const remoteSha = Object.prototype.hasOwnProperty.call(liveTreeBlobs, repoPath)
						? liveTreeBlobs[repoPath]
						: undefined;
					if (expectedSha === undefined || remoteSha === undefined || remoteSha !== expectedSha) {
						return fail('validation-error', `Reusable remote asset "${repoPath}" could not be re-verified in the base commit tree.`);
					}
					verifiedReusablePaths.add(repoPath);
				}
				if (consumedDeletePins.length > 0) {
					const deleteCheck = await this.verifyDeletePinsInBaseTree(
						slug,
						verifiedBaseTreeSha,
						consumedDeletePins,
						liveTreeResult,
						validatedToken.token,
					);
					if (!deleteCheck.ok) {
						return { kind: 'conflict', reason: deleteCheck.reason };
					}
				}
			} else if (baseTreeSha === null && payload.baseCommitSha !== null) {
				baseTreeSha = await this.fetchCommitTreeSha(slug, payload.baseCommitSha, validatedToken.token);
			}

			let prBranch: string | null = null;
			if (profile.publishMode === 'pr') {
				prBranch = await this.chooseNonCollidingBatchPrBranch(
					slug,
					payload.batchSnapshotHash,
					payload.intentId,
					validatedToken.token,
				);
			}

			for (const asset of payload.assets) {
				if (!verifiedReusablePaths.has(asset.targetRepoPath)) {
					continue;
				}
				const [actualBlobSha, actualSha256] = await Promise.all([
					gitBlobSha1Bytes(asset.outputBytes),
					sha256Bytes(asset.outputBytes),
				]);
				if (actualBlobSha !== asset.gitBlobSha1 || actualSha256 !== asset.outputSha256) {
					return fail('validation-error', `Local integrity check failed for reusable asset "${asset.targetRepoPath}".`);
				}
			}

			const publishedNoteBlobShas = Object.create(null) as Record<string, GitBlobSha1>;
			const treeEntries: Array<{
				readonly path: string;
				readonly mode: '100644';
				readonly type: 'blob';
				readonly sha: GitBlobSha1 | null;
			}> = [];

			let progressIndex = 0;
			for (const note of payload.notes) {
				progressIndex += 1;
				emitProgress('uploading-note', progressIndex, `Uploading ${note.remotePath}`);
				const [actualNoteSha256, actualNoteBlobSha1] = await Promise.all([
					sha256Text(note.markdownContent),
					gitBlobSha1Text(note.markdownContent),
				]);
				if (actualNoteSha256 !== note.markdownSha256 || actualNoteBlobSha1 !== note.markdownBlobSha1) {
					return fail('validation-error', `Local integrity check failed for note "${note.remotePath}".`);
				}
				let noteBase64 = bytesToBase64(textEncoder.encode(note.markdownContent));
				const createdNoteBlobSha = await this.createGitBlob(
					slug,
					noteBase64,
					note.markdownBlobSha1,
					validatedToken.token,
				);
				noteBase64 = '';
				publishedNoteBlobShas[note.remotePath] = createdNoteBlobSha;
				treeEntries.push({
					path: note.remotePath,
					mode: '100644',
					type: 'blob',
					sha: createdNoteBlobSha,
				});
			}

			const uploadedBlobBySha1 = new Map<GitBlobSha1, GitBlobSha1>();
			let uploadedBlobs = 0;
			let reusedRemoteBlobs = 0;
			let deduplicatedWithinBatch = 0;

			for (const asset of payload.assets) {
				progressIndex += 1;
				if (verifiedReusablePaths.has(asset.targetRepoPath)) {
					emitProgress('reusing-asset', progressIndex, `Reusing remote asset ${asset.targetRepoPath}`);
					treeEntries.push({
						path: asset.targetRepoPath,
						mode: '100644',
						type: 'blob',
						sha: asset.gitBlobSha1,
					});
					reusedRemoteBlobs += 1;
					continue;
				}
				const cachedBatchSha = uploadedBlobBySha1.get(asset.gitBlobSha1);
				if (cachedBatchSha !== undefined) {
					emitProgress('reusing-asset', progressIndex, `Deduplicating asset ${asset.targetRepoPath}`);
					treeEntries.push({
						path: asset.targetRepoPath,
						mode: '100644',
						type: 'blob',
						sha: cachedBatchSha,
					});
					deduplicatedWithinBatch += 1;
					continue;
				}

				const [actualAssetSha256, actualAssetBlobSha1] = await Promise.all([
					sha256Bytes(asset.outputBytes),
					gitBlobSha1Bytes(asset.outputBytes),
				]);
				if (actualAssetSha256 !== asset.outputSha256 || actualAssetBlobSha1 !== asset.gitBlobSha1) {
					return fail('validation-error', `Local integrity check failed for asset "${asset.targetRepoPath}".`);
				}
				emitProgress('uploading-asset', progressIndex, `Uploading ${asset.targetRepoPath}`);
				let assetBase64 = bytesToBase64(asset.outputBytes);
				const createdAssetBlobSha = await this.createGitBlob(
					slug,
					assetBase64,
					asset.gitBlobSha1,
					validatedToken.token,
				);
				assetBase64 = '';
				uploadedBlobBySha1.set(asset.gitBlobSha1, createdAssetBlobSha);
				treeEntries.push({
					path: asset.targetRepoPath,
					mode: '100644',
					type: 'blob',
					sha: createdAssetBlobSha,
				});
				uploadedBlobs += 1;
			}

			for (const deletePin of consumedDeletePins) {
				treeEntries.push({
					path: deletePin.repoPath,
					mode: '100644',
					type: 'blob',
					sha: null,
				});
			}

			if (options?.shouldAbortBeforeTree?.() === true) {
				return fail('validation-error', 'Batch publish cancelled before creating Git tree.');
			}

			emitProgress('creating-tree', totalCount, 'Creating Git tree...');
			const createdTreeSha = await this.createGitTree(slug, baseTreeSha, treeEntries, validatedToken.token);

			emitProgress('creating-commit', totalCount, 'Creating atomic Git commit...');
			const createdCommitSha = await this.createGitCommit(
				slug,
				formatCommitMessageWithIntent(payload.commitMessage, payload.intentId),
				createdTreeSha,
				payload.baseCommitSha !== null ? [payload.baseCommitSha] : [],
				validatedToken.token,
			);

			const assetTransfer: BatchAssetTransferSummary = {
				totalAssetPaths: payload.assets.length,
				uploadedBlobs,
				reusedRemoteBlobs,
				deduplicatedWithinBatch,
			};

			if (profile.publishMode === 'direct') {
				emitProgress('updating-ref', totalCount, `Updating ${profile.targetBranch}...`);
				const refOutcome = payload.baseCommitSha === null
					? await this.createGitRefWithOutcome(slug, `refs/heads/${profile.targetBranch}`, createdCommitSha, validatedToken.token)
					: await this.patchGitRefWithOutcome(slug, profile.targetBranch, createdCommitSha, validatedToken.token);
				if (refOutcome.kind === 'conflict') {
					return { kind: 'conflict', reason: refOutcome.reason };
				}
				if (refOutcome.kind === 'uncertain') {
					return {
						kind: 'reconciliation-required',
						reason: refOutcome.reason,
						historyUrl: buildBatchHistoryUrl(slug, profile.targetBranch),
					};
				}
				const commitUrlCandidate = `https://github.com/${slug.encodedOwner}/${slug.encodedRepo}/commit/${createdCommitSha}`;
				return {
					kind: 'succeeded-direct',
					commitSha: createdCommitSha,
					commitUrl: isSafeHttpsUrl(commitUrlCandidate, 'github.com') ? commitUrlCandidate : null,
					publishedNoteBlobShas,
					assetTransfer,
				};
			}

			if (prBranch === null) {
				return fail('validation-error', 'Batch pull request branch could not be determined.');
			}

			emitProgress('updating-ref', totalCount, `Creating branch ${prBranch}...`);
			const createRefOutcome = await this.createGitRefWithOutcome(
				slug,
				`refs/heads/${prBranch}`,
				createdCommitSha,
				validatedToken.token,
			);
			if (createRefOutcome.kind === 'conflict') {
				return { kind: 'conflict', reason: createRefOutcome.reason };
			}
			if (createRefOutcome.kind === 'uncertain') {
				return {
					kind: 'reconciliation-required',
					reason: createRefOutcome.reason,
					historyUrl: buildBatchHistoryUrl(slug, prBranch),
					prBranch,
				};
			}

			try {
				emitProgress('creating-pr', totalCount, 'Creating batch pull request...');
				const safeTitle = payload.prTitle && payload.prTitle.trim().length > 0
					? payload.prTitle.trim()
					: `Batch publish ${payload.notes.length} note(s)`;
				const safeBody = payload.prBody !== undefined
					? payload.prBody
					: buildSafeBatchPrBody(payload.notes, assetTransfer, payload.intentId, consumedDeletePins);
				const createdPr = await this.createPullRequest(
					slug,
					{
						title: safeTitle,
						head: prBranch,
						base: profile.targetBranch,
						body: safeBody,
					},
					validatedToken.token,
				);
				const commitUrlCandidate = `https://github.com/${slug.encodedOwner}/${slug.encodedRepo}/commit/${createdCommitSha}`;
				return {
					kind: 'succeeded-pr',
					commitSha: createdCommitSha,
					commitUrl: isSafeHttpsUrl(commitUrlCandidate, 'github.com') ? commitUrlCandidate : null,
					prNumber: createdPr.prNumber,
					prUrl: createdPr.prUrl,
					prBranch,
					publishedNoteBlobShas,
					assetTransfer,
				};
			} catch (error: unknown) {
				const providerError = toProviderError(error);
				return {
					kind: 'reconciliation-required',
					reason: providerError.message,
					historyUrl: buildBatchHistoryUrl(slug, prBranch),
					prBranch,
				};
			}
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return fail(providerError.code, providerError.message);
		}
	}

	public async reconcilePendingBatch(
		profile: AstroSiteProfileV1,
		token: string,
		records: readonly (PublicationIndexRecordV1 | PublicationIndexRecordV2)[],
	): Promise<BatchReconcileResult> {
		const rawRecords: unknown = records;
		if (!Array.isArray(rawRecords) || records.length === 0) {
			return {
				status: 'failed',
				summary: 'No pending batch records were provided for reconciliation.',
				retryable: false,
			};
		}
		const representative = records[0];
		const repPending = representative?.pendingPublish;
		if (!representative || !repPending) {
			return {
				status: 'failed',
				summary: 'Pending batch records are missing pendingPublish metadata.',
				retryable: false,
			};
		}
		const sharedBase = repPending.baseCommitSha ?? null;
		const remotePaths: PosixRelativePath[] = [];
		const seenLower = new Set<string>();
		for (const record of records) {
			const pending = record.pendingPublish;
			if (!pending) {
				return {
					status: 'failed',
					summary: `Record "${record.localPath}" is missing pendingPublish metadata.`,
					retryable: false,
				};
			}
			if (
				pending.intentId !== repPending.intentId
				|| pending.publishMode !== repPending.publishMode
				|| pending.targetRepo !== repPending.targetRepo
				|| pending.targetBranch !== repPending.targetBranch
				|| pending.prBranch !== repPending.prBranch
				|| (pending.baseCommitSha ?? null) !== sharedBase
			) {
				return {
					status: 'failed',
					summary: 'Batch records do not share matching pendingPublish intent metadata.',
					retryable: false,
				};
			}
			const rawPendingRemotePath: string = pending.remotePath;
			if (!isSafeBatchRepoTargetPath(rawPendingRemotePath)) {
				return {
					status: 'failed',
					summary: `Pending batch remotePath "${rawPendingRemotePath}" is invalid or targets a hidden/protected directory.`,
					retryable: false,
				};
			}
			const lower = pending.remotePath.normalize('NFC').toLowerCase();
			if (seenLower.has(lower)) {
				return {
					status: 'failed',
					summary: `Duplicate pending batch remotePath "${pending.remotePath}".`,
					retryable: false,
				};
			}
			seenLower.add(lower);
			remotePaths.push(pending.remotePath);
		}

		const outcome = await this.reconcilePending(profile, token, representative);
		if (
			outcome.status === 'pr-closed-unmerged'
			|| outcome.status === 'not-found-cleared'
			|| outcome.status === 'unresolved-reconciliation-required'
			|| outcome.status === 'failed'
		) {
			return outcome;
		}

		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return {
				status: 'failed',
				summary: validatedToken.error,
				retryable: false,
			};
		}

		const slug = parseRepoSlug(repPending.targetRepo);
		const commitToInspect = outcome.status === 'pr-open' ? outcome.prHeadSha : outcome.commitSha;
		const activeBranch = outcome.status === 'pr-open'
			? outcome.prBranch
			: outcome.status === 'pr-merged' && outcome.prBranch
				? outcome.prBranch
				: (repPending.publishMode === 'pr' && repPending.prBranch ? repPending.prBranch : repPending.targetBranch);
		const historyUrl = buildBatchHistoryUrl(slug, activeBranch);

		try {
			const oldPathEntries: Array<{
				readonly localPath: PosixRelativePath;
				readonly oldRemotePath: PosixRelativePath;
			}> = [];
			if (outcome.status === 'committed-and-merged' || outcome.status === 'pr-merged') {
				for (const record of records) {
					if (record.pendingPublish?.migratedFromRemotePath !== undefined) {
						oldPathEntries.push({
							localPath: record.localPath,
							oldRemotePath: record.pendingPublish.migratedFromRemotePath,
						});
					}
				}
			}
			const verifiedMap = await this.verifyBatchPathsInCommitTree(
				slug,
				commitToInspect,
				remotePaths,
				validatedToken.token,
				oldPathEntries,
			);
			if (!verifiedMap.ok) {
				return {
					status: 'unresolved-reconciliation-required',
					reason: verifiedMap.reason,
					historyUrl,
					pagesFetched: 0,
					commitsScanned: 0,
					updatedAt: this.clock.nowIso(),
				};
			}
			if (outcome.status === 'committed-and-merged') {
				return {
					status: 'committed-and-merged',
					commitSha: outcome.commitSha,
					verifiedNoteBlobShas: verifiedMap.blobs,
					updatedAt: outcome.updatedAt,
					...(verifiedMap.verifiedOldPathDeletedByLocalPath !== undefined
						? { verifiedOldPathDeletedByLocalPath: verifiedMap.verifiedOldPathDeletedByLocalPath }
						: {}),
				};
			}
			if (outcome.status === 'pr-open') {
				return {
					status: 'pr-open',
					prNumber: outcome.prNumber,
					prBranch: outcome.prBranch,
					prHeadSha: outcome.prHeadSha,
					verifiedNoteBlobShas: verifiedMap.blobs,
					updatedAt: outcome.updatedAt,
				};
			}
			return {
				status: 'pr-merged',
				prNumber: outcome.prNumber,
				...(outcome.prBranch !== undefined ? { prBranch: outcome.prBranch } : {}),
				...(outcome.prHeadSha !== undefined ? { prHeadSha: outcome.prHeadSha } : {}),
				commitSha: outcome.commitSha,
				verifiedNoteBlobShas: verifiedMap.blobs,
				updatedAt: outcome.updatedAt,
				...(verifiedMap.verifiedOldPathDeletedByLocalPath !== undefined
					? { verifiedOldPathDeletedByLocalPath: verifiedMap.verifiedOldPathDeletedByLocalPath }
					: {}),
			};
		} catch (error: unknown) {
			return {
				status: 'unresolved-reconciliation-required',
				reason: toProviderError(error).message,
				historyUrl,
				pagesFetched: 0,
				commitsScanned: 0,
				updatedAt: this.clock.nowIso(),
			};
		}
	}

	public async verifyBatchCommitBySha(
		profile: AstroSiteProfileV1,
		token: string,
		commitSha: GitCommitSha1,
		remotePaths: readonly PosixRelativePath[],
		pendingContext?: PendingCommitVerificationContext,
	): Promise<BatchCommitVerificationResult> {
		const rawRemotePaths: unknown = remotePaths;
		if (!Array.isArray(rawRemotePaths) || remotePaths.length === 0) {
			return { ok: false, code: 'validation-error', summary: 'At least one remote path is required to verify a batch commit.' };
		}
		const seenLower = new Set<string>();
		for (const remotePath of remotePaths) {
			const rawRemotePath: string = remotePath;
			if (!isSafeBatchRepoTargetPath(rawRemotePath)) {
				return { ok: false, code: 'validation-error', summary: `Remote path "${rawRemotePath}" is invalid or targets a hidden/protected directory.` };
			}
			const lower = remotePath.normalize('NFC').toLowerCase();
			if (seenLower.has(lower)) {
				return { ok: false, code: 'validation-error', summary: `Duplicate remote path "${remotePath}" in batch commit verification.` };
			}
			seenLower.add(lower);
		}
		const firstPath = remotePaths[0];
		if (!firstPath) {
			return { ok: false, code: 'validation-error', summary: 'At least one remote path is required to verify a batch commit.' };
		}

		const singleResult = await this.verifyCommitBySha(profile, token, commitSha, firstPath, pendingContext);
		if (!singleResult.ok) {
			return singleResult;
		}
		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return { ok: false, code: 'invalid-token', summary: validatedToken.error };
		}

		const parsedProfile = parseAstroSiteProfileV1(profile);
		if (!parsedProfile.ok) {
			return { ok: false, code: 'validation-error', summary: parsedProfile.error };
		}
		const slug = parseRepoSlug(parsedProfile.value.targetRepo);
		const shaToVerify = singleResult.associatedPr?.merged && singleResult.associatedPr.mergeCommitSha !== null
			? singleResult.associatedPr.mergeCommitSha
			: commitSha;

		try {
			const checkOldPaths = pendingContext?.oldRemotePathEntries !== undefined
				&& (pendingContext.publishMode === 'direct' || singleResult.associatedPr?.merged === true);
			const verified = await this.verifyBatchPathsInCommitTree(
				slug,
				shaToVerify,
				remotePaths,
				validatedToken.token,
				checkOldPaths ? pendingContext.oldRemotePathEntries : [],
				{ allowAmbiguousOldPath: true },
			);
			if (!verified.ok) {
				return {
					ok: false,
					code: 'validation-error',
					summary: verified.reason,
				};
			}
			return {
				ok: true,
				commitSha: singleResult.commitSha,
				verifiedNoteBlobShas: verified.blobs,
				commitUrl: singleResult.commitUrl,
				...(singleResult.associatedPr
					? {
						associatedPr: {
							prNumber: singleResult.associatedPr.prNumber,
							state: singleResult.associatedPr.state,
							merged: singleResult.associatedPr.merged,
							headRef: singleResult.associatedPr.headRef,
							headSha: singleResult.associatedPr.headSha,
							baseRef: singleResult.associatedPr.baseRef,
							mergeCommitSha: singleResult.associatedPr.mergeCommitSha,
							mergedNoteBlobShas: singleResult.associatedPr.merged ? verified.blobs : null,
						},
					}
					: {}),
				...(verified.verifiedOldPathDeletedByLocalPath !== undefined
					? { verifiedOldPathDeletedByLocalPath: verified.verifiedOldPathDeletedByLocalPath }
					: {}),
				...(verified.oldPathCheckAmbiguous === true ? { oldPathCheckAmbiguous: true } : {}),
			};
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return {
				ok: false,
				code: providerError.code,
				summary: providerError.message,
			};
		}
	}

	private async verifyBatchPathsInCommitTree(
		slug: ParsedRepoSlug,
		commitSha: GitCommitSha1,
		remotePaths: readonly PosixRelativePath[],
		token: string,
		oldPathEntries: readonly { readonly localPath: PosixRelativePath; readonly oldRemotePath: PosixRelativePath }[] = [],
		options?: { readonly allowAmbiguousOldPath?: boolean },
	): Promise<
		| {
			readonly ok: true;
			readonly blobs: Readonly<Record<string, GitBlobSha1>>;
			readonly verifiedOldPathDeletedByLocalPath?: Readonly<Record<string, boolean>>;
			readonly oldPathCheckAmbiguous?: boolean;
		}
		| { readonly ok: false; readonly reason: string }
	> {
		const treeSha = await this.fetchCommitTreeSha(slug, commitSha, token);
		const safeOldPaths: PosixRelativePath[] = [];
		const exactModePaths = new Set<string>();
		for (const entry of oldPathEntries) {
			if (isSafeCandidateAssetPath(entry.oldRemotePath)) {
				safeOldPaths.push(entry.oldRemotePath);
				exactModePaths.add(entry.oldRemotePath);
			}
		}
		const treeResult = await this.getTreeBlobsWithMeta(
			slug,
			treeSha,
			commitSha,
			token,
			[...remotePaths, ...safeOldPaths],
			exactModePaths.size > 0 ? { exactModePaths } : undefined,
		);
		const treeBlobs = treeResult.blobs;
		const verified = Object.create(null) as Record<string, GitBlobSha1>;
		const missing: string[] = [];
		for (const remotePath of remotePaths) {
			const blobSha = Object.prototype.hasOwnProperty.call(treeBlobs, remotePath)
				? treeBlobs[remotePath]
				: undefined;
			if (blobSha === undefined || !isGitBlobSha1(blobSha)) {
				missing.push(remotePath);
			} else {
				verified[remotePath] = blobSha;
			}
		}
		if (missing.length > 0) {
			return {
				ok: false,
				reason: `Commit ${commitSha.slice(0, 8)} is missing expected batch file(s): ${missing.join(', ')}.`,
			};
		}
		if (oldPathEntries.length === 0) {
			return { ok: true, blobs: verified };
		}

		const deletedByLocal = Object.create(null) as Record<string, boolean>;
		let anyAmbiguous = false;
		for (const entry of oldPathEntries) {
			const check = await this.inspectOldPathAbsenceFromTreeResult(
				slug,
				treeSha,
				entry.oldRemotePath,
				treeResult,
				token,
			);
			if (check.ambiguous) {
				if (options?.allowAmbiguousOldPath !== true) {
					return {
						ok: false,
						reason: `Commit ${commitSha.slice(0, 8)} verified batch files, but deletion status of "${stripBidiAndControlChars(entry.oldRemotePath)}" could not be verified unambiguously.`,
					};
				}
				anyAmbiguous = true;
				deletedByLocal[entry.localPath] = false;
			} else {
				deletedByLocal[entry.localPath] = check.deleted;
			}
		}
		return {
			ok: true,
			blobs: verified,
			verifiedOldPathDeletedByLocalPath: deletedByLocal,
			...(anyAmbiguous ? { oldPathCheckAmbiguous: true } : {}),
		};
	}

	private async inspectPathModeInTree(
		slug: ParsedRepoSlug,
		rootTreeSha: string,
		targetPath: PosixRelativePath,
		token: string,
	): Promise<PathModeInspectionResult> {
		if (!GIT_SHA1_PATTERN.test(rootTreeSha)) {
			return { state: 'unverified' };
		}
		const segments = targetPath.split('/');
		let currentTreeSha = rootTreeSha;
		for (let index = 0; index < segments.length; index += 1) {
			const segment = segments[index];
			if (!segment) {
				return { state: 'unverified' };
			}
			const isLeaf = index === segments.length - 1;
			let res: { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: unknown };
			try {
				res = await this.requestJson(
					'GET',
					`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/trees/${encodeURIComponent(currentTreeSha)}`,
					token,
				);
			} catch {
				return { state: 'unverified' };
			}
			if (res.status >= 400 || !isPlainRecord(res.body) || !isUnknownArray(res.body.tree)) {
				return { state: 'unverified' };
			}
			if (res.body.truncated === true) {
				return { state: 'unverified' };
			}
			const matches = res.body.tree.filter(
				(item): item is Record<string, unknown> => isPlainRecord(item) && item.path === segment,
			);
			if (matches.length === 0) {
				return { state: 'missing' };
			}
			if (matches.length > 1) {
				return { state: 'non-regular', mode: null, sha: null };
			}
			const match = matches[0];
			if (!match) {
				return { state: 'missing' };
			}
			if (!isLeaf) {
				if (match.type !== 'tree' || typeof match.sha !== 'string' || !GIT_SHA1_PATTERN.test(match.sha)) {
					return { state: 'non-regular', mode: typeof match.mode === 'string' ? match.mode : null, sha: null };
				}
				currentTreeSha = match.sha;
			} else {
				const sha = isGitBlobSha1(match.sha) ? asGitBlobSha1(match.sha) : null;
				const mode = typeof match.mode === 'string' ? match.mode : null;
				if (match.type === 'blob' && mode === '100644' && sha !== null) {
					return { state: 'regular', sha, mode: '100644' };
				}
				return { state: 'non-regular', mode, sha };
			}
		}
		return { state: 'unverified' };
	}

	private async classifyOldRemoteFile(
		slug: ParsedRepoSlug,
		oldRemotePath: PosixRelativePath,
		contentDir: PosixRelativePath,
		treeSha: string,
		effectiveLastMergedBlobSha: GitBlobSha1 | null,
		treeResult: TreeBlobsWithMetaResult,
		token: string,
	): Promise<RemoteMigrationOldFileStatus> {
		const isSafePath = isSafeDeletableMarkdownPath(oldRemotePath, contentDir);
		const hasInBlobs = Object.prototype.hasOwnProperty.call(treeResult.blobs, oldRemotePath);
		const treeBlobSha = hasInBlobs ? (treeResult.blobs[oldRemotePath] ?? null) : null;
		const treeMode = Object.prototype.hasOwnProperty.call(treeResult.blobModes, oldRemotePath)
			? (treeResult.blobModes[oldRemotePath] ?? null)
			: null;

		if (!isSafePath) {
			return {
				oldRemotePath,
				status: 'outside-content-dir',
				remoteBlobSha: treeBlobSha,
				expectedBaselineBlobSha: effectiveLastMergedBlobSha,
				mode: treeMode,
			};
		}

		if (treeResult.nonRegularPaths.has(oldRemotePath)) {
			return {
				oldRemotePath,
				status: 'non-regular',
				remoteBlobSha: null,
				expectedBaselineBlobSha: effectiveLastMergedBlobSha,
				mode: treeMode,
			};
		}

		let resolvedSha = treeBlobSha;
		let resolvedMode = treeMode;

		if (resolvedSha === null || resolvedMode === null) {
			if (!treeResult.truncated) {
				return {
					oldRemotePath,
					status: 'missing',
					remoteBlobSha: null,
					expectedBaselineBlobSha: effectiveLastMergedBlobSha,
					mode: null,
				};
			}
			const inspected = await this.inspectPathModeInTree(slug, treeSha, oldRemotePath, token);
			if (inspected.state === 'missing') {
				return {
					oldRemotePath,
					status: 'missing',
					remoteBlobSha: null,
					expectedBaselineBlobSha: effectiveLastMergedBlobSha,
					mode: null,
				};
			}
			if (inspected.state === 'non-regular' || inspected.state === 'unverified') {
				return {
					oldRemotePath,
					status: 'non-regular',
					remoteBlobSha: inspected.state === 'non-regular' ? inspected.sha : null,
					expectedBaselineBlobSha: effectiveLastMergedBlobSha,
					mode: inspected.state === 'non-regular' ? inspected.mode : null,
				};
			}
			resolvedSha = inspected.sha;
			resolvedMode = inspected.mode;
		}

		if (resolvedMode !== '100644') {
			return {
				oldRemotePath,
				status: 'non-regular',
				remoteBlobSha: resolvedSha,
				expectedBaselineBlobSha: effectiveLastMergedBlobSha,
				mode: resolvedMode,
			};
		}

		if (effectiveLastMergedBlobSha === null) {
			return {
				oldRemotePath,
				status: 'untracked-baseline',
				remoteBlobSha: resolvedSha,
				expectedBaselineBlobSha: null,
				mode: resolvedMode,
			};
		}

		if (resolvedSha === effectiveLastMergedBlobSha) {
			return {
				oldRemotePath,
				status: 'present-clean',
				remoteBlobSha: resolvedSha,
				expectedBaselineBlobSha: effectiveLastMergedBlobSha,
				mode: resolvedMode,
			};
		}

		return {
			oldRemotePath,
			status: 'present-drifted',
			remoteBlobSha: resolvedSha,
			expectedBaselineBlobSha: effectiveLastMergedBlobSha,
			mode: resolvedMode,
		};
	}

	private async verifyDeletePinsInBaseTree(
		slug: ParsedRepoSlug,
		baseTreeSha: string,
		deletePins: readonly PublishConfirmationDeletePin[],
		liveTreeResult: TreeBlobsWithMetaResult,
		token: string,
	): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string; readonly observedBlobSha: GitBlobSha1 }> {
		for (const pin of deletePins) {
			const safePath = stripBidiAndControlChars(pin.repoPath);
			if (liveTreeResult.nonRegularPaths.has(pin.repoPath)) {
				return {
					ok: false,
					reason: `Old remote file "${safePath}" is no longer a regular 100644 file; deletion aborted before uploading blobs.`,
					observedBlobSha: pin.expectedBlobSha1,
				};
			}
			let liveSha = Object.prototype.hasOwnProperty.call(liveTreeResult.blobs, pin.repoPath)
				? (liveTreeResult.blobs[pin.repoPath] ?? null)
				: null;
			let liveMode = Object.prototype.hasOwnProperty.call(liveTreeResult.blobModes, pin.repoPath)
				? (liveTreeResult.blobModes[pin.repoPath] ?? null)
				: null;

			if (liveSha === null || liveMode === null) {
				if (!liveTreeResult.truncated) {
					return {
						ok: false,
						reason: `Old remote file "${safePath}" disappeared before deletion could run; refresh pre-flight.`,
						observedBlobSha: pin.expectedBlobSha1,
					};
				}
				const inspected = await this.inspectPathModeInTree(slug, baseTreeSha, pin.repoPath, token);
				if (inspected.state !== 'regular') {
					return {
						ok: false,
						reason: inspected.state === 'missing'
							? `Old remote file "${safePath}" disappeared before deletion could run; refresh pre-flight.`
							: `Old remote file "${safePath}" mode could not be verified as regular 100644; deletion aborted.`,
						observedBlobSha: inspected.state === 'non-regular' && inspected.sha !== null
							? inspected.sha
							: pin.expectedBlobSha1,
					};
				}
				liveSha = inspected.sha;
				liveMode = inspected.mode;
			}

			if (liveMode !== '100644') {
				return {
					ok: false,
					reason: `Old remote file "${safePath}" mode changed to "${liveMode}"; deletion aborted before uploading blobs.`,
					observedBlobSha: liveSha,
				};
			}
			if (liveSha !== pin.expectedBlobSha1) {
				return {
					ok: false,
					reason: `Old remote file "${safePath}" changed remotely after review; deletion aborted before uploading blobs.`,
					observedBlobSha: liveSha,
				};
			}
		}
		return { ok: true };
	}

	private async inspectOldPathAbsenceFromTreeResult(
		slug: ParsedRepoSlug,
		treeSha: string,
		oldRemotePath: PosixRelativePath,
		treeResult: TreeBlobsWithMetaResult,
		token: string,
	): Promise<{ readonly deleted: boolean; readonly ambiguous: boolean }> {
		if (
			Object.prototype.hasOwnProperty.call(treeResult.blobs, oldRemotePath)
			|| treeResult.nonRegularPaths.has(oldRemotePath)
		) {
			return { deleted: false, ambiguous: false };
		}
		if (!treeResult.truncated) {
			return { deleted: true, ambiguous: false };
		}
		const inspected = await this.inspectPathModeInTree(slug, treeSha, oldRemotePath, token);
		if (inspected.state === 'missing') {
			return { deleted: true, ambiguous: false };
		}
		if (inspected.state === 'regular' || inspected.state === 'non-regular') {
			return { deleted: false, ambiguous: false };
		}
		return { deleted: false, ambiguous: true };
	}

	private async inspectOldPathAbsenceInCommit(
		slug: ParsedRepoSlug,
		commitSha: GitCommitSha1,
		oldRemotePath: PosixRelativePath,
		token: string,
	): Promise<{ readonly deleted: boolean; readonly ambiguous: boolean }> {
		try {
			const treeSha = await this.fetchCommitTreeSha(slug, commitSha, token);
			const canCheck = isSafeCandidateAssetPath(oldRemotePath);
			const treeResult = await this.getTreeBlobsWithMeta(
				slug,
				treeSha,
				commitSha,
				token,
				canCheck ? [oldRemotePath] : [],
				canCheck ? { exactModePaths: new Set([oldRemotePath]) } : undefined,
			);
			return await this.inspectOldPathAbsenceFromTreeResult(slug, treeSha, oldRemotePath, treeResult, token);
		} catch {
			return { deleted: false, ambiguous: true };
		}
	}

	private async chooseNonCollidingBatchPrBranch(
		slug: ParsedRepoSlug,
		batchSnapshotHash: GitHubBatchPublishPayload['batchSnapshotHash'],
		intentId: string,
		token: string,
	): Promise<string> {
		const primaryCandidate = deriveDefaultBatchPrBranch(batchSnapshotHash);
		if (!isValidBatchPrBranch(primaryCandidate)) {
			throw new GitHubProviderError('validation-error', 'Derived batch PR branch name is invalid.');
		}
		const existingPrimary = await this.getBranchHeadSha(slug, primaryCandidate, token);
		if (existingPrimary === null) {
			return primaryCandidate;
		}

		const suffix = intentId.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 8) || 'publish';
		const fallbackCandidate = `${primaryCandidate}-${suffix}`;
		if (!isValidBatchPrBranch(fallbackCandidate)) {
			throw new GitHubProviderError('validation-error', 'Fallback batch PR branch name is invalid.');
		}
		const existingFallback = await this.getBranchHeadSha(slug, fallbackCandidate, token);
		if (existingFallback === null) {
			return fallbackCandidate;
		}

		throw new GitHubProviderError('validation-error', `Batch PR branch "${fallbackCandidate}" already exists.`);
	}

	private async getTreeBlobs(
		slug: ParsedRepoSlug,
		treeSha: string,
		refSha: GitCommitSha1,
		token: string,
		candidateAssetPaths?: readonly PosixRelativePath[],
	): Promise<Readonly<Record<string, GitBlobSha1>>> {
		const result = await this.getTreeBlobsWithMeta(slug, treeSha, refSha, token, candidateAssetPaths);
		return result.blobs;
	}

	private async getTreeBlobsWithMeta(
		slug: ParsedRepoSlug,
		treeSha: string,
		refSha: GitCommitSha1,
		token: string,
		candidateAssetPaths?: readonly PosixRelativePath[],
		options?: { readonly exactModePaths?: ReadonlySet<string> },
	): Promise<TreeBlobsWithMetaResult> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
			token,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read repository tree (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isUnknownArray(res.body.tree)) {
			throw new GitHubProviderError('api-error', 'GitHub tree response did not include a tree array.');
		}
		if (res.body.truncated !== undefined && typeof res.body.truncated !== 'boolean') {
			throw new GitHubProviderError('api-error', 'GitHub tree response returned an invalid truncated flag.');
		}

		const blobs = Object.create(null) as Record<string, GitBlobSha1>;
		const blobModes = Object.create(null) as Record<string, string>;
		const nonRegularPaths = new Set<string>();
		const nonDirectoryPrefixPaths = new Set<string>();
		for (const item of res.body.tree) {
			if (!isPlainRecord(item) || typeof item.path !== 'string' || UNSAFE_OBJECT_KEYS.has(item.path)) {
				continue;
			}
			if (item.type !== 'tree') {
				nonDirectoryPrefixPaths.add(item.path);
			}
			if (item.type !== 'blob' || (item.mode !== '100644' && item.mode !== '100755') || !isGitBlobSha1(item.sha)) {
				nonRegularPaths.add(item.path);
				delete blobs[item.path];
				delete blobModes[item.path];
				continue;
			}
			if (nonRegularPaths.has(item.path)) {
				delete blobs[item.path];
				delete blobModes[item.path];
				continue;
			}
			const validatedSha = asGitBlobSha1(item.sha);
			const validatedMode = item.mode;
			const existingSha = Object.prototype.hasOwnProperty.call(blobs, item.path)
				? blobs[item.path]
				: undefined;
			if (existingSha !== undefined && existingSha !== validatedSha) {
				nonRegularPaths.add(item.path);
				delete blobs[item.path];
				delete blobModes[item.path];
				continue;
			}
			blobs[item.path] = validatedSha;
			blobModes[item.path] = validatedMode;
		}

		const exactModePaths = options?.exactModePaths;
		if (res.body.truncated !== true) {
			if (candidateAssetPaths !== undefined) {
				const seenPaths = new Set<string>();
				for (const assetPath of candidateAssetPaths) {
					if (seenPaths.has(assetPath)) {
						continue;
					}
					seenPaths.add(assetPath);
					if (exactModePaths?.has(assetPath) === true) {
						continue;
					}
					assertRegularTreeCandidatePath(assetPath, nonRegularPaths, nonDirectoryPrefixPaths);
				}
			}
		} else {
			if (candidateAssetPaths === undefined) {
				throw new GitHubProviderError(
					'api-error',
					'GitHub tree response was truncated; cannot verify asset collisions without exact-path verification.',
				);
			}
			if (!isGitCommitSha1(refSha)) {
				throw new GitHubProviderError(
					'validation-error',
					'Pinned commit SHA is invalid for truncated-tree asset verification.',
				);
			}

			const seenPaths = new Set<string>();
			for (const assetPath of candidateAssetPaths) {
				if (seenPaths.has(assetPath)) {
					continue;
				}
				seenPaths.add(assetPath);

				if (exactModePaths?.has(assetPath) === true) {
					continue;
				}

				assertRegularTreeCandidatePath(assetPath, nonRegularPaths, nonDirectoryPrefixPaths);

				if (Object.prototype.hasOwnProperty.call(blobs, assetPath)) {
					continue;
				}
				if (!isSafeCandidateAssetPath(assetPath)) {
					throw new GitHubProviderError(
						'validation-error',
						'Candidate asset path is invalid or targets a protected directory.',
					);
				}

				const itemRes = await this.requestJson(
					'GET',
					`/repos/${slug.encodedOwner}/${slug.encodedRepo}/contents/${encodePathSegments(assetPath)}?ref=${encodeURIComponent(refSha)}`,
					token,
				);
				if (itemRes.status === 404) {
					if (!isStandardGitHubNotFound(itemRes.body)) {
						throw new GitHubProviderError(
							'not-found',
							extractApiMessage(itemRes.body, 'GitHub returned an ambiguous HTTP 404 response.'),
							{ httpStatus: 404 },
						);
					}
					continue;
				}
				if (itemRes.status >= 400) {
					const message = extractApiMessage(
						itemRes.body,
						`Failed to verify remote asset "${assetPath}" (HTTP ${itemRes.status}).`,
					);
					throw new GitHubProviderError(
						mapHttpErrorCode(itemRes.status, itemRes.headers, message),
						message,
						{ httpStatus: itemRes.status },
					);
				}
				if (!isPlainRecord(itemRes.body)) {
					throw new GitHubProviderError(
						'api-error',
						`GitHub contents response for asset "${assetPath}" was not a file object.`,
					);
				}
				if (
					itemRes.body.type !== 'file'
					|| itemRes.body.target !== undefined
					|| itemRes.body.submodule_git_url !== undefined
				) {
					throw new GitHubProviderError(
						'api-error',
						`GitHub contents response for asset "${assetPath}" was not a regular file.`,
					);
				}
				if (!isGitBlobSha1(itemRes.body.sha)) {
					throw new GitHubProviderError(
						'api-error',
						`GitHub contents response for asset "${assetPath}" did not contain a valid blob SHA.`,
					);
				}
				if (typeof itemRes.body.path !== 'string' || itemRes.body.path !== assetPath) {
					throw new GitHubProviderError(
						'api-error',
						`GitHub contents response path did not match requested asset "${assetPath}".`,
					);
				}
				blobs[assetPath] = asGitBlobSha1(itemRes.body.sha);
			}
		}

		return {
			blobs,
			blobModes,
			nonRegularPaths,
			truncated: res.body.truncated === true,
		};
	}

	private async getPullRequest(
		slug: ParsedRepoSlug,
		prNumber: number,
		token: string,
	): Promise<PullRequestSummary> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/pulls/${prNumber}`,
			token,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read pull request #${prNumber} (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		const summary = parsePullRequestSummary(res.body, prNumber);
		if (!summary) {
			throw new GitHubProviderError('api-error', `Pull request #${prNumber} response was malformed.`);
		}
		return summary;
	}

	private async tryFetchCommitMessage(
		slug: ParsedRepoSlug,
		commitSha: GitCommitSha1,
		token: string,
	): Promise<string | null> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/commits/${commitSha}`,
			token,
		);
		if (res.status === 404 || res.status === 422) {
			return null;
		}
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to inspect commit ${commitSha} (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (isPlainRecord(res.body) && isPlainRecord(res.body.commit) && typeof res.body.commit.message === 'string') {
			return res.body.commit.message;
		}
		return null;
	}

	private async listPullRequestsForHeadStrict(
		slug: ParsedRepoSlug,
		branch: string,
		targetBranch: string,
		token: string,
	): Promise<{ readonly prs: readonly PullRequestSummary[]; readonly truncated: boolean }> {
		const headQuery = `${slug.owner}:${branch}`;
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/pulls?head=${encodeURIComponent(headQuery)}&base=${encodeURIComponent(targetBranch)}&state=all&per_page=30`,
			token,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(
				res.body,
				`Failed to list pull requests for branch "${branch}" (HTTP ${res.status}).`,
			);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isUnknownArray(res.body)) {
			throw new GitHubProviderError('api-error', 'GitHub pull request list response was not an array.');
		}

		const prs: PullRequestSummary[] = [];
		for (const item of res.body) {
			const parsed = parsePullRequestSummary(item);
			if (!parsed) {
				throw new GitHubProviderError('api-error', 'GitHub pull request list response contained a malformed entry.');
			}
			prs.push(parsed);
		}
		return {
			prs,
			truncated: hasNextLinkPage(res.headers),
		};
	}

	private async hasTargetBranchAdvanced(
		slug: ParsedRepoSlug,
		prHeadSha: GitCommitSha1,
		targetHeadSha: GitCommitSha1,
		prBaseSha: GitCommitSha1 | null,
		token: string,
	): Promise<boolean> {
		if (prHeadSha === targetHeadSha) {
			return false;
		}
		const compareResult = await this.tryCompareCommits(slug, prHeadSha, targetHeadSha, token);
		if (compareResult !== null) {
			return compareResult.aheadBy > 0;
		}
		return prBaseSha !== null && prBaseSha !== targetHeadSha;
	}

	private async tryCompareCommits(
		slug: ParsedRepoSlug,
		baseSha: GitCommitSha1,
		headSha: GitCommitSha1,
		token: string,
	): Promise<{
		readonly status: string;
		readonly aheadBy: number;
		readonly commits: readonly { readonly sha: GitCommitSha1; readonly message: string }[];
	} | null> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/compare/${baseSha}...${headSha}`,
			token,
		);
		if (res.status === 404 || res.status === 422) {
			return null;
		}
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `GitHub compare failed (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || typeof res.body.ahead_by !== 'number' || !isUnknownArray(res.body.commits)) {
			return null;
		}

		const commits: Array<{ readonly sha: GitCommitSha1; readonly message: string }> = [];
		for (const entry of res.body.commits) {
			if (
				isPlainRecord(entry)
				&& isGitCommitSha1(entry.sha)
				&& isPlainRecord(entry.commit)
				&& typeof entry.commit.message === 'string'
			) {
				commits.push({
					sha: asGitCommitSha1(entry.sha),
					message: entry.commit.message,
				});
			}
		}

		return {
			status: typeof res.body.status === 'string' ? res.body.status : 'unknown',
			aheadBy: res.body.ahead_by,
			commits,
		};
	}

	private async listBranchCommitsPage(
		slug: ParsedRepoSlug,
		branch: string,
		page: number,
		perPage: number,
		token: string,
	): Promise<readonly { readonly sha: GitCommitSha1; readonly message: string; readonly committerDateMs: number | null }[]> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/commits?sha=${encodeURIComponent(branch)}&per_page=${perPage}&page=${page}`,
			token,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to list commits (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isUnknownArray(res.body)) {
			throw new GitHubProviderError('api-error', 'GitHub commits response was not an array.');
		}

		const out: Array<{ readonly sha: GitCommitSha1; readonly message: string; readonly committerDateMs: number | null }> = [];
		for (const entry of res.body) {
			if (
				!isPlainRecord(entry)
				|| !isGitCommitSha1(entry.sha)
				|| !isPlainRecord(entry.commit)
				|| typeof entry.commit.message !== 'string'
			) {
				continue;
			}
			let committerDateMs: number | null = null;
			if (isPlainRecord(entry.commit.committer) && typeof entry.commit.committer.date === 'string') {
				const parsedDate = Date.parse(entry.commit.committer.date);
				if (Number.isFinite(parsedDate)) {
					committerDateMs = parsedDate;
				}
			}
			out.push({
				sha: asGitCommitSha1(entry.sha),
				message: entry.commit.message,
				committerDateMs,
			});
		}
		return out;
	}

	private async chooseNonCollidingPrBranch(
		slug: ParsedRepoSlug,
		remotePath: PosixRelativePath,
		intentId: string,
		token: string,
	): Promise<string> {
		const baseSlug = deriveBranchSlug(remotePath);
		const primaryCandidate = `baukasten/${baseSlug}`;
		if (!isValidGitBranchName(primaryCandidate)) {
			throw new GitHubProviderError('validation-error', 'Derived PR branch name is invalid.');
		}
		const existingPrimary = await this.getBranchHeadSha(slug, primaryCandidate, token);
		if (existingPrimary === null) {
			return primaryCandidate;
		}

		const suffix = intentId.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 8) || 'publish';
		const fallbackCandidate = `baukasten/${baseSlug}-${suffix}`;
		if (!isValidGitBranchName(fallbackCandidate)) {
			throw new GitHubProviderError('validation-error', 'Fallback PR branch name is invalid.');
		}
		const existingFallback = await this.getBranchHeadSha(slug, fallbackCandidate, token);
		if (existingFallback === null) {
			return fallbackCandidate;
		}

		throw new GitHubProviderError('validation-error', `PR branch "${fallbackCandidate}" already exists.`);
	}

	private async createGitBlob(
		slug: ParsedRepoSlug,
		base64Content: string,
		expectedBlobSha: GitBlobSha1,
		token: string,
	): Promise<GitBlobSha1> {
		const res = await this.requestJson(
			'POST',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/blobs`,
			token,
			{
				content: base64Content,
				encoding: 'base64',
			},
			computeBlobUploadTimeoutMs(base64Content.length),
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to create Git blob (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isGitBlobSha1(res.body.sha)) {
			throw new GitHubProviderError('api-error', 'GitHub blob creation did not return a valid SHA-1.');
		}
		const actualSha = asGitBlobSha1(res.body.sha);
		if (actualSha !== expectedBlobSha) {
			throw new GitHubProviderError(
				'api-error',
				`GitHub blob SHA mismatch: expected ${expectedBlobSha}, received ${actualSha}.`,
			);
		}
		return actualSha;
	}

	private async createGitTree(
		slug: ParsedRepoSlug,
		baseTreeSha: string | null,
		entries: readonly {
			readonly path: string;
			readonly mode: '100644';
			readonly type: 'blob';
			readonly sha: GitBlobSha1 | null;
		}[],
		token: string,
	): Promise<string> {
		if (baseTreeSha === null && entries.some((entry) => entry.sha === null)) {
			throw new GitHubProviderError(
				'validation-error',
				'Cannot create a Git tree with delete entries (sha: null) without a baseTreeSha.',
			);
		}
		const body = baseTreeSha !== null
			? { base_tree: baseTreeSha, tree: entries }
			: { tree: entries };
		const res = await this.requestJson(
			'POST',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/trees`,
			token,
			body,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to create Git tree (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isGitCommitSha1(res.body.sha)) {
			throw new GitHubProviderError('api-error', 'GitHub tree creation did not return a valid tree SHA-1.');
		}
		return asGitCommitSha1(res.body.sha);
	}

	private async createGitCommit(
		slug: ParsedRepoSlug,
		messageText: string,
		treeSha: string,
		parents: readonly GitCommitSha1[],
		token: string,
	): Promise<GitCommitSha1> {
		const res = await this.requestJson(
			'POST',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/commits`,
			token,
			{
				message: messageText,
				tree: treeSha,
				parents,
			},
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to create Git commit (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isGitCommitSha1(res.body.sha)) {
			throw new GitHubProviderError('api-error', 'GitHub commit creation did not return a valid commit SHA.');
		}
		return asGitCommitSha1(res.body.sha);
	}

	private async patchGitRefWithOutcome(
		slug: ParsedRepoSlug,
		branch: string,
		commitSha: GitCommitSha1,
		token: string,
	): Promise<{ readonly kind: 'ok' } | { readonly kind: 'conflict'; readonly reason: string } | { readonly kind: 'uncertain'; readonly reason: string }> {
		try {
			const res = await this.requestJson(
				'PATCH',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/refs/heads/${encodePathSegments(branch)}`,
				token,
				{
					sha: commitSha,
					force: false,
				},
			);
			if (res.status >= 200 && res.status < 300) {
				return { kind: 'ok' };
			}
			const message = extractApiMessage(res.body, `Failed to update ref "${branch}" (HTTP ${res.status}).`);
			if (res.status === 409 || res.status === 422) {
				return { kind: 'conflict', reason: message };
			}
			return { kind: 'uncertain', reason: message };
		} catch (error: unknown) {
			return { kind: 'uncertain', reason: toProviderError(error).message };
		}
	}

	private async createGitRefWithOutcome(
		slug: ParsedRepoSlug,
		fullRef: string,
		commitSha: GitCommitSha1,
		token: string,
	): Promise<{ readonly kind: 'ok' } | { readonly kind: 'conflict'; readonly reason: string } | { readonly kind: 'uncertain'; readonly reason: string }> {
		try {
			const res = await this.requestJson(
				'POST',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/refs`,
				token,
				{
					ref: fullRef,
					sha: commitSha,
				},
			);
			if (res.status >= 200 && res.status < 300) {
				return { kind: 'ok' };
			}
			const message = extractApiMessage(res.body, `Failed to create ref "${fullRef}" (HTTP ${res.status}).`);
			if (res.status === 409 || res.status === 422) {
				return { kind: 'conflict', reason: message };
			}
			return { kind: 'uncertain', reason: message };
		} catch (error: unknown) {
			return { kind: 'uncertain', reason: toProviderError(error).message };
		}
	}

	private async buildPublishConflict(
		slug: ParsedRepoSlug,
		branch: string,
		remotePath: PosixRelativePath,
		fallbackCommitSha: GitCommitSha1,
		fallbackBlobSha: GitBlobSha1,
		token: string,
		reason: string,
	): Promise<PublishExecutionResult> {
		try {
			const latestCommit = (await this.getBranchHeadSha(slug, branch, token)) ?? fallbackCommitSha;
			const latestFile = await this.getRemoteFileAtRef(slug, remotePath, latestCommit, token);
			return {
				status: 'conflict',
				reason,
				remoteCommitSha: latestCommit,
				remoteBlobSha: latestFile?.blobSha ?? fallbackBlobSha,
			};
		} catch {
			return {
				status: 'conflict',
				reason,
				remoteCommitSha: fallbackCommitSha,
				remoteBlobSha: fallbackBlobSha,
			};
		}
	}

	private async createPullRequest(
		slug: ParsedRepoSlug,
		input: { readonly title: string; readonly head: string; readonly base: string; readonly body: string },
		token: string,
	): Promise<{ readonly prNumber: number; readonly prUrl: string | null }> {
		const res = await this.requestJson(
			'POST',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/pulls`,
			token,
			input,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to open pull request (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || typeof res.body.number !== 'number' || !Number.isSafeInteger(res.body.number)) {
			throw new GitHubProviderError('api-error', 'GitHub pull request creation did not return a valid PR number.');
		}
		const prUrl = typeof res.body.html_url === 'string' && isSafeHttpsUrl(res.body.html_url, 'github.com')
			? res.body.html_url
			: `https://github.com/${slug.owner}/${slug.repo}/pull/${res.body.number}`;
		return {
			prNumber: res.body.number,
			prUrl,
		};
	}
}
