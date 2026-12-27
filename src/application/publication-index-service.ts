import { isValidReleaseId } from '../contracts/deployment-verification';
import {
	appendHistoryEntry,
	createEmptyPublicationIndexFile,
	indexRecordKey,
	isSameVerifiedLiveEvidenceTuple,
	parsePublicationIndexFile,
	parsePublicationIndexFileV2,
	parseVerifiedLiveEvidenceV2,
	type PendingPublishIntentV1,
	type PublicationHistoryEntryV2,
	type PublicationIndexFileV2,
	type PublicationIndexLoadParseResult,
	type PublicationIndexRecordV2,
} from '../contracts/publication-index';
import {
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
} from '../contracts/site-profile';
import {
	isValidProfileId,
	safeRepoTargetPath,
	sanitizeErrorSummary,
} from '../contracts/v422-security';
import { posixBasename } from '../domain/astro-paths';
import {
	asIsoUtcTimestamp,
	isGitBlobSha1,
	isPosixRelativePath,
	type GitBlobSha1,
	type IsoUtcTimestamp,
	type PosixRelativePath,
} from '../domain/v422-types';
import type {
	BatchPendingPublishEntry,
	ClockPort,
	LocalPublicationIndexPort,
	PersistVerifiedLiveInput,
	PersistVerifiedLiveResult,
} from './ports';

const EBUSY_RETRY_DELAYS_MS = [100, 300, 800] as const;
const STATIC_CONFIG_DIR = `.${'obsidian'}`;

export interface IndexStoragePort {
	readPrimary(): Promise<string | null>;
	readBackup(): Promise<string | null>;
	writeBackup(content: string): Promise<void>;
	writePrimary(content: string): Promise<void>;
}

export interface PublicationIndexServiceOptions {
	readonly sleep?: (ms: number) => Promise<void>;
	readonly clock?: ClockPort;
	readonly uuidFactory?: () => string;
}

export class IndexCorruptedError extends Error {
	public readonly primaryError: string;
	public readonly backupError: string | null;

	public constructor(primaryError: string, backupError: string | null) {
		const safePrimary = sanitizeErrorSummary(primaryError);
		const safeBackup = backupError === null ? null : sanitizeErrorSummary(backupError);
		super(
			safeBackup === null
				? `Publication index is corrupted (${safePrimary}).`
				: `Publication index primary (${safePrimary}) and backup (${safeBackup}) are corrupted.`,
		);
		this.name = 'IndexCorruptedError';
		this.primaryError = safePrimary;
		this.backupError = safeBackup;
	}
}

function isRetryableBusyError(error: unknown): boolean {
	if (typeof error === 'object' && error !== null && 'code' in error) {
		const code = error.code;
		if (code === 'EBUSY' || code === 'EPERM') {
			return true;
		}
	}
	const summary = sanitizeErrorSummary(error);
	return /\b(?:EBUSY|EPERM)\b/i.test(summary);
}

function parseRawIndexText(rawText: string): PublicationIndexLoadParseResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error: unknown) {
		return { ok: false, error: `Invalid JSON: ${sanitizeErrorSummary(error)}` };
	}
	return parsePublicationIndexFile(parsed);
}

function stripMdExtension(filePath: string): string {
	return filePath.toLowerCase().endsWith('.md') ? filePath.slice(0, -3) : filePath;
}

function computePublishedNoteUrl(
	remotePath: PosixRelativePath,
	contentDir: PosixRelativePath,
	siteBase: string,
): string {
	const prefix = `${contentDir}/`;
	const relative = remotePath.startsWith(prefix)
		? remotePath.slice(prefix.length)
		: posixBasename(remotePath);
	let slugPart = stripMdExtension(relative);
	if (slugPart === 'index') {
		slugPart = '';
	} else if (slugPart.toLowerCase().endsWith('/index')) {
		slugPart = slugPart.slice(0, -'/index'.length);
	}
	const cleanBase = siteBase === '/' ? '' : siteBase.replace(/\/+$/, '');
	if (slugPart.length === 0) {
		return cleanBase === '' ? '/' : `${cleanBase}/`;
	}
	return `${cleanBase}/${slugPart}/`;
}

