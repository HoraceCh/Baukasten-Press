import {
	sha256,
	type CorrelationId,
	type EntityId,
	type IsoUtcTimestamp,
	type ProcessingAttempt,
	type PublicDraft,
	type SourceNoteRef,
} from '../domain/publication-contract';
import type {
	ActiveOperation,
	PublicationStage,
	PublicationWorkflowState,
} from '../domain/publication-state-machine';
import type { DurableProcessingLedger, LedgerItemRecord } from './durable-ledger';

export interface DraftGenerationRequest {
	readonly publicationItemId: EntityId;
	readonly correlationId: CorrelationId;
	readonly operationId: string;
	readonly attemptSequence: number;
	readonly source: SourceNoteRef;
}

export type DraftGenerationResult =
	| { readonly status: 'produced'; readonly content: string }
	| { readonly status: 'failed'; readonly code: string; readonly summary: string };

export interface DraftGeneratorPort {
	generate(request: DraftGenerationRequest): Promise<DraftGenerationResult>;
}

export interface DraftValidationRequest {
	readonly publicationItemId: EntityId;
	readonly correlationId: CorrelationId;
	readonly source: SourceNoteRef;
	readonly draft: PublicDraft;
}

export interface DraftValidationResult {
	readonly passed: boolean;
	readonly code: string;
	readonly summary: string;
}

export interface DraftValidatorPort {
	validate(request: DraftValidationRequest): Promise<DraftValidationResult>;
}

export type RecoveryInspection =
	| {
			readonly status: 'interrupted_operation';
			readonly itemId: EntityId;
			readonly stage: PublicationStage;
			readonly activeOperation: ActiveOperation;
	  }
	| {
			readonly status: 'pending_validation_commit';
			readonly itemId: EntityId;
			readonly stage: 'validating';
			readonly draftId: EntityId;
			readonly validation: DraftValidationResult;
	  }
	| {
			readonly status: 'ready_to_process';
			readonly itemId: EntityId;
			readonly stage: 'selected';
	  }
	| {
			readonly status: 'settled';
			readonly itemId: EntityId;
			readonly stage: PublicationStage;
	  };

export interface ProcessingOrchestratorOptions {
	readonly ledger: DurableProcessingLedger;
	readonly generator: DraftGeneratorPort;
	readonly validator: DraftValidatorPort;
	readonly now?: () => IsoUtcTimestamp;
	readonly nextId?: (prefix: string) => string;
}

export interface SeedItemInput {
	readonly source: SourceNoteRef;
	readonly createdAt?: IsoUtcTimestamp;
}

export interface SelectItemInput {
	readonly itemId: EntityId;
	readonly batchId: string;
	readonly actorId: string;
}

export interface ProcessSelectedItemInput {
	readonly itemId: EntityId;
	readonly actorId: string;
	readonly operationId?: string;
}

export interface CompletePendingValidationInput {
	readonly itemId: EntityId;
	readonly actorId: string;
}

export interface AbortInterruptedOperationInput {
	readonly itemId: EntityId;
	readonly actorId: string;
	readonly code?: string;
	readonly summary?: string;
}

const isNonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isValidUtc = (value: unknown): value is IsoUtcTimestamp => {
	if (typeof value !== 'string') return false;
	const parsed = new Date(value);
	return !Number.isNaN(parsed.valueOf()) && parsed.toISOString() === value;
};

const defaultNow = (): IsoUtcTimestamp => new Date().toISOString();
const defaultNextId = (prefix: string): string => `${prefix}-${crypto.randomUUID()}`;

function normalizeGenerationResult(raw: unknown): DraftGenerationResult {
	if (typeof raw === 'object' && raw !== null) {
		const candidate = raw as Record<string, unknown>;
		if (candidate.status === 'produced' && typeof candidate.content === 'string') {
			return { status: 'produced', content: candidate.content };
		}
		if (candidate.status === 'failed') {
			return {
				status: 'failed',
				code: isNonEmpty(candidate.code) ? candidate.code : 'GENERATOR_FAILED',
				summary: isNonEmpty(candidate.summary) ? candidate.summary : 'generator failed without summary',
			};
		}
	}
	return {
		status: 'failed',
		code: 'INVALID_GENERATOR_OUTPUT',
		summary: 'generator returned an invalid result',
	};
}

function normalizeValidationResult(raw: unknown): DraftValidationResult {
	if (typeof raw === 'object' && raw !== null) {
		const candidate = raw as Record<string, unknown>;
		if (typeof candidate.passed === 'boolean' && isNonEmpty(candidate.code) && isNonEmpty(candidate.summary)) {
			return {
				passed: candidate.passed,
				code: candidate.code,
				summary: candidate.summary,
			};
		}
	}
	return {
		passed: false,
		code: 'INVALID_VALIDATOR_OUTPUT',
		summary: 'validator returned an invalid result',
	};
}

