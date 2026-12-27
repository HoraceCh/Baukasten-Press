import {
	asContentSha256,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	isContentSha256,
	isGitBlobSha1,
	isGitCommitSha1,
	isIsoUtcTimestamp,
	isPosixRelativePath,
	type ContentSha256,
	type GitBlobSha1,
	type GitCommitSha1,
	type IsoUtcTimestamp,
	type PosixRelativePath,
} from '../domain/v422-types';
import {
	isValidBeaconRelativePath,
	isValidGitHubEnvironment,
	isValidReleaseId,
	isValidSiteBase,
	resolveBeaconUrl,
	resolveVerificationTarget,
	validateEnvironmentUrl,
	validateSiteOriginUrl,
	type BeaconRelativePath,
	type LiveVerificationResult,
} from './deployment-verification';
import type { AstroSiteProfileV1 } from './site-profile';
import {
	hasControlCharacter,
	hasUnsafeKeysDeep,
	isPlainRecord,
	isValidGitBranchName,
	isValidGitHubRepoSlug,
	isValidProfileId,
	safeRepoTargetPath,
} from './v422-security';

export const MAX_HISTORY_ENTRIES = 20 as const;

export type PublicationHistoryKind =
	| 'committed-direct'
	| 'pr-opened'
	| 'pr-updated'
	| 'pr-merged'
	| 'pr-closed'
	| 'verified-live'
	| 'reconciled-not-landed'
	| 'manual-relink';

export type PublicationHistorySource =
	| 'publish'
	| 'sync-check'
	| 'auto-reconcile'
	| 'manual-bind'
	| 'manual-not-landed'
	| 'manual-relink'
	| 'live-verify';

export type OldPathDisposition = 'keep-old' | 'delete-old';

export interface PendingMigrationV2 {
	readonly targetRemotePath: PosixRelativePath;
	readonly oldPathDisposition: OldPathDisposition;
	readonly expectedOldRemoteBlobSha: GitBlobSha1 | null;
}

export interface PublicationHistoryEntryV2 {
	readonly entryId: string;
	readonly kind: PublicationHistoryKind;
	readonly source: PublicationHistorySource;
	readonly recordedAt: IsoUtcTimestamp;
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly remotePath: PosixRelativePath;
	readonly commitSha: GitCommitSha1 | null;
	readonly blobSha: GitBlobSha1 | null;
	readonly snapshotHash: ContentSha256 | null;
	readonly prNumber: number | null;
	readonly prBranch: string | null;
	readonly intentId: string | null;
	readonly releaseId?: string;
	readonly environment?: string;
	readonly treeShaVerified?: boolean;
	readonly postMergeDrift?: boolean;
	readonly submittedMismatch?: boolean;
	readonly migratedFromRemotePath?: PosixRelativePath;
	readonly oldPathDisposition?: OldPathDisposition;
	readonly oldPathDeleted?: boolean;
}

export interface VerifiedLiveEvidenceV2 {
	readonly commitSha: GitCommitSha1;
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly remotePath: PosixRelativePath;
	readonly environment: string;
	readonly siteOriginUrl: string;
	readonly siteBase: string;
	readonly beaconRelativePath: BeaconRelativePath;
	readonly environmentUrl: string;
	readonly beaconUrl: string;
	readonly beaconSchemaVersion: 1;
	readonly verifiedAt: IsoUtcTimestamp;
	readonly treeShaVerified: boolean;
	readonly deploymentId?: number;
	readonly observedTreeSha?: GitCommitSha1;
	readonly observedReleaseId?: string;
	readonly observedBuiltAt?: IsoUtcTimestamp;
}

export interface PendingPublishIntentV1 {
	readonly intentId: string;
	readonly publishMode: 'direct' | 'pr';
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly remotePath: PosixRelativePath;
	readonly expectedBlobSha: GitBlobSha1;
	readonly snapshotHash: ContentSha256;
	readonly prBranch: string | null;
	readonly startedAt: IsoUtcTimestamp;
	readonly baseCommitSha?: GitCommitSha1 | null;
	readonly migratedFromRemotePath?: PosixRelativePath;
	readonly oldPathDisposition?: OldPathDisposition;
	readonly expectedOldRemoteBlobSha?: GitBlobSha1 | null;
}

export interface PublicationIndexRecordV1 {
	readonly localPath: PosixRelativePath;
	readonly profileId: string;
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly remotePath: PosixRelativePath;
	readonly lastMergedBlobSha: GitBlobSha1 | null;
	readonly lastSubmittedBlobSha: GitBlobSha1 | null;
	readonly lastCommitSha: GitCommitSha1 | null;
	readonly lastPrNumber: number | null;
	readonly prBranch: string | null;
	readonly prHeadSha: GitCommitSha1 | null;
	readonly updatedAt: IsoUtcTimestamp;
	readonly optionalAnchorId?: string | null;
	readonly pendingPublish?: PendingPublishIntentV1;
}

export interface PublicationIndexRecordV2 extends PublicationIndexRecordV1 {
	readonly lastVerifiedLive: VerifiedLiveEvidenceV2 | null;
	readonly history: readonly PublicationHistoryEntryV2[];
	readonly pendingMigration?: PendingMigrationV2;
}

export interface PublicationIndexFileV1 {
	readonly schemaVersion: 1;
	readonly records: Readonly<Record<string, PublicationIndexRecordV1>>;
}

export interface PublicationIndexFileV2 {
	readonly schemaVersion: 2;
	readonly records: Readonly<Record<string, PublicationIndexRecordV2>>;
}

export type PublicationIndexParseResult =
	| { readonly ok: true; readonly value: PublicationIndexFileV1 }
	| { readonly ok: false; readonly error: string };

export type PublicationIndexV2ParseResult =
	| { readonly ok: true; readonly value: PublicationIndexFileV2 }
	| { readonly ok: false; readonly error: string; readonly unsupportedFutureVersion?: boolean };

export type PublicationIndexLoadParseResult =
	| { readonly ok: true; readonly value: PublicationIndexFileV2; readonly migratedFromV1: boolean }
	| { readonly ok: false; readonly error: string; readonly unsupportedFutureVersion?: boolean };

const STATIC_CONFIG_DIR = `.${'obsidian'}`;

const INDEX_FILE_REQUIRED_KEYS: readonly string[] = ['schemaVersion', 'records'];

const RECORD_REQUIRED_KEYS: readonly string[] = [
	'localPath',
	'profileId',
	'targetRepo',
	'targetBranch',
	'remotePath',
	'lastMergedBlobSha',
	'lastSubmittedBlobSha',
	'lastCommitSha',
	'lastPrNumber',
	'prBranch',
	'prHeadSha',
	'updatedAt',
];

const RECORD_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	...RECORD_REQUIRED_KEYS,
	'optionalAnchorId',
	'pendingPublish',
]);

