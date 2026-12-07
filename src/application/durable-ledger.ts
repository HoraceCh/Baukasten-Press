import { canonicalJson } from '../contracts/integration-contracts';
import {
	assertValidPublicationDomainGraph,
	isSha256Hash,
	sha256,
	type CorrelationId,
	type EntityId,
	type IsoUtcTimestamp,
	type PublicationDomainGraph,
	type Sha256Hash,
	type SourceNoteRef,
} from '../domain/publication-contract';
import {
	PUBLICATION_STAGES,
	transitionPublication,
	type PublicationStage,
	type PublicationWorkflowState,
	type TransitionInput,
} from '../domain/publication-state-machine';

export const LEDGER_SCHEMA_VERSION = 1 as const;
export const LEDGER_ROTATION_BYTES = 524_288;
export const LEDGER_ROTATION_ENTRIES = 1_000;
export const LEDGER_MAX_FILE_BYTES = 4_194_304;
export const LEDGER_GENESIS_PREV_HASH = 'GENESIS' as const;

/** Lowercase 64-hex SHA-256 digest of the preceding record, or `LEDGER_GENESIS_PREV_HASH` (`'GENESIS'`) for `deviceSeq === 1`. */
export type LedgerPrevEntryHash = Sha256Hash;

const DEFAULT_ROOT_PREFIX = 'baukasten-press-state';
const OBSIDIAN_CONFIG_DIR = `.${'obsidian'}`;
const DEVICE_ACTOR_PATTERN = /^[a-zA-Z0-9._-]+$/;
const SEGMENT_FILE_PATTERN = /^segment-(\d+)\.jsonl$/;
const utf8Encoder = new TextEncoder();

export interface LedgerStoragePort {
	readText(relativePath: string): Promise<string | null>;
	appendLine(relativePath: string, line: string): Promise<void>;
	listFiles(directoryPath: string): Promise<readonly string[]>;
}

export interface LedgerSeedPayload {
	readonly createdAt: IsoUtcTimestamp;
	readonly source: SourceNoteRef;
}

export interface DurableLedgerRecord {
	readonly schemaVersion: typeof LEDGER_SCHEMA_VERSION;
	readonly entryId: string;
	readonly deviceActorId: string;
	readonly deviceSeq: number;
	readonly occurredAt: IsoUtcTimestamp;
	readonly itemId: EntityId;
	readonly correlationId: CorrelationId;
	readonly kind: 'item_seeded' | 'transition_applied';
	readonly seed?: LedgerSeedPayload;
	readonly transition?: TransitionInput;
	readonly expectedStageAfter: PublicationStage;
	readonly expectedVersionAfter: number;
	readonly prevEntryHash: LedgerPrevEntryHash;
	readonly entryHash: Sha256Hash;
}

export interface LedgerAnomaly {
	readonly kind: 'truncated_tail' | 'hash_chain_broken' | 'replay_failed';
	readonly filePath: string;
	readonly lineNumber: number;
	readonly summary: string;
}

export interface LedgerItemRecord {
	readonly createdAt: IsoUtcTimestamp;
	readonly source: SourceNoteRef;
	readonly workflow: PublicationWorkflowState;
}

export interface OpenDurableLedgerOptions {
	readonly storage: LedgerStoragePort;
	readonly deviceActorId: string;
	readonly rootPrefix?: string;
	readonly rotationBytes?: number;
	readonly rotationEntries?: number;
	readonly maxFileBytes?: number;
}

export interface AppendSeedInput {
	readonly entryId: string;
	readonly occurredAt: IsoUtcTimestamp;
	readonly createdAt: IsoUtcTimestamp;
	readonly source: SourceNoteRef;
}

export interface AppendTransitionInput {
	readonly entryId: string;
	readonly transition: TransitionInput;
}

interface ParsedSegmentFile {
	readonly segmentNumber: number;
	readonly fileName: string;
	readonly filePath: string;
}

type DurableLedgerRecordBody = Omit<DurableLedgerRecord, 'entryHash'>;

const isNonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isValidUtc = (value: unknown): value is IsoUtcTimestamp => {
	if (typeof value !== 'string') return false;
	const parsed = new Date(value);
	return !Number.isNaN(parsed.valueOf()) && parsed.toISOString() === value;
};
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const utf8ByteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

function assertPositiveInt(value: number, label: string): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(`${label} must be a positive safe integer`);
	}
	return value;
}

function validateDeviceActorId(deviceActorId: string): string {
	if (
		typeof deviceActorId !== 'string'
		|| deviceActorId.length === 0
		|| !DEVICE_ACTOR_PATTERN.test(deviceActorId)
		|| deviceActorId.startsWith('.')
		|| deviceActorId.includes('..')
	) {
		throw new Error('deviceActorId must be a safe non-empty identifier without leading dot or ..');
	}
	return deviceActorId;
}

function validateRootPrefix(rootPrefix: string): string {
	if (rootPrefix === '') return '';
	if (
		typeof rootPrefix !== 'string'
		|| rootPrefix.startsWith('/')
		|| rootPrefix.endsWith('/')
		|| /^[A-Za-z]:[\\/]/.test(rootPrefix)
		|| rootPrefix.includes('\\')
	) {
		throw new Error('rootPrefix must be empty or a safe relative directory path');
	}
	const parts = rootPrefix.split('/');
	for (const part of parts) {
		if (
			part === ''
			|| part === '.'
			|| part === '..'
			|| part.trim() !== part
			|| part.toLowerCase() === OBSIDIAN_CONFIG_DIR
		) {
			throw new Error('rootPrefix contains an unsafe path segment');
		}
	}
	return rootPrefix;
}

function stripUndefinedJson<T>(value: T): T {
	if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) throw new TypeError('ledger JSON rejects non-finite numbers');
		return value;
	}
	if (Array.isArray(value)) {
		return (value as readonly unknown[]).map((item: unknown): unknown => {
			if (item === undefined) throw new TypeError('ledger JSON arrays cannot contain undefined');
			return stripUndefinedJson(item);
		}) as unknown as T;
	}
	if (!isPlainObject(value)) throw new TypeError('ledger JSON accepts only plain objects');
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(value)) {
		if (key === '__proto__') throw new TypeError('ledger JSON rejects unsafe __proto__ keys');
		const entry = value[key];
		if (entry !== undefined) {
			out[key] = stripUndefinedJson(entry);
		}
	}
	return out as T;
}

function hasUnsafeKeysDeep(value: unknown): boolean {
	if (value === null || typeof value !== 'object') return false;
	if (Array.isArray(value)) return value.some((item) => hasUnsafeKeysDeep(item));
	if (!isPlainObject(value)) return true;
	for (const key of Object.keys(value)) {
		if (key === '__proto__' || hasUnsafeKeysDeep(value[key])) return true;
	}
	return false;
}

function segmentFileName(segmentNumber: number): string {
	return `segment-${String(segmentNumber).padStart(6, '0')}.jsonl`;
}

function parseSortedSegmentFiles(eventsDir: string, entries: readonly string[]): ParsedSegmentFile[] {
	const segments: ParsedSegmentFile[] = [];
	const seenNumbers = new Set<number>();
	const prefix = `${eventsDir}/`;
	for (const entry of entries) {
		if (typeof entry !== 'string' || entry.includes('\\') || entry.includes('..')) continue;
		let fileName: string;
		if (entry.startsWith(prefix)) {
			fileName = entry.slice(prefix.length);
		} else if (!entry.includes('/')) {
			fileName = entry;
		} else {
			continue;
		}
		const match = SEGMENT_FILE_PATTERN.exec(fileName);
		const digits = match?.[1];
		if (!digits) continue;
		const segmentNumber = Number.parseInt(digits, 10);
		if (!Number.isSafeInteger(segmentNumber) || segmentNumber < 1) continue;
		if (seenNumbers.has(segmentNumber)) {
			throw new Error(`Duplicate ledger segment number detected: ${segmentNumber}`);
		}
		seenNumbers.add(segmentNumber);
		segments.push({
			segmentNumber,
			fileName,
			filePath: `${eventsDir}/${fileName}`,
		});
	}
	segments.sort((left, right) => left.segmentNumber - right.segmentNumber || left.fileName.localeCompare(right.fileName));
	return segments;
}

