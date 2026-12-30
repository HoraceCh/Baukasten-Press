import {
	isGitBlobSha1,
	type ContentSha256,
	type GitBlobSha1,
	type GitCommitSha1,
	type IsoUtcTimestamp,
	type PosixRelativePath,
} from '../domain/v422-types';
import type {
	OutboundPrivacyFlag,
	RepositoryVisibility,
} from './pre-publish-safety';
import type {
	OldPathDisposition,
	PendingPublishIntentV1,
	PublicationIndexRecordV2,
} from './publication-index';
import type { AstroSiteProfileV1 } from './site-profile';

export type AssetTransformKind =
	| 'lossless-strip'
	| 'oriented-srgb-reencode';

export interface GitPublishAssetEntry {
	readonly sourceVaultPath: PosixRelativePath;
	readonly targetRepoPath: PosixRelativePath;
	readonly outputBytes: Uint8Array;
	readonly outputSha256: ContentSha256;
	readonly gitBlobSha1: GitBlobSha1;
	readonly transformKind: AssetTransformKind;
	readonly iccRetained: boolean;
}

export type ProcessedAssetOutput = GitPublishAssetEntry;

export interface RemoteMigrationOldFileStatus {
	readonly oldRemotePath: PosixRelativePath;
	readonly status:
		| 'present-clean'
		| 'present-drifted'
		| 'missing'
		| 'non-regular'
		| 'outside-content-dir'
		| 'untracked-baseline';
	readonly remoteBlobSha: GitBlobSha1 | null;
	readonly expectedBaselineBlobSha: GitBlobSha1 | null;
	readonly mode: string | null;
}

export interface RemotePathDeletionEntry {
	readonly newRemotePath: PosixRelativePath;
	readonly oldRemotePath: PosixRelativePath;
	readonly expectedOldRemoteBlobSha: GitBlobSha1;
}

export interface RemoteMigrationPayloadInfo {
	readonly oldRemotePath: PosixRelativePath;
	readonly newRemotePath: PosixRelativePath;
	readonly oldPathDisposition: OldPathDisposition;
	readonly expectedOldRemoteBlobSha: GitBlobSha1 | null;
}

export type RecoveredBaselineCleanup =
	| {
		readonly kind: 'pr-merged';
		readonly prNumber: number;
		readonly prBranch: string | null;
		readonly prHeadSha: GitCommitSha1 | null;
		readonly mergedCommitSha: GitCommitSha1;
		readonly promotedMergedBlobSha: GitBlobSha1;
		readonly submittedMismatch: boolean;
		readonly postMergeDrift: boolean;
		readonly advisoryMessage: string;
		readonly updatedRecord: PublicationIndexRecordV2;
		readonly verifiedOldPathDeleted?: boolean;
		readonly oldPathCheckAmbiguous?: boolean;
	}
	| {
		readonly kind: 'pr-closed';
		readonly prNumber: number;
		readonly prBranch: string | null;
		readonly prHeadSha: GitCommitSha1 | null;
		readonly advisoryMessage: string;
		readonly updatedRecord: PublicationIndexRecordV2;
	};

export interface OpenPullRequestRef {
	readonly prNumber: number;
	readonly prBranch: string;
	readonly prHeadSha: GitCommitSha1;
}