const RECORD_V2_REQUIRED_KEYS: readonly string[] = [
	...RECORD_REQUIRED_KEYS,
	'lastVerifiedLive',
	'history',
];

const RECORD_V2_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	...RECORD_V2_REQUIRED_KEYS,
	'optionalAnchorId',
	'pendingPublish',
	'pendingMigration',
]);

const HISTORY_ENTRY_REQUIRED_KEYS: readonly string[] = [
	'entryId',
	'kind',
	'source',
	'recordedAt',
	'targetRepo',
	'targetBranch',
	'remotePath',
	'commitSha',
	'blobSha',
	'snapshotHash',
	'prNumber',
	'prBranch',
	'intentId',
];

const HISTORY_ENTRY_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	...HISTORY_ENTRY_REQUIRED_KEYS,
	'releaseId',
	'environment',
	'treeShaVerified',
	'postMergeDrift',
	'submittedMismatch',
	'migratedFromRemotePath',
	'oldPathDisposition',
	'oldPathDeleted',
]);

const VERIFIED_LIVE_REQUIRED_KEYS: readonly string[] = [
	'commitSha',
	'targetRepo',
	'targetBranch',
	'remotePath',
	'environment',
	'siteOriginUrl',
	'siteBase',
	'beaconRelativePath',
	'environmentUrl',
	'beaconUrl',
	'beaconSchemaVersion',
	'verifiedAt',
	'treeShaVerified',
];

const VERIFIED_LIVE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	...VERIFIED_LIVE_REQUIRED_KEYS,
	'deploymentId',
	'observedTreeSha',
	'observedReleaseId',
	'observedBuiltAt',
]);

const VALID_HISTORY_KINDS: ReadonlySet<string> = new Set<PublicationHistoryKind>([
	'committed-direct',
	'pr-opened',
	'pr-updated',
	'pr-merged',
	'pr-closed',
	'verified-live',
	'reconciled-not-landed',
	'manual-relink',
]);

const VALID_HISTORY_SOURCES: ReadonlySet<string> = new Set<PublicationHistorySource>([
	'publish',
	'sync-check',
	'auto-reconcile',
	'manual-bind',
	'manual-not-landed',
	'manual-relink',
	'live-verify',
]);

const UNSAFE_INTENT_ID_PATTERN = /(?:bp_nonce|github_pat_|gh[pousr]_|^https?:|:\/\/)/i;

const PENDING_PUBLISH_KEYS: readonly string[] = [
	'intentId',
	'publishMode',
	'targetRepo',
	'targetBranch',
	'remotePath',
	'expectedBlobSha',
	'snapshotHash',
	'prBranch',
	'startedAt',
];

const PENDING_PUBLISH_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	...PENDING_PUBLISH_KEYS,
	'baseCommitSha',
	'migratedFromRemotePath',
	'oldPathDisposition',
	'expectedOldRemoteBlobSha',
]);

const PENDING_MIGRATION_KEYS: readonly string[] = [
	'targetRemotePath',
	'oldPathDisposition',
	'expectedOldRemoteBlobSha',
];

const PENDING_MIGRATION_ALLOWED_KEYS: ReadonlySet<string> = new Set(PENDING_MIGRATION_KEYS);

function isOldPathDisposition(value: unknown): value is OldPathDisposition {
	return value === 'keep-old' || value === 'delete-old';
}

function isSafeMarkdownRepoPath(value: unknown): value is PosixRelativePath {
	if (typeof value !== 'string' || !safeRepoTargetPath(value)) {
		return false;
	}
	const slashIndex = value.lastIndexOf('/');
	const base = slashIndex === -1 ? value : value.slice(slashIndex + 1);
	const dotIndex = base.lastIndexOf('.');
	return dotIndex > 0 && base.slice(dotIndex).toLowerCase() === '.md';
}

function isNonEmptyOpaqueText(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.trim() === value && !hasControlCharacter(value);
}

export function isSafeHistoryIntentId(value: unknown): value is string {
	return isValidReleaseId(value) && !UNSAFE_INTENT_ID_PATTERN.test(value);
}

function isSafePositiveInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function hasAllRequiredAndOnlyAllowedKeys(
	record: Record<string, unknown>,
	requiredKeys: readonly string[],
	allowedKeys: ReadonlySet<string>,
): boolean {
	const actualKeys = Object.keys(record);
	if (!requiredKeys.every((key) => Object.prototype.hasOwnProperty.call(record, key))) {
		return false;
	}
	return actualKeys.every((key) => allowedKeys.has(key));
}

function isUnsupportedFutureSchemaVersion(raw: Record<string, unknown>): boolean {
	return typeof raw.schemaVersion === 'number' && Number.isInteger(raw.schemaVersion) && raw.schemaVersion > 2;
}

