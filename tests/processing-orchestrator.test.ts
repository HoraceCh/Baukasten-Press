import assert from 'node:assert/strict';
import test from 'node:test';

import {
	DurableProcessingLedger,
	type LedgerStoragePort,
} from '../src/application/durable-ledger';
import {
	ProcessingOrchestrator,
	type DraftGenerationRequest,
	type DraftGenerationResult,
	type DraftGeneratorPort,
	type DraftValidationRequest,
	type DraftValidationResult,
	type DraftValidatorPort,
} from '../src/application/processing-orchestrator';
import {
	sha256,
	validatePublicationDomainGraph,
	type PublicationDomainGraph,
	type SourceNoteRef,
} from '../src/domain/publication-contract';

interface MemoryStorage extends LedgerStoragePort {
	readonly files: Map<string, string>;
	readonly appends: string[];
	failOnAppendCall(targetCallNumber: number | null): void;
	resetAppendCounter(): void;
}

function createMemoryStorage(): MemoryStorage {
	const files = new Map<string, string>();
	const appends: string[] = [];
	let appendCallCount = 0;
	let failAtCall: number | null = null;

	return {
		files,
		appends,
		failOnAppendCall(targetCallNumber: number | null): void {
			failAtCall = targetCallNumber;
		},
		resetAppendCounter(): void {
			appendCallCount = 0;
		},
		async readText(relativePath: string): Promise<string | null> {
			return files.get(relativePath) ?? null;
		},
		async appendLine(relativePath: string, line: string): Promise<void> {
			appendCallCount += 1;
			if (failAtCall !== null && appendCallCount === failAtCall) {
				throw new Error(`simulated storage failure at append #${appendCallCount}`);
			}
			appends.push(relativePath);
			files.set(relativePath, `${files.get(relativePath) ?? ''}${line}`);
		},
		async listFiles(directoryPath: string): Promise<readonly string[]> {
			const prefix = `${directoryPath}/`;
			return Array.from(files.keys())
				.filter((filePath) => filePath.startsWith(prefix))
				.map((filePath) => filePath.slice(prefix.length));
		},
	};
}

function createClock(startIso = '2026-12-06T00:00:00.000Z', stepMs = 1_000): () => string {
	let currentMs = Date.parse(startIso);
	return () => {
		const iso = new Date(currentMs).toISOString();
		currentMs += stepMs;
		return iso;
	};
}

function createIdFactory(prefixTag = 'id'): (prefix: string) => string {
	let counter = 0;
	return (prefix: string) => {
		counter += 1;
		return `${prefixTag}:${prefix}:${counter}`;
	};
}

async function createSource(suffix: string, content = `source note ${suffix}`): Promise<SourceNoteRef> {
	return {
		id: `source-${suffix}`,
		publicationItemId: `item-${suffix}`,
		correlationId: `corr-${suffix}`,
		sourcePath: `notes/${suffix}.md`,
		version: 1,
		capturedAt: '2026-12-06T00:00:00.000Z',
		content,
		hashAlgorithm: 'sha-256',
		contentHash: await sha256(content),
	};
}

function domainGraphFor(ledger: DurableProcessingLedger): PublicationDomainGraph {
	const items = ledger.listItems();
	return {
		sourceNoteRefs: items.map((entry) => entry.source),
		publicationItems: items.map((entry) => ({
			...entry.workflow.item,
			sourceNoteRefId: entry.source.id,
			createdAt: entry.createdAt,
		})),
		processingAttempts: items.flatMap((entry) => entry.workflow.processingAttempts),
		publicDrafts: items.flatMap((entry) => entry.workflow.drafts),
		reviewDecisions: items.flatMap((entry) => entry.workflow.reviewDecisions),
		publishAttempts: items.flatMap((entry) => entry.workflow.publishAttempts),
		publishedRecords: items.flatMap((entry) => entry.workflow.publishedRecords),
		sourceRevisionSignals: items.flatMap((entry) => entry.workflow.sourceRevisionSignals),
	};
}

