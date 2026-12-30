import {
	isValidGitHubEnvironment,
	isValidReleaseId,
	isValidSiteBase,
	resolveVerificationTarget,
	validateSiteOriginUrl,
	type BeaconRelativePath,
	type CiObservationResult,
	type DeploymentObservationSnapshot,
	type LiveVerificationResult,
	type SessionVerifiedEntry,
} from '../contracts/deployment-verification';
import {
	deriveReusableRemoteAssetBlobs,
	evaluateRemoteTreeMatch,
	type AssetTransferSummary,
	type BatchAssetTransferSummary,
	type BatchNoteSyncInput,
	type BatchPublishExecutionResult,
	type BatchPublishProgressEvent,
	type BatchReconcileResult,
	type GitHubPublishPayload,
	type GitPublishAssetEntry,
	type PendingCommitVerificationContext,
	type PublishExecutionResult,
	type PublishProgressEvent,
	type RemoteMigrationOldFileStatus,
	type RemoteMigrationPayloadInfo,
	type RemotePathDeletionEntry,
	type RemoteSyncStatus,
} from '../contracts/git-provider';
import {
	appendHistoryEntry,
	indexRecordKey,
	isSafeHistoryIntentId,
	isVerifiedLiveFresh,
	toVerifiedLiveEvidence,
	type OldPathDisposition,
	type PendingMigrationV2,
	type PendingPublishIntentV1,
	type PublicationHistoryEntryV2,
	type PublicationIndexRecordV2,
	type VerifiedLiveEvidenceV2,
} from '../contracts/publication-index';
import {
	scanOutboundPublicationBatch,
	scanOutboundPublicationContent,
	type OutboundPrivacyFlag,
	type OutboundSafetyScanResult,
	type RepositoryVisibility,
	type SafetyFinding,
} from '../contracts/pre-publish-safety';
import {
	parsePluginDataEnvelope,
	type AstroSiteProfileV1,
} from '../contracts/site-profile';
import {
	ConfirmationSessionRegistry,
	MAX_BATCH_ASSET_READS,
	MAX_BATCH_NOTES,
	MAX_BATCH_NOTE_BYTES,
	MAX_BATCH_ROTATED_IMAGES,
	MAX_BATCH_TOTAL_FILES,
	MAX_BATCH_TOTAL_MARKDOWN_BYTES,
	MAX_BATCH_TOTAL_MEDIA_BYTES,
	MAX_BATCH_TOTAL_UPLOAD_BYTES,
	hasBidiOrInvisibleChar,
	isSafeBatchRepoTargetPath,
	isSafeDeletableMarkdownPath,
	isSafeHttpsUrl,
	isValidGitHubRepoSlug,
	safeRepoTargetPath,
	safeVaultContentPath,
	sanitizeErrorSummary,
	stripBidiAndControlChars,
	validateBatchCommitText,
	type PublishConfirmationArtifactPin,
	type PublishConfirmationDeletePin,
	type PublishConfirmationDestination,
	type PublishConfirmationSession,
} from '../contracts/v422-security';
import {
	buildPublishedSlugMapFromEntries,
	computePublishedNoteUrl,
	deriveDefaultBatchPrBranch,
	deriveDefaultPrBranch,
	isEligiblePublishedSlugRecord,
	posixBasename,
	posixJoin,
	type PublishedSlugEntry,
} from '../domain/astro-paths';
import {
	asIsoUtcTimestamp,
	computeLineDiff,
	isGitBlobSha1,
	isGitCommitSha1,
	sha256Bytes,
	sha256Text,
	sha256TextSync,
	type ContentSha256,
	type DiffLine,
	type GitBlobSha1,
	type GitCommitSha1,
	type PosixRelativePath,
} from '../domain/v422-types';
import {
	type ContentDiagnostic,
	type ContentPipeline,
	type ProcessedContentResult,
	type PublishSnapshot,
	type UnresolvedRefAction,
} from './content-pipeline';
import {
	type MediaDiagnostic,
	type MediaPipeline,
	type SnapshotAssetPin,
} from './media-pipeline';
import {
	type BatchPendingPublishEntry,
	type ClockPort,
	type GitHubObservationPort,
	type GitProviderPort,
	type LocalPublicationIndexPort,
	type ReleaseBeaconTransportPort,
	type SecretCredentialPort,
	type VaultSourcePort,
} from './ports';
import { IndexCorruptedError } from './publication-index-service';
import { type SiteProfileService } from './site-profile-service';

const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export const DEPLOYMENT_TRUTH_NOTICE =
	'Git commit or pull request creation updates GitHub only; it does not confirm the Astro website is live.';

export type WorkflowStateKind =
	| 'empty'
	| 'idle'
	| 'unsaved-buffer'
	| 'preparing'
	| 'preflight-blocked'
	| 'review-ready'
	| 'confirming'
	| 'publishing'
	| 'stale'
	| 'reconciling'
	| 'reconciliation-required'
	| 'index-corrupted'
	| 'completed'
	| 'error';

export type PreflightDiagnosticSeverity = 'blocking' | 'decision-required' | 'advisory';

export interface PreflightDiagnosticItem {
	readonly source: 'content' | 'media' | 'sync' | 'config';
	readonly code: string;
	readonly severity: PreflightDiagnosticSeverity;
	readonly message: string;
	readonly line?: number;
	readonly refId?: string;
	readonly vaultPath?: PosixRelativePath;
}

export interface UnresolvedPrivateLinkItem {
	readonly refId: string;
	readonly rawText: string;
	readonly message: string;
	readonly lines: readonly number[];
}

export interface SiteProfileSummary {
	readonly profileId: string;
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly publishMode: 'direct' | 'pr';
}

export interface WorkflowContextSummary {
	readonly activeSourcePath: PosixRelativePath | null;
	readonly protectedNoteReason: string | null;
	readonly profile: AstroSiteProfileV1 | null;
	readonly availableProfiles: readonly SiteProfileSummary[];
	readonly settingsCorruptedReason: string | null;
	readonly isLegacyV3Settings: boolean;
	readonly hasPat: boolean;
	readonly existingRecord: PublicationIndexRecordV2 | null;
	readonly legacyQueueWarning: string | null;
	readonly recoveredFromBackup: boolean;
	readonly sourceChangedFromBaseline: boolean;
	readonly baselineShaShort: string | null;
	readonly syncAdvisory: string | null;
}

export interface PreparedPathMigration {
	readonly oldRemotePath: PosixRelativePath;
	readonly newRemotePath: PosixRelativePath;
	readonly oldFileStatus: RemoteMigrationOldFileStatus;
	readonly deleteOldEligible: boolean;
	readonly deleteOldIneligibleReason: string | null;
	readonly oldPathDisposition: OldPathDisposition;
	readonly expectedOldRemoteBlobSha: GitBlobSha1 | null;
}

export interface CompletedMigrationSummary {
	readonly oldRemotePath: PosixRelativePath;
	readonly newRemotePath: PosixRelativePath;
	readonly oldPathDisposition: OldPathDisposition;
	readonly oldPathDeleted: boolean;
}

export interface PreparedReviewData {
	readonly snapshot: PublishSnapshot;
	readonly processedContent: ProcessedContentResult;
	readonly processedAssets: readonly GitPublishAssetEntry[];
	readonly reusableAssetPaths: readonly PosixRelativePath[];
	readonly mediaDiagnostics: readonly MediaDiagnostic[];
	readonly diagnostics: readonly PreflightDiagnosticItem[];
	readonly remoteSync: RemoteSyncStatus;
	readonly isNoOp: boolean;
	readonly hasConflict: boolean;
	readonly conflictReason: string | null;
	readonly remoteDiffLines: readonly DiffLine[];
	readonly targetAdvancementNotice: boolean;
	readonly requiresExplicitOverwriteAck: boolean;
	readonly explicitOverwriteAcked: boolean;
	readonly appliedResolutions: Readonly<Record<string, UnresolvedRefAction>>;
	readonly migration: PreparedPathMigration | null;
	readonly safetyScan: OutboundSafetyScanResult;
	readonly repositoryVisibility: RepositoryVisibility;
	readonly repositoryVisibilityReason?: string;
}

export interface PublishConfirmationSummary {
	readonly session: PublishConfirmationSession;
	readonly profileId: string;
	readonly owner: string;
	readonly repo: string;
	readonly targetRepo: string;
	readonly contentDir: PosixRelativePath;
	readonly publishMode: 'direct' | 'pr';
	readonly actionLabel: 'Direct commit' | 'Create pull request' | 'Update pull request';
	readonly destinationSummary: string;
	readonly targetBranch: string;
	readonly repositoryVisibility: RepositoryVisibility;
	readonly repositoryVisibilityReason?: string;
	readonly existingPrNumber: number | null;
	readonly remoteNotePath: PosixRelativePath;
	readonly filesToWrite: readonly PosixRelativePath[];
	readonly filesToDelete: readonly PosixRelativePath[];
	readonly deleteOldRemotePath: PosixRelativePath | null;
	readonly migration: PreparedPathMigration | null;
	readonly snapshotHash: ContentSha256;
	readonly noteBlobSha1: GitBlobSha1;
	readonly safetyReviewFindings: readonly SafetyFinding[];
	readonly safetyReviewHash: ContentSha256;
	readonly safetyScanTruncated: boolean;
	readonly advisories: readonly PreflightDiagnosticItem[];
	readonly hasConflict: boolean;
	readonly conflictReason: string | null;
	readonly defaultCommitMessage: string;
	readonly defaultPrTitle: string;
	readonly deploymentTruthNotice: string;
}

export type CompletedPublishOutcome =
	| {
		readonly outcome: 'committed-direct';
		readonly commitSha: GitCommitSha1;
		readonly publishedBlobSha: GitBlobSha1;
		readonly commitUrl: string | null;
		readonly remotePath: PosixRelativePath;
		readonly updatedRecord: PublicationIndexRecordV2;
		readonly deploymentTruthNotice: string;
		readonly assetTransfer?: AssetTransferSummary;
		readonly migration?: CompletedMigrationSummary;
	}
	| {
		readonly outcome: 'committed-pr';
		readonly commitSha: GitCommitSha1;
		readonly publishedBlobSha: GitBlobSha1;
		readonly prNumber: number;
		readonly prBranch: string;
		readonly prHeadSha: GitCommitSha1;
		readonly prUrl: string | null;
		readonly remotePath: PosixRelativePath;
		readonly updatedRecord: PublicationIndexRecordV2;
		readonly deploymentTruthNotice: string;
		readonly assetTransfer?: AssetTransferSummary;
		readonly migration?: CompletedMigrationSummary;
	}
	| {
		readonly outcome: 'unchanged-noop';
		readonly remotePath: PosixRelativePath;
		readonly matchedBlobSha: GitBlobSha1;
		readonly updatedRecord: PublicationIndexRecordV2 | null;
		readonly summary: string;
		readonly assetTransfer?: AssetTransferSummary;
	}
	| {
		readonly outcome: 'reconciled-success';
		readonly summary: string;
		readonly remotePath: PosixRelativePath;
		readonly updatedRecord: PublicationIndexRecordV2 | null;
		readonly deploymentTruthNotice: string;
		readonly migration?: CompletedMigrationSummary;
	};

export type WorkflowViewState =
	| {
		readonly kind: 'empty';
		readonly context: WorkflowContextSummary;
	}
	| {
		readonly kind: 'idle';
		readonly context: WorkflowContextSummary;
		readonly activeSourcePath: PosixRelativePath;
	}
	| {
		readonly kind: 'unsaved-buffer';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
		readonly unsavedViews: readonly string[];
	}
	| {
		readonly kind: 'preparing';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
	}
	| {
		readonly kind: 'preflight-blocked';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
		readonly snapshot: PublishSnapshot | null;
		readonly processedContent: ProcessedContentResult | null;
		readonly processedAssets: readonly GitPublishAssetEntry[];
		readonly mediaDiagnostics: readonly MediaDiagnostic[];
		readonly diagnostics: readonly PreflightDiagnosticItem[];
		readonly unresolvedPrivateLinks: readonly UnresolvedPrivateLinkItem[];
		readonly appliedResolutions: Readonly<Record<string, UnresolvedRefAction>>;
	}
	| {
		readonly kind: 'review-ready';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
		readonly review: PreparedReviewData;
	}
	| {
		readonly kind: 'confirming';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
		readonly review: PreparedReviewData;
		readonly confirmation: PublishConfirmationSummary;
	}
	| {
		readonly kind: 'publishing';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
		readonly review: PreparedReviewData;
		readonly progress?: PublishProgressEvent;
	}
	| {
		readonly kind: 'stale';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
		readonly driftedPaths: readonly PosixRelativePath[];
		readonly review: PreparedReviewData;
	}
	| {
		readonly kind: 'reconciling';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
		readonly pendingPublish: PendingPublishIntentV1;
	}
	| {
		readonly kind: 'reconciliation-required';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
		readonly pendingPublish: PendingPublishIntentV1;
		readonly reason: string;
		readonly historyUrl: string;
		readonly pagesFetched: number;
		readonly commitsScanned: number;
		readonly actionError: string | null;
	}
	| {
		readonly kind: 'index-corrupted';
		readonly context: WorkflowContextSummary;
		readonly primaryError: string;
		readonly backupError: string | null;
		readonly actionError: string | null;
	}
	| {
		readonly kind: 'completed';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath;
		readonly result: CompletedPublishOutcome;
	}
	| {
		readonly kind: 'error';
		readonly context: WorkflowContextSummary;
		readonly sourcePath: PosixRelativePath | null;
		readonly summary: string;
		readonly unchangedMessage: string;
		readonly retryable: boolean;
	};

export interface PublishWorkflowCoordinatorDeps {
	readonly vault: VaultSourcePort;
	readonly siteProfileService: SiteProfileService;
	readonly indexService: LocalPublicationIndexPort;
	readonly contentPipeline: ContentPipeline;
	readonly mediaPipeline: MediaPipeline;
	readonly gitProvider: GitProviderPort;
	readonly secretStore: SecretCredentialPort;
	readonly confirmationRegistry: ConfirmationSessionRegistry;
	readonly clock: ClockPort;
	readonly uuidFactory?: () => string;
	readonly gitObserver?: GitHubObservationPort;
	readonly beaconTransport?: ReleaseBeaconTransportPort;
}

export type WorkflowStateListener = (state: WorkflowViewState) => void;
export type ObservationSnapshotListener = (snapshot: DeploymentObservationSnapshot) => void;

export type BatchNoteClassification = 'ready' | 'conflict' | 'unchanged' | 'blocked';

export interface BatchPreparedNote {
	readonly localPath: PosixRelativePath;
	readonly targetNotePath: PosixRelativePath | null;
	readonly slug: string | null;
	readonly classification: BatchNoteClassification;
	readonly snapshot: PublishSnapshot | null;
	readonly processedContent: ProcessedContentResult | null;
	readonly processedAssets: readonly GitPublishAssetEntry[];
	readonly reusableAssetPaths: readonly PosixRelativePath[];
	readonly deduplicatedAssetPaths: readonly PosixRelativePath[];
	readonly existingRecord: PublicationIndexRecordV2 | null;
	readonly remoteSync: RemoteSyncStatus | null;
	readonly conflictReason: string | null;
	readonly explicitOverwriteAcked: boolean;
	readonly openPrAdvisory: string | null;
	readonly syncAdvisory: string | null;
	readonly diagnostics: readonly PreflightDiagnosticItem[];
	readonly rawBytes: number;
	readonly derivedBytes: number;
	readonly migration: PreparedPathMigration | null;
	readonly safetyReviewFindings: readonly SafetyFinding[];
	readonly intraBatchLinkCount?: number;
	readonly blockedByExcludedBatchLink?: boolean;
	readonly resolvedLegacyBaseLocalPaths?: readonly PosixRelativePath[];
}

export interface BatchPreparedSummary {
	readonly totalSelected: number;
	readonly readyCount: number;
	readonly conflictCount: number;
	readonly unchangedCount: number;
	readonly blockedCount: number;
	readonly totalAssetPaths: number;
	readonly uploadAssetBlobs: number;
	readonly reusableRemoteBlobs: number;
	readonly deduplicatedWithinBatch: number;
	readonly totalMarkdownBytes: number;
	readonly totalMediaBytes: number;
	readonly estimatedUploadBytes: number;
	readonly rotatedImageCount: number;
}

export interface BatchPreparedReview {
	readonly profile: AstroSiteProfileV1;
	readonly baseCommitSha: GitCommitSha1 | null;
	readonly baseTreeSha: GitCommitSha1 | null;
	readonly isEmptyRepository: boolean;
	readonly repositoryVisibility: RepositoryVisibility;
	readonly repositoryVisibilityReason?: string;
	readonly notes: readonly BatchPreparedNote[];
	readonly summary: BatchPreparedSummary;
	readonly advisories: readonly PreflightDiagnosticItem[];
	readonly baseSlugMapSnapshot: ReadonlyMap<string, string>;
}

export interface BatchConfirmationSummary {
	readonly session: PublishConfirmationSession;
	readonly profileId: string;
	readonly owner: string;
	readonly repo: string;
	readonly targetRepo: string;
	readonly contentDir: PosixRelativePath;
	readonly targetBranch: string;
	readonly publishMode: 'direct' | 'pr';
	readonly actionLabel: 'Direct batch commit' | 'Create batch pull request';
	readonly destinationSummary: string;
	readonly repositoryVisibility: RepositoryVisibility;
	readonly repositoryVisibilityReason?: string;
	readonly batchSnapshotHash: ContentSha256;
	readonly safetyReviewFindings: readonly SafetyFinding[];
	readonly safetyReviewHash: ContentSha256;
	readonly safetyScanTruncated: boolean;
	readonly notesToPublish: readonly BatchPreparedNote[];
	readonly includedConflictPaths: readonly PosixRelativePath[];
	readonly skippedNotes: readonly BatchPreparedNote[];
	readonly filesToWrite: readonly PosixRelativePath[];
	readonly filesToDelete: readonly PosixRelativePath[];
	readonly deleteEntries: readonly RemotePathDeletionEntry[];
	readonly migratedNotes: readonly {
		readonly localPath: PosixRelativePath;
		readonly oldRemotePath: PosixRelativePath;
		readonly newRemotePath: PosixRelativePath;
		readonly oldPathDisposition: OldPathDisposition;
		readonly expectedOldRemoteBlobSha: GitBlobSha1 | null;
	}[];
	readonly assetCounts: {
		readonly totalAssetPaths: number;
		readonly uploadBlobs: number;
		readonly reusableRemoteBlobs: number;
		readonly deduplicatedWithinBatch: number;
	};
	readonly advisories: readonly PreflightDiagnosticItem[];
	readonly defaultCommitMessage: string;
	readonly defaultPrTitle: string;
	readonly deploymentTruthNotice: string;
	readonly baseSlugMapSnapshot: ReadonlyMap<string, string>;
}

export interface BatchCompletedOutcome {
	readonly mode: 'direct' | 'pr';
	readonly commitSha: GitCommitSha1;
	readonly commitUrl: string | null;
	readonly prNumber: number | null;
	readonly prBranch: string | null;
	readonly prUrl: string | null;
	readonly publishedPaths: readonly PosixRelativePath[];
	readonly publishedRemotePaths: readonly PosixRelativePath[];
	readonly skippedNotes: readonly {
		readonly localPath: PosixRelativePath;
		readonly classification: BatchNoteClassification;
		readonly reason: string;
	}[];
	readonly assetTransfer: BatchAssetTransferSummary;
	readonly deploymentTruthNotice: string;
	readonly migrations?: readonly (CompletedMigrationSummary & { readonly localPath: PosixRelativePath })[];
}

export type BatchWorkflowState =
	| { readonly kind: 'idle' }
	| {
		readonly kind: 'preparing';
		readonly profile: AstroSiteProfileV1;
		readonly currentIndex: number;
		readonly totalCount: number;
		readonly currentPath: PosixRelativePath | null;
	}
	| {
		readonly kind: 'review-ready';
		readonly review: BatchPreparedReview;
	}
	| {
		readonly kind: 'confirming';
		readonly review: BatchPreparedReview;
		readonly confirmation: BatchConfirmationSummary;
	}
	| {
		readonly kind: 'publishing';
		readonly review: BatchPreparedReview;
		readonly confirmation: BatchConfirmationSummary;
		readonly progress: BatchPublishProgressEvent | null;
	}
	| {
		readonly kind: 'stale';
		readonly review: BatchPreparedReview;
		readonly driftedPaths: readonly PosixRelativePath[];
		readonly reason: string;
	}
	| {
		readonly kind: 'reconciling';
		readonly profile: AstroSiteProfileV1;
		readonly pendingPublish: PendingPublishIntentV1;
		readonly pendingRecords: readonly PublicationIndexRecordV2[];
		readonly reason: string;
	}
	| {
		readonly kind: 'reconciliation-required';
		readonly profile: AstroSiteProfileV1;
		readonly pendingPublish: PendingPublishIntentV1;
		readonly pendingRecords: readonly PublicationIndexRecordV2[];
		readonly reason: string;
		readonly historyUrl: string;
		readonly pagesFetched: number;
		readonly commitsScanned: number;
		readonly actionError: string | null;
	}
	| {
		readonly kind: 'completed';
		readonly outcome: BatchCompletedOutcome;
	}
	| {
		readonly kind: 'error';
		readonly summary: string;
		readonly unchangedMessage: string;
		readonly retryable: boolean;
	}
	| {
		readonly kind: 'index-corrupted';
		readonly primaryError: string;
		readonly backupError: string | null;
		readonly actionError: string | null;
	};

export type BatchWorkflowStateListener = (state: BatchWorkflowState) => void;

export interface BatchSnapshotHashNoteInput {
	readonly sourcePath: PosixRelativePath;
	readonly sourceSha256: ContentSha256;
	readonly remotePath: PosixRelativePath;
	readonly noteSha256: ContentSha256;
	readonly noteGitBlobSha1: GitBlobSha1;
	readonly assets: readonly {
		readonly vaultPath: PosixRelativePath;
		readonly assetSha256: ContentSha256;
		readonly targetRepoPath: PosixRelativePath;
		readonly outputSha256: ContentSha256;
		readonly gitBlobSha1: GitBlobSha1;
	}[];
	readonly migration?: RemoteMigrationPayloadInfo;
}

export async function computeBatchSnapshotHash(
	profile: AstroSiteProfileV1,
	notes: readonly BatchSnapshotHashNoteInput[],
): Promise<ContentSha256> {
	const hasAnyMigration = notes.some((note) => note.migration !== undefined);
	const sortedNotes = [...notes]
		.sort((left, right) => (left.sourcePath < right.sourcePath ? -1 : left.sourcePath > right.sourcePath ? 1 : 0))
		.map((note) => {
			const base = {
				sourcePath: note.sourcePath,
				sourceSha256: note.sourceSha256,
				remotePath: note.remotePath,
				noteSha256: note.noteSha256,
				noteGitBlobSha1: note.noteGitBlobSha1,
				assets: [...note.assets]
					.sort((left, right) => (left.targetRepoPath < right.targetRepoPath ? -1 : left.targetRepoPath > right.targetRepoPath ? 1 : 0))
					.map((asset) => ({
						vaultPath: asset.vaultPath,
						assetSha256: asset.assetSha256,
						targetRepoPath: asset.targetRepoPath,
						outputSha256: asset.outputSha256,
						gitBlobSha1: asset.gitBlobSha1,
					})),
			};
			if (!hasAnyMigration) {
				return base;
			}
			return {
				...base,
				migration: note.migration !== undefined
					? {
						oldRemotePath: note.migration.oldRemotePath,
						newRemotePath: note.migration.newRemotePath,
						oldPathDisposition: note.migration.oldPathDisposition,
						expectedOldRemoteBlobSha: note.migration.oldPathDisposition === 'delete-old'
							? note.migration.expectedOldRemoteBlobSha
							: null,
					}
					: null,
			};
		});
	const canonical = JSON.stringify({
		schema: hasAnyMigration ? 'baukasten-batch-snapshot-v2' : 'baukasten-batch-snapshot-v1',
		destination: {
			profileId: profile.profileId,
			targetRepo: profile.targetRepo,
			targetBranch: profile.targetBranch,
			publishMode: profile.publishMode,
			contentDir: profile.contentDir,
			assetsDir: profile.assetsDir,
			siteBase: profile.siteBase,
		},
		notes: sortedNotes,
	});
	return sha256Text(canonical);
}

function computeSingleMigrationSnapshotHash(
	sourceSha256: ContentSha256,
	migration: PreparedPathMigration | null,
): ContentSha256 {
	if (migration === null) {
		return sourceSha256;
	}
	return sha256TextSync(JSON.stringify({
		schema: 'baukasten-single-migration-snapshot-v1',
		sourceSha256,
		oldRemotePath: migration.oldRemotePath,
		newRemotePath: migration.newRemotePath,
		oldPathDisposition: migration.oldPathDisposition,
		expectedOldRemoteBlobSha: migration.oldPathDisposition === 'delete-old'
			? migration.expectedOldRemoteBlobSha
			: null,
	}));
}

function buildDeleteOldIneligibleReason(
	oldFileStatus: RemoteMigrationOldFileStatus,
	contentDir: PosixRelativePath,
	claimedByOtherPending: boolean,
	exceedsFileCap: boolean,
): string | null {
	const safeOld = stripBidiAndControlChars(oldFileStatus.oldRemotePath);
	const safeContentDir = stripBidiAndControlChars(contentDir);
	if (oldFileStatus.status === 'outside-content-dir') {
		return `Old remote file "${safeOld}" is outside the active content directory ("${safeContentDir}") or uses an unsupported path, so automatic deletion is disabled.`;
	}
	if (oldFileStatus.status === 'missing') {
		return `Old remote file "${safeOld}" is already absent on GitHub; nothing needs to be deleted.`;
	}
	if (oldFileStatus.status === 'non-regular') {
		return `Old remote file "${safeOld}" is not a verified regular 100644 Markdown file, so automatic deletion is disabled.`;
	}
	if (oldFileStatus.status === 'untracked-baseline') {
		return `No last merged baseline hash is recorded for "${safeOld}", so automatic deletion is disabled.`;
	}
	if (oldFileStatus.status === 'present-drifted') {
		return `Old remote file "${safeOld}" was modified externally on GitHub since the last published baseline; remove or reconcile it manually instead.`;
	}
	if (claimedByOtherPending) {
		return `Another tracked note's pending publication or migration targets "${safeOld}", so automatic deletion is disabled.`;
	}
	if (exceedsFileCap) {
		return `Deleting "${safeOld}" in the same commit would exceed the ${MAX_BATCH_TOTAL_FILES}-file limit.`;
	}
	if (oldFileStatus.remoteBlobSha === null) {
		return `Old remote file "${safeOld}" has no verified blob hash, so automatic deletion is disabled.`;
	}
	return null;
}

export function formatOldRemoteFileStatusText(status: RemoteMigrationOldFileStatus): string {
	switch (status.status) {
		case 'present-clean':
			return status.remoteBlobSha !== null
				? `Matches last published baseline (${status.remoteBlobSha.slice(0, 8)})`
				: 'Matches last published baseline';
		case 'present-drifted':
			return 'Modified externally on GitHub since last published baseline';
		case 'missing':
			return 'Already absent on GitHub';
		case 'outside-content-dir':
			return 'Outside active content directory';
		case 'non-regular':
			return 'Not a verified regular Markdown file';
		case 'untracked-baseline':
			return 'No merged baseline hash recorded';
	}
}

function buildPreparedPathMigration(input: {
	readonly oldRemotePath: PosixRelativePath;
	readonly newRemotePath: PosixRelativePath;
	readonly oldFileStatus: RemoteMigrationOldFileStatus;
	readonly contentDir: PosixRelativePath;
	readonly claimedByOtherPending: boolean;
	readonly exceedsFileCap: boolean;
}): PreparedPathMigration {
	const ineligibleReason = buildDeleteOldIneligibleReason(
		input.oldFileStatus,
		input.contentDir,
		input.claimedByOtherPending,
		input.exceedsFileCap,
	);
	return {
		oldRemotePath: input.oldRemotePath,
		newRemotePath: input.newRemotePath,
		oldFileStatus: input.oldFileStatus,
		deleteOldEligible: ineligibleReason === null,
		deleteOldIneligibleReason: ineligibleReason,
		oldPathDisposition: 'keep-old',
		expectedOldRemoteBlobSha: null,
	};
}

function sortDeletePins(pins: readonly PublishConfirmationDeletePin[]): PublishConfirmationDeletePin[] {
	return [...pins].sort((left, right) => (
		left.repoPath < right.repoPath ? -1 : left.repoPath > right.repoPath ? 1 : 0
	));
}

const batchTextEncoder = new TextEncoder();

function normSlugLookupKey(value: string): string {
	return value.normalize('NFC').toLowerCase();
}

function stripMdExt(value: string): string {
	return value.length > 3 && value.slice(-3).toLowerCase() === '.md'
		? value.slice(0, -3)
		: value;
}

function hasNonDotfileMdExt(value: string): boolean {
	const base = posixBasename(value);
	const dotIndex = base.lastIndexOf('.');
	return dotIndex > 0 && base.slice(dotIndex).toLowerCase() === '.md';
}

function slugMapsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
	if (a.size !== b.size) {
		return false;
	}
	for (const [key, value] of a.entries()) {
		if (!b.has(key) || b.get(key) !== value) {
			return false;
		}
	}
	return true;
}

function buildTargetToLocalPathsIndex(
	entries: readonly { readonly localPath: PosixRelativePath }[],
): ReadonlyMap<string, readonly PosixRelativePath[]> {
	const map = new Map<string, PosixRelativePath[]>();
	const add = (rawKey: string, localPath: PosixRelativePath): void => {
		const k = normSlugLookupKey(rawKey);
		const list = map.get(k);
		if (list) {
			if (!list.includes(localPath)) {
				list.push(localPath);
			}
		} else {
			map.set(k, [localPath]);
		}
	};
	for (const entry of entries) {
		add(entry.localPath, entry.localPath);
		add(stripMdExt(entry.localPath), entry.localPath);
		add(posixBasename(entry.localPath), entry.localPath);
		add(stripMdExt(posixBasename(entry.localPath)), entry.localPath);
	}
	return map;
}

function extractWikilinkNoteTarget(refId: string): string {
	const inner = refId.startsWith('wikilink:') ? refId.slice('wikilink:'.length) : refId;
	const pipeIdx = inner.indexOf('|');
	const targetPart = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim();
	const hashIdx = targetPart.indexOf('#');
	return (hashIdx === -1 ? targetPart : targetPart.slice(0, hashIdx)).trim();
}

const AMBIGUOUS_BATCH_CONFLICT_REASONS: ReadonlySet<string> = new Set([
	'MERGE_COMMIT_UNREACHABLE',
	'PR_BRANCH_DELETED',
	'PR_BRANCH_EXTERNAL_MODIFICATION',
	'REMOTE_CASE_VARIANT_PATH_COLLISION',
	'OPEN_PR_PATH_CHANGE_BLOCKED',
]);

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) {
		return false;
	}
	for (let index = 0; index < a.length; index += 1) {
		if (a[index] !== b[index]) {
			return false;
		}
	}
	return true;
}

function stringRecordsEqual(
	a: Readonly<Record<string, string>>,
	b: Readonly<Record<string, string>>,
): boolean {
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) {
		return false;
	}
	for (const key of aKeys) {
		if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) {
			return false;
		}
	}
	return true;
}

function isBatchActiveLockState(kind: BatchWorkflowState['kind']): boolean {
	return (
		kind === 'preparing'
		|| kind === 'review-ready'
		|| kind === 'confirming'
		|| kind === 'publishing'
		|| kind === 'reconciling'
	);
}

function isBatchObservationLockedState(kind: BatchWorkflowState['kind']): boolean {
	return (
		kind === 'preparing'
		|| kind === 'review-ready'
		|| kind === 'confirming'
		|| kind === 'publishing'
		|| kind === 'reconciling'
		|| kind === 'reconciliation-required'
		|| kind === 'index-corrupted'
	);
}

function stripAssetBytesFromBatchReview(review: BatchPreparedReview): BatchPreparedReview {
	const empty = new Uint8Array(0);
	return {
		...review,
		notes: review.notes.map((note) => ({
			...note,
			processedAssets: note.processedAssets.map((asset) => ({
				...asset,
				outputBytes: empty,
			})),
		})),
	};
}

function collectUniqueBatchAssets(
	notes: readonly BatchPreparedNote[],
): readonly GitPublishAssetEntry[] {
	const byRepoPath = new Map<string, GitPublishAssetEntry>();
	for (const note of notes) {
		for (const asset of note.processedAssets) {
			if (!byRepoPath.has(asset.targetRepoPath)) {
				byRepoPath.set(asset.targetRepoPath, asset);
			}
		}
	}
	return Array.from(byRepoPath.values()).sort((left, right) => (
		left.targetRepoPath < right.targetRepoPath ? -1 : left.targetRepoPath > right.targetRepoPath ? 1 : 0
	));
}

function computeBatchAssetStats(
	notes: readonly BatchPreparedNote[],
	allowRemoteReuse: boolean,
): {
	readonly totalAssetPaths: number;
	readonly uploadAssetBlobs: number;
	readonly reusableRemoteBlobs: number;
	readonly deduplicatedWithinBatch: number;
	readonly totalMediaBytes: number;
	readonly uploadBytes: number;
	readonly totalMarkdownBytes: number;
	readonly rotatedImageCount: number;
} {
	const uniqueAssets = collectUniqueBatchAssets(notes);
	const reusablePathSet = new Set<string>();
	if (allowRemoteReuse) {
		for (const note of notes) {
			for (const p of note.reusableAssetPaths) {
				reusablePathSet.add(p);
			}
		}
	}
	let totalMarkdownBytes = 0;
	for (const note of notes) {
		totalMarkdownBytes += note.derivedBytes;
	}
	let totalMediaBytes = 0;
	let uploadBytes = totalMarkdownBytes;
	let uploadAssetBlobs = 0;
	let reusableRemoteBlobs = 0;
	let deduplicatedWithinBatch = 0;
	let rotatedImageCount = 0;
	const uploadedDigests = new Set<string>();
	const seenRotatedSources = new Set<string>();

	for (const asset of uniqueAssets) {
		totalMediaBytes += asset.outputBytes.byteLength;
		if (asset.transformKind === 'oriented-srgb-reencode' && !seenRotatedSources.has(asset.sourceVaultPath)) {
			seenRotatedSources.add(asset.sourceVaultPath);
			rotatedImageCount += 1;
		}
		if (allowRemoteReuse && reusablePathSet.has(asset.targetRepoPath)) {
			reusableRemoteBlobs += 1;
			continue;
		}
		if (uploadedDigests.has(asset.gitBlobSha1)) {
			deduplicatedWithinBatch += 1;
			continue;
		}
		uploadedDigests.add(asset.gitBlobSha1);
		uploadAssetBlobs += 1;
		uploadBytes += asset.outputBytes.byteLength;
	}

	return {
		totalAssetPaths: uniqueAssets.length,
		uploadAssetBlobs,
		reusableRemoteBlobs,
		deduplicatedWithinBatch,
		totalMediaBytes,
		uploadBytes,
		totalMarkdownBytes,
		rotatedImageCount,
	};
}

function recordBaselineMatches(
	expected: PublicationIndexRecordV2 | null,
	actual: PublicationIndexRecordV2 | null,
): boolean {
	if (actual?.pendingPublish !== undefined) {
		return false;
	}
	if (expected === null && actual === null) {
		return true;
	}
	if (expected === null || actual === null) {
		return false;
	}
	return (
		expected.profileId === actual.profileId
		&& expected.targetRepo === actual.targetRepo
		&& expected.targetBranch === actual.targetBranch
		&& expected.remotePath === actual.remotePath
		&& expected.lastMergedBlobSha === actual.lastMergedBlobSha
		&& expected.lastSubmittedBlobSha === actual.lastSubmittedBlobSha
		&& expected.lastCommitSha === actual.lastCommitSha
		&& expected.lastPrNumber === actual.lastPrNumber
		&& expected.prBranch === actual.prBranch
		&& expected.prHeadSha === actual.prHeadSha
	);
}

interface StoredSessionVerifiedEntry extends SessionVerifiedEntry {
	readonly siteOriginUrl: string;
	readonly siteBase: string;
	readonly beaconRelativePath: BeaconRelativePath;
}

interface DeploymentObservationEntry {
	readonly profileId: string;
	readonly ciBySha: Map<string, CiObservationResult>;
	readonly liveBySha: Map<string, LiveVerificationResult>;
	lastVerifiedInSession?: StoredSessionVerifiedEntry;
	lastVerifiedEvidence?: VerifiedLiveEvidenceV2;
	persistenceStatus: 'idle' | 'persisted' | 'failed';
	persistenceWarning: string | null;
}

interface ObservationPin {
	readonly targetVersion: number;
	readonly recordKey: string;
	readonly profileId: string;
	readonly targetKind: 'merged-commit' | 'pr-head';
	readonly commitSha: GitCommitSha1;
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly remotePath: string;
	readonly siteBase: string;
	readonly environment: string;
	readonly siteOriginUrl: string;
	readonly beaconRelativePath: BeaconRelativePath | null;
	readonly enabled: boolean;
}

interface ActiveConfirmationHandle {
	readonly sessionId: string;
	readonly profileId: string;
	readonly destination: PublishConfirmationDestination;
	readonly snapshotHash: ContentSha256;
	readonly artifactPins: readonly PublishConfirmationArtifactPin[];
	readonly deletePins: readonly PublishConfirmationDeletePin[];
	readonly safetyReviewHash?: ContentSha256;
}

function profilesMatchForPublish(a: AstroSiteProfileV1, b: AstroSiteProfileV1): boolean {
	return (
		a.profileId === b.profileId
		&& a.targetRepo === b.targetRepo
		&& a.targetBranch === b.targetBranch
		&& a.publishMode === b.publishMode
		&& a.contentDir === b.contentDir
		&& a.assetMode === b.assetMode
		&& a.assetsDir === b.assetsDir
		&& a.siteBase === b.siteBase
		&& a.calloutMode === b.calloutMode
		&& stringArraysEqual(a.frontmatterImageKeys, b.frontmatterImageKeys)
		&& stringRecordsEqual(a.frontmatterFieldMap, b.frontmatterFieldMap)
	);
}

function toProfileSummaries(profiles: readonly AstroSiteProfileV1[]): readonly SiteProfileSummary[] {
	return profiles.map((profile) => ({
		profileId: profile.profileId,
		targetRepo: profile.targetRepo,
		targetBranch: profile.targetBranch,
		publishMode: profile.publishMode,
	}));
}

function isObservationLockedState(kind: WorkflowStateKind): boolean {
	return (
		kind === 'empty'
		|| kind === 'preparing'
		|| kind === 'confirming'
		|| kind === 'publishing'
		|| kind === 'reconciling'
		|| kind === 'reconciliation-required'
		|| kind === 'index-corrupted'
	);
}

function computeObservationFingerprint(state: WorkflowViewState): string {
	const ctx = state.context;
	const rec = ctx.existingRecord;
	const profile = ctx.profile;
	const dv = profile?.deploymentVerification;
	return JSON.stringify([
		ctx.activeSourcePath,
		profile?.profileId ?? null,
		profile?.targetRepo ?? null,
		profile?.targetBranch ?? null,
		profile?.siteBase ?? null,
		rec?.remotePath ?? null,
		rec?.lastCommitSha ?? null,
		rec?.lastPrNumber ?? null,
		rec?.prBranch ?? null,
		rec?.prHeadSha ?? null,
		rec?.pendingPublish?.intentId ?? null,
		dv?.enabled ?? null,
		dv?.provider ?? null,
		dv?.siteOriginUrl ?? null,
		dv?.githubEnvironment ?? null,
		dv?.beaconRelativePath ?? null,
	]);
}

function toPublicSessionVerified(entry: StoredSessionVerifiedEntry | undefined): SessionVerifiedEntry | undefined {
	if (!entry) {
		return undefined;
	}
	return {
		commitSha: entry.commitSha,
		targetRepo: entry.targetRepo,
		targetBranch: entry.targetBranch,
		remotePath: entry.remotePath,
		environment: entry.environment,
		environmentUrl: entry.environmentUrl,
		beaconUrl: entry.beaconUrl,
		verifiedAt: entry.verifiedAt,
		...(entry.releaseId !== undefined ? { releaseId: entry.releaseId } : {}),
		...(entry.builtAt !== undefined ? { builtAt: entry.builtAt } : {}),
		treeShaVerified: entry.treeShaVerified,
	};
}

function buildEmptyContext(): WorkflowContextSummary {
	return {
		activeSourcePath: null,
		protectedNoteReason: null,
		profile: null,
		availableProfiles: [],
		settingsCorruptedReason: null,
		isLegacyV3Settings: false,
		hasPat: false,
		existingRecord: null,
		legacyQueueWarning: null,
		recoveredFromBackup: false,
		sourceChangedFromBaseline: false,
		baselineShaShort: null,
		syncAdvisory: null,
	};
}

function buildConfirmationDestination(
	profile: AstroSiteProfileV1,
	repositoryVisibility?: RepositoryVisibility,
): PublishConfirmationDestination {
	const parts = profile.targetRepo.split('/');
	return {
		owner: parts[0] ?? '',
		repo: parts[1] ?? '',
		targetBranch: profile.targetBranch,
		publishMode: profile.publishMode,
		contentDir: profile.contentDir,
		assetsDir: profile.assetsDir,
		...(repositoryVisibility !== undefined ? { repositoryVisibility } : {}),
	};
}

function mapSafetyFindingsToDiagnostics(findings: readonly SafetyFinding[]): PreflightDiagnosticItem[] {
	return findings.map((finding) => ({
		source: 'content',
		code: finding.category,
		severity: finding.severity === 'blocking' ? 'blocking' : 'advisory',
		message: finding.summary,
		...(finding.line !== undefined ? { line: finding.line } : {}),
	}));
}

function verifyAcknowledgedSafetyFindingIds(
	requiredFindings: readonly SafetyFinding[],
	acknowledgedIds: unknown,
): { readonly ok: true; readonly ids: readonly string[] } | { readonly ok: false; readonly error: string } {
	if (!Array.isArray(acknowledgedIds)) {
		return { ok: false, error: 'acknowledgedSafetyFindingIds must be an array.' };
	}
	const requiredSet = new Set(requiredFindings.map((finding) => finding.id));
	const ackSet = new Set<string>();
	for (const rawId of acknowledgedIds as readonly unknown[]) {
		if (typeof rawId !== 'string' || !requiredSet.has(rawId) || ackSet.has(rawId)) {
			return {
				ok: false,
				error: 'Pre-publication safety warning acknowledgements do not match the reviewed findings.',
			};
		}
		ackSet.add(rawId);
	}
	if (ackSet.size !== requiredSet.size) {
		return {
			ok: false,
			error: 'Explicit acknowledgement is required for every pre-publication privacy warning before publishing.',
		};
	}
	return { ok: true, ids: Array.from(ackSet) };
}

function buildArtifactPins(
	remoteNotePath: PosixRelativePath,
	noteSha256: ContentSha256,
	noteGitBlobSha1: GitBlobSha1,
	assets: readonly GitPublishAssetEntry[],
): PublishConfirmationArtifactPin[] {
	const pins: PublishConfirmationArtifactPin[] = [
		{
			repoPath: remoteNotePath,
			contentSha256: noteSha256,
			gitBlobSha1: noteGitBlobSha1,
		},
	];
	for (const asset of assets) {
		pins.push({
			repoPath: asset.targetRepoPath,
			contentSha256: asset.outputSha256,
			gitBlobSha1: asset.gitBlobSha1,
		});
	}
	return pins;
}

function buildHistoryUrl(pending: PendingPublishIntentV1): string {
	const branch = pending.publishMode === 'pr' && pending.prBranch
		? pending.prBranch
		: pending.targetBranch;
	const parts = pending.targetRepo.split('/');
	const owner = encodeURIComponent(parts[0] ?? '');
	const repo = encodeURIComponent(parts[1] ?? '');
	const encodedBranch = branch.split('/').map((segment) => encodeURIComponent(segment)).join('/');
	const candidate = `https://github.com/${owner}/${repo}/commits/${encodedBranch}`;
	return isSafeHttpsUrl(candidate, 'github.com') ? candidate : 'https://github.com';
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}

function computeLegacyQueueWarning(rawLegacyData: unknown): string | null {
	if (typeof rawLegacyData !== 'object' || rawLegacyData === null) {
		return null;
	}
	if ('queue' in rawLegacyData && isUnknownArray(rawLegacyData.queue) && rawLegacyData.queue.length > 0) {
		return `Archived legacy queue data (${rawLegacyData.queue.length} historical item(s)) was preserved in plugin data; active publishing uses the current local index.`;
	}
	return 'Archived legacy plugin settings were preserved safely; review and save your Astro site profile to migrate.';
}

function mapContentDiagnostics(diagnostics: readonly ContentDiagnostic[]): PreflightDiagnosticItem[] {
	return diagnostics.map((diag) => ({
		source: 'content',
		code: diag.code,
		severity: diag.code === 'PRIVATE_WIKILINK'
			? 'decision-required'
			: diag.severity,
		message: diag.message,
		...(diag.line !== undefined ? { line: diag.line } : {}),
		...(diag.refId !== undefined ? { refId: diag.refId } : {}),
		...(diag.vaultPath !== undefined ? { vaultPath: diag.vaultPath } : {}),
	}));
}

function mapMediaDiagnostics(diagnostics: readonly MediaDiagnostic[]): PreflightDiagnosticItem[] {
	return diagnostics.map((diag) => ({
		source: 'media',
		code: diag.code,
		severity: diag.severity,
		message: diag.message,
		vaultPath: diag.vaultPath,
	}));
}

function extractUnresolvedPrivateLinks(diagnostics: readonly ContentDiagnostic[]): UnresolvedPrivateLinkItem[] {
	const byRefId = new Map<string, { rawText: string; message: string; lines: number[] }>();
	for (const diag of diagnostics) {
		if (diag.code !== 'PRIVATE_WIKILINK' || !diag.refId) {
			continue;
		}
		const rawInner = diag.refId.startsWith('wikilink:')
			? diag.refId.slice('wikilink:'.length)
			: diag.refId;
		const existing = byRefId.get(diag.refId);
		if (existing) {
			if (diag.line !== undefined && !existing.lines.includes(diag.line)) {
				existing.lines.push(diag.line);
			}
		} else {
			byRefId.set(diag.refId, {
				rawText: `[[${rawInner}]]`,
				message: diag.message,
				lines: diag.line !== undefined ? [diag.line] : [],
			});
		}
	}

	const items: UnresolvedPrivateLinkItem[] = [];
	for (const [refId, entry] of byRefId.entries()) {
		items.push({
			refId,
			rawText: entry.rawText,
			message: entry.message,
			lines: entry.lines,
		});
	}
	return items;
}

function formatConflictExplanation(conflictReason: string | undefined): string {
	switch (conflictReason) {
		case 'REMOTE_FILE_ALREADY_EXISTS':
			return 'A file already exists at the target repository path with no matching local baseline.';
		case 'REMOTE_BASELINE_DRIFT':
			return 'The remote target file was modified externally since the last recorded baseline.';
		case 'POST_MERGE_EXTERNAL_MODIFICATION_DETECTED':
			return 'The pull request was merged, and the target branch was subsequently modified externally.';
		case 'MERGE_COMMIT_UNREACHABLE':
			return 'The merged pull request commit could not be verified on GitHub.';
		case 'PR_BRANCH_DELETED':
			return 'The tracked pull request branch was deleted on GitHub.';
		case 'PR_BRANCH_EXTERNAL_MODIFICATION':
			return 'The open pull request branch contains external commits not recorded locally.';
		case 'REMOTE_CASE_VARIANT_PATH_COLLISION':
			return 'A file with the same path using different letter casing already exists on GitHub; resolve the casing conflict before publishing.';
		case 'OPEN_PR_PATH_CHANGE_BLOCKED':
			return 'An open pull request already exists for this note. Merge or close the open pull request before changing its remote path.';
		default:
			return 'Remote repository state differs from the expected local baseline.';
	}
}

export class PublishWorkflowCoordinator {
	private state: WorkflowViewState = {
		kind: 'empty',
		context: buildEmptyContext(),
	};

	private batchState: BatchWorkflowState = { kind: 'idle' };

	private readonly listeners = new Set<WorkflowStateListener>();
	private readonly batchListeners = new Set<BatchWorkflowStateListener>();
	private readonly observationListeners = new Set<ObservationSnapshotListener>();
	private readonly observationMap = new Map<string, DeploymentObservationEntry>();
	private readonly uuidFactory: () => string;
	private pendingResolutions: Record<string, UnresolvedRefAction> = {};
	private workflowQueue: Promise<void> = Promise.resolve();
	private targetVersion = 0;
	private lastObservationFingerprint = computeObservationFingerprint(this.state);
	private lastSourceChangedFlag = false;
	private activeCiInFlight: { readonly pinKey: string; readonly promise: Promise<DeploymentObservationSnapshot> } | null = null;
	private activeLiveInFlight: { readonly pinKey: string; readonly promise: Promise<DeploymentObservationSnapshot> } | null = null;
	private activeConfirmationHandle: ActiveConfirmationHandle | null = null;
	private activeBatchConfirmationHandle: ActiveConfirmationHandle | null = null;
	private batchPreflightCancelled = false;

	public constructor(private readonly deps: PublishWorkflowCoordinatorDeps) {
		this.uuidFactory = deps.uuidFactory ?? (() => crypto.randomUUID());
	}

	public canSwitchProfile(): { readonly allowed: boolean; readonly reason: string | null } {
		if (
			this.state.kind === 'preparing'
			|| this.state.kind === 'confirming'
			|| this.state.kind === 'publishing'
			|| this.state.kind === 'reconciling'
			|| isBatchActiveLockState(this.batchState.kind)
		) {
			return {
				allowed: false,
				reason: 'Finish or cancel the active workflow step before switching site profiles.',
			};
		}
		return { allowed: true, reason: null };
	}

	public isWriteOperationInFlight(): boolean {
		return (
			this.state.kind === 'publishing'
			|| this.state.kind === 'reconciling'
			|| this.batchState.kind === 'publishing'
			|| this.batchState.kind === 'reconciling'
		);
	}

	public getBatchState(): BatchWorkflowState {
		return this.batchState;
	}

	public subscribeBatch(listener: BatchWorkflowStateListener): () => void {
		this.batchListeners.add(listener);
		return () => {
			this.batchListeners.delete(listener);
		};
	}

	public getSiblingPendingCount(pendingPublish: PendingPublishIntentV1, profileId: string): Promise<number> {
		if (!profileId || !pendingPublish.intentId) {
			return Promise.resolve(0);
		}
		return this.deps.indexService
			.getRecordsByPendingIntentId(pendingPublish.intentId, profileId)
			.then((records) => records.length, () => 0);
	}

	public cancelBatchPreflight(): void {
		this.batchPreflightCancelled = true;
	}

	public cancelBatchConfirmation(): BatchWorkflowState {
		this.revokeActiveBatchConfirmationQuietly();
		if (this.batchState.kind !== 'confirming') {
			return this.batchState;
		}
		return this.emitBatch({
			kind: 'review-ready',
			review: this.batchState.review,
		});
	}

	public resetBatchState(): BatchWorkflowState {
		if (this.batchState.kind === 'publishing' || this.batchState.kind === 'reconciling') {
			return this.batchState;
		}
		this.batchPreflightCancelled = true;
		this.revokeActiveBatchConfirmationQuietly();
		return this.emitBatch({ kind: 'idle' });
	}

	protected resolveBatchSlugMap(
		profile: AstroSiteProfileV1,
		basePublishedSlugMap: ReadonlyMap<string, string>,
		plannedNotes: readonly {
			readonly localPath: PosixRelativePath;
			readonly targetPath: PosixRelativePath;
			readonly slug: string;
		}[],
		baseEligibleEntries?: readonly PublishedSlugEntry[],
	): ReadonlyMap<string, string> {
		if (baseEligibleEntries !== undefined) {
			const groupedBase = new Map<string, PublishedSlugEntry[]>();
			for (const entry of baseEligibleEntries) {
				const key = normSlugLookupKey(entry.localPath);
				const list = groupedBase.get(key);
				if (list) {
					list.push(entry);
				} else {
					groupedBase.set(key, [entry]);
				}
			}
			const poisonedBaseKeys = new Set<string>();
			const poisonedBaseEntries: PublishedSlugEntry[] = [];
			const byLocalKey = new Map<string, PublishedSlugEntry>();
			for (const [key, group] of groupedBase.entries()) {
				const distinctMembers = new Set(group.map((entry) => `${entry.localPath}\0${entry.remotePath}`));
				if (distinctMembers.size >= 2) {
					poisonedBaseKeys.add(key);
					poisonedBaseEntries.push(...group);
				} else if (group[0] !== undefined) {
					byLocalKey.set(key, group[0]);
				}
			}

			const contentPrefix = `${profile.contentDir}/`;
			const extraPoisonedEntries: PublishedSlugEntry[] = [];
			for (const planned of plannedNotes) {
				if (
					hasBidiOrInvisibleChar(planned.localPath)
					|| hasBidiOrInvisibleChar(planned.targetPath)
					|| !isSafeBatchRepoTargetPath(planned.targetPath)
					|| !hasNonDotfileMdExt(planned.localPath)
					|| !hasNonDotfileMdExt(planned.targetPath)
					|| !planned.targetPath.startsWith(contentPrefix)
					|| planned.targetPath.length <= contentPrefix.length
				) {
					continue;
				}
				const key = normSlugLookupKey(planned.localPath);
				const nextEntry: PublishedSlugEntry = {
					localPath: planned.localPath,
					remotePath: planned.targetPath,
				};
				if (poisonedBaseKeys.has(key)) {
					extraPoisonedEntries.push(nextEntry);
				} else {
					byLocalKey.set(key, nextEntry);
				}
			}

			const mergedEntries: PublishedSlugEntry[] = [
				...poisonedBaseEntries,
				...extraPoisonedEntries,
				...byLocalKey.values(),
			];
			return buildPublishedSlugMapFromEntries(profile, mergedEntries);
		}

		// Legacy fallback when baseEligibleEntries is omitted: merge base + overlay fail-closed on NFC-lowercase collisions.
		const overlayMap = buildPublishedSlugMapFromEntries(
			profile,
			plannedNotes.map((note) => ({
				localPath: note.localPath,
				remotePath: note.targetPath,
			})),
		);
		const buckets = new Map<string, { readonly members: Set<string>; readonly urls: Set<string>; firstKey: string; firstUrl: string }>();
		const recordEntry = (key: string, url: string): void => {
			const norm = normSlugLookupKey(key);
			const existing = buckets.get(norm);
			if (existing) {
				existing.members.add(`${key}\0${url}`);
				existing.urls.add(url);
			} else {
				buckets.set(norm, {
					members: new Set([`${key}\0${url}`]),
					urls: new Set([url]),
					firstKey: key,
					firstUrl: url,
				});
			}
		};
		for (const [key, url] of basePublishedSlugMap.entries()) {
			recordEntry(key, url);
		}
		for (const [key, url] of overlayMap.entries()) {
			recordEntry(key, url);
		}
		const merged = new Map<string, string>();
		for (const bucket of buckets.values()) {
			if (bucket.members.size === 1 && bucket.urls.size === 1) {
				merged.set(bucket.firstKey, bucket.firstUrl);
			}
		}
		return merged;
	}

	public clearObservationsForProfile(profileId: string): void {
		for (const [key, entry] of this.observationMap.entries()) {
			if (entry.profileId === profileId) {
				this.observationMap.delete(key);
			}
		}
		if (this.state.context.profile?.profileId === profileId) {
			this.activeCiInFlight = null;
			this.activeLiveInFlight = null;
			this.targetVersion += 1;
			this.emitObservation();
		}
	}

	public switchProfile(profileId: string | null): Promise<WorkflowViewState> {
		if (!this.canSwitchProfile().allowed) {
			return Promise.resolve(this.state);
		}
		return this.enqueue(async () => {
			if (!this.canSwitchProfile().allowed) {
				return this.state;
			}
			const currentProfileId = this.state.context.profile?.profileId ?? null;
			if (
				profileId === currentProfileId
				&& !this.state.context.isLegacyV3Settings
				&& this.state.context.settingsCorruptedReason === null
			) {
				return this.state;
			}
			await this.deps.siteProfileService.setActiveProfile(profileId);
			this.revokeActiveConfirmationQuietly();
			this.pendingResolutions = {};
			this.activeCiInFlight = null;
			this.activeLiveInFlight = null;
			this.targetVersion += 1;
			return this.selectNoteInternal(this.state.context.activeSourcePath, { forceRefresh: true });
		});
	}

	public getState(): WorkflowViewState {
		return this.state;
	}

	public subscribe(listener: WorkflowStateListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	public subscribeObservation(listener: ObservationSnapshotListener): () => void {
		this.observationListeners.add(listener);
		return () => {
			this.observationListeners.delete(listener);
		};
	}

	public getDeploymentObservation(): DeploymentObservationSnapshot {
		const ctx = this.state.context;
		const target = resolveVerificationTarget(ctx.existingRecord);
		const recordKey = this.currentObservationRecordKey();
		const entry = recordKey !== null ? this.observationMap.get(recordKey) : undefined;
		const lastVerified = entry?.lastVerifiedInSession;
		const persistedEvidence = ctx.existingRecord?.lastVerifiedLive ?? null;
		const sessionEvidence = entry?.lastVerifiedEvidence ?? null;
		const failedSessionFallback = entry?.persistenceStatus === 'failed' && sessionEvidence !== null;
		const effectiveEvidence = failedSessionFallback ? sessionEvidence : (persistedEvidence ?? sessionEvidence);
		const verifiedSource: DeploymentObservationSnapshot['verifiedSource'] = failedSessionFallback
			? 'session-only'
			: persistedEvidence !== null
				? 'persisted'
				: sessionEvidence !== null
					? 'session-only'
					: 'none';
		const verifiedFresh = isVerifiedLiveFresh(effectiveEvidence, ctx.existingRecord, ctx.profile);

		const isSessionVerificationStale = lastVerified !== undefined
			? this.isStoredVerificationStale(lastVerified, target)
			: (effectiveEvidence !== null && !verifiedFresh);

		const ciPinKey = this.currentInFlightPinKey('ci', target);
		const ciLoading = ciPinKey !== null && this.activeCiInFlight?.pinKey === ciPinKey;
		const ciResult = target.kind !== 'none' ? entry?.ciBySha.get(target.commitSha) : undefined;

		const livePinKey = this.currentInFlightPinKey('live', target);
		const liveLoading = livePinKey !== null && this.activeLiveInFlight?.pinKey === livePinKey;
		const liveResult = target.kind !== 'none' ? entry?.liveBySha.get(target.commitSha) : undefined;

		const publicLastVerified = toPublicSessionVerified(lastVerified);

		return {
			target,
			ci: ciLoading
				? { state: 'loading', ...(ciResult !== undefined ? { result: ciResult } : {}) }
				: ciResult !== undefined
					? { state: 'loaded', result: ciResult }
					: { state: 'not-checked' },
			live: liveLoading
				? { state: 'loading', ...(liveResult !== undefined ? { result: liveResult } : {}) }
				: liveResult !== undefined
					? { state: 'loaded', result: liveResult }
					: { state: 'not-checked' },
			lastVerifiedLive: effectiveEvidence,
			isVerifiedLiveFresh: verifiedFresh,
			verifiedSource,
			persistenceStatus: entry?.persistenceStatus ?? 'idle',
			persistenceWarning: entry?.persistenceWarning ?? null,
			...(publicLastVerified !== undefined ? { lastVerifiedInSession: publicLastVerified } : {}),
			isSessionVerificationStale,
			sourceChangedFromBaseline: ctx.sourceChangedFromBaseline,
		};
	}

	public observeActionsStatus(): Promise<DeploymentObservationSnapshot> {
		if (isObservationLockedState(this.state.kind) || isBatchObservationLockedState(this.batchState.kind)) {
			return Promise.resolve(this.getDeploymentObservation());
		}
		const ctx = this.state.context;
		const profile = ctx.profile;
		const record = ctx.existingRecord;
		const target = resolveVerificationTarget(record);
		if (
			target.kind === 'none'
			|| profile === null
			|| record === null
			|| !isValidGitHubRepoSlug(profile.targetRepo)
			|| !this.deps.gitObserver
		) {
			return Promise.resolve(this.getDeploymentObservation());
		}

		const pin = this.captureObservationPin(profile, record, target);
		const pinKey = `${pin.targetVersion}|ci|${pin.recordKey}|${pin.commitSha}`;
		if (this.activeCiInFlight?.pinKey === pinKey) {
			return this.activeCiInFlight.promise;
		}

		const entry = this.getOrCreateObservationEntry(pin.recordKey, pin.profileId);
		const observer = this.deps.gitObserver;

		const run = (async (): Promise<DeploymentObservationSnapshot> => {
			try {
				const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(pin.profileId);
				if (!this.isObservationPinValid(pin)) {
					return this.getDeploymentObservation();
				}
				if (token === null) {
					entry.ciBySha.set(pin.commitSha, {
						status: 'unavailable',
						observedCommitSha: pin.commitSha,
						targetKind: pin.targetKind,
						observedAt: this.deps.clock.nowIso(),
						checkRuns: { ok: false, httpStatus: null, count: 0, truncated: false },
						commitStatus: { ok: false, httpStatus: null, count: 0 },
						failingNames: [],
						items: [],
						message: 'Save a GitHub personal access token in plugin settings to check CI status.',
					});
					if (this.activeCiInFlight?.pinKey === pinKey) {
						this.activeCiInFlight = null;
					}
					return this.emitObservation();
				}

				const result = await observer.observeCommitChecks({
					targetRepo: pin.targetRepo,
					commitSha: pin.commitSha,
					targetKind: pin.targetKind,
					token,
				});
				if (!this.isObservationPinValid(pin)) {
					return this.getDeploymentObservation();
				}
				entry.ciBySha.set(pin.commitSha, result);
				if (this.activeCiInFlight?.pinKey === pinKey) {
					this.activeCiInFlight = null;
				}
				return this.emitObservation();
			} catch (error: unknown) {
				if (!this.isObservationPinValid(pin)) {
					return this.getDeploymentObservation();
				}
				entry.ciBySha.set(pin.commitSha, {
					status: 'unavailable',
					observedCommitSha: pin.commitSha,
					targetKind: pin.targetKind,
					observedAt: this.deps.clock.nowIso(),
					checkRuns: { ok: false, httpStatus: null, count: 0, truncated: false },
					commitStatus: { ok: false, httpStatus: null, count: 0 },
					failingNames: [],
					items: [],
					message: sanitizeErrorSummary(error),
				});
				if (this.activeCiInFlight?.pinKey === pinKey) {
					this.activeCiInFlight = null;
				}
				return this.emitObservation();
			} finally {
				if (this.activeCiInFlight?.pinKey === pinKey) {
					this.activeCiInFlight = null;
					this.emitObservation();
				}
			}
		})();

		this.activeCiInFlight = { pinKey, promise: run };
		this.emitObservation();
		return run;
	}

	public verifyLiveDeployment(
		options?: { readonly expectedReleaseId?: string },
	): Promise<DeploymentObservationSnapshot> {
		if (isObservationLockedState(this.state.kind) || isBatchObservationLockedState(this.batchState.kind)) {
			return Promise.resolve(this.getDeploymentObservation());
		}
		const ctx = this.state.context;
		const profile = ctx.profile;
		const record = ctx.existingRecord;
		const recordKey = this.currentObservationRecordKey();
		const target = resolveVerificationTarget(record);

		if (recordKey === null || profile === null || record === null) {
			return Promise.resolve(this.getDeploymentObservation());
		}

		const dv = profile.deploymentVerification;
		const configuredEnv = dv?.githubEnvironment ?? 'github-pages';
		const entry = this.getOrCreateObservationEntry(recordKey, profile.profileId);

		if (target.kind === 'none') {
			return Promise.resolve(this.getDeploymentObservation());
		}

		if (target.kind === 'pr-head') {
			entry.persistenceStatus = 'idle';
			entry.persistenceWarning = null;
			entry.liveBySha.set(target.commitSha, {
				status: 'not-eligible',
				reasonCode: 'NOT_ELIGIBLE_OPEN_PR',
				targetRepo: profile.targetRepo,
				expectedCommitSha: target.commitSha,
				environment: configuredEnv,
				treeShaVerified: false,
				verifiedAt: this.deps.clock.nowIso(),
				message: target.prNumber !== null
					? `Open pull request #${target.prNumber} must merge before live deployment can be verified.`
					: 'Open pull request must merge before live deployment can be verified.',
			});
			return Promise.resolve(this.emitObservation());
		}

		if (
			!isValidGitHubRepoSlug(profile.targetRepo)
			|| dv === undefined
			|| !dv.enabled
			|| !validateSiteOriginUrl(dv.siteOriginUrl).ok
			|| !isValidSiteBase(profile.siteBase)
			|| !isValidGitHubEnvironment(dv.githubEnvironment)
		) {
			entry.persistenceStatus = 'idle';
			entry.persistenceWarning = null;
			entry.liveBySha.set(target.commitSha, {
				status: 'not-eligible',
				reasonCode: 'NOT_ELIGIBLE_UNCONFIGURED',
				targetRepo: profile.targetRepo,
				expectedCommitSha: target.commitSha,
				environment: configuredEnv,
				treeShaVerified: false,
				verifiedAt: this.deps.clock.nowIso(),
				message: 'Enable GitHub Pages deployment verification and configure a valid site origin URL in settings.',
			});
			return Promise.resolve(this.emitObservation());
		}

		if (options?.expectedReleaseId !== undefined && !isValidReleaseId(options.expectedReleaseId)) {
			entry.persistenceStatus = 'idle';
			entry.persistenceWarning = null;
			entry.liveBySha.set(target.commitSha, {
				status: 'verification-mismatch',
				reasonCode: 'VERIFICATION_MISMATCH',
				targetRepo: profile.targetRepo,
				expectedCommitSha: target.commitSha,
				environment: dv.githubEnvironment,
				treeShaVerified: false,
				verifiedAt: this.deps.clock.nowIso(),
				message: 'Expected release identifier contains invalid characters.',
			});
			return Promise.resolve(this.emitObservation());
		}

		if (!this.deps.gitObserver || !this.deps.beaconTransport) {
			entry.persistenceStatus = 'idle';
			entry.persistenceWarning = null;
			entry.liveBySha.set(target.commitSha, {
				status: 'unavailable',
				reasonCode: 'UNAVAILABLE',
				targetRepo: profile.targetRepo,
				expectedCommitSha: target.commitSha,
				environment: dv.githubEnvironment,
				treeShaVerified: false,
				verifiedAt: this.deps.clock.nowIso(),
				message: 'Live verification transport is unavailable in this session.',
			});
			return Promise.resolve(this.emitObservation());
		}

		const pin = this.captureObservationPin(profile, record, target);
		const expectedReleaseKey = options?.expectedReleaseId ?? '';
		const pinKey = `${pin.targetVersion}|live|${pin.recordKey}|${pin.commitSha}|${expectedReleaseKey}`;
		if (this.activeLiveInFlight?.pinKey === pinKey) {
			return this.activeLiveInFlight.promise;
		}

		const observer = this.deps.gitObserver;
		const beaconTransport = this.deps.beaconTransport;
		const beaconRelativePath = dv.beaconRelativePath;

		const run = (async (): Promise<DeploymentObservationSnapshot> => {
			try {
				const finishLive = (): DeploymentObservationSnapshot => {
					if (this.activeLiveInFlight?.pinKey === pinKey) {
						this.activeLiveInFlight = null;
					}
					return this.emitObservation();
				};

				const finishNonVerified = (result: LiveVerificationResult): DeploymentObservationSnapshot => {
					entry.persistenceStatus = 'idle';
					entry.persistenceWarning = null;
					entry.liveBySha.set(pin.commitSha, result);
					return finishLive();
				};

				const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(pin.profileId);
				if (!this.isObservationPinValid(pin)) {
					return this.getDeploymentObservation();
				}
				if (token === null) {
					return finishNonVerified({
						status: 'unavailable',
						reasonCode: 'UNAVAILABLE',
						targetRepo: pin.targetRepo,
						expectedCommitSha: pin.commitSha,
						environment: pin.environment,
						treeShaVerified: false,
						verifiedAt: this.deps.clock.nowIso(),
						message: 'Save a GitHub personal access token in plugin settings to verify live deployment.',
					});
				}

				const layerA = await observer.observeLatestDeployment({
					targetRepo: pin.targetRepo,
					commitSha: pin.commitSha,
					environment: pin.environment,
					siteOriginUrl: pin.siteOriginUrl,
					siteBase: pin.siteBase,
					token,
				});
				if (!this.isObservationPinValid(pin)) {
					return this.getDeploymentObservation();
				}

				if (layerA.status !== 'ready') {
					return finishNonVerified({
						status: layerA.status,
						reasonCode: layerA.reasonCode,
						targetRepo: pin.targetRepo,
						expectedCommitSha: pin.commitSha,
						environment: layerA.environment,
						...(layerA.deploymentId !== undefined ? { deploymentId: layerA.deploymentId } : {}),
						...(layerA.deploymentState !== undefined ? { deploymentState: layerA.deploymentState } : {}),
						...(layerA.observedCommitSha !== undefined ? { observedCommitSha: layerA.observedCommitSha } : {}),
						treeShaVerified: false,
						verifiedAt: this.deps.clock.nowIso(),
						...(layerA.message !== undefined ? { message: layerA.message } : {}),
					});
				}

				const beaconRes = await beaconTransport.fetchBeacon({
					siteOriginUrl: pin.siteOriginUrl,
					siteBase: pin.siteBase,
					beaconRelativePath,
				});
				if (!this.isObservationPinValid(pin)) {
					return this.getDeploymentObservation();
				}

				if (!beaconRes.ok) {
					const isTransientUnavailable = beaconRes.code === 'timeout'
						|| beaconRes.code === 'network-error'
						|| (beaconRes.code === 'http-error' && typeof beaconRes.httpStatus === 'number' && beaconRes.httpStatus >= 500);
					return finishNonVerified({
						status: isTransientUnavailable ? 'unavailable' : 'verification-mismatch',
						reasonCode: isTransientUnavailable ? 'UNAVAILABLE' : 'VERIFICATION_MISMATCH',
						targetRepo: pin.targetRepo,
						expectedCommitSha: pin.commitSha,
						environment: layerA.environment,
						...(layerA.deploymentId !== undefined ? { deploymentId: layerA.deploymentId } : {}),
						...(layerA.deploymentState !== undefined ? { deploymentState: layerA.deploymentState } : {}),
						...(layerA.environmentUrl !== undefined ? { environmentUrl: layerA.environmentUrl } : {}),
						treeShaVerified: false,
						verifiedAt: this.deps.clock.nowIso(),
						message: sanitizeErrorSummary(beaconRes.message),
					});
				}

				const beacon = beaconRes.beacon;
				if (beacon.commitSha !== pin.commitSha) {
					return finishNonVerified({
						status: 'verification-mismatch',
						reasonCode: 'VERIFICATION_MISMATCH',
						targetRepo: pin.targetRepo,
						expectedCommitSha: pin.commitSha,
						environment: layerA.environment,
						...(layerA.deploymentId !== undefined ? { deploymentId: layerA.deploymentId } : {}),
						...(layerA.deploymentState !== undefined ? { deploymentState: layerA.deploymentState } : {}),
						...(layerA.environmentUrl !== undefined ? { environmentUrl: layerA.environmentUrl } : {}),
						beaconUrl: beaconRes.beaconUrl,
						beaconSchemaVersion: 1,
						observedCommitSha: beacon.commitSha,
						...(beacon.treeSha !== undefined ? { observedTreeSha: beacon.treeSha } : {}),
						treeShaVerified: false,
						...(beacon.releaseId !== undefined ? { observedReleaseId: beacon.releaseId } : {}),
						...(beacon.builtAt !== undefined ? { observedBuiltAt: beacon.builtAt } : {}),
						verifiedAt: this.deps.clock.nowIso(),
						message: `Live release beacon reports commit ${beacon.commitSha.slice(0, 8)}, expected ${pin.commitSha.slice(0, 8)}.`,
					});
				}

				let treeShaVerified = false;
				let expectedTreeSha: GitCommitSha1 | undefined;
				if (beacon.treeSha !== undefined) {
					try {
						const remoteTreeSha = await observer.getCommitTreeSha({
							targetRepo: pin.targetRepo,
							commitSha: pin.commitSha,
							token,
						});
						if (!this.isObservationPinValid(pin)) {
							return this.getDeploymentObservation();
						}
						if (remoteTreeSha !== beacon.treeSha) {
							return finishNonVerified({
								status: 'verification-mismatch',
								reasonCode: 'VERIFICATION_MISMATCH',
								targetRepo: pin.targetRepo,
								expectedCommitSha: pin.commitSha,
								expectedTreeSha: remoteTreeSha,
								environment: layerA.environment,
								...(layerA.deploymentId !== undefined ? { deploymentId: layerA.deploymentId } : {}),
								...(layerA.deploymentState !== undefined ? { deploymentState: layerA.deploymentState } : {}),
								...(layerA.environmentUrl !== undefined ? { environmentUrl: layerA.environmentUrl } : {}),
								beaconUrl: beaconRes.beaconUrl,
								beaconSchemaVersion: 1,
								observedCommitSha: beacon.commitSha,
								observedTreeSha: beacon.treeSha,
								treeShaVerified: false,
								...(beacon.releaseId !== undefined ? { observedReleaseId: beacon.releaseId } : {}),
								...(beacon.builtAt !== undefined ? { observedBuiltAt: beacon.builtAt } : {}),
								verifiedAt: this.deps.clock.nowIso(),
								message: `Live release beacon tree hash ${beacon.treeSha.slice(0, 8)} does not match Git commit tree ${remoteTreeSha.slice(0, 8)}.`,
							});
						}
						expectedTreeSha = remoteTreeSha;
						treeShaVerified = true;
					} catch (error: unknown) {
						if (!this.isObservationPinValid(pin)) {
							return this.getDeploymentObservation();
						}
						return finishNonVerified({
							status: 'verification-mismatch',
							reasonCode: 'VERIFICATION_MISMATCH',
							targetRepo: pin.targetRepo,
							expectedCommitSha: pin.commitSha,
							environment: layerA.environment,
							...(layerA.deploymentId !== undefined ? { deploymentId: layerA.deploymentId } : {}),
							...(layerA.deploymentState !== undefined ? { deploymentState: layerA.deploymentState } : {}),
							...(layerA.environmentUrl !== undefined ? { environmentUrl: layerA.environmentUrl } : {}),
							beaconUrl: beaconRes.beaconUrl,
							beaconSchemaVersion: 1,
							observedCommitSha: beacon.commitSha,
							observedTreeSha: beacon.treeSha,
							treeShaVerified: false,
							...(beacon.releaseId !== undefined ? { observedReleaseId: beacon.releaseId } : {}),
							...(beacon.builtAt !== undefined ? { observedBuiltAt: beacon.builtAt } : {}),
							verifiedAt: this.deps.clock.nowIso(),
							message: `Could not verify commit tree SHA against GitHub: ${sanitizeErrorSummary(error)}`,
						});
					}
				}

				if (options?.expectedReleaseId !== undefined && beacon.releaseId !== options.expectedReleaseId) {
					return finishNonVerified({
						status: 'verification-mismatch',
						reasonCode: 'VERIFICATION_MISMATCH',
						targetRepo: pin.targetRepo,
						expectedCommitSha: pin.commitSha,
						...(expectedTreeSha !== undefined ? { expectedTreeSha } : {}),
						environment: layerA.environment,
						...(layerA.deploymentId !== undefined ? { deploymentId: layerA.deploymentId } : {}),
						...(layerA.deploymentState !== undefined ? { deploymentState: layerA.deploymentState } : {}),
						...(layerA.environmentUrl !== undefined ? { environmentUrl: layerA.environmentUrl } : {}),
						beaconUrl: beaconRes.beaconUrl,
						beaconSchemaVersion: 1,
						observedCommitSha: beacon.commitSha,
						...(beacon.treeSha !== undefined ? { observedTreeSha: beacon.treeSha } : {}),
						treeShaVerified,
						...(beacon.releaseId !== undefined ? { observedReleaseId: beacon.releaseId } : {}),
						...(beacon.builtAt !== undefined ? { observedBuiltAt: beacon.builtAt } : {}),
						verifiedAt: this.deps.clock.nowIso(),
						message: 'Live release beacon releaseId did not match the expected release identifier.',
					});
				}

				if (!this.isObservationPinValid(pin) || layerA.environmentUrl === undefined) {
					return this.getDeploymentObservation();
				}

				const verifiedAt = this.deps.clock.nowIso();
				const verifiedResult: LiveVerificationResult = {
					status: 'verified-live',
					reasonCode: 'VERIFIED',
					targetRepo: pin.targetRepo,
					expectedCommitSha: pin.commitSha,
					...(expectedTreeSha !== undefined ? { expectedTreeSha } : {}),
					environment: layerA.environment,
					...(layerA.deploymentId !== undefined ? { deploymentId: layerA.deploymentId } : {}),
					...(layerA.deploymentState !== undefined ? { deploymentState: layerA.deploymentState } : {}),
					environmentUrl: layerA.environmentUrl,
					beaconUrl: beaconRes.beaconUrl,
					beaconSchemaVersion: 1,
					observedCommitSha: beacon.commitSha,
					...(beacon.treeSha !== undefined ? { observedTreeSha: beacon.treeSha } : {}),
					treeShaVerified,
					...(beacon.releaseId !== undefined ? { observedReleaseId: beacon.releaseId } : {}),
					...(beacon.builtAt !== undefined ? { observedBuiltAt: beacon.builtAt } : {}),
					verifiedAt,
				};

				const currentRecord = this.state.context.existingRecord;
				const currentProfile = this.state.context.profile;
				const evidence = currentRecord !== null && currentProfile !== null
					? toVerifiedLiveEvidence(verifiedResult, currentRecord, currentProfile)
					: null;

				if (currentRecord === null || evidence === null) {
					return finishNonVerified({
						status: 'verification-mismatch',
						reasonCode: 'VERIFICATION_MISMATCH',
						targetRepo: pin.targetRepo,
						expectedCommitSha: pin.commitSha,
						environment: layerA.environment,
						...(layerA.deploymentId !== undefined ? { deploymentId: layerA.deploymentId } : {}),
						...(layerA.deploymentState !== undefined ? { deploymentState: layerA.deploymentState } : {}),
						treeShaVerified: false,
						verifiedAt,
						message: 'Verified live result did not match local record or profile invariants.',
					});
				}

				try {
					const persistOutcome = await this.deps.indexService.persistVerifiedLiveIfCurrent({
						localPath: currentRecord.localPath,
						profileId: currentRecord.profileId,
						expectedCommitSha: pin.commitSha,
						expectedTargetRepo: currentRecord.targetRepo,
						expectedTargetBranch: currentRecord.targetBranch,
						expectedRemotePath: currentRecord.remotePath,
						evidence,
						historyEntryId: this.nextHistoryEntryId(currentRecord.history),
						isStillCurrent: () => this.isObservationPinValid(pin),
					});
					if (persistOutcome.status === 'skipped-stale' || !this.isObservationPinValid(pin)) {
						if (this.activeLiveInFlight?.pinKey === pinKey) {
							this.activeLiveInFlight = null;
						}
						return this.getDeploymentObservation();
					}

					const persistedEvidence = persistOutcome.record.lastVerifiedLive ?? evidence;
					// Silently patch existingRecord without emitting workflow state (avoids full view re-render / scroll reset).
					this.state = {
						...this.state,
						context: {
							...this.state.context,
							existingRecord: persistOutcome.record,
						},
					};
					this.lastObservationFingerprint = computeObservationFingerprint(this.state);

					entry.liveBySha.set(pin.commitSha, {
						...verifiedResult,
						verifiedAt: persistedEvidence.verifiedAt,
					});
					entry.lastVerifiedEvidence = persistedEvidence;
					entry.lastVerifiedInSession = {
						commitSha: pin.commitSha,
						targetRepo: pin.targetRepo,
						targetBranch: pin.targetBranch,
						remotePath: pin.remotePath,
						environment: layerA.environment,
						siteOriginUrl: pin.siteOriginUrl,
						siteBase: pin.siteBase,
						beaconRelativePath,
						environmentUrl: layerA.environmentUrl,
						beaconUrl: beaconRes.beaconUrl,
						verifiedAt: persistedEvidence.verifiedAt,
						...(beacon.releaseId !== undefined ? { releaseId: beacon.releaseId } : {}),
						...(beacon.builtAt !== undefined ? { builtAt: beacon.builtAt } : {}),
						treeShaVerified,
					};
					entry.persistenceStatus = 'persisted';
					entry.persistenceWarning = null;
					return finishLive();
				} catch (error: unknown) {
					if (!this.isObservationPinValid(pin)) {
						if (this.activeLiveInFlight?.pinKey === pinKey) {
							this.activeLiveInFlight = null;
						}
						return this.getDeploymentObservation();
					}
					entry.liveBySha.set(pin.commitSha, verifiedResult);
					entry.lastVerifiedEvidence = evidence;
					entry.lastVerifiedInSession = {
						commitSha: pin.commitSha,
						targetRepo: pin.targetRepo,
						targetBranch: pin.targetBranch,
						remotePath: pin.remotePath,
						environment: layerA.environment,
						siteOriginUrl: pin.siteOriginUrl,
						siteBase: pin.siteBase,
						beaconRelativePath,
						environmentUrl: layerA.environmentUrl,
						beaconUrl: beaconRes.beaconUrl,
						verifiedAt,
						...(beacon.releaseId !== undefined ? { releaseId: beacon.releaseId } : {}),
						...(beacon.builtAt !== undefined ? { builtAt: beacon.builtAt } : {}),
						treeShaVerified,
					};
					entry.persistenceStatus = 'failed';
					entry.persistenceWarning = sanitizeErrorSummary(error);
					return finishLive();
				}
			} catch (error: unknown) {
				if (!this.isObservationPinValid(pin)) {
					return this.getDeploymentObservation();
				}
				entry.persistenceStatus = 'idle';
				entry.persistenceWarning = null;
				entry.liveBySha.set(pin.commitSha, {
					status: 'unavailable',
					reasonCode: 'UNAVAILABLE',
					targetRepo: pin.targetRepo,
					expectedCommitSha: pin.commitSha,
					environment: pin.environment,
					treeShaVerified: false,
					verifiedAt: this.deps.clock.nowIso(),
					message: sanitizeErrorSummary(error),
				});
				if (this.activeLiveInFlight?.pinKey === pinKey) {
					this.activeLiveInFlight = null;
				}
				return this.emitObservation();
			} finally {
				if (this.activeLiveInFlight?.pinKey === pinKey) {
					this.activeLiveInFlight = null;
					this.emitObservation();
				}
			}
		})();

		this.activeLiveInFlight = { pinKey, promise: run };
		this.emitObservation();
		return run;
	}

	public selectNote(
		sourcePath: PosixRelativePath | null,
		options?: { readonly forceRefresh?: boolean },
	): Promise<WorkflowViewState> {
		return this.enqueue(() => this.selectNoteInternal(sourcePath, options));
	}

	public prepareCurrentNote(
		sourcePath: PosixRelativePath,
		resolutions?: Readonly<Record<string, UnresolvedRefAction>>,
	): Promise<WorkflowViewState> {
		return this.enqueue(() => this.prepareCurrentNoteInternal(sourcePath, resolutions));
	}

	private async selectNoteInternal(
		sourcePath: PosixRelativePath | null,
		options?: { readonly forceRefresh?: boolean },
	): Promise<WorkflowViewState> {
		if (
			!options?.forceRefresh
			&& sourcePath !== null
			&& sourcePath === this.state.context.activeSourcePath
			&& this.state.kind !== 'empty'
		) {
			return this.state;
		}

		this.pendingResolutions = {};
		if (this.state.kind === 'confirming') {
			this.revokeActiveConfirmationQuietly();
		}

		if (sourcePath === null) {
			const ctx = await this.loadBaseContext(null, null);
			if (ctx.corrupted) {
				return this.emit({
					kind: 'index-corrupted',
					context: ctx.context,
					primaryError: ctx.corrupted.primaryError,
					backupError: ctx.corrupted.backupError,
					actionError: null,
				});
			}
			return this.emit({
				kind: 'empty',
				context: ctx.context,
			});
		}

		if (!safeVaultContentPath(sourcePath, this.deps.vault.getConfigDir())) {
			const ctx = await this.loadBaseContext(null, 'Protected vault configuration files and paths outside content scope cannot be published.');
			if (ctx.corrupted) {
				return this.emit({
					kind: 'index-corrupted',
					context: ctx.context,
					primaryError: ctx.corrupted.primaryError,
					backupError: ctx.corrupted.backupError,
					actionError: null,
				});
			}
			return this.emit({
				kind: 'empty',
				context: ctx.context,
			});
		}

		const ctx = await this.loadBaseContext(sourcePath, null);
		if (ctx.corrupted) {
			return this.emit({
				kind: 'index-corrupted',
				context: ctx.context,
				primaryError: ctx.corrupted.primaryError,
				backupError: ctx.corrupted.backupError,
				actionError: null,
			});
		}

		const pending = ctx.context.existingRecord?.pendingPublish;
		if (pending) {
			return this.emit({
				kind: 'reconciliation-required',
				context: ctx.context,
				sourcePath,
				pendingPublish: pending,
				reason: 'An unfinished publish operation is waiting for GitHub reconciliation.',
				historyUrl: buildHistoryUrl(pending),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: null,
			});
		}

		return this.emit({
			kind: 'idle',
			context: ctx.context,
			activeSourcePath: sourcePath,
		});
	}

	private async prepareCurrentNoteInternal(
		sourcePath: PosixRelativePath,
		resolutions?: Readonly<Record<string, UnresolvedRefAction>>,
	): Promise<WorkflowViewState> {
		if (isBatchActiveLockState(this.batchState.kind) || this.batchState.kind === 'reconciliation-required') {
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath,
				summary: 'Finish or cancel the active batch publish workflow before preparing a single note.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}
		if (!safeVaultContentPath(sourcePath, this.deps.vault.getConfigDir())) {
			const ctx = await this.loadBaseContext(null, 'Protected vault configuration files cannot be published.');
			return this.emit({
				kind: 'empty',
				context: ctx.context,
			});
		}

		const prevProfileId = this.state.context.profile?.profileId ?? null;
		if (resolutions !== undefined) {
			this.pendingResolutions = { ...resolutions };
		} else if (this.state.context.activeSourcePath !== sourcePath) {
			this.pendingResolutions = {};
		}

		const ctxLoad = await this.loadBaseContext(sourcePath, null);
		if (ctxLoad.corrupted) {
			return this.emit({
				kind: 'index-corrupted',
				context: ctxLoad.context,
				primaryError: ctxLoad.corrupted.primaryError,
				backupError: ctxLoad.corrupted.backupError,
				actionError: null,
			});
		}

		let context = ctxLoad.context;
		if ((context.profile?.profileId ?? null) !== prevProfileId) {
			this.pendingResolutions = resolutions !== undefined ? { ...resolutions } : {};
		}
		const existingPending = context.existingRecord?.pendingPublish;
		if (existingPending) {
			return this.emit({
				kind: 'reconciliation-required',
				context,
				sourcePath,
				pendingPublish: existingPending,
				reason: 'An unfinished publish operation must be reconciled before preparing a new update.',
				historyUrl: buildHistoryUrl(existingPending),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: null,
			});
		}

		const profile = context.profile;
		if (profile === null || !isValidGitHubRepoSlug(profile.targetRepo)) {
			const configDiag: PreflightDiagnosticItem = {
				source: 'config',
				code: 'MISSING_PROFILE',
				severity: 'blocking',
				message: 'Configure a valid Astro site profile and target repository in plugin settings before preparing.',
			};
			return this.emit({
				kind: 'preflight-blocked',
				context,
				sourcePath,
				snapshot: null,
				processedContent: null,
				processedAssets: [],
				mediaDiagnostics: [],
				diagnostics: [configDiag],
				unresolvedPrivateLinks: [],
				appliedResolutions: { ...this.pendingResolutions },
			});
		}

		if (
			context.existingRecord !== null
			&& (
				context.existingRecord.targetRepo !== profile.targetRepo
				|| context.existingRecord.targetBranch !== profile.targetBranch
			)
		) {
			const mismatchDiag: PreflightDiagnosticItem = {
				source: 'config',
				code: 'DESTINATION_MISMATCH',
				severity: 'blocking',
				message: `Local publication record targets ${context.existingRecord.targetRepo}@${context.existingRecord.targetBranch}, but active profile "${profile.profileId}" targets ${profile.targetRepo}@${profile.targetBranch}. Relink this note or revert the profile destination before preparing.`,
			};
			return this.emit({
				kind: 'preflight-blocked',
				context,
				sourcePath,
				snapshot: null,
				processedContent: null,
				processedAssets: [],
				mediaDiagnostics: [],
				diagnostics: [mismatchDiag],
				unresolvedPrivateLinks: [],
				appliedResolutions: { ...this.pendingResolutions },
			});
		}

		this.emit({
			kind: 'preparing',
			context,
			sourcePath,
		});

		try {
			const unsavedViews = await this.deps.vault.findUnsavedViews(sourcePath);
			if (unsavedViews.length > 0) {
				return this.emit({
					kind: 'unsaved-buffer',
					context,
					sourcePath,
					unsavedViews: [...unsavedViews],
				});
			}

			const manifest = await this.deps.contentPipeline.captureNoteSnapshotManifest(sourcePath, profile);
			const targetPathRes = this.deps.contentPipeline.resolveTargetNotePath(
				manifest,
				profile,
				context.existingRecord,
			);

			let processedAssets: readonly GitPublishAssetEntry[] = [];
			let mediaDiagnostics: readonly MediaDiagnostic[] = [];
			let assetPathsBySource: Readonly<Record<string, PosixRelativePath>> = {};
			let assetPins: readonly SnapshotAssetPin[] = [];
			const extraDiagnostics: PreflightDiagnosticItem[] = [];

			if (targetPathRes.ok) {
				const targetAssetDir = posixJoin(profile.assetsDir, targetPathRes.slug);
				if (!safeRepoTargetPath(targetAssetDir)) {
					extraDiagnostics.push({
						source: 'config',
						code: 'UNSAFE_TARGET_PATH',
						severity: 'blocking',
						message: `Derived asset target directory "${targetAssetDir}" is outside allowed repository paths.`,
					});
				} else {
					const mediaResult = await this.deps.mediaPipeline.processAssetsSeriallyFromVault(
						manifest.assetPaths,
						(assetPath) => this.deps.vault.readAssetBytes(assetPath),
						targetAssetDir,
					);
					processedAssets = mediaResult.assets;
					mediaDiagnostics = mediaResult.diagnostics;
					assetPathsBySource = mediaResult.targetPathBySourceVaultPath;
					assetPins = mediaResult.assetPins;
				}
			}

			const snapshot = this.deps.contentPipeline.finalizeSnapshotWithAssetPins(manifest, assetPins);
			const publishedSlugMap = await this.deps.indexService.buildPublishedSlugMap(profile);
			const processedContent = await this.deps.contentPipeline.process(snapshot, profile, {
				publishedSlugMap,
				existingRecord: context.existingRecord,
				resolutions: { ...this.pendingResolutions },
				processedAssetPathsBySource: assetPathsBySource,
				resolveVaultAssetPath: (linkTarget, fromPath) => this.deps.vault.resolveLinkTarget(linkTarget, fromPath),
			});

			const baselineSha = context.existingRecord?.lastSubmittedBlobSha ?? context.existingRecord?.lastMergedBlobSha ?? null;
			const sourceChangedFromBaseline = baselineSha !== null && processedContent.noteGitBlobSha1 !== baselineSha;
			context = {
				...context,
				sourceChangedFromBaseline,
				baselineShaShort: baselineSha ? baselineSha.slice(0, 8) : null,
			};

			const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(profile.profileId);
			if (!context.hasPat || token === null) {
				extraDiagnostics.push({
					source: 'config',
					code: 'MISSING_PAT',
					severity: 'blocking',
					message: 'Save a valid GitHub personal access token in plugin settings before preparing remote checks.',
				});
			}

			const safetyScan: OutboundSafetyScanResult = processedContent.ok
				? scanOutboundPublicationContent({
					filePath: processedContent.targetNotePath,
					markdownContent: processedContent.derivedMarkdown,
					remotePath: processedContent.targetNotePath,
					assetPaths: processedAssets.map((asset) => asset.targetRepoPath),
					sourcePath,
					sourceAssetPaths: processedAssets.map((asset) => asset.sourceVaultPath),
					...(processedContent.rawFrontmatterPrivacyFlags !== undefined
						? { extraFrontmatterFlags: processedContent.rawFrontmatterPrivacyFlags }
						: {}),
				})
				: {
					scannerVersion: 'bap-115-v1',
					findings: [],
					blockingFindings: [],
					reviewFindings: [],
					truncated: false,
					safetyReviewHash: sha256TextSync('unavailable'),
				};

			const allDiagnostics: PreflightDiagnosticItem[] = [
				...mapContentDiagnostics(processedContent.diagnostics),
				...mapSafetyFindingsToDiagnostics(safetyScan.findings),
				...mapMediaDiagnostics(mediaDiagnostics),
				...extraDiagnostics,
			];
			const unresolvedPrivateLinks = extractUnresolvedPrivateLinks(processedContent.diagnostics);

			const hasLocalBlocker = allDiagnostics.some(
				(diag) => diag.severity === 'blocking' || diag.severity === 'decision-required',
			);
			if (hasLocalBlocker || token === null) {
				return this.emit({
					kind: 'preflight-blocked',
					context,
					sourcePath,
					snapshot,
					processedContent,
					processedAssets,
					mediaDiagnostics,
					diagnostics: allDiagnostics,
					unresolvedPrivateLinks,
					appliedResolutions: { ...this.pendingResolutions },
				});
			}

			let effectiveRecord = context.existingRecord;
			let preloadedIndexRecords: readonly PublicationIndexRecordV2[] | null = null;
			if (effectiveRecord !== null && effectiveRecord.remotePath !== processedContent.targetNotePath) {
				const newRemotePath = processedContent.targetNotePath;
				const newLower = newRemotePath.normalize('NFC').toLowerCase();
				const { index } = await this.deps.indexService.loadWithStatus();
				preloadedIndexRecords = Object.values(index.records);
				for (const other of preloadedIndexRecords) {
					if (
						other.profileId !== profile.profileId
						|| other.targetRepo !== profile.targetRepo
						|| other.targetBranch !== profile.targetBranch
						|| other.localPath === sourcePath
					) {
						continue;
					}
					const otherIsActive = other.lastMergedBlobSha !== null
						|| other.lastPrNumber !== null
						|| other.pendingPublish !== undefined;
					const otherRemoteLower = other.remotePath.normalize('NFC').toLowerCase();
					const otherPendingTargetLower = other.pendingMigration?.targetRemotePath.normalize('NFC').toLowerCase();
					const otherPendingPublishLower = other.pendingPublish?.remotePath.normalize('NFC').toLowerCase();
					if (
						(otherIsActive && otherRemoteLower === newLower)
						|| otherPendingTargetLower === newLower
						|| otherPendingPublishLower === newLower
					) {
						allDiagnostics.push({
							source: 'sync',
							code: 'MIGRATION_TARGET_CLAIMED_BY_OTHER_NOTE',
							severity: 'blocking',
							message: `Target path "${stripBidiAndControlChars(newRemotePath)}" is already tracked or pending for another note ("${stripBidiAndControlChars(other.localPath)}").`,
						});
						return this.emit({
							kind: 'preflight-blocked',
							context,
							sourcePath,
							snapshot,
							processedContent,
							processedAssets,
							mediaDiagnostics,
							diagnostics: allDiagnostics,
							unresolvedPrivateLinks: [],
							appliedResolutions: { ...this.pendingResolutions },
						});
					}
				}
			}

			const remoteSync = await this.deps.gitProvider.checkRemoteSyncStatus(
				profile,
				token,
				processedContent.targetNotePath,
				effectiveRecord,
				processedAssets.map((asset) => asset.targetRepoPath),
			);

			if ('recoveredBaseline' in remoteSync && remoteSync.recoveredBaseline !== undefined) {
				const rb = remoteSync.recoveredBaseline;
				const priorPendingMigration = effectiveRecord?.pendingMigration;
				const priorRemotePath = effectiveRecord?.remotePath;
				let migrationAdvisorySuffix = '';
				let migrationHistoryFields: {
					readonly remotePath: PosixRelativePath;
					readonly migratedFromRemotePath?: PosixRelativePath;
					readonly oldPathDisposition?: OldPathDisposition;
					readonly oldPathDeleted?: boolean;
				} = { remotePath: rb.updatedRecord.remotePath };
				if (rb.kind === 'pr-merged' && priorPendingMigration !== undefined && priorRemotePath !== undefined) {
					const oldPathDeleted = priorPendingMigration.oldPathDisposition === 'delete-old'
						&& rb.oldPathCheckAmbiguous !== true
						&& rb.verifiedOldPathDeleted === true;
					migrationHistoryFields = {
						remotePath: priorPendingMigration.targetRemotePath,
						migratedFromRemotePath: priorRemotePath,
						oldPathDisposition: priorPendingMigration.oldPathDisposition,
						oldPathDeleted,
					};
					if (priorPendingMigration.oldPathDisposition === 'delete-old' && !oldPathDeleted) {
						migrationAdvisorySuffix = rb.oldPathCheckAmbiguous === true
							? ` Deletion status for "${stripBidiAndControlChars(priorRemotePath)}" could not be verified automatically; check GitHub manually.`
							: ` Old remote file "${stripBidiAndControlChars(priorRemotePath)}" is still present on GitHub; review or remove it manually.`;
					}
				}
				const historyEntry: PublicationHistoryEntryV2 = rb.kind === 'pr-merged'
					? {
						entryId: this.nextHistoryEntryId(rb.updatedRecord.history),
						kind: 'pr-merged',
						source: 'sync-check',
						recordedAt: rb.updatedRecord.updatedAt,
						targetRepo: rb.updatedRecord.targetRepo,
						targetBranch: rb.updatedRecord.targetBranch,
						remotePath: migrationHistoryFields.remotePath,
						commitSha: rb.mergedCommitSha,
						blobSha: rb.promotedMergedBlobSha,
						snapshotHash: null,
						prNumber: rb.prNumber,
						prBranch: rb.prBranch,
						intentId: null,
						postMergeDrift: rb.postMergeDrift,
						submittedMismatch: rb.submittedMismatch,
						...(migrationHistoryFields.migratedFromRemotePath !== undefined
							? {
								migratedFromRemotePath: migrationHistoryFields.migratedFromRemotePath,
								oldPathDisposition: migrationHistoryFields.oldPathDisposition,
								oldPathDeleted: migrationHistoryFields.oldPathDeleted,
							}
							: {}),
					}
					: {
						entryId: this.nextHistoryEntryId(rb.updatedRecord.history),
						kind: 'pr-closed',
						source: 'sync-check',
						recordedAt: rb.updatedRecord.updatedAt,
						targetRepo: rb.updatedRecord.targetRepo,
						targetBranch: rb.updatedRecord.targetBranch,
						remotePath: priorPendingMigration?.targetRemotePath ?? rb.updatedRecord.remotePath,
						commitSha: rb.prHeadSha,
						blobSha: null,
						snapshotHash: null,
						prNumber: rb.prNumber,
						prBranch: rb.prBranch,
						intentId: null,
						...(priorPendingMigration !== undefined && priorRemotePath !== undefined
							? {
								migratedFromRemotePath: priorRemotePath,
								oldPathDisposition: priorPendingMigration.oldPathDisposition,
								oldPathDeleted: false,
							}
							: {}),
					};
				const recordWithHistory: PublicationIndexRecordV2 = {
					...rb.updatedRecord,
					history: appendHistoryEntry(rb.updatedRecord.history, historyEntry),
				};
				await this.deps.indexService.upsertRecord(recordWithHistory);
				effectiveRecord = recordWithHistory;
				const refreshedBaseline = effectiveRecord.lastSubmittedBlobSha ?? effectiveRecord.lastMergedBlobSha ?? null;
				context = {
					...context,
					existingRecord: effectiveRecord,
					sourceChangedFromBaseline: refreshedBaseline !== null && processedContent.noteGitBlobSha1 !== refreshedBaseline,
					baselineShaShort: refreshedBaseline ? refreshedBaseline.slice(0, 8) : null,
					syncAdvisory: `${rb.advisoryMessage}${migrationAdvisorySuffix}`,
				};
			}

			if (remoteSync.kind === 'reconciliation-required') {
				return this.emit({
					kind: 'reconciliation-required',
					context,
					sourcePath,
					pendingPublish: remoteSync.pendingIntent,
					reason: remoteSync.reason,
					historyUrl: buildHistoryUrl(remoteSync.pendingIntent),
					pagesFetched: 0,
					commitsScanned: 0,
					actionError: null,
				});
			}

			if (remoteSync.kind === 'empty-repository' && profile.publishMode === 'pr') {
				allDiagnostics.push({
					source: 'sync',
					code: 'EMPTY_REPOSITORY_PR_UNSUPPORTED',
					severity: 'blocking',
					message: 'Target branch does not exist on GitHub yet. Create an initial commit on GitHub or switch to direct commit mode before opening a pull request.',
				});
				return this.emit({
					kind: 'preflight-blocked',
					context,
					sourcePath,
					snapshot,
					processedContent,
					processedAssets,
					mediaDiagnostics,
					diagnostics: allDiagnostics,
					unresolvedPrivateLinks: [],
					appliedResolutions: { ...this.pendingResolutions },
				});
			}

			if (
				remoteSync.kind === 'conflict'
				&& (
					remoteSync.conflictReason === 'OPEN_PR_PATH_CHANGE_BLOCKED'
					|| remoteSync.conflictReason === 'REMOTE_CASE_VARIANT_PATH_COLLISION'
				)
			) {
				allDiagnostics.push({
					source: 'sync',
					code: remoteSync.conflictReason,
					severity: 'blocking',
					message: formatConflictExplanation(remoteSync.conflictReason),
				});
				return this.emit({
					kind: 'preflight-blocked',
					context,
					sourcePath,
					snapshot,
					processedContent,
					processedAssets,
					mediaDiagnostics,
					diagnostics: allDiagnostics,
					unresolvedPrivateLinks: [],
					appliedResolutions: { ...this.pendingResolutions },
				});
			}

			const treeMatch = evaluateRemoteTreeMatch(
				remoteSync,
				processedContent.noteGitBlobSha1,
				processedAssets,
			);

			if (treeMatch.assetCollisions.length > 0) {
				for (const collision of treeMatch.assetCollisions) {
					allDiagnostics.push({
						source: 'sync',
						code: 'ASSET_COLLISION',
						severity: 'blocking',
						vaultPath: collision.sourceVaultPath,
						message: `Asset target path "${collision.targetRepoPath}" already exists on GitHub with different blob content (${collision.remoteBlobSha.slice(0, 8)}).`,
					});
				}
				return this.emit({
					kind: 'preflight-blocked',
					context,
					sourcePath,
					snapshot,
					processedContent,
					processedAssets,
					mediaDiagnostics,
					diagnostics: allDiagnostics,
					unresolvedPrivateLinks: [],
					appliedResolutions: { ...this.pendingResolutions },
				});
			}

			const isStillMigrating = effectiveRecord !== null
				&& effectiveRecord.remotePath !== processedContent.targetNotePath;
			let preparedMigration: PreparedPathMigration | null = null;
			if (isStillMigrating && effectiveRecord !== null) {
				const oldRemotePath = effectiveRecord.remotePath;
				const newRemotePath = processedContent.targetNotePath;
				const oldLower = oldRemotePath.normalize('NFC').toLowerCase();
				const allRecords = preloadedIndexRecords
					?? Object.values((await this.deps.indexService.loadWithStatus()).index.records);
				let claimedByOtherPending = false;
				for (const other of allRecords) {
					if (
						other.profileId !== profile.profileId
						|| other.targetRepo !== profile.targetRepo
						|| other.targetBranch !== profile.targetBranch
						|| other.localPath === sourcePath
					) {
						continue;
					}
					const otherPendingTargetLower = other.pendingMigration?.targetRemotePath.normalize('NFC').toLowerCase();
					const otherPendingPublishLower = other.pendingPublish?.remotePath.normalize('NFC').toLowerCase();
					if (otherPendingTargetLower === oldLower || otherPendingPublishLower === oldLower) {
						claimedByOtherPending = true;
						break;
					}
				}

				const oldFileStatus: RemoteMigrationOldFileStatus = (
					'migration' in remoteSync && remoteSync.migration !== undefined
				)
					? remoteSync.migration
					: {
						oldRemotePath,
						status: isSafeDeletableMarkdownPath(oldRemotePath, profile.contentDir)
							? 'missing'
							: 'outside-content-dir',
						remoteBlobSha: null,
						expectedBaselineBlobSha: effectiveRecord.lastMergedBlobSha,
						mode: null,
					};
				const exceedsFileCap = 1 + processedAssets.length + 1 > MAX_BATCH_TOTAL_FILES;
				preparedMigration = buildPreparedPathMigration({
					oldRemotePath,
					newRemotePath,
					oldFileStatus,
					contentDir: profile.contentDir,
					claimedByOtherPending,
					exceedsFileCap,
				});
			}

			const hasConflict = remoteSync.kind === 'conflict';
			const isNoOp = !hasConflict && preparedMigration === null && treeMatch.isNoOp;
			const conflictReason = remoteSync.kind === 'conflict'
				? formatConflictExplanation(remoteSync.conflictReason)
				: null;
			const remoteContent = remoteSync.kind === 'empty-repository' ? null : remoteSync.remoteContent;
			const remoteDiffLines = remoteContent !== null
				? computeLineDiff(remoteContent, processedContent.derivedMarkdown)
				: [];
			const targetAdvancementNotice = (remoteSync.kind === 'ready-direct' || remoteSync.kind === 'ready-pr')
				&& remoteSync.targetAdvancementNotice === true;

			const reusableAssetPaths: readonly PosixRelativePath[] = (
				remoteSync.kind === 'ready-direct' || remoteSync.kind === 'ready-pr'
			)
				? treeMatch.matchedAssetPaths
				: [];

			const repositoryVisibility: RepositoryVisibility = remoteSync.repositoryVisibility ?? 'unavailable';
			const repositoryVisibilityReason = remoteSync.repositoryVisibilityReason;

			const review: PreparedReviewData = {
				snapshot,
				processedContent,
				processedAssets,
				reusableAssetPaths,
				mediaDiagnostics,
				diagnostics: allDiagnostics,
				remoteSync,
				isNoOp,
				hasConflict,
				conflictReason,
				remoteDiffLines,
				targetAdvancementNotice,
				requiresExplicitOverwriteAck: hasConflict,
				explicitOverwriteAcked: false,
				appliedResolutions: { ...this.pendingResolutions },
				migration: preparedMigration,
				safetyScan,
				repositoryVisibility,
				...(repositoryVisibilityReason !== undefined ? { repositoryVisibilityReason } : {}),
			};

			const liveProfileAfterPrepare = await this.deps.siteProfileService.getActiveProfile();
			if (liveProfileAfterPrepare === null || !profilesMatchForPublish(liveProfileAfterPrepare, profile)) {
				return this.emit({
					kind: 'error',
					context,
					sourcePath,
					summary: 'Active site profile changed while preparing this note. Refresh preparation to continue.',
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: true,
				});
			}

			return this.emit({
				kind: 'review-ready',
				context,
				sourcePath,
				review,
			});
		} catch (error: unknown) {
			if (error instanceof IndexCorruptedError) {
				return this.emit({
					kind: 'index-corrupted',
					context,
					primaryError: error.primaryError,
					backupError: error.backupError,
					actionError: null,
				});
			}
			return this.emit({
				kind: 'error',
				context,
				sourcePath,
				summary: sanitizeErrorSummary(error),
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}
	}

	public saveUnsavedAndContinue(sourcePath: PosixRelativePath): Promise<WorkflowViewState> {
		return this.enqueue(() => this.saveUnsavedAndContinueInternal(sourcePath));
	}

	public resolvePrivateReferences(
		resolutions: Readonly<Record<string, UnresolvedRefAction>>,
	): Promise<WorkflowViewState> {
		return this.enqueue(() => this.resolvePrivateReferencesInternal(resolutions));
	}

	private async saveUnsavedAndContinueInternal(sourcePath: PosixRelativePath): Promise<WorkflowViewState> {
		if (!this.deps.vault.saveUnsavedViews) {
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath,
				summary: 'The active vault adapter cannot save open editor views automatically.',
				unchangedMessage: 'Save the open note editor manually, then refresh preparation.',
				retryable: false,
			});
		}
		try {
			await this.deps.vault.saveUnsavedViews(sourcePath);
		} catch (error: unknown) {
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath,
				summary: sanitizeErrorSummary(error),
				unchangedMessage: 'Open note buffers could not be saved; no GitHub actions ran.',
				retryable: true,
			});
		}
		return this.prepareCurrentNoteInternal(sourcePath);
	}

	private async resolvePrivateReferencesInternal(
		resolutions: Readonly<Record<string, UnresolvedRefAction>>,
	): Promise<WorkflowViewState> {
		const sourcePath = this.state.context.activeSourcePath;
		if (sourcePath === null) {
			return this.state;
		}
		const merged: Record<string, UnresolvedRefAction> = {
			...this.pendingResolutions,
			...resolutions,
		};
		this.pendingResolutions = merged;
		return this.prepareCurrentNoteInternal(sourcePath, merged);
	}

	public setConflictOverwriteAcknowledged(acked: boolean): WorkflowViewState {
		if (this.state.kind !== 'review-ready') {
			return this.state;
		}
		return this.emit({
			kind: 'review-ready',
			context: this.state.context,
			sourcePath: this.state.sourcePath,
			review: {
				...this.state.review,
				explicitOverwriteAcked: acked,
			},
		});
	}

	public setMigrationDeleteOldFile(deleteOld: boolean): WorkflowViewState {
		if (this.state.kind !== 'review-ready') {
			return this.state;
		}
		const migration = this.state.review.migration;
		if (migration === null) {
			return this.state;
		}
		if (deleteOld && (!migration.deleteOldEligible || migration.oldFileStatus.remoteBlobSha === null)) {
			return this.state;
		}
		const nextDisposition: OldPathDisposition = deleteOld ? 'delete-old' : 'keep-old';
		const nextExpectedSha = deleteOld ? migration.oldFileStatus.remoteBlobSha : null;
		return this.emit({
			kind: 'review-ready',
			context: this.state.context,
			sourcePath: this.state.sourcePath,
			review: {
				...this.state.review,
				migration: {
					...migration,
					oldPathDisposition: nextDisposition,
					expectedOldRemoteBlobSha: nextExpectedSha,
				},
			},
		});
	}

	public requestConfirmation(): Promise<PublishConfirmationSummary> {
		return this.enqueue(() => this.requestConfirmationInternal());
	}

	private async requestConfirmationInternal(): Promise<PublishConfirmationSummary> {
		if (isBatchActiveLockState(this.batchState.kind) || this.batchState.kind === 'reconciliation-required') {
			throw new Error('Finish or cancel the active batch publish workflow before confirming a single note.');
		}
		if (this.state.kind !== 'review-ready') {
			throw new Error('Publication confirmation requires a completed review-ready state.');
		}
		const { context, sourcePath, review } = this.state;
		const profile = context.profile;
		if (profile === null || !isValidGitHubRepoSlug(profile.targetRepo)) {
			throw new Error('Cannot request publication confirmation without a valid site profile.');
		}
		const hasBlocking = review.diagnostics.some(
			(diag) => diag.severity === 'blocking' || diag.severity === 'decision-required',
		);
		if (hasBlocking) {
			throw new Error('Cannot confirm publication while blocking diagnostics remain.');
		}
		if (review.hasConflict && !review.explicitOverwriteAcked) {
			throw new Error('Explicit remote conflict overwrite acknowledgement is required before confirming.');
		}

		const liveProfile = await this.deps.siteProfileService.getActiveProfile();
		if (liveProfile === null || !profilesMatchForPublish(liveProfile, profile)) {
			throw new Error('Active site profile changed since preparation. Refresh pre-flight before confirming publication.');
		}
		if (this.state.kind !== 'review-ready' || this.state.sourcePath !== sourcePath || this.state.context.profile?.profileId !== profile.profileId) {
			throw new Error('Workflow state changed while checking the active profile. Refresh pre-flight before confirming.');
		}

		const safetyScan = scanOutboundPublicationContent({
			filePath: review.processedContent.targetNotePath,
			markdownContent: review.processedContent.derivedMarkdown,
			remotePath: review.processedContent.targetNotePath,
			assetPaths: review.processedAssets.map((asset) => asset.targetRepoPath),
			sourcePath,
			sourceAssetPaths: review.processedAssets.map((asset) => asset.sourceVaultPath),
			...(review.processedContent.rawFrontmatterPrivacyFlags !== undefined
				? { extraFrontmatterFlags: review.processedContent.rawFrontmatterPrivacyFlags }
				: {}),
		});
		if (safetyScan.blockingFindings.length > 0) {
			throw new Error('Cannot confirm publication while blocking pre-publication credential or private-key findings remain.');
		}

		const nowMs = this.deps.clock.nowMs();
		const issuedAt = asIsoUtcTimestamp(new Date(nowMs).toISOString());
		const expiresAt = asIsoUtcTimestamp(new Date(nowMs + CONFIRMATION_TTL_MS).toISOString());
		const destination = buildConfirmationDestination(profile, review.repositoryVisibility);
		const artifactPins = buildArtifactPins(
			review.processedContent.targetNotePath,
			review.processedContent.noteSha256,
			review.processedContent.noteGitBlobSha1,
			review.processedAssets,
		);
		const migration = review.migration;
		const deleteOldRemotePath = migration !== null
			&& migration.oldPathDisposition === 'delete-old'
			&& migration.expectedOldRemoteBlobSha !== null
			? migration.oldRemotePath
			: null;
		const deletePins: PublishConfirmationDeletePin[] = deleteOldRemotePath !== null
			&& migration?.expectedOldRemoteBlobSha !== null
			&& migration?.expectedOldRemoteBlobSha !== undefined
			? [{ repoPath: deleteOldRemotePath, expectedBlobSha1: migration.expectedOldRemoteBlobSha }]
			: [];
		const snapshotHash = computeSingleMigrationSnapshotHash(review.snapshot.sourceSha256, migration);

		const session = this.deps.confirmationRegistry.issue({
			profileId: profile.profileId,
			destination,
			snapshotHash,
			artifactPins,
			...(deletePins.length > 0 ? { deletePins } : {}),
			safetyReviewHash: safetyScan.safetyReviewHash,
			issuedAt,
			expiresAt,
		});
		this.activeConfirmationHandle = {
			sessionId: session.sessionId,
			profileId: profile.profileId,
			destination,
			snapshotHash,
			artifactPins,
			deletePins,
			safetyReviewHash: safetyScan.safetyReviewHash,
		};

		const existingOpenPr = review.remoteSync.kind === 'ready-pr' ? review.remoteSync.existingOpenPr : null;
		const actionLabel: PublishConfirmationSummary['actionLabel'] = profile.publishMode === 'direct'
			? 'Direct commit'
			: existingOpenPr !== null
				? 'Update pull request'
				: 'Create pull request';

		const filesToWrite: PosixRelativePath[] = [
			review.processedContent.targetNotePath,
			...review.processedAssets.map((asset) => asset.targetRepoPath),
		];
		const filesToDelete: PosixRelativePath[] = deleteOldRemotePath !== null ? [deleteOldRemotePath] : [];
		const advisories: PreflightDiagnosticItem[] = review.diagnostics.filter(
			(diag) => diag.severity === 'advisory' && !diag.code.startsWith('REVIEW_'),
		);
		if (review.remoteSync.kind === 'ready-direct' && review.remoteSync.openPrAdvisory !== undefined) {
			advisories.push({
				source: 'sync',
				code: 'OPEN_PR_ADVISORY',
				severity: 'advisory',
				message: review.remoteSync.openPrAdvisory,
			});
		}
		const summary: PublishConfirmationSummary = {
			session,
			profileId: profile.profileId,
			owner: destination.owner,
			repo: destination.repo,
			targetRepo: profile.targetRepo,
			contentDir: profile.contentDir,
			publishMode: profile.publishMode,
			actionLabel,
			destinationSummary: `${profile.targetRepo}@${profile.targetBranch}`,
			targetBranch: profile.targetBranch,
			repositoryVisibility: review.repositoryVisibility,
			...(review.repositoryVisibilityReason !== undefined
				? { repositoryVisibilityReason: review.repositoryVisibilityReason }
				: {}),
			existingPrNumber: existingOpenPr?.prNumber ?? null,
			remoteNotePath: review.processedContent.targetNotePath,
			filesToWrite,
			filesToDelete,
			deleteOldRemotePath,
			migration,
			snapshotHash,
			noteBlobSha1: review.processedContent.noteGitBlobSha1,
			safetyReviewFindings: safetyScan.reviewFindings,
			safetyReviewHash: safetyScan.safetyReviewHash,
			safetyScanTruncated: safetyScan.truncated,
			advisories,
			hasConflict: review.hasConflict,
			conflictReason: review.conflictReason,
			defaultCommitMessage: `Publish ${review.processedContent.slug}`,
			defaultPrTitle: `Publish ${review.processedContent.slug}`,
			deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
		};

		this.emit({
			kind: 'confirming',
			context,
			sourcePath,
			review,
			confirmation: summary,
		});

		return summary;
	}

	public cancelConfirmation(): WorkflowViewState {
		this.revokeActiveConfirmationQuietly();
		if (this.state.kind !== 'confirming') {
			return this.state;
		}
		const review: PreparedReviewData = this.state.review.migration !== null
			? {
				...this.state.review,
				migration: {
					...this.state.review.migration,
					oldPathDisposition: 'keep-old',
					expectedOldRemoteBlobSha: null,
				},
			}
			: this.state.review;
		return this.emit({
			kind: 'review-ready',
			context: this.state.context,
			sourcePath: this.state.sourcePath,
			review,
		});
	}

	public executeConfirmedPublish(
		sessionId: string,
		commitMessage?: string,
		prTitle?: string,
		deleteOldRemotePathAcked = false,
		acknowledgedSafetyFindingIds: readonly string[] = [],
	): Promise<WorkflowViewState> {
		return this.enqueue(() => this.executeConfirmedPublishInternal(
			sessionId,
			commitMessage,
			prTitle,
			deleteOldRemotePathAcked,
			acknowledgedSafetyFindingIds,
		));
	}

	private async executeConfirmedPublishInternal(
		sessionId: string,
		commitMessage?: string,
		prTitle?: string,
		deleteOldRemotePathAcked = false,
		acknowledgedSafetyFindingIds: readonly string[] = [],
	): Promise<WorkflowViewState> {
		if (isBatchActiveLockState(this.batchState.kind) || this.batchState.kind === 'reconciliation-required') {
			this.revokeActiveConfirmationQuietly();
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath: this.state.context.activeSourcePath,
				summary: 'Finish or cancel the active batch publish workflow before publishing a single note.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}
		if (this.state.kind !== 'confirming' || this.state.confirmation.session.sessionId !== sessionId) {
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath: this.state.context.activeSourcePath,
				summary: 'Confirmation session is invalid or no longer active. Review and confirm again.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		const { context, sourcePath, review, confirmation } = this.state;
		if (confirmation.deleteOldRemotePath !== null && !deleteOldRemotePathAcked) {
			this.revokeActiveConfirmationQuietly();
			return this.emit({
				kind: 'error',
				context,
				sourcePath,
				summary: `Explicit deletion acknowledgement is required before deleting "${stripBidiAndControlChars(confirmation.deleteOldRemotePath)}".`,
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}
		const profile = context.profile;
		if (profile === null) {
			this.revokeActiveConfirmationQuietly();
			return this.emit({
				kind: 'error',
				context,
				sourcePath,
				summary: 'Active site profile could not be loaded.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: false,
			});
		}

		if (
			confirmation.session.profileId !== profile.profileId
			|| (context.existingRecord !== null && context.existingRecord.profileId !== profile.profileId)
		) {
			this.revokeActiveConfirmationQuietly();
			return this.emit({
				kind: 'stale',
				context,
				sourcePath,
				driftedPaths: [],
				review,
			});
		}

		// C-03: verify source, asset, and local index baseline freshness synchronously before any WAL or remote write.
		const freshness = await this.deps.contentPipeline.verifySnapshotFreshness(review.snapshot);
		if (!freshness.fresh) {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'stale',
				context,
				sourcePath,
				driftedPaths: freshness.driftedPaths,
				review,
			});
		}

		const liveRecord = await this.deps.indexService.getRecord(sourcePath, profile.profileId);
		if (!recordBaselineMatches(context.existingRecord, liveRecord)) {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'stale',
				context,
				sourcePath,
				driftedPaths: [sourcePath],
				review,
			});
		}

		// P1-02: exact No-Op completes with zero WAL writes and zero GitHub write calls.
		if (review.isNoOp) {
			this.consumeSessionQuietly(sessionId, profile, review);
			const totalAssets = review.processedAssets.length;
			return this.emit({
				kind: 'completed',
				context,
				sourcePath,
				result: {
					outcome: 'unchanged-noop',
					remotePath: review.processedContent.targetNotePath,
					matchedBlobSha: review.processedContent.noteGitBlobSha1,
					updatedRecord: context.existingRecord,
					summary: 'Remote note and processed assets already match local output; no commit was created.',
					assetTransfer: {
						totalAssets,
						uploadedAssets: 0,
						reusedAssets: totalAssets,
					},
				},
			});
		}

		const liveProfileBeforePat = await this.deps.siteProfileService.getActiveProfile();
		if (liveProfileBeforePat === null || !profilesMatchForPublish(liveProfileBeforePat, profile)) {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'stale',
				context,
				sourcePath,
				driftedPaths: [],
				review,
			});
		}

		const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(profile.profileId);
		if (token === null) {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'error',
				context: { ...context, hasPat: false },
				sourcePath,
				summary: 'GitHub token is missing; save a token in plugin settings and retry.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		const liveProfileAfterPat = await this.deps.siteProfileService.getActiveProfile();
		if (liveProfileAfterPat === null || !profilesMatchForPublish(liveProfileAfterPat, profile)) {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'stale',
				context,
				sourcePath,
				driftedPaths: [],
				review,
			});
		}

		// Re-run shared local safety check and validate commit/PR text before any WAL or remote write.
		const finalCommitMessagePreview = (commitMessage && commitMessage.trim().length > 0)
			? commitMessage.trim()
			: confirmation.defaultCommitMessage;
		const finalPrTitlePreview = (prTitle && prTitle.trim().length > 0)
			? prTitle.trim()
			: confirmation.defaultPrTitle;
		const commitTextCheck = validateBatchCommitText({
			commitMessage: finalCommitMessagePreview,
			...(profile.publishMode === 'pr' ? { prTitle: finalPrTitlePreview } : {}),
		});
		if (!commitTextCheck.ok) {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'error',
				context,
				sourcePath,
				summary: commitTextCheck.error,
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		const latestSafetyScan = scanOutboundPublicationContent({
			filePath: review.processedContent.targetNotePath,
			markdownContent: review.processedContent.derivedMarkdown,
			remotePath: review.processedContent.targetNotePath,
			assetPaths: review.processedAssets.map((asset) => asset.targetRepoPath),
			sourcePath,
			sourceAssetPaths: review.processedAssets.map((asset) => asset.sourceVaultPath),
			...(review.processedContent.rawFrontmatterPrivacyFlags !== undefined
				? { extraFrontmatterFlags: review.processedContent.rawFrontmatterPrivacyFlags }
				: {}),
		});
		if (latestSafetyScan.blockingFindings.length > 0) {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'error',
				context,
				sourcePath,
				summary: 'Blocked by local pre-publication safety checks. Remove detected credentials or private keys before publishing.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: false,
			});
		}
		if (latestSafetyScan.safetyReviewHash !== confirmation.safetyReviewHash) {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'stale',
				context,
				sourcePath,
				driftedPaths: [sourcePath],
				review,
			});
		}
		const safetyAckCheck = verifyAcknowledgedSafetyFindingIds(
			latestSafetyScan.reviewFindings,
			acknowledgedSafetyFindingIds,
		);
		if (!safetyAckCheck.ok) {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'error',
				context,
				sourcePath,
				summary: safetyAckCheck.error,
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		if (this.deps.gitProvider.getRepositoryVisibility !== undefined) {
			try {
				const liveVisibility = await this.deps.gitProvider.getRepositoryVisibility(profile, token);
				if (liveVisibility.visibility !== confirmation.repositoryVisibility) {
					this.consumeSessionQuietly(sessionId, profile, review);
					return this.emit({
						kind: 'stale',
						context,
						sourcePath,
						driftedPaths: [],
						review,
					});
				}
			} catch (error: unknown) {
				this.consumeSessionQuietly(sessionId, profile, review);
				return this.emit({
					kind: 'error',
					context,
					sourcePath,
					summary: sanitizeErrorSummary(error),
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: true,
				});
			}
		}

		this.emit({
			kind: 'publishing',
			context,
			sourcePath,
			review,
		});

		const remoteSync = review.remoteSync;
		if (remoteSync.kind === 'reconciliation-required') {
			this.consumeSessionQuietly(sessionId, profile, review);
			return this.emit({
				kind: 'reconciliation-required',
				context,
				sourcePath,
				pendingPublish: remoteSync.pendingIntent,
				reason: remoteSync.reason,
				historyUrl: buildHistoryUrl(remoteSync.pendingIntent),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: null,
			});
		}

		const intentId = this.uuidFactory();
		const baseCommitSha: GitCommitSha1 | null = remoteSync.kind === 'empty-repository'
			? null
			: remoteSync.baseCommitSha;
		const existingOpenPr = remoteSync.kind === 'ready-pr' ? remoteSync.existingOpenPr : null;
		const initialPrBranch = profile.publishMode === 'pr'
			? (existingOpenPr?.prBranch ?? deriveDefaultPrBranch(review.processedContent.targetNotePath))
			: null;

		const migration = confirmation.migration;
		const pendingIntent: PendingPublishIntentV1 = {
			intentId,
			publishMode: profile.publishMode,
			targetRepo: profile.targetRepo,
			targetBranch: profile.targetBranch,
			remotePath: review.processedContent.targetNotePath,
			expectedBlobSha: review.processedContent.noteGitBlobSha1,
			snapshotHash: review.snapshot.sourceSha256,
			prBranch: initialPrBranch,
			startedAt: this.deps.clock.nowIso(),
			baseCommitSha,
			...(migration !== null
				? {
					migratedFromRemotePath: migration.oldRemotePath,
					oldPathDisposition: migration.oldPathDisposition,
					expectedOldRemoteBlobSha: migration.oldPathDisposition === 'delete-old'
						? migration.expectedOldRemoteBlobSha
						: null,
				}
				: {}),
		};

		const baselineRecord: PublicationIndexRecordV2 = context.existingRecord ?? {
			localPath: sourcePath,
			profileId: profile.profileId,
			targetRepo: profile.targetRepo,
			targetBranch: profile.targetBranch,
			remotePath: review.processedContent.targetNotePath,
			lastMergedBlobSha: null,
			lastSubmittedBlobSha: null,
			lastCommitSha: null,
			lastPrNumber: null,
			prBranch: null,
			prHeadSha: null,
			updatedAt: this.deps.clock.nowIso(),
			lastVerifiedLive: null,
			history: [],
		};

		let persistedWithWal: PublicationIndexRecordV2;
		try {
			persistedWithWal = await this.deps.indexService.setPendingPublish(
				sourcePath,
				profile.profileId,
				baselineRecord,
				pendingIntent,
			);
		} catch (error: unknown) {
			this.consumeSessionQuietly(sessionId, profile, review);
			if (error instanceof IndexCorruptedError) {
				return this.emit({
					kind: 'index-corrupted',
					context,
					primaryError: error.primaryError,
					backupError: error.backupError,
					actionError: null,
				});
			}
			return this.emit({
				kind: 'error',
				context,
				sourcePath,
				summary: sanitizeErrorSummary(error),
				unchangedMessage: 'Could not write local publication intent before sending to GitHub; no remote changes ran.',
				retryable: true,
			});
		}

		const finalCommitMessage = (commitMessage && commitMessage.trim().length > 0)
			? commitMessage.trim()
			: confirmation.defaultCommitMessage;
		const finalPrTitle = (prTitle && prTitle.trim().length > 0)
			? prTitle.trim()
			: confirmation.defaultPrTitle;

		const reusableRemoteAssetBlobs = !review.hasConflict
			&& (remoteSync.kind === 'ready-direct' || remoteSync.kind === 'ready-pr')
			? deriveReusableRemoteAssetBlobs(remoteSync, review.processedAssets)
			: undefined;

		const deletePaths: RemotePathDeletionEntry[] = (
			confirmation.deleteOldRemotePath !== null
			&& migration?.expectedOldRemoteBlobSha !== null
			&& migration?.expectedOldRemoteBlobSha !== undefined
		)
			? [{
				newRemotePath: review.processedContent.targetNotePath,
				oldRemotePath: confirmation.deleteOldRemotePath,
				expectedOldRemoteBlobSha: migration.expectedOldRemoteBlobSha,
			}]
			: [];

		const payload: GitHubPublishPayload = {
			profile,
			localVaultPath: sourcePath,
			remotePath: review.processedContent.targetNotePath,
			markdownContent: review.processedContent.derivedMarkdown,
			markdownSha256: review.processedContent.noteSha256,
			markdownBlobSha1: review.processedContent.noteGitBlobSha1,
			assets: review.processedAssets,
			...(reusableRemoteAssetBlobs !== undefined ? { reusableRemoteAssetBlobs } : {}),
			baseCommitSha,
			...((remoteSync.kind === 'ready-direct' || remoteSync.kind === 'ready-pr')
				&& remoteSync.baseTreeSha !== undefined
				? { baseTreeSha: remoteSync.baseTreeSha }
				: {}),
			expectedRemoteBlobSha: remoteSync.kind === 'empty-repository'
				? null
				: remoteSync.remoteBlobSha,
			forceOverwriteConflict: review.hasConflict && review.explicitOverwriteAcked,
			commitMessage: finalCommitMessage,
			prTitle: finalPrTitle,
			existingPrBranch: existingOpenPr?.prBranch ?? null,
			existingPrNumber: existingOpenPr?.prNumber ?? null,
			intentId,
			snapshotHash: confirmation.snapshotHash,
			confirmationSessionId: sessionId,
			repositoryVisibility: confirmation.repositoryVisibility,
			safetyReviewHash: confirmation.safetyReviewHash,
			acknowledgedSafetyFindingIds: safetyAckCheck.ids,
			...(review.processedContent.rawFrontmatterPrivacyFlags !== undefined
				? { extraFrontmatterFlags: review.processedContent.rawFrontmatterPrivacyFlags }
				: {}),
			...(migration !== null
				? {
					migration: {
						oldRemotePath: migration.oldRemotePath,
						newRemotePath: migration.newRemotePath,
						oldPathDisposition: migration.oldPathDisposition,
						expectedOldRemoteBlobSha: migration.oldPathDisposition === 'delete-old'
							? migration.expectedOldRemoteBlobSha
							: null,
					},
				}
				: {}),
			...(deletePaths.length > 0 ? { deletePaths } : {}),
		};

		let active = true;
		let publishResult: PublishExecutionResult;
		try {
			publishResult = await this.deps.gitProvider.publish(payload, token, {
				onProgress: (event: PublishProgressEvent) => {
					if (
						!active
						|| this.state.kind !== 'publishing'
						|| event.intentId !== intentId
					) {
						return;
					}
					this.emit({
						...this.state,
						progress: event,
					});
				},
			});
		} finally {
			active = false;
		}
		if (this.activeConfirmationHandle?.sessionId === sessionId) {
			this.activeConfirmationHandle = null;
		}
		return this.handlePublishExecutionResult(
			sourcePath,
			profile,
			context,
			persistedWithWal,
			pendingIntent,
			publishResult,
			existingOpenPr !== null,
		);
	}

	public reconcilePending(): Promise<WorkflowViewState> {
		return this.enqueue(() => this.reconcilePendingInternal());
	}

	private async reconcilePendingInternal(): Promise<WorkflowViewState> {
		if (
			this.state.kind !== 'reconciliation-required'
			&& this.state.kind !== 'reconciling'
		) {
			return this.state;
		}
		const { context, sourcePath, pendingPublish } = this.state;
		const profile = context.profile;
		if (profile === null) {
			return this.emit({
				kind: 'reconciliation-required',
				context,
				sourcePath,
				pendingPublish,
				reason: 'Cannot reconcile without an active site profile.',
				historyUrl: buildHistoryUrl(pendingPublish),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: 'Configure the site profile in settings before reconciling.',
			});
		}

		const preMismatch = await this.verifyLiveProfileMatchesPending(
			profile,
			pendingPublish,
			context.existingRecord,
			'reconciling',
		);
		if (preMismatch !== null) {
			return this.emit({
				kind: 'reconciliation-required',
				context,
				sourcePath,
				pendingPublish,
				reason: preMismatch,
				historyUrl: buildHistoryUrl(pendingPublish),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: preMismatch,
			});
		}

		const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(profile.profileId);
		if (token === null) {
			return this.emit({
				kind: 'reconciliation-required',
				context: { ...context, hasPat: false },
				sourcePath,
				pendingPublish,
				reason: 'GitHub token is missing.',
				historyUrl: buildHistoryUrl(pendingPublish),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: 'Save a GitHub personal access token in plugin settings before reconciling.',
			});
		}

		this.emit({
			kind: 'reconciling',
			context,
			sourcePath,
			pendingPublish,
		});

		const baseRecord: PublicationIndexRecordV2 = context.existingRecord ?? {
			localPath: sourcePath,
			profileId: profile.profileId,
			targetRepo: pendingPublish.targetRepo,
			targetBranch: pendingPublish.targetBranch,
			remotePath: pendingPublish.remotePath,
			lastMergedBlobSha: null,
			lastSubmittedBlobSha: null,
			lastCommitSha: null,
			lastPrNumber: null,
			prBranch: pendingPublish.prBranch,
			prHeadSha: null,
			updatedAt: this.deps.clock.nowIso(),
			lastVerifiedLive: null,
			history: [],
			pendingPublish,
		};

		const recordWithPending: PublicationIndexRecordV2 = {
			...baseRecord,
			pendingPublish,
		};

		let siblingRecords: readonly PublicationIndexRecordV2[];
		try {
			siblingRecords = await this.deps.indexService.getRecordsByPendingIntentId(
				pendingPublish.intentId,
				profile.profileId,
			);
		} catch (error: unknown) {
			return this.emitReconcilePersistenceFailure(
				error,
				context,
				sourcePath,
				pendingPublish,
				'Failed to inspect pending sibling records before reconciling.',
			);
		}
		if (siblingRecords.length > 1) {
			if (this.deps.gitProvider.reconcilePendingBatch === undefined) {
				return this.emit({
					kind: 'reconciliation-required',
					context,
					sourcePath,
					pendingPublish,
					reason: 'This note belongs to a batch publish, but the Git provider does not support batch reconciliation.',
					historyUrl: buildHistoryUrl(pendingPublish),
					pagesFetched: 0,
					commitsScanned: 0,
					actionError: 'Batch reconciliation is unavailable.',
				});
			}
			const batchOutcome = await this.executeBatchReconcileCore(
				profile,
				token,
				pendingPublish,
				siblingRecords,
			);
			if (batchOutcome.kind === 'resolved-success') {
				const updatedCurrent = batchOutcome.nextRecords.find((r) => r.localPath === sourcePath) ?? null;
				return this.emit({
					kind: 'completed',
					context: withUpdatedRecord(context, updatedCurrent),
					sourcePath,
					result: {
						outcome: 'reconciled-success',
						summary: batchOutcome.summary,
						remotePath: pendingPublish.remotePath,
						updatedRecord: updatedCurrent,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
					},
				});
			}
			if (batchOutcome.kind === 'resolved-cleared') {
				const updatedCurrent = batchOutcome.nextRecords?.find((r) => r.localPath === sourcePath) ?? null;
				return this.emit({
					kind: 'error',
					context: withUpdatedRecord(
						batchOutcome.advisory ? { ...context, syncAdvisory: batchOutcome.advisory } : context,
						updatedCurrent,
					),
					sourcePath,
					summary: batchOutcome.summary,
					unchangedMessage: batchOutcome.advisory ?? 'Batch pending publish locks were cleared safely.',
					retryable: true,
				});
			}
			if (batchOutcome.kind === 'index-corrupted') {
				return this.emit({
					kind: 'index-corrupted',
					context,
					primaryError: batchOutcome.primaryError,
					backupError: batchOutcome.backupError,
					actionError: batchOutcome.actionError,
				});
			}
			return this.emit({
				kind: 'reconciliation-required',
				context,
				sourcePath,
				pendingPublish,
				reason: batchOutcome.reason,
				historyUrl: batchOutcome.historyUrl,
				pagesFetched: batchOutcome.pagesFetched,
				commitsScanned: batchOutcome.commitsScanned,
				actionError: batchOutcome.actionError,
			});
		}

		let outcome: Awaited<ReturnType<typeof this.deps.gitProvider.reconcilePending>>;
		try {
			outcome = await this.deps.gitProvider.reconcilePending(profile, token, recordWithPending);
		} catch (error: unknown) {
			return this.emit({
				kind: 'reconciliation-required',
				context,
				sourcePath,
				pendingPublish,
				reason: 'Automatic reconciliation failed.',
				historyUrl: buildHistoryUrl(pendingPublish),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: sanitizeErrorSummary(error),
			});
		}

		if (
			outcome.status === 'committed-and-merged'
			|| outcome.status === 'pr-open'
			|| outcome.status === 'pr-merged'
			|| outcome.status === 'pr-closed-unmerged'
			|| outcome.status === 'not-found-cleared'
		) {
			const postMismatch = await this.verifyLiveProfileMatchesPending(
				profile,
				pendingPublish,
				context.existingRecord,
				'saving reconciliation results',
			);
			if (postMismatch !== null) {
				return this.emit({
					kind: 'reconciliation-required',
					context,
					sourcePath,
					pendingPublish,
					reason: postMismatch,
					historyUrl: buildHistoryUrl(pendingPublish),
					pagesFetched: 0,
					commitsScanned: 0,
					actionError: postMismatch,
				});
			}
		}

		const safePendingIntentId = isSafeHistoryIntentId(pendingPublish.intentId)
			? pendingPublish.intentId
			: null;

		switch (outcome.status) {
			case 'committed-and-merged': {
				const isMigrating = pendingPublish.migratedFromRemotePath !== undefined
					&& pendingPublish.oldPathDisposition !== undefined;
				const oldPathDeleted = isMigrating
					&& pendingPublish.oldPathDisposition === 'delete-old'
					&& outcome.verifiedOldPathDeleted === true;
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(recordWithPending.history),
					kind: 'committed-direct',
					source: 'auto-reconcile',
					recordedAt: outcome.updatedAt,
					targetRepo: pendingPublish.targetRepo,
					targetBranch: pendingPublish.targetBranch,
					remotePath: pendingPublish.remotePath,
					commitSha: outcome.commitSha,
					blobSha: outcome.blobSha,
					snapshotHash: pendingPublish.snapshotHash,
					prNumber: null,
					prBranch: null,
					intentId: safePendingIntentId,
					...(isMigrating
						? {
							migratedFromRemotePath: pendingPublish.migratedFromRemotePath,
							oldPathDisposition: pendingPublish.oldPathDisposition,
							oldPathDeleted,
						}
						: {}),
				};
				const nextRecord = buildRecordWithoutPending(recordWithPending, {
					remotePath: pendingPublish.remotePath,
					lastMergedBlobSha: outcome.blobSha,
					lastSubmittedBlobSha: outcome.blobSha,
					lastCommitSha: outcome.commitSha,
					lastPrNumber: null,
					prBranch: null,
					prHeadSha: null,
					updatedAt: outcome.updatedAt,
					history: appendHistoryEntry(recordWithPending.history, historyEntry),
				});
				const persisted = await this.persistReconciledRecord(
					nextRecord,
					context,
					sourcePath,
					pendingPublish,
					`Reconciled direct commit ${outcome.commitSha.slice(0, 8)} on GitHub`,
				);
				if (!persisted.ok) {
					return persisted.state;
				}
				const migrationSummary: CompletedMigrationSummary | undefined = isMigrating && pendingPublish.migratedFromRemotePath !== undefined && pendingPublish.oldPathDisposition !== undefined
					? {
						oldRemotePath: pendingPublish.migratedFromRemotePath,
						newRemotePath: pendingPublish.remotePath,
						oldPathDisposition: pendingPublish.oldPathDisposition,
						oldPathDeleted,
					}
					: undefined;
				return this.emit({
					kind: 'completed',
					context: withUpdatedRecord(context, nextRecord),
					sourcePath,
					result: {
						outcome: 'reconciled-success',
						summary: isMigrating && pendingPublish.oldPathDisposition === 'delete-old' && !oldPathDeleted
							? `Reconciled remote direct commit ${outcome.commitSha.slice(0, 8)}; note that old remote file "${stripBidiAndControlChars(pendingPublish.migratedFromRemotePath ?? '')}" is still present on GitHub.`
							: `Reconciled remote direct commit ${outcome.commitSha.slice(0, 8)} and cleared pending state.`,
						remotePath: pendingPublish.remotePath,
						updatedRecord: nextRecord,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
						...(migrationSummary !== undefined ? { migration: migrationSummary } : {}),
					},
				});
			}
			case 'pr-open': {
				const isMigrating = pendingPublish.migratedFromRemotePath !== undefined
					&& pendingPublish.oldPathDisposition !== undefined;
				const nextRecordRemotePath = isMigrating && pendingPublish.migratedFromRemotePath !== undefined
					? pendingPublish.migratedFromRemotePath
					: pendingPublish.remotePath;
				const nextPendingMigration: PendingMigrationV2 | undefined = isMigrating && pendingPublish.oldPathDisposition !== undefined
					? {
						targetRemotePath: pendingPublish.remotePath,
						oldPathDisposition: pendingPublish.oldPathDisposition,
						expectedOldRemoteBlobSha: pendingPublish.oldPathDisposition === 'delete-old'
							? (pendingPublish.expectedOldRemoteBlobSha ?? null)
							: null,
					}
					: undefined;
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(recordWithPending.history),
					kind: recordWithPending.lastPrNumber === outcome.prNumber ? 'pr-updated' : 'pr-opened',
					source: 'auto-reconcile',
					recordedAt: outcome.updatedAt,
					targetRepo: pendingPublish.targetRepo,
					targetBranch: pendingPublish.targetBranch,
					remotePath: pendingPublish.remotePath,
					commitSha: outcome.prHeadSha,
					blobSha: outcome.blobSha,
					snapshotHash: pendingPublish.snapshotHash,
					prNumber: outcome.prNumber,
					prBranch: outcome.prBranch,
					intentId: safePendingIntentId,
					...(isMigrating
						? {
							migratedFromRemotePath: pendingPublish.migratedFromRemotePath,
							oldPathDisposition: pendingPublish.oldPathDisposition,
							oldPathDeleted: false,
						}
						: {}),
				};
				const nextRecord = buildRecordWithoutPending(recordWithPending, {
					remotePath: nextRecordRemotePath,
					lastSubmittedBlobSha: outcome.blobSha,
					lastCommitSha: outcome.prHeadSha,
					lastPrNumber: outcome.prNumber,
					prBranch: outcome.prBranch,
					prHeadSha: outcome.prHeadSha,
					updatedAt: outcome.updatedAt,
					history: appendHistoryEntry(recordWithPending.history, historyEntry),
					...(nextPendingMigration !== undefined ? { pendingMigration: nextPendingMigration } : {}),
				});
				const persisted = await this.persistReconciledRecord(
					nextRecord,
					context,
					sourcePath,
					pendingPublish,
					`Reconciled pull request #${outcome.prNumber} on GitHub`,
				);
				if (!persisted.ok) {
					return persisted.state;
				}
				const migrationSummary: CompletedMigrationSummary | undefined = isMigrating && pendingPublish.migratedFromRemotePath !== undefined && pendingPublish.oldPathDisposition !== undefined
					? {
						oldRemotePath: pendingPublish.migratedFromRemotePath,
						newRemotePath: pendingPublish.remotePath,
						oldPathDisposition: pendingPublish.oldPathDisposition,
						oldPathDeleted: false,
					}
					: undefined;
				return this.emit({
					kind: 'completed',
					context: withUpdatedRecord(context, nextRecord),
					sourcePath,
					result: {
						outcome: 'reconciled-success',
						summary: `Reconciled pull request #${outcome.prNumber} on "${outcome.prBranch}" and cleared pending state.`,
						remotePath: pendingPublish.remotePath,
						updatedRecord: nextRecord,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
						...(migrationSummary !== undefined ? { migration: migrationSummary } : {}),
					},
				});
			}
			case 'pr-merged': {
				const isMigrating = pendingPublish.migratedFromRemotePath !== undefined
					&& pendingPublish.oldPathDisposition !== undefined;
				const oldPathDeleted = isMigrating
					&& pendingPublish.oldPathDisposition === 'delete-old'
					&& outcome.verifiedOldPathDeleted === true;
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(recordWithPending.history),
					kind: 'pr-merged',
					source: 'auto-reconcile',
					recordedAt: outcome.updatedAt,
					targetRepo: pendingPublish.targetRepo,
					targetBranch: pendingPublish.targetBranch,
					remotePath: pendingPublish.remotePath,
					commitSha: outcome.commitSha,
					blobSha: outcome.blobSha,
					snapshotHash: pendingPublish.snapshotHash,
					prNumber: outcome.prNumber,
					prBranch: outcome.prBranch ?? pendingPublish.prBranch,
					intentId: safePendingIntentId,
					submittedMismatch: outcome.blobSha !== pendingPublish.expectedBlobSha,
					...(isMigrating
						? {
							migratedFromRemotePath: pendingPublish.migratedFromRemotePath,
							oldPathDisposition: pendingPublish.oldPathDisposition,
							oldPathDeleted,
						}
						: {}),
				};
				const nextRecord = buildRecordWithoutPending(recordWithPending, {
					remotePath: pendingPublish.remotePath,
					lastMergedBlobSha: outcome.blobSha,
					lastSubmittedBlobSha: outcome.blobSha,
					lastCommitSha: outcome.commitSha,
					lastPrNumber: null,
					prBranch: null,
					prHeadSha: null,
					updatedAt: outcome.updatedAt,
					history: appendHistoryEntry(recordWithPending.history, historyEntry),
				});
				const persisted = await this.persistReconciledRecord(
					nextRecord,
					context,
					sourcePath,
					pendingPublish,
					`Reconciled merged pull request #${outcome.prNumber} on GitHub`,
				);
				if (!persisted.ok) {
					return persisted.state;
				}
				const migrationSummary: CompletedMigrationSummary | undefined = isMigrating && pendingPublish.migratedFromRemotePath !== undefined && pendingPublish.oldPathDisposition !== undefined
					? {
						oldRemotePath: pendingPublish.migratedFromRemotePath,
						newRemotePath: pendingPublish.remotePath,
						oldPathDisposition: pendingPublish.oldPathDisposition,
						oldPathDeleted,
					}
					: undefined;
				return this.emit({
					kind: 'completed',
					context: withUpdatedRecord(context, nextRecord),
					sourcePath,
					result: {
						outcome: 'reconciled-success',
						summary: isMigrating && pendingPublish.oldPathDisposition === 'delete-old' && !oldPathDeleted
							? `Reconciled merged pull request #${outcome.prNumber}; note that old remote file "${stripBidiAndControlChars(pendingPublish.migratedFromRemotePath ?? '')}" is still present on GitHub.`
							: `Reconciled merged pull request #${outcome.prNumber} and updated baseline SHA.`,
						remotePath: pendingPublish.remotePath,
						updatedRecord: nextRecord,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
						...(migrationSummary !== undefined ? { migration: migrationSummary } : {}),
					},
				});
			}
			case 'pr-closed-unmerged': {
				const isMigrating = pendingPublish.migratedFromRemotePath !== undefined
					&& pendingPublish.oldPathDisposition !== undefined;
				const retainedRemotePath = pendingPublish.migratedFromRemotePath ?? recordWithPending.remotePath;
				const shouldClearLastCommitSha = recordWithPending.lastMergedBlobSha === null
					|| recordWithPending.lastCommitSha === recordWithPending.prHeadSha
					|| (outcome.prHeadSha !== null && recordWithPending.lastCommitSha === outcome.prHeadSha)
					|| recordWithPending.prHeadSha === null;
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(recordWithPending.history),
					kind: 'pr-closed',
					source: 'auto-reconcile',
					recordedAt: outcome.updatedAt,
					targetRepo: pendingPublish.targetRepo,
					targetBranch: pendingPublish.targetBranch,
					remotePath: pendingPublish.remotePath,
					commitSha: outcome.prHeadSha,
					blobSha: null,
					snapshotHash: pendingPublish.snapshotHash,
					prNumber: outcome.prNumber,
					prBranch: outcome.prBranch ?? pendingPublish.prBranch,
					intentId: safePendingIntentId,
					...(isMigrating
						? {
							migratedFromRemotePath: pendingPublish.migratedFromRemotePath,
							oldPathDisposition: pendingPublish.oldPathDisposition,
							oldPathDeleted: false,
						}
						: {}),
				};
				const nextRecord = buildRecordWithoutPending(recordWithPending, {
					remotePath: retainedRemotePath,
					lastSubmittedBlobSha: recordWithPending.lastMergedBlobSha,
					lastCommitSha: shouldClearLastCommitSha ? null : recordWithPending.lastCommitSha,
					lastPrNumber: null,
					prBranch: null,
					prHeadSha: null,
					updatedAt: outcome.updatedAt,
					history: appendHistoryEntry(recordWithPending.history, historyEntry),
				});
				const persisted = await this.persistReconciledRecord(
					nextRecord,
					context,
					sourcePath,
					pendingPublish,
					`Pull request #${outcome.prNumber} was closed without merging on GitHub`,
				);
				if (!persisted.ok) {
					return persisted.state;
				}
				const advisory = `Pull request #${outcome.prNumber} was closed without merging. Pending publish lock and stale pull request tracking were cleared; refresh pre-flight before publishing again.`;
				return this.emit({
					kind: 'error',
					context: withUpdatedRecord({ ...context, syncAdvisory: advisory }, nextRecord),
					sourcePath,
					summary: outcome.reason,
					unchangedMessage: advisory,
					retryable: true,
				});
			}
			case 'not-found-cleared': {
				const isMigrating = pendingPublish.migratedFromRemotePath !== undefined
					&& pendingPublish.oldPathDisposition !== undefined;
				const retainedRemotePath = pendingPublish.migratedFromRemotePath ?? recordWithPending.remotePath;
				if (safePendingIntentId !== null) {
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(recordWithPending.history),
						kind: 'reconciled-not-landed',
						source: 'auto-reconcile',
						recordedAt: outcome.updatedAt,
						targetRepo: pendingPublish.targetRepo,
						targetBranch: pendingPublish.targetBranch,
						remotePath: pendingPublish.remotePath,
						commitSha: null,
						blobSha: null,
						snapshotHash: pendingPublish.snapshotHash,
						prNumber: recordWithPending.lastPrNumber,
						prBranch: pendingPublish.prBranch,
						intentId: safePendingIntentId,
						...(isMigrating
							? {
								migratedFromRemotePath: pendingPublish.migratedFromRemotePath,
								oldPathDisposition: pendingPublish.oldPathDisposition,
								oldPathDeleted: false,
							}
							: {}),
					};
					const nextRecord = buildRecordWithoutPending(recordWithPending, {
						remotePath: retainedRemotePath,
						updatedAt: outcome.updatedAt,
						history: appendHistoryEntry(recordWithPending.history, historyEntry),
					});
					const persisted = await this.persistReconciledRecord(
						nextRecord,
						context,
						sourcePath,
						pendingPublish,
						'No matching commit landed on GitHub',
					);
					if (!persisted.ok) {
						return persisted.state;
					}
					return this.emit({
						kind: 'error',
						context: withUpdatedRecord(context, nextRecord),
						sourcePath,
						summary: outcome.reason,
						unchangedMessage: 'Pending publish lock was cleared safely because no matching remote commit landed.',
						retryable: true,
					});
				}
				try {
					const cleared = await this.deps.indexService.clearPendingPublish(sourcePath, profile.profileId);
					return this.emit({
						kind: 'error',
						context: withUpdatedRecord(context, cleared),
						sourcePath,
						summary: outcome.reason,
						unchangedMessage: 'Pending publish lock was cleared safely because no matching remote commit landed.',
						retryable: true,
					});
				} catch (error: unknown) {
					return this.emitReconcilePersistenceFailure(
						error,
						context,
						sourcePath,
						pendingPublish,
						'No matching commit landed on GitHub, but clearing the local pending lock failed.',
					);
				}
			}
			case 'unresolved-reconciliation-required': {
				return this.emit({
					kind: 'reconciliation-required',
					context,
					sourcePath,
					pendingPublish,
					reason: outcome.reason,
					historyUrl: isSafeHttpsUrl(outcome.historyUrl, 'github.com')
						? outcome.historyUrl
						: buildHistoryUrl(pendingPublish),
					pagesFetched: outcome.pagesFetched,
					commitsScanned: outcome.commitsScanned,
					actionError: null,
				});
			}
			case 'failed': {
				return this.emit({
					kind: 'reconciliation-required',
					context,
					sourcePath,
					pendingPublish,
					reason: 'Automatic reconciliation failed.',
					historyUrl: buildHistoryUrl(pendingPublish),
					pagesFetched: 0,
					commitsScanned: 0,
					actionError: outcome.summary,
				});
			}
		}
	}

	public manualBindCommitSha(rawCommitSha: string): Promise<WorkflowViewState> {
		return this.enqueue(() => this.manualBindCommitShaInternal(rawCommitSha));
	}

	private async manualBindCommitShaInternal(rawCommitSha: string): Promise<WorkflowViewState> {
		if (this.state.kind !== 'reconciliation-required') {
			return this.state;
		}
		const { context, sourcePath, pendingPublish } = this.state;
		const profile = context.profile;
		if (profile === null) {
			return this.emit({
				...this.state,
				actionError: 'Configure the site profile in settings before binding a commit SHA.',
			});
		}

		const preMismatch = await this.verifyLiveProfileMatchesPending(
			profile,
			pendingPublish,
			context.existingRecord,
			'binding a commit SHA',
		);
		if (preMismatch !== null) {
			return this.emit({
				...this.state,
				actionError: preMismatch,
			});
		}

		const normalizedSha = rawCommitSha.trim().toLowerCase();
		if (!isGitCommitSha1(normalizedSha)) {
			return this.emit({
				...this.state,
				actionError: 'Enter a valid 40-character lowercase hexadecimal commit SHA.',
			});
		}
		if (
			pendingPublish.baseCommitSha !== undefined
			&& pendingPublish.baseCommitSha !== null
			&& normalizedSha === pendingPublish.baseCommitSha
		) {
			return this.emit({
				...this.state,
				actionError: 'Commit SHA matches the pre-publish base commit; enter the commit produced by this publish.',
			});
		}

		const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(profile.profileId);
		if (token === null) {
			return this.emit({
				...this.state,
				actionError: 'GitHub token is missing; save a token in plugin settings first.',
			});
		}

		let siblingRecords: readonly PublicationIndexRecordV2[];
		try {
			siblingRecords = await this.deps.indexService.getRecordsByPendingIntentId(
				pendingPublish.intentId,
				profile.profileId,
			);
		} catch (error: unknown) {
			return this.emit({
				...this.state,
				actionError: sanitizeErrorSummary(error),
			});
		}
		if (siblingRecords.length > 1) {
			const batchRes = await this.manualBindBatchCommitShaCore(profile, token, pendingPublish, siblingRecords, normalizedSha);
			if (!batchRes.ok) {
				return this.emit({
					...this.state,
					actionError: batchRes.error,
				});
			}
			const updatedCurrent = batchRes.nextRecords.find((r) => r.localPath === sourcePath) ?? null;
			return this.emit({
				kind: 'completed',
				context: withUpdatedRecord(context, updatedCurrent),
				sourcePath,
				result: {
					outcome: 'reconciled-success',
					summary: batchRes.summary,
					remotePath: pendingPublish.remotePath,
					updatedRecord: updatedCurrent,
					deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
				},
			});
		}

		const pendingContext: PendingCommitVerificationContext = {
			intentId: pendingPublish.intentId,
			publishMode: pendingPublish.publishMode,
			targetRepo: pendingPublish.targetRepo,
			targetBranch: pendingPublish.targetBranch,
			prBranch: pendingPublish.prBranch,
			expectedPrNumber: pendingPublish.publishMode === 'pr'
				? (context.existingRecord?.lastPrNumber ?? null)
				: null,
			baseCommitSha: pendingPublish.baseCommitSha ?? null,
			...(pendingPublish.migratedFromRemotePath !== undefined
				? { migratedFromRemotePath: pendingPublish.migratedFromRemotePath }
				: {}),
		};

		let verification: Awaited<ReturnType<typeof this.deps.gitProvider.verifyCommitBySha>>;
		try {
			verification = await this.deps.gitProvider.verifyCommitBySha(
				profile,
				token,
				normalizedSha,
				pendingPublish.remotePath,
				pendingContext,
			);
		} catch (error: unknown) {
			return this.emit({
				...this.state,
				actionError: sanitizeErrorSummary(error),
			});
		}
		if (!verification.ok) {
			return this.emit({
				...this.state,
				actionError: verification.summary,
			});
		}
		if (verification.blobSha === null) {
			return this.emit({
				...this.state,
				actionError: `Commit ${verification.commitSha.slice(0, 8)} does not contain "${pendingPublish.remotePath}" on GitHub; cannot bind an unverified baseline.`,
			});
		}

		const verifiedBlobSha = verification.blobSha;
		const safePendingIntentId = isSafeHistoryIntentId(pendingPublish.intentId)
			? pendingPublish.intentId
			: null;
		const existingBase: PublicationIndexRecordV2 = context.existingRecord ?? {
			localPath: sourcePath,
			profileId: profile.profileId,
			targetRepo: pendingPublish.targetRepo,
			targetBranch: pendingPublish.targetBranch,
			remotePath: pendingPublish.remotePath,
			lastMergedBlobSha: null,
			lastSubmittedBlobSha: null,
			lastCommitSha: null,
			lastPrNumber: null,
			prBranch: pendingPublish.prBranch,
			prHeadSha: null,
			updatedAt: this.deps.clock.nowIso(),
			lastVerifiedLive: null,
			history: [],
		};

		const isMigrating = pendingPublish.migratedFromRemotePath !== undefined
			&& pendingPublish.oldPathDisposition !== undefined;
		let nextRecord: PublicationIndexRecordV2;
		let migrationSummary: CompletedMigrationSummary | undefined;
		if (pendingPublish.publishMode === 'direct') {
			if (isMigrating && pendingPublish.oldPathDisposition === 'delete-old' && verification.oldPathCheckAmbiguous === true) {
				return this.emit({
					...this.state,
					actionError: `Could not verify unambiguously whether old remote file "${stripBidiAndControlChars(pendingPublish.migratedFromRemotePath ?? '')}" was deleted in commit ${verification.commitSha.slice(0, 8)}; check GitHub manually before binding.`,
				});
			}
			const oldPathDeleted = isMigrating
				&& pendingPublish.oldPathDisposition === 'delete-old'
				&& verification.verifiedOldPathDeleted === true;
			const nowIso = this.deps.clock.nowIso();
			const historyEntry: PublicationHistoryEntryV2 = {
				entryId: this.nextHistoryEntryId(existingBase.history),
				kind: 'committed-direct',
				source: 'manual-bind',
				recordedAt: nowIso,
				targetRepo: pendingPublish.targetRepo,
				targetBranch: pendingPublish.targetBranch,
				remotePath: pendingPublish.remotePath,
				commitSha: verification.commitSha,
				blobSha: verifiedBlobSha,
				snapshotHash: pendingPublish.snapshotHash,
				prNumber: null,
				prBranch: null,
				intentId: safePendingIntentId,
				...(isMigrating
					? {
						migratedFromRemotePath: pendingPublish.migratedFromRemotePath,
						oldPathDisposition: pendingPublish.oldPathDisposition,
						oldPathDeleted,
					}
					: {}),
			};
			if (isMigrating && pendingPublish.migratedFromRemotePath !== undefined && pendingPublish.oldPathDisposition !== undefined) {
				migrationSummary = {
					oldRemotePath: pendingPublish.migratedFromRemotePath,
					newRemotePath: pendingPublish.remotePath,
					oldPathDisposition: pendingPublish.oldPathDisposition,
					oldPathDeleted,
				};
			}
			nextRecord = {
				...buildRecordWithoutPending(existingBase, {
					remotePath: pendingPublish.remotePath,
					lastMergedBlobSha: verifiedBlobSha,
					lastSubmittedBlobSha: verifiedBlobSha,
					lastCommitSha: verification.commitSha,
					lastPrNumber: null,
					prBranch: null,
					prHeadSha: null,
					updatedAt: nowIso,
					history: appendHistoryEntry(existingBase.history, historyEntry),
				}),
				targetRepo: pendingPublish.targetRepo,
				targetBranch: pendingPublish.targetBranch,
			};
		} else {
			const associatedPr = verification.associatedPr;
			if (!associatedPr) {
				return this.emit({
					...this.state,
					actionError: 'Pull request verification metadata is missing; cannot bind commit SHA without verifying the associated PR.',
				});
			}
			if (associatedPr.merged) {
				if (associatedPr.mergeCommitSha === null || associatedPr.mergedBlobSha === null) {
					return this.emit({
						...this.state,
						actionError: `Merged pull request #${associatedPr.prNumber} did not provide a verifiable merge commit and blob SHA.`,
					});
				}
				if (isMigrating && pendingPublish.oldPathDisposition === 'delete-old' && verification.oldPathCheckAmbiguous === true) {
					return this.emit({
						...this.state,
						actionError: `Could not verify unambiguously whether old remote file "${stripBidiAndControlChars(pendingPublish.migratedFromRemotePath ?? '')}" was deleted in merged PR #${associatedPr.prNumber}; check GitHub manually before binding.`,
					});
				}
				const oldPathDeleted = isMigrating
					&& pendingPublish.oldPathDisposition === 'delete-old'
					&& verification.verifiedOldPathDeleted === true;
				const nowIso = this.deps.clock.nowIso();
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(existingBase.history),
					kind: 'pr-merged',
					source: 'manual-bind',
					recordedAt: nowIso,
					targetRepo: pendingPublish.targetRepo,
					targetBranch: pendingPublish.targetBranch,
					remotePath: pendingPublish.remotePath,
					commitSha: associatedPr.mergeCommitSha,
					blobSha: associatedPr.mergedBlobSha,
					snapshotHash: pendingPublish.snapshotHash,
					prNumber: associatedPr.prNumber,
					prBranch: associatedPr.headRef,
					intentId: safePendingIntentId,
					submittedMismatch: associatedPr.mergedBlobSha !== pendingPublish.expectedBlobSha,
					...(isMigrating
						? {
							migratedFromRemotePath: pendingPublish.migratedFromRemotePath,
							oldPathDisposition: pendingPublish.oldPathDisposition,
							oldPathDeleted,
						}
						: {}),
				};
				if (isMigrating && pendingPublish.migratedFromRemotePath !== undefined && pendingPublish.oldPathDisposition !== undefined) {
					migrationSummary = {
						oldRemotePath: pendingPublish.migratedFromRemotePath,
						newRemotePath: pendingPublish.remotePath,
						oldPathDisposition: pendingPublish.oldPathDisposition,
						oldPathDeleted,
					};
				}
				nextRecord = {
					...buildRecordWithoutPending(existingBase, {
						remotePath: pendingPublish.remotePath,
						lastMergedBlobSha: associatedPr.mergedBlobSha,
						lastSubmittedBlobSha: associatedPr.mergedBlobSha,
						lastCommitSha: associatedPr.mergeCommitSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: nowIso,
						history: appendHistoryEntry(existingBase.history, historyEntry),
					}),
					targetRepo: pendingPublish.targetRepo,
					targetBranch: pendingPublish.targetBranch,
				};
			} else if (associatedPr.state === 'open') {
				const nextRecordRemotePath = isMigrating && pendingPublish.migratedFromRemotePath !== undefined
					? pendingPublish.migratedFromRemotePath
					: pendingPublish.remotePath;
				const nextPendingMigration: PendingMigrationV2 | undefined = isMigrating && pendingPublish.oldPathDisposition !== undefined
					? {
						targetRemotePath: pendingPublish.remotePath,
						oldPathDisposition: pendingPublish.oldPathDisposition,
						expectedOldRemoteBlobSha: pendingPublish.oldPathDisposition === 'delete-old'
							? (pendingPublish.expectedOldRemoteBlobSha ?? null)
							: null,
					}
					: undefined;
				const nowIso = this.deps.clock.nowIso();
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(existingBase.history),
					kind: existingBase.lastPrNumber === associatedPr.prNumber ? 'pr-updated' : 'pr-opened',
					source: 'manual-bind',
					recordedAt: nowIso,
					targetRepo: pendingPublish.targetRepo,
					targetBranch: pendingPublish.targetBranch,
					remotePath: pendingPublish.remotePath,
					commitSha: verification.commitSha,
					blobSha: verifiedBlobSha,
					snapshotHash: pendingPublish.snapshotHash,
					prNumber: associatedPr.prNumber,
					prBranch: associatedPr.headRef,
					intentId: safePendingIntentId,
					...(isMigrating
						? {
							migratedFromRemotePath: pendingPublish.migratedFromRemotePath,
							oldPathDisposition: pendingPublish.oldPathDisposition,
							oldPathDeleted: false,
						}
						: {}),
				};
				if (isMigrating && pendingPublish.migratedFromRemotePath !== undefined && pendingPublish.oldPathDisposition !== undefined) {
					migrationSummary = {
						oldRemotePath: pendingPublish.migratedFromRemotePath,
						newRemotePath: pendingPublish.remotePath,
						oldPathDisposition: pendingPublish.oldPathDisposition,
						oldPathDeleted: false,
					};
				}
				nextRecord = {
					...buildRecordWithoutPending(existingBase, {
						remotePath: nextRecordRemotePath,
						lastSubmittedBlobSha: verifiedBlobSha,
						lastCommitSha: verification.commitSha,
						lastPrNumber: associatedPr.prNumber,
						prBranch: associatedPr.headRef,
						prHeadSha: verification.commitSha,
						updatedAt: nowIso,
						history: appendHistoryEntry(existingBase.history, historyEntry),
						...(nextPendingMigration !== undefined ? { pendingMigration: nextPendingMigration } : {}),
					}),
					targetRepo: pendingPublish.targetRepo,
					targetBranch: pendingPublish.targetBranch,
				};
			} else {
				return this.emit({
					...this.state,
					actionError: `Associated pull request #${associatedPr.prNumber} is neither open nor merged; pending publish state was preserved.`,
				});
			}
		}

		const postMismatch = await this.verifyLiveProfileMatchesPending(
			profile,
			pendingPublish,
			context.existingRecord,
			'binding a commit SHA',
		);
		if (postMismatch !== null) {
			return this.emit({
				...this.state,
				actionError: postMismatch,
			});
		}

		const persisted = await this.persistReconciledRecord(
			nextRecord,
			context,
			sourcePath,
			pendingPublish,
			`Verified commit ${verification.commitSha.slice(0, 8)} on GitHub`,
		);
		if (!persisted.ok) {
			return persisted.state;
		}
		return this.emit({
			kind: 'completed',
			context: withUpdatedRecord(context, nextRecord),
			sourcePath,
			result: {
				outcome: 'reconciled-success',
				summary: `Verified commit ${verification.commitSha.slice(0, 8)} on GitHub and updated the local publication index.`,
				remotePath: pendingPublish.remotePath,
				updatedRecord: nextRecord,
				deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
				...(migrationSummary !== undefined ? { migration: migrationSummary } : {}),
			},
		});
	}

	public manualConfirmNotLanded(): Promise<WorkflowViewState> {
		return this.enqueue(() => this.manualConfirmNotLandedInternal());
	}

	private async manualConfirmNotLandedInternal(): Promise<WorkflowViewState> {
		if (this.state.kind !== 'reconciliation-required') {
			return this.state;
		}
		const { context, sourcePath, pendingPublish } = this.state;
		const profile = context.profile;
		if (profile === null) {
			return this.emit({
				...this.state,
				actionError: 'Configure the site profile before clearing pending state.',
			});
		}

		const mismatch = await this.verifyLiveProfileMatchesPending(
			profile,
			pendingPublish,
			context.existingRecord,
			'clearing pending state',
		);
		if (mismatch !== null) {
			return this.emit({
				...this.state,
				actionError: mismatch,
			});
		}

		try {
			const siblings = await this.deps.indexService.getRecordsByPendingIntentId(
				pendingPublish.intentId,
				profile.profileId,
			);
			if (siblings.length > 1) {
				const res = await this.manualConfirmBatchNotLandedCore(profile, pendingPublish, siblings);
				if (!res.ok) {
					return this.emit({
						...this.state,
						actionError: res.error,
					});
				}
				const updatedCurrent = res.nextRecords?.find((r) => r.localPath === sourcePath) ?? null;
				return this.emit({
					kind: 'idle',
					context: withUpdatedRecord(context, updatedCurrent),
					activeSourcePath: sourcePath,
				});
			}
			const safePendingIntentId = isSafeHistoryIntentId(pendingPublish.intentId)
				? pendingPublish.intentId
				: null;
			let updated: PublicationIndexRecordV2 | null;
			if (context.existingRecord !== null && safePendingIntentId !== null) {
				const isMigrating = pendingPublish.migratedFromRemotePath !== undefined
					&& pendingPublish.oldPathDisposition !== undefined;
				const retainedRemotePath = pendingPublish.migratedFromRemotePath ?? context.existingRecord.remotePath;
				const nowIso = this.deps.clock.nowIso();
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(context.existingRecord.history),
					kind: 'reconciled-not-landed',
					source: 'manual-not-landed',
					recordedAt: nowIso,
					targetRepo: context.existingRecord.targetRepo,
					targetBranch: context.existingRecord.targetBranch,
					remotePath: pendingPublish.remotePath,
					commitSha: null,
					blobSha: null,
					snapshotHash: pendingPublish.snapshotHash,
					prNumber: context.existingRecord.lastPrNumber,
					prBranch: context.existingRecord.prBranch,
					intentId: safePendingIntentId,
					...(isMigrating
						? {
							migratedFromRemotePath: pendingPublish.migratedFromRemotePath,
							oldPathDisposition: pendingPublish.oldPathDisposition,
							oldPathDeleted: false,
						}
						: {}),
				};
				updated = buildRecordWithoutPending(context.existingRecord, {
					remotePath: retainedRemotePath,
					updatedAt: nowIso,
					history: appendHistoryEntry(context.existingRecord.history, historyEntry),
				});
				await this.deps.indexService.upsertRecord(updated);
			} else {
				updated = await this.deps.indexService.clearPendingPublish(sourcePath, profile.profileId);
			}
			return this.emit({
				kind: 'idle',
				context: withUpdatedRecord(context, updated),
				activeSourcePath: sourcePath,
			});
		} catch (error: unknown) {
			if (error instanceof IndexCorruptedError) {
				return this.emit({
					kind: 'index-corrupted',
					context,
					primaryError: error.primaryError,
					backupError: error.backupError,
					actionError: null,
				});
			}
			return this.emit({
				...this.state,
				actionError: sanitizeErrorSummary(error),
			});
		}
	}

	public manualRelink(
		remotePath: PosixRelativePath,
		recoveredMergedBlobSha?: GitBlobSha1 | null,
	): Promise<WorkflowViewState> {
		return this.enqueue(() => this.manualRelinkInternal(remotePath, recoveredMergedBlobSha));
	}

	private async manualRelinkInternal(
		remotePath: PosixRelativePath,
		recoveredMergedBlobSha?: GitBlobSha1 | null,
	): Promise<WorkflowViewState> {
		if (this.state.kind === 'index-corrupted') {
			return this.emit({
				...this.state,
				actionError: 'Manual relink cannot write while the local publication index is corrupted and locked. Repair or remove the corrupted index files before relinking.',
			});
		}
		const sourcePath = this.state.context.activeSourcePath;
		const profile = this.state.context.profile;
		if (sourcePath === null || profile === null) {
			return this.state;
		}
		if (this.state.context.existingRecord?.pendingPublish !== undefined) {
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath,
				summary: 'Cannot manually relink while a pending publish operation is unresolved. Reconcile it first.',
				unchangedMessage: 'Publication index was not modified.',
				retryable: false,
			});
		}
		const liveProfile = await this.deps.siteProfileService.getActiveProfile();
		if (
			liveProfile === null
			|| liveProfile.profileId !== profile.profileId
			|| liveProfile.targetRepo !== profile.targetRepo
			|| liveProfile.targetBranch !== profile.targetBranch
		) {
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath,
				summary: 'Active site profile changed before manual relink could run. Refresh the workspace and try again.',
				unchangedMessage: 'Publication index was not modified.',
				retryable: true,
			});
		}
		if (!safeRepoTargetPath(remotePath)) {
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath,
				summary: 'Target repository path is invalid or points to a protected directory.',
				unchangedMessage: 'Publication index was not modified.',
				retryable: false,
			});
		}
		if (recoveredMergedBlobSha !== undefined && recoveredMergedBlobSha !== null && !isGitBlobSha1(recoveredMergedBlobSha)) {
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath,
				summary: 'Recovered blob SHA must be empty or a 40-character lowercase hex SHA-1.',
				unchangedMessage: 'Publication index was not modified.',
				retryable: false,
			});
		}

		try {
			const updatedRecord = await this.deps.indexService.manualRelink({
				localPath: sourcePath,
				remotePath,
				profile,
				...(recoveredMergedBlobSha !== undefined ? { recoveredMergedBlobSha } : {}),
			});
			const nextContext = withUpdatedRecord({
				...this.state.context,
				recoveredFromBackup: false,
			}, updatedRecord);
			return this.emit({
				kind: 'idle',
				context: nextContext,
				activeSourcePath: sourcePath,
			});
		} catch (error: unknown) {
			if (error instanceof IndexCorruptedError) {
				return this.emit({
					kind: 'index-corrupted',
					context: this.state.context,
					primaryError: error.primaryError,
					backupError: error.backupError,
					actionError: 'Publication index files on disk remain corrupted and locked. Repair or remove the corrupted index files before relinking.',
				});
			}
			return this.emit({
				kind: 'error',
				context: this.state.context,
				sourcePath,
				summary: sanitizeErrorSummary(error),
				unchangedMessage: 'Publication index was not modified.',
				retryable: true,
			});
		}
	}

	private async handlePublishExecutionResult(
		sourcePath: PosixRelativePath,
		profile: AstroSiteProfileV1,
		context: WorkflowContextSummary,
		recordWithWal: PublicationIndexRecordV2,
		pendingIntent: PendingPublishIntentV1,
		publishResult: PublishExecutionResult,
		isUpdatingExistingPr: boolean,
	): Promise<WorkflowViewState> {
		const safePendingIntentId = isSafeHistoryIntentId(pendingIntent.intentId)
			? pendingIntent.intentId
			: null;
		switch (publishResult.status) {
			case 'succeeded-direct': {
				const isMigrating = pendingIntent.migratedFromRemotePath !== undefined
					&& pendingIntent.oldPathDisposition !== undefined;
				const oldPathDeleted = isMigrating && pendingIntent.oldPathDisposition === 'delete-old';
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(recordWithWal.history),
					kind: 'committed-direct',
					source: 'publish',
					recordedAt: publishResult.updatedAt,
					targetRepo: pendingIntent.targetRepo,
					targetBranch: pendingIntent.targetBranch,
					remotePath: pendingIntent.remotePath,
					commitSha: publishResult.commitSha,
					blobSha: publishResult.publishedBlobSha,
					snapshotHash: pendingIntent.snapshotHash,
					prNumber: null,
					prBranch: null,
					intentId: safePendingIntentId,
					...(isMigrating
						? {
							migratedFromRemotePath: pendingIntent.migratedFromRemotePath,
							oldPathDisposition: pendingIntent.oldPathDisposition,
							oldPathDeleted,
						}
						: {}),
				};
				const nextRecord = buildRecordWithoutPending(recordWithWal, {
					remotePath: pendingIntent.remotePath,
					lastMergedBlobSha: publishResult.publishedBlobSha,
					lastSubmittedBlobSha: publishResult.publishedBlobSha,
					lastCommitSha: publishResult.commitSha,
					lastPrNumber: null,
					prBranch: null,
					prHeadSha: null,
					updatedAt: publishResult.updatedAt,
					history: appendHistoryEntry(recordWithWal.history, historyEntry),
				});
				try {
					await this.deps.indexService.upsertRecord(nextRecord);
				} catch (error: unknown) {
					return this.emitPostCommitPersistenceFailure(
						error,
						context,
						sourcePath,
						recordWithWal,
						pendingIntent,
						`GitHub direct commit ${publishResult.commitSha.slice(0, 8)} succeeded, but saving the updated publication index failed.`,
					);
				}
				const migrationSummary: CompletedMigrationSummary | undefined = isMigrating && pendingIntent.migratedFromRemotePath !== undefined && pendingIntent.oldPathDisposition !== undefined
					? {
						oldRemotePath: pendingIntent.migratedFromRemotePath,
						newRemotePath: pendingIntent.remotePath,
						oldPathDisposition: pendingIntent.oldPathDisposition,
						oldPathDeleted,
					}
					: undefined;
				return this.emit({
					kind: 'completed',
					context: withUpdatedRecord(context, nextRecord),
					sourcePath,
					result: {
						outcome: 'committed-direct',
						commitSha: publishResult.commitSha,
						publishedBlobSha: publishResult.publishedBlobSha,
						commitUrl: publishResult.commitUrl,
						remotePath: pendingIntent.remotePath,
						updatedRecord: nextRecord,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
						...(publishResult.assetTransfer !== undefined ? { assetTransfer: publishResult.assetTransfer } : {}),
						...(migrationSummary !== undefined ? { migration: migrationSummary } : {}),
					},
				});
			}
			case 'succeeded-pr': {
				// PR submission must NEVER advance lastMergedBlobSha or remotePath before merge is verified.
				const isMigrating = pendingIntent.migratedFromRemotePath !== undefined
					&& pendingIntent.oldPathDisposition !== undefined;
				const nextRecordRemotePath = isMigrating && pendingIntent.migratedFromRemotePath !== undefined
					? pendingIntent.migratedFromRemotePath
					: pendingIntent.remotePath;
				const nextPendingMigration: PendingMigrationV2 | undefined = isMigrating && pendingIntent.oldPathDisposition !== undefined
					? {
						targetRemotePath: pendingIntent.remotePath,
						oldPathDisposition: pendingIntent.oldPathDisposition,
						expectedOldRemoteBlobSha: pendingIntent.oldPathDisposition === 'delete-old'
							? (pendingIntent.expectedOldRemoteBlobSha ?? null)
							: null,
					}
					: undefined;
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(recordWithWal.history),
					kind: isUpdatingExistingPr ? 'pr-updated' : 'pr-opened',
					source: 'publish',
					recordedAt: publishResult.updatedAt,
					targetRepo: pendingIntent.targetRepo,
					targetBranch: pendingIntent.targetBranch,
					remotePath: pendingIntent.remotePath,
					commitSha: publishResult.commitSha,
					blobSha: publishResult.publishedBlobSha,
					snapshotHash: pendingIntent.snapshotHash,
					prNumber: publishResult.prNumber,
					prBranch: publishResult.prBranch,
					intentId: safePendingIntentId,
					...(isMigrating
						? {
							migratedFromRemotePath: pendingIntent.migratedFromRemotePath,
							oldPathDisposition: pendingIntent.oldPathDisposition,
							oldPathDeleted: false,
						}
						: {}),
				};
				const nextRecord = buildRecordWithoutPending(recordWithWal, {
					remotePath: nextRecordRemotePath,
					lastSubmittedBlobSha: publishResult.publishedBlobSha,
					lastCommitSha: publishResult.commitSha,
					lastPrNumber: publishResult.prNumber,
					prBranch: publishResult.prBranch,
					prHeadSha: publishResult.prHeadSha,
					updatedAt: publishResult.updatedAt,
					history: appendHistoryEntry(recordWithWal.history, historyEntry),
					...(nextPendingMigration !== undefined ? { pendingMigration: nextPendingMigration } : {}),
				});
				try {
					await this.deps.indexService.upsertRecord(nextRecord);
				} catch (error: unknown) {
					return this.emitPostCommitPersistenceFailure(
						error,
						context,
						sourcePath,
						recordWithWal,
						pendingIntent,
						`GitHub pull request #${publishResult.prNumber} succeeded, but saving the updated publication index failed.`,
					);
				}
				const migrationSummary: CompletedMigrationSummary | undefined = isMigrating && pendingIntent.migratedFromRemotePath !== undefined && pendingIntent.oldPathDisposition !== undefined
					? {
						oldRemotePath: pendingIntent.migratedFromRemotePath,
						newRemotePath: pendingIntent.remotePath,
						oldPathDisposition: pendingIntent.oldPathDisposition,
						oldPathDeleted: false,
					}
					: undefined;
				return this.emit({
					kind: 'completed',
					context: withUpdatedRecord(context, nextRecord),
					sourcePath,
					result: {
						outcome: 'committed-pr',
						commitSha: publishResult.commitSha,
						publishedBlobSha: publishResult.publishedBlobSha,
						prNumber: publishResult.prNumber,
						prBranch: publishResult.prBranch,
						prHeadSha: publishResult.prHeadSha,
						prUrl: publishResult.prUrl,
						remotePath: pendingIntent.remotePath,
						updatedRecord: nextRecord,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
						...(publishResult.assetTransfer !== undefined ? { assetTransfer: publishResult.assetTransfer } : {}),
						...(migrationSummary !== undefined ? { migration: migrationSummary } : {}),
					},
				});
			}
			case 'reconciliation-required': {
				let updatedPending = pendingIntent;
				let updatedWalRecord = recordWithWal;
				if (publishResult.prBranch !== null && publishResult.prBranch !== pendingIntent.prBranch) {
					updatedPending = {
						...pendingIntent,
						prBranch: publishResult.prBranch,
					};
					try {
						updatedWalRecord = await this.deps.indexService.setPendingPublish(
							sourcePath,
							profile.profileId,
							recordWithWal,
							updatedPending,
						);
					} catch (error: unknown) {
						return this.emitReconcilePersistenceFailure(
							error,
							context,
							sourcePath,
							updatedPending,
							'GitHub publish entered reconciliation, and updating pending pull request metadata in the local index failed.',
						);
					}
				}

				this.emit({
					kind: 'reconciliation-required',
					context: withUpdatedRecord(context, updatedWalRecord),
					sourcePath,
					pendingPublish: updatedPending,
					reason: publishResult.reason,
					historyUrl: buildHistoryUrl(updatedPending),
					pagesFetched: 0,
					commitsScanned: 0,
					actionError: null,
				});

				return this.reconcilePendingInternal();
			}
			case 'conflict': {
				try {
					const cleared = await this.deps.indexService.clearPendingPublish(sourcePath, profile.profileId);
					return this.emit({
						kind: 'error',
						context: withUpdatedRecord(context, cleared),
						sourcePath,
						summary: `Remote ref conflict during publish: ${publishResult.reason}`,
						unchangedMessage: 'Pending lock was cleared; refresh preparation to review updated remote changes.',
						retryable: true,
					});
				} catch (error: unknown) {
					return this.emitPostCommitPersistenceFailure(
						error,
						context,
						sourcePath,
						recordWithWal,
						pendingIntent,
						`Remote ref conflict occurred (${publishResult.reason}) and clearing the local pending lock failed.`,
					);
				}
			}
			case 'failed': {
				try {
					const cleared = await this.deps.indexService.clearPendingPublish(sourcePath, profile.profileId);
					return this.emit({
						kind: 'error',
						context: withUpdatedRecord(context, cleared),
						sourcePath,
						summary: publishResult.summary,
						unchangedMessage: 'Publish failed before updating the remote branch; pending lock cleared safely.',
						retryable: publishResult.retryable,
					});
				} catch (error: unknown) {
					return this.emitPostCommitPersistenceFailure(
						error,
						context,
						sourcePath,
						recordWithWal,
						pendingIntent,
						`Publish failed (${publishResult.summary}) and clearing the local pending lock failed.`,
					);
				}
			}
		}
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.workflowQueue.then(operation, operation);
		this.workflowQueue = run.then(() => undefined, () => undefined);
		return run;
	}

	private async verifyLiveProfileMatchesPending(
		loadedProfile: AstroSiteProfileV1,
		pendingPublish: PendingPublishIntentV1,
		existingRecord: PublicationIndexRecordV2 | null,
		actionLabel: string,
	): Promise<string | null> {
		let liveProfile: AstroSiteProfileV1 | null;
		try {
			liveProfile = await this.deps.siteProfileService.getActiveProfile();
		} catch (error: unknown) {
			return sanitizeErrorSummary(error);
		}
		if (
			liveProfile === null
			|| liveProfile.profileId !== loadedProfile.profileId
			|| liveProfile.targetRepo !== pendingPublish.targetRepo
			|| liveProfile.targetBranch !== pendingPublish.targetBranch
		) {
			return `Active site profile is unavailable or no longer matches the pending publish profile, repository, or branch; restore the original profile before ${actionLabel}.`;
		}
		if (
			loadedProfile.targetRepo !== pendingPublish.targetRepo
			|| loadedProfile.targetBranch !== pendingPublish.targetBranch
		) {
			return 'Loaded site profile destination does not match the pending publish target repository or branch.';
		}
		if (existingRecord !== null) {
			if (
				existingRecord.profileId !== loadedProfile.profileId
				|| existingRecord.targetRepo !== pendingPublish.targetRepo
				|| existingRecord.targetBranch !== pendingPublish.targetBranch
				|| (
					existingRecord.pendingPublish !== undefined
					&& existingRecord.pendingPublish.intentId !== pendingPublish.intentId
				)
			) {
				return 'Existing publication index record does not match the active profile or pending publish intent.';
			}
		}
		return null;
	}

	private async persistReconciledRecord(
		nextRecord: PublicationIndexRecordV2,
		context: WorkflowContextSummary,
		sourcePath: PosixRelativePath,
		pendingPublish: PendingPublishIntentV1,
		remoteOutcomeSummary: string,
	): Promise<{ readonly ok: true } | { readonly ok: false; readonly state: WorkflowViewState }> {
		try {
			await this.deps.indexService.upsertRecord(nextRecord);
			return { ok: true };
		} catch (error: unknown) {
			return {
				ok: false,
				state: this.emitReconcilePersistenceFailure(
					error,
					context,
					sourcePath,
					pendingPublish,
					`${remoteOutcomeSummary}, but saving the local publication index failed.`,
				),
			};
		}
	}

	private emitReconcilePersistenceFailure(
		error: unknown,
		context: WorkflowContextSummary,
		sourcePath: PosixRelativePath,
		pendingPublish: PendingPublishIntentV1,
		message: string,
	): WorkflowViewState {
		if (error instanceof IndexCorruptedError) {
			return this.emit({
				kind: 'index-corrupted',
				context,
				primaryError: error.primaryError,
				backupError: error.backupError,
				actionError: `${message} (${error.message})`,
			});
		}
		return this.emit({
			kind: 'reconciliation-required',
			context,
			sourcePath,
			pendingPublish,
			reason: message,
			historyUrl: buildHistoryUrl(pendingPublish),
			pagesFetched: 0,
			commitsScanned: 0,
			actionError: `${message} ${sanitizeErrorSummary(error)}`,
		});
	}

	private emitPostCommitPersistenceFailure(
		error: unknown,
		context: WorkflowContextSummary,
		sourcePath: PosixRelativePath,
		recordWithWal: PublicationIndexRecordV2,
		pendingIntent: PendingPublishIntentV1,
		remoteOutcomeHint: string,
	): WorkflowViewState {
		const walContext = withUpdatedRecord(context, recordWithWal);
		const pending = recordWithWal.pendingPublish ?? pendingIntent;
		if (error instanceof IndexCorruptedError) {
			return this.emit({
				kind: 'index-corrupted',
				context: walContext,
				primaryError: error.primaryError,
				backupError: error.backupError,
				actionError: remoteOutcomeHint,
			});
		}
		return this.emit({
			kind: 'reconciliation-required',
			context: walContext,
			sourcePath,
			pendingPublish: pending,
			reason: remoteOutcomeHint,
			historyUrl: buildHistoryUrl(pending),
			pagesFetched: 0,
			commitsScanned: 0,
			actionError: `${remoteOutcomeHint} ${sanitizeErrorSummary(error)}`,
		});
	}

	private async loadBaseContext(
		sourcePath: PosixRelativePath | null,
		protectedNoteReason: string | null,
	): Promise<{
		readonly context: WorkflowContextSummary;
		readonly corrupted: IndexCorruptedError | null;
	}> {
		const dataState = await this.deps.siteProfileService.loadState();

		let profile: AstroSiteProfileV1 | null = null;
		let availableProfiles: readonly SiteProfileSummary[] = [];
		let settingsCorruptedReason: string | null = null;
		let isLegacyV3Settings = false;
		let legacyQueueWarning: string | null = null;

		if (dataState.kind === 'v4' || dataState.kind === 'fresh-empty') {
			availableProfiles = toProfileSummaries(dataState.envelope.profiles);
			profile = dataState.envelope.activeProfileId !== null
				? dataState.envelope.profiles.find((entry) => entry.profileId === dataState.envelope.activeProfileId) ?? null
				: null;
			if (dataState.envelope.legacyQueueArchive !== undefined) {
				legacyQueueWarning = computeLegacyQueueWarning(dataState.envelope.legacyQueueArchive);
			}
		} else if (dataState.kind === 'v3') {
			isLegacyV3Settings = true;
			availableProfiles = toProfileSummaries(dataState.suggestedEnvelope.profiles);
			profile = dataState.envelope.activeProfile;
			if (dataState.envelope.legacyQueueArchive !== undefined) {
				legacyQueueWarning = computeLegacyQueueWarning(dataState.envelope.legacyQueueArchive);
			}
		} else if (dataState.kind === 'legacy-v1' || dataState.kind === 'legacy-v2') {
			legacyQueueWarning = computeLegacyQueueWarning(dataState.rawLegacyData);
		} else if (dataState.kind === 'corrupted') {
			settingsCorruptedReason = dataState.error;
			legacyQueueWarning = dataState.unsupportedFutureVersion
				? dataState.error
				: `Plugin settings data is corrupted (${dataState.error}); save will remain blocked until repaired.`;
		} else {
			const rechecked = parsePluginDataEnvelope(null);
			if (rechecked.kind === 'fresh-empty') {
				availableProfiles = toProfileSummaries(rechecked.envelope.profiles);
				profile = null;
			}
		}

		const hasPat = profile !== null
			? await this.deps.siteProfileService.getPatPresence(profile.profileId)
			: false;

		try {
			const indexStatus = await this.deps.indexService.loadWithStatus();
			let existingRecord: PublicationIndexRecordV2 | null = null;
			if (sourcePath !== null && profile !== null) {
				existingRecord = await this.deps.indexService.getRecord(sourcePath, profile.profileId);
			}

			const baselineSha = existingRecord?.lastSubmittedBlobSha ?? existingRecord?.lastMergedBlobSha ?? null;
			let sourceChangedFromBaseline = false;
			if (sourcePath !== null && profile !== null && existingRecord !== null && baselineSha !== null) {
				sourceChangedFromBaseline = await this.detectFastSourceChange(
					sourcePath,
					profile,
					existingRecord,
					baselineSha,
				);
			}

			return {
				corrupted: null,
				context: {
					activeSourcePath: sourcePath,
					protectedNoteReason,
					profile,
					availableProfiles,
					settingsCorruptedReason,
					isLegacyV3Settings,
					hasPat,
					existingRecord,
					legacyQueueWarning,
					recoveredFromBackup: indexStatus.recoveredFromBackup,
					sourceChangedFromBaseline,
					baselineShaShort: baselineSha ? baselineSha.slice(0, 8) : null,
					syncAdvisory: null,
				},
			};
		} catch (error: unknown) {
			if (error instanceof IndexCorruptedError) {
				return {
					corrupted: error,
					context: {
						activeSourcePath: sourcePath,
						protectedNoteReason,
						profile,
						availableProfiles,
						settingsCorruptedReason,
						isLegacyV3Settings,
						hasPat,
						existingRecord: null,
						legacyQueueWarning,
						recoveredFromBackup: false,
						sourceChangedFromBaseline: false,
						baselineShaShort: null,
						syncAdvisory: null,
					},
				};
			}
			throw error;
		}
	}

	private async detectFastSourceChange(
		sourcePath: PosixRelativePath,
		profile: AstroSiteProfileV1,
		existingRecord: PublicationIndexRecordV2,
		baselineSha: GitBlobSha1,
	): Promise<boolean> {
		try {
			const rawMarkdown = await this.deps.vault.readNote(sourcePath);
			if (rawMarkdown === null) {
				return false;
			}
			const referencedAssets = this.deps.contentPipeline.discoverReferencedAssets(
				rawMarkdown,
				profile,
				sourcePath,
				(linkTarget, fromPath) => this.deps.vault.resolveLinkTarget(linkTarget, fromPath),
			);
			if (referencedAssets.length > 0) {
				return false;
			}
			const snapshot = await this.deps.contentPipeline.captureSnapshot(sourcePath, profile);
			const publishedSlugMap = await this.deps.indexService.buildPublishedSlugMap(profile);
			const processed = await this.deps.contentPipeline.process(snapshot, profile, {
				publishedSlugMap,
				existingRecord,
				processedAssetPathsBySource: {},
				resolveVaultAssetPath: (linkTarget, fromPath) => this.deps.vault.resolveLinkTarget(linkTarget, fromPath),
			});
			if (!processed.ok) {
				return false;
			}
			return processed.noteGitBlobSha1 !== baselineSha;
		} catch {
			return false;
		}
	}

	private revokeActiveConfirmationQuietly(): void {
		const handle = this.activeConfirmationHandle;
		this.activeConfirmationHandle = null;
		if (!handle) {
			return;
		}
		try {
			this.deps.confirmationRegistry.consume(handle.sessionId, {
				profileId: handle.profileId,
				destination: handle.destination,
				snapshotHash: handle.snapshotHash,
				artifactPins: handle.artifactPins,
				...(handle.deletePins.length > 0 ? { deletePins: handle.deletePins } : {}),
				...(handle.safetyReviewHash !== undefined ? { safetyReviewHash: handle.safetyReviewHash } : {}),
			});
		} catch {
			// Ignore expiration or replay if already consumed/expired.
		}
	}

	private consumeSessionQuietly(
		sessionId: string,
		profile: AstroSiteProfileV1 | null,
		review: PreparedReviewData,
	): void {
		const handle = this.activeConfirmationHandle?.sessionId === sessionId
			? this.activeConfirmationHandle
			: null;
		if (handle !== null) {
			this.activeConfirmationHandle = null;
			try {
				this.deps.confirmationRegistry.consume(sessionId, {
					profileId: handle.profileId,
					destination: handle.destination,
					snapshotHash: handle.snapshotHash,
					artifactPins: handle.artifactPins,
					...(handle.deletePins.length > 0 ? { deletePins: handle.deletePins } : {}),
					...(handle.safetyReviewHash !== undefined ? { safetyReviewHash: handle.safetyReviewHash } : {}),
				});
			} catch {
				// Ignore expiration or replay if already consumed/expired.
			}
			return;
		}
		if (profile === null || !isValidGitHubRepoSlug(profile.targetRepo)) {
			return;
		}
		const deletePins: PublishConfirmationDeletePin[] = (
			review.migration !== null
			&& review.migration.oldPathDisposition === 'delete-old'
			&& review.migration.expectedOldRemoteBlobSha !== null
		)
			? [{ repoPath: review.migration.oldRemotePath, expectedBlobSha1: review.migration.expectedOldRemoteBlobSha }]
			: [];
		try {
			this.deps.confirmationRegistry.consume(sessionId, {
				profileId: profile.profileId,
				destination: buildConfirmationDestination(profile, review.repositoryVisibility),
				snapshotHash: computeSingleMigrationSnapshotHash(review.snapshot.sourceSha256, review.migration),
				artifactPins: buildArtifactPins(
					review.processedContent.targetNotePath,
					review.processedContent.noteSha256,
					review.processedContent.noteGitBlobSha1,
					review.processedAssets,
				),
				...(deletePins.length > 0 ? { deletePins } : {}),
				safetyReviewHash: review.safetyScan.safetyReviewHash,
			});
		} catch {
			// Ignore expiration or replay if already consumed/expired.
		}
	}

	private currentObservationRecordKey(): string | null {
		const ctx = this.state.context;
		if (ctx.existingRecord !== null) {
			return indexRecordKey(ctx.existingRecord.localPath, ctx.existingRecord.profileId);
		}
		if (ctx.activeSourcePath !== null && ctx.profile !== null) {
			return indexRecordKey(ctx.activeSourcePath, ctx.profile.profileId);
		}
		return null;
	}

	private getOrCreateObservationEntry(recordKey: string, profileId: string): DeploymentObservationEntry {
		let entry = this.observationMap.get(recordKey);
		if (!entry) {
			entry = {
				profileId,
				ciBySha: new Map(),
				liveBySha: new Map(),
				persistenceStatus: 'idle',
				persistenceWarning: null,
			};
			this.observationMap.set(recordKey, entry);
		}
		return entry;
	}

	private nextHistoryEntryId(existingHistory: readonly PublicationHistoryEntryV2[]): string {
		const candidate = this.uuidFactory();
		if (isValidReleaseId(candidate) && !existingHistory.some((item) => item.entryId === candidate)) {
			return candidate;
		}
		return crypto.randomUUID();
	}

	private currentInFlightPinKey(
		lane: 'ci' | 'live',
		target: ReturnType<typeof resolveVerificationTarget>,
	): string | null {
		if (target.kind === 'none') {
			return null;
		}
		const recordKey = this.currentObservationRecordKey();
		if (recordKey === null) {
			return null;
		}
		const prefix = `${this.targetVersion}|${lane}|${recordKey}|${target.commitSha}`;
		if (lane === 'ci') {
			return this.activeCiInFlight?.pinKey === prefix ? prefix : null;
		}
		return this.activeLiveInFlight?.pinKey.startsWith(`${prefix}|`) === true
			? this.activeLiveInFlight.pinKey
			: null;
	}

	private isStoredVerificationStale(
		lastVerified: StoredSessionVerifiedEntry,
		target: ReturnType<typeof resolveVerificationTarget>,
	): boolean {
		const rec = this.state.context.existingRecord;
		const profile = this.state.context.profile;
		const dv = profile?.deploymentVerification;
		return (
			target.kind !== 'merged-commit'
			|| target.commitSha !== lastVerified.commitSha
			|| rec === null
			|| rec.targetRepo !== lastVerified.targetRepo
			|| rec.targetBranch !== lastVerified.targetBranch
			|| rec.remotePath !== lastVerified.remotePath
			|| profile === null
			|| profile.targetRepo !== lastVerified.targetRepo
			|| profile.targetBranch !== lastVerified.targetBranch
			|| profile.siteBase !== lastVerified.siteBase
			|| dv?.enabled !== true
			|| dv.siteOriginUrl !== lastVerified.siteOriginUrl
			|| dv.githubEnvironment !== lastVerified.environment
			|| dv.beaconRelativePath !== lastVerified.beaconRelativePath
		);
	}

	private captureObservationPin(
		profile: AstroSiteProfileV1,
		record: PublicationIndexRecordV2,
		target: { readonly kind: 'merged-commit' | 'pr-head'; readonly commitSha: GitCommitSha1 },
	): ObservationPin {
		const dv = profile.deploymentVerification;
		return {
			targetVersion: this.targetVersion,
			recordKey: indexRecordKey(record.localPath, record.profileId),
			profileId: profile.profileId,
			targetKind: target.kind,
			commitSha: target.commitSha,
			targetRepo: profile.targetRepo,
			targetBranch: profile.targetBranch,
			remotePath: record.remotePath,
			siteBase: profile.siteBase,
			environment: dv?.githubEnvironment ?? 'github-pages',
			siteOriginUrl: dv?.siteOriginUrl ?? '',
			beaconRelativePath: dv?.beaconRelativePath ?? null,
			enabled: dv?.enabled === true,
		};
	}

	private isObservationPinValid(pin: ObservationPin): boolean {
		if (
			this.targetVersion !== pin.targetVersion
			|| isObservationLockedState(this.state.kind)
			|| isBatchObservationLockedState(this.batchState.kind)
		) {
			return false;
		}
		const rec = this.state.context.existingRecord;
		const profile = this.state.context.profile;
		if (rec === null || profile === null || profile.profileId !== pin.profileId) {
			return false;
		}
		if (indexRecordKey(rec.localPath, rec.profileId) !== pin.recordKey) {
			return false;
		}
		const currentTarget = resolveVerificationTarget(rec);
		if (currentTarget.kind !== pin.targetKind || currentTarget.commitSha !== pin.commitSha) {
			return false;
		}
		const dv = profile.deploymentVerification;
		return (
			profile.targetRepo === pin.targetRepo
			&& profile.targetBranch === pin.targetBranch
			&& rec.remotePath === pin.remotePath
			&& profile.siteBase === pin.siteBase
			&& (dv?.githubEnvironment ?? 'github-pages') === pin.environment
			&& (dv?.siteOriginUrl ?? '') === pin.siteOriginUrl
			&& (dv?.beaconRelativePath ?? null) === pin.beaconRelativePath
			&& (dv?.enabled === true) === pin.enabled
		);
	}

	private emitObservation(): DeploymentObservationSnapshot {
		const snapshot = this.getDeploymentObservation();
		for (const listener of this.observationListeners) {
			listener(snapshot);
		}
		return snapshot;
	}

	private emitBatch(nextState: BatchWorkflowState): BatchWorkflowState {
		const prevKind = this.batchState.kind;
		this.batchState = nextState;
		const enteredLockedState = !isBatchObservationLockedState(prevKind) && isBatchObservationLockedState(nextState.kind);
		if (enteredLockedState) {
			this.targetVersion += 1;
		}
		for (const listener of this.batchListeners) {
			listener(nextState);
		}
		if (enteredLockedState || prevKind !== nextState.kind) {
			this.emitObservation();
		}
		return nextState;
	}

	private revokeActiveBatchConfirmationQuietly(): void {
		const handle = this.activeBatchConfirmationHandle;
		this.activeBatchConfirmationHandle = null;
		if (!handle) {
			return;
		}
		try {
			this.deps.confirmationRegistry.consume(handle.sessionId, {
				profileId: handle.profileId,
				destination: handle.destination,
				snapshotHash: handle.snapshotHash,
				artifactPins: handle.artifactPins,
				...(handle.deletePins.length > 0 ? { deletePins: handle.deletePins } : {}),
				...(handle.safetyReviewHash !== undefined ? { safetyReviewHash: handle.safetyReviewHash } : {}),
			});
		} catch {
			// Ignore expiration or replay if already consumed/expired.
		}
	}

	public prepareBatch(selectedPaths: readonly PosixRelativePath[]): Promise<BatchWorkflowState> {
		return this.enqueue(() => this.prepareBatchInternal(selectedPaths));
	}

	private async prepareBatchInternal(selectedPaths: readonly PosixRelativePath[]): Promise<BatchWorkflowState> {
		if (
			this.state.kind === 'preparing'
			|| this.state.kind === 'confirming'
			|| this.state.kind === 'publishing'
			|| this.state.kind === 'reconciling'
			|| this.state.kind === 'reconciliation-required'
			|| this.state.kind === 'index-corrupted'
		) {
			return this.emitBatch({
				kind: 'error',
				summary: 'Finish or resolve the active single-note workflow before starting a batch publish.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}
		if (
			this.batchState.kind === 'preparing'
			|| this.batchState.kind === 'confirming'
			|| this.batchState.kind === 'publishing'
			|| this.batchState.kind === 'reconciling'
		) {
			return this.batchState;
		}
		const rawSelectedPaths: unknown = selectedPaths;
		if (!Array.isArray(rawSelectedPaths) || selectedPaths.length === 0 || selectedPaths.length > MAX_BATCH_NOTES) {
			return this.emitBatch({
				kind: 'error',
				summary: `Select between 1 and ${MAX_BATCH_NOTES} Markdown notes for a batch publish.`,
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		const configDir = this.deps.vault.getConfigDir();
		const uniqueLower = new Set<string>();
		const uniquePaths: PosixRelativePath[] = [];
		for (const rawPath of selectedPaths) {
			if (
				typeof rawPath !== 'string'
				|| !safeVaultContentPath(rawPath, configDir)
				|| !rawPath.toLowerCase().endsWith('.md')
				|| rawPath.split('/').some((seg) => seg.startsWith('.'))
			) {
				return this.emitBatch({
					kind: 'error',
					summary: `Selected path "${typeof rawPath === 'string' ? rawPath : 'invalid'}" is not a publishable vault Markdown note.`,
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: true,
				});
			}
			const lower = rawPath.normalize('NFC').toLowerCase();
			if (uniqueLower.has(lower)) {
				continue;
			}
			uniqueLower.add(lower);
			uniquePaths.push(rawPath);
		}
		uniquePaths.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

		if (uniquePaths.length === 0 || uniquePaths.length > MAX_BATCH_NOTES) {
			return this.emitBatch({
				kind: 'error',
				summary: `Select between 1 and ${MAX_BATCH_NOTES} unique Markdown notes for a batch publish.`,
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		const profile = await this.deps.siteProfileService.getActiveProfile();
		if (profile === null || !isValidGitHubRepoSlug(profile.targetRepo)) {
			return this.emitBatch({
				kind: 'error',
				summary: 'Configure a valid Astro site profile and target repository in plugin settings before batch publishing.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(profile.profileId);
		if (token === null) {
			return this.emitBatch({
				kind: 'error',
				summary: 'Save a valid GitHub personal access token in plugin settings before batch publishing.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		let batchIndexRecords: Readonly<Record<string, PublicationIndexRecordV2>>;
		try {
			const loaded = await this.deps.indexService.loadWithStatus();
			batchIndexRecords = loaded.index.records;
		} catch (error: unknown) {
			if (error instanceof IndexCorruptedError) {
				return this.emitBatch({
					kind: 'index-corrupted',
					primaryError: error.primaryError,
					backupError: error.backupError,
					actionError: null,
				});
			}
			return this.emitBatch({
				kind: 'error',
				summary: sanitizeErrorSummary(error),
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		if (this.deps.gitProvider.checkRemoteSyncStatusBatch === undefined) {
			return this.emitBatch({
				kind: 'error',
				summary: 'The active Git provider does not support batch remote sync checks.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: false,
			});
		}

		this.revokeActiveBatchConfirmationQuietly();
		this.batchPreflightCancelled = false;
		this.emitBatch({
			kind: 'preparing',
			profile,
			currentIndex: 0,
			totalCount: uniquePaths.length,
			currentPath: uniquePaths[0] ?? null,
		});

		try {
			const computeBaseEligibleEntries = (
				records: Readonly<Record<string, PublicationIndexRecordV2>>,
			): readonly PublishedSlugEntry[] => Object.values(records)
				.filter((record) => isEligiblePublishedSlugRecord(record, profile))
				.map((record) => ({
					localPath: record.localPath,
					remotePath: record.remotePath,
				}));

			let baseEligibleEntries = computeBaseEligibleEntries(batchIndexRecords);
			let basePublishedSlugMap: ReadonlyMap<string, string> = buildPublishedSlugMapFromEntries(
				profile,
				baseEligibleEntries,
			);
			const contentPrefix = `${profile.contentDir}/`;
			const isValidBatchNoteTarget = (candidate: string): candidate is PosixRelativePath => (
				isSafeBatchRepoTargetPath(candidate)
				&& !hasBidiOrInvisibleChar(candidate)
				&& hasNonDotfileMdExt(candidate)
				&& candidate.startsWith(contentPrefix)
				&& candidate.length > contentPrefix.length
			);

			interface PassOneEntry {
				readonly localPath: PosixRelativePath;
				existingRecord: PublicationIndexRecordV2 | null;
				manifest: Awaited<ReturnType<ContentPipeline['captureNoteSnapshotManifest']>> | null;
				targetNotePath: PosixRelativePath | null;
				slug: string | null;
				rawBytes: number;
				diagnostics: PreflightDiagnosticItem[];
			}

			const passOne: PassOneEntry[] = [];
			for (let index = 0; index < uniquePaths.length; index += 1) {
				if (this.batchPreflightCancelled) {
					return this.emitBatch({ kind: 'idle' });
				}
				const localPath = uniquePaths[index];
				if (!localPath) {
					continue;
				}
				this.emitBatch({
					kind: 'preparing',
					profile,
					currentIndex: index + 1,
					totalCount: uniquePaths.length,
					currentPath: localPath,
				});

				const diagnostics: PreflightDiagnosticItem[] = [];
				const existingRecord = await this.deps.indexService.getRecord(localPath, profile.profileId);

				if (existingRecord?.pendingPublish !== undefined) {
					diagnostics.push({
						source: 'sync',
						code: 'PENDING_PUBLISH_UNRESOLVED',
						severity: 'blocking',
						message: 'A previous publish attempt is pending reconciliation; reconcile it before including this note in a batch.',
					});
				}
				if (
					existingRecord !== null
					&& (existingRecord.targetRepo !== profile.targetRepo || existingRecord.targetBranch !== profile.targetBranch)
				) {
					diagnostics.push({
						source: 'config',
						code: 'DESTINATION_MISMATCH',
						severity: 'blocking',
						message: `Local record targets ${existingRecord.targetRepo}@${existingRecord.targetBranch}, but active profile targets ${profile.targetRepo}@${profile.targetBranch}.`,
					});
				}
				const unsavedViews = await this.deps.vault.findUnsavedViews(localPath);
				if (unsavedViews.length > 0) {
					diagnostics.push({
						source: 'content',
						code: 'UNSAVED_EDITOR_BUFFER',
						severity: 'blocking',
						message: `Save open editor view(s) before including this note in a batch (${unsavedViews.join(', ')}).`,
					});
				}

				let manifest: PassOneEntry['manifest'] = null;
				let targetNotePath: PosixRelativePath | null = null;
				let slug: string | null = null;
				let rawBytes = 0;
				if (diagnostics.length === 0) {
					manifest = await this.deps.contentPipeline.captureNoteSnapshotManifest(localPath, profile);
					rawBytes = batchTextEncoder.encode(manifest.rawMarkdown).byteLength;
					if (rawBytes > MAX_BATCH_NOTE_BYTES) {
						diagnostics.push({
							source: 'content',
							code: 'NOTE_TOO_LARGE',
							severity: 'blocking',
							message: `Note exceeds the ${MAX_BATCH_NOTE_BYTES} byte batch note size limit (${rawBytes} bytes).`,
						});
					}
					const targetPathRes = this.deps.contentPipeline.resolveTargetNotePath(manifest, profile, existingRecord);
					if (targetPathRes.ok) {
						slug = targetPathRes.slug;
						const rawTargetPath: string = targetPathRes.targetPath;
						if (!isValidBatchNoteTarget(rawTargetPath)) {
							diagnostics.push({
								source: 'config',
								code: 'UNSAFE_TARGET_PATH',
								severity: 'blocking',
								message: `Derived target note path "${stripBidiAndControlChars(rawTargetPath)}" is outside allowed batch repository paths.`,
							});
						} else {
							targetNotePath = targetPathRes.targetPath;
						}
					}
				}

				passOne.push({
					localPath,
					existingRecord,
					manifest,
					targetNotePath,
					slug,
					rawBytes,
					diagnostics,
				});
			}

			// Detect intra-batch note target path collisions (exact & case-insensitive NFC).
			const noteTargetGroups = new Map<string, PassOneEntry[]>();
			for (const entry of passOne) {
				if (entry.targetNotePath === null) {
					continue;
				}
				const lower = entry.targetNotePath.normalize('NFC').toLowerCase();
				const group = noteTargetGroups.get(lower);
				if (group) {
					group.push(entry);
				} else {
					noteTargetGroups.set(lower, [entry]);
				}
			}
			for (const group of noteTargetGroups.values()) {
				if (group.length > 1) {
					const pathsLabel = group.map((entry) => entry.localPath).join(', ');
					for (const entry of group) {
						entry.diagnostics.push({
							source: 'content',
							code: 'BATCH_NOTE_PATH_COLLISION',
							severity: 'blocking',
							message: `Multiple selected notes resolve to the same target path "${entry.targetNotePath ?? ''}" (${pathsLabel}).`,
						});
					}
				}
			}

			interface BatchWorkEntry {
				readonly localPath: PosixRelativePath;
				readonly targetNotePath: PosixRelativePath | null;
				readonly slug: string | null;
				readonly inS0: boolean;
				existingRecord: PublicationIndexRecordV2 | null;
				snapshot: PublishSnapshot | null;
				processedContent: ProcessedContentResult | null;
				processedAssets: GitPublishAssetEntry[];
				assetPathsBySource: Readonly<Record<string, PosixRelativePath>>;
				deduplicatedAssetPaths: PosixRelativePath[];
				reusableAssetPaths: PosixRelativePath[];
				baseDiagnostics: PreflightDiagnosticItem[];
				contentDiagnostics: PreflightDiagnosticItem[];
				batchLocalDiagnostics: PreflightDiagnosticItem[];
				phase2BatchDiagnostics: PreflightDiagnosticItem[];
				syncDiagnostics: PreflightDiagnosticItem[];
				rawBytes: number;
				derivedBytes: number;
				localBlocked: boolean;
				remoteBlocked: boolean;
				demotedFromConflict: boolean;
				remoteSync: RemoteSyncStatus | null;
				initialClassification: BatchNoteClassification;
				finalClassification: BatchNoteClassification | null;
				conflictReason: string | null;
				openPrAdvisory: string | null;
				syncAdvisory: string | null;
				preparedMigration: PreparedPathMigration | null;
				intraBatchLinkCount: number;
				resolvedLegacyBaseLocalPaths: PosixRelativePath[];
			}

			const entries: BatchWorkEntry[] = [];
			let totalAssetReads = 0;
			let rotatedImageCount = 0;
			interface CachedAssetEntry {
				readonly assetSha256: ContentSha256;
				readonly outputBytes: Uint8Array;
				readonly outputSha256: ContentSha256;
				readonly gitBlobSha1: GitBlobSha1;
				readonly transformKind: GitPublishAssetEntry['transformKind'];
				readonly iccRetained: boolean;
				readonly fileName: string;
				readonly mediaDiagnostics: readonly MediaDiagnostic[];
			}
			const assetCacheBySourceAndSha = new Map<string, CachedAssetEntry>();

			// Pass 2 (Media): run MediaPipeline.processAssets() at most ONCE per unique (vaultPath, assetSha256).
			for (const p1 of passOne) {
				if (this.batchPreflightCancelled) {
					return this.emitBatch({ kind: 'idle' });
				}

				const baseDiagnostics = [...p1.diagnostics];
				const p1Blocked = baseDiagnostics.some((d) => d.severity === 'blocking' || d.severity === 'decision-required');
				if (p1Blocked || p1.manifest === null || p1.targetNotePath === null || p1.slug === null) {
					entries.push({
						localPath: p1.localPath,
						targetNotePath: p1.targetNotePath,
						slug: p1.slug,
						inS0: false,
						existingRecord: p1.existingRecord,
						snapshot: null,
						processedContent: null,
						processedAssets: [],
						assetPathsBySource: {},
						deduplicatedAssetPaths: [],
						reusableAssetPaths: [],
						baseDiagnostics,
						contentDiagnostics: [],
						batchLocalDiagnostics: [],
						phase2BatchDiagnostics: [],
						syncDiagnostics: [],
						rawBytes: p1.rawBytes,
						derivedBytes: 0,
						localBlocked: true,
						remoteBlocked: false,
						demotedFromConflict: false,
						remoteSync: null,
						initialClassification: 'blocked',
						finalClassification: 'blocked',
						conflictReason: null,
						openPrAdvisory: null,
						syncAdvisory: null,
						preparedMigration: null,
						intraBatchLinkCount: 0,
						resolvedLegacyBaseLocalPaths: [],
					});
					continue;
				}

				const processedAssets: GitPublishAssetEntry[] = [];
				const assetPathsBySource: Record<string, PosixRelativePath> = {};
				const assetPins: SnapshotAssetPin[] = [];

				const targetAssetDir = posixJoin(profile.assetsDir, p1.slug);
				const rawTargetAssetDir: string = targetAssetDir;
				if (!isSafeBatchRepoTargetPath(rawTargetAssetDir)) {
					baseDiagnostics.push({
						source: 'config',
						code: 'UNSAFE_TARGET_PATH',
						severity: 'blocking',
						message: `Derived asset target directory "${stripBidiAndControlChars(rawTargetAssetDir)}" is outside allowed batch repository paths.`,
					});
				} else {
					for (const assetPath of p1.manifest.assetPaths) {
						if (this.batchPreflightCancelled) {
							return this.emitBatch({ kind: 'idle' });
						}
						totalAssetReads += 1;
						if (totalAssetReads > MAX_BATCH_ASSET_READS) {
							baseDiagnostics.push({
								source: 'media',
								code: 'BATCH_ASSET_READ_LIMIT_EXCEEDED',
								severity: 'blocking',
								vaultPath: assetPath,
								message: `Batch exceeded the ${MAX_BATCH_ASSET_READS} asset read ceiling.`,
							});
							break;
						}
						const rawAssetBytes = await this.deps.vault.readAssetBytes(assetPath);
						if (rawAssetBytes === null) {
							continue;
						}
						const assetSha256 = await sha256Bytes(rawAssetBytes);
						assetPins.push(Object.freeze({ vaultPath: assetPath, assetSha256 }));
						const cacheKey = `${assetPath}::${assetSha256}`;
						const cached = assetCacheBySourceAndSha.get(cacheKey);
						if (cached) {
							const targetRepoPath = posixJoin(targetAssetDir, cached.fileName);
							const rawTargetRepoPath: string = targetRepoPath;
							if (!isSafeBatchRepoTargetPath(rawTargetRepoPath)) {
								baseDiagnostics.push({
									source: 'media',
									code: 'UNSAFE_TARGET_PATH',
									severity: 'blocking',
									vaultPath: assetPath,
									message: `Derived asset path "${stripBidiAndControlChars(rawTargetRepoPath)}" is invalid or hidden.`,
								});
							} else {
								processedAssets.push({
									sourceVaultPath: assetPath,
									targetRepoPath,
									outputBytes: cached.outputBytes,
									outputSha256: cached.outputSha256,
									gitBlobSha1: cached.gitBlobSha1,
									transformKind: cached.transformKind,
									iccRetained: cached.iccRetained,
								});
								assetPathsBySource[assetPath] = targetRepoPath;
								baseDiagnostics.push(...mapMediaDiagnostics(cached.mediaDiagnostics));
							}
							continue;
						}

						const mediaResult = await this.deps.mediaPipeline.processAssets(
							[{ vaultPath: assetPath, bytes: rawAssetBytes, assetSha256 }],
							targetAssetDir,
						);
						baseDiagnostics.push(...mapMediaDiagnostics(mediaResult.diagnostics));
						const produced = mediaResult.assets[0];
						if (produced) {
							if (produced.transformKind === 'oriented-srgb-reencode') {
								rotatedImageCount += 1;
								if (rotatedImageCount > MAX_BATCH_ROTATED_IMAGES) {
									baseDiagnostics.push({
										source: 'media',
										code: 'BATCH_ROTATION_LIMIT_EXCEEDED',
										severity: 'blocking',
										vaultPath: assetPath,
										message: `Batch exceeded the limit of ${MAX_BATCH_ROTATED_IMAGES} upright-rotated images.`,
									});
									continue;
								}
							}
							const rawProducedPath: string = produced.targetRepoPath;
							if (!isSafeBatchRepoTargetPath(rawProducedPath)) {
								baseDiagnostics.push({
									source: 'media',
									code: 'UNSAFE_TARGET_PATH',
									severity: 'blocking',
									vaultPath: assetPath,
									message: `Derived asset path "${stripBidiAndControlChars(rawProducedPath)}" is invalid or hidden.`,
								});
								continue;
							}
							const segments = produced.targetRepoPath.split('/');
							const fileName = segments[segments.length - 1] ?? '';
							if (mediaResult.ok && fileName.length > 0) {
								assetCacheBySourceAndSha.set(cacheKey, {
									assetSha256,
									outputBytes: produced.outputBytes,
									outputSha256: produced.outputSha256,
									gitBlobSha1: produced.gitBlobSha1,
									transformKind: produced.transformKind,
									iccRetained: produced.iccRetained,
									fileName,
									mediaDiagnostics: mediaResult.diagnostics,
								});
							}
							processedAssets.push(produced);
							assetPathsBySource[assetPath] = produced.targetRepoPath;
						}
					}
				}

				const snapshot = this.deps.contentPipeline.finalizeSnapshotWithAssetPins(p1.manifest, assetPins);
				const baseBlocked = baseDiagnostics.some((d) => d.severity === 'blocking' || d.severity === 'decision-required');

				entries.push({
					localPath: p1.localPath,
					targetNotePath: p1.targetNotePath,
					slug: p1.slug,
					inS0: !baseBlocked,
					existingRecord: p1.existingRecord,
					snapshot,
					processedContent: null,
					processedAssets,
					assetPathsBySource,
					deduplicatedAssetPaths: [],
					reusableAssetPaths: [],
					baseDiagnostics,
					contentDiagnostics: [],
					batchLocalDiagnostics: [],
					phase2BatchDiagnostics: [],
					syncDiagnostics: [],
					rawBytes: p1.rawBytes,
					derivedBytes: 0,
					localBlocked: baseBlocked,
					remoteBlocked: false,
					demotedFromConflict: false,
					remoteSync: null,
					initialClassification: 'blocked',
					finalClassification: null,
					conflictReason: null,
					openPrAdvisory: null,
					syncAdvisory: null,
					preparedMigration: null,
					intraBatchLinkCount: 0,
					resolvedLegacyBaseLocalPaths: [],
				});
			}

			const initialCandidates = entries.filter((entry) => entry.inS0);
			const initialCandidateTargetIndex = buildTargetToLocalPathsIndex(initialCandidates);

			const buildTelemetryContext = (
				activeEntries: readonly BatchWorkEntry[],
				baseEntries: readonly PublishedSlugEntry[],
			) => {
				const activeSet = new Set<PosixRelativePath>();
				const activeUrlByLocalPath = new Map<PosixRelativePath, string>();
				const baseEligibleUrlByLocalPath = new Map<PosixRelativePath, string>();
				const indexInputs: Array<{ readonly localPath: PosixRelativePath }> = [];

				for (const baseEntry of baseEntries) {
					try {
						const url = computePublishedNoteUrl(baseEntry.remotePath, profile.contentDir, profile.siteBase);
						baseEligibleUrlByLocalPath.set(baseEntry.localPath, url);
						activeUrlByLocalPath.set(baseEntry.localPath, url);
						indexInputs.push({ localPath: baseEntry.localPath });
					} catch {
						// Invalid base entries are excluded by buildPublishedSlugMapFromEntries.
					}
				}
				for (const active of activeEntries) {
					if (active.targetNotePath === null) {
						continue;
					}
					try {
						const url = computePublishedNoteUrl(active.targetNotePath, profile.contentDir, profile.siteBase);
						activeSet.add(active.localPath);
						activeUrlByLocalPath.set(active.localPath, url);
						indexInputs.push({ localPath: active.localPath });
					} catch {
						// Invalid planned entries are excluded.
					}
				}
				return {
					activeSet,
					activeUrlByLocalPath,
					baseEligibleUrlByLocalPath,
					targetIndex: buildTargetToLocalPathsIndex(indexInputs),
				};
			};

			const processEntryWithSlugMap = async (
				entry: BatchWorkEntry,
				effectiveSlugMap: ReadonlyMap<string, string>,
				telemetry: ReturnType<typeof buildTelemetryContext>,
			): Promise<void> => {
				if (entry.snapshot === null) {
					return;
				}
				let intraBatchLinkCount = 0;
				const resolvedLegacyBaseSet = new Set<PosixRelativePath>();
				const processedContent = await this.deps.contentPipeline.process(entry.snapshot, profile, {
					publishedSlugMap: effectiveSlugMap,
					existingRecord: entry.existingRecord,
					processedAssetPathsBySource: entry.assetPathsBySource,
					resolveVaultAssetPath: (linkTarget, fromPath) => this.deps.vault.resolveLinkTarget(linkTarget, fromPath),
					onResolvedPublishedLink: (noteTarget, resolvedUrl) => {
						const candidates = telemetry.targetIndex.get(normSlugLookupKey(noteTarget));
						if (!candidates || candidates.length === 0) {
							return;
						}
						const matches = candidates.filter(
							(lp) => telemetry.activeUrlByLocalPath.get(lp) === resolvedUrl,
						);
						if (matches.length !== 1) {
							return;
						}
						const matchedLocalPath = matches[0];
						if (matchedLocalPath === undefined) {
							return;
						}
						if (telemetry.activeSet.has(matchedLocalPath)) {
							intraBatchLinkCount += 1;
						} else if (telemetry.baseEligibleUrlByLocalPath.get(matchedLocalPath) === resolvedUrl) {
							resolvedLegacyBaseSet.add(matchedLocalPath);
						}
					},
				});

				entry.processedContent = processedContent;
				entry.contentDiagnostics = mapContentDiagnostics(processedContent.diagnostics);
				if (processedContent.ok) {
					const noteSafetyScan = scanOutboundPublicationContent({
						filePath: processedContent.targetNotePath,
						markdownContent: processedContent.derivedMarkdown,
						remotePath: processedContent.targetNotePath,
						assetPaths: entry.processedAssets.map((asset) => asset.targetRepoPath),
						sourcePath: entry.localPath,
						sourceAssetPaths: entry.processedAssets.map((asset) => asset.sourceVaultPath),
						...(processedContent.rawFrontmatterPrivacyFlags !== undefined
							? { extraFrontmatterFlags: processedContent.rawFrontmatterPrivacyFlags }
							: {}),
					});
					if (noteSafetyScan.blockingFindings.length > 0) {
						entry.contentDiagnostics.push(...mapSafetyFindingsToDiagnostics(noteSafetyScan.blockingFindings));
					}
				}
				entry.derivedBytes = batchTextEncoder.encode(processedContent.derivedMarkdown).byteLength;
				entry.intraBatchLinkCount = intraBatchLinkCount;
				entry.resolvedLegacyBaseLocalPaths = Array.from(resolvedLegacyBaseSet).sort((left, right) => (
					left < right ? -1 : left > right ? 1 : 0
				));

				if (entry.derivedBytes > MAX_BATCH_NOTE_BYTES) {
					entry.contentDiagnostics.push({
						source: 'content',
						code: 'NOTE_TOO_LARGE',
						severity: 'blocking',
						message: `Derived Markdown exceeds the ${MAX_BATCH_NOTE_BYTES} byte batch note size limit (${entry.derivedBytes} bytes).`,
					});
				}
				const derivedTarget: string = processedContent.targetNotePath;
				if (!isValidBatchNoteTarget(derivedTarget) || derivedTarget !== entry.targetNotePath) {
					entry.contentDiagnostics.push({
						source: 'config',
						code: 'UNSAFE_TARGET_PATH',
						severity: 'blocking',
						message: `Derived target note path "${stripBidiAndControlChars(derivedTarget)}" failed batch path validation.`,
					});
				}
			};

			// Phase 1: Local monotone fixed-point loop over S_0 (<= MAX_BATCH_NOTES + 1 iterations).
			let phase1Converged = false;
			let includedAssetPaths = new Set<PosixRelativePath>();
			let claimedOldByOtherPendingSet = new Set<string>();
			let finalEffectiveSlugMap: ReadonlyMap<string, string> = basePublishedSlugMap;

			for (let iter = 0; iter <= MAX_BATCH_NOTES; iter += 1) {
				if (this.batchPreflightCancelled) {
					return this.emitBatch({ kind: 'idle' });
				}

				const activeLocal = entries.filter(
					(entry): entry is BatchWorkEntry & {
						readonly targetNotePath: PosixRelativePath;
						readonly slug: string;
						readonly snapshot: PublishSnapshot;
					} => (
						!entry.localBlocked
						&& entry.targetNotePath !== null
						&& entry.slug !== null
						&& entry.snapshot !== null
					),
				);
				const plannedLocal = activeLocal.map((entry) => ({
					localPath: entry.localPath,
					targetPath: entry.targetNotePath,
					slug: entry.slug,
				}));
				const effectiveSlugMap = this.resolveBatchSlugMap(
					profile,
					basePublishedSlugMap,
					plannedLocal,
					baseEligibleEntries,
				);
				finalEffectiveSlugMap = effectiveSlugMap;
				const telemetry = buildTelemetryContext(activeLocal, baseEligibleEntries);

				let droppedThisPass = 0;
				for (const entry of activeLocal) {
					if (this.batchPreflightCancelled) {
						return this.emitBatch({ kind: 'idle' });
					}
					entry.batchLocalDiagnostics = [];
					entry.deduplicatedAssetPaths = [];
					await processEntryWithSlugMap(entry, effectiveSlugMap, telemetry);

					if (entry.contentDiagnostics.some((d) => d.severity === 'blocking' || d.severity === 'decision-required')) {
						entry.localBlocked = true;
						droppedThisPass += 1;
					}
				}

				// Batch-wide local markdown byte ceiling over surviving notes
				let totalMarkdownBytes = 0;
				for (const entry of activeLocal) {
					if (entry.localBlocked) {
						continue;
					}
					if (totalMarkdownBytes + entry.derivedBytes > MAX_BATCH_TOTAL_MARKDOWN_BYTES) {
						entry.batchLocalDiagnostics.push({
							source: 'content',
							code: 'BATCH_MARKDOWN_LIMIT_EXCEEDED',
							severity: 'blocking',
							message: `Including this note exceeds the ${MAX_BATCH_TOTAL_MARKDOWN_BYTES} byte batch Markdown limit.`,
						});
						entry.localBlocked = true;
						droppedThisPass += 1;
					} else {
						totalMarkdownBytes += entry.derivedBytes;
					}
				}

				// Intra-batch path collisions (note-vs-asset, asset-vs-asset, directory prefixes) across surviving notes.
				const survivors = activeLocal.filter((entry) => !entry.localBlocked);
				const notePathOwners = new Map<string, BatchWorkEntry[]>();
				const assetPathOwners = new Map<string, Array<{ readonly owner: BatchWorkEntry; readonly asset: GitPublishAssetEntry }>>();
				const dirPrefixSet = new Set<string>();
				const allPathEntries: Array<{ readonly lower: string; readonly raw: string; readonly owner: BatchWorkEntry }> = [];

				for (const entry of survivors) {
					const noteLower = entry.targetNotePath.normalize('NFC').toLowerCase();
					const existingNotes = notePathOwners.get(noteLower);
					if (existingNotes) {
						existingNotes.push(entry);
					} else {
						notePathOwners.set(noteLower, [entry]);
					}
					allPathEntries.push({ lower: noteLower, raw: entry.targetNotePath, owner: entry });
					const noteSegments = noteLower.split('/');
					for (let index = 1; index < noteSegments.length; index += 1) {
						dirPrefixSet.add(noteSegments.slice(0, index).join('/'));
					}

					for (const asset of entry.processedAssets) {
						const assetLower = asset.targetRepoPath.normalize('NFC').toLowerCase();
						const existingAssets = assetPathOwners.get(assetLower);
						if (existingAssets) {
							existingAssets.push({ owner: entry, asset });
						} else {
							assetPathOwners.set(assetLower, [{ owner: entry, asset }]);
						}
						allPathEntries.push({ lower: assetLower, raw: asset.targetRepoPath, owner: entry });
						const assetSegments = assetLower.split('/');
						for (let index = 1; index < assetSegments.length; index += 1) {
							dirPrefixSet.add(assetSegments.slice(0, index).join('/'));
						}
					}
				}

				const markBatchLocalBlocked = (target: BatchWorkEntry): void => {
					if (!target.localBlocked) {
						target.localBlocked = true;
						droppedThisPass += 1;
					}
				};

				// Note vs asset collisions
				for (const [assetLower, owners] of assetPathOwners.entries()) {
					const collidingNotes = notePathOwners.get(assetLower);
					if (collidingNotes) {
						for (const noteOwner of collidingNotes) {
							noteOwner.batchLocalDiagnostics.push({
								source: 'content',
								code: 'BATCH_NOTE_ASSET_COLLISION',
								severity: 'blocking',
								message: `Note target path "${noteOwner.targetNotePath ?? ''}" collides with a processed asset path in this batch.`,
							});
							markBatchLocalBlocked(noteOwner);
						}
						for (const item of owners) {
							item.owner.batchLocalDiagnostics.push({
								source: 'media',
								code: 'BATCH_NOTE_ASSET_COLLISION',
								severity: 'blocking',
								vaultPath: item.asset.sourceVaultPath,
								message: `Asset target path "${item.asset.targetRepoPath}" collides with a note target path in this batch.`,
							});
							markBatchLocalBlocked(item.owner);
						}
					}
				}

				// Asset vs asset dedup (exact path + identical digests) or collision block
				for (const owners of assetPathOwners.values()) {
					if (owners.length <= 1) {
						continue;
					}
					const first = owners[0];
					if (!first) {
						continue;
					}
					const allIdentical = owners.every(
						(item) => item.asset.targetRepoPath === first.asset.targetRepoPath
							&& item.asset.outputSha256 === first.asset.outputSha256
							&& item.asset.gitBlobSha1 === first.asset.gitBlobSha1,
					);
					if (allIdentical) {
						for (let index = 1; index < owners.length; index += 1) {
							const dup = owners[index];
							if (dup && !dup.owner.deduplicatedAssetPaths.includes(dup.asset.targetRepoPath)) {
								dup.owner.deduplicatedAssetPaths.push(dup.asset.targetRepoPath);
							}
						}
					} else {
						for (const item of owners) {
							item.owner.batchLocalDiagnostics.push({
								source: 'media',
								code: 'BATCH_ASSET_COLLISION',
								severity: 'blocking',
								vaultPath: item.asset.sourceVaultPath,
								message: `Asset target path "${item.asset.targetRepoPath}" collides with a different asset digest or casing in this batch.`,
							});
							markBatchLocalBlocked(item.owner);
						}
					}
				}

				// File vs directory prefix collisions
				for (const pathEntry of allPathEntries) {
					if (dirPrefixSet.has(pathEntry.lower)) {
						pathEntry.owner.batchLocalDiagnostics.push({
							source: 'content',
							code: 'BATCH_DIRECTORY_PREFIX_COLLISION',
							severity: 'blocking',
							message: `Target path "${pathEntry.raw}" collides with a directory prefix of another file in this batch.`,
						});
						markBatchLocalBlocked(pathEntry.owner);
					}
				}

				// File count & total media bytes ceilings across remaining survivors
				const passIncludedAssets = new Set<PosixRelativePath>();
				let survivingNoteCount = 0;
				let runningMediaBytes = 0;
				for (const entry of activeLocal) {
					if (entry.localBlocked) {
						continue;
					}
					const newAssets = entry.processedAssets.filter((asset) => !passIncludedAssets.has(asset.targetRepoPath));
					const addedMediaBytes = newAssets.reduce((sum, asset) => sum + asset.outputBytes.byteLength, 0);
					if (survivingNoteCount + 1 + passIncludedAssets.size + newAssets.length > MAX_BATCH_TOTAL_FILES) {
						entry.batchLocalDiagnostics.push({
							source: 'media',
							code: 'BATCH_FILE_LIMIT_EXCEEDED',
							severity: 'blocking',
							message: `Including this note exceeds the ${MAX_BATCH_TOTAL_FILES} total files per batch limit.`,
						});
						markBatchLocalBlocked(entry);
						continue;
					}
					if (runningMediaBytes + addedMediaBytes > MAX_BATCH_TOTAL_MEDIA_BYTES) {
						entry.batchLocalDiagnostics.push({
							source: 'media',
							code: 'BATCH_MEDIA_LIMIT_EXCEEDED',
							severity: 'blocking',
							message: `Including this note exceeds the ${MAX_BATCH_TOTAL_MEDIA_BYTES} byte batch media limit.`,
						});
						markBatchLocalBlocked(entry);
						continue;
					}
					survivingNoteCount += 1;
					runningMediaBytes += addedMediaBytes;
					for (const asset of newAssets) {
						passIncludedAssets.add(asset.targetRepoPath);
					}
				}

				// Cross-note migration path collision check (swap / chain / duplicate / asset / dir-prefix)
				const migratingSurvivors = activeLocal.filter(
					(entry): entry is BatchWorkEntry & {
						readonly targetNotePath: PosixRelativePath;
						readonly slug: string;
						readonly snapshot: PublishSnapshot;
						readonly processedContent: ProcessedContentResult;
						readonly existingRecord: PublicationIndexRecordV2;
					} => (
						!entry.localBlocked
						&& entry.processedContent !== null
						&& entry.existingRecord !== null
						&& entry.processedContent.migration !== null
					),
				);
				const passClaimedOldByOtherPendingSet = new Set<string>();
				if (migratingSurvivors.length > 0) {
					const survivingOwners = activeLocal.filter((entry) => !entry.localBlocked);
					const targetAndAssetLowerOwners = new Map<string, BatchWorkEntry[]>();
					const targetAndAssetDirPrefixes = new Map<string, BatchWorkEntry[]>();
					const addOwner = (map: Map<string, BatchWorkEntry[]>, key: string, owner: BatchWorkEntry): void => {
						const list = map.get(key);
						if (list) {
							if (!list.includes(owner)) {
								list.push(owner);
							}
						} else {
							map.set(key, [owner]);
						}
					};

					for (const owner of survivingOwners) {
						const tLower = owner.targetNotePath.normalize('NFC').toLowerCase();
						addOwner(targetAndAssetLowerOwners, tLower, owner);
						const segs = tLower.split('/');
						for (let i = 1; i < segs.length; i += 1) {
							addOwner(targetAndAssetDirPrefixes, segs.slice(0, i).join('/'), owner);
						}
						for (const asset of owner.processedAssets) {
							const aLower = asset.targetRepoPath.normalize('NFC').toLowerCase();
							addOwner(targetAndAssetLowerOwners, aLower, owner);
							const aSegs = aLower.split('/');
							for (let i = 1; i < aSegs.length; i += 1) {
								addOwner(targetAndAssetDirPrefixes, aSegs.slice(0, i).join('/'), owner);
							}
						}
					}

					const oldPathLowerOwners = new Map<string, BatchWorkEntry[]>();
					for (const migEntry of migratingSurvivors) {
						const oldPath = migEntry.existingRecord.remotePath;
						const oldLower = oldPath.normalize('NFC').toLowerCase();
						addOwner(oldPathLowerOwners, oldLower, migEntry);

						const writeOwners = targetAndAssetLowerOwners.get(oldLower) ?? [];
						const prefixOwners = targetAndAssetDirPrefixes.get(oldLower) ?? [];
						const oldSegs = oldLower.split('/');
						const oldAncestors: BatchWorkEntry[] = [];
						for (let i = 1; i < oldSegs.length; i += 1) {
							const anc = oldSegs.slice(0, i).join('/');
							for (const o of targetAndAssetLowerOwners.get(anc) ?? []) {
								if (!oldAncestors.includes(o)) {
									oldAncestors.push(o);
								}
							}
						}
						const collidingWithOld = [...writeOwners, ...prefixOwners, ...oldAncestors];
						if (collidingWithOld.length > 0) {
							const msg = `Migration source path "${stripBidiAndControlChars(oldPath)}" collides with another target note, asset, or directory prefix in this batch.`;
							migEntry.batchLocalDiagnostics.push({
								source: 'content',
								code: 'BATCH_MIGRATION_PATH_COLLISION',
								severity: 'blocking',
								message: msg,
							});
							markBatchLocalBlocked(migEntry);
							for (const other of collidingWithOld) {
								if (other !== migEntry) {
									other.batchLocalDiagnostics.push({
										source: 'content',
										code: 'BATCH_MIGRATION_PATH_COLLISION',
										severity: 'blocking',
										message: msg,
									});
									markBatchLocalBlocked(other);
								}
							}
						}
					}

					for (const [oldLower, owners] of oldPathLowerOwners.entries()) {
						if (owners.length > 1) {
							const msg = `Multiple notes in this batch migrate from the same remote path "${stripBidiAndControlChars(oldLower)}".`;
							for (const owner of owners) {
								owner.batchLocalDiagnostics.push({
									source: 'content',
									code: 'BATCH_MIGRATION_PATH_COLLISION',
									severity: 'blocking',
									message: msg,
								});
								markBatchLocalBlocked(owner);
							}
						}
					}

					// Cross-record claim check across the full local index
					const allRecords = Object.values(batchIndexRecords);
					for (const migEntry of migratingSurvivors) {
						if (migEntry.localBlocked) {
							continue;
						}
						const newLower = migEntry.targetNotePath.normalize('NFC').toLowerCase();
						const oldLower = migEntry.existingRecord.remotePath.normalize('NFC').toLowerCase();
						for (const other of allRecords) {
							if (
								other.profileId !== profile.profileId
								|| other.targetRepo !== profile.targetRepo
								|| other.targetBranch !== profile.targetBranch
								|| other.localPath === migEntry.localPath
							) {
								continue;
							}
							const otherIsActive = other.lastMergedBlobSha !== null
								|| other.lastPrNumber !== null
								|| other.pendingPublish !== undefined;
							const otherRemoteLower = other.remotePath.normalize('NFC').toLowerCase();
							const otherPendingTargetLower = other.pendingMigration?.targetRemotePath.normalize('NFC').toLowerCase();
							const otherPendingPublishLower = other.pendingPublish?.remotePath.normalize('NFC').toLowerCase();
							if (
								(otherIsActive && otherRemoteLower === newLower)
								|| otherPendingTargetLower === newLower
								|| otherPendingPublishLower === newLower
							) {
								migEntry.batchLocalDiagnostics.push({
									source: 'sync',
									code: 'MIGRATION_TARGET_CLAIMED_BY_OTHER_NOTE',
									severity: 'blocking',
									message: `Target path "${stripBidiAndControlChars(migEntry.targetNotePath)}" is already tracked or pending for another note ("${stripBidiAndControlChars(other.localPath)}").`,
								});
								markBatchLocalBlocked(migEntry);
								break;
							}
							if (otherPendingTargetLower === oldLower || otherPendingPublishLower === oldLower) {
								passClaimedOldByOtherPendingSet.add(migEntry.localPath);
							}
						}
					}
				}

				includedAssetPaths = passIncludedAssets;
				claimedOldByOtherPendingSet = passClaimedOldByOtherPendingSet;

				if (droppedThisPass === 0) {
					phase1Converged = true;
					break;
				}
			}

			if (!phase1Converged) {
				return this.emitBatch({
					kind: 'error',
					summary: 'Batch cross-note link resolution did not converge within the allowed passes.',
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: false,
				});
			}

			// Single remote sync pass over surviving S_local notes.
			const syncCandidates = entries.filter(
				(entry): entry is BatchWorkEntry & { readonly targetNotePath: PosixRelativePath; readonly processedContent: ProcessedContentResult } => (
					!entry.localBlocked && entry.targetNotePath !== null && entry.processedContent !== null
				),
			);

			let baseCommitSha: GitCommitSha1 | null = null;
			let baseTreeSha: GitCommitSha1 | null = null;
			let isEmptyRepository = false;
			let batchRepositoryVisibility: RepositoryVisibility = 'unavailable';
			let batchRepositoryVisibilityReason: string | undefined;
			const remoteSyncByLocal = new Map<string, {
				readonly remoteSync: RemoteSyncStatus;
				readonly openPrAdvisory: boolean;
				readonly blockedByOpenPr: boolean;
				readonly migration?: RemoteMigrationOldFileStatus;
			}>();
			const remoteLowerToCanonical = new Map<string, string>();

			if (syncCandidates.length > 0) {
				const syncInputs: BatchNoteSyncInput[] = syncCandidates.map((entry) => ({
					localPath: entry.localPath,
					targetNotePath: entry.targetNotePath,
					existingRecord: entry.existingRecord,
					expectedNoteBlobSha: entry.processedContent.noteGitBlobSha1,
					...(entry.processedContent.migration !== null
						? { oldRemotePath: entry.processedContent.migration.oldRemotePath }
						: {}),
				}));
				const uniqueCandidateAssetPaths = Array.from(includedAssetPaths).sort((left, right) => (
					left < right ? -1 : left > right ? 1 : 0
				));

				if (this.deps.gitProvider.checkRemoteSyncStatusBatch === undefined) {
					return this.emitBatch({
						kind: 'error',
						summary: 'The active Git provider does not support batch remote sync checks.',
						unchangedMessage: 'No repository files or publication records were modified.',
						retryable: false,
					});
				}
				const batchSync = await this.deps.gitProvider.checkRemoteSyncStatusBatch(
					profile,
					token,
					syncInputs,
					uniqueCandidateAssetPaths,
				);
				baseCommitSha = batchSync.baseCommitSha;
				baseTreeSha = batchSync.baseTreeSha;
				isEmptyRepository = batchSync.isEmptyRepository;
				batchRepositoryVisibility = batchSync.repositoryVisibility ?? 'unavailable';
				batchRepositoryVisibilityReason = batchSync.repositoryVisibilityReason;
				for (const repoPath of batchSync.remoteTreeBlobs.keys()) {
					const lower = repoPath.normalize('NFC').toLowerCase();
					if (!remoteLowerToCanonical.has(lower)) {
						remoteLowerToCanonical.set(lower, repoPath);
					}
				}
				for (const noteRes of batchSync.notes) {
					remoteSyncByLocal.set(noteRes.localPath, {
						remoteSync: noteRes.remoteSync,
						openPrAdvisory: noteRes.openPrAdvisory,
						blockedByOpenPr: noteRes.blockedByOpenPr,
						...(noteRes.migration !== undefined ? { migration: noteRes.migration } : {}),
					});
				}
			}

			let baselineRefreshed = false;
			const updatedIndexRecords: Record<string, PublicationIndexRecordV2> = { ...batchIndexRecords };

			for (const entry of entries) {
				const syncData = remoteSyncByLocal.get(entry.localPath);
				const remoteSync: RemoteSyncStatus | null = syncData?.remoteSync ?? null;
				entry.remoteSync = remoteSync;
				let syncAdvisory: string | null = null;
				let openPrAdvisory: string | null = null;
				let conflictReason: string | null = null;
				let classification: BatchNoteClassification = 'blocked';
				let remoteBlocked = false;
				let effectiveRecord = entry.existingRecord;

				if (remoteSync && 'recoveredBaseline' in remoteSync && remoteSync.recoveredBaseline !== undefined) {
					const rb = remoteSync.recoveredBaseline;
					const priorPendingMigration = effectiveRecord?.pendingMigration;
					const priorRemotePath = effectiveRecord?.remotePath;
					let migrationAdvisorySuffix = '';
					let migrationHistoryFields: {
						readonly remotePath: PosixRelativePath;
						readonly migratedFromRemotePath?: PosixRelativePath;
						readonly oldPathDisposition?: OldPathDisposition;
						readonly oldPathDeleted?: boolean;
					} = { remotePath: rb.updatedRecord.remotePath };
					if (rb.kind === 'pr-merged' && priorPendingMigration !== undefined && priorRemotePath !== undefined) {
						const oldPathDeleted = priorPendingMigration.oldPathDisposition === 'delete-old'
							&& rb.oldPathCheckAmbiguous !== true
							&& rb.verifiedOldPathDeleted === true;
						migrationHistoryFields = {
							remotePath: priorPendingMigration.targetRemotePath,
							migratedFromRemotePath: priorRemotePath,
							oldPathDisposition: priorPendingMigration.oldPathDisposition,
							oldPathDeleted,
						};
						if (priorPendingMigration.oldPathDisposition === 'delete-old' && !oldPathDeleted) {
							migrationAdvisorySuffix = rb.oldPathCheckAmbiguous === true
								? ` Deletion status for "${stripBidiAndControlChars(priorRemotePath)}" could not be verified automatically; check GitHub manually.`
								: ` Old remote file "${stripBidiAndControlChars(priorRemotePath)}" is still present on GitHub; review or remove it manually.`;
						}
					}
					const historyEntry: PublicationHistoryEntryV2 = rb.kind === 'pr-merged'
						? {
							entryId: this.nextHistoryEntryId(rb.updatedRecord.history),
							kind: 'pr-merged',
							source: 'sync-check',
							recordedAt: rb.updatedRecord.updatedAt,
							targetRepo: rb.updatedRecord.targetRepo,
							targetBranch: rb.updatedRecord.targetBranch,
							remotePath: migrationHistoryFields.remotePath,
							commitSha: rb.mergedCommitSha,
							blobSha: rb.promotedMergedBlobSha,
							snapshotHash: null,
							prNumber: rb.prNumber,
							prBranch: rb.prBranch,
							intentId: null,
							postMergeDrift: rb.postMergeDrift,
							submittedMismatch: rb.submittedMismatch,
							...(migrationHistoryFields.migratedFromRemotePath !== undefined
								? {
									migratedFromRemotePath: migrationHistoryFields.migratedFromRemotePath,
									oldPathDisposition: migrationHistoryFields.oldPathDisposition,
									oldPathDeleted: migrationHistoryFields.oldPathDeleted,
								}
								: {}),
						}
						: {
							entryId: this.nextHistoryEntryId(rb.updatedRecord.history),
							kind: 'pr-closed',
							source: 'sync-check',
							recordedAt: rb.updatedRecord.updatedAt,
							targetRepo: rb.updatedRecord.targetRepo,
							targetBranch: rb.updatedRecord.targetBranch,
							remotePath: priorPendingMigration?.targetRemotePath ?? rb.updatedRecord.remotePath,
							commitSha: rb.prHeadSha,
							blobSha: null,
							snapshotHash: null,
							prNumber: rb.prNumber,
							prBranch: rb.prBranch,
							intentId: null,
							...(priorPendingMigration !== undefined && priorRemotePath !== undefined
								? {
									migratedFromRemotePath: priorRemotePath,
									oldPathDisposition: priorPendingMigration.oldPathDisposition,
									oldPathDeleted: false,
								}
								: {}),
						};
					const recordWithHistory: PublicationIndexRecordV2 = {
						...rb.updatedRecord,
						history: appendHistoryEntry(rb.updatedRecord.history, historyEntry),
					};
					await this.deps.indexService.upsertRecord(recordWithHistory);
					effectiveRecord = recordWithHistory;
					entry.existingRecord = recordWithHistory;
					updatedIndexRecords[indexRecordKey(recordWithHistory.localPath, recordWithHistory.profileId)] = recordWithHistory;
					baselineRefreshed = true;
					syncAdvisory = `${rb.advisoryMessage}${migrationAdvisorySuffix}`;
					entry.syncDiagnostics.push({
						source: 'sync',
						code: rb.kind === 'pr-merged' ? 'PR_MERGED_BASELINE_UPDATED' : 'PR_CLOSED_TRACKING_CLEARED',
						severity: 'advisory',
						message: syncAdvisory,
					});
				}

				const isStillMigrating = effectiveRecord !== null
					&& entry.targetNotePath !== null
					&& effectiveRecord.remotePath !== entry.targetNotePath;
				let preparedMigration: PreparedPathMigration | null = null;
				if (isStillMigrating && effectiveRecord !== null && entry.targetNotePath !== null) {
					const oldRemotePath = effectiveRecord.remotePath;
					const newRemotePath = entry.targetNotePath;
					const syncMigration = syncData?.migration
						?? (remoteSync && 'migration' in remoteSync ? remoteSync.migration : undefined);
					const oldFileStatus: RemoteMigrationOldFileStatus = syncMigration ?? {
						oldRemotePath,
						status: isSafeDeletableMarkdownPath(oldRemotePath, profile.contentDir)
							? 'missing'
							: 'outside-content-dir',
						remoteBlobSha: null,
						expectedBaselineBlobSha: effectiveRecord.lastMergedBlobSha,
						mode: null,
					};
					preparedMigration = buildPreparedPathMigration({
						oldRemotePath,
						newRemotePath,
						oldFileStatus,
						contentDir: profile.contentDir,
						claimedByOtherPending: claimedOldByOtherPendingSet.has(entry.localPath),
						exceedsFileCap: false,
					});
				}
				entry.preparedMigration = preparedMigration;

				if (!entry.localBlocked && entry.processedContent !== null && remoteSync !== null) {
					if (remoteSync.kind === 'reconciliation-required') {
						entry.syncDiagnostics.push({
							source: 'sync',
							code: 'PENDING_PUBLISH_UNRESOLVED',
							severity: 'blocking',
							message: remoteSync.reason,
						});
						classification = 'blocked';
						remoteBlocked = true;
					} else if (remoteSync.kind === 'empty-repository' && profile.publishMode === 'pr') {
						entry.syncDiagnostics.push({
							source: 'sync',
							code: 'EMPTY_REPOSITORY_PR_UNSUPPORTED',
							severity: 'blocking',
							message: 'Target branch does not exist on GitHub yet. Create an initial commit on GitHub or switch to direct commit mode.',
						});
						classification = 'blocked';
						remoteBlocked = true;
					} else if (syncData?.blockedByOpenPr === true) {
						entry.syncDiagnostics.push({
							source: 'sync',
							code: 'EXISTING_OPEN_PR_IN_BATCH',
							severity: 'blocking',
							message: 'This note already has an open pull request; merge, close, or update it individually before batch PR publishing.',
						});
						classification = 'blocked';
						remoteBlocked = true;
					} else {
						if (syncData?.openPrAdvisory === true && remoteSync.kind === 'ready-direct' && remoteSync.openPrAdvisory) {
							openPrAdvisory = remoteSync.openPrAdvisory;
							entry.syncDiagnostics.push({
								source: 'sync',
								code: 'OPEN_PR_ADVISORY',
								severity: 'advisory',
								message: remoteSync.openPrAdvisory,
							});
						}

						const treeMatch = evaluateRemoteTreeMatch(
							remoteSync,
							entry.processedContent.noteGitBlobSha1,
							entry.processedAssets,
						);
						if (treeMatch.assetCollisions.length > 0) {
							for (const collision of treeMatch.assetCollisions) {
								entry.syncDiagnostics.push({
									source: 'sync',
									code: 'ASSET_COLLISION',
									severity: 'blocking',
									vaultPath: collision.sourceVaultPath,
									message: `Asset target path "${collision.targetRepoPath}" already exists on GitHub with different blob content (${collision.remoteBlobSha.slice(0, 8)}).`,
								});
							}
							classification = 'blocked';
							remoteBlocked = true;
						} else {
							let assetCaseBlocked = false;
							for (const asset of entry.processedAssets) {
								const canonical = remoteLowerToCanonical.get(asset.targetRepoPath.normalize('NFC').toLowerCase());
								if (canonical !== undefined && canonical !== asset.targetRepoPath) {
									entry.syncDiagnostics.push({
										source: 'sync',
										code: 'ASSET_COLLISION',
										severity: 'blocking',
										vaultPath: asset.sourceVaultPath,
										message: `Asset target path "${asset.targetRepoPath}" collides case-insensitively with remote path "${canonical}".`,
									});
									assetCaseBlocked = true;
								}
							}
							if (assetCaseBlocked) {
								classification = 'blocked';
								remoteBlocked = true;
							} else if (remoteSync.kind === 'conflict') {
								conflictReason = formatConflictExplanation(remoteSync.conflictReason);
								if (
									remoteSync.conflictReason !== undefined
									&& AMBIGUOUS_BATCH_CONFLICT_REASONS.has(remoteSync.conflictReason)
								) {
									entry.syncDiagnostics.push({
										source: 'sync',
										code: remoteSync.conflictReason,
										severity: 'blocking',
										message: conflictReason,
									});
									classification = 'blocked';
									remoteBlocked = true;
								} else {
									classification = 'conflict';
								}
							} else if (treeMatch.isNoOp && preparedMigration === null) {
								classification = 'unchanged';
							} else {
								classification = 'ready';
								entry.reusableAssetPaths = [...treeMatch.matchedAssetPaths];
							}
						}
					}
				}

				entry.remoteBlocked = remoteBlocked;
				entry.initialClassification = classification;
				entry.conflictReason = conflictReason;
				entry.openPrAdvisory = openPrAdvisory;
				entry.syncAdvisory = syncAdvisory;
			}

			// Refresh baseEligibleEntries and basePublishedSlugMap after any recoveredBaseline upsert.
			if (baselineRefreshed) {
				batchIndexRecords = updatedIndexRecords;
				baseEligibleEntries = computeBaseEligibleEntries(batchIndexRecords);
				basePublishedSlugMap = buildPublishedSlugMapFromEntries(profile, baseEligibleEntries);
			}

			// Phase 2: Post-sync monotone fixed-point loop (pure in-memory, zero extra HTTP or media calls).
			const sPostSet = new Set<PosixRelativePath>();
			for (const entry of syncCandidates) {
				if (entry.remoteBlocked || entry.initialClassification === 'conflict') {
					continue;
				}
				if (
					entry.initialClassification === 'unchanged'
					&& (entry.existingRecord?.lastMergedBlobSha ?? null) === null
				) {
					continue;
				}
				sPostSet.add(entry.localPath);
			}
			const phase2DroppedLocalPaths = new Set<PosixRelativePath>();
			const needsPhase2 = sPostSet.size !== syncCandidates.length || baselineRefreshed;

			if (!needsPhase2) {
				for (const entry of syncCandidates) {
					if (sPostSet.has(entry.localPath)) {
						entry.finalClassification = entry.initialClassification;
					}
				}
			} else {
				let phase2Converged = false;
				for (let iter = 0; iter <= MAX_BATCH_NOTES; iter += 1) {
					if (this.batchPreflightCancelled) {
						return this.emitBatch({ kind: 'idle' });
					}
					const activePost = entries.filter(
						(entry): entry is BatchWorkEntry & {
							readonly targetNotePath: PosixRelativePath;
							readonly slug: string;
							readonly snapshot: PublishSnapshot;
							readonly remoteSync: RemoteSyncStatus;
						} => (
							sPostSet.has(entry.localPath)
							&& entry.targetNotePath !== null
							&& entry.slug !== null
							&& entry.snapshot !== null
							&& entry.remoteSync !== null
						),
					);
					const plannedPost = activePost.map((entry) => ({
						localPath: entry.localPath,
						targetPath: entry.targetNotePath,
						slug: entry.slug,
					}));
					const effectiveSlugMap = this.resolveBatchSlugMap(
						profile,
						basePublishedSlugMap,
						plannedPost,
						baseEligibleEntries,
					);
					finalEffectiveSlugMap = effectiveSlugMap;
					const telemetry = buildTelemetryContext(activePost, baseEligibleEntries);

					let droppedThisPass = 0;
					for (const entry of activePost) {
						if (this.batchPreflightCancelled) {
							return this.emitBatch({ kind: 'idle' });
						}
						entry.phase2BatchDiagnostics = [];
						await processEntryWithSlugMap(entry, effectiveSlugMap, telemetry);
						if (entry.contentDiagnostics.some((d) => d.severity === 'blocking' || d.severity === 'decision-required')) {
							sPostSet.delete(entry.localPath);
							phase2DroppedLocalPaths.add(entry.localPath);
							droppedThisPass += 1;
						}
					}

					// Re-check total Markdown byte ceiling fresh on Phase 2 survivors.
					let runningMarkdownBytes = 0;
					for (const entry of activePost) {
						if (!sPostSet.has(entry.localPath)) {
							continue;
						}
						if (runningMarkdownBytes + entry.derivedBytes > MAX_BATCH_TOTAL_MARKDOWN_BYTES) {
							entry.phase2BatchDiagnostics.push({
								source: 'content',
								code: 'BATCH_MARKDOWN_LIMIT_EXCEEDED',
								severity: 'blocking',
								message: `Including this note exceeds the ${MAX_BATCH_TOTAL_MARKDOWN_BYTES} byte batch Markdown limit.`,
							});
							sPostSet.delete(entry.localPath);
							phase2DroppedLocalPaths.add(entry.localPath);
							droppedThisPass += 1;
						} else {
							runningMarkdownBytes += entry.derivedBytes;
						}
					}

					// Re-evaluate remote tree match (ready <-> unchanged) in memory.
					for (const entry of activePost) {
						if (!sPostSet.has(entry.localPath) || entry.processedContent === null) {
							continue;
						}
						const treeMatch = evaluateRemoteTreeMatch(
							entry.remoteSync,
							entry.processedContent.noteGitBlobSha1,
							entry.processedAssets,
						);
						if (treeMatch.assetCollisions.length > 0) {
							for (const collision of treeMatch.assetCollisions) {
								entry.phase2BatchDiagnostics.push({
									source: 'sync',
									code: 'ASSET_COLLISION',
									severity: 'blocking',
									vaultPath: collision.sourceVaultPath,
									message: `Asset target path "${collision.targetRepoPath}" already exists on GitHub with different blob content (${collision.remoteBlobSha.slice(0, 8)}).`,
								});
							}
							sPostSet.delete(entry.localPath);
							phase2DroppedLocalPaths.add(entry.localPath);
							droppedThisPass += 1;
						} else if (treeMatch.isNoOp && entry.preparedMigration === null) {
							entry.finalClassification = 'unchanged';
							entry.reusableAssetPaths = [];
						} else {
							entry.finalClassification = 'ready';
							entry.reusableAssetPaths = [...treeMatch.matchedAssetPaths];
						}
					}

					if (droppedThisPass === 0) {
						phase2Converged = true;
						break;
					}
				}

				if (!phase2Converged) {
					return this.emitBatch({
						kind: 'error',
						summary: 'Post-sync batch cross-note link resolution did not converge within the allowed passes.',
						unchangedMessage: 'No repository files or publication records were modified.',
						retryable: false,
					});
				}
			}

			// Terminal Conflict Re-Process Pass: compile conflict notes against final effectiveSlugMap(S_post).
			const finalPostEntries = entries.filter((entry) => sPostSet.has(entry.localPath));
			const finalTelemetry = buildTelemetryContext(finalPostEntries, baseEligibleEntries);
			for (const entry of entries) {
				if (
					entry.initialClassification !== 'conflict'
					|| entry.localBlocked
					|| entry.remoteBlocked
					|| entry.snapshot === null
				) {
					continue;
				}
				await processEntryWithSlugMap(entry, finalEffectiveSlugMap, finalTelemetry);
				if (entry.contentDiagnostics.some((d) => d.severity === 'blocking' || d.severity === 'decision-required')) {
					entry.demotedFromConflict = true;
					entry.conflictReason = null;
				}
			}

			const preparedNotes: BatchPreparedNote[] = [];
			const batchAdvisories: PreflightDiagnosticItem[] = [];

			for (const entry of entries) {
				const classification: BatchNoteClassification = (
					entry.localBlocked
					|| entry.remoteBlocked
					|| phase2DroppedLocalPaths.has(entry.localPath)
					|| entry.demotedFromConflict
				)
					? 'blocked'
					: entry.initialClassification === 'conflict'
						? 'conflict'
						: (entry.finalClassification ?? entry.initialClassification);

				const blockedByExcludedBatchLink = classification === 'blocked'
					&& entry.contentDiagnostics.some((diag) => {
						if (diag.code !== 'PRIVATE_WIKILINK' || !diag.refId) {
							return false;
						}
						const noteTarget = extractWikilinkNoteTarget(diag.refId);
						if (noteTarget.length === 0 || hasBidiOrInvisibleChar(noteTarget)) {
							return false;
						}
						const matches = initialCandidateTargetIndex.get(normSlugLookupKey(noteTarget));
						return matches !== undefined && matches.some((lp) => !sPostSet.has(lp));
					});

				const diagnostics: PreflightDiagnosticItem[] = [
					...entry.baseDiagnostics,
					...entry.contentDiagnostics,
					...entry.batchLocalDiagnostics,
					...entry.phase2BatchDiagnostics,
					...entry.syncDiagnostics,
				];
				if (
					(classification === 'ready' || classification === 'conflict')
					&& entry.openPrAdvisory !== null
				) {
					batchAdvisories.push({
						source: 'sync',
						code: 'OPEN_PR_ADVISORY',
						severity: 'advisory',
						message: entry.openPrAdvisory,
					});
				}

				const noteSafetyReviewFindings: readonly SafetyFinding[] = (
					(classification === 'ready' || classification === 'conflict')
					&& entry.processedContent !== null
					&& entry.processedContent.ok
				)
					? scanOutboundPublicationContent({
						filePath: entry.processedContent.targetNotePath,
						markdownContent: entry.processedContent.derivedMarkdown,
						remotePath: entry.processedContent.targetNotePath,
						assetPaths: entry.processedAssets.map((asset) => asset.targetRepoPath),
						sourcePath: entry.localPath,
						sourceAssetPaths: entry.processedAssets.map((asset) => asset.sourceVaultPath),
						...(entry.processedContent.rawFrontmatterPrivacyFlags !== undefined
							? { extraFrontmatterFlags: entry.processedContent.rawFrontmatterPrivacyFlags }
							: {}),
					}).reviewFindings
					: [];

				preparedNotes.push({
					localPath: entry.localPath,
					targetNotePath: entry.targetNotePath,
					slug: entry.slug,
					classification,
					snapshot: entry.snapshot,
					processedContent: entry.processedContent,
					processedAssets: entry.processedAssets,
					reusableAssetPaths: classification === 'ready' ? entry.reusableAssetPaths : [],
					deduplicatedAssetPaths: entry.deduplicatedAssetPaths,
					existingRecord: entry.existingRecord,
					remoteSync: entry.remoteSync,
					conflictReason: entry.conflictReason,
					explicitOverwriteAcked: false,
					openPrAdvisory: entry.openPrAdvisory,
					syncAdvisory: entry.syncAdvisory,
					diagnostics,
					rawBytes: entry.rawBytes,
					derivedBytes: entry.derivedBytes,
					migration: entry.preparedMigration,
					safetyReviewFindings: noteSafetyReviewFindings,
					intraBatchLinkCount: classification === 'blocked' ? 0 : entry.intraBatchLinkCount,
					blockedByExcludedBatchLink,
					...(
						(classification === 'ready' || classification === 'conflict')
						&& entry.resolvedLegacyBaseLocalPaths.length > 0
							? { resolvedLegacyBaseLocalPaths: entry.resolvedLegacyBaseLocalPaths }
							: {}
					),
				});
			}

			const eligibleWriteNotes = preparedNotes.filter(
				(note) => note.classification === 'ready' || note.classification === 'conflict',
			);
			const batchWriteFileCount = eligibleWriteNotes.length + collectUniqueBatchAssets(eligibleWriteNotes).length;
			const batchExceedsFileCapForDelete = batchWriteFileCount + 1 > MAX_BATCH_TOTAL_FILES;
			const finalizedPreparedNotes: BatchPreparedNote[] = batchExceedsFileCapForDelete
				? preparedNotes.map((note) => {
					if (note.migration === null) {
						return note;
					}
					return {
						...note,
						migration: buildPreparedPathMigration({
							oldRemotePath: note.migration.oldRemotePath,
							newRemotePath: note.migration.newRemotePath,
							oldFileStatus: note.migration.oldFileStatus,
							contentDir: profile.contentDir,
							claimedByOtherPending: claimedOldByOtherPendingSet.has(note.localPath),
							exceedsFileCap: true,
						}),
					};
				})
				: preparedNotes;

			const liveProfileAfterPrepare = await this.deps.siteProfileService.getActiveProfile();
			if (liveProfileAfterPrepare === null || !profilesMatchForPublish(liveProfileAfterPrepare, profile)) {
				return this.emitBatch({
					kind: 'error',
					summary: 'Active site profile changed while preparing the batch. Prepare the batch again.',
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: true,
				});
			}

			const readyNotes = finalizedPreparedNotes.filter((note) => note.classification === 'ready');
			const stats = computeBatchAssetStats(readyNotes, true);
			const summary: BatchPreparedSummary = {
				totalSelected: finalizedPreparedNotes.length,
				readyCount: readyNotes.length,
				conflictCount: finalizedPreparedNotes.filter((note) => note.classification === 'conflict').length,
				unchangedCount: finalizedPreparedNotes.filter((note) => note.classification === 'unchanged').length,
				blockedCount: finalizedPreparedNotes.filter((note) => note.classification === 'blocked').length,
				totalAssetPaths: stats.totalAssetPaths,
				uploadAssetBlobs: stats.uploadAssetBlobs,
				reusableRemoteBlobs: stats.reusableRemoteBlobs,
				deduplicatedWithinBatch: stats.deduplicatedWithinBatch,
				totalMarkdownBytes: stats.totalMarkdownBytes,
				totalMediaBytes: stats.totalMediaBytes,
				estimatedUploadBytes: stats.uploadBytes,
				rotatedImageCount: Math.min(rotatedImageCount, MAX_BATCH_ROTATED_IMAGES),
			};

			const review: BatchPreparedReview = {
				profile,
				baseCommitSha,
				baseTreeSha,
				isEmptyRepository,
				repositoryVisibility: batchRepositoryVisibility,
				...(batchRepositoryVisibilityReason !== undefined
					? { repositoryVisibilityReason: batchRepositoryVisibilityReason }
					: {}),
				notes: finalizedPreparedNotes,
				summary,
				advisories: batchAdvisories,
				baseSlugMapSnapshot: new Map(basePublishedSlugMap),
			};

			return this.emitBatch({
				kind: 'review-ready',
				review,
			});
		} catch (error: unknown) {
			if (error instanceof IndexCorruptedError) {
				return this.emitBatch({
					kind: 'index-corrupted',
					primaryError: error.primaryError,
					backupError: error.backupError,
					actionError: null,
				});
			}
			return this.emitBatch({
				kind: 'error',
				summary: sanitizeErrorSummary(error),
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}
	}

	public requestBatchConfirmation(
		includedConflictPaths: readonly PosixRelativePath[],
		deleteOldLocalPaths: readonly PosixRelativePath[] = [],
	): Promise<BatchConfirmationSummary> {
		return this.enqueue(() => this.requestBatchConfirmationInternal(includedConflictPaths, deleteOldLocalPaths));
	}

	private async requestBatchConfirmationInternal(
		includedConflictPaths: readonly PosixRelativePath[],
		deleteOldLocalPaths: readonly PosixRelativePath[] = [],
	): Promise<BatchConfirmationSummary> {
		if (this.batchState.kind !== 'review-ready') {
			throw new Error('Batch confirmation requires a completed review-ready state.');
		}
		const rawDeleteOldLocalPaths: unknown = deleteOldLocalPaths;
		if (!Array.isArray(rawDeleteOldLocalPaths)) {
			throw new TypeError('deleteOldLocalPaths must be an array.');
		}
		const { review } = this.batchState;
		const includedConflictSet = new Set<string>(includedConflictPaths);
		const notesToPublish: BatchPreparedNote[] = [];
		const verifiedIncludedConflicts: PosixRelativePath[] = [];
		const skippedNotes: BatchPreparedNote[] = [];

		for (const note of review.notes) {
			if (note.classification === 'ready') {
				notesToPublish.push(note);
			} else if (note.classification === 'conflict' && includedConflictSet.has(note.localPath)) {
				notesToPublish.push(note);
				verifiedIncludedConflicts.push(note.localPath);
			} else {
				skippedNotes.push(note);
			}
		}

		if (notesToPublish.length === 0) {
			throw new Error('Select at least one ready or conflict note to confirm batch publication.');
		}
		if (notesToPublish.length > MAX_BATCH_NOTES) {
			throw new Error(`Batch cannot exceed ${MAX_BATCH_NOTES} notes.`);
		}

		let totalMarkdownBytes = 0;
		for (const note of notesToPublish) {
			if (note.diagnostics.some((d) => d.severity === 'blocking' || d.severity === 'decision-required')) {
				throw new Error(`Cannot confirm batch note "${stripBidiAndControlChars(note.localPath)}" because blocking or decision-required diagnostics remain.`);
			}
			if (note.derivedBytes > MAX_BATCH_NOTE_BYTES) {
				throw new Error(`Note "${stripBidiAndControlChars(note.localPath)}" exceeds the ${MAX_BATCH_NOTE_BYTES} byte batch note size limit.`);
			}
			totalMarkdownBytes += note.derivedBytes;
		}
		if (totalMarkdownBytes > MAX_BATCH_TOTAL_MARKDOWN_BYTES) {
			throw new Error(
				`Batch Markdown payload (${totalMarkdownBytes} bytes) exceeds the ${MAX_BATCH_TOTAL_MARKDOWN_BYTES} byte limit.`,
			);
		}

		const notesToPublishByLocal = new Map<string, BatchPreparedNote>();
		for (const note of notesToPublish) {
			notesToPublishByLocal.set(note.localPath, note);
		}
		const deleteOldLocalSet = new Set<string>();
		const deleteEntries: RemotePathDeletionEntry[] = [];
		const deletePins: PublishConfirmationDeletePin[] = [];
		const filesToDelete: PosixRelativePath[] = [];
		for (const localPath of deleteOldLocalPaths) {
			if (typeof localPath !== 'string' || deleteOldLocalSet.has(localPath)) {
				throw new Error('Duplicate or invalid deleteOldLocalPaths entry.');
			}
			const note = notesToPublishByLocal.get(localPath);
			if (!note) {
				throw new Error(`Cannot delete old remote file for "${stripBidiAndControlChars(localPath)}" because that note is not included in this batch.`);
			}
			if (note.migration === null) {
				throw new Error(`Note "${stripBidiAndControlChars(localPath)}" does not have a pending remote path migration.`);
			}
			if (!note.migration.deleteOldEligible || note.migration.oldFileStatus.remoteBlobSha === null) {
				throw new Error(
					note.migration.deleteOldIneligibleReason
						?? `Old remote file for "${stripBidiAndControlChars(localPath)}" is not eligible for automatic deletion.`,
				);
			}
			if (note.classification === 'conflict') {
				const hasDependent = notesToPublish.some(
					(other) => other.resolvedLegacyBaseLocalPaths?.includes(note.localPath) === true,
				);
				if (hasDependent) {
					throw new Error(
						`Cannot delete old remote file "${stripBidiAndControlChars(note.migration.oldRemotePath)}" because another note in this batch still links to that URL; keep the old file or resolve the conflict and re-prepare the batch.`,
					);
				}
			}
			deleteOldLocalSet.add(localPath);
			deleteEntries.push({
				newRemotePath: note.migration.newRemotePath,
				oldRemotePath: note.migration.oldRemotePath,
				expectedOldRemoteBlobSha: note.migration.oldFileStatus.remoteBlobSha,
			});
			deletePins.push({
				repoPath: note.migration.oldRemotePath,
				expectedBlobSha1: note.migration.oldFileStatus.remoteBlobSha,
			});
			filesToDelete.push(note.migration.oldRemotePath);
		}
		filesToDelete.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
		const sortedDeletePins = sortDeletePins(deletePins);

		const hasConflictOverwrite = verifiedIncludedConflicts.length > 0;
		const uniqueAssets = collectUniqueBatchAssets(notesToPublish);
		if (notesToPublish.length + uniqueAssets.length + deleteEntries.length > MAX_BATCH_TOTAL_FILES) {
			throw new Error(`Batch cannot exceed ${MAX_BATCH_TOTAL_FILES} total files including deletions.`);
		}

		const stats = computeBatchAssetStats(notesToPublish, !hasConflictOverwrite);
		if (stats.uploadBytes > MAX_BATCH_TOTAL_UPLOAD_BYTES) {
			throw new Error(
				`Batch upload payload (${stats.uploadBytes} bytes) exceeds the ${MAX_BATCH_TOTAL_UPLOAD_BYTES} byte limit.`,
			);
		}
		if (stats.totalMediaBytes > MAX_BATCH_TOTAL_MEDIA_BYTES) {
			throw new Error(
				`Batch media payload (${stats.totalMediaBytes} bytes) exceeds the ${MAX_BATCH_TOTAL_MEDIA_BYTES} byte limit.`,
			);
		}

		const liveProfile = await this.deps.siteProfileService.getActiveProfile();
		if (liveProfile === null || !profilesMatchForPublish(liveProfile, review.profile)) {
			throw new Error('Active site profile changed since batch preparation. Prepare the batch again.');
		}

		const hashInputs: BatchSnapshotHashNoteInput[] = [];
		const artifactPins: PublishConfirmationArtifactPin[] = [];
		const filesToWrite: PosixRelativePath[] = [];
		const migratedNotes: Array<{
			readonly localPath: PosixRelativePath;
			readonly oldRemotePath: PosixRelativePath;
			readonly newRemotePath: PosixRelativePath;
			readonly oldPathDisposition: OldPathDisposition;
			readonly expectedOldRemoteBlobSha: GitBlobSha1 | null;
		}> = [];

		for (const note of notesToPublish) {
			if (!note.snapshot || !note.processedContent || !note.targetNotePath) {
				throw new Error(`Prepared data missing for batch note "${note.localPath}".`);
			}
			const pinByVault = new Map<string, ContentSha256>();
			for (const pin of note.snapshot.assets) {
				pinByVault.set(pin.vaultPath, pin.assetSha256);
			}
			let noteMigrationInfo: RemoteMigrationPayloadInfo | undefined;
			if (note.migration !== null) {
				const shouldDeleteOld = deleteOldLocalSet.has(note.localPath);
				const oldPathDisposition: OldPathDisposition = shouldDeleteOld ? 'delete-old' : 'keep-old';
				const expectedOldRemoteBlobSha = shouldDeleteOld
					? note.migration.oldFileStatus.remoteBlobSha
					: null;
				noteMigrationInfo = {
					oldRemotePath: note.migration.oldRemotePath,
					newRemotePath: note.migration.newRemotePath,
					oldPathDisposition,
					expectedOldRemoteBlobSha,
				};
				migratedNotes.push({
					localPath: note.localPath,
					oldRemotePath: note.migration.oldRemotePath,
					newRemotePath: note.migration.newRemotePath,
					oldPathDisposition,
					expectedOldRemoteBlobSha,
				});
			}
			hashInputs.push({
				sourcePath: note.localPath,
				sourceSha256: note.snapshot.sourceSha256,
				remotePath: note.targetNotePath,
				noteSha256: note.processedContent.noteSha256,
				noteGitBlobSha1: note.processedContent.noteGitBlobSha1,
				assets: note.processedAssets.map((asset) => ({
					vaultPath: asset.sourceVaultPath,
					assetSha256: pinByVault.get(asset.sourceVaultPath) ?? asset.outputSha256,
					targetRepoPath: asset.targetRepoPath,
					outputSha256: asset.outputSha256,
					gitBlobSha1: asset.gitBlobSha1,
				})),
				...(noteMigrationInfo !== undefined ? { migration: noteMigrationInfo } : {}),
			});
			artifactPins.push({
				repoPath: note.targetNotePath,
				contentSha256: note.processedContent.noteSha256,
				gitBlobSha1: note.processedContent.noteGitBlobSha1,
			});
			filesToWrite.push(note.targetNotePath);
		}

		for (const asset of uniqueAssets) {
			artifactPins.push({
				repoPath: asset.targetRepoPath,
				contentSha256: asset.outputSha256,
				gitBlobSha1: asset.gitBlobSha1,
			});
			filesToWrite.push(asset.targetRepoPath);
		}
		filesToWrite.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

		const batchSafetyScan = scanOutboundPublicationBatch(
			notesToPublish.map((note) => ({
				filePath: note.targetNotePath!,
				markdownContent: note.processedContent!.derivedMarkdown,
				remotePath: note.targetNotePath!,
				sourcePath: note.localPath,
				...(note.processedContent!.rawFrontmatterPrivacyFlags !== undefined
					? { extraFrontmatterFlags: note.processedContent!.rawFrontmatterPrivacyFlags }
					: {}),
			})),
			uniqueAssets.map((asset) => ({
				targetRepoPath: asset.targetRepoPath,
				sourceVaultPath: asset.sourceVaultPath,
			})),
		);
		if (batchSafetyScan.blockingFindings.length > 0) {
			throw new Error('Cannot confirm batch publication while blocking pre-publication credential or private-key findings remain.');
		}

		const batchSnapshotHash = await computeBatchSnapshotHash(review.profile, hashInputs);
		const nowMs = this.deps.clock.nowMs();
		const issuedAt = asIsoUtcTimestamp(new Date(nowMs).toISOString());
		const expiresAt = asIsoUtcTimestamp(new Date(nowMs + CONFIRMATION_TTL_MS).toISOString());
		const destination = buildConfirmationDestination(review.profile, review.repositoryVisibility);
		const session = this.deps.confirmationRegistry.issue({
			profileId: review.profile.profileId,
			destination,
			snapshotHash: batchSnapshotHash,
			artifactPins,
			...(sortedDeletePins.length > 0 ? { deletePins: sortedDeletePins } : {}),
			safetyReviewHash: batchSafetyScan.safetyReviewHash,
			issuedAt,
			expiresAt,
		});
		this.activeBatchConfirmationHandle = {
			sessionId: session.sessionId,
			profileId: review.profile.profileId,
			destination,
			snapshotHash: batchSnapshotHash,
			artifactPins,
			deletePins: sortedDeletePins,
			safetyReviewHash: batchSafetyScan.safetyReviewHash,
		};

		const advisories: PreflightDiagnosticItem[] = [];
		for (const note of notesToPublish) {
			if (note.openPrAdvisory !== null) {
				advisories.push({
					source: 'sync',
					code: 'OPEN_PR_ADVISORY',
					severity: 'advisory',
					message: note.openPrAdvisory,
				});
			}
		}
		if (hasConflictOverwrite && stats.reusableRemoteBlobs === 0 && review.summary.reusableRemoteBlobs > 0) {
			advisories.push({
				source: 'sync',
				code: 'REMOTE_REUSE_DISABLED',
				severity: 'advisory',
				message: 'Remote asset blob reuse is disabled for this batch because at least one conflict note is being overwritten.',
			});
		}

		const summary: BatchConfirmationSummary = {
			session,
			profileId: review.profile.profileId,
			owner: destination.owner,
			repo: destination.repo,
			targetRepo: review.profile.targetRepo,
			contentDir: review.profile.contentDir,
			targetBranch: review.profile.targetBranch,
			publishMode: review.profile.publishMode,
			actionLabel: review.profile.publishMode === 'direct' ? 'Direct batch commit' : 'Create batch pull request',
			destinationSummary: `${review.profile.targetRepo}@${review.profile.targetBranch}`,
			repositoryVisibility: review.repositoryVisibility,
			...(review.repositoryVisibilityReason !== undefined
				? { repositoryVisibilityReason: review.repositoryVisibilityReason }
				: {}),
			batchSnapshotHash,
			safetyReviewFindings: batchSafetyScan.reviewFindings,
			safetyReviewHash: batchSafetyScan.safetyReviewHash,
			safetyScanTruncated: batchSafetyScan.truncated,
			notesToPublish,
			includedConflictPaths: verifiedIncludedConflicts,
			skippedNotes,
			filesToWrite,
			filesToDelete,
			deleteEntries,
			migratedNotes,
			assetCounts: {
				totalAssetPaths: stats.totalAssetPaths,
				uploadBlobs: stats.uploadAssetBlobs,
				reusableRemoteBlobs: stats.reusableRemoteBlobs,
				deduplicatedWithinBatch: stats.deduplicatedWithinBatch,
			},
			advisories,
			defaultCommitMessage: `Publish ${notesToPublish.length} note${notesToPublish.length === 1 ? '' : 's'}`,
			defaultPrTitle: `Batch publish ${notesToPublish.length} note${notesToPublish.length === 1 ? '' : 's'}`,
			deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
			baseSlugMapSnapshot: new Map(review.baseSlugMapSnapshot),
		};

		this.emitBatch({
			kind: 'confirming',
			review,
			confirmation: summary,
		});
		return summary;
	}

	public executeConfirmedBatchPublish(
		sessionId: string,
		options: {
			readonly commitMessage: string;
			readonly prTitle?: string;
			readonly acknowledgedConflictPaths: readonly PosixRelativePath[];
			readonly acknowledgedDeleteOldPaths?: readonly PosixRelativePath[];
			readonly acknowledgedSafetyFindingIds?: readonly string[];
		},
	): Promise<BatchWorkflowState> {
		return this.enqueue(() => this.executeConfirmedBatchPublishInternal(sessionId, options));
	}

	private async executeConfirmedBatchPublishInternal(
		sessionId: string,
		options: {
			readonly commitMessage: string;
			readonly prTitle?: string;
			readonly acknowledgedConflictPaths: readonly PosixRelativePath[];
			readonly acknowledgedDeleteOldPaths?: readonly PosixRelativePath[];
			readonly acknowledgedSafetyFindingIds?: readonly string[];
		},
	): Promise<BatchWorkflowState> {
		if (
			this.batchState.kind !== 'confirming'
			|| this.batchState.confirmation.session.sessionId !== sessionId
		) {
			return this.emitBatch({
				kind: 'error',
				summary: 'Batch confirmation session is invalid or no longer active. Review and confirm again.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		const { review, confirmation } = this.batchState;
		const profile = review.profile;
		const ackSet = new Set<string>(options.acknowledgedConflictPaths);
		for (const conflictPath of confirmation.includedConflictPaths) {
			if (!ackSet.has(conflictPath)) {
				this.revokeActiveBatchConfirmationQuietly();
				return this.emitBatch({
					kind: 'error',
					summary: `Explicit overwrite acknowledgement is required for conflict note "${conflictPath}".`,
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: true,
				});
			}
		}

		const providedDeleteAcks: unknown = options.acknowledgedDeleteOldPaths ?? [];
		if (!Array.isArray(providedDeleteAcks)) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'error',
				summary: 'acknowledgedDeleteOldPaths must be an array.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}
		const requiredDeleteSet = new Set<string>(confirmation.filesToDelete);
		const ackDeleteSet = new Set<string>();
		for (const p of providedDeleteAcks as readonly unknown[]) {
			if (typeof p !== 'string' || !requiredDeleteSet.has(p)) {
				this.revokeActiveBatchConfirmationQuietly();
				return this.emitBatch({
					kind: 'error',
					summary: 'Explicit deletion acknowledgements do not match the confirmed delete list.',
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: true,
				});
			}
			ackDeleteSet.add(p);
		}
		if (ackDeleteSet.size !== requiredDeleteSet.size) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'error',
				summary: 'Explicit acknowledgement is required for every old remote file scheduled for deletion.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		const textCheck = validateBatchCommitText({
			commitMessage: options.commitMessage,
			...(profile.publishMode === 'pr'
				? { prTitle: options.prTitle ?? confirmation.defaultPrTitle }
				: {}),
		});
		if (!textCheck.ok) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'error',
				summary: textCheck.error,
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		if (this.deps.gitProvider.publishBatch === undefined) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'error',
				summary: 'The active Git provider does not support atomic batch publishing.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: false,
			});
		}

		// Pre-PAT profile drift check
		const liveProfileBeforePat = await this.deps.siteProfileService.getActiveProfile();
		if (liveProfileBeforePat === null || !profilesMatchForPublish(liveProfileBeforePat, profile)) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'stale',
				review: stripAssetBytesFromBatchReview(review),
				driftedPaths: [],
				reason: 'Active site profile changed before resolving GitHub credentials. Prepare the batch again.',
			});
		}

		const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(profile.profileId);
		if (token === null) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'error',
				summary: 'GitHub token is missing; save a token in plugin settings and retry.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		// Post-PAT profile drift check
		const liveProfileAfterPat = await this.deps.siteProfileService.getActiveProfile();
		if (liveProfileAfterPat === null || !profilesMatchForPublish(liveProfileAfterPat, profile)) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'stale',
				review: stripAssetBytesFromBatchReview(review),
				driftedPaths: [],
				reason: 'Active site profile changed while resolving GitHub credentials. Prepare the batch again.',
			});
		}

		// Whole-batch C-03 freshness check across every note, asset, unsaved view, and local index baseline.
		const driftedPaths: PosixRelativePath[] = [];
		const driftedSet = new Set<string>();
		const recordDrift = (p: PosixRelativePath): void => {
			if (!driftedSet.has(p)) {
				driftedSet.add(p);
				driftedPaths.push(p);
			}
		};

		for (const note of confirmation.notesToPublish) {
			if (!note.snapshot) {
				recordDrift(note.localPath);
				continue;
			}
			const freshness = await this.deps.contentPipeline.verifySnapshotFreshness(note.snapshot);
			if (!freshness.fresh) {
				for (const drifted of freshness.driftedPaths) {
					recordDrift(drifted);
				}
			}
			const liveRecord = await this.deps.indexService.getRecord(note.localPath, profile.profileId);
			if (!recordBaselineMatches(note.existingRecord, liveRecord)) {
				recordDrift(note.localPath);
			}
		}

		if (driftedPaths.length > 0) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'stale',
				review: stripAssetBytesFromBatchReview(review),
				driftedPaths,
				reason: 'One or more notes, referenced assets, or local baselines changed after batch preparation. Prepare the batch again.',
			});
		}

		// Pre-WAL published slug-map drift guard (TOCTOU protection against concurrent base index changes).
		try {
			const currentBaseSlugMap = await this.deps.indexService.buildPublishedSlugMap(profile);
			if (!slugMapsEqual(confirmation.baseSlugMapSnapshot, currentBaseSlugMap)) {
				this.revokeActiveBatchConfirmationQuietly();
				return this.emitBatch({
					kind: 'stale',
					review: stripAssetBytesFromBatchReview(review),
					driftedPaths: [],
					reason: 'The published slug map changed after batch preparation. Prepare the batch again so cross-note links match the current published site.',
				});
			}
		} catch (error: unknown) {
			this.revokeActiveBatchConfirmationQuietly();
			if (error instanceof IndexCorruptedError) {
				return this.emitBatch({
					kind: 'index-corrupted',
					primaryError: error.primaryError,
					backupError: error.backupError,
					actionError: null,
				});
			}
			return this.emitBatch({
				kind: 'error',
				summary: sanitizeErrorSummary(error),
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		// Re-run shared local safety check and verify acknowledgements + live visibility before any WAL or remote write.
		const uniqueAssetsForSafety = [...collectUniqueBatchAssets(confirmation.notesToPublish)];
		const latestBatchSafetyScan = scanOutboundPublicationBatch(
			confirmation.notesToPublish.map((note) => ({
				filePath: note.targetNotePath!,
				markdownContent: note.processedContent!.derivedMarkdown,
				remotePath: note.targetNotePath!,
				sourcePath: note.localPath,
				...(note.processedContent!.rawFrontmatterPrivacyFlags !== undefined
					? { extraFrontmatterFlags: note.processedContent!.rawFrontmatterPrivacyFlags }
					: {}),
			})),
			uniqueAssetsForSafety.map((asset) => ({
				targetRepoPath: asset.targetRepoPath,
				sourceVaultPath: asset.sourceVaultPath,
			})),
		);
		if (latestBatchSafetyScan.blockingFindings.length > 0) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'error',
				summary: 'Blocked by local pre-publication safety checks. Remove detected credentials or private keys before publishing.',
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: false,
			});
		}
		if (latestBatchSafetyScan.safetyReviewHash !== confirmation.safetyReviewHash) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'stale',
				review: stripAssetBytesFromBatchReview(review),
				driftedPaths: [],
				reason: 'Pre-publication safety review findings changed after confirmation. Prepare the batch again.',
			});
		}
		const batchSafetyAckCheck = verifyAcknowledgedSafetyFindingIds(
			latestBatchSafetyScan.reviewFindings,
			options.acknowledgedSafetyFindingIds ?? [],
		);
		if (!batchSafetyAckCheck.ok) {
			this.revokeActiveBatchConfirmationQuietly();
			return this.emitBatch({
				kind: 'error',
				summary: batchSafetyAckCheck.error,
				unchangedMessage: 'No repository files or publication records were modified.',
				retryable: true,
			});
		}

		if (this.deps.gitProvider.getRepositoryVisibility !== undefined) {
			try {
				const liveVisibility = await this.deps.gitProvider.getRepositoryVisibility(profile, token);
				if (liveVisibility.visibility !== confirmation.repositoryVisibility) {
					this.revokeActiveBatchConfirmationQuietly();
					return this.emitBatch({
						kind: 'stale',
						review: stripAssetBytesFromBatchReview(review),
						driftedPaths: [],
						reason: 'Target repository visibility changed after batch confirmation. Prepare the batch again.',
					});
				}
			} catch (error: unknown) {
				this.revokeActiveBatchConfirmationQuietly();
				return this.emitBatch({
					kind: 'error',
					summary: sanitizeErrorSummary(error),
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: true,
				});
			}
		}

		const batchIntentId = this.uuidFactory();
		const startedAt = this.deps.clock.nowIso();
		const initialPrBranch = profile.publishMode === 'pr'
			? deriveDefaultBatchPrBranch(confirmation.batchSnapshotHash)
			: null;
		const includedConflictSet = new Set<string>(confirmation.includedConflictPaths);
		const hasAnyConflictOverwrite = confirmation.includedConflictPaths.length > 0;

		const migratedByLocal = new Map<string, (typeof confirmation.migratedNotes)[number]>();
		for (const mig of confirmation.migratedNotes) {
			migratedByLocal.set(mig.localPath, mig);
		}
		const walEntries: BatchPendingPublishEntry[] = [];
		const baseRecordByLocal = new Map<string, PublicationIndexRecordV2>();
		for (const note of confirmation.notesToPublish) {
			if (!note.processedContent || !note.targetNotePath) {
				this.revokeActiveBatchConfirmationQuietly();
				return this.emitBatch({
					kind: 'error',
					summary: `Prepared data missing for batch note "${note.localPath}".`,
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: true,
				});
			}
			const baseRecord: PublicationIndexRecordV2 = note.existingRecord ?? {
				localPath: note.localPath,
				profileId: profile.profileId,
				targetRepo: profile.targetRepo,
				targetBranch: profile.targetBranch,
				remotePath: note.targetNotePath,
				lastMergedBlobSha: null,
				lastSubmittedBlobSha: null,
				lastCommitSha: null,
				lastPrNumber: null,
				prBranch: null,
				prHeadSha: null,
				updatedAt: startedAt,
				lastVerifiedLive: null,
				history: [],
			};
			const mig = migratedByLocal.get(note.localPath);
			const pendingIntent: PendingPublishIntentV1 = {
				intentId: batchIntentId,
				publishMode: profile.publishMode,
				targetRepo: profile.targetRepo,
				targetBranch: profile.targetBranch,
				remotePath: note.targetNotePath,
				expectedBlobSha: note.processedContent.noteGitBlobSha1,
				snapshotHash: note.snapshot?.sourceSha256 ?? confirmation.batchSnapshotHash,
				prBranch: initialPrBranch,
				startedAt,
				baseCommitSha: review.baseCommitSha,
				...(mig !== undefined
					? {
						migratedFromRemotePath: mig.oldRemotePath,
						oldPathDisposition: mig.oldPathDisposition,
						expectedOldRemoteBlobSha: mig.oldPathDisposition === 'delete-old'
							? mig.expectedOldRemoteBlobSha
							: null,
					}
					: {}),
			};
			walEntries.push({
				localPath: note.localPath,
				profileId: profile.profileId,
				baseRecord,
				pending: pendingIntent,
			});
			baseRecordByLocal.set(note.localPath, {
				...baseRecord,
				pendingPublish: pendingIntent,
			});
		}

		try {
			await this.deps.indexService.setBatchPendingPublish(walEntries);
		} catch (error: unknown) {
			this.revokeActiveBatchConfirmationQuietly();
			if (error instanceof IndexCorruptedError) {
				return this.emitBatch({
					kind: 'index-corrupted',
					primaryError: error.primaryError,
					backupError: error.backupError,
					actionError: null,
				});
			}
			return this.emitBatch({
				kind: 'error',
				summary: sanitizeErrorSummary(error),
				unchangedMessage: 'Could not write local batch publish intent before contacting GitHub; no remote changes ran.',
				retryable: true,
			});
		}

		const uniqueAssets = [...collectUniqueBatchAssets(confirmation.notesToPublish)];
		let reusableRemoteAssetBlobs: Record<string, GitBlobSha1> | undefined;
		if (!hasAnyConflictOverwrite) {
			const map = Object.create(null) as Record<string, GitBlobSha1>;
			const uniqueAssetMap = new Map<string, GitPublishAssetEntry>();
			for (const asset of uniqueAssets) {
				uniqueAssetMap.set(asset.targetRepoPath, asset);
			}
			for (const note of confirmation.notesToPublish) {
				for (const reusablePath of note.reusableAssetPaths) {
					const matching = uniqueAssetMap.get(reusablePath);
					if (matching) {
						map[reusablePath] = matching.gitBlobSha1;
					}
				}
			}
			if (Object.keys(map).length > 0) {
				reusableRemoteAssetBlobs = map;
			}
		}

		const payloadNotes: Array<{
			readonly localVaultPath: PosixRelativePath;
			readonly remotePath: PosixRelativePath;
			readonly markdownContent: string;
			readonly markdownSha256: ContentSha256;
			readonly markdownBlobSha1: GitBlobSha1;
			readonly snapshotHash: ContentSha256;
			readonly expectedRemoteBlobSha: GitBlobSha1 | null;
			readonly forceOverwriteConflict: boolean;
			readonly extraFrontmatterFlags?: readonly OutboundPrivacyFlag[];
			readonly migration?: RemoteMigrationPayloadInfo;
		}> = [];
		for (const note of confirmation.notesToPublish) {
			if (!note.processedContent || !note.targetNotePath) {
				this.revokeActiveBatchConfirmationQuietly();
				return this.emitBatch({
					kind: 'error',
					summary: `Prepared data missing for batch note "${note.localPath}".`,
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: true,
				});
			}
			const mig = migratedByLocal.get(note.localPath);
			payloadNotes.push({
				localVaultPath: note.localPath,
				remotePath: note.targetNotePath,
				markdownContent: note.processedContent.derivedMarkdown,
				markdownSha256: note.processedContent.noteSha256,
				markdownBlobSha1: note.processedContent.noteGitBlobSha1,
				snapshotHash: note.snapshot?.sourceSha256 ?? confirmation.batchSnapshotHash,
				expectedRemoteBlobSha: note.remoteSync && note.remoteSync.kind !== 'empty-repository' && note.remoteSync.kind !== 'reconciliation-required'
					? note.remoteSync.remoteBlobSha
					: null,
				forceOverwriteConflict: includedConflictSet.has(note.localPath),
				...(note.processedContent.rawFrontmatterPrivacyFlags !== undefined
					? { extraFrontmatterFlags: note.processedContent.rawFrontmatterPrivacyFlags }
					: {}),
				...(mig !== undefined
					? {
						migration: {
							oldRemotePath: mig.oldRemotePath,
							newRemotePath: mig.newRemotePath,
							oldPathDisposition: mig.oldPathDisposition,
							expectedOldRemoteBlobSha: mig.oldPathDisposition === 'delete-old'
								? mig.expectedOldRemoteBlobSha
								: null,
						},
					}
					: {}),
			});
		}

		this.emitBatch({
			kind: 'publishing',
			review,
			confirmation,
			progress: null,
		});

		let progressActive = true;
		let result: BatchPublishExecutionResult;
		try {
			if (this.deps.gitProvider.publishBatch === undefined) {
				this.revokeActiveBatchConfirmationQuietly();
				return this.emitBatch({
					kind: 'error',
					summary: 'The active Git provider does not support atomic batch publishing.',
					unchangedMessage: 'No repository files or publication records were modified.',
					retryable: false,
				});
			}
			result = await this.deps.gitProvider.publishBatch(
				{
					profile,
					notes: payloadNotes,
					assets: uniqueAssets,
					...(reusableRemoteAssetBlobs !== undefined ? { reusableRemoteAssetBlobs } : {}),
					baseCommitSha: review.baseCommitSha,
					...(review.baseTreeSha !== null ? { baseTreeSha: review.baseTreeSha } : {}),
					commitMessage: options.commitMessage,
					...(profile.publishMode === 'pr'
						? { prTitle: options.prTitle ?? confirmation.defaultPrTitle }
						: {}),
					intentId: batchIntentId,
					batchSnapshotHash: confirmation.batchSnapshotHash,
					confirmationSessionId: sessionId,
					repositoryVisibility: confirmation.repositoryVisibility,
					safetyReviewHash: confirmation.safetyReviewHash,
					acknowledgedSafetyFindingIds: batchSafetyAckCheck.ids,
					...(confirmation.deleteEntries.length > 0 ? { deletePaths: confirmation.deleteEntries } : {}),
				},
				token,
				{
					onProgress: (event) => {
						if (!progressActive || this.batchState.kind !== 'publishing') {
							return;
						}
						this.emitBatch({
							...this.batchState,
							progress: event,
						});
					},
				},
			);
		} finally {
			progressActive = false;
			uniqueAssets.length = 0;
			if (this.activeBatchConfirmationHandle?.sessionId === sessionId) {
				this.activeBatchConfirmationHandle = null;
			}
		}

		const pendingRecords = walEntries.map((entry) => baseRecordByLocal.get(entry.localPath) ?? {
			...entry.baseRecord,
			pendingPublish: entry.pending,
		});
		const representativePending = walEntries[0]?.pending;
		const safeIntentId = isSafeHistoryIntentId(batchIntentId) ? batchIntentId : null;
		const nowIso = this.deps.clock.nowIso();

		switch (result.kind) {
			case 'succeeded-direct': {
				const nextRecords: PublicationIndexRecordV2[] = [];
				const completedMigrations: Array<CompletedMigrationSummary & { readonly localPath: PosixRelativePath }> = [];
				for (const entry of walEntries) {
					const withWal = baseRecordByLocal.get(entry.localPath) ?? entry.baseRecord;
					const blobSha = result.publishedNoteBlobShas[entry.pending.remotePath] ?? entry.pending.expectedBlobSha;
					const isMigrating = entry.pending.migratedFromRemotePath !== undefined
						&& entry.pending.oldPathDisposition !== undefined;
					const oldPathDeleted = isMigrating && entry.pending.oldPathDisposition === 'delete-old';
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(withWal.history),
						kind: 'committed-direct',
						source: 'publish',
						recordedAt: nowIso,
						targetRepo: entry.pending.targetRepo,
						targetBranch: entry.pending.targetBranch,
						remotePath: entry.pending.remotePath,
						commitSha: result.commitSha,
						blobSha,
						snapshotHash: entry.pending.snapshotHash,
						prNumber: null,
						prBranch: null,
						intentId: safeIntentId,
						...(isMigrating
							? {
								migratedFromRemotePath: entry.pending.migratedFromRemotePath,
								oldPathDisposition: entry.pending.oldPathDisposition,
								oldPathDeleted,
							}
							: {}),
					};
					if (isMigrating && entry.pending.migratedFromRemotePath !== undefined && entry.pending.oldPathDisposition !== undefined) {
						completedMigrations.push({
							localPath: entry.localPath,
							oldRemotePath: entry.pending.migratedFromRemotePath,
							newRemotePath: entry.pending.remotePath,
							oldPathDisposition: entry.pending.oldPathDisposition,
							oldPathDeleted,
						});
					}
					nextRecords.push(buildRecordWithoutPending(withWal, {
						remotePath: entry.pending.remotePath,
						lastMergedBlobSha: blobSha,
						lastSubmittedBlobSha: blobSha,
						lastCommitSha: result.commitSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: nowIso,
						history: appendHistoryEntry(withWal.history, historyEntry),
					}));
				}
				try {
					await this.deps.indexService.applyBatchPublishResult(batchIntentId, nextRecords);
				} catch (error: unknown) {
					if (representativePending) {
						return this.emitBatch({
							kind: 'reconciliation-required',
							profile,
							pendingPublish: representativePending,
							pendingRecords,
							reason: `GitHub direct batch commit ${result.commitSha.slice(0, 8)} succeeded, but saving the updated publication index failed.`,
							historyUrl: buildHistoryUrl(representativePending),
							pagesFetched: 0,
							commitsScanned: 0,
							actionError: sanitizeErrorSummary(error),
						});
					}
					return this.emitBatch({
						kind: 'error',
						summary: sanitizeErrorSummary(error),
						unchangedMessage: 'GitHub commit landed, but local index update failed.',
						retryable: true,
					});
				}
				await this.refreshActiveSingleNoteQuietly();
				return this.emitBatch({
					kind: 'completed',
					outcome: {
						mode: 'direct',
						commitSha: result.commitSha,
						commitUrl: result.commitUrl,
						prNumber: null,
						prBranch: null,
						prUrl: null,
						publishedPaths: walEntries.map((e) => e.localPath),
						publishedRemotePaths: walEntries.map((e) => e.pending.remotePath),
						skippedNotes: confirmation.skippedNotes.map((note) => ({
							localPath: note.localPath,
							classification: note.classification,
							reason: note.conflictReason ?? note.diagnostics[0]?.message ?? note.classification,
						})),
						assetTransfer: result.assetTransfer,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
						...(completedMigrations.length > 0 ? { migrations: completedMigrations } : {}),
					},
				});
			}
			case 'succeeded-pr': {
				const nextRecords: PublicationIndexRecordV2[] = [];
				const completedMigrations: Array<CompletedMigrationSummary & { readonly localPath: PosixRelativePath }> = [];
				for (const entry of walEntries) {
					const withWal = baseRecordByLocal.get(entry.localPath) ?? entry.baseRecord;
					const blobSha = result.publishedNoteBlobShas[entry.pending.remotePath] ?? entry.pending.expectedBlobSha;
					const isMigrating = entry.pending.migratedFromRemotePath !== undefined
						&& entry.pending.oldPathDisposition !== undefined;
					const nextRecordRemotePath = isMigrating && entry.pending.migratedFromRemotePath !== undefined
						? entry.pending.migratedFromRemotePath
						: entry.pending.remotePath;
					const nextPendingMigration: PendingMigrationV2 | undefined = isMigrating && entry.pending.oldPathDisposition !== undefined
						? {
							targetRemotePath: entry.pending.remotePath,
							oldPathDisposition: entry.pending.oldPathDisposition,
							expectedOldRemoteBlobSha: entry.pending.oldPathDisposition === 'delete-old'
								? (entry.pending.expectedOldRemoteBlobSha ?? null)
								: null,
						}
						: undefined;
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(withWal.history),
						kind: 'pr-opened',
						source: 'publish',
						recordedAt: nowIso,
						targetRepo: entry.pending.targetRepo,
						targetBranch: entry.pending.targetBranch,
						remotePath: entry.pending.remotePath,
						commitSha: result.commitSha,
						blobSha,
						snapshotHash: entry.pending.snapshotHash,
						prNumber: result.prNumber,
						prBranch: result.prBranch,
						intentId: safeIntentId,
						...(isMigrating
							? {
								migratedFromRemotePath: entry.pending.migratedFromRemotePath,
								oldPathDisposition: entry.pending.oldPathDisposition,
								oldPathDeleted: false,
							}
							: {}),
					};
					if (isMigrating && entry.pending.migratedFromRemotePath !== undefined && entry.pending.oldPathDisposition !== undefined) {
						completedMigrations.push({
							localPath: entry.localPath,
							oldRemotePath: entry.pending.migratedFromRemotePath,
							newRemotePath: entry.pending.remotePath,
							oldPathDisposition: entry.pending.oldPathDisposition,
							oldPathDeleted: false,
						});
					}
					// Never advance lastMergedBlobSha or remotePath on PR creation!
					nextRecords.push(buildRecordWithoutPending(withWal, {
						remotePath: nextRecordRemotePath,
						lastSubmittedBlobSha: blobSha,
						lastCommitSha: result.commitSha,
						lastPrNumber: result.prNumber,
						prBranch: result.prBranch,
						prHeadSha: result.commitSha,
						updatedAt: nowIso,
						history: appendHistoryEntry(withWal.history, historyEntry),
						...(nextPendingMigration !== undefined ? { pendingMigration: nextPendingMigration } : {}),
					}));
				}
				try {
					await this.deps.indexService.applyBatchPublishResult(batchIntentId, nextRecords);
				} catch (error: unknown) {
					if (representativePending) {
						return this.emitBatch({
							kind: 'reconciliation-required',
							profile,
							pendingPublish: representativePending,
							pendingRecords,
							reason: `GitHub batch pull request #${result.prNumber} succeeded, but saving the updated publication index failed.`,
							historyUrl: buildHistoryUrl({ ...representativePending, prBranch: result.prBranch }),
							pagesFetched: 0,
							commitsScanned: 0,
							actionError: sanitizeErrorSummary(error),
						});
					}
					return this.emitBatch({
						kind: 'error',
						summary: sanitizeErrorSummary(error),
						unchangedMessage: 'GitHub pull request was created, but local index update failed.',
						retryable: true,
					});
				}
				await this.refreshActiveSingleNoteQuietly();
				return this.emitBatch({
					kind: 'completed',
					outcome: {
						mode: 'pr',
						commitSha: result.commitSha,
						commitUrl: result.commitUrl,
						prNumber: result.prNumber,
						prBranch: result.prBranch,
						prUrl: result.prUrl,
						publishedPaths: walEntries.map((e) => e.localPath),
						publishedRemotePaths: walEntries.map((e) => e.pending.remotePath),
						skippedNotes: confirmation.skippedNotes.map((note) => ({
							localPath: note.localPath,
							classification: note.classification,
							reason: note.conflictReason ?? note.diagnostics[0]?.message ?? note.classification,
						})),
						assetTransfer: result.assetTransfer,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
						...(completedMigrations.length > 0 ? { migrations: completedMigrations } : {}),
					},
				});
			}
			case 'reconciliation-required': {
				let updatedPendingEntries = walEntries;
				let updatedPendingRecords = pendingRecords;
				let updatedRepPending = representativePending;
				if (
					result.prBranch !== undefined
					&& updatedRepPending
					&& result.prBranch !== updatedRepPending.prBranch
				) {
					const fallbackPrBranch = result.prBranch;
					updatedPendingEntries = walEntries.map((entry) => ({
						...entry,
						pending: { ...entry.pending, prBranch: fallbackPrBranch },
					}));
					updatedPendingRecords = updatedPendingEntries.map((entry) => ({
						...entry.baseRecord,
						pendingPublish: entry.pending,
					}));
					updatedRepPending = updatedPendingEntries[0]?.pending;
					try {
						await this.deps.indexService.setBatchPendingPublish(updatedPendingEntries);
					} catch (error: unknown) {
						if (updatedRepPending) {
							return this.emitBatch({
								kind: 'reconciliation-required',
								profile,
								pendingPublish: updatedRepPending,
								pendingRecords: updatedPendingRecords,
								reason: 'GitHub batch publish entered reconciliation, and updating pending pull request metadata in the local index failed.',
								historyUrl: isSafeHttpsUrl(result.historyUrl, 'github.com')
									? result.historyUrl
									: buildHistoryUrl(updatedRepPending),
								pagesFetched: 0,
								commitsScanned: 0,
								actionError: sanitizeErrorSummary(error),
							});
						}
					}
				}
				if (updatedRepPending) {
					this.emitBatch({
						kind: 'reconciliation-required',
						profile,
						pendingPublish: updatedRepPending,
						pendingRecords: updatedPendingRecords,
						reason: result.reason,
						historyUrl: isSafeHttpsUrl(result.historyUrl, 'github.com')
							? result.historyUrl
							: buildHistoryUrl(updatedRepPending),
						pagesFetched: 0,
						commitsScanned: 0,
						actionError: null,
					});
					return this.reconcilePendingBatchInternal();
				}
				return this.emitBatch({
					kind: 'error',
					summary: result.reason,
					unchangedMessage: 'Verify GitHub status manually.',
					retryable: true,
				});
			}
			case 'conflict': {
				try {
					await this.deps.indexService.clearBatchPendingPublish(
						batchIntentId,
						walEntries.map((e) => ({ localPath: e.localPath, profileId: e.profileId })),
					);
					return this.emitBatch({
						kind: 'error',
						summary: `Remote ref conflict during batch publish: ${result.reason}`,
						unchangedMessage: 'Batch pending locks were cleared; prepare the batch again to review updated remote changes.',
						retryable: true,
					});
				} catch (error: unknown) {
					if (representativePending) {
						return this.emitBatch({
							kind: 'reconciliation-required',
							profile,
							pendingPublish: representativePending,
							pendingRecords,
							reason: `Remote ref conflict occurred (${result.reason}) and clearing the local batch pending locks failed.`,
							historyUrl: buildHistoryUrl(representativePending),
							pagesFetched: 0,
							commitsScanned: 0,
							actionError: sanitizeErrorSummary(error),
						});
					}
					return this.emitBatch({
						kind: 'error',
						summary: sanitizeErrorSummary(error),
						unchangedMessage: 'Clearing batch pending locks failed.',
						retryable: true,
					});
				}
			}
			case 'failed': {
				try {
					await this.deps.indexService.clearBatchPendingPublish(
						batchIntentId,
						walEntries.map((e) => ({ localPath: e.localPath, profileId: e.profileId })),
					);
					return this.emitBatch({
						kind: 'error',
						summary: result.reason,
						unchangedMessage: 'Batch publish failed before updating the remote branch; pending locks cleared safely.',
						retryable: result.category === 'network-error' || result.category === 'api-error',
					});
				} catch (error: unknown) {
					if (representativePending) {
						return this.emitBatch({
							kind: 'reconciliation-required',
							profile,
							pendingPublish: representativePending,
							pendingRecords,
							reason: `Batch publish failed (${result.reason}) and clearing the local batch pending locks failed.`,
							historyUrl: buildHistoryUrl(representativePending),
							pagesFetched: 0,
							commitsScanned: 0,
							actionError: sanitizeErrorSummary(error),
						});
					}
					return this.emitBatch({
						kind: 'error',
						summary: sanitizeErrorSummary(error),
						unchangedMessage: 'Clearing batch pending locks failed.',
						retryable: true,
					});
				}
			}
		}
	}

	public reconcilePendingBatch(): Promise<BatchWorkflowState> {
		return this.enqueue(() => this.reconcilePendingBatchInternal());
	}

	private async reconcilePendingBatchInternal(): Promise<BatchWorkflowState> {
		if (this.batchState.kind !== 'reconciliation-required' && this.batchState.kind !== 'reconciling') {
			return this.batchState;
		}
		const { profile, pendingPublish, pendingRecords } = this.batchState;
		const preMismatch = await this.verifyLiveProfileMatchesBatchPending(profile, pendingPublish, pendingRecords, 'reconciling');
		if (preMismatch !== null) {
			return this.emitBatch({
				kind: 'reconciliation-required',
				profile,
				pendingPublish,
				pendingRecords,
				reason: preMismatch,
				historyUrl: buildHistoryUrl(pendingPublish),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: preMismatch,
			});
		}

		const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(profile.profileId);
		if (token === null) {
			return this.emitBatch({
				kind: 'reconciliation-required',
				profile,
				pendingPublish,
				pendingRecords,
				reason: 'GitHub token is missing.',
				historyUrl: buildHistoryUrl(pendingPublish),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: 'Save a GitHub personal access token in plugin settings before reconciling.',
			});
		}

		if (this.deps.gitProvider.reconcilePendingBatch === undefined) {
			return this.emitBatch({
				kind: 'reconciliation-required',
				profile,
				pendingPublish,
				pendingRecords,
				reason: 'The active Git provider does not support batch reconciliation.',
				historyUrl: buildHistoryUrl(pendingPublish),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: 'Batch reconciliation is unavailable.',
			});
		}

		this.emitBatch({
			kind: 'reconciling',
			profile,
			pendingPublish,
			pendingRecords,
			reason: 'Checking GitHub commit history for pending batch publish...',
		});

		const outcome = await this.executeBatchReconcileCore(
			profile,
			token,
			pendingPublish,
			pendingRecords,
		);
		if (outcome.kind === 'resolved-success') {
			await this.refreshActiveSingleNoteQuietly();
			return this.emitBatch({
				kind: 'completed',
				outcome: {
					mode: pendingPublish.publishMode,
					commitSha: outcome.commitSha,
					commitUrl: outcome.commitUrl,
					prNumber: outcome.prNumber,
					prBranch: outcome.prBranch,
					prUrl: outcome.prUrl,
					publishedPaths: pendingRecords.map((r) => r.localPath),
					publishedRemotePaths: pendingRecords.map((r) => r.pendingPublish?.remotePath ?? r.remotePath),
					skippedNotes: [],
					assetTransfer: {
						totalAssetPaths: 0,
						uploadedBlobs: 0,
						reusedRemoteBlobs: 0,
						deduplicatedWithinBatch: 0,
					},
					deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
				},
			});
		}
		if (outcome.kind === 'resolved-cleared') {
			await this.refreshActiveSingleNoteQuietly();
			return this.emitBatch({
				kind: 'error',
				summary: outcome.summary,
				unchangedMessage: outcome.advisory ?? 'Batch pending publish locks were cleared safely.',
				retryable: true,
			});
		}
		if (outcome.kind === 'index-corrupted') {
			return this.emitBatch({
				kind: 'index-corrupted',
				primaryError: outcome.primaryError,
				backupError: outcome.backupError,
				actionError: outcome.actionError,
			});
		}
		return this.emitBatch({
			kind: 'reconciliation-required',
			profile,
			pendingPublish,
			pendingRecords,
			reason: outcome.reason,
			historyUrl: outcome.historyUrl,
			pagesFetched: outcome.pagesFetched,
			commitsScanned: outcome.commitsScanned,
			actionError: outcome.actionError,
		});
	}

	public manualBindBatchCommitSha(rawCommitSha: string): Promise<BatchWorkflowState> {
		return this.enqueue(() => this.manualBindBatchCommitShaInternal(rawCommitSha));
	}

	private async manualBindBatchCommitShaInternal(rawCommitSha: string): Promise<BatchWorkflowState> {
		if (this.batchState.kind !== 'reconciliation-required') {
			return this.batchState;
		}
		const { profile, pendingPublish, pendingRecords } = this.batchState;
		const preMismatch = await this.verifyLiveProfileMatchesBatchPending(profile, pendingPublish, pendingRecords, 'binding a commit SHA');
		if (preMismatch !== null) {
			return this.emitBatch({ ...this.batchState, actionError: preMismatch });
		}
		const normalizedSha = rawCommitSha.trim().toLowerCase();
		if (!isGitCommitSha1(normalizedSha)) {
			return this.emitBatch({ ...this.batchState, actionError: 'Enter a valid 40-character lowercase hexadecimal commit SHA.' });
		}
		if (pendingPublish.baseCommitSha !== undefined && pendingPublish.baseCommitSha !== null && normalizedSha === pendingPublish.baseCommitSha) {
			return this.emitBatch({ ...this.batchState, actionError: 'Commit SHA matches the pre-publish base commit; enter the commit produced by this batch publish.' });
		}
		const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(profile.profileId);
		if (token === null) {
			return this.emitBatch({ ...this.batchState, actionError: 'GitHub token is missing; save a token in plugin settings first.' });
		}
		const res = await this.manualBindBatchCommitShaCore(profile, token, pendingPublish, pendingRecords, normalizedSha);
		if (!res.ok) {
			return this.emitBatch({ ...this.batchState, actionError: res.error });
		}
		await this.refreshActiveSingleNoteQuietly();
		return this.emitBatch({
			kind: 'completed',
			outcome: {
				mode: pendingPublish.publishMode,
				commitSha: res.commitSha,
				commitUrl: res.commitUrl,
				prNumber: res.prNumber,
				prBranch: res.prBranch,
				prUrl: res.prUrl,
				publishedPaths: pendingRecords.map((r) => r.localPath),
				publishedRemotePaths: pendingRecords.map((r) => r.pendingPublish?.remotePath ?? r.remotePath),
				skippedNotes: [],
				assetTransfer: {
					totalAssetPaths: 0,
					uploadedBlobs: 0,
					reusedRemoteBlobs: 0,
					deduplicatedWithinBatch: 0,
				},
				deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
			},
		});
	}

	public manualConfirmBatchNotLanded(): Promise<BatchWorkflowState> {
		return this.enqueue(() => this.manualConfirmBatchNotLandedInternal());
	}

	private async manualConfirmBatchNotLandedInternal(): Promise<BatchWorkflowState> {
		if (this.batchState.kind !== 'reconciliation-required') {
			return this.batchState;
		}
		const { profile, pendingPublish, pendingRecords } = this.batchState;
		const res = await this.manualConfirmBatchNotLandedCore(profile, pendingPublish, pendingRecords);
		if (!res.ok) {
			return this.emitBatch({ ...this.batchState, actionError: res.error });
		}
		await this.refreshActiveSingleNoteQuietly();
		return this.emitBatch({ kind: 'idle' });
	}

	private async verifyLiveProfileMatchesBatchPending(
		loadedProfile: AstroSiteProfileV1,
		pendingPublish: PendingPublishIntentV1,
		records: readonly PublicationIndexRecordV2[],
		actionLabel: string,
	): Promise<string | null> {
		const singleCheck = await this.verifyLiveProfileMatchesPending(loadedProfile, pendingPublish, null, actionLabel);
		if (singleCheck !== null) {
			return singleCheck;
		}
		for (const rec of records) {
			if (
				rec.profileId !== loadedProfile.profileId
				|| rec.targetRepo !== pendingPublish.targetRepo
				|| rec.targetBranch !== pendingPublish.targetBranch
				|| rec.pendingPublish?.intentId !== pendingPublish.intentId
			) {
				return 'Sibling publication index records do not share the active profile or pending batch intent.';
			}
		}
		return null;
	}

	private async executeBatchReconcileCore(
		profile: AstroSiteProfileV1,
		token: string,
		pendingPublish: PendingPublishIntentV1,
		siblingRecords: readonly PublicationIndexRecordV2[],
	): Promise<
		| {
			readonly kind: 'resolved-success';
			readonly summary: string;
			readonly nextRecords: readonly PublicationIndexRecordV2[];
			readonly commitSha: GitCommitSha1;
			readonly commitUrl: string | null;
			readonly prNumber: number | null;
			readonly prBranch: string | null;
			readonly prUrl: string | null;
		}
		| {
			readonly kind: 'resolved-cleared';
			readonly summary: string;
			readonly advisory: string | null;
			readonly nextRecords: readonly PublicationIndexRecordV2[] | null;
		}
		| {
			readonly kind: 'unresolved';
			readonly reason: string;
			readonly historyUrl: string;
			readonly pagesFetched: number;
			readonly commitsScanned: number;
			readonly actionError: string | null;
		}
		| {
			readonly kind: 'index-corrupted';
			readonly primaryError: string;
			readonly backupError: string | null;
			readonly actionError: string;
		}
	> {
		let outcome: BatchReconcileResult;
		try {
			if (this.deps.gitProvider.reconcilePendingBatch === undefined) {
				return {
					kind: 'unresolved',
					reason: 'The active Git provider does not support batch reconciliation.',
					historyUrl: buildHistoryUrl(pendingPublish),
					pagesFetched: 0,
					commitsScanned: 0,
					actionError: 'Batch reconciliation is unavailable.',
				};
			}
			outcome = await this.deps.gitProvider.reconcilePendingBatch(profile, token, siblingRecords);
		} catch (error: unknown) {
			return {
				kind: 'unresolved',
				reason: 'Automatic batch reconciliation failed.',
				historyUrl: buildHistoryUrl(pendingPublish),
				pagesFetched: 0,
				commitsScanned: 0,
				actionError: sanitizeErrorSummary(error),
			};
		}

		if (
			outcome.status === 'committed-and-merged'
			|| outcome.status === 'pr-open'
			|| outcome.status === 'pr-merged'
			|| outcome.status === 'pr-closed-unmerged'
			|| outcome.status === 'not-found-cleared'
		) {
			const postMismatch = await this.verifyLiveProfileMatchesBatchPending(
				profile,
				pendingPublish,
				siblingRecords,
				'saving batch reconciliation results',
			);
			if (postMismatch !== null) {
				return {
					kind: 'unresolved',
					reason: postMismatch,
					historyUrl: buildHistoryUrl(pendingPublish),
					pagesFetched: 0,
					commitsScanned: 0,
					actionError: postMismatch,
				};
			}
		}

		const safePendingIntentId = isSafeHistoryIntentId(pendingPublish.intentId)
			? pendingPublish.intentId
			: null;
		const [owner = '', repo = ''] = pendingPublish.targetRepo.split('/');
		const encodedOwner = encodeURIComponent(owner);
		const encodedRepo = encodeURIComponent(repo);

		switch (outcome.status) {
			case 'committed-and-merged': {
				const nextRecords: PublicationIndexRecordV2[] = [];
				for (const rec of siblingRecords) {
					const pending = rec.pendingPublish ?? pendingPublish;
					const remotePath = pending.remotePath;
					const blobSha = outcome.verifiedNoteBlobShas[remotePath];
					if (!blobSha) {
						return {
							kind: 'unresolved',
							reason: `Reconciled commit ${outcome.commitSha.slice(0, 8)} is missing verified blob hash for "${remotePath}".`,
							historyUrl: buildHistoryUrl(pendingPublish),
							pagesFetched: 0,
							commitsScanned: 0,
							actionError: null,
						};
					}
					const isMigrating = pending.migratedFromRemotePath !== undefined
						&& pending.oldPathDisposition !== undefined;
					const oldPathDeleted = isMigrating
						&& pending.oldPathDisposition === 'delete-old'
						&& outcome.verifiedOldPathDeletedByLocalPath?.[rec.localPath] === true;
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(rec.history),
						kind: 'committed-direct',
						source: 'auto-reconcile',
						recordedAt: outcome.updatedAt,
						targetRepo: pendingPublish.targetRepo,
						targetBranch: pendingPublish.targetBranch,
						remotePath,
						commitSha: outcome.commitSha,
						blobSha,
						snapshotHash: pending.snapshotHash,
						prNumber: null,
						prBranch: null,
						intentId: safePendingIntentId,
						...(isMigrating
							? {
								migratedFromRemotePath: pending.migratedFromRemotePath,
								oldPathDisposition: pending.oldPathDisposition,
								oldPathDeleted,
							}
							: {}),
					};
					nextRecords.push(buildRecordWithoutPending(rec, {
						remotePath,
						lastMergedBlobSha: blobSha,
						lastSubmittedBlobSha: blobSha,
						lastCommitSha: outcome.commitSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: outcome.updatedAt,
						history: appendHistoryEntry(rec.history, historyEntry),
					}));
				}
				try {
					await this.deps.indexService.applyBatchPublishResult(pendingPublish.intentId, nextRecords);
				} catch (error: unknown) {
					if (error instanceof IndexCorruptedError) {
						return {
							kind: 'index-corrupted',
							primaryError: error.primaryError,
							backupError: error.backupError,
							actionError: 'Reconciled batch direct commit, but saving the local index failed.',
						};
					}
					return {
						kind: 'unresolved',
						reason: 'Reconciled batch direct commit, but saving the local index failed.',
						historyUrl: buildHistoryUrl(pendingPublish),
						pagesFetched: 0,
						commitsScanned: 0,
						actionError: sanitizeErrorSummary(error),
					};
				}
				const commitUrl = `https://github.com/${encodedOwner}/${encodedRepo}/commit/${outcome.commitSha}`;
				return {
					kind: 'resolved-success',
					summary: `Reconciled batch direct commit ${outcome.commitSha.slice(0, 8)} across ${nextRecords.length} notes.`,
					nextRecords,
					commitSha: outcome.commitSha,
					commitUrl: isSafeHttpsUrl(commitUrl, 'github.com') ? commitUrl : null,
					prNumber: null,
					prBranch: null,
					prUrl: null,
				};
			}
			case 'pr-open': {
				const nextRecords: PublicationIndexRecordV2[] = [];
				for (const rec of siblingRecords) {
					const pending = rec.pendingPublish ?? pendingPublish;
					const remotePath = pending.remotePath;
					const blobSha = outcome.verifiedNoteBlobShas[remotePath];
					if (!blobSha) {
						return {
							kind: 'unresolved',
							reason: `Reconciled PR #${outcome.prNumber} is missing verified blob hash for "${remotePath}".`,
							historyUrl: buildHistoryUrl(pendingPublish),
							pagesFetched: 0,
							commitsScanned: 0,
							actionError: null,
						};
					}
					const isMigrating = pending.migratedFromRemotePath !== undefined
						&& pending.oldPathDisposition !== undefined;
					const nextRecordRemotePath = isMigrating && pending.migratedFromRemotePath !== undefined
						? pending.migratedFromRemotePath
						: remotePath;
					const nextPendingMigration: PendingMigrationV2 | undefined = isMigrating && pending.oldPathDisposition !== undefined
						? {
							targetRemotePath: remotePath,
							oldPathDisposition: pending.oldPathDisposition,
							expectedOldRemoteBlobSha: pending.oldPathDisposition === 'delete-old'
								? (pending.expectedOldRemoteBlobSha ?? null)
								: null,
						}
						: undefined;
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(rec.history),
						kind: rec.lastPrNumber === outcome.prNumber ? 'pr-updated' : 'pr-opened',
						source: 'auto-reconcile',
						recordedAt: outcome.updatedAt,
						targetRepo: pendingPublish.targetRepo,
						targetBranch: pendingPublish.targetBranch,
						remotePath,
						commitSha: outcome.prHeadSha,
						blobSha,
						snapshotHash: pending.snapshotHash,
						prNumber: outcome.prNumber,
						prBranch: outcome.prBranch,
						intentId: safePendingIntentId,
						...(isMigrating
							? {
								migratedFromRemotePath: pending.migratedFromRemotePath,
								oldPathDisposition: pending.oldPathDisposition,
								oldPathDeleted: false,
							}
							: {}),
					};
					nextRecords.push(buildRecordWithoutPending(rec, {
						remotePath: nextRecordRemotePath,
						lastSubmittedBlobSha: blobSha,
						lastCommitSha: outcome.prHeadSha,
						lastPrNumber: outcome.prNumber,
						prBranch: outcome.prBranch,
						prHeadSha: outcome.prHeadSha,
						updatedAt: outcome.updatedAt,
						history: appendHistoryEntry(rec.history, historyEntry),
						...(nextPendingMigration !== undefined ? { pendingMigration: nextPendingMigration } : {}),
					}));
				}
				try {
					await this.deps.indexService.applyBatchPublishResult(pendingPublish.intentId, nextRecords);
				} catch (error: unknown) {
					if (error instanceof IndexCorruptedError) {
						return {
							kind: 'index-corrupted',
							primaryError: error.primaryError,
							backupError: error.backupError,
							actionError: `Reconciled batch PR #${outcome.prNumber}, but saving the local index failed.`,
						};
					}
					return {
						kind: 'unresolved',
						reason: `Reconciled batch PR #${outcome.prNumber}, but saving the local index failed.`,
						historyUrl: buildHistoryUrl(pendingPublish),
						pagesFetched: 0,
						commitsScanned: 0,
						actionError: sanitizeErrorSummary(error),
					};
				}
				const prUrl = `https://github.com/${encodedOwner}/${encodedRepo}/pull/${outcome.prNumber}`;
				return {
					kind: 'resolved-success',
					summary: `Reconciled batch pull request #${outcome.prNumber} across ${nextRecords.length} notes.`,
					nextRecords,
					commitSha: outcome.prHeadSha,
					commitUrl: null,
					prNumber: outcome.prNumber,
					prBranch: outcome.prBranch,
					prUrl: isSafeHttpsUrl(prUrl, 'github.com') ? prUrl : null,
				};
			}
			case 'pr-merged': {
				const nextRecords: PublicationIndexRecordV2[] = [];
				for (const rec of siblingRecords) {
					const pending = rec.pendingPublish ?? pendingPublish;
					const remotePath = pending.remotePath;
					const blobSha = outcome.verifiedNoteBlobShas[remotePath];
					if (!blobSha) {
						return {
							kind: 'unresolved',
							reason: `Merged PR #${outcome.prNumber} is missing verified blob hash for "${remotePath}".`,
							historyUrl: buildHistoryUrl(pendingPublish),
							pagesFetched: 0,
							commitsScanned: 0,
							actionError: null,
						};
					}
					const isMigrating = pending.migratedFromRemotePath !== undefined
						&& pending.oldPathDisposition !== undefined;
					const oldPathDeleted = isMigrating
						&& pending.oldPathDisposition === 'delete-old'
						&& outcome.verifiedOldPathDeletedByLocalPath?.[rec.localPath] === true;
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(rec.history),
						kind: 'pr-merged',
						source: 'auto-reconcile',
						recordedAt: outcome.updatedAt,
						targetRepo: pendingPublish.targetRepo,
						targetBranch: pendingPublish.targetBranch,
						remotePath,
						commitSha: outcome.commitSha,
						blobSha,
						snapshotHash: pending.snapshotHash,
						prNumber: outcome.prNumber,
						prBranch: outcome.prBranch ?? pendingPublish.prBranch,
						intentId: safePendingIntentId,
						submittedMismatch: blobSha !== pending.expectedBlobSha,
						...(isMigrating
							? {
								migratedFromRemotePath: pending.migratedFromRemotePath,
								oldPathDisposition: pending.oldPathDisposition,
								oldPathDeleted,
							}
							: {}),
					};
					nextRecords.push(buildRecordWithoutPending(rec, {
						remotePath,
						lastMergedBlobSha: blobSha,
						lastSubmittedBlobSha: blobSha,
						lastCommitSha: outcome.commitSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: outcome.updatedAt,
						history: appendHistoryEntry(rec.history, historyEntry),
					}));
				}
				try {
					await this.deps.indexService.applyBatchPublishResult(pendingPublish.intentId, nextRecords);
				} catch (error: unknown) {
					if (error instanceof IndexCorruptedError) {
						return {
							kind: 'index-corrupted',
							primaryError: error.primaryError,
							backupError: error.backupError,
							actionError: `Reconciled merged batch PR #${outcome.prNumber}, but saving the local index failed.`,
						};
					}
					return {
						kind: 'unresolved',
						reason: `Reconciled merged batch PR #${outcome.prNumber}, but saving the local index failed.`,
						historyUrl: buildHistoryUrl(pendingPublish),
						pagesFetched: 0,
						commitsScanned: 0,
						actionError: sanitizeErrorSummary(error),
					};
				}
				const prUrl = `https://github.com/${encodedOwner}/${encodedRepo}/pull/${outcome.prNumber}`;
				const commitUrl = `https://github.com/${encodedOwner}/${encodedRepo}/commit/${outcome.commitSha}`;
				return {
					kind: 'resolved-success',
					summary: `Reconciled merged batch pull request #${outcome.prNumber} across ${nextRecords.length} notes.`,
					nextRecords,
					commitSha: outcome.commitSha,
					commitUrl: isSafeHttpsUrl(commitUrl, 'github.com') ? commitUrl : null,
					prNumber: outcome.prNumber,
					prBranch: outcome.prBranch ?? pendingPublish.prBranch,
					prUrl: isSafeHttpsUrl(prUrl, 'github.com') ? prUrl : null,
				};
			}
			case 'pr-closed-unmerged': {
				const nextRecords: PublicationIndexRecordV2[] = siblingRecords.map((rec) => {
					const pending = rec.pendingPublish ?? pendingPublish;
					const remotePath = pending.remotePath;
					const isMigrating = pending.migratedFromRemotePath !== undefined
						&& pending.oldPathDisposition !== undefined;
					const retainedRemotePath = pending.migratedFromRemotePath ?? rec.remotePath;
					const shouldClearLastCommitSha = rec.lastMergedBlobSha === null
						|| rec.lastCommitSha === rec.prHeadSha
						|| (outcome.prHeadSha !== null && rec.lastCommitSha === outcome.prHeadSha)
						|| rec.prHeadSha === null;
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(rec.history),
						kind: 'pr-closed',
						source: 'auto-reconcile',
						recordedAt: outcome.updatedAt,
						targetRepo: pendingPublish.targetRepo,
						targetBranch: pendingPublish.targetBranch,
						remotePath,
						commitSha: outcome.prHeadSha,
						blobSha: null,
						snapshotHash: pending.snapshotHash,
						prNumber: outcome.prNumber,
						prBranch: outcome.prBranch ?? pendingPublish.prBranch,
						intentId: safePendingIntentId,
						...(isMigrating
							? {
								migratedFromRemotePath: pending.migratedFromRemotePath,
								oldPathDisposition: pending.oldPathDisposition,
								oldPathDeleted: false,
							}
							: {}),
					};
					return buildRecordWithoutPending(rec, {
						remotePath: retainedRemotePath,
						lastSubmittedBlobSha: rec.lastMergedBlobSha,
						lastCommitSha: shouldClearLastCommitSha ? null : rec.lastCommitSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: outcome.updatedAt,
						history: appendHistoryEntry(rec.history, historyEntry),
					});
				});
				try {
					await this.deps.indexService.applyBatchPublishResult(pendingPublish.intentId, nextRecords);
				} catch (error: unknown) {
					if (error instanceof IndexCorruptedError) {
						return {
							kind: 'index-corrupted',
							primaryError: error.primaryError,
							backupError: error.backupError,
							actionError: 'Batch PR closed without merging, but clearing pending state failed.',
						};
					}
					return {
						kind: 'unresolved',
						reason: 'Batch PR closed without merging, but clearing pending state failed.',
						historyUrl: buildHistoryUrl(pendingPublish),
						pagesFetched: 0,
						commitsScanned: 0,
						actionError: sanitizeErrorSummary(error),
					};
				}
				return {
					kind: 'resolved-cleared',
					summary: outcome.reason,
					advisory: `Batch pull request #${outcome.prNumber} was closed without merging. Pending publish locks were cleared across ${nextRecords.length} notes.`,
					nextRecords,
				};
			}
			case 'not-found-cleared': {
				if (safePendingIntentId !== null) {
					const nextRecords: PublicationIndexRecordV2[] = siblingRecords.map((rec) => {
						const pending = rec.pendingPublish ?? pendingPublish;
						const remotePath = pending.remotePath;
						const isMigrating = pending.migratedFromRemotePath !== undefined
							&& pending.oldPathDisposition !== undefined;
						const retainedRemotePath = pending.migratedFromRemotePath ?? rec.remotePath;
						const historyEntry: PublicationHistoryEntryV2 = {
							entryId: this.nextHistoryEntryId(rec.history),
							kind: 'reconciled-not-landed',
							source: 'auto-reconcile',
							recordedAt: outcome.updatedAt,
							targetRepo: pendingPublish.targetRepo,
							targetBranch: pendingPublish.targetBranch,
							remotePath,
							commitSha: null,
							blobSha: null,
							snapshotHash: pending.snapshotHash,
							prNumber: rec.lastPrNumber,
							prBranch: pendingPublish.prBranch,
							intentId: safePendingIntentId,
							...(isMigrating
								? {
									migratedFromRemotePath: pending.migratedFromRemotePath,
									oldPathDisposition: pending.oldPathDisposition,
									oldPathDeleted: false,
								}
								: {}),
						};
						return buildRecordWithoutPending(rec, {
							remotePath: retainedRemotePath,
							updatedAt: outcome.updatedAt,
							history: appendHistoryEntry(rec.history, historyEntry),
						});
					});
					try {
						await this.deps.indexService.applyBatchPublishResult(pendingPublish.intentId, nextRecords);
					} catch (error: unknown) {
						if (error instanceof IndexCorruptedError) {
							return {
								kind: 'index-corrupted',
								primaryError: error.primaryError,
								backupError: error.backupError,
								actionError: 'No matching batch commit landed, but clearing local locks failed.',
							};
						}
						return {
							kind: 'unresolved',
							reason: 'No matching batch commit landed, but clearing local locks failed.',
							historyUrl: buildHistoryUrl(pendingPublish),
							pagesFetched: 0,
							commitsScanned: 0,
							actionError: sanitizeErrorSummary(error),
						};
					}
					return {
						kind: 'resolved-cleared',
						summary: outcome.reason,
						advisory: `Batch pending publish locks were cleared safely across ${nextRecords.length} notes because no matching commit landed.`,
						nextRecords,
					};
				}
				try {
					await this.deps.indexService.clearBatchPendingPublish(
						pendingPublish.intentId,
						siblingRecords.map((rec) => ({ localPath: rec.localPath, profileId: rec.profileId })),
					);
				} catch (error: unknown) {
					return {
						kind: 'unresolved',
						reason: 'No matching batch commit landed, but clearing local locks failed.',
						historyUrl: buildHistoryUrl(pendingPublish),
						pagesFetched: 0,
						commitsScanned: 0,
						actionError: sanitizeErrorSummary(error),
					};
				}
				return {
					kind: 'resolved-cleared',
					summary: outcome.reason,
					advisory: 'Batch pending publish locks were cleared safely.',
					nextRecords: null,
				};
			}
			case 'unresolved-reconciliation-required':
				return {
					kind: 'unresolved',
					reason: outcome.reason,
					historyUrl: isSafeHttpsUrl(outcome.historyUrl, 'github.com')
						? outcome.historyUrl
						: buildHistoryUrl(pendingPublish),
					pagesFetched: outcome.pagesFetched,
					commitsScanned: outcome.commitsScanned,
					actionError: null,
				};
			case 'failed':
				return {
					kind: 'unresolved',
					reason: 'Automatic batch reconciliation failed.',
					historyUrl: buildHistoryUrl(pendingPublish),
					pagesFetched: 0,
					commitsScanned: 0,
					actionError: outcome.summary,
				};
		}
	}

	private async manualBindBatchCommitShaCore(
		profile: AstroSiteProfileV1,
		token: string,
		pendingPublish: PendingPublishIntentV1,
		siblingRecords: readonly PublicationIndexRecordV2[],
		normalizedSha: GitCommitSha1,
	): Promise<
		| {
			readonly ok: true;
			readonly nextRecords: readonly PublicationIndexRecordV2[];
			readonly summary: string;
			readonly commitSha: GitCommitSha1;
			readonly commitUrl: string | null;
			readonly prNumber: number | null;
			readonly prBranch: string | null;
			readonly prUrl: string | null;
		}
		| { readonly ok: false; readonly error: string }
	> {
		if (this.deps.gitProvider.verifyBatchCommitBySha === undefined) {
			return { ok: false, error: 'The active Git provider does not support batch commit verification.' };
		}
		const remotePaths = siblingRecords.map((rec) => rec.pendingPublish?.remotePath ?? rec.remotePath);
		const oldRemotePathEntries = siblingRecords
			.filter((rec) => rec.pendingPublish?.migratedFromRemotePath !== undefined)
			.map((rec) => ({
				localPath: rec.localPath,
				remotePath: rec.pendingPublish?.remotePath ?? rec.remotePath,
				oldRemotePath: rec.pendingPublish?.migratedFromRemotePath as PosixRelativePath,
			}));
		const pendingContext: PendingCommitVerificationContext = {
			intentId: pendingPublish.intentId,
			publishMode: pendingPublish.publishMode,
			targetRepo: pendingPublish.targetRepo,
			targetBranch: pendingPublish.targetBranch,
			prBranch: pendingPublish.prBranch,
			expectedPrNumber: null,
			baseCommitSha: pendingPublish.baseCommitSha ?? null,
			...(oldRemotePathEntries.length > 0 ? { oldRemotePathEntries } : {}),
		};
		let verification: Awaited<ReturnType<NonNullable<GitProviderPort['verifyBatchCommitBySha']>>>;
		try {
			verification = await this.deps.gitProvider.verifyBatchCommitBySha(
				profile,
				token,
				normalizedSha,
				remotePaths,
				pendingContext,
			);
		} catch (error: unknown) {
			return { ok: false, error: sanitizeErrorSummary(error) };
		}
		if (!verification.ok) {
			return { ok: false, error: verification.summary };
		}

		const safePendingIntentId = isSafeHistoryIntentId(pendingPublish.intentId)
			? pendingPublish.intentId
			: null;
		const nowIso = this.deps.clock.nowIso();
		const nextRecords: PublicationIndexRecordV2[] = [];
		let prNumber: number | null = null;
		let prBranch: string | null = null;
		let prUrl: string | null = null;
		const [owner = '', repo = ''] = pendingPublish.targetRepo.split('/');
		const encodedOwner = encodeURIComponent(owner);
		const encodedRepo = encodeURIComponent(repo);

		if (pendingPublish.publishMode === 'direct') {
			const hasDeleteOldMigration = siblingRecords.some(
				(rec) => rec.pendingPublish?.migratedFromRemotePath !== undefined && rec.pendingPublish.oldPathDisposition === 'delete-old',
			);
			if (hasDeleteOldMigration && verification.oldPathCheckAmbiguous === true) {
				return {
					ok: false,
					error: `Could not verify unambiguously whether deleted old remote file(s) are absent in commit ${verification.commitSha.slice(0, 8)}; check GitHub manually before binding.`,
				};
			}
			for (const rec of siblingRecords) {
				const pending = rec.pendingPublish ?? pendingPublish;
				const remotePath = pending.remotePath;
				const blobSha = verification.verifiedNoteBlobShas[remotePath];
				if (!blobSha) {
					return { ok: false, error: `Commit ${normalizedSha.slice(0, 8)} is missing verified blob SHA for "${remotePath}".` };
				}
				const isMigrating = pending.migratedFromRemotePath !== undefined
					&& pending.oldPathDisposition !== undefined;
				const oldPathDeleted = isMigrating
					&& pending.oldPathDisposition === 'delete-old'
					&& verification.verifiedOldPathDeletedByLocalPath?.[rec.localPath] === true;
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(rec.history),
					kind: 'committed-direct',
					source: 'manual-bind',
					recordedAt: nowIso,
					targetRepo: pendingPublish.targetRepo,
					targetBranch: pendingPublish.targetBranch,
					remotePath,
					commitSha: verification.commitSha,
					blobSha,
					snapshotHash: pending.snapshotHash,
					prNumber: null,
					prBranch: null,
					intentId: safePendingIntentId,
					...(isMigrating
						? {
							migratedFromRemotePath: pending.migratedFromRemotePath,
							oldPathDisposition: pending.oldPathDisposition,
							oldPathDeleted,
						}
						: {}),
				};
				nextRecords.push(buildRecordWithoutPending(rec, {
					remotePath,
					lastMergedBlobSha: blobSha,
					lastSubmittedBlobSha: blobSha,
					lastCommitSha: verification.commitSha,
					lastPrNumber: null,
					prBranch: null,
					prHeadSha: null,
					updatedAt: nowIso,
					history: appendHistoryEntry(rec.history, historyEntry),
				}));
			}
		} else {
			const pr = verification.associatedPr;
			if (!pr) {
				return { ok: false, error: 'Pull request verification metadata is missing; cannot bind batch commit SHA.' };
			}
			prNumber = pr.prNumber;
			prBranch = pr.headRef;
			const candidatePrUrl = `https://github.com/${encodedOwner}/${encodedRepo}/pull/${pr.prNumber}`;
			prUrl = isSafeHttpsUrl(candidatePrUrl, 'github.com') ? candidatePrUrl : null;
			if (pr.merged && pr.mergeCommitSha !== null && pr.mergedNoteBlobShas !== null) {
				const hasDeleteOldMigration = siblingRecords.some(
					(rec) => rec.pendingPublish?.migratedFromRemotePath !== undefined && rec.pendingPublish.oldPathDisposition === 'delete-old',
				);
				if (hasDeleteOldMigration && verification.oldPathCheckAmbiguous === true) {
					return {
						ok: false,
						error: `Could not verify unambiguously whether deleted old remote file(s) are absent in merged PR #${pr.prNumber}; check GitHub manually before binding.`,
					};
				}
				for (const rec of siblingRecords) {
					const pending = rec.pendingPublish ?? pendingPublish;
					const remotePath = pending.remotePath;
					const blobSha = pr.mergedNoteBlobShas[remotePath];
					if (!blobSha) {
						return { ok: false, error: `Merged PR #${pr.prNumber} is missing verified blob SHA for "${remotePath}".` };
					}
					const isMigrating = pending.migratedFromRemotePath !== undefined
						&& pending.oldPathDisposition !== undefined;
					const oldPathDeleted = isMigrating
						&& pending.oldPathDisposition === 'delete-old'
						&& verification.verifiedOldPathDeletedByLocalPath?.[rec.localPath] === true;
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(rec.history),
						kind: 'pr-merged',
						source: 'manual-bind',
						recordedAt: nowIso,
						targetRepo: pendingPublish.targetRepo,
						targetBranch: pendingPublish.targetBranch,
						remotePath,
						commitSha: pr.mergeCommitSha,
						blobSha,
						snapshotHash: pending.snapshotHash,
						prNumber: pr.prNumber,
						prBranch: pr.headRef,
						intentId: safePendingIntentId,
						submittedMismatch: blobSha !== pending.expectedBlobSha,
						...(isMigrating
							? {
								migratedFromRemotePath: pending.migratedFromRemotePath,
								oldPathDisposition: pending.oldPathDisposition,
								oldPathDeleted,
							}
							: {}),
					};
					nextRecords.push(buildRecordWithoutPending(rec, {
						remotePath,
						lastMergedBlobSha: blobSha,
						lastSubmittedBlobSha: blobSha,
						lastCommitSha: pr.mergeCommitSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: nowIso,
						history: appendHistoryEntry(rec.history, historyEntry),
					}));
				}
			} else if (pr.state === 'open') {
				for (const rec of siblingRecords) {
					const pending = rec.pendingPublish ?? pendingPublish;
					const remotePath = pending.remotePath;
					const blobSha = verification.verifiedNoteBlobShas[remotePath];
					if (!blobSha) {
						return { ok: false, error: `Open PR #${pr.prNumber} is missing verified blob SHA for "${remotePath}".` };
					}
					const isMigrating = pending.migratedFromRemotePath !== undefined
						&& pending.oldPathDisposition !== undefined;
					const nextRecordRemotePath = isMigrating && pending.migratedFromRemotePath !== undefined
						? pending.migratedFromRemotePath
						: remotePath;
					const nextPendingMigration: PendingMigrationV2 | undefined = isMigrating && pending.oldPathDisposition !== undefined
						? {
							targetRemotePath: remotePath,
							oldPathDisposition: pending.oldPathDisposition,
							expectedOldRemoteBlobSha: pending.oldPathDisposition === 'delete-old'
								? (pending.expectedOldRemoteBlobSha ?? null)
								: null,
						}
						: undefined;
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(rec.history),
						kind: rec.lastPrNumber === pr.prNumber ? 'pr-updated' : 'pr-opened',
						source: 'manual-bind',
						recordedAt: nowIso,
						targetRepo: pendingPublish.targetRepo,
						targetBranch: pendingPublish.targetBranch,
						remotePath,
						commitSha: verification.commitSha,
						blobSha,
						snapshotHash: pending.snapshotHash,
						prNumber: pr.prNumber,
						prBranch: pr.headRef,
						intentId: safePendingIntentId,
						...(isMigrating
							? {
								migratedFromRemotePath: pending.migratedFromRemotePath,
								oldPathDisposition: pending.oldPathDisposition,
								oldPathDeleted: false,
							}
							: {}),
					};
					nextRecords.push(buildRecordWithoutPending(rec, {
						remotePath: nextRecordRemotePath,
						lastSubmittedBlobSha: blobSha,
						lastCommitSha: verification.commitSha,
						lastPrNumber: pr.prNumber,
						prBranch: pr.headRef,
						prHeadSha: verification.commitSha,
						updatedAt: nowIso,
						history: appendHistoryEntry(rec.history, historyEntry),
						...(nextPendingMigration !== undefined ? { pendingMigration: nextPendingMigration } : {}),
					}));
				}
			} else {
				return { ok: false, error: `Associated pull request #${pr.prNumber} is neither open nor merged.` };
			}
		}

		const postMismatch = await this.verifyLiveProfileMatchesBatchPending(profile, pendingPublish, siblingRecords, 'binding a batch commit SHA');
		if (postMismatch !== null) {
			return { ok: false, error: postMismatch };
		}
		try {
			await this.deps.indexService.applyBatchPublishResult(pendingPublish.intentId, nextRecords);
		} catch (error: unknown) {
			return { ok: false, error: sanitizeErrorSummary(error) };
		}
		return {
			ok: true,
			nextRecords,
			summary: `Verified batch commit ${verification.commitSha.slice(0, 8)} across ${nextRecords.length} notes.`,
			commitSha: verification.commitSha,
			commitUrl: verification.commitUrl,
			prNumber,
			prBranch,
			prUrl,
		};
	}

	private async manualConfirmBatchNotLandedCore(
		profile: AstroSiteProfileV1,
		pendingPublish: PendingPublishIntentV1,
		siblingRecords: readonly PublicationIndexRecordV2[],
	): Promise<{ readonly ok: true; readonly nextRecords: readonly PublicationIndexRecordV2[] | null } | { readonly ok: false; readonly error: string }> {
		const mismatch = await this.verifyLiveProfileMatchesBatchPending(profile, pendingPublish, siblingRecords, 'clearing batch pending state');
		if (mismatch !== null) {
			return { ok: false, error: mismatch };
		}
		const safePendingIntentId = isSafeHistoryIntentId(pendingPublish.intentId)
			? pendingPublish.intentId
			: null;
		try {
			if (safePendingIntentId !== null) {
				const nowIso = this.deps.clock.nowIso();
				const nextRecords: PublicationIndexRecordV2[] = siblingRecords.map((rec) => {
					const pending = rec.pendingPublish ?? pendingPublish;
					const isMigrating = pending.migratedFromRemotePath !== undefined
						&& pending.oldPathDisposition !== undefined;
					const retainedRemotePath = pending.migratedFromRemotePath ?? rec.remotePath;
					const historyEntry: PublicationHistoryEntryV2 = {
						entryId: this.nextHistoryEntryId(rec.history),
						kind: 'reconciled-not-landed',
						source: 'manual-not-landed',
						recordedAt: nowIso,
						targetRepo: rec.targetRepo,
						targetBranch: rec.targetBranch,
						remotePath: pending.remotePath,
						commitSha: null,
						blobSha: null,
						snapshotHash: pending.snapshotHash,
						prNumber: rec.lastPrNumber,
						prBranch: rec.prBranch,
						intentId: safePendingIntentId,
						...(isMigrating
							? {
								migratedFromRemotePath: pending.migratedFromRemotePath,
								oldPathDisposition: pending.oldPathDisposition,
								oldPathDeleted: false,
							}
							: {}),
					};
					return buildRecordWithoutPending(rec, {
						remotePath: retainedRemotePath,
						updatedAt: nowIso,
						history: appendHistoryEntry(rec.history, historyEntry),
					});
				});
				await this.deps.indexService.applyBatchPublishResult(pendingPublish.intentId, nextRecords);
				return { ok: true, nextRecords };
			}
			await this.deps.indexService.clearBatchPendingPublish(
				pendingPublish.intentId,
				siblingRecords.map((rec) => ({ localPath: rec.localPath, profileId: rec.profileId })),
			);
			return { ok: true, nextRecords: null };
		} catch (error: unknown) {
			return { ok: false, error: sanitizeErrorSummary(error) };
		}
	}

	private async refreshActiveSingleNoteQuietly(): Promise<void> {
		if (
			this.state.kind !== 'preparing'
			&& this.state.kind !== 'confirming'
			&& this.state.kind !== 'publishing'
			&& this.state.kind !== 'reconciling'
		) {
			try {
				await this.selectNoteInternal(this.state.context.activeSourcePath, { forceRefresh: true });
			} catch {
				// Best-effort refresh after batch completion; batch state already reflects persisted truth.
			}
		}
	}

	private emit(nextState: WorkflowViewState): WorkflowViewState {
		const prevKind = this.state.kind;
		this.state = nextState;

		const nextFingerprint = computeObservationFingerprint(nextState);
		const enteredLockedState = !isObservationLockedState(prevKind) && isObservationLockedState(nextState.kind);
		const sourceChangedToggled = nextState.context.sourceChangedFromBaseline !== this.lastSourceChangedFlag;
		const fingerprintChanged = nextFingerprint !== this.lastObservationFingerprint;

		if (fingerprintChanged || enteredLockedState) {
			this.targetVersion += 1;
			this.lastObservationFingerprint = nextFingerprint;
		}
		this.lastSourceChangedFlag = nextState.context.sourceChangedFromBaseline;

		for (const listener of this.listeners) {
			listener(nextState);
		}
		if (fingerprintChanged || enteredLockedState || sourceChangedToggled) {
			this.emitObservation();
		}
		return nextState;
	}
}

function buildRecordWithoutPending(
	base: PublicationIndexRecordV2,
	updates: {
		readonly remotePath: PosixRelativePath;
		readonly lastMergedBlobSha?: GitBlobSha1 | null;
		readonly lastSubmittedBlobSha?: GitBlobSha1 | null;
		readonly lastCommitSha?: GitCommitSha1 | null;
		readonly lastPrNumber?: number | null;
		readonly prBranch?: string | null;
		readonly prHeadSha?: GitCommitSha1 | null;
		readonly updatedAt: PublicationIndexRecordV2['updatedAt'];
		readonly lastVerifiedLive?: VerifiedLiveEvidenceV2 | null;
		readonly history?: readonly PublicationHistoryEntryV2[];
		readonly pendingMigration?: PendingMigrationV2;
	},
): PublicationIndexRecordV2 {
	return {
		localPath: base.localPath,
		profileId: base.profileId,
		targetRepo: base.targetRepo,
		targetBranch: base.targetBranch,
		remotePath: updates.remotePath,
		lastMergedBlobSha: updates.lastMergedBlobSha !== undefined ? updates.lastMergedBlobSha : base.lastMergedBlobSha,
		lastSubmittedBlobSha: updates.lastSubmittedBlobSha !== undefined
			? updates.lastSubmittedBlobSha
			: base.lastSubmittedBlobSha,
		lastCommitSha: updates.lastCommitSha !== undefined ? updates.lastCommitSha : base.lastCommitSha,
		lastPrNumber: updates.lastPrNumber !== undefined ? updates.lastPrNumber : base.lastPrNumber,
		prBranch: updates.prBranch !== undefined ? updates.prBranch : base.prBranch,
		prHeadSha: updates.prHeadSha !== undefined ? updates.prHeadSha : base.prHeadSha,
		updatedAt: updates.updatedAt,
		...(Object.prototype.hasOwnProperty.call(base, 'optionalAnchorId')
			? { optionalAnchorId: base.optionalAnchorId }
			: {}),
		lastVerifiedLive: updates.lastVerifiedLive !== undefined ? updates.lastVerifiedLive : base.lastVerifiedLive,
		history: updates.history !== undefined ? updates.history : base.history,
		...(updates.pendingMigration !== undefined ? { pendingMigration: updates.pendingMigration } : {}),
	};
}

function withUpdatedRecord(
	context: WorkflowContextSummary,
	record: PublicationIndexRecordV2 | null,
): WorkflowContextSummary {
	return {
		...context,
		existingRecord: record,
	};
}
