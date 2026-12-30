import type {
	CiObservationResult,
	LayerADeploymentResult,
} from '../contracts/deployment-verification';
import type {
	BatchCommitVerificationResult,
	BatchNoteSyncInput,
	BatchPublishExecutionResult,
	BatchPublishProgressEvent,
	BatchReconcileResult,
	BatchRemoteSyncResult,
	CommitVerificationResult,
	GitHubBatchPublishPayload,
	GitHubPublishPayload,
	ManualReconcileOutcome,
	PendingCommitVerificationContext,
	PublishExecutionResult,
	PublishProgressEvent,
	RemoteSyncStatus,
	RepositoryAccessCheckResult,
} from '../contracts/git-provider';
import type {
	PendingPublishIntentV1,
	PublicationIndexFileV2,
	PublicationIndexRecordV1,
	PublicationIndexRecordV2,
	VerifiedLiveEvidenceV2,
} from '../contracts/publication-index';
import type {
	ReleaseBeaconFetchInput,
	ReleaseBeaconFetchOutcome,
} from '../contracts/release-beacon-transport-core';
import type {
	RepositoryVisibilityResolution,
} from '../contracts/pre-publish-safety';
import type {
	AstroSiteProfileV1,
	PluginDataLoadResult,
	PluginSettingsEnvelopeV4,
} from '../contracts/site-profile';
import type { GitBlobSha1, GitCommitSha1, IsoUtcTimestamp, PosixRelativePath } from '../domain/v422-types';

export interface VaultSourcePort {
	getConfigDir(): string;
	findUnsavedViews(sourcePath: PosixRelativePath): Promise<readonly string[]> | readonly string[];
	saveUnsavedViews?(sourcePath: PosixRelativePath): Promise<void>;
	readNote(sourcePath: PosixRelativePath): Promise<string | null>;
	readAssetBytes(vaultPath: PosixRelativePath): Promise<Uint8Array | null>;
	exists(vaultPath: PosixRelativePath): Promise<boolean>;
	resolveLinkTarget(linkPath: string, fromSourcePath: PosixRelativePath): PosixRelativePath | null;
	listMarkdownNotes?(): readonly PosixRelativePath[];
}

export interface YamlCodecPort {
	parse(yamlText: string): unknown;
	stringify(value: unknown): string;
}

export interface ImageRotatorPort {
	rotateUpright(
		bytes: Uint8Array,
		mimeType: 'image/jpeg' | 'image/png',
	): Promise<Uint8Array>;
}

export interface SiteProfileStorePort {
	loadEnvelope(): Promise<PluginDataLoadResult>;
	saveEnvelope(envelope: PluginSettingsEnvelopeV4): Promise<void>;
}

export interface SecretCredentialPort {
	getGitHubPat(profileId: string): Promise<string | null>;
	setGitHubPat(profileId: string, token: string): Promise<void>;
	clearGitHubPat(profileId: string): Promise<void>;
}

export interface LegacySecretMigrationPort {
	isSecretStorageAvailable(): boolean;
	readLegacyV3GitHubPat(): Promise<string | null>;
	migrateLegacyV3PatToProfile(profileId: string): Promise<{ readonly migrated: boolean; readonly warning?: string }>;
	clearLegacyV3GitHubPat(): Promise<void>;
	scrubOrphanSecretIfPresent(profileId: string): Promise<void>;
}

export interface PersistVerifiedLiveInput {
	readonly localPath: PosixRelativePath;
	readonly profileId: string;
	readonly expectedCommitSha: GitCommitSha1;
	readonly expectedTargetRepo: string;
	readonly expectedTargetBranch: string;
	readonly expectedRemotePath: PosixRelativePath;
	readonly evidence: VerifiedLiveEvidenceV2;
	readonly historyEntryId: string;
	readonly isStillCurrent: () => boolean;
}

export type PersistVerifiedLiveResult =
	| {
		readonly status: 'persisted';
		readonly record: PublicationIndexRecordV2;
		readonly appendedHistory: boolean;
	}
	| { readonly status: 'skipped-stale' };

export interface BatchPendingPublishEntry {
	readonly localPath: PosixRelativePath;
	readonly profileId: string;
	readonly baseRecord: PublicationIndexRecordV2;
	readonly pending: PendingPublishIntentV1;
}