function initialWorkflow(source: SourceNoteRef): PublicationWorkflowState {
	return {
		item: {
			id: source.publicationItemId,
			correlationId: source.correlationId,
			version: 1,
			stage: 'pending',
			currentDraftId: null,
			updatedAt: source.capturedAt,
		},
		budgets: { repairs: 0, regenerations: 0 },
		nextRecovery: null,
		activeOperation: null,
		sourceBaseline: {
			id: source.id,
			path: source.sourcePath,
			contentHash: source.contentHash,
		},
		currentValidation: null,
		approval: null,
		confirmation: null,
		processingAttempts: [],
		drafts: [],
		reviewDecisions: [],
		publishAttempts: [],
		publishedRecords: [],
		sourceRevisionSignals: [],
		audit: [],
		receipts: {},
	};
}

function graphFor(entries: readonly LedgerItemRecord[]): PublicationDomainGraph {
	return {
		sourceNoteRefs: entries.map((entry) => entry.source),
		publicationItems: entries.map((entry) => ({
			...entry.workflow.item,
			sourceNoteRefId: entry.source.id,
			createdAt: entry.createdAt,
		})),
		processingAttempts: entries.flatMap((entry) => entry.workflow.processingAttempts),
		publicDrafts: entries.flatMap((entry) => entry.workflow.drafts),
		reviewDecisions: entries.flatMap((entry) => entry.workflow.reviewDecisions),
		publishAttempts: entries.flatMap((entry) => entry.workflow.publishAttempts),
		publishedRecords: entries.flatMap((entry) => entry.workflow.publishedRecords),
		sourceRevisionSignals: entries.flatMap((entry) => entry.workflow.sourceRevisionSignals),
	};
}

function isValidSourceNoteRefShape(value: unknown): value is SourceNoteRef {
	if (!isPlainObject(value)) return false;
	return (
		isNonEmpty(value.id)
		&& isNonEmpty(value.publicationItemId)
		&& isNonEmpty(value.correlationId)
		&& isNonEmpty(value.sourcePath)
		&& value.version === 1
		&& isValidUtc(value.capturedAt)
		&& typeof value.content === 'string'
		&& value.hashAlgorithm === 'sha-256'
		&& isSha256Hash(value.contentHash)
	);
}

function isValidSeedPayloadShape(value: unknown): value is LedgerSeedPayload {
	if (!isPlainObject(value)) return false;
	return isValidUtc(value.createdAt) && isValidSourceNoteRefShape(value.source);
}