export type RemoteSyncStatus =
	| {
		readonly kind: 'empty-repository';
		readonly targetBranch: string;
		readonly repositoryVisibility?: RepositoryVisibility;
		readonly repositoryVisibilityReason?: string;
		readonly recoveredBaseline?: RecoveredBaselineCleanup;
	}
	| {
		readonly kind: 'ready-direct';
		readonly baseCommitSha: GitCommitSha1;
		readonly baseTreeSha?: string;
		readonly remoteBlobSha: GitBlobSha1 | null;
		readonly remoteContent: string | null;
		readonly targetAdvancementNotice?: boolean;
		readonly remoteTreeBlobs?: Readonly<Record<string, GitBlobSha1>>;
		readonly openPrAdvisory?: string;
		readonly repositoryVisibility?: RepositoryVisibility;
		readonly repositoryVisibilityReason?: string;
		readonly recoveredBaseline?: RecoveredBaselineCleanup;
		readonly migration?: RemoteMigrationOldFileStatus;
	}
	| {
		readonly kind: 'ready-pr';
		readonly baseCommitSha: GitCommitSha1;
		readonly baseTreeSha?: string;
		readonly remoteBlobSha: GitBlobSha1 | null;
		readonly remoteContent: string | null;
		readonly currentPrBlobSha?: GitBlobSha1 | null;
		readonly targetAdvancementNotice?: boolean;
		readonly remoteTreeBlobs?: Readonly<Record<string, GitBlobSha1>>;
		readonly existingOpenPr: OpenPullRequestRef | null;
		readonly repositoryVisibility?: RepositoryVisibility;
		readonly repositoryVisibilityReason?: string;
		readonly recoveredBaseline?: RecoveredBaselineCleanup;
		readonly migration?: RemoteMigrationOldFileStatus;
	}
	| {
		readonly kind: 'conflict';
		readonly baseCommitSha: GitCommitSha1;
		readonly remoteBlobSha: GitBlobSha1 | null;
		readonly remoteContent: string | null;
		readonly expectedBaselineBlobSha: GitBlobSha1 | null;
		readonly conflictReason?: string;
		readonly repositoryVisibility?: RepositoryVisibility;
		readonly repositoryVisibilityReason?: string;
		readonly recoveredBaseline?: RecoveredBaselineCleanup;
		readonly migration?: RemoteMigrationOldFileStatus;
	}
	| {
		readonly kind: 'reconciliation-required';
		readonly pendingIntent: PendingPublishIntentV1;
		readonly reason: string;
		readonly remoteHeadCommitSha: GitCommitSha1 | null;
		readonly remoteBlobSha: GitBlobSha1 | null;
		readonly openPrNumber: number | null;
	};

export type PublishProgressPhase =
	| 'validating'
	| 'verifying-base-tree'
	| 'uploading-note'
	| 'transferring-assets'
	| 'creating-tree'
	| 'creating-commit'
	| 'updating-ref'
	| 'verifying-pr-head'
	| 'creating-pr';

export interface PublishProgressEvent {
	readonly intentId: string;
	readonly phase: PublishProgressPhase;
	readonly totalAssets: number;
	readonly processedAssets: number;
	readonly uploadedAssets: number;
	readonly reusedAssets: number;
	readonly currentAssetPath?: PosixRelativePath;
	readonly currentAssetAction?: 'upload' | 'reuse';
	readonly currentAssetIndex?: number;
}

export interface AssetTransferSummary {
	readonly totalAssets: number;
	readonly uploadedAssets: number;
	readonly reusedAssets: number;
}

export interface GitHubPublishPayload {
	readonly profile: AstroSiteProfileV1;
	readonly localVaultPath: PosixRelativePath;
	readonly remotePath: PosixRelativePath;
	readonly markdownContent: string;
	readonly markdownSha256: ContentSha256;
	readonly markdownBlobSha1: GitBlobSha1;
	readonly assets: readonly GitPublishAssetEntry[];
	readonly reusableRemoteAssetBlobs?: Readonly<Record<string, GitBlobSha1>>;
	readonly baseCommitSha: GitCommitSha1 | null;
	readonly baseTreeSha?: string | null;
	readonly expectedRemoteBlobSha: GitBlobSha1 | null;
	readonly forceOverwriteConflict: boolean;
	readonly commitMessage: string;
	readonly prTitle?: string;
	readonly prBody?: string;
	readonly existingPrBranch?: string | null;
	readonly existingPrNumber?: number | null;
	readonly intentId: string;
	readonly snapshotHash: ContentSha256;
	readonly confirmationSessionId: string;
	readonly repositoryVisibility?: RepositoryVisibility;
	readonly safetyReviewHash?: ContentSha256;
	readonly acknowledgedSafetyFindingIds?: readonly string[];
	readonly extraFrontmatterFlags?: readonly OutboundPrivacyFlag[];
	readonly migration?: RemoteMigrationPayloadInfo;
	readonly deletePaths?: readonly RemotePathDeletionEntry[];
}