export interface LocalPublicationIndexPort {
	load(): Promise<PublicationIndexFileV2>;
	loadWithStatus(): Promise<{
		readonly index: PublicationIndexFileV2;
		readonly recoveredFromBackup: boolean;
		readonly migratedFromV1: boolean;
	}>;
	getRecord(localPath: PosixRelativePath, profileId: string): Promise<PublicationIndexRecordV2 | null>;
	upsertRecord(record: PublicationIndexRecordV2): Promise<void>;
	setPendingPublish(
		localPath: PosixRelativePath,
		profileId: string,
		baseline: PublicationIndexRecordV2,
		pending: PendingPublishIntentV1,
	): Promise<PublicationIndexRecordV2>;
	clearPendingPublish(localPath: PosixRelativePath, profileId: string): Promise<PublicationIndexRecordV2 | null>;
	setBatchPendingPublish(entries: readonly BatchPendingPublishEntry[]): Promise<void>;
	applyBatchPublishResult(expectedIntentId: string, nextRecords: readonly PublicationIndexRecordV2[]): Promise<void>;
	clearBatchPendingPublish(
		expectedIntentId: string,
		targets: readonly { readonly localPath: PosixRelativePath; readonly profileId: string }[],
	): Promise<void>;
	getRecordsByPendingIntentId(intentId: string, profileId: string): Promise<readonly PublicationIndexRecordV2[]>;
	rekeyOnRename(oldPath: PosixRelativePath, newPath: PosixRelativePath): Promise<boolean>;
	manualRelink(input: {
		readonly localPath: PosixRelativePath;
		readonly remotePath: PosixRelativePath;
		readonly profile: AstroSiteProfileV1;
		readonly recoveredMergedBlobSha?: GitBlobSha1 | null;
	}): Promise<PublicationIndexRecordV2>;
	persistVerifiedLiveIfCurrent(input: PersistVerifiedLiveInput): Promise<PersistVerifiedLiveResult>;
	buildPublishedSlugMap(profile: AstroSiteProfileV1): Promise<ReadonlyMap<string, string>>;
	hasRecordsForProfile(profileId: string): Promise<boolean>;
	getPendingPathsForProfile(profileId: string): Promise<readonly PosixRelativePath[]>;
	hasOpenPrForProfile(profileId: string): Promise<boolean>;
}

export interface HttpRequestOptions {
	readonly url: string;
	readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	readonly headers?: Readonly<Record<string, string>>;
	readonly body?: string | Uint8Array;
	readonly throwOnHttpError?: boolean;
	readonly timeoutMs?: number;
}

export interface HttpResponseData {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly text: string;
	readonly json: unknown;
}

export interface HttpTransportPort {
	request(options: HttpRequestOptions): Promise<HttpResponseData>;
}

export interface GitProviderPort {
	checkAccess(profile: AstroSiteProfileV1, token: string): Promise<RepositoryAccessCheckResult>;
	getRepositoryVisibility?(
		profile: AstroSiteProfileV1,
		token: string,
	): Promise<RepositoryVisibilityResolution>;
	checkRemoteSyncStatus(
		profile: AstroSiteProfileV1,
		token: string,
		remotePath: PosixRelativePath,
		existingRecord: PublicationIndexRecordV1 | PublicationIndexRecordV2 | null,
		candidateAssetPaths?: readonly PosixRelativePath[],
	): Promise<RemoteSyncStatus>;
	publish(
		payload: GitHubPublishPayload,
		token: string,
		options?: { readonly onProgress?: (event: PublishProgressEvent) => void },
	): Promise<PublishExecutionResult>;
	reconcilePending(
		profile: AstroSiteProfileV1,
		token: string,
		record: PublicationIndexRecordV1 | PublicationIndexRecordV2,
	): Promise<ManualReconcileOutcome>;
	verifyCommitBySha(
		profile: AstroSiteProfileV1,
		token: string,
		commitSha: GitCommitSha1,
		remotePath: PosixRelativePath,
		pendingContext?: PendingCommitVerificationContext,
	): Promise<CommitVerificationResult>;
	checkRemoteSyncStatusBatch?(
		profile: AstroSiteProfileV1,
		token: string,
		items: readonly BatchNoteSyncInput[],
		candidateAssetPaths?: readonly PosixRelativePath[],
	): Promise<BatchRemoteSyncResult>;
	publishBatch?(
		payload: GitHubBatchPublishPayload,
		token: string,
		options?: {
			readonly onProgress?: (event: BatchPublishProgressEvent) => void;
			readonly shouldAbortBeforeTree?: () => boolean;
		},
	): Promise<BatchPublishExecutionResult>;
	reconcilePendingBatch?(
		profile: AstroSiteProfileV1,
		token: string,
		records: readonly (PublicationIndexRecordV1 | PublicationIndexRecordV2)[],
	): Promise<BatchReconcileResult>;
	verifyBatchCommitBySha?(
		profile: AstroSiteProfileV1,
		token: string,
		commitSha: GitCommitSha1,
		remotePaths: readonly PosixRelativePath[],
		pendingContext?: PendingCommitVerificationContext,
	): Promise<BatchCommitVerificationResult>;
}

export interface ReleaseBeaconTransportPort {
	fetchBeacon(input: ReleaseBeaconFetchInput): Promise<ReleaseBeaconFetchOutcome>;
}

export interface GitHubObservationPort {
	observeCommitChecks(input: {
		readonly targetRepo: string;
		readonly commitSha: GitCommitSha1;
		readonly targetKind: 'merged-commit' | 'pr-head';
		readonly token: string;
	}): Promise<CiObservationResult>;
	observeLatestDeployment(input: {
		readonly targetRepo: string;
		readonly commitSha: GitCommitSha1;
		readonly environment: string;
		readonly siteOriginUrl: string;
		readonly siteBase: string;
		readonly token: string;
	}): Promise<LayerADeploymentResult>;
	getCommitTreeSha(input: {
		readonly targetRepo: string;
		readonly commitSha: GitCommitSha1;
		readonly token: string;
	}): Promise<GitCommitSha1>;
}

export interface ClockPort {
	nowIso(): IsoUtcTimestamp;
	nowMs(): number;
}