async function verifyAndParseLedgerRecord(
	rawLine: string,
	expectedDeviceActorId: string,
	expectedSeq: number,
	expectedPrevHash: LedgerPrevEntryHash,
	seenEntryIds: ReadonlySet<string>,
): Promise<{ readonly ok: true; readonly record: DurableLedgerRecord } | { readonly ok: false; readonly reason: string }> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawLine);
	} catch {
		return { ok: false, reason: 'line is not valid JSON' };
	}
	if (!isPlainObject(parsed) || hasUnsafeKeysDeep(parsed)) {
		return { ok: false, reason: 'record must be a plain JSON object' };
	}
	if (!isSha256Hash(parsed.entryHash)) {
		return { ok: false, reason: 'record entryHash is missing or invalid' };
	}

	const withoutEntryHash: Record<string, unknown> = {};
	for (const key of Object.keys(parsed)) {
		if (key !== 'entryHash') {
			withoutEntryHash[key] = parsed[key];
		}
	}
	let computedHash: Sha256Hash;
	try {
		computedHash = await sha256(canonicalJson(withoutEntryHash));
	} catch {
		return { ok: false, reason: 'record could not be canonicalized' };
	}
	if (computedHash !== parsed.entryHash) {
		return { ok: false, reason: 'entryHash verification failed' };
	}

	if (parsed.schemaVersion !== LEDGER_SCHEMA_VERSION) {
		return { ok: false, reason: 'unsupported ledger schemaVersion' };
	}
	if (!isNonEmpty(parsed.entryId) || seenEntryIds.has(parsed.entryId)) {
		return { ok: false, reason: 'entryId is invalid or duplicated' };
	}
	if (parsed.deviceActorId !== expectedDeviceActorId) {
		return { ok: false, reason: 'deviceActorId does not match ledger actor' };
	}
	if (parsed.deviceSeq !== expectedSeq) {
		return { ok: false, reason: 'deviceSeq is non-monotonic' };
	}
	if (!isValidUtc(parsed.occurredAt)) {
		return { ok: false, reason: 'occurredAt must be a UTC ISO timestamp' };
	}
	if (!isNonEmpty(parsed.itemId) || !isNonEmpty(parsed.correlationId)) {
		return { ok: false, reason: 'itemId and correlationId must be non-empty' };
	}
	if (parsed.prevEntryHash !== expectedPrevHash) {
		return { ok: false, reason: 'prevEntryHash linkage mismatch' };
	}
	if (typeof parsed.expectedStageAfter !== 'string' || !(PUBLICATION_STAGES as readonly string[]).includes(parsed.expectedStageAfter)) {
		return { ok: false, reason: 'expectedStageAfter is invalid' };
	}
	if (typeof parsed.expectedVersionAfter !== 'number' || !Number.isSafeInteger(parsed.expectedVersionAfter) || parsed.expectedVersionAfter < 1) {
		return { ok: false, reason: 'expectedVersionAfter must be a positive integer' };
	}
	if (parsed.kind === 'item_seeded') {
		if (!isValidSeedPayloadShape(parsed.seed) || Object.prototype.hasOwnProperty.call(parsed, 'transition')) {
			return { ok: false, reason: 'item_seeded record has invalid payload shape' };
		}
	} else if (parsed.kind === 'transition_applied') {
		if (!isPlainObject(parsed.transition) || Object.prototype.hasOwnProperty.call(parsed, 'seed')) {
			return { ok: false, reason: 'transition_applied record has invalid payload shape' };
		}
	} else {
		return { ok: false, reason: 'unknown ledger record kind' };
	}

	const expectedKeys = [
		'schemaVersion',
		'entryId',
		'deviceActorId',
		'deviceSeq',
		'occurredAt',
		'itemId',
		'correlationId',
		'kind',
		'expectedStageAfter',
		'expectedVersionAfter',
		'prevEntryHash',
		'entryHash',
		parsed.kind === 'item_seeded' ? 'seed' : 'transition',
	];
	const actualKeys = Object.keys(parsed);
	if (actualKeys.length !== expectedKeys.length || !expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(parsed, key))) {
		return { ok: false, reason: 'record contains unexpected properties' };
	}

	return { ok: true, record: parsed as unknown as DurableLedgerRecord };
}

/**
 * Append-only, SHA-256 hash-chained processing ledger backed by a platform-neutral port.
 * Domain state transitions are replayed and validated solely through BAP-10 and BAP-09.
 */
export class DurableProcessingLedger {
	private readonly storage: LedgerStoragePort;
	private readonly deviceActorId: string;
	private readonly eventsDir: string;
	private readonly rotationBytes: number;
	private readonly rotationEntries: number;
	private readonly maxFileBytes: number;
	private readonly items: Map<EntityId, LedgerItemRecord>;
	private readonly seenEntryIds: Set<string>;
	private readonly anomalies: LedgerAnomaly[];
	private lastSeq: number;
	private lastHash: LedgerPrevEntryHash;
	private activeSegmentNumber: number;
	private activeSegmentPath: string;
	private activeSegmentBytes: number;
	private activeSegmentEntries: number;
	private writeQueue: Promise<void> = Promise.resolve();