function parsePendingPublishIntentV1(raw: unknown): { readonly ok: true; readonly value: PendingPublishIntentV1 } | { readonly ok: false; readonly error: string } {
	if (!isPlainRecord(raw)) {
		return { ok: false, error: 'pendingPublish must be a plain object.' };
	}
	if (!hasAllRequiredAndOnlyAllowedKeys(raw, PENDING_PUBLISH_KEYS, PENDING_PUBLISH_ALLOWED_KEYS)) {
		return { ok: false, error: 'pendingPublish has missing or unexpected fields.' };
	}
	if (!isNonEmptyOpaqueText(raw.intentId)) {
		return { ok: false, error: 'pendingPublish.intentId must be a non-empty trimmed string.' };
	}
	if (raw.publishMode !== 'direct' && raw.publishMode !== 'pr') {
		return { ok: false, error: 'pendingPublish.publishMode must be direct or pr.' };
	}
	if (!isValidGitHubRepoSlug(raw.targetRepo)) {
		return { ok: false, error: 'pendingPublish.targetRepo is invalid.' };
	}
	if (!isValidGitBranchName(raw.targetBranch)) {
		return { ok: false, error: 'pendingPublish.targetBranch is invalid.' };
	}
	if (typeof raw.remotePath !== 'string' || !safeRepoTargetPath(raw.remotePath)) {
		return { ok: false, error: 'pendingPublish.remotePath is invalid or targets a protected path.' };
	}
	if (!isGitBlobSha1(raw.expectedBlobSha)) {
		return { ok: false, error: 'pendingPublish.expectedBlobSha must be a 40-char lowercase hex SHA-1.' };
	}
	if (!isContentSha256(raw.snapshotHash)) {
		return { ok: false, error: 'pendingPublish.snapshotHash must be a 64-char lowercase hex SHA-256.' };
	}
	if (raw.prBranch !== null && !isValidGitBranchName(raw.prBranch)) {
		return { ok: false, error: 'pendingPublish.prBranch must be null or a valid Git branch name.' };
	}
	if (!isIsoUtcTimestamp(raw.startedAt)) {
		return { ok: false, error: 'pendingPublish.startedAt must be a strict UTC ISO timestamp.' };
	}

	let hasBaseCommitSha = false;
	let baseCommitSha: GitCommitSha1 | null = null;
	if (Object.prototype.hasOwnProperty.call(raw, 'baseCommitSha') && raw.baseCommitSha !== undefined) {
		if (raw.baseCommitSha === null) {
			hasBaseCommitSha = true;
			baseCommitSha = null;
		} else if (isGitCommitSha1(raw.baseCommitSha)) {
			hasBaseCommitSha = true;
			baseCommitSha = asGitCommitSha1(raw.baseCommitSha);
		} else {
			return { ok: false, error: 'pendingPublish.baseCommitSha must be null or a 40-char lowercase hex SHA-1.' };
		}
	}

	const hasMigratedFrom = Object.prototype.hasOwnProperty.call(raw, 'migratedFromRemotePath')
		&& raw.migratedFromRemotePath !== undefined;
	const hasDisposition = Object.prototype.hasOwnProperty.call(raw, 'oldPathDisposition')
		&& raw.oldPathDisposition !== undefined;
	const hasExpectedOldSha = Object.prototype.hasOwnProperty.call(raw, 'expectedOldRemoteBlobSha')
		&& raw.expectedOldRemoteBlobSha !== undefined;

	let migratedFromRemotePath: PosixRelativePath | undefined;
	let oldPathDisposition: OldPathDisposition | undefined;
	let expectedOldRemoteBlobSha: GitBlobSha1 | null | undefined;

	if (!hasMigratedFrom) {
		if (hasDisposition || hasExpectedOldSha) {
			return { ok: false, error: 'pendingPublish migration disposition/SHA require migratedFromRemotePath.' };
		}
	} else {
		if (!hasDisposition) {
			return { ok: false, error: 'pendingPublish.migratedFromRemotePath requires oldPathDisposition.' };
		}
		if (!isSafeMarkdownRepoPath(raw.migratedFromRemotePath)) {
			return { ok: false, error: 'pendingPublish.migratedFromRemotePath must be a safe Markdown repository path.' };
		}
		if (raw.migratedFromRemotePath.normalize('NFC').toLowerCase() === raw.remotePath.normalize('NFC').toLowerCase()) {
			return { ok: false, error: 'pendingPublish.migratedFromRemotePath must differ case-insensitively from remotePath.' };
		}
		if (!isOldPathDisposition(raw.oldPathDisposition)) {
			return { ok: false, error: 'pendingPublish.oldPathDisposition must be keep-old or delete-old.' };
		}
		migratedFromRemotePath = asPosixRelativePath(raw.migratedFromRemotePath);
		oldPathDisposition = raw.oldPathDisposition;
		if (oldPathDisposition === 'delete-old') {
			if (!hasExpectedOldSha || !isGitBlobSha1(raw.expectedOldRemoteBlobSha)) {
				return { ok: false, error: 'pendingPublish.expectedOldRemoteBlobSha must be a valid SHA-1 when oldPathDisposition is delete-old.' };
			}
			expectedOldRemoteBlobSha = asGitBlobSha1(raw.expectedOldRemoteBlobSha);
		} else if (hasExpectedOldSha) {
			if (raw.expectedOldRemoteBlobSha !== null) {
				return { ok: false, error: 'pendingPublish.expectedOldRemoteBlobSha must be null or omitted when oldPathDisposition is keep-old.' };
			}
			expectedOldRemoteBlobSha = null;
		}
	}

	return {
		ok: true,
		value: {
			intentId: raw.intentId,
			publishMode: raw.publishMode,
			targetRepo: raw.targetRepo,
			targetBranch: raw.targetBranch,
			remotePath: asPosixRelativePath(raw.remotePath),
			expectedBlobSha: asGitBlobSha1(raw.expectedBlobSha),
			snapshotHash: asContentSha256(raw.snapshotHash),
			prBranch: raw.prBranch,
			startedAt: asIsoUtcTimestamp(raw.startedAt),
			...(hasBaseCommitSha ? { baseCommitSha } : {}),
			...(migratedFromRemotePath !== undefined ? { migratedFromRemotePath } : {}),
			...(oldPathDisposition !== undefined ? { oldPathDisposition } : {}),
			...(expectedOldRemoteBlobSha !== undefined ? { expectedOldRemoteBlobSha } : {}),
		},
	};
}

export function indexRecordKey(localPath: PosixRelativePath, profileId: string): string {
	if (!isPosixRelativePath(localPath)) {
		throw new TypeError('indexRecordKey requires a valid PosixRelativePath');
	}
	if (!isValidProfileId(profileId)) {
		throw new TypeError('indexRecordKey requires a valid profileId');
	}
	return `${localPath}::${profileId}`;
}

export function createEmptyPublicationIndexFileV1(): PublicationIndexFileV1 {
	return {
		schemaVersion: 1,
		records: {},
	};
}

export function createEmptyPublicationIndexFile(): PublicationIndexFileV2 {
	return {
		schemaVersion: 2,
		records: {},
	};
}

export function migrateV1ToV2(v1: PublicationIndexFileV1): PublicationIndexFileV2 {
	const records: Record<string, PublicationIndexRecordV2> = {};
	for (const [key, record] of Object.entries(v1.records)) {
		records[key] = {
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
			lastVerifiedLive: null,
			history: [],
		};
	}
	return {
		schemaVersion: 2,
		records,
	};
}

