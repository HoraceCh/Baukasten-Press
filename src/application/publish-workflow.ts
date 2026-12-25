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
	type GitHubPublishPayload,
	type GitPublishAssetEntry,
	type PendingCommitVerificationContext,
	type PublishExecutionResult,
	type PublishProgressEvent,
	type RemoteSyncStatus,
} from '../contracts/git-provider';
import {
	appendHistoryEntry,
	indexRecordKey,
	isSafeHistoryIntentId,
	isVerifiedLiveFresh,
	toVerifiedLiveEvidence,
	type PendingPublishIntentV1,
	type PublicationHistoryEntryV2,
	type PublicationIndexRecordV2,
	type VerifiedLiveEvidenceV2,
} from '../contracts/publication-index';
import {
	parsePluginDataEnvelope,
	type AstroSiteProfileV1,
} from '../contracts/site-profile';
import {
	ConfirmationSessionRegistry,
	isSafeHttpsUrl,
	isValidGitHubRepoSlug,
	safeRepoTargetPath,
	safeVaultContentPath,
	sanitizeErrorSummary,
	type PublishConfirmationArtifactPin,
	type PublishConfirmationDestination,
	type PublishConfirmationSession,
} from '../contracts/v422-security';
import { deriveDefaultPrBranch, posixJoin } from '../domain/astro-paths';
import {
	asIsoUtcTimestamp,
	computeLineDiff,
	isGitBlobSha1,
	isGitCommitSha1,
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
}

export interface PublishConfirmationSummary {
	readonly session: PublishConfirmationSession;
	readonly profileId: string;
	readonly targetRepo: string;
	readonly publishMode: 'direct' | 'pr';
	readonly actionLabel: 'Direct commit' | 'Create pull request' | 'Update pull request';
	readonly destinationSummary: string;
	readonly targetBranch: string;
	readonly existingPrNumber: number | null;
	readonly remoteNotePath: PosixRelativePath;
	readonly filesToWrite: readonly PosixRelativePath[];
	readonly snapshotHash: ContentSha256;
	readonly noteBlobSha1: GitBlobSha1;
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

function buildConfirmationDestination(profile: AstroSiteProfileV1): {
	readonly owner: string;
	readonly repo: string;
	readonly targetBranch: string;
	readonly publishMode: 'direct' | 'pr';
	readonly contentDir: PosixRelativePath;
	readonly assetsDir: PosixRelativePath;
} {
	const parts = profile.targetRepo.split('/');
	return {
		owner: parts[0] ?? '',
		repo: parts[1] ?? '',
		targetBranch: profile.targetBranch,
		publishMode: profile.publishMode,
		contentDir: profile.contentDir,
		assetsDir: profile.assetsDir,
	};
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
		default:
			return 'Remote repository state differs from the expected local baseline.';
	}
}

export class PublishWorkflowCoordinator {
	private state: WorkflowViewState = {
		kind: 'empty',
		context: buildEmptyContext(),
	};

	private readonly listeners = new Set<WorkflowStateListener>();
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

	public constructor(private readonly deps: PublishWorkflowCoordinatorDeps) {
		this.uuidFactory = deps.uuidFactory ?? (() => crypto.randomUUID());
	}

	public canSwitchProfile(): { readonly allowed: boolean; readonly reason: string | null } {
		if (
			this.state.kind === 'preparing'
			|| this.state.kind === 'confirming'
			|| this.state.kind === 'publishing'
			|| this.state.kind === 'reconciling'
		) {
			return {
				allowed: false,
				reason: 'Finish or cancel the active workflow step before switching site profiles.',
			};
		}
		return { allowed: true, reason: null };
	}