test('happy path progresses pending -> selected -> processing -> validating -> review_ready and replays identically', async () => {
	const storage = createMemoryStorage();
	const ledger = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	const generatorRequests: DraftGenerationRequest[] = [];
	const validatorRequests: DraftValidationRequest[] = [];

	const generator: DraftGeneratorPort = {
		async generate(request): Promise<DraftGenerationResult> {
			generatorRequests.push(request);
			return { status: 'produced', content: `# Public ${request.source.sourcePath}\n\nClean copy.` };
		},
	};
	const validator: DraftValidatorPort = {
		async validate(request): Promise<DraftValidationResult> {
			validatorRequests.push(request);
			return { passed: true, code: 'VALID', summary: 'public draft passed policy checks' };
		},
	};

	const orchestrator = new ProcessingOrchestrator({
		ledger,
		generator,
		validator,
		now: createClock(),
		nextId: createIdFactory('happy'),
	});

	const source = await createSource('alpha');
	const seeded = await orchestrator.seedItem({ source, createdAt: source.capturedAt });
	assert.equal(seeded.workflow.item.stage, 'pending');

	const selected = await orchestrator.selectItem({
		itemId: source.publicationItemId,
		batchId: 'batch-1',
		actorId: 'human-1',
	});
	assert.equal(selected.item.stage, 'selected');
	assert.deepEqual(orchestrator.inspectRecovery(source.publicationItemId), {
		status: 'ready_to_process',
		itemId: source.publicationItemId,
		stage: 'selected',
	});

	const finalState = await orchestrator.processSelectedItem({
		itemId: source.publicationItemId,
		actorId: 'orchestrator-1',
		operationId: 'op-alpha-1',
	});

	assert.equal(finalState.item.stage, 'review_ready');
	assert.equal(finalState.item.version, 5);
	assert.equal(generatorRequests.length, 1);
	assert.equal(validatorRequests.length, 1);
	assert.equal(finalState.processingAttempts.length, 1);
	assert.equal(orchestrator.listAttempts(source.publicationItemId).length, 1);
	assert.equal(finalState.drafts.length, 1);

	const attempt = finalState.processingAttempts[0]!;
	const draft = finalState.drafts[0]!;
	assert.equal(attempt.sequence, 1);
	assert.equal(attempt.kind, 'generate');
	assert.equal(attempt.inputDraftId, null);
	assert.deepEqual(attempt.outcome, {
		status: 'produced',
		publicDraftId: draft.id,
		validation: {
			passed: true,
			code: 'VALID',
			summary: 'public draft passed policy checks',
		},
	});
	assert.equal(draft.version, 1);
	assert.equal(draft.parentDraftId, null);
	assert.equal(draft.origin, 'processing');
	assert.equal(draft.processingAttemptId, attempt.id);
	assert.equal(draft.contentHash, await sha256(draft.content));

	assert.deepEqual(
		finalState.audit.map((entry) => entry.triggerType),
		['select_publication', 'start_generation', 'processing_produced', 'validation_passed'],
	);
	assert.deepEqual(await validatePublicationDomainGraph(domainGraphFor(ledger)), { valid: true, errors: [] });

	const reopened = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	assert.equal(reopened.hasAnomalies(), false);
	assert.equal(reopened.getLastSeq(), 5);
	assert.deepEqual(reopened.getItem(source.publicationItemId)?.workflow, finalState);
	assert.deepEqual(await validatePublicationDomainGraph(domainGraphFor(reopened)), { valid: true, errors: [] });
});