function parseBaseRecordFields(
	recordKey: string,
	rawEntry: Record<string, unknown>,
): { readonly ok: true; readonly value: PublicationIndexRecordV1 } | { readonly ok: false; readonly error: string } {
	if (
		!isPosixRelativePath(rawEntry.localPath)
		|| rawEntry.localPath.split('/').some((segment) => segment.toLowerCase() === STATIC_CONFIG_DIR)
	) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid localPath.` };
	}
	if (!isValidProfileId(rawEntry.profileId)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid profileId.` };
	}

	const localPath = asPosixRelativePath(rawEntry.localPath);
	const expectedKey = indexRecordKey(localPath, rawEntry.profileId);
	if (recordKey !== expectedKey) {
		return { ok: false, error: `Publication index record key "${recordKey}" does not match canonical key.` };
	}
	if (!isValidGitHubRepoSlug(rawEntry.targetRepo)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid targetRepo.` };
	}
	if (!isValidGitBranchName(rawEntry.targetBranch)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid targetBranch.` };
	}
	if (typeof rawEntry.remotePath !== 'string' || !safeRepoTargetPath(rawEntry.remotePath)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid or protected remotePath.` };
	}
	if (rawEntry.lastMergedBlobSha !== null && !isGitBlobSha1(rawEntry.lastMergedBlobSha)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid lastMergedBlobSha.` };
	}
	if (rawEntry.lastSubmittedBlobSha !== null && !isGitBlobSha1(rawEntry.lastSubmittedBlobSha)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid lastSubmittedBlobSha.` };
	}
	if (rawEntry.lastCommitSha !== null && !isGitCommitSha1(rawEntry.lastCommitSha)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid lastCommitSha.` };
	}
	if (rawEntry.lastPrNumber !== null && !isSafePositiveInteger(rawEntry.lastPrNumber)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid lastPrNumber.` };
	}
	if (rawEntry.prBranch !== null && !isValidGitBranchName(rawEntry.prBranch)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid prBranch.` };
	}
	if (rawEntry.prHeadSha !== null && !isGitCommitSha1(rawEntry.prHeadSha)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid prHeadSha.` };
	}
	if (!isIsoUtcTimestamp(rawEntry.updatedAt)) {
		return { ok: false, error: `Publication index record "${recordKey}" has invalid updatedAt timestamp.` };
	}

	let hasOptionalAnchorId = false;
	let optionalAnchorId: string | null = null;
	if (Object.prototype.hasOwnProperty.call(rawEntry, 'optionalAnchorId') && rawEntry.optionalAnchorId !== undefined) {
		if (rawEntry.optionalAnchorId === null) {
			hasOptionalAnchorId = true;
			optionalAnchorId = null;
		} else if (isNonEmptyOpaqueText(rawEntry.optionalAnchorId)) {
			hasOptionalAnchorId = true;
			optionalAnchorId = rawEntry.optionalAnchorId;
		} else {
			return { ok: false, error: `Publication index record "${recordKey}" has invalid optionalAnchorId.` };
		}
	}

	let pendingPublish: PendingPublishIntentV1 | undefined;
	if (Object.prototype.hasOwnProperty.call(rawEntry, 'pendingPublish') && rawEntry.pendingPublish !== undefined) {
		const parsedPending = parsePendingPublishIntentV1(rawEntry.pendingPublish);
		if (!parsedPending.ok) {
			return { ok: false, error: `Publication index record "${recordKey}": ${parsedPending.error}` };
		}
		pendingPublish = parsedPending.value;
	}

	return {
		ok: true,
		value: {
			localPath,
			profileId: rawEntry.profileId,
			targetRepo: rawEntry.targetRepo,
			targetBranch: rawEntry.targetBranch,
			remotePath: asPosixRelativePath(rawEntry.remotePath),
			lastMergedBlobSha: rawEntry.lastMergedBlobSha === null ? null : asGitBlobSha1(rawEntry.lastMergedBlobSha),
			lastSubmittedBlobSha: rawEntry.lastSubmittedBlobSha === null ? null : asGitBlobSha1(rawEntry.lastSubmittedBlobSha),
			lastCommitSha: rawEntry.lastCommitSha === null ? null : asGitCommitSha1(rawEntry.lastCommitSha),
			lastPrNumber: rawEntry.lastPrNumber,
			prBranch: rawEntry.prBranch,
			prHeadSha: rawEntry.prHeadSha === null ? null : asGitCommitSha1(rawEntry.prHeadSha),
			updatedAt: asIsoUtcTimestamp(rawEntry.updatedAt),
			...(hasOptionalAnchorId ? { optionalAnchorId } : {}),
			...(pendingPublish !== undefined ? { pendingPublish } : {}),
		},
	};
}

export function parseVerifiedLiveEvidenceV2(
	raw: unknown,
): { readonly ok: true; readonly value: VerifiedLiveEvidenceV2 } | { readonly ok: false; readonly error: string } {
	if (hasUnsafeKeysDeep(raw) || !isPlainRecord(raw)) {
		return { ok: false, error: 'lastVerifiedLive must be a plain object without unsafe keys.' };
	}
	if (!hasAllRequiredAndOnlyAllowedKeys(raw, VERIFIED_LIVE_REQUIRED_KEYS, VERIFIED_LIVE_ALLOWED_KEYS)) {
		return { ok: false, error: 'lastVerifiedLive has missing or unexpected fields.' };
	}
	if (!isGitCommitSha1(raw.commitSha)) {
		return { ok: false, error: 'lastVerifiedLive.commitSha must be a 40-char lowercase hex SHA-1.' };
	}
	if (!isValidGitHubRepoSlug(raw.targetRepo)) {
		return { ok: false, error: 'lastVerifiedLive.targetRepo is invalid.' };
	}
	if (!isValidGitBranchName(raw.targetBranch)) {
		return { ok: false, error: 'lastVerifiedLive.targetBranch is invalid.' };
	}
	if (typeof raw.remotePath !== 'string' || !safeRepoTargetPath(raw.remotePath)) {
		return { ok: false, error: 'lastVerifiedLive.remotePath is invalid or targets a protected path.' };
	}
	if (!isValidGitHubEnvironment(raw.environment)) {
		return { ok: false, error: 'lastVerifiedLive.environment is invalid.' };
	}
	const originCheck = validateSiteOriginUrl(raw.siteOriginUrl);
	if (!originCheck.ok) {
		return { ok: false, error: `lastVerifiedLive.siteOriginUrl is invalid: ${originCheck.error}` };
	}
	if (!isValidSiteBase(raw.siteBase)) {
		return { ok: false, error: 'lastVerifiedLive.siteBase is invalid.' };
	}
	if (!isValidBeaconRelativePath(raw.beaconRelativePath)) {
		return { ok: false, error: 'lastVerifiedLive.beaconRelativePath is invalid.' };
	}
	const envUrlCheck = validateEnvironmentUrl(raw.environmentUrl, originCheck.origin, raw.siteBase);
	if (!envUrlCheck.ok) {
		return { ok: false, error: `lastVerifiedLive.environmentUrl is invalid: ${envUrlCheck.error}` };
	}
	const expectedBeaconUrl = resolveBeaconUrl(originCheck.origin, raw.siteBase, raw.beaconRelativePath);
	if (raw.beaconUrl !== expectedBeaconUrl) {
		return { ok: false, error: 'lastVerifiedLive.beaconUrl does not match canonical resolved beacon URL.' };
	}
	if (raw.beaconSchemaVersion !== 1) {
		return { ok: false, error: 'lastVerifiedLive.beaconSchemaVersion must be 1.' };
	}
	if (!isIsoUtcTimestamp(raw.verifiedAt)) {
		return { ok: false, error: 'lastVerifiedLive.verifiedAt must be a strict UTC ISO timestamp.' };
	}
	if (typeof raw.treeShaVerified !== 'boolean') {
		return { ok: false, error: 'lastVerifiedLive.treeShaVerified must be a boolean.' };
	}

	let deploymentId: number | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'deploymentId')) {
		if (!isSafePositiveInteger(raw.deploymentId)) {
			return { ok: false, error: 'lastVerifiedLive.deploymentId must be a safe positive integer.' };
		}
		deploymentId = raw.deploymentId;
	}

	let observedTreeSha: GitCommitSha1 | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'observedTreeSha')) {
		if (!isGitCommitSha1(raw.observedTreeSha)) {
			return { ok: false, error: 'lastVerifiedLive.observedTreeSha must be a 40-char lowercase hex SHA-1.' };
		}
		observedTreeSha = asGitCommitSha1(raw.observedTreeSha);
	}
	if ((observedTreeSha !== undefined) !== raw.treeShaVerified) {
		return { ok: false, error: 'lastVerifiedLive.observedTreeSha presence must match treeShaVerified.' };
	}

	let observedReleaseId: string | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'observedReleaseId')) {
		if (!isValidReleaseId(raw.observedReleaseId)) {
			return { ok: false, error: 'lastVerifiedLive.observedReleaseId is invalid.' };
		}
		observedReleaseId = raw.observedReleaseId;
	}

	let observedBuiltAt: IsoUtcTimestamp | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'observedBuiltAt')) {
		if (!isIsoUtcTimestamp(raw.observedBuiltAt)) {
			return { ok: false, error: 'lastVerifiedLive.observedBuiltAt must be a strict UTC ISO timestamp.' };
		}
		observedBuiltAt = asIsoUtcTimestamp(raw.observedBuiltAt);
	}

	return {
		ok: true,
		value: {
			commitSha: asGitCommitSha1(raw.commitSha),
			targetRepo: raw.targetRepo,
			targetBranch: raw.targetBranch,
			remotePath: asPosixRelativePath(raw.remotePath),
			environment: raw.environment,
			siteOriginUrl: originCheck.origin,
			siteBase: raw.siteBase,
			beaconRelativePath: raw.beaconRelativePath,
			environmentUrl: envUrlCheck.url,
			beaconUrl: expectedBeaconUrl,
			beaconSchemaVersion: 1,
			verifiedAt: asIsoUtcTimestamp(raw.verifiedAt),
			treeShaVerified: raw.treeShaVerified,
			...(deploymentId !== undefined ? { deploymentId } : {}),
			...(observedTreeSha !== undefined ? { observedTreeSha } : {}),
			...(observedReleaseId !== undefined ? { observedReleaseId } : {}),
			...(observedBuiltAt !== undefined ? { observedBuiltAt } : {}),
		},
	};
}

export function parsePublicationHistoryEntryV2(
	raw: unknown,
): { readonly ok: true; readonly value: PublicationHistoryEntryV2 } | { readonly ok: false; readonly error: string } {
	if (hasUnsafeKeysDeep(raw) || !isPlainRecord(raw)) {
		return { ok: false, error: 'History entry must be a plain object without unsafe keys.' };
	}
	if (!hasAllRequiredAndOnlyAllowedKeys(raw, HISTORY_ENTRY_REQUIRED_KEYS, HISTORY_ENTRY_ALLOWED_KEYS)) {
		return { ok: false, error: 'History entry has missing or unexpected fields.' };
	}
	if (!isValidReleaseId(raw.entryId)) {
		return { ok: false, error: 'History entry entryId is invalid.' };
	}
	if (typeof raw.kind !== 'string' || !VALID_HISTORY_KINDS.has(raw.kind)) {
		return { ok: false, error: 'History entry kind is invalid.' };
	}
	if (typeof raw.source !== 'string' || !VALID_HISTORY_SOURCES.has(raw.source)) {
		return { ok: false, error: 'History entry source is invalid.' };
	}
	if (!isIsoUtcTimestamp(raw.recordedAt)) {
		return { ok: false, error: 'History entry recordedAt must be a strict UTC ISO timestamp.' };
	}
	if (!isValidGitHubRepoSlug(raw.targetRepo)) {
		return { ok: false, error: 'History entry targetRepo is invalid.' };
	}
	if (!isValidGitBranchName(raw.targetBranch)) {
		return { ok: false, error: 'History entry targetBranch is invalid.' };
	}
	if (typeof raw.remotePath !== 'string' || !safeRepoTargetPath(raw.remotePath)) {
		return { ok: false, error: 'History entry remotePath is invalid or targets a protected path.' };
	}
	if (raw.commitSha !== null && !isGitCommitSha1(raw.commitSha)) {
		return { ok: false, error: 'History entry commitSha must be null or a 40-char lowercase hex SHA-1.' };
	}
	if (raw.blobSha !== null && !isGitBlobSha1(raw.blobSha)) {
		return { ok: false, error: 'History entry blobSha must be null or a 40-char lowercase hex SHA-1.' };
	}
	if (raw.snapshotHash !== null && !isContentSha256(raw.snapshotHash)) {
		return { ok: false, error: 'History entry snapshotHash must be null or a 64-char lowercase hex SHA-256.' };
	}
	if (raw.prNumber !== null && !isSafePositiveInteger(raw.prNumber)) {
		return { ok: false, error: 'History entry prNumber must be null or a safe positive integer.' };
	}
	if (raw.prBranch !== null && !isValidGitBranchName(raw.prBranch)) {
		return { ok: false, error: 'History entry prBranch must be null or a valid Git branch name.' };
	}
	if (raw.intentId !== null && !isSafeHistoryIntentId(raw.intentId)) {
		return { ok: false, error: 'History entry intentId is invalid.' };
	}

	const kind = raw.kind as PublicationHistoryKind;
	const source = raw.source as PublicationHistorySource;

	let releaseId: string | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'releaseId')) {
		if (kind !== 'verified-live' || !isValidReleaseId(raw.releaseId)) {
			return { ok: false, error: 'History entry releaseId is only valid on verified-live entries.' };
		}
		releaseId = raw.releaseId;
	}

	let environment: string | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'environment')) {
		if (kind !== 'verified-live' || !isValidGitHubEnvironment(raw.environment)) {
			return { ok: false, error: 'History entry environment is only valid on verified-live entries.' };
		}
		environment = raw.environment;
	}

	let treeShaVerified: boolean | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'treeShaVerified')) {
		if (kind !== 'verified-live' || typeof raw.treeShaVerified !== 'boolean') {
			return { ok: false, error: 'History entry treeShaVerified is only valid on verified-live entries.' };
		}
		treeShaVerified = raw.treeShaVerified;
	}

	let postMergeDrift: boolean | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'postMergeDrift')) {
		if (kind !== 'pr-merged' || typeof raw.postMergeDrift !== 'boolean') {
			return { ok: false, error: 'History entry postMergeDrift is only valid on pr-merged entries.' };
		}
		postMergeDrift = raw.postMergeDrift;
	}

	let submittedMismatch: boolean | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'submittedMismatch')) {
		if (kind !== 'pr-merged' || typeof raw.submittedMismatch !== 'boolean') {
			return { ok: false, error: 'History entry submittedMismatch is only valid on pr-merged entries.' };
		}
		submittedMismatch = raw.submittedMismatch;
	}

	const hasMigratedFrom = Object.prototype.hasOwnProperty.call(raw, 'migratedFromRemotePath')
		&& raw.migratedFromRemotePath !== undefined;
	const hasDisposition = Object.prototype.hasOwnProperty.call(raw, 'oldPathDisposition')
		&& raw.oldPathDisposition !== undefined;
	const hasOldPathDeleted = Object.prototype.hasOwnProperty.call(raw, 'oldPathDeleted')
		&& raw.oldPathDeleted !== undefined;

	let migratedFromRemotePath: PosixRelativePath | undefined;
	let oldPathDisposition: OldPathDisposition | undefined;
	let oldPathDeleted: boolean | undefined;

	if (hasMigratedFrom || hasDisposition || hasOldPathDeleted) {
		if (kind === 'verified-live' || kind === 'manual-relink') {
			return { ok: false, error: `History entry migration fields are forbidden on ${kind} entries.` };
		}
		if (!hasMigratedFrom || !hasDisposition) {
			return { ok: false, error: 'History entry migratedFromRemotePath and oldPathDisposition must appear together.' };
		}
		if (!isSafeMarkdownRepoPath(raw.migratedFromRemotePath)) {
			return { ok: false, error: 'History entry migratedFromRemotePath must be a safe Markdown repository path.' };
		}
		if (raw.migratedFromRemotePath.normalize('NFC').toLowerCase() === raw.remotePath.normalize('NFC').toLowerCase()) {
			return { ok: false, error: 'History entry migratedFromRemotePath must differ case-insensitively from remotePath.' };
		}
		if (!isOldPathDisposition(raw.oldPathDisposition)) {
			return { ok: false, error: 'History entry oldPathDisposition must be keep-old or delete-old.' };
		}
		migratedFromRemotePath = asPosixRelativePath(raw.migratedFromRemotePath);
		oldPathDisposition = raw.oldPathDisposition;
		if (hasOldPathDeleted) {
			if (typeof raw.oldPathDeleted !== 'boolean') {
				return { ok: false, error: 'History entry oldPathDeleted must be a boolean.' };
			}
			if (oldPathDisposition === 'keep-old' && raw.oldPathDeleted === true) {
				return { ok: false, error: 'History entry oldPathDeleted cannot be true when oldPathDisposition is keep-old.' };
			}
			if (raw.oldPathDeleted === true && kind !== 'committed-direct' && kind !== 'pr-merged') {
				return { ok: false, error: `History entry oldPathDeleted cannot be true on ${kind} entries.` };
			}
			oldPathDeleted = raw.oldPathDeleted;
		}
	}

	const commitSha = raw.commitSha === null ? null : asGitCommitSha1(raw.commitSha);
	const blobSha = raw.blobSha === null ? null : asGitBlobSha1(raw.blobSha);
	const snapshotHash = raw.snapshotHash === null ? null : asContentSha256(raw.snapshotHash);
	const prNumber = raw.prNumber;
	const prBranch = raw.prBranch;
	const intentId = raw.intentId;

	switch (kind) {
		case 'verified-live':
			if (
				source !== 'live-verify'
				|| commitSha === null
				|| environment === undefined
				|| treeShaVerified === undefined
				|| prNumber !== null
				|| prBranch !== null
			) {
				return { ok: false, error: 'verified-live history entry failed cross-field invariants.' };
			}
			break;
		case 'committed-direct':
			if (commitSha === null || blobSha === null || prNumber !== null || prBranch !== null) {
				return { ok: false, error: 'committed-direct history entry failed cross-field invariants.' };
			}
			break;
		case 'pr-opened':
		case 'pr-updated':
			if (prNumber === null || prBranch === null || commitSha === null) {
				return { ok: false, error: `${kind} history entry failed cross-field invariants.` };
			}
			break;
		case 'pr-merged':
			if (prNumber === null || commitSha === null || blobSha === null) {
				return { ok: false, error: 'pr-merged history entry failed cross-field invariants.' };
			}
			break;
		case 'pr-closed':
			if (prNumber === null || blobSha !== null) {
				return { ok: false, error: 'pr-closed history entry failed cross-field invariants.' };
			}
			break;
		case 'reconciled-not-landed':
			if (
				(source !== 'auto-reconcile' && source !== 'manual-not-landed')
				|| commitSha !== null
				|| blobSha !== null
				|| intentId === null
			) {
				return { ok: false, error: 'reconciled-not-landed history entry failed cross-field invariants.' };
			}
			break;
		case 'manual-relink':
			if (source !== 'manual-relink' || prNumber !== null || prBranch !== null || intentId !== null) {
				return { ok: false, error: 'manual-relink history entry failed cross-field invariants.' };
			}
			break;
	}

	return {
		ok: true,
		value: {
			entryId: raw.entryId,
			kind,
			source,
			recordedAt: asIsoUtcTimestamp(raw.recordedAt),
			targetRepo: raw.targetRepo,
			targetBranch: raw.targetBranch,
			remotePath: asPosixRelativePath(raw.remotePath),
			commitSha,
			blobSha,
			snapshotHash,
			prNumber,
			prBranch,
			intentId,
			...(releaseId !== undefined ? { releaseId } : {}),
			...(environment !== undefined ? { environment } : {}),
			...(treeShaVerified !== undefined ? { treeShaVerified } : {}),
			...(postMergeDrift !== undefined ? { postMergeDrift } : {}),
			...(submittedMismatch !== undefined ? { submittedMismatch } : {}),
			...(migratedFromRemotePath !== undefined ? { migratedFromRemotePath } : {}),
			...(oldPathDisposition !== undefined ? { oldPathDisposition } : {}),
			...(oldPathDeleted !== undefined ? { oldPathDeleted } : {}),
		},
	};
}

export function parsePublicationIndexFileV1(raw: unknown): PublicationIndexParseResult {
	if (hasUnsafeKeysDeep(raw)) {
		return { ok: false, error: 'Publication index contains unsafe keys or non-plain objects.' };
	}
	if (!isPlainRecord(raw)) {
		return { ok: false, error: 'Publication index root must be a plain object.' };
	}
	const rootKeys = Object.keys(raw);
	if (
		rootKeys.length !== INDEX_FILE_REQUIRED_KEYS.length
		|| !INDEX_FILE_REQUIRED_KEYS.every((key) => Object.prototype.hasOwnProperty.call(raw, key))
	) {
		return { ok: false, error: 'Publication index root must contain exact schemaVersion and records fields.' };
	}
	if (raw.schemaVersion !== 1) {
		return { ok: false, error: 'Publication index schemaVersion must be 1.' };
	}
	if (!isPlainRecord(raw.records)) {
		return { ok: false, error: 'Publication index records must be a plain map.' };
	}

	const parsedRecords: Record<string, PublicationIndexRecordV1> = {};

	for (const [recordKey, rawEntry] of Object.entries(raw.records)) {
		if (!isPlainRecord(rawEntry) || !hasAllRequiredAndOnlyAllowedKeys(rawEntry, RECORD_REQUIRED_KEYS, RECORD_ALLOWED_KEYS)) {
			return { ok: false, error: `Publication index record "${recordKey}" has invalid shape or unexpected fields.` };
		}
		const baseResult = parseBaseRecordFields(recordKey, rawEntry);
		if (!baseResult.ok) {
			return baseResult;
		}
		parsedRecords[recordKey] = baseResult.value;
	}

	return {
		ok: true,
		value: {
			schemaVersion: 1,
			records: parsedRecords,
		},
	};
}

export function parsePublicationIndexFileV2(raw: unknown): PublicationIndexV2ParseResult {
	if (hasUnsafeKeysDeep(raw)) {
		return { ok: false, error: 'Publication index contains unsafe keys or non-plain objects.' };
	}
	if (!isPlainRecord(raw)) {
		return { ok: false, error: 'Publication index root must be a plain object.' };
	}
	if (isUnsupportedFutureSchemaVersion(raw)) {
		return {
			ok: false,
			error: `Unsupported future publication index schemaVersion ${String(raw.schemaVersion)}.`,
			unsupportedFutureVersion: true,
		};
	}
	const rootKeys = Object.keys(raw);
	if (
		rootKeys.length !== INDEX_FILE_REQUIRED_KEYS.length
		|| !INDEX_FILE_REQUIRED_KEYS.every((key) => Object.prototype.hasOwnProperty.call(raw, key))
	) {
		return { ok: false, error: 'Publication index root must contain exact schemaVersion and records fields.' };
	}
	if (raw.schemaVersion !== 2) {
		return { ok: false, error: 'Publication index schemaVersion must be 2.' };
	}
	if (!isPlainRecord(raw.records)) {
		return { ok: false, error: 'Publication index records must be a plain map.' };
	}

	const parsedRecords: Record<string, PublicationIndexRecordV2> = {};

	for (const [recordKey, rawEntry] of Object.entries(raw.records)) {
		if (!isPlainRecord(rawEntry) || !hasAllRequiredAndOnlyAllowedKeys(rawEntry, RECORD_V2_REQUIRED_KEYS, RECORD_V2_ALLOWED_KEYS)) {
			return { ok: false, error: `Publication index record "${recordKey}" has invalid shape or unexpected fields.` };
		}
		const baseResult = parseBaseRecordFields(recordKey, rawEntry);
		if (!baseResult.ok) {
			return baseResult;
		}

		let lastVerifiedLive: VerifiedLiveEvidenceV2 | null = null;
		if (rawEntry.lastVerifiedLive !== null) {
			const parsedLive = parseVerifiedLiveEvidenceV2(rawEntry.lastVerifiedLive);
			if (!parsedLive.ok) {
				return { ok: false, error: `Publication index record "${recordKey}": ${parsedLive.error}` };
			}
			lastVerifiedLive = parsedLive.value;
		}

		if (!Array.isArray(rawEntry.history)) {
			return { ok: false, error: `Publication index record "${recordKey}" history must be an array.` };
		}
		if (rawEntry.history.length > MAX_HISTORY_ENTRIES) {
			return { ok: false, error: `Publication index record "${recordKey}" history exceeds ${MAX_HISTORY_ENTRIES} entries.` };
		}

		const seenEntryIds = new Set<string>();
		const parsedHistory: PublicationHistoryEntryV2[] = [];
		for (const rawHistoryEntry of rawEntry.history) {
			const parsedEntry = parsePublicationHistoryEntryV2(rawHistoryEntry);
			if (!parsedEntry.ok) {
				return { ok: false, error: `Publication index record "${recordKey}": ${parsedEntry.error}` };
			}
			if (seenEntryIds.has(parsedEntry.value.entryId)) {
				return { ok: false, error: `Publication index record "${recordKey}" contains duplicate history entryId.` };
			}
			seenEntryIds.add(parsedEntry.value.entryId);
			parsedHistory.push(parsedEntry.value);
		}

		let pendingMigration: PendingMigrationV2 | undefined;
		if (Object.prototype.hasOwnProperty.call(rawEntry, 'pendingMigration') && rawEntry.pendingMigration !== undefined) {
			if (baseResult.value.lastPrNumber === null) {
				return { ok: false, error: `Publication index record "${recordKey}" pendingMigration requires an active lastPrNumber.` };
			}
			const rawPm = rawEntry.pendingMigration;
			if (!isPlainRecord(rawPm) || !hasAllRequiredAndOnlyAllowedKeys(rawPm, PENDING_MIGRATION_KEYS, PENDING_MIGRATION_ALLOWED_KEYS)) {
				return { ok: false, error: `Publication index record "${recordKey}" has invalid pendingMigration shape.` };
			}
			if (!isSafeMarkdownRepoPath(rawPm.targetRemotePath)) {
				return { ok: false, error: `Publication index record "${recordKey}" pendingMigration.targetRemotePath must be a safe Markdown path.` };
			}
			if (rawPm.targetRemotePath.normalize('NFC').toLowerCase() === baseResult.value.remotePath.normalize('NFC').toLowerCase()) {
				return { ok: false, error: `Publication index record "${recordKey}" pendingMigration.targetRemotePath must differ case-insensitively from remotePath.` };
			}
			if (!isOldPathDisposition(rawPm.oldPathDisposition)) {
				return { ok: false, error: `Publication index record "${recordKey}" pendingMigration.oldPathDisposition must be keep-old or delete-old.` };
			}
			let expectedOldRemoteBlobSha: GitBlobSha1 | null = null;
			if (rawPm.oldPathDisposition === 'delete-old') {
				if (!isGitBlobSha1(rawPm.expectedOldRemoteBlobSha)) {
					return { ok: false, error: `Publication index record "${recordKey}" pendingMigration.expectedOldRemoteBlobSha must be a valid SHA-1 for delete-old.` };
				}
				expectedOldRemoteBlobSha = asGitBlobSha1(rawPm.expectedOldRemoteBlobSha);
			} else if (rawPm.expectedOldRemoteBlobSha !== null) {
				return { ok: false, error: `Publication index record "${recordKey}" pendingMigration.expectedOldRemoteBlobSha must be null for keep-old.` };
			}
			pendingMigration = {
				targetRemotePath: asPosixRelativePath(rawPm.targetRemotePath),
				oldPathDisposition: rawPm.oldPathDisposition,
				expectedOldRemoteBlobSha,
			};
		}

		parsedRecords[recordKey] = {
			...baseResult.value,
			lastVerifiedLive,
			history: parsedHistory,
			...(pendingMigration !== undefined ? { pendingMigration } : {}),
		};
	}

	return {
		ok: true,
		value: {
			schemaVersion: 2,
			records: parsedRecords,
		},
	};
}

export function parsePublicationIndexFile(raw: unknown): PublicationIndexLoadParseResult {
	if (hasUnsafeKeysDeep(raw)) {
		return { ok: false, error: 'Publication index contains unsafe keys or non-plain objects.' };
	}
	if (!isPlainRecord(raw)) {
		return { ok: false, error: 'Publication index root must be a plain object.' };
	}
	if (isUnsupportedFutureSchemaVersion(raw)) {
		return {
			ok: false,
			error: `Unsupported future publication index schemaVersion ${String(raw.schemaVersion)}.`,
			unsupportedFutureVersion: true,
		};
	}
	const rootKeys = Object.keys(raw);
	if (
		rootKeys.length !== INDEX_FILE_REQUIRED_KEYS.length
		|| !INDEX_FILE_REQUIRED_KEYS.every((key) => Object.prototype.hasOwnProperty.call(raw, key))
	) {
		return { ok: false, error: 'Publication index root must contain exact schemaVersion and records fields.' };
	}
	if (raw.schemaVersion === 1) {
		const parsedV1 = parsePublicationIndexFileV1(raw);
		if (!parsedV1.ok) {
			return parsedV1;
		}
		return {
			ok: true,
			value: migrateV1ToV2(parsedV1.value),
			migratedFromV1: true,
		};
	}
	if (raw.schemaVersion === 2) {
		const parsedV2 = parsePublicationIndexFileV2(raw);
		if (!parsedV2.ok) {
			return parsedV2;
		}
		return {
			ok: true,
			value: parsedV2.value,
			migratedFromV1: false,
		};
	}
	return { ok: false, error: 'Publication index schemaVersion must be 1 or 2.' };
}

export function appendHistoryEntry(
	existing: readonly PublicationHistoryEntryV2[],
	entry: PublicationHistoryEntryV2,
): readonly PublicationHistoryEntryV2[] {
	const parsed = parsePublicationHistoryEntryV2(entry);
	if (!parsed.ok) {
		throw new TypeError(parsed.error);
	}
	if (existing.some((item) => item.entryId === parsed.value.entryId)) {
		throw new TypeError(`Duplicate history entryId "${parsed.value.entryId}".`);
	}
	return [parsed.value, ...existing].slice(0, MAX_HISTORY_ENTRIES);
}

export function isSameVerifiedLiveEvidenceTuple(
	a: VerifiedLiveEvidenceV2,
	b: VerifiedLiveEvidenceV2,
): boolean {
	return (
		a.commitSha === b.commitSha
		&& a.targetRepo === b.targetRepo
		&& a.targetBranch === b.targetBranch
		&& a.remotePath === b.remotePath
		&& a.environment === b.environment
		&& a.siteOriginUrl === b.siteOriginUrl
		&& a.siteBase === b.siteBase
		&& a.beaconRelativePath === b.beaconRelativePath
		&& a.environmentUrl === b.environmentUrl
		&& a.beaconUrl === b.beaconUrl
		&& a.observedReleaseId === b.observedReleaseId
		&& a.observedTreeSha === b.observedTreeSha
		&& a.treeShaVerified === b.treeShaVerified
	);
}

export function toVerifiedLiveEvidence(
	result: LiveVerificationResult,
	record: PublicationIndexRecordV1 | PublicationIndexRecordV2,
	profile: AstroSiteProfileV1,
): VerifiedLiveEvidenceV2 | null {
	const dv = profile.deploymentVerification;
	if (
		result.status !== 'verified-live'
		|| result.reasonCode !== 'VERIFIED'
		|| result.expectedCommitSha === null
		|| result.observedCommitSha !== result.expectedCommitSha
		|| result.environmentUrl === undefined
		|| result.beaconUrl === undefined
		|| result.beaconSchemaVersion !== 1
		|| dv?.enabled !== true
		|| record.profileId !== profile.profileId
		|| record.targetRepo !== profile.targetRepo
		|| record.targetBranch !== profile.targetBranch
		|| result.targetRepo !== record.targetRepo
		|| result.environment !== dv.githubEnvironment
		|| (result.observedTreeSha !== undefined) !== result.treeShaVerified
	) {
		return null;
	}
	const target = resolveVerificationTarget(record);
	if (target.kind !== 'merged-commit' || target.commitSha !== result.expectedCommitSha) {
		return null;
	}
	const originCheck = validateSiteOriginUrl(dv.siteOriginUrl);
	if (!originCheck.ok || !isValidSiteBase(profile.siteBase) || !isValidBeaconRelativePath(dv.beaconRelativePath)) {
		return null;
	}
	const envUrlCheck = validateEnvironmentUrl(result.environmentUrl, originCheck.origin, profile.siteBase);
	if (!envUrlCheck.ok) {
		return null;
	}
	const canonicalBeaconUrl = resolveBeaconUrl(originCheck.origin, profile.siteBase, dv.beaconRelativePath);
	if (result.beaconUrl !== canonicalBeaconUrl) {
		return null;
	}

	const candidate: VerifiedLiveEvidenceV2 = {
		commitSha: result.expectedCommitSha,
		targetRepo: record.targetRepo,
		targetBranch: record.targetBranch,
		remotePath: record.remotePath,
		environment: dv.githubEnvironment,
		siteOriginUrl: originCheck.origin,
		siteBase: profile.siteBase,
		beaconRelativePath: dv.beaconRelativePath,
		environmentUrl: envUrlCheck.url,
		beaconUrl: canonicalBeaconUrl,
		beaconSchemaVersion: 1,
		verifiedAt: result.verifiedAt,
		treeShaVerified: result.treeShaVerified,
		...(result.deploymentId !== undefined ? { deploymentId: result.deploymentId } : {}),
		...(result.observedTreeSha !== undefined ? { observedTreeSha: result.observedTreeSha } : {}),
		...(result.observedReleaseId !== undefined ? { observedReleaseId: result.observedReleaseId } : {}),
		...(result.observedBuiltAt !== undefined ? { observedBuiltAt: result.observedBuiltAt } : {}),
	};

	const parsed = parseVerifiedLiveEvidenceV2(candidate);
	return parsed.ok ? parsed.value : null;
}

export function isVerifiedLiveFresh(
	evidence: VerifiedLiveEvidenceV2 | null,
	record: PublicationIndexRecordV1 | PublicationIndexRecordV2 | null,
	profile: AstroSiteProfileV1 | null,
): boolean {
	if (evidence === null || record === null || profile === null) {
		return false;
	}
	const dv = profile.deploymentVerification;
	if (dv?.enabled !== true) {
		return false;
	}
	const target = resolveVerificationTarget(record);
	if (target.kind !== 'merged-commit' || target.commitSha !== evidence.commitSha) {
		return false;
	}
	return (
		record.profileId === profile.profileId
		&& record.targetRepo === evidence.targetRepo
		&& record.targetBranch === evidence.targetBranch
		&& record.remotePath === evidence.remotePath
		&& profile.targetRepo === evidence.targetRepo
		&& profile.targetBranch === evidence.targetBranch
		&& profile.siteBase === evidence.siteBase
		&& dv.siteOriginUrl === evidence.siteOriginUrl
		&& dv.githubEnvironment === evidence.environment
		&& dv.beaconRelativePath === evidence.beaconRelativePath
	);
}
