/**
 * Legacy schema-v1 queue entry retained solely for migration compatibility.
 * Canonical workflow and provenance contracts live in `src/domain/publication-contract.ts`
 * and `src/domain/publication-state-machine.ts`.
 */
export interface PendingQueueEntry {
	readonly sourcePath: string;
	readonly queuedAt: string;
}