	private constructor(config: {
		readonly storage: LedgerStoragePort;
		readonly deviceActorId: string;
		readonly eventsDir: string;
		readonly rotationBytes: number;
		readonly rotationEntries: number;
		readonly maxFileBytes: number;
		readonly items: Map<EntityId, LedgerItemRecord>;
		readonly seenEntryIds: Set<string>;
		readonly anomalies: LedgerAnomaly[];
		readonly lastSeq: number;
		readonly lastHash: LedgerPrevEntryHash;
		readonly activeSegmentNumber: number;
		readonly activeSegmentPath: string;
		readonly activeSegmentBytes: number;
		readonly activeSegmentEntries: number;
	}) {
		this.storage = config.storage;
		this.deviceActorId = config.deviceActorId;
		this.eventsDir = config.eventsDir;
		this.rotationBytes = config.rotationBytes;
		this.rotationEntries = config.rotationEntries;
		this.maxFileBytes = config.maxFileBytes;
		this.items = config.items;
		this.seenEntryIds = config.seenEntryIds;
		this.anomalies = config.anomalies;
		this.lastSeq = config.lastSeq;
		this.lastHash = config.lastHash;
		this.activeSegmentNumber = config.activeSegmentNumber;
		this.activeSegmentPath = config.activeSegmentPath;
		this.activeSegmentBytes = config.activeSegmentBytes;
		this.activeSegmentEntries = config.activeSegmentEntries;
	}

