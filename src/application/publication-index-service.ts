import {
	createEmptyPublicationIndexFile,
	indexRecordKey,
	parsePublicationIndexFileV1,
	type PendingPublishIntentV1,
	type PublicationIndexFileV1,
	type PublicationIndexParseResult,
	type PublicationIndexRecordV1,
} from '../contracts/publication-index';
import {
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
} from '../contracts/site-profile';
import {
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
import type { ClockPort, LocalPublicationIndexPort } from './ports';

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

function parseRawIndexText(rawText: string): PublicationIndexParseResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error: unknown) {
		return { ok: false, error: `Invalid JSON: ${sanitizeErrorSummary(error)}` };
	}
	return parsePublicationIndexFileV1(parsed);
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
	}

	public loadWithStatus(): Promise<{ readonly index: PublicationIndexFileV1; readonly recoveredFromBackup: boolean }> {
		return this.serial(() => this.loadWithStatusInternal());
	}

	public load(): Promise<PublicationIndexFileV1> {
		return this.serial(async () => (await this.loadWithStatusInternal()).index);
	}

	public getRecord(localPath: PosixRelativePath, profileId: string): Promise<PublicationIndexRecordV1 | null> {
		const key = indexRecordKey(localPath, profileId);
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			return index.records[key] ?? null;
		});
	}

	public upsertRecord(record: PublicationIndexRecordV1): Promise<void> {
		const key = indexRecordKey(record.localPath, record.profileId);
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const nextIndex: PublicationIndexFileV1 = {
				schemaVersion: 1,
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
		baseline: PublicationIndexRecordV1,
		pending: PendingPublishIntentV1,
	): Promise<PublicationIndexRecordV1> {
		const key = indexRecordKey(localPath, profileId);
		if (baseline.localPath !== localPath || baseline.profileId !== profileId) {
			throw new TypeError('Baseline record localPath and profileId must match setPendingPublish target.');
		}
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const nextRecord: PublicationIndexRecordV1 = {
				...baseline,
				pendingPublish: pending,
			};
			const nextIndex: PublicationIndexFileV1 = {
				schemaVersion: 1,
				records: {
					...index.records,
					[key]: nextRecord,
				},
			};
			await this.persistIndexInternal(nextIndex);
			return nextRecord;
		});
	}

	public clearPendingPublish(localPath: PosixRelativePath, profileId: string): Promise<PublicationIndexRecordV1 | null> {
		const key = indexRecordKey(localPath, profileId);
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const existing = index.records[key];
			if (!existing) {
				return null;
			}
			const { pendingPublish: _removed, ...rest } = existing;
			const nextRecord: PublicationIndexRecordV1 = {
				...rest,
				updatedAt: this.clock.nowIso(),
			};
			const nextIndex: PublicationIndexFileV1 = {
				schemaVersion: 1,
				records: {
					...index.records,
					[key]: nextRecord,
				},
			};
			await this.persistIndexInternal(nextIndex);
			return nextRecord;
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
			const nextRecords: Record<string, PublicationIndexRecordV1> = { ...index.records };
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
				schemaVersion: 1,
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
	}): Promise<PublicationIndexRecordV1> {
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
			const nextMergedSha = input.recoveredMergedBlobSha !== undefined
				? input.recoveredMergedBlobSha
				: (existing?.lastMergedBlobSha ?? null);

			const nextRecord: PublicationIndexRecordV1 = {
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
				updatedAt: this.clock.nowIso(),
				...(existing && Object.prototype.hasOwnProperty.call(existing, 'optionalAnchorId')
					? { optionalAnchorId: existing.optionalAnchorId }
					: {}),
				...(existing?.pendingPublish !== undefined ? { pendingPublish: existing.pendingPublish } : {}),
			};

			await this.persistIndexInternal({
				schemaVersion: 1,
				records: {
					...index.records,
					[key]: nextRecord,
				},
			});
			return nextRecord;
		});
	}

	public buildPublishedSlugMap(profile: AstroSiteProfileV1): Promise<ReadonlyMap<string, string>> {
		return this.serial(async () => {
			const { index } = await this.loadWithStatusInternal();
			const slugMap = new Map<string, string>();
			const stemCandidates = new Map<string, string[]>();

			for (const record of Object.values(index.records)) {
				if (record.profileId !== profile.profileId || record.targetRepo !== profile.targetRepo) {
					continue;
				}
				if (record.lastMergedBlobSha === null && record.lastCommitSha === null) {
					continue;
				}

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

			for (const record of Object.values(index.records)) {
				if (record.profileId !== profile.profileId || record.targetRepo !== profile.targetRepo) {
					continue;
				}
				if (record.lastMergedBlobSha === null && record.lastCommitSha === null) {
					continue;
				}
				const stem = stripMdExtension(posixBasename(record.localPath));
				const matches = stemCandidates.get(stem.toLowerCase());
				if (matches && matches.length === 1 && !slugMap.has(stem)) {
					slugMap.set(stem, computePublishedNoteUrl(record.remotePath, profile.contentDir, profile.siteBase));
				}
			}

			return slugMap;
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
		readonly index: PublicationIndexFileV1;
		readonly recoveredFromBackup: boolean;
	}> {
		const primaryRaw = await this.withEbusyRetry(() => this.storage.readPrimary());
		if (primaryRaw !== null) {
			const parsedPrimary = parseRawIndexText(primaryRaw);
			if (parsedPrimary.ok) {
				this.lockedCorrupted = false;
				return {
					index: parsedPrimary.value,
					recoveredFromBackup: false,
				};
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
			};
		}

		const parsedBackup = parseRawIndexText(backupRaw);
		if (parsedBackup.ok) {
			this.lockedCorrupted = false;
			return {
				index: parsedBackup.value,
				recoveredFromBackup: true,
			};
		}

		this.lockedCorrupted = true;
		throw new IndexCorruptedError('Primary publication index is missing.', parsedBackup.error);
	}

	private async persistIndexInternal(nextIndex: PublicationIndexFileV1): Promise<void> {
		if (this.lockedCorrupted) {
			throw new IndexCorruptedError('Publication index writes are locked due to index corruption.', null);
		}

		const validated = parsePublicationIndexFileV1(nextIndex);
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