test('handles normalized generator failure and thrown generator exception safely without leaking details', async () => {
	const storage = createMemoryStorage();
	const ledger = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	const secret = 'Bearer token=super-secret-leak';
	let validatorCalled = false;

	const failNormalizedOrchestrator = new ProcessingOrchestrator({
		ledger,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				return { status: 'failed', code: 'MODEL_UNAVAILABLE', summary: 'provider timed out safely' };
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				validatorCalled = true;
				return { passed: true, code: 'OK', summary: 'unused' };
			},
		},
		now: createClock(),
		nextId: createIdFactory('gen-fail'),
	});

	const sourceA = await createSource('fail-normalized');
	await failNormalizedOrchestrator.seedItem({ source: sourceA });
	await failNormalizedOrchestrator.selectItem({ itemId: sourceA.publicationItemId, batchId: 'b1', actorId: 'human-1' });
	const stateA = await failNormalizedOrchestrator.processSelectedItem({
		itemId: sourceA.publicationItemId,
		actorId: 'orch-1',
	});

	assert.equal(validatorCalled, false);
	assert.equal(stateA.item.stage, 'needs_human_intervention');
	assert.equal(stateA.drafts.length, 0);
	assert.equal(stateA.processingAttempts.length, 1);
	assert.deepEqual(stateA.processingAttempts[0]?.outcome, {
		status: 'failed',
		failure: { code: 'MODEL_UNAVAILABLE', summary: 'provider timed out safely' },
	});

	const throwingOrchestrator = new ProcessingOrchestrator({
		ledger,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				throw new Error(secret);
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				validatorCalled = true;
				return { passed: true, code: 'OK', summary: 'unused' };
			},
		},
		now: createClock('2026-12-06T01:00:00.000Z'),
		nextId: createIdFactory('gen-throw'),
	});

	const sourceB = await createSource('fail-throw');
	await throwingOrchestrator.seedItem({ source: sourceB });
	await throwingOrchestrator.selectItem({ itemId: sourceB.publicationItemId, batchId: 'b2', actorId: 'human-1' });
	const stateB = await throwingOrchestrator.processSelectedItem({
		itemId: sourceB.publicationItemId,
		actorId: 'orch-1',
	});

	assert.equal(validatorCalled, false);
	assert.equal(stateB.item.stage, 'needs_human_intervention');
	assert.equal(stateB.drafts.length, 0);
	assert.equal(stateB.processingAttempts.length, 1);
	assert.deepEqual(stateB.processingAttempts[0]?.outcome, {
		status: 'failed',
		failure: { code: 'GENERATOR_EXCEPTION', summary: 'generator threw an unexpected error' },
	});
	for (const content of storage.files.values()) {
		assert.equal(content.includes(secret), false);
	}
	assert.deepEqual(await validatePublicationDomainGraph(domainGraphFor(ledger)), { valid: true, errors: [] });
});

test('routes validation failure to repairing while preserving draft and attempt without auto-repair loop', async () => {
	const storage = createMemoryStorage();
	const ledger = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	let generatorCalls = 0;
	let validatorCalls = 0;

	const orchestrator = new ProcessingOrchestrator({
		ledger,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				generatorCalls += 1;
				return { status: 'produced', content: 'draft containing banned marker' };
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				validatorCalls += 1;
				return { passed: false, code: 'POLICY_VIOLATION', summary: 'private marker detected' };
			},
		},
		now: createClock(),
		nextId: createIdFactory('val-fail'),
	});

	const source = await createSource('repairing');
	await orchestrator.seedItem({ source });
	await orchestrator.selectItem({ itemId: source.publicationItemId, batchId: 'b1', actorId: 'human-1' });
	const state = await orchestrator.processSelectedItem({ itemId: source.publicationItemId, actorId: 'orch-1' });

	assert.equal(generatorCalls, 1);
	assert.equal(validatorCalls, 1);
	assert.equal(state.item.stage, 'repairing');
	assert.equal(state.nextRecovery, 'repair');
	assert.equal(state.drafts.length, 1);
	assert.equal(state.processingAttempts.length, 1);
	assert.equal(state.currentValidation?.evidence.status, 'failed');
	assert.equal(state.currentValidation?.evidence.code, 'POLICY_VIOLATION');
	assert.equal(orchestrator.inspectRecovery(source.publicationItemId).status, 'settled');
	assert.deepEqual(await validatePublicationDomainGraph(domainGraphFor(ledger)), { valid: true, errors: [] });
});

test('recovers interrupted processing operation after crash by aborting to needs_human_intervention', async () => {
	const storage = createMemoryStorage();
	const ledger = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	const orchestrator = new ProcessingOrchestrator({
		ledger,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				return { status: 'produced', content: 'uncommitted draft' };
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				return { passed: true, code: 'OK', summary: 'ok' };
			},
		},
		now: createClock(),
		nextId: createIdFactory('crash-proc'),
	});

	const source = await createSource('crash-processing');
	await orchestrator.seedItem({ source });
	await orchestrator.selectItem({ itemId: source.publicationItemId, batchId: 'b1', actorId: 'human-1' });

	storage.resetAppendCounter();
	storage.failOnAppendCall(2); // #1 start_generation succeeds; #2 processing_produced fails
	await assert.rejects(
		orchestrator.processSelectedItem({
			itemId: source.publicationItemId,
			actorId: 'orch-1',
			operationId: 'op-interrupted-1',
		}),
	);

	storage.failOnAppendCall(null);
	const reopened = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	assert.equal(reopened.hasAnomalies(), false);

	const recoveryOrchestrator = new ProcessingOrchestrator({
		ledger: reopened,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				throw new Error('generator must not run during abort recovery');
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				throw new Error('validator must not run during abort recovery');
			},
		},
		now: createClock('2026-12-06T00:00:00.000Z'), // intentionally earlier than prior timestamps to verify clamping
		nextId: createIdFactory('recover-proc'),
	});

	const inspection = recoveryOrchestrator.inspectRecovery(source.publicationItemId);
	assert.equal(inspection.status, 'interrupted_operation');
	if (inspection.status === 'interrupted_operation') {
		assert.equal(inspection.activeOperation.id, 'op-interrupted-1');
		assert.equal(inspection.activeOperation.kind, 'generate');
	}

	const aborted = await recoveryOrchestrator.abortInterruptedOperation({
		itemId: source.publicationItemId,
		actorId: 'human-recovery',
	});
	assert.equal(aborted.item.stage, 'needs_human_intervention');
	assert.equal(aborted.activeOperation, null);
	assert.equal(aborted.processingAttempts.length, 1);
	assert.equal(aborted.processingAttempts[0]?.outcome.status, 'failed');
	assert.deepEqual(await validatePublicationDomainGraph(domainGraphFor(reopened)), { valid: true, errors: [] });
});

