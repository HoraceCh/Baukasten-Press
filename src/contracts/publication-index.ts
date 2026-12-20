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
	hasControlCharacter,
	hasUnsafeKeysDeep,
	isPlainRecord,
	isValidGitBranchName,
	isValidGitHubRepoSlug,
	isValidProfileId,
	safeRepoTargetPath,
} from './v422-security';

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

export interface PublicationIndexFileV1 {
	readonly schemaVersion: 1;
	readonly records: Readonly<Record<string, PublicationIndexRecordV1>>;
}

export type PublicationIndexParseResult =
	| { readonly ok: true; readonly value: PublicationIndexFileV1 }
	| { readonly ok: false; readonly error: string };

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
]);

function isNonEmptyOpaqueText(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.trim() === value && !hasControlCharacter(value);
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

export function createEmptyPublicationIndexFile(): PublicationIndexFileV1 {
	return {
		schemaVersion: 1,
		records: {},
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
		if (
			rawEntry.lastPrNumber !== null
			&& (typeof rawEntry.lastPrNumber !== 'number' || !Number.isSafeInteger(rawEntry.lastPrNumber) || rawEntry.lastPrNumber < 1)
		) {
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

		const nextRecord: PublicationIndexRecordV1 = {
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
		};

		parsedRecords[expectedKey] = nextRecord;
	}

	return {
		ok: true,
		value: {
			schemaVersion: 1,
			records: parsedRecords,
		},
	};
}