	public static async open(options: OpenDurableLedgerOptions): Promise<DurableProcessingLedger> {
		const deviceActorId = validateDeviceActorId(options.deviceActorId);
		const rootPrefix = validateRootPrefix(options.rootPrefix ?? DEFAULT_ROOT_PREFIX);
		const rotationBytes = assertPositiveInt(options.rotationBytes ?? LEDGER_ROTATION_BYTES, 'rotationBytes');
		const rotationEntries = assertPositiveInt(options.rotationEntries ?? LEDGER_ROTATION_ENTRIES, 'rotationEntries');
		const maxFileBytes = assertPositiveInt(options.maxFileBytes ?? LEDGER_MAX_FILE_BYTES, 'maxFileBytes');
		const eventsDir = rootPrefix === '' ? `events/${deviceActorId}` : `${rootPrefix}/events/${deviceActorId}`;

		const rawFiles = await options.storage.listFiles(eventsDir);
		const segmentFiles = parseSortedSegmentFiles(eventsDir, rawFiles);

		const items = new Map<EntityId, LedgerItemRecord>();
		const seenEntryIds = new Set<string>();
		const anomalies: LedgerAnomaly[] = [];
		let lastSeq = 0;
		let lastHash: LedgerPrevEntryHash = LEDGER_GENESIS_PREV_HASH;
		let activeSegmentNumber = 1;
		let activeSegmentPath = `${eventsDir}/${segmentFileName(1)}`;
		let activeSegmentBytes = 0;
		let activeSegmentEntries = 0;
		let halted = false;

		for (let fileIndex = 0; fileIndex < segmentFiles.length; fileIndex += 1) {
			const segment = segmentFiles[fileIndex];
			if (!segment) continue;
			const isFinalSegment = fileIndex === segmentFiles.length - 1;
			const content = await options.storage.readText(segment.filePath);
			if (content === null) {
				if (isFinalSegment) {
					activeSegmentNumber = segment.segmentNumber;
					activeSegmentPath = segment.filePath;
					activeSegmentBytes = 0;
					activeSegmentEntries = 0;
				}
				continue;
			}

			const contentBytes = utf8ByteLength(content);
			const rawLines = content.split(/\r?\n/);
			const nonEmptyLines: { readonly lineNumber: number; readonly raw: string }[] = [];
			for (let index = 0; index < rawLines.length; index += 1) {
				const raw = rawLines[index];
				if (raw !== undefined && raw.trim().length > 0) {
					nonEmptyLines.push({ lineNumber: index + 1, raw });
				}
			}

			let validEntriesInFile = 0;
			for (let entryIndex = 0; entryIndex < nonEmptyLines.length; entryIndex += 1) {
				const lineEntry = nonEmptyLines[entryIndex];
				if (!lineEntry) continue;
				const isFinalLineOfFinalSegment = isFinalSegment && entryIndex === nonEmptyLines.length - 1;
				const verified = await verifyAndParseLedgerRecord(
					lineEntry.raw,
					deviceActorId,
					lastSeq + 1,
					lastHash,
					seenEntryIds,
				);
				if (!verified.ok) {
					anomalies.push({
						kind: isFinalLineOfFinalSegment ? 'truncated_tail' : 'hash_chain_broken',
						filePath: segment.filePath,
						lineNumber: lineEntry.lineNumber,
						summary: verified.reason,
					});
					activeSegmentNumber = segment.segmentNumber;
					activeSegmentPath = segment.filePath;
					activeSegmentBytes = contentBytes;
					activeSegmentEntries = validEntriesInFile;
					halted = true;
					break;
				}

				const record = verified.record;
				if (record.kind === 'item_seeded') {
					const seed = record.seed;
					if (
						!seed
						|| seed.source.publicationItemId !== record.itemId
						|| seed.source.correlationId !== record.correlationId
						|| items.has(record.itemId)
						|| record.expectedStageAfter !== 'pending'
						|| record.expectedVersionAfter !== 1
					) {
						anomalies.push({
							kind: 'replay_failed',
							filePath: segment.filePath,
							lineNumber: lineEntry.lineNumber,
							summary: `failed to replay item_seeded for ${record.itemId}`,
						});
						activeSegmentNumber = segment.segmentNumber;
						activeSegmentPath = segment.filePath;
						activeSegmentBytes = contentBytes;
						activeSegmentEntries = validEntriesInFile;
						halted = true;
						break;
					}
					items.set(record.itemId, {
						createdAt: seed.createdAt,
						source: seed.source,
						workflow: initialWorkflow(seed.source),
					});
				} else {
					const current = items.get(record.itemId);
					const transition = record.transition;
					if (!current || !transition) {
						anomalies.push({
							kind: 'replay_failed',
							filePath: segment.filePath,
							lineNumber: lineEntry.lineNumber,
							summary: `missing item or transition payload for ${record.itemId}`,
						});
						activeSegmentNumber = segment.segmentNumber;
						activeSegmentPath = segment.filePath;
						activeSegmentBytes = contentBytes;
						activeSegmentEntries = validEntriesInFile;
						halted = true;
						break;
					}
					const result = transitionPublication(current.workflow, transition);
					if (
						!result.ok
						|| result.duplicate
						|| result.state.item.stage !== record.expectedStageAfter
						|| result.state.item.version !== record.expectedVersionAfter
					) {
						anomalies.push({
							kind: 'replay_failed',
							filePath: segment.filePath,
							lineNumber: lineEntry.lineNumber,
							summary: !result.ok
								? `transition replay rejected (${result.code})`
								: 'replayed transition state did not match expected ledger cursor',
						});
						activeSegmentNumber = segment.segmentNumber;
						activeSegmentPath = segment.filePath;
						activeSegmentBytes = contentBytes;
						activeSegmentEntries = validEntriesInFile;
						halted = true;
						break;
					}
					items.set(record.itemId, {
						...current,
						workflow: result.state,
					});
				}

				seenEntryIds.add(record.entryId);
				lastSeq = record.deviceSeq;
				lastHash = record.entryHash;
				validEntriesInFile += 1;
			}

			if (halted) break;
			if (isFinalSegment) {
				activeSegmentNumber = segment.segmentNumber;
				activeSegmentPath = segment.filePath;
				activeSegmentBytes = contentBytes;
				activeSegmentEntries = validEntriesInFile;
			}
		}

		const hasFatalAnomaly = anomalies.some((anomaly) => anomaly.kind === 'hash_chain_broken' || anomaly.kind === 'replay_failed');
		if (!hasFatalAnomaly) {
			try {
				await assertValidPublicationDomainGraph(graphFor(Array.from(items.values())));
			} catch (error: unknown) {
				anomalies.push({
					kind: 'replay_failed',
					filePath: activeSegmentPath,
					lineNumber: Math.max(1, activeSegmentEntries),
					summary: error instanceof Error ? error.message : 'reconstructed publication domain graph failed validation',
				});
			}
		}

		return new DurableProcessingLedger({
			storage: options.storage,
			deviceActorId,
			eventsDir,
			rotationBytes,
			rotationEntries,
			maxFileBytes,
			items,
			seenEntryIds,
			anomalies,
			lastSeq,
			lastHash,
			activeSegmentNumber,
			activeSegmentPath,
			activeSegmentBytes,
			activeSegmentEntries,
		});
	}