test('completes pending validation commit after crash in validating with zero generator re-invocations', async () => {
	const storage = createMemoryStorage();
	const ledger = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	let generatorCalls = 0;
	let validatorCalls = 0;

	const orchestrator = new ProcessingOrchestrator({
		ledger,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				generatorCalls += 1;
				return { status: 'produced', content: 'persisted public draft' };
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				validatorCalls += 1;
				return { passed: true, code: 'VALID', summary: 'passed validation' };
			},
		},
		now: createClock(),
		nextId: createIdFactory('crash-val'),
	});

	const source = await createSource('crash-validating');
	await orchestrator.seedItem({ source });
	await orchestrator.selectItem({ itemId: source.publicationItemId, batchId: 'b1', actorId: 'human-1' });

	storage.resetAppendCounter();
	storage.failOnAppendCall(3); // #1 start_generation, #2 processing_produced, #3 validation_passed fails
	await assert.rejects(
		orchestrator.processSelectedItem({
			itemId: source.publicationItemId,
			actorId: 'orch-1',
			operationId: 'op-val-1',
		}),
	);
	assert.equal(generatorCalls, 1);
	assert.equal(validatorCalls, 1);

	storage.failOnAppendCall(null);
	const reopened = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	assert.equal(reopened.hasAnomalies(), false);
	assert.equal(reopened.getItem(source.publicationItemId)?.workflow.item.stage, 'validating');

	let postRestartGeneratorCalls = 0;
	let postRestartValidatorCalls = 0;
	const recoveryOrchestrator = new ProcessingOrchestrator({
		ledger: reopened,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				postRestartGeneratorCalls += 1;
				return { status: 'failed', code: 'UNUSED', summary: 'must not be called' };
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				postRestartValidatorCalls += 1;
				return { passed: false, code: 'UNUSED', summary: 'must not be called' };
			},
		},
		now: createClock('2026-12-06T00:05:00.000Z'),
		nextId: createIdFactory('recover-val'),
	});

	const inspection = recoveryOrchestrator.inspectRecovery(source.publicationItemId);
	assert.equal(inspection.status, 'pending_validation_commit');
	if (inspection.status === 'pending_validation_commit') {
		assert.deepEqual(inspection.validation, {
			passed: true,
			code: 'VALID',
			summary: 'passed validation',
		});
	}

	const completed = await recoveryOrchestrator.completePendingValidation({
		itemId: source.publicationItemId,
		actorId: 'recovery-1',
	});
	assert.equal(completed.item.stage, 'review_ready');
	assert.equal(postRestartGeneratorCalls, 0);
	assert.equal(postRestartValidatorCalls, 0);
	assert.deepEqual(await validatePublicationDomainGraph(domainGraphFor(reopened)), { valid: true, errors: [] });
});