export type GitProviderErrorCode =
	| 'invalid-token'
	| 'forbidden-scope'
	| 'unauthorized'
	| 'forbidden'
	| 'not-found'
	| 'rate-limited'
	| 'network-error'
	| 'validation-error'
	| 'api-error';

export type PublishExecutionResult =
	| {
		readonly status: 'succeeded-direct';
		readonly commitSha: GitCommitSha1;
		readonly publishedBlobSha: GitBlobSha1;
		readonly commitUrl: string | null;
		readonly updatedAt: IsoUtcTimestamp;
		readonly assetTransfer?: AssetTransferSummary;
	}
	| {
		readonly status: 'succeeded-pr';
		readonly commitSha: GitCommitSha1;
		readonly publishedBlobSha: GitBlobSha1;
		readonly prNumber: number;
		readonly prBranch: string;
		readonly prHeadSha: GitCommitSha1;
		readonly prUrl: string | null;
		readonly updatedAt: IsoUtcTimestamp;
		readonly assetTransfer?: AssetTransferSummary;
	}
	| {
		readonly status: 'reconciliation-required';
		readonly reason: string;
		readonly partialCommitSha: GitCommitSha1 | null;
		readonly prNumber: number | null;
		readonly prBranch: string | null;
		readonly prHeadSha: GitCommitSha1 | null;
	}
	| {
		readonly status: 'conflict';
		readonly reason: string;
		readonly remoteCommitSha: GitCommitSha1;
		readonly remoteBlobSha: GitBlobSha1;
	}
	| {
		readonly status: 'failed';
		readonly code: GitProviderErrorCode;
		readonly summary: string;
		readonly retryable: boolean;
		readonly httpStatus?: number;
	};

export type ManualReconcileOutcome =
	| {
		readonly status: 'committed-and-merged';
		readonly commitSha: GitCommitSha1;
		readonly blobSha: GitBlobSha1;
		readonly updatedAt: IsoUtcTimestamp;
		readonly verifiedOldPathDeleted?: boolean;
		readonly oldPathCheckAmbiguous?: boolean;
	}
	| {
		readonly status: 'pr-open';
		readonly prNumber: number;
		readonly prBranch: string;
		readonly prHeadSha: GitCommitSha1;
		readonly blobSha: GitBlobSha1;
		readonly updatedAt: IsoUtcTimestamp;
	}
	| {
		readonly status: 'pr-merged';
		readonly prNumber: number;
		readonly prBranch?: string | null;
		readonly prHeadSha?: GitCommitSha1 | null;
		readonly commitSha: GitCommitSha1;
		readonly blobSha: GitBlobSha1;
		readonly updatedAt: IsoUtcTimestamp;
		readonly verifiedOldPathDeleted?: boolean;
		readonly oldPathCheckAmbiguous?: boolean;
	}
	| {
		readonly status: 'pr-closed-unmerged';
		readonly prNumber: number;
		readonly prBranch: string | null;
		readonly prHeadSha: GitCommitSha1 | null;
		readonly reason: string;
		readonly updatedAt: IsoUtcTimestamp;
	}
	| {
		readonly status: 'not-found-cleared';
		readonly reason: string;
		readonly updatedAt: IsoUtcTimestamp;
	}
	| {
		readonly status: 'unresolved-reconciliation-required';
		readonly reason: string;
		readonly historyUrl: string;
		readonly pagesFetched: number;
		readonly commitsScanned: number;
		readonly updatedAt: IsoUtcTimestamp;
	}
	| {
		readonly status: 'failed';
		readonly summary: string;
		readonly retryable: boolean;
	};

export interface VerifiedCommitPullRequest {
	readonly prNumber: number;
	readonly state: 'open' | 'closed';
	readonly merged: boolean;
	readonly headRef: string;
	readonly headSha: GitCommitSha1;
	readonly baseRef: string;
	readonly mergeCommitSha: GitCommitSha1 | null;
	readonly mergedBlobSha: GitBlobSha1 | null;
}

export interface PendingCommitVerificationContext {
	readonly intentId: string;
	readonly publishMode: 'direct' | 'pr';
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly prBranch: string | null;
	readonly expectedPrNumber: number | null;
	readonly baseCommitSha: GitCommitSha1 | null;
	readonly migratedFromRemotePath?: PosixRelativePath;
	readonly oldRemotePathEntries?: readonly {
		readonly localPath: PosixRelativePath;
		readonly remotePath: PosixRelativePath;
		readonly oldRemotePath: PosixRelativePath;
	}[];
}