/**
 * Deterministic single-pass processing orchestrator (`selected -> processing -> validating -> review_ready | repairing | needs_human_intervention`).
 * All state mutations flow strictly through BAP-10 inside the durable ledger; no repair or regeneration loops live here.
 */
export class ProcessingOrchestrator {
	private readonly ledger: DurableProcessingLedger;
	private readonly generator: DraftGeneratorPort;
	private readonly validator: DraftValidatorPort;
	private readonly now: () => IsoUtcTimestamp;
	private readonly nextId: (prefix: string) => string;
	private lastTimestampMs = 0;
	private pending: Promise<void> = Promise.resolve();

	public constructor(options: ProcessingOrchestratorOptions) {
		this.ledger = options.ledger;
		this.generator = options.generator;
		this.validator = options.validator;
		this.now = options.now ?? defaultNow;
		this.nextId = options.nextId ?? defaultNextId;
	}

	public seedItem(input: SeedItemInput): Promise<LedgerItemRecord> {
		return this.serial(() => {
			this.assertWritableLedger();
			const createdAt = input.createdAt ?? input.source.capturedAt;
			if (!isValidUtc(createdAt)) {
				throw new Error('seedItem requires a valid UTC ISO createdAt timestamp');
			}
			const occurredAt = this.nextTimestamp(createdAt);
			return this.ledger.appendSeed({
				entryId: this.nextEntryId(),
				occurredAt,
				createdAt,
				source: input.source,
			});
		});
	}

	public selectItem(input: SelectItemInput): Promise<PublicationWorkflowState> {
		return this.serial(async () => {
			this.assertWritableLedger();
			if (!isNonEmpty(input.batchId) || !isNonEmpty(input.actorId)) {
				throw new Error('selectItem requires non-empty batchId and actorId');
			}
			const current = this.requireItem(input.itemId);
			const occurredAt = this.nextTimestamp(current.workflow.item.updatedAt);
			const { state } = await this.ledger.appendTransition({
				entryId: this.nextEntryId(),
				transition: {
					id: this.requireId('select'),
					itemId: current.workflow.item.id,
					correlationId: current.workflow.item.correlationId,
					expectedVersion: current.workflow.item.version,
					kind: 'select_publication',
					occurredAt,
					actorId: input.actorId,
					evidence: {
						code: 'BATCH_SELECTED',
						summary: `batch ${input.batchId}`,
					},
				},
			});
			return state;
		});
	}