	public appendSeed(input: AppendSeedInput): Promise<LedgerItemRecord> {
		return this.serial(async () => {
			this.assertWritable();
			if (!isNonEmpty(input.entryId) || this.seenEntryIds.has(input.entryId)) {
				throw new Error('appendSeed requires a unique non-empty entryId');
			}
			if (!isValidUtc(input.occurredAt) || !isValidUtc(input.createdAt)) {
				throw new Error('appendSeed requires valid UTC ISO timestamps');
			}
			const cleanSeed = stripUndefinedJson<LedgerSeedPayload>({
				createdAt: input.createdAt,
				source: input.source,
			});
			if (!isValidSourceNoteRefShape(cleanSeed.source)) {
				throw new Error('appendSeed requires a valid SourceNoteRef');
			}
			if (this.items.has(cleanSeed.source.publicationItemId)) {
				throw new Error(`Publication item already exists in ledger: ${cleanSeed.source.publicationItemId}`);
			}

			const candidateItem: LedgerItemRecord = {
				createdAt: cleanSeed.createdAt,
				source: cleanSeed.source,
				workflow: initialWorkflow(cleanSeed.source),
			};
			const candidateItems = [...this.items.values(), candidateItem];
			await assertValidPublicationDomainGraph(graphFor(candidateItems));

			const nextSeq = this.lastSeq + 1;
			const unsignedRecord: DurableLedgerRecordBody = {
				schemaVersion: LEDGER_SCHEMA_VERSION,
				entryId: input.entryId,
				deviceActorId: this.deviceActorId,
				deviceSeq: nextSeq,
				occurredAt: input.occurredAt,
				itemId: cleanSeed.source.publicationItemId,
				correlationId: cleanSeed.source.correlationId,
				kind: 'item_seeded',
				seed: cleanSeed,
				expectedStageAfter: 'pending',
				expectedVersionAfter: 1,
				prevEntryHash: this.lastHash,
			};

			await this.commitRecord(unsignedRecord, candidateItem);
			return candidateItem;
		});
	}