export type CommitVerificationResult =
	| {
		readonly ok: true;
		readonly commitSha: GitCommitSha1;
		readonly blobSha: GitBlobSha1 | null;
		readonly commitUrl: string | null;
		readonly associatedPr?: VerifiedCommitPullRequest | null;
		readonly verifiedOldPathDeleted?: boolean;
		readonly oldPathCheckAmbiguous?: boolean;
	}
	| {
		readonly ok: false;
		readonly code: GitProviderErrorCode;
		readonly summary: string;
	};

export type RepositoryAccessCheckResult =
	| {
		readonly ok: true;
		readonly owner: string;
		readonly repo: string;
		readonly defaultBranch: string;
		readonly targetBranchExists: boolean;
		readonly canPush: boolean;
		readonly oauthScopes: readonly string[];
		readonly isFineGrainedToken: boolean;
		readonly repositoryVisibility?: RepositoryVisibility;
	}
	| {
		readonly ok: false;
		readonly code: GitProviderErrorCode;
		readonly summary: string;
		readonly forbiddenScopes?: readonly string[];
	};

export interface RemoteTreeAssetCollision {
	readonly sourceVaultPath: PosixRelativePath;
	readonly targetRepoPath: PosixRelativePath;
	readonly expectedBlobSha: GitBlobSha1;
	readonly remoteBlobSha: GitBlobSha1;
}

export interface RemoteTreeMatchResult {
	readonly isNoOp: boolean;
	readonly noteMatches: boolean;
	readonly assetCollisions: readonly RemoteTreeAssetCollision[];
	readonly missingOrChangedAssetPaths: readonly PosixRelativePath[];
	readonly matchedAssetPaths: readonly PosixRelativePath[];
}

export function evaluateRemoteTreeMatch(
	syncStatus: RemoteSyncStatus,
	markdownBlobSha1: GitBlobSha1,
	assets: readonly GitPublishAssetEntry[],
): RemoteTreeMatchResult {
	if (syncStatus.kind !== 'ready-direct' && syncStatus.kind !== 'ready-pr') {
		return {
			isNoOp: false,
			noteMatches: false,
			assetCollisions: [],
			missingOrChangedAssetPaths: assets.map((asset) => asset.targetRepoPath),
			matchedAssetPaths: [],
		};
	}

	const noteMatches = syncStatus.remoteBlobSha === markdownBlobSha1;
	const remoteTree = syncStatus.remoteTreeBlobs ?? {};
	const assetCollisions: RemoteTreeAssetCollision[] = [];
	const missingOrChangedAssetPaths: PosixRelativePath[] = [];
	const matchedAssetPaths: PosixRelativePath[] = [];

	for (const asset of assets) {
		const remoteSha = Object.prototype.hasOwnProperty.call(remoteTree, asset.targetRepoPath)
			? remoteTree[asset.targetRepoPath]
			: undefined;
		if (remoteSha === undefined) {
			missingOrChangedAssetPaths.push(asset.targetRepoPath);
			continue;
		}
		if (remoteSha === asset.gitBlobSha1) {
			matchedAssetPaths.push(asset.targetRepoPath);
			continue;
		}
		assetCollisions.push({
			sourceVaultPath: asset.sourceVaultPath,
			targetRepoPath: asset.targetRepoPath,
			expectedBlobSha: asset.gitBlobSha1,
			remoteBlobSha: remoteSha,
		});
	}

	return {
		isNoOp: noteMatches && assetCollisions.length === 0 && missingOrChangedAssetPaths.length === 0,
		noteMatches,
		assetCollisions,
		missingOrChangedAssetPaths,
		matchedAssetPaths,
	};
}

const UNSAFE_REUSE_MAP_KEYS: ReadonlySet<string> = new Set([
	'__proto__',
	'constructor',
	'prototype',
]);