	public processSelectedItem(input: ProcessSelectedItemInput): Promise<PublicationWorkflowState> {
		return this.serial(async () => {
			this.assertWritableLedger();
			if (!isNonEmpty(input.actorId)) {
				throw new Error('processSelectedItem requires a non-empty actorId');
			}
			const current = this.requireItem(input.itemId);
			if (current.workflow.item.stage !== 'selected') {
				throw new Error(`processSelectedItem requires stage "selected", got "${current.workflow.item.stage}"`);
			}
			const operationId = input.operationId !== undefined ? input.operationId : this.requireId('op');
			if (!isNonEmpty(operationId)) {
				throw new Error('processSelectedItem requires a non-empty operationId');
			}

			const startedAt = this.nextTimestamp(current.workflow.item.updatedAt);
			const { state: processingState } = await this.ledger.appendTransition({
				entryId: this.nextEntryId(),
				transition: {
					id: this.requireId('start-generation'),
					itemId: current.workflow.item.id,
					correlationId: current.workflow.item.correlationId,
					expectedVersion: current.workflow.item.version,
					kind: 'start_generation',
					occurredAt: startedAt,
					actorId: input.actorId,
					operationId,
				},
			});

			const attemptSequence = processingState.processingAttempts.length + 1;
			const attemptId = this.requireId('attempt');
			const inputDraftId = processingState.item.currentDraftId;

			let generationResult: DraftGenerationResult;
			try {
				const rawResult = await this.generator.generate({
					publicationItemId: processingState.item.id,
					correlationId: processingState.item.correlationId,
					operationId,
					attemptSequence,
					source: current.source,
				});
				generationResult = normalizeGenerationResult(rawResult);
			} catch {
				generationResult = {
					status: 'failed',
					code: 'GENERATOR_EXCEPTION',
					summary: 'generator threw an unexpected error',
				};
			}

			const completedAt = this.nextTimestamp(startedAt);
			if (generationResult.status === 'failed') {
				const failedAttempt: ProcessingAttempt = {
					id: attemptId,
					publicationItemId: processingState.item.id,
					correlationId: processingState.item.correlationId,
					sequence: attemptSequence,
					kind: 'generate',
					sourceNoteRefId: current.source.id,
					inputDraftId,
					startedAt,
					completedAt,
					outcome: {
						status: 'failed',
						failure: {
							code: generationResult.code,
							summary: generationResult.summary,
						},
					},
				};
				const { state: failedState } = await this.ledger.appendTransition({
					entryId: this.nextEntryId(),
					transition: {
						id: this.requireId('processing-failed'),
						itemId: processingState.item.id,
						correlationId: processingState.item.correlationId,
						expectedVersion: processingState.item.version,
						kind: 'processing_failed',
						occurredAt: completedAt,
						actorId: input.actorId,
						operationId,
						processingAttempt: failedAttempt,
					},
				});
				return failedState;
			}

			const draftId = this.requireId('draft');
			const draftVersion = processingState.drafts.length + 1;
			const contentHash = await sha256(generationResult.content);
			const draft: PublicDraft = {
				id: draftId,
				publicationItemId: processingState.item.id,
				correlationId: processingState.item.correlationId,
				sourceNoteRefId: current.source.id,
				version: draftVersion,
				parentDraftId: inputDraftId,
				origin: 'processing',
				processingAttemptId: attemptId,
				createdAt: completedAt,
				content: generationResult.content,
				hashAlgorithm: 'sha-256',
				contentHash,
			};

			let validation: DraftValidationResult;
			try {
				const rawValidation = await this.validator.validate({
					publicationItemId: processingState.item.id,
					correlationId: processingState.item.correlationId,
					source: current.source,
					draft,
				});
				validation = normalizeValidationResult(rawValidation);
			} catch {
				validation = {
					passed: false,
					code: 'VALIDATOR_EXCEPTION',
					summary: 'validator threw an unexpected error',
				};
			}

			const producedAttempt: ProcessingAttempt = {
				id: attemptId,
				publicationItemId: processingState.item.id,
				correlationId: processingState.item.correlationId,
				sequence: attemptSequence,
				kind: 'generate',
				sourceNoteRefId: current.source.id,
				inputDraftId,
				startedAt,
				completedAt,
				outcome: {
					status: 'produced',
					publicDraftId: draftId,
					validation,
				},
			};

			const { state: validatingState } = await this.ledger.appendTransition({
				entryId: this.nextEntryId(),
				transition: {
					id: this.requireId('processing-produced'),
					itemId: processingState.item.id,
					correlationId: processingState.item.correlationId,
					expectedVersion: processingState.item.version,
					kind: 'processing_produced',
					occurredAt: completedAt,
					actorId: input.actorId,
					operationId,
					processingAttempt: producedAttempt,
					draft,
				},
			});

			return this.commitValidationForState(validatingState, draft, validation, input.actorId);
		});
	}

	public inspectRecovery(itemId: EntityId): RecoveryInspection {
		const current = this.requireItem(itemId);
		const state = current.workflow;
		const stage = state.item.stage;

		if (stage === 'processing' && state.activeOperation !== null) {
			return {
				status: 'interrupted_operation',
				itemId,
				stage,
				activeOperation: state.activeOperation,
			};
		}

		if (stage === 'validating') {
			const draft = state.drafts.find((entry) => entry.id === state.item.currentDraftId);
			const attempt = draft?.processingAttemptId
				? state.processingAttempts.find((entry) => entry.id === draft.processingAttemptId)
				: undefined;
			if (draft && attempt && attempt.outcome.status === 'produced') {
				return {
					status: 'pending_validation_commit',
					itemId,
					stage: 'validating',
					draftId: draft.id,
					validation: attempt.outcome.validation,
				};
			}
		}

		if (stage === 'selected') {
			return {
				status: 'ready_to_process',
				itemId,
				stage: 'selected',
			};
		}

		return {
			status: 'settled',
			itemId,
			stage,
		};
	}

	public completePendingValidation(input: CompletePendingValidationInput): Promise<PublicationWorkflowState> {
		return this.serial(() => {
			this.assertWritableLedger();
			if (!isNonEmpty(input.actorId)) {
				throw new Error('completePendingValidation requires a non-empty actorId');
			}
			const current = this.requireItem(input.itemId);
			const state = current.workflow;
			if (state.item.stage !== 'validating') {
				throw new Error(`completePendingValidation requires stage "validating", got "${state.item.stage}"`);
			}
			const draft = state.drafts.find((entry) => entry.id === state.item.currentDraftId);
			const attempt = draft?.processingAttemptId
				? state.processingAttempts.find((entry) => entry.id === draft.processingAttemptId)
				: undefined;
			if (!draft || !attempt || attempt.outcome.status !== 'produced') {
				throw new Error(`No pending processing validation pin found for item "${input.itemId}"`);
			}
			return this.commitValidationForState(state, draft, attempt.outcome.validation, input.actorId);
		});
	}