test('quarantines truncated trailing JSONL line as truncated_tail while preserving prior entries and locking writes fail-closed', async () => {
	const storage = createMemoryStorage();
	const ledger = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	const orchestrator = new ProcessingOrchestrator({
		ledger,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				return { status: 'produced', content: 'valid public copy' };
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				return { passed: true, code: 'OK', summary: 'ok' };
			},
		},
		now: createClock(),
		nextId: createIdFactory('tail'),
	});

	const source = await createSource('tail-check');
	await orchestrator.seedItem({ source });
	await orchestrator.selectItem({ itemId: source.publicationItemId, batchId: 'b1', actorId: 'human-1' });
	const segmentPath = ledger.getActiveSegmentPath();
	const priorContent = storage.files.get(segmentPath) ?? '';
	storage.files.set(segmentPath, `${priorContent}{"schemaVersion":1,"entryId":"partial-tail"`);

	const reopened = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	assert.equal(reopened.hasAnomalies(), true);
	assert.equal(reopened.getLastSeq(), 2);
	assert.equal(reopened.getItem(source.publicationItemId)?.workflow.item.stage, 'selected');
	assert.deepEqual(
		reopened.getAnomalies().map((anomaly) => ({ kind: anomaly.kind, filePath: anomaly.filePath, lineNumber: anomaly.lineNumber })),
		[{ kind: 'truncated_tail', filePath: segmentPath, lineNumber: 3 }],
	);

	const appendCountBefore = storage.appends.length;
	const source2 = await createSource('blocked-after-tail');
	await assert.rejects(
		reopened.appendSeed({
			entryId: 'blocked-entry',
			occurredAt: '2026-12-06T00:05:00.000Z',
			createdAt: '2026-12-06T00:05:00.000Z',
			source: source2,
		}),
	);
	assert.equal(storage.appends.length, appendCountBefore);
});

test('detects non-tail corruption as hash_chain_broken and halts replay and further writes fail-closed', async () => {
	const storage = createMemoryStorage();
	const ledger = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	const orchestrator = new ProcessingOrchestrator({
		ledger,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				return { status: 'produced', content: 'public copy' };
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				return { passed: true, code: 'OK', summary: 'ok' };
			},
		},
		now: createClock(),
		nextId: createIdFactory('corrupt'),
	});

	const source = await createSource('corrupt-middle');
	await orchestrator.seedItem({ source });
	await orchestrator.selectItem({ itemId: source.publicationItemId, batchId: 'b1', actorId: 'human-1' });
	await orchestrator.processSelectedItem({ itemId: source.publicationItemId, actorId: 'orch-1' });

	const segmentPath = ledger.getActiveSegmentPath();
	const lines = (storage.files.get(segmentPath) ?? '').trimEnd().split('\n');
	assert.ok(lines.length >= 3);
	const tamperedLine2 = lines[1]!.replace('BATCH_SELECTED', 'BATCH_TAMPERED');
	lines[1] = tamperedLine2;
	storage.files.set(segmentPath, `${lines.join('\n')}\n`);

	const reopened = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	assert.equal(reopened.hasAnomalies(), true);
	assert.equal(reopened.getLastSeq(), 1);
	assert.equal(reopened.getItem(source.publicationItemId)?.workflow.item.stage, 'pending');
	assert.deepEqual(
		reopened.getAnomalies().map((anomaly) => ({ kind: anomaly.kind, filePath: anomaly.filePath, lineNumber: anomaly.lineNumber })),
		[{ kind: 'hash_chain_broken', filePath: segmentPath, lineNumber: 2 }],
	);

	const appendCountBefore = storage.appends.length;
	await assert.rejects(
		reopened.appendSeed({
			entryId: 'blocked-entry',
			occurredAt: '2026-12-06T01:00:00.000Z',
			createdAt: '2026-12-06T01:00:00.000Z',
			source: await createSource('blocked-corrupt'),
		}),
	);
	assert.equal(storage.appends.length, appendCountBefore);
});