export function deriveReusableRemoteAssetBlobs(
	syncStatus: RemoteSyncStatus,
	assets: readonly GitPublishAssetEntry[],
): Readonly<Record<string, GitBlobSha1>> {
	const reusable = Object.create(null) as Record<string, GitBlobSha1>;
	if (syncStatus.kind !== 'ready-direct' && syncStatus.kind !== 'ready-pr') {
		return reusable;
	}
	const remoteTree = syncStatus.remoteTreeBlobs;
	if (!remoteTree) {
		return reusable;
	}
	for (const asset of assets) {
		if (UNSAFE_REUSE_MAP_KEYS.has(asset.targetRepoPath)) {
			continue;
		}
		const remoteSha = Object.prototype.hasOwnProperty.call(remoteTree, asset.targetRepoPath)
			? remoteTree[asset.targetRepoPath]
			: undefined;
		if (remoteSha !== undefined && isGitBlobSha1(remoteSha) && remoteSha === asset.gitBlobSha1) {
			reusable[asset.targetRepoPath] = remoteSha;
		}
	}
	return reusable;
}

export type RemoteSyncCheckResult = RemoteSyncStatus;
export type RemoteTreeMatchSummary = RemoteTreeMatchResult;

export interface BatchNoteSyncInput {
	readonly localPath: PosixRelativePath;
	readonly targetNotePath: PosixRelativePath;
	readonly existingRecord: PublicationIndexRecordV2 | null;
	readonly expectedNoteBlobSha: GitBlobSha1;
	readonly oldRemotePath?: PosixRelativePath | null;
}

export interface BatchRemoteSyncNoteResult {
	readonly localPath: PosixRelativePath;
	readonly remoteSync: RemoteSyncCheckResult;
	readonly treeMatch: RemoteTreeMatchSummary;
	readonly openPrAdvisory: boolean;
	readonly blockedByOpenPr: boolean;
	readonly migration?: RemoteMigrationOldFileStatus;
}

export interface BatchRemoteSyncResult {
	readonly baseCommitSha: GitCommitSha1 | null;
	readonly baseTreeSha: GitCommitSha1 | null;
	readonly isEmptyRepository: boolean;
	readonly remoteTreeTruncated: boolean;
	readonly remoteTreeBlobs: ReadonlyMap<PosixRelativePath, GitBlobSha1>;
	readonly repositoryVisibility?: RepositoryVisibility;
	readonly repositoryVisibilityReason?: string;
	readonly notes: readonly BatchRemoteSyncNoteResult[];
}

export interface BatchNotePublishEntry {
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
}

export interface BatchAssetTransferSummary {
	readonly totalAssetPaths: number;
	readonly uploadedBlobs: number;
	readonly reusedRemoteBlobs: number;
	readonly deduplicatedWithinBatch: number;
}

export interface BatchPublishProgressEvent {
	readonly phase:
		| 'checking-base'
		| 'uploading-note'
		| 'uploading-asset'
		| 'reusing-asset'
		| 'creating-tree'
		| 'creating-commit'
		| 'updating-ref'
		| 'creating-pr';
	readonly currentIndex: number;
	readonly totalCount: number;
	readonly label: string;
}

export interface GitHubBatchPublishPayload {
	readonly profile: AstroSiteProfileV1;
	readonly notes: readonly BatchNotePublishEntry[];
	readonly assets: readonly GitPublishAssetEntry[];
	readonly reusableRemoteAssetBlobs?: Readonly<Record<string, GitBlobSha1>>;
	readonly baseCommitSha: GitCommitSha1 | null;
	readonly baseTreeSha?: GitCommitSha1 | null;
	readonly commitMessage: string;
	readonly prTitle?: string;
	readonly prBody?: string;
	readonly intentId: string;
	readonly batchSnapshotHash: ContentSha256;
	readonly confirmationSessionId: string;
	readonly repositoryVisibility?: RepositoryVisibility;
	readonly safetyReviewHash?: ContentSha256;
	readonly acknowledgedSafetyFindingIds?: readonly string[];
	readonly migration?: RemoteMigrationPayloadInfo;
	readonly deletePaths?: readonly RemotePathDeletionEntry[];
}