	public abortInterruptedOperation(input: AbortInterruptedOperationInput): Promise<PublicationWorkflowState> {
		return this.serial(async () => {
			this.assertWritableLedger();
			if (!isNonEmpty(input.actorId)) {
				throw new Error('abortInterruptedOperation requires a non-empty actorId');
			}
			const current = this.requireItem(input.itemId);
			const state = current.workflow;
			const activeOperation = state.activeOperation;
			if (state.item.stage !== 'processing' || activeOperation === null || activeOperation.kind === 'publish') {
				throw new Error(`abortInterruptedOperation requires an active processing operation, got stage "${state.item.stage}"`);
			}
			const code = input.code !== undefined ? input.code : 'INTERRUPTED_OPERATION';
			const summary = input.summary !== undefined ? input.summary : 'processing was interrupted before completion';
			if (!isNonEmpty(code) || !isNonEmpty(summary)) {
				throw new Error('abortInterruptedOperation requires non-empty code and summary');
			}

			const startedAt = this.nextTimestamp(state.item.updatedAt);
			const completedAt = this.nextTimestamp(startedAt);
			const failedAttempt: ProcessingAttempt = {
				id: this.requireId('attempt'),
				publicationItemId: state.item.id,
				correlationId: state.item.correlationId,
				sequence: state.processingAttempts.length + 1,
				kind: activeOperation.kind,
				sourceNoteRefId: current.source.id,
				inputDraftId: activeOperation.draftId,
				startedAt,
				completedAt,
				outcome: {
					status: 'failed',
					failure: { code, summary },
				},
			};

			const { state: nextState } = await this.ledger.appendTransition({
				entryId: this.nextEntryId(),
				transition: {
					id: this.requireId('abort-processing'),
					itemId: state.item.id,
					correlationId: state.item.correlationId,
					expectedVersion: state.item.version,
					kind: 'processing_failed',
					occurredAt: completedAt,
					actorId: input.actorId,
					operationId: activeOperation.id,
					processingAttempt: failedAttempt,
				},
			});
			return nextState;
		});
	}

	public getItemState(itemId: EntityId): PublicationWorkflowState | undefined {
		return this.ledger.getItem(itemId)?.workflow;
	}

	public listAttempts(itemId: EntityId): readonly ProcessingAttempt[] {
		return this.ledger.getItem(itemId)?.workflow.processingAttempts ?? [];
	}

	private async commitValidationForState(
		validatingState: PublicationWorkflowState,
		draft: PublicDraft,
		validation: DraftValidationResult,
		actorId: string,
	): Promise<PublicationWorkflowState> {
		const validationAt = this.nextTimestamp(validatingState.item.updatedAt);
		const { state } = await this.ledger.appendTransition({
			entryId: this.nextEntryId(),
			transition: {
				id: this.requireId(validation.passed ? 'validation-passed' : 'validation-failed'),
				itemId: validatingState.item.id,
				correlationId: validatingState.item.correlationId,
				expectedVersion: validatingState.item.version,
				kind: validation.passed ? 'validation_passed' : 'validation_failed',
				occurredAt: validationAt,
				actorId,
				validation: {
					draftId: draft.id,
					draftVersion: draft.version,
					draftHash: draft.contentHash,
					passed: validation.passed,
					code: validation.code,
					summary: validation.summary,
				},
			},
		});
		return state;
	}

	private assertWritableLedger(): void {
		if (this.ledger.hasAnomalies()) {
			throw new Error('Processing orchestrator cannot write while ledger has unresolved anomalies');
		}
	}

	private requireItem(itemId: EntityId): LedgerItemRecord {
		const item = this.ledger.getItem(itemId);
		if (!item) {
			throw new Error(`Unknown publication item: ${itemId}`);
		}
		return item;
	}

	private nextTimestamp(floorIso?: IsoUtcTimestamp): IsoUtcTimestamp {
		const raw = this.now();
		if (!isValidUtc(raw)) {
			throw new Error('Clock must return an exact UTC ISO timestamp');
		}
		let floorMs = this.lastTimestampMs;
		if (floorIso !== undefined && isValidUtc(floorIso)) {
			floorMs = Math.max(floorMs, Date.parse(floorIso));
		}
		const nextMs = Math.max(Date.parse(raw), floorMs);
		this.lastTimestampMs = nextMs;
		return new Date(nextMs).toISOString();
	}

	private requireId(prefix: string): string {
		const id = this.nextId(prefix);
		if (!isNonEmpty(id)) {
			throw new Error(`ID factory returned empty id for prefix "${prefix}"`);
		}
		return id;
	}

	private nextEntryId(): string {
		return this.requireId('ledger-entry');
	}

	private serial<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.pending.then(operation);
		this.pending = result.then(() => undefined, () => undefined);
		return result;
	}
}