	public isWriteOperationInFlight(): boolean {
		return this.state.kind === 'publishing' || this.state.kind === 'reconciling';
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
		if (isObservationLockedState(this.state.kind)) {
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
		if (isObservationLockedState(this.state.kind)) {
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

			const allDiagnostics: PreflightDiagnosticItem[] = [
				...mapContentDiagnostics(processedContent.diagnostics),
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
			const remoteSync = await this.deps.gitProvider.checkRemoteSyncStatus(
				profile,
				token,
				processedContent.targetNotePath,
				effectiveRecord,
				processedAssets.map((asset) => asset.targetRepoPath),
			);

			if ('recoveredBaseline' in remoteSync && remoteSync.recoveredBaseline !== undefined) {
				const rb = remoteSync.recoveredBaseline;
				const historyEntry: PublicationHistoryEntryV2 = rb.kind === 'pr-merged'
					? {
						entryId: this.nextHistoryEntryId(rb.updatedRecord.history),
						kind: 'pr-merged',
						source: 'sync-check',
						recordedAt: rb.updatedRecord.updatedAt,
						targetRepo: rb.updatedRecord.targetRepo,
						targetBranch: rb.updatedRecord.targetBranch,
						remotePath: rb.updatedRecord.remotePath,
						commitSha: rb.mergedCommitSha,
						blobSha: rb.promotedMergedBlobSha,
						snapshotHash: null,
						prNumber: rb.prNumber,
						prBranch: rb.prBranch,
						intentId: null,
						postMergeDrift: rb.postMergeDrift,
						submittedMismatch: rb.submittedMismatch,
					}
					: {
						entryId: this.nextHistoryEntryId(rb.updatedRecord.history),
						kind: 'pr-closed',
						source: 'sync-check',
						recordedAt: rb.updatedRecord.updatedAt,
						targetRepo: rb.updatedRecord.targetRepo,
						targetBranch: rb.updatedRecord.targetBranch,
						remotePath: rb.updatedRecord.remotePath,
						commitSha: rb.prHeadSha,
						blobSha: null,
						snapshotHash: null,
						prNumber: rb.prNumber,
						prBranch: rb.prBranch,
						intentId: null,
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
					syncAdvisory: rb.advisoryMessage,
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

			const hasConflict = remoteSync.kind === 'conflict';
			const isNoOp = !hasConflict && treeMatch.isNoOp;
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

	public requestConfirmation(): Promise<PublishConfirmationSummary> {
		return this.enqueue(() => this.requestConfirmationInternal());
	}

	private async requestConfirmationInternal(): Promise<PublishConfirmationSummary> {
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

		const nowMs = this.deps.clock.nowMs();
		const issuedAt = asIsoUtcTimestamp(new Date(nowMs).toISOString());
		const expiresAt = asIsoUtcTimestamp(new Date(nowMs + CONFIRMATION_TTL_MS).toISOString());
		const destination = buildConfirmationDestination(profile);
		const artifactPins = buildArtifactPins(
			review.processedContent.targetNotePath,
			review.processedContent.noteSha256,
			review.processedContent.noteGitBlobSha1,
			review.processedAssets,
		);

		const session = this.deps.confirmationRegistry.issue({
			profileId: profile.profileId,
			destination,
			snapshotHash: review.snapshot.sourceSha256,
			artifactPins,
			issuedAt,
			expiresAt,
		});
		this.activeConfirmationHandle = {
			sessionId: session.sessionId,
			profileId: profile.profileId,
			destination,
			snapshotHash: review.snapshot.sourceSha256,
			artifactPins,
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
		const advisories: PreflightDiagnosticItem[] = review.diagnostics.filter((diag) => diag.severity === 'advisory');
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
			targetRepo: profile.targetRepo,
			publishMode: profile.publishMode,
			actionLabel,
			destinationSummary: `${profile.targetRepo}@${profile.targetBranch}`,
			targetBranch: profile.targetBranch,
			existingPrNumber: existingOpenPr?.prNumber ?? null,
			remoteNotePath: review.processedContent.targetNotePath,
			filesToWrite,
			snapshotHash: review.snapshot.sourceSha256,
			noteBlobSha1: review.processedContent.noteGitBlobSha1,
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
		return this.emit({
			kind: 'review-ready',
			context: this.state.context,
			sourcePath: this.state.sourcePath,
			review: this.state.review,
		});
	}

	public executeConfirmedPublish(
		sessionId: string,
		commitMessage?: string,
		prTitle?: string,
	): Promise<WorkflowViewState> {
		return this.enqueue(() => this.executeConfirmedPublishInternal(sessionId, commitMessage, prTitle));
	}

	private async executeConfirmedPublishInternal(
		sessionId: string,
		commitMessage?: string,
		prTitle?: string,
	): Promise<WorkflowViewState> {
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

		// C-03: verify source and asset freshness synchronously before any WAL or remote write.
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
			snapshotHash: review.snapshot.sourceSha256,
			confirmationSessionId: sessionId,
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
				return this.emit({
					kind: 'completed',
					context: withUpdatedRecord(context, nextRecord),
					sourcePath,
					result: {
						outcome: 'reconciled-success',
						summary: `Reconciled remote direct commit ${outcome.commitSha.slice(0, 8)} and cleared pending state.`,
						remotePath: pendingPublish.remotePath,
						updatedRecord: nextRecord,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
					},
				});
			}
			case 'pr-open': {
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
				};
				const nextRecord = buildRecordWithoutPending(recordWithPending, {
					remotePath: pendingPublish.remotePath,
					lastSubmittedBlobSha: outcome.blobSha,
					lastCommitSha: outcome.prHeadSha,
					lastPrNumber: outcome.prNumber,
					prBranch: outcome.prBranch,
					prHeadSha: outcome.prHeadSha,
					updatedAt: outcome.updatedAt,
					history: appendHistoryEntry(recordWithPending.history, historyEntry),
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
					},
				});
			}
			case 'pr-merged': {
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
				return this.emit({
					kind: 'completed',
					context: withUpdatedRecord(context, nextRecord),
					sourcePath,
					result: {
						outcome: 'reconciled-success',
						summary: `Reconciled merged pull request #${outcome.prNumber} and updated baseline SHA.`,
						remotePath: pendingPublish.remotePath,
						updatedRecord: nextRecord,
						deploymentTruthNotice: DEPLOYMENT_TRUTH_NOTICE,
					},
				});
			}
			case 'pr-closed-unmerged': {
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
				};
				const nextRecord = buildRecordWithoutPending(recordWithPending, {
					remotePath: pendingPublish.remotePath,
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
					};
					const nextRecord = buildRecordWithoutPending(recordWithPending, {
						remotePath: recordWithPending.remotePath,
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

		let nextRecord: PublicationIndexRecordV2;
		if (pendingPublish.publishMode === 'direct') {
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
			};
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
				};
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
				};
				nextRecord = {
					...buildRecordWithoutPending(existingBase, {
						remotePath: pendingPublish.remotePath,
						lastSubmittedBlobSha: verifiedBlobSha,
						lastCommitSha: verification.commitSha,
						lastPrNumber: associatedPr.prNumber,
						prBranch: associatedPr.headRef,
						prHeadSha: verification.commitSha,
						updatedAt: nowIso,
						history: appendHistoryEntry(existingBase.history, historyEntry),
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
			const safePendingIntentId = isSafeHistoryIntentId(pendingPublish.intentId)
				? pendingPublish.intentId
				: null;
			let updated: PublicationIndexRecordV2 | null;
			if (context.existingRecord !== null && safePendingIntentId !== null) {
				const nowIso = this.deps.clock.nowIso();
				const historyEntry: PublicationHistoryEntryV2 = {
					entryId: this.nextHistoryEntryId(context.existingRecord.history),
					kind: 'reconciled-not-landed',
					source: 'manual-not-landed',
					recordedAt: nowIso,
					targetRepo: context.existingRecord.targetRepo,
					targetBranch: context.existingRecord.targetBranch,
					remotePath: context.existingRecord.remotePath,
					commitSha: null,
					blobSha: null,
					snapshotHash: pendingPublish.snapshotHash,
					prNumber: context.existingRecord.lastPrNumber,
					prBranch: context.existingRecord.prBranch,
					intentId: safePendingIntentId,
				};
				updated = buildRecordWithoutPending(context.existingRecord, {
					remotePath: context.existingRecord.remotePath,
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
					},
				});
			}
			case 'succeeded-pr': {
				// PR submission must NEVER advance lastMergedBlobSha before merge is verified.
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
				};
				const nextRecord = buildRecordWithoutPending(recordWithWal, {
					remotePath: pendingIntent.remotePath,
					lastSubmittedBlobSha: publishResult.publishedBlobSha,
					lastCommitSha: publishResult.commitSha,
					lastPrNumber: publishResult.prNumber,
					prBranch: publishResult.prBranch,
					prHeadSha: publishResult.prHeadSha,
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
						`GitHub pull request #${publishResult.prNumber} succeeded, but saving the updated publication index failed.`,
					);
				}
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
		if (this.activeConfirmationHandle?.sessionId === sessionId) {
			this.activeConfirmationHandle = null;
		}
		if (profile === null || !isValidGitHubRepoSlug(profile.targetRepo)) {
			return;
		}
		try {
			this.deps.confirmationRegistry.consume(sessionId, {
				profileId: profile.profileId,
				destination: buildConfirmationDestination(profile),
				snapshotHash: review.snapshot.sourceSha256,
				artifactPins: buildArtifactPins(
					review.processedContent.targetNotePath,
					review.processedContent.noteSha256,
					review.processedContent.noteGitBlobSha1,
					review.processedAssets,
				),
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
		if (this.targetVersion !== pin.targetVersion || isObservationLockedState(this.state.kind)) {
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