export type BatchPublishExecutionResult =
	| {
		readonly kind: 'succeeded-direct';
		readonly commitSha: GitCommitSha1;
		readonly commitUrl: string | null;
		readonly publishedNoteBlobShas: Readonly<Record<string, GitBlobSha1>>;
		readonly assetTransfer: BatchAssetTransferSummary;
	}
	| {
		readonly kind: 'succeeded-pr';
		readonly commitSha: GitCommitSha1;
		readonly commitUrl: string | null;
		readonly prNumber: number;
		readonly prUrl: string | null;
		readonly prBranch: string;
		readonly publishedNoteBlobShas: Readonly<Record<string, GitBlobSha1>>;
		readonly assetTransfer: BatchAssetTransferSummary;
	}
	| {
		readonly kind: 'reconciliation-required';
		readonly reason: string;
		readonly historyUrl: string;
		readonly prBranch?: string;
		readonly prNumber?: number;
		readonly prUrl?: string;
	}
	| {
		readonly kind: 'conflict';
		readonly reason: string;
	}
	| {
		readonly kind: 'failed';
		readonly reason: string;
		readonly category: GitProviderErrorCode;
	};

export type BatchReconcileResult =
	| {
		readonly status: 'committed-and-merged';
		readonly commitSha: GitCommitSha1;
		readonly verifiedNoteBlobShas: Readonly<Record<string, GitBlobSha1>>;
		readonly updatedAt: IsoUtcTimestamp;
		readonly verifiedOldPathDeletedByLocalPath?: Readonly<Record<string, boolean>>;
		readonly oldPathCheckAmbiguous?: boolean;
	}
	| {
		readonly status: 'pr-open';
		readonly prNumber: number;
		readonly prBranch: string;
		readonly prHeadSha: GitCommitSha1;
		readonly verifiedNoteBlobShas: Readonly<Record<string, GitBlobSha1>>;
		readonly updatedAt: IsoUtcTimestamp;
	}
	| {
		readonly status: 'pr-merged';
		readonly prNumber: number;
		readonly prBranch?: string | null;
		readonly prHeadSha?: GitCommitSha1 | null;
		readonly commitSha: GitCommitSha1;
		readonly verifiedNoteBlobShas: Readonly<Record<string, GitBlobSha1>>;
		readonly updatedAt: IsoUtcTimestamp;
		readonly verifiedOldPathDeletedByLocalPath?: Readonly<Record<string, boolean>>;
		readonly oldPathCheckAmbiguous?: boolean;
	}
	| {
		readonly status: 'pr-closed-unmerged';
		readonly prNumber: number;
		readonly prBranch: string | null;
		readonly prHeadSha: GitCommitSha1 | null;
		readonly reason: string;
		readonly updatedAt: IsoUtcTimestamp;
	}
	| {
		readonly status: 'not-found-cleared';
		readonly reason: string;
		readonly updatedAt: IsoUtcTimestamp;
	}
	| {
		readonly status: 'unresolved-reconciliation-required';
		readonly reason: string;
		readonly historyUrl: string;
		readonly pagesFetched: number;
		readonly commitsScanned: number;
		readonly updatedAt: IsoUtcTimestamp;
	}
	| {
		readonly status: 'failed';
		readonly summary: string;
		readonly retryable: boolean;
	};

export interface VerifiedBatchCommitPullRequest {
	readonly prNumber: number;
	readonly state: 'open' | 'closed';
	readonly merged: boolean;
	readonly headRef: string;
	readonly headSha: GitCommitSha1;
	readonly baseRef: string;
	readonly mergeCommitSha: GitCommitSha1 | null;
	readonly mergedNoteBlobShas: Readonly<Record<string, GitBlobSha1>> | null;
}

export type BatchCommitVerificationResult =
	| {
		readonly ok: true;
		readonly commitSha: GitCommitSha1;
		readonly verifiedNoteBlobShas: Readonly<Record<string, GitBlobSha1>>;
		readonly commitUrl: string | null;
		readonly associatedPr?: VerifiedBatchCommitPullRequest | null;
		readonly verifiedOldPathDeletedByLocalPath?: Readonly<Record<string, boolean>>;
		readonly oldPathCheckAmbiguous?: boolean;
	}
	| {
		readonly ok: false;
		readonly code: GitProviderErrorCode;
		readonly summary: string;
	};