export class PublicationIndexService implements LocalPublicationIndexPort {
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly clock: ClockPort;
	private readonly uuidFactory: () => string;
	private writeQueue: Promise<void> = Promise.resolve();
	private lockedCorrupted = false;

	public constructor(
		private readonly storage: IndexStoragePort,
		options?: PublicationIndexServiceOptions,
	) {
		this.sleep = options?.sleep ?? (() => Promise.resolve());
		this.clock = options?.clock ?? {
			nowIso: (): IsoUtcTimestamp => asIsoUtcTimestamp(new Date().toISOString()),
			nowMs: (): number => Date.now(),
		};
		this.uuidFactory = options?.uuidFactory ?? (() => crypto.randomUUID());
	}

	public loadWithStatus(): Promise<{
		readonly index: PublicationIndexFileV2;
		readonly recoveredFromBackup: boolean;
		readonly migratedFromV1: boolean;
	}> {
		return this.serial(() => this.loadWithStatusInternal());
	}

	public load(): Promise<PublicationIndexFileV2> {
		return this.serial(async () => (await this.loadWithStatusInternal()).index);
	}

	public getRecord(localPath: PosixRelativePath, profileId: string): Promise<PublicationIndexRecordV2 | null> {
		const key = indexRecordKey(localPath, profileId);
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			return index.records[key] ?? null;
		});
	}

	public upsertRecord(record: PublicationIndexRecordV2): Promise<void> {
		const key = indexRecordKey(record.localPath, record.profileId);
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const nextIndex: PublicationIndexFileV2 = {
				schemaVersion: 2,
				records: {
					...index.records,
					[key]: record,
				},
			};
			await this.persistIndexInternal(nextIndex);
		});
	}

	public setPendingPublish(
		localPath: PosixRelativePath,
		profileId: string,
		baseline: PublicationIndexRecordV2,
		pending: PendingPublishIntentV1,
	): Promise<PublicationIndexRecordV2> {
		const key = indexRecordKey(localPath, profileId);
		if (baseline.localPath !== localPath || baseline.profileId !== profileId) {
			throw new TypeError('Baseline record localPath and profileId must match setPendingPublish target.');
		}
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const existing = index.records[key];
			if (
				existing?.pendingPublish !== undefined
				&& existing.pendingPublish.intentId !== pending.intentId
			) {
				throw new Error(
					`Cannot overwrite unresolved pending publish intent "${existing.pendingPublish.intentId}" for "${localPath}" (${profileId}).`,
				);
			}
			const nextRecord: PublicationIndexRecordV2 = {
				...baseline,
				lastVerifiedLive: existing ? existing.lastVerifiedLive : baseline.lastVerifiedLive,
				history: existing ? existing.history : baseline.history,
				pendingPublish: pending,
			};
			const nextIndex: PublicationIndexFileV2 = {
				schemaVersion: 2,
				records: {
					...index.records,
					[key]: nextRecord,
				},
			};
			await this.persistIndexInternal(nextIndex);
			return nextRecord;
		});
	}

	public clearPendingPublish(localPath: PosixRelativePath, profileId: string): Promise<PublicationIndexRecordV2 | null> {
		const key = indexRecordKey(localPath, profileId);
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const existing = index.records[key];
			if (!existing) {
				return null;
			}
			const { pendingPublish: _removed, ...rest } = existing;
			const nextRecord: PublicationIndexRecordV2 = {
				...rest,
				updatedAt: this.clock.nowIso(),
			};
			const nextIndex: PublicationIndexFileV2 = {
				schemaVersion: 2,
				records: {
					...index.records,
					[key]: nextRecord,
				},
			};
			await this.persistIndexInternal(nextIndex);
			return nextRecord;
		});
	}

	public setBatchPendingPublish(entries: readonly BatchPendingPublishEntry[]): Promise<void> {
		const rawEntries: unknown = entries;
		if (!Array.isArray(rawEntries) || entries.length === 0) {
			return Promise.reject(new TypeError('setBatchPendingPublish requires at least one entry.'));
		}
		const first = entries[0];
		if (!first) {
			return Promise.reject(new TypeError('setBatchPendingPublish requires at least one entry.'));
		}
		const sharedProfileId = first.profileId;
		const sharedIntentId = first.pending.intentId;
		const sharedPublishMode = first.pending.publishMode;
		const sharedTargetRepo = first.pending.targetRepo;
		const sharedTargetBranch = first.pending.targetBranch;
		const sharedPrBranch = first.pending.prBranch;
		const sharedBaseCommitSha = first.pending.baseCommitSha ?? null;
		const sharedStartedAt = first.pending.startedAt;

		const seenKeys = new Set<string>();
		const seenRemoteLower = new Set<string>();

		for (const entry of entries) {
			if (entry.baseRecord.localPath !== entry.localPath || entry.baseRecord.profileId !== entry.profileId) {
				return Promise.reject(new TypeError('Batch baseline record localPath and profileId must match entry target.'));
			}
			if (
				entry.profileId !== sharedProfileId
				|| entry.pending.intentId !== sharedIntentId
				|| entry.pending.publishMode !== sharedPublishMode
				|| entry.pending.targetRepo !== sharedTargetRepo
				|| entry.pending.targetBranch !== sharedTargetBranch
				|| entry.pending.prBranch !== sharedPrBranch
				|| (entry.pending.baseCommitSha ?? null) !== sharedBaseCommitSha
				|| entry.pending.startedAt !== sharedStartedAt
			) {
				return Promise.reject(new TypeError('All entries in setBatchPendingPublish must share identical batch intent metadata.'));
			}
			const key = indexRecordKey(entry.localPath, entry.profileId);
			if (seenKeys.has(key)) {
				return Promise.reject(new TypeError(`Duplicate batch pending entry key "${key}".`));
			}
			seenKeys.add(key);

			const remoteLower = entry.pending.remotePath.normalize('NFC').toLowerCase();
			if (seenRemoteLower.has(remoteLower)) {
				return Promise.reject(new TypeError(`Duplicate or colliding batch pending remotePath "${entry.pending.remotePath}".`));
			}
			seenRemoteLower.add(remoteLower);

			if (entry.pending.migratedFromRemotePath !== undefined) {
				const migratedFromLower = entry.pending.migratedFromRemotePath.normalize('NFC').toLowerCase();
				if (seenRemoteLower.has(migratedFromLower)) {
					return Promise.reject(new TypeError(`Duplicate or colliding batch pending migratedFromRemotePath "${entry.pending.migratedFromRemotePath}".`));
				}
				seenRemoteLower.add(migratedFromLower);
			}
		}

		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const nextRecords: Record<string, PublicationIndexRecordV2> = { ...index.records };

			for (const entry of entries) {
				const key = indexRecordKey(entry.localPath, entry.profileId);
				const existing = index.records[key];
				if (
					existing?.pendingPublish !== undefined
					&& existing.pendingPublish.intentId !== entry.pending.intentId
				) {
					throw new Error(
						`Cannot overwrite unresolved pending publish intent "${existing.pendingPublish.intentId}" for "${entry.localPath}" (${entry.profileId}).`,
					);
				}
				nextRecords[key] = {
					...entry.baseRecord,
					lastVerifiedLive: existing ? existing.lastVerifiedLive : entry.baseRecord.lastVerifiedLive,
					history: existing ? existing.history : entry.baseRecord.history,
					pendingPublish: entry.pending,
				};
			}

			await this.persistIndexInternal({
				schemaVersion: 2,
				records: nextRecords,
			});
		});
	}

	public applyBatchPublishResult(
		expectedIntentId: string,
		nextRecords: readonly PublicationIndexRecordV2[],
	): Promise<void> {
		if (typeof expectedIntentId !== 'string' || expectedIntentId.trim().length === 0) {
			return Promise.reject(new TypeError('applyBatchPublishResult requires a non-empty expectedIntentId.'));
		}
		const rawNextRecords: unknown = nextRecords;
		if (!Array.isArray(rawNextRecords) || nextRecords.length === 0) {
			return Promise.reject(new TypeError('applyBatchPublishResult requires at least one record.'));
		}
		const first = nextRecords[0];
		if (!first) {
			return Promise.reject(new TypeError('applyBatchPublishResult requires at least one record.'));
		}
		const sharedProfileId = first.profileId;
		const seenKeys = new Set<string>();
		const seenRemoteLower = new Set<string>();

		for (const rec of nextRecords) {
			if (rec.profileId !== sharedProfileId) {
				return Promise.reject(new TypeError('All records in applyBatchPublishResult must share the same profileId.'));
			}
			if (rec.pendingPublish !== undefined) {
				return Promise.reject(new TypeError(`Record "${rec.localPath}" still contains pendingPublish.`));
			}
			const key = indexRecordKey(rec.localPath, rec.profileId);
			if (seenKeys.has(key)) {
				return Promise.reject(new TypeError(`Duplicate record key "${key}" in applyBatchPublishResult.`));
			}
			seenKeys.add(key);

			const remoteLower = rec.remotePath.normalize('NFC').toLowerCase();
			if (seenRemoteLower.has(remoteLower)) {
				return Promise.reject(new TypeError(`Duplicate remotePath "${rec.remotePath}" in applyBatchPublishResult.`));
			}
			seenRemoteLower.add(remoteLower);
		}

		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const matchingCount = Object.values(index.records).filter(
				(record) => record.profileId === sharedProfileId && record.pendingPublish?.intentId === expectedIntentId,
			).length;
			if (matchingCount !== nextRecords.length) {
				throw new Error(
					`Batch settlement record count mismatch for intent "${expectedIntentId}": expected ${matchingCount}, received ${nextRecords.length}.`,
				);
			}
			const updatedRecords: Record<string, PublicationIndexRecordV2> = { ...index.records };

			for (const rec of nextRecords) {
				const key = indexRecordKey(rec.localPath, rec.profileId);
				const existing = index.records[key];
				if (!existing || existing.pendingPublish?.intentId !== expectedIntentId) {
					throw new Error(
						`Pending publish intent mismatch for "${rec.localPath}" (${rec.profileId}); expected "${expectedIntentId}".`,
					);
				}
				if (
					existing.pendingPublish.publishMode === 'pr'
					&& rec.lastPrNumber !== null
					&& rec.lastMergedBlobSha !== existing.lastMergedBlobSha
				) {
					throw new Error(
						`Cannot advance lastMergedBlobSha for "${rec.localPath}" while pull request #${rec.lastPrNumber} is open.`,
					);
				}
				if (
					existing.remotePath !== rec.remotePath
					&& rec.lastPrNumber !== null
					&& rec.lastMergedBlobSha === existing.lastMergedBlobSha
				) {
					throw new Error(
						`Cannot advance remotePath for "${rec.localPath}" while pull request #${rec.lastPrNumber} is open.`,
					);
				}
				updatedRecords[key] = rec;
			}

			await this.persistIndexInternal({
				schemaVersion: 2,
				records: updatedRecords,
			});
		});
	}

	public clearBatchPendingPublish(
		expectedIntentId: string,
		targets: readonly { readonly localPath: PosixRelativePath; readonly profileId: string }[],
	): Promise<void> {
		if (typeof expectedIntentId !== 'string' || expectedIntentId.trim().length === 0) {
			return Promise.reject(new TypeError('clearBatchPendingPublish requires a non-empty expectedIntentId.'));
		}
		const rawTargets: unknown = targets;
		if (!Array.isArray(rawTargets) || targets.length === 0) {
			return Promise.reject(new TypeError('clearBatchPendingPublish requires at least one target.'));
		}
		const firstTarget = targets[0];
		if (!firstTarget) {
			return Promise.reject(new TypeError('clearBatchPendingPublish requires at least one target.'));
		}
		const sharedProfileId = firstTarget.profileId;
		const seenKeys = new Set<string>();
		for (const target of targets) {
			if (target.profileId !== sharedProfileId) {
				return Promise.reject(new TypeError('All targets in clearBatchPendingPublish must share the same profileId.'));
			}
			const key = indexRecordKey(target.localPath, target.profileId);
			if (seenKeys.has(key)) {
				return Promise.reject(new TypeError(`Duplicate target key "${key}" in clearBatchPendingPublish.`));
			}
			seenKeys.add(key);
		}

		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const matchingCount = Object.values(index.records).filter(
				(record) => record.profileId === sharedProfileId && record.pendingPublish?.intentId === expectedIntentId,
			).length;
			if (matchingCount !== targets.length) {
				throw new Error(
					`Batch clear record count mismatch for intent "${expectedIntentId}": expected ${matchingCount}, received ${targets.length}.`,
				);
			}
			const updatedRecords: Record<string, PublicationIndexRecordV2> = { ...index.records };
			const nowIso = this.clock.nowIso();

			for (const target of targets) {
				const key = indexRecordKey(target.localPath, target.profileId);
				const existing = index.records[key];
				if (!existing || existing.pendingPublish?.intentId !== expectedIntentId) {
					throw new Error(
						`Pending publish intent mismatch for "${target.localPath}" (${target.profileId}); expected "${expectedIntentId}".`,
					);
				}
				const { pendingPublish: _removed, ...rest } = existing;
				updatedRecords[key] = {
					...rest,
					updatedAt: nowIso,
				};
			}

			await this.persistIndexInternal({
				schemaVersion: 2,
				records: updatedRecords,
			});
		});
	}

	public getRecordsByPendingIntentId(
		intentId: string,
		profileId: string,
	): Promise<readonly PublicationIndexRecordV2[]> {
		if (typeof intentId !== 'string' || intentId.trim().length === 0) {
			return Promise.reject(new TypeError('getRecordsByPendingIntentId requires a non-empty intentId.'));
		}
		if (!isValidProfileId(profileId)) {
			return Promise.reject(new TypeError('getRecordsByPendingIntentId requires a valid profileId.'));
		}
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			return Object.values(index.records)
				.filter((record) => record.profileId === profileId && record.pendingPublish?.intentId === intentId)
				.sort((left, right) => (left.localPath < right.localPath ? -1 : left.localPath > right.localPath ? 1 : 0));
		});
	}

	public rekeyOnRename(oldPath: PosixRelativePath, newPath: PosixRelativePath): Promise<boolean> {
		if (!isPosixRelativePath(oldPath) || !isPosixRelativePath(newPath)) {
			throw new TypeError('rekeyOnRename requires valid PosixRelativePath arguments.');
		}
		if (newPath.split('/').some((segment) => segment.toLowerCase() === STATIC_CONFIG_DIR)) {
			throw new TypeError('rekeyOnRename target path cannot point inside config directory.');
		}
		if (oldPath === newPath) {
			return Promise.resolve(false);
		}
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const nextRecords: Record<string, PublicationIndexRecordV2> = { ...index.records };
			let movedAny = false;

			for (const [oldKey, record] of Object.entries(index.records)) {
				if (record.localPath !== oldPath) {
					continue;
				}
				const newKey = indexRecordKey(newPath, record.profileId);
				if (Object.prototype.hasOwnProperty.call(nextRecords, newKey) && newKey !== oldKey) {
					throw new Error(`Cannot rekey "${oldPath}" to "${newPath}": target record already exists for profile "${record.profileId}".`);
				}
				delete nextRecords[oldKey];
				nextRecords[newKey] = {
					...record,
					localPath: newPath,
				};
				movedAny = true;
			}

			if (!movedAny) {
				return false;
			}

			await this.persistIndexInternal({
				schemaVersion: 2,
				records: nextRecords,
			});
			return true;
		});
	}

	public manualRelink(input: {
		readonly localPath: PosixRelativePath;
		readonly remotePath: PosixRelativePath;
		readonly profile: AstroSiteProfileV1;
		readonly recoveredMergedBlobSha?: GitBlobSha1 | null;
	}): Promise<PublicationIndexRecordV2> {
		if (!isPosixRelativePath(input.localPath)) {
			throw new TypeError('manualRelink requires a valid PosixRelativePath localPath.');
		}
		if (input.localPath.split('/').some((segment) => segment.toLowerCase() === STATIC_CONFIG_DIR)) {
			throw new TypeError('manualRelink localPath cannot point inside config directory.');
		}
		if (!safeRepoTargetPath(input.remotePath)) {
			throw new TypeError('manualRelink requires a safe repository relative remotePath.');
		}
		const parsedProfile = parseAstroSiteProfileV1(input.profile);
		if (!parsedProfile.ok) {
			throw new TypeError(parsedProfile.error);
		}
		if (
			input.recoveredMergedBlobSha !== undefined
			&& input.recoveredMergedBlobSha !== null
			&& !isGitBlobSha1(input.recoveredMergedBlobSha)
		) {
			throw new TypeError('manualRelink recoveredMergedBlobSha must be null or a valid GitBlobSha1.');
		}

		const key = indexRecordKey(input.localPath, parsedProfile.value.profileId);
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const existing = index.records[key];
			if (existing?.pendingPublish !== undefined) {
				throw new Error(
					`Cannot manually relink "${input.localPath}" while pending publish intent "${existing.pendingPublish.intentId}" is unresolved; reconcile it first.`,
				);
			}
			const nextMergedSha = input.recoveredMergedBlobSha !== undefined
				? input.recoveredMergedBlobSha
				: (existing?.lastMergedBlobSha ?? null);
			const nowIso = this.clock.nowIso();
			const existingHistory = existing?.history ?? [];
			const candidateId = this.uuidFactory();
			const entryId = isValidReleaseId(candidateId) && !existingHistory.some((item) => item.entryId === candidateId)
				? candidateId
				: crypto.randomUUID();
			const relinkEntry: PublicationHistoryEntryV2 = {
				entryId,
				kind: 'manual-relink',
				source: 'manual-relink',
				recordedAt: nowIso,
				targetRepo: parsedProfile.value.targetRepo,
				targetBranch: parsedProfile.value.targetBranch,
				remotePath: input.remotePath,
				commitSha: existing?.lastCommitSha ?? null,
				blobSha: nextMergedSha,
				snapshotHash: null,
				prNumber: null,
				prBranch: null,
				intentId: null,
			};

			const nextRecord: PublicationIndexRecordV2 = {
				localPath: input.localPath,
				profileId: parsedProfile.value.profileId,
				targetRepo: parsedProfile.value.targetRepo,
				targetBranch: parsedProfile.value.targetBranch,
				remotePath: input.remotePath,
				lastMergedBlobSha: nextMergedSha,
				lastSubmittedBlobSha: existing?.lastSubmittedBlobSha ?? nextMergedSha,
				lastCommitSha: existing?.lastCommitSha ?? null,
				lastPrNumber: existing?.lastPrNumber ?? null,
				prBranch: existing?.prBranch ?? null,
				prHeadSha: existing?.prHeadSha ?? null,
				updatedAt: nowIso,
				...(existing && Object.prototype.hasOwnProperty.call(existing, 'optionalAnchorId')
					? { optionalAnchorId: existing.optionalAnchorId }
					: {}),
				...(existing?.pendingPublish !== undefined ? { pendingPublish: existing.pendingPublish } : {}),
				lastVerifiedLive: existing?.lastVerifiedLive ?? null,
				history: appendHistoryEntry(existingHistory, relinkEntry),
			};

			await this.persistIndexInternal({
				schemaVersion: 2,
				records: {
					...index.records,
					[key]: nextRecord,
				},
			});
			return nextRecord;
		});
	}

	public persistVerifiedLiveIfCurrent(input: PersistVerifiedLiveInput): Promise<PersistVerifiedLiveResult> {
		const key = indexRecordKey(input.localPath, input.profileId);
		if (!isValidReleaseId(input.historyEntryId)) {
			throw new TypeError('persistVerifiedLiveIfCurrent requires a valid historyEntryId.');
		}
		const parsedEvidence = parseVerifiedLiveEvidenceV2(input.evidence);
		if (!parsedEvidence.ok) {
			throw new TypeError(parsedEvidence.error);
		}
		const evidence = parsedEvidence.value;
		if (
			evidence.commitSha !== input.expectedCommitSha
			|| evidence.targetRepo !== input.expectedTargetRepo
			|| evidence.targetBranch !== input.expectedTargetBranch
			|| evidence.remotePath !== input.expectedRemotePath
		) {
			throw new TypeError('persistVerifiedLiveIfCurrent evidence does not match expected target.');
		}

		return this.serial(async () => {
			if (!input.isStillCurrent()) {
				return { status: 'skipped-stale' };
			}
			const { index } = await this.loadWithStatusInternal();
			const existing = index.records[key];
			if (
				!existing
				|| existing.pendingPublish !== undefined
				|| existing.lastPrNumber !== null
				|| existing.prHeadSha !== null
				|| existing.prBranch !== null
				|| existing.lastCommitSha !== input.expectedCommitSha
				|| existing.targetRepo !== input.expectedTargetRepo
				|| existing.targetBranch !== input.expectedTargetBranch
				|| existing.remotePath !== input.expectedRemotePath
			) {
				return { status: 'skipped-stale' };
			}

			if (
				existing.lastVerifiedLive !== null
				&& isSameVerifiedLiveEvidenceTuple(existing.lastVerifiedLive, evidence)
			) {
				return {
					status: 'persisted',
					record: existing,
					appendedHistory: false,
				};
			}

			if (!input.isStillCurrent()) {
				return { status: 'skipped-stale' };
			}

			const verifiedEntry: PublicationHistoryEntryV2 = {
				entryId: input.historyEntryId,
				kind: 'verified-live',
				source: 'live-verify',
				recordedAt: evidence.verifiedAt,
				targetRepo: evidence.targetRepo,
				targetBranch: evidence.targetBranch,
				remotePath: evidence.remotePath,
				commitSha: evidence.commitSha,
				blobSha: existing.lastMergedBlobSha,
				snapshotHash: null,
				prNumber: null,
				prBranch: null,
				intentId: null,
				...(evidence.observedReleaseId !== undefined ? { releaseId: evidence.observedReleaseId } : {}),
				environment: evidence.environment,
				treeShaVerified: evidence.treeShaVerified,
			};

			const nextRecord: PublicationIndexRecordV2 = {
				...existing,
				lastVerifiedLive: evidence,
				history: appendHistoryEntry(existing.history, verifiedEntry),
			};

			await this.persistIndexInternal({
				schemaVersion: 2,
				records: {
					...index.records,
					[key]: nextRecord,
				},
			});

			return {
				status: 'persisted',
				record: nextRecord,
				appendedHistory: true,
			};
		});
	}

	public buildPublishedSlugMap(profile: AstroSiteProfileV1): Promise<ReadonlyMap<string, string>> {
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const slugMap = new Map<string, string>();
			const stemCandidates = new Map<string, string[]>();
			const contentPrefix = `${profile.contentDir}/`;

			const eligibleRecords = Object.values(index.records).filter(
				(record) => record.profileId === profile.profileId
					&& record.targetRepo === profile.targetRepo
					&& record.targetBranch === profile.targetBranch
					&& record.lastMergedBlobSha !== null
					&& record.remotePath.startsWith(contentPrefix),
			);

			for (const record of eligibleRecords) {
				const url = computePublishedNoteUrl(record.remotePath, profile.contentDir, profile.siteBase);
				const localWithoutExt = stripMdExtension(record.localPath);
				slugMap.set(record.localPath, url);
				slugMap.set(localWithoutExt, url);

				const stem = stripMdExtension(posixBasename(record.localPath));
				const stemLower = stem.toLowerCase();
				const existingUrls = stemCandidates.get(stemLower);
				if (existingUrls) {
					existingUrls.push(stem);
				} else {
					stemCandidates.set(stemLower, [stem]);
				}
			}

			for (const record of eligibleRecords) {
				const stem = stripMdExtension(posixBasename(record.localPath));
				const matches = stemCandidates.get(stem.toLowerCase());
				if (matches && matches.length === 1 && !slugMap.has(stem)) {
					slugMap.set(stem, computePublishedNoteUrl(record.remotePath, profile.contentDir, profile.siteBase));
				}
			}

			return slugMap;
		});
	}

	public hasRecordsForProfile(profileId: string): Promise<boolean> {
		if (!isValidProfileId(profileId)) {
			return Promise.reject(new TypeError('hasRecordsForProfile requires a valid profileId.'));
		}
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			return Object.values(index.records).some((record) => record.profileId === profileId);
		});
	}

	public getPendingPathsForProfile(profileId: string): Promise<readonly PosixRelativePath[]> {
		if (!isValidProfileId(profileId)) {
			return Promise.reject(new TypeError('getPendingPathsForProfile requires a valid profileId.'));
		}
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			return Object.values(index.records)
				.filter((record) => record.profileId === profileId && record.pendingPublish !== undefined)
				.map((record) => record.localPath);
		});
	}

	public hasOpenPrForProfile(profileId: string): Promise<boolean> {
		if (!isValidProfileId(profileId)) {
			return Promise.reject(new TypeError('hasOpenPrForProfile requires a valid profileId.'));
		}
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			return Object.values(index.records).some(
				(record) => record.profileId === profileId
					&& (record.lastPrNumber !== null || record.pendingPublish !== undefined),
			);
		});
	}

	private serial<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.writeQueue.then(operation, operation);
		this.writeQueue = run.then(() => undefined, () => undefined);
		return run;
	}

	private async withEbusyRetry<T>(operation: () => Promise<T>): Promise<T> {
		let attempt = 0;
		for (;;) {
			try {
				return await operation();
			} catch (error: unknown) {
				const delayMs = EBUSY_RETRY_DELAYS_MS[attempt];
				if (delayMs === undefined || !isRetryableBusyError(error)) {
					throw error;
				}
				attempt += 1;
				await this.sleep(delayMs);
			}
		}
	}

	private async loadWithStatusInternal(): Promise<{
		readonly index: PublicationIndexFileV2;
		readonly recoveredFromBackup: boolean;
		readonly migratedFromV1: boolean;
	}> {
		const primaryRaw = await this.withEbusyRetry(() => this.storage.readPrimary());
		if (primaryRaw !== null) {
			const parsedPrimary = parseRawIndexText(primaryRaw);
			if (parsedPrimary.ok) {
				this.lockedCorrupted = false;
				return {
					index: parsedPrimary.value,
					recoveredFromBackup: false,
					migratedFromV1: parsedPrimary.migratedFromV1,
				};
			}

			if (parsedPrimary.unsupportedFutureVersion === true) {
				this.lockedCorrupted = true;
				throw new IndexCorruptedError(parsedPrimary.error, null);
			}

			const backupRaw = await this.withEbusyRetry(() => this.storage.readBackup());
			if (backupRaw === null) {
				this.lockedCorrupted = true;
				throw new IndexCorruptedError(parsedPrimary.error, 'Backup publication index does not exist.');
			}
			const parsedBackup = parseRawIndexText(backupRaw);
			if (parsedBackup.ok) {
				this.lockedCorrupted = false;
				return {
					index: parsedBackup.value,
					recoveredFromBackup: true,
					migratedFromV1: parsedBackup.migratedFromV1,
				};
			}

			this.lockedCorrupted = true;
			throw new IndexCorruptedError(parsedPrimary.error, parsedBackup.error);
		}

		const backupRaw = await this.withEbusyRetry(() => this.storage.readBackup());
		if (backupRaw === null) {
			this.lockedCorrupted = false;
			return {
				index: createEmptyPublicationIndexFile(),
				recoveredFromBackup: false,
				migratedFromV1: false,
			};
		}

		const parsedBackup = parseRawIndexText(backupRaw);
		if (parsedBackup.ok) {
			this.lockedCorrupted = false;
			return {
				index: parsedBackup.value,
				recoveredFromBackup: true,
				migratedFromV1: parsedBackup.migratedFromV1,
			};
		}

		this.lockedCorrupted = true;
		throw new IndexCorruptedError('Primary publication index is missing.', parsedBackup.error);
	}

	private async persistIndexInternal(nextIndex: PublicationIndexFileV2): Promise<void> {
		if (this.lockedCorrupted) {
			throw new IndexCorruptedError('Publication index writes are locked due to index corruption.', null);
		}

		const validated = parsePublicationIndexFileV2(nextIndex);
		if (!validated.ok) {
			throw new TypeError(validated.error);
		}

		const serialized = JSON.stringify(validated.value, null, 2);
		const currentPrimary = await this.withEbusyRetry(() => this.storage.readPrimary());
		if (currentPrimary !== null && parseRawIndexText(currentPrimary).ok) {
			await this.withEbusyRetry(() => this.storage.writeBackup(currentPrimary));
		}

		await this.withEbusyRetry(() => this.storage.writePrimary(serialized));
	}
}