	public appendTransition(input: AppendTransitionInput): Promise<{ readonly state: PublicationWorkflowState; readonly duplicate: boolean }> {
		return this.serial(async () => {
			this.assertWritable();
			if (!isNonEmpty(input.entryId)) {
				throw new Error('appendTransition requires a non-empty entryId');
			}
			const cleanTransition = stripUndefinedJson(input.transition);
			if (!isPlainObject(cleanTransition) || !isNonEmpty(cleanTransition.itemId)) {
				throw new Error('appendTransition requires a valid TransitionInput');
			}
			const current = this.items.get(cleanTransition.itemId);
			if (!current) {
				throw new Error(`Unknown publication item: ${cleanTransition.itemId}`);
			}

			const result = transitionPublication(current.workflow, cleanTransition);
			if (!result.ok) {
				throw new Error(`Transition rejected (${result.code}): ${result.message}`);
			}
			if (result.duplicate) {
				return { state: result.state, duplicate: true };
			}
			if (this.seenEntryIds.has(input.entryId)) {
				throw new Error(`Duplicate ledger entryId: ${input.entryId}`);
			}

			const updatedItem: LedgerItemRecord = {
				...current,
				workflow: result.state,
			};
			const candidateItems = Array.from(this.items.values(), (entry) =>
				entry.workflow.item.id === updatedItem.workflow.item.id ? updatedItem : entry,
			);
			await assertValidPublicationDomainGraph(graphFor(candidateItems));

			const nextSeq = this.lastSeq + 1;
			const unsignedRecord: DurableLedgerRecordBody = {
				schemaVersion: LEDGER_SCHEMA_VERSION,
				entryId: input.entryId,
				deviceActorId: this.deviceActorId,
				deviceSeq: nextSeq,
				occurredAt: cleanTransition.occurredAt,
				itemId: result.state.item.id,
				correlationId: result.state.item.correlationId,
				kind: 'transition_applied',
				transition: cleanTransition,
				expectedStageAfter: result.state.item.stage,
				expectedVersionAfter: result.state.item.version,
				prevEntryHash: this.lastHash,
			};

			await this.commitRecord(unsignedRecord, updatedItem);
			return { state: result.state, duplicate: false };
		});
	}

	public getItem(itemId: EntityId): LedgerItemRecord | undefined {
		return this.items.get(itemId);
	}

	public listItems(): readonly LedgerItemRecord[] {
		return Array.from(this.items.values());
	}

	public getAnomalies(): readonly LedgerAnomaly[] {
		return [...this.anomalies];
	}

	public hasAnomalies(): boolean {
		return this.anomalies.length > 0;
	}

	public getLastSeq(): number {
		return this.lastSeq;
	}

	public getActiveSegmentPath(): string {
		return this.activeSegmentPath;
	}

	private assertWritable(): void {
		if (this.anomalies.length > 0) {
			throw new Error('Durable ledger is locked fail-closed due to unresolved anomalies');
		}
	}

	private async commitRecord(unsignedRecord: DurableLedgerRecordBody, nextItemRecord: LedgerItemRecord): Promise<void> {
		const entryHash = await sha256(canonicalJson(unsignedRecord));
		const signedRecord: DurableLedgerRecord = { ...unsignedRecord, entryHash };
		const serializedLine = `${JSON.stringify(signedRecord)}\n`;
		const lineBytes = utf8ByteLength(serializedLine);
		if (lineBytes > this.maxFileBytes) {
			throw new Error('PAYLOAD_SIZE_EXCEEDED');
		}

		const shouldRotate =
			this.activeSegmentEntries > 0
			&& (this.activeSegmentEntries >= this.rotationEntries
				|| this.activeSegmentBytes + lineBytes > this.rotationBytes
				|| this.activeSegmentBytes + lineBytes > this.maxFileBytes);

		const targetSegmentNumber = shouldRotate ? this.activeSegmentNumber + 1 : this.activeSegmentNumber;
		const targetSegmentPath = shouldRotate
			? `${this.eventsDir}/${segmentFileName(targetSegmentNumber)}`
			: this.activeSegmentPath;
		const nextSegmentBytes = shouldRotate ? lineBytes : this.activeSegmentBytes + lineBytes;
		const nextSegmentEntries = shouldRotate ? 1 : this.activeSegmentEntries + 1;

		await this.storage.appendLine(targetSegmentPath, serializedLine);

		this.items.set(nextItemRecord.workflow.item.id, nextItemRecord);
		this.seenEntryIds.add(unsignedRecord.entryId);
		this.lastSeq = unsignedRecord.deviceSeq;
		this.lastHash = entryHash;
		this.activeSegmentNumber = targetSegmentNumber;
		this.activeSegmentPath = targetSegmentPath;
		this.activeSegmentBytes = nextSegmentBytes;
		this.activeSegmentEntries = nextSegmentEntries;
	}

	private serial<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.writeQueue.then(operation);
		this.writeQueue = result.then(() => undefined, () => undefined);
		return result;
	}
}