test('rotates segments at rotationEntries across segment-000001..000002 and rejects payloads exceeding maxFileBytes', async () => {
	const storage = createMemoryStorage();
	const ledger = await DurableProcessingLedger.open({
		storage,
		deviceActorId: 'desktop-1',
		rootPrefix: '',
		rotationEntries: 2,
	});
	const orchestrator = new ProcessingOrchestrator({
		ledger,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				return { status: 'produced', content: 'rotated public copy' };
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				return { passed: true, code: 'OK', summary: 'ok' };
			},
		},
		now: createClock(),
		nextId: createIdFactory('rot'),
	});

	const source = await createSource('rotate-1');
	await orchestrator.seedItem({ source });
	await orchestrator.selectItem({ itemId: source.publicationItemId, batchId: 'b1', actorId: 'human-1' });
	assert.equal(ledger.getActiveSegmentPath(), 'events/desktop-1/segment-000001.jsonl');

	await orchestrator.processSelectedItem({ itemId: source.publicationItemId, actorId: 'orch-1' });
	assert.ok(storage.files.has('events/desktop-1/segment-000001.jsonl'));
	assert.ok(storage.files.has('events/desktop-1/segment-000002.jsonl'));
	assert.ok(storage.files.has('events/desktop-1/segment-000003.jsonl'));
	assert.equal(
		storage.files.get('events/desktop-1/segment-000001.jsonl')!.trimEnd().split('\n').length,
		2,
	);
	assert.equal(
		storage.files.get('events/desktop-1/segment-000002.jsonl')!.trimEnd().split('\n').length,
		2,
	);
	assert.equal(
		storage.files.get('events/desktop-1/segment-000003.jsonl')!.trimEnd().split('\n').length,
		1,
	);

	const reopened = await DurableProcessingLedger.open({
		storage,
		deviceActorId: 'desktop-1',
		rootPrefix: '',
		rotationEntries: 2,
	});
	assert.equal(reopened.hasAnomalies(), false);
	assert.equal(reopened.getLastSeq(), 5);
	assert.equal(reopened.getItem(source.publicationItemId)?.workflow.item.stage, 'review_ready');
	assert.equal(reopened.getActiveSegmentPath(), 'events/desktop-1/segment-000003.jsonl');

	const tinyStorage = createMemoryStorage();
	const tinyLedger = await DurableProcessingLedger.open({
		storage: tinyStorage,
		deviceActorId: 'desktop-1',
		maxFileBytes: 120,
	});
	await assert.rejects(
		tinyLedger.appendSeed({
			entryId: 'oversized-seed',
			occurredAt: '2026-12-06T00:00:00.000Z',
			createdAt: '2026-12-06T00:00:00.000Z',
			source: await createSource('oversized'),
		}),
		/PAYLOAD_SIZE_EXCEEDED/,
	);
	assert.equal(tinyStorage.appends.length, 0);
	assert.equal(tinyStorage.files.size, 0);
});

test('fails closed with zero storage writes on start_generation append failure, illegal stage transitions, and unsafe paths', async () => {
	const storage = createMemoryStorage();
	const ledger = await DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1' });
	let generatorCalls = 0;

	const orchestrator = new ProcessingOrchestrator({
		ledger,
		generator: {
			async generate(): Promise<DraftGenerationResult> {
				generatorCalls += 1;
				return { status: 'produced', content: 'unused' };
			},
		},
		validator: {
			async validate(): Promise<DraftValidationResult> {
				return { passed: true, code: 'OK', summary: 'ok' };
			},
		},
		now: createClock(),
		nextId: createIdFactory('guard'),
	});

	const source = await createSource('guards');
	await orchestrator.seedItem({ source });

	const appendsAfterSeed = storage.appends.length;
	await assert.rejects(orchestrator.processSelectedItem({ itemId: source.publicationItemId, actorId: 'orch-1' }));
	await assert.rejects(orchestrator.completePendingValidation({ itemId: source.publicationItemId, actorId: 'orch-1' }));
	await assert.rejects(orchestrator.abortInterruptedOperation({ itemId: source.publicationItemId, actorId: 'orch-1' }));
	assert.equal(storage.appends.length, appendsAfterSeed);
	assert.equal(generatorCalls, 0);
	assert.equal(orchestrator.getItemState(source.publicationItemId)?.item.stage, 'pending');

	await orchestrator.selectItem({ itemId: source.publicationItemId, batchId: 'b1', actorId: 'human-1' });
	const appendsAfterSelect = storage.appends.length;
	await assert.rejects(orchestrator.selectItem({ itemId: source.publicationItemId, batchId: 'b2', actorId: 'human-1' }));
	assert.equal(storage.appends.length, appendsAfterSelect);

	storage.resetAppendCounter();
	storage.failOnAppendCall(1);
	await assert.rejects(orchestrator.processSelectedItem({ itemId: source.publicationItemId, actorId: 'orch-1' }));
	assert.equal(generatorCalls, 0);
	assert.equal(orchestrator.getItemState(source.publicationItemId)?.item.stage, 'selected');
	assert.equal(orchestrator.getItemState(source.publicationItemId)?.item.version, 2);

	for (const badActor of ['', '.hidden', 'a..b', 'bad/actor', 'bad\\actor']) {
		await assert.rejects(DurableProcessingLedger.open({ storage, deviceActorId: badActor }));
	}
	for (const badPrefix of ['/abs', 'rel/', 'a\\b', '../escape', 'a/./b', `.${'obsidian'}`]) {
		await assert.rejects(DurableProcessingLedger.open({ storage, deviceActorId: 'desktop-1', rootPrefix: badPrefix }));
	}
});
