import { ItemView, Notice, type Modal, type WorkspaceLeaf } from 'obsidian';

import type { VaultSourcePort } from '../application/ports';
import type {
	BatchWorkflowState,
	CompletedMigrationSummary,
	CompletedPublishOutcome,
	PreflightDiagnosticItem,
	PreparedPathMigration,
	PreparedReviewData,
	PublishWorkflowCoordinator,
	WorkflowContextSummary,
	WorkflowViewState,
} from '../application/publish-workflow';
import {
	DEPLOYMENT_TRUTH_NOTICE,
	formatOldRemoteFileStatusText,
} from '../application/publish-workflow';
import {
	isSafeGitHubRepoUrl,
	sanitizeDisplayText,
	validateEnvironmentUrl,
	validateSiteOriginUrl,
	type CiObservationResult,
	type DeploymentObservationSnapshot,
	type LiveVerificationResult,
} from '../contracts/deployment-verification';
import type { GitPublishAssetEntry, PublishProgressEvent } from '../contracts/git-provider';
import type {
	PublicationHistoryEntryV2,
	PublicationIndexRecordV2,
} from '../contracts/publication-index';
import {
	isValidGitHubRepoSlug,
	sanitizeErrorSummary,
	stripBidiAndControlChars,
} from '../contracts/v422-security';
import type { DiffLine, PosixRelativePath } from '../domain/v422-types';
import {
	BatchPublishModal,
	ManualRelinkModal,
	PrivateLinkResolutionModal,
	PublicationConfirmModal,
	TimeoutReconcileModal,
	UnsavedBufferModal,
	type ConfirmationModalOutcome,
} from './modals';
import type { UnresolvedRefAction } from '../application/content-pipeline';

export const PUBLISHING_WORKSPACE_VIEW_TYPE = 'baukasten-press-workspace';

const VIEW_DISPLAY_TEXT = 'Baukasten Press';

interface PrimaryActionSpec {
	readonly label: string;
	readonly disabled: boolean;
	readonly disabledReason: string | null;
	readonly warning?: boolean;
	readonly onClick: () => void;
}

interface TruthRailDom {
	readonly rootEl: HTMLElement;
	readonly sublabelEl: HTMLElement;
	readonly tier1El: HTMLElement;
	readonly tier1LabelEl: HTMLElement;
	readonly tier1ShaEl: HTMLElement;
	readonly ciBadgeEl: HTMLElement;
	readonly checkCiBtnEl: HTMLButtonElement;
	readonly ciReasonEl: HTMLElement;
	readonly ciFailingEl: HTMLElement;
	readonly ciLinkEl: HTMLAnchorElement;
	readonly ciCalloutEl: HTMLElement;
	readonly tier2El: HTMLElement;
	readonly liveBadgeEl: HTMLElement;
	readonly unpublishedBadgeEl: HTMLElement;
	readonly verifyBtnEl: HTMLButtonElement;
	readonly liveReasonEl: HTMLElement;
	readonly staleNoteEl: HTMLElement;
	readonly liveLinkEl: HTMLAnchorElement;
	readonly liveMetaEl: HTMLElement;
	readonly liveCalloutEl: HTMLElement;
	readonly livePendingEl: HTMLElement;
}

interface HistoryPanelDom {
	readonly detailsEl: HTMLDetailsElement;
	readonly summaryEl: HTMLElement;
	readonly countBadgeEl: HTMLElement;
	readonly bodyEl: HTMLElement;
	signature: string;
}

let nextTruthRailInstanceId = 0;

export class PublishingWorkspaceView extends ItemView {
	private unsubscribe: (() => void) | null = null;
	private unsubscribeObservation: (() => void) | null = null;
	private unsubscribeBatch: (() => void) | null = null;
	private truthRailHostEl: HTMLElement | null = null;
	private truthRailDom: TruthRailDom | null = null;
	private historyHostEl: HTMLElement | null = null;
	private historyPanelDom: HistoryPanelDom | null = null;
	private historyExpanded = false;
	private activeHistoryDetailsEl: HTMLDetailsElement | null = null;
	private readonly truthRailInstanceId: string;
	private pendingTruthRailFocus: 'ci' | 'live' | null = null;
	private modalOpen = false;
	private activeWorkflowModal: Modal | null = null;
	private activeModalProfileId: string | null = null;

	public constructor(
		leaf: WorkspaceLeaf,
		private readonly coordinator: PublishWorkflowCoordinator,
		private readonly onOpenSettings: () => void,
		private readonly vault?: VaultSourcePort,
	) {
		super(leaf);
		nextTruthRailInstanceId += 1;
		this.truthRailInstanceId = String(nextTruthRailInstanceId);
	}

	public getViewType(): string {
		return PUBLISHING_WORKSPACE_VIEW_TYPE;
	}

	public getDisplayText(): string {
		return VIEW_DISPLAY_TEXT;
	}

	public getIcon(): string {
		return 'send';
	}

	public onOpen(): Promise<void> {
		this.contentEl.addClass('baukasten-press', 'bp-workspace');
		this.unsubscribe = this.coordinator.subscribe(() => {
			this.refreshView();
		});
		this.unsubscribeObservation = this.coordinator.subscribeObservation(() => {
			this.patchTruthRail();
			this.patchHistoryPanel();
		});
		this.unsubscribeBatch = this.coordinator.subscribeBatch(() => {
			this.refreshView();
		});
		this.refreshView();
		return Promise.resolve();
	}

	public onClose(): Promise<void> {
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}
		if (this.unsubscribeObservation) {
			this.unsubscribeObservation();
			this.unsubscribeObservation = null;
		}
		if (this.unsubscribeBatch) {
			this.unsubscribeBatch();
			this.unsubscribeBatch = null;
		}
		this.truthRailHostEl = null;
		this.truthRailDom = null;
		this.historyHostEl = null;
		this.historyPanelDom = null;
		this.activeHistoryDetailsEl = null;
		this.pendingTruthRailFocus = null;
		this.closeActiveWorkflowModal();
		this.contentEl.empty();
		return Promise.resolve();
	}

	private closeActiveWorkflowModal(): void {
		if (this.activeWorkflowModal !== null) {
			const modal = this.activeWorkflowModal;
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			modal.close();
		}
	}

	public refreshView(): void {
		const state = this.coordinator.getState();
		const currentProfileId = state.context.profile?.profileId ?? null;
		if (this.activeWorkflowModal !== null && currentProfileId !== this.activeModalProfileId) {
			this.closeActiveWorkflowModal();
		}
		const container = this.contentEl;
		container.empty();
		container.addClass('baukasten-press', 'bp-workspace');
		this.truthRailHostEl = null;
		this.truthRailDom = null;
		this.historyHostEl = null;
		this.historyPanelDom = null;
		this.activeHistoryDetailsEl = null;
		this.pendingTruthRailFocus = null;

		const busy = state.kind === 'preparing' || state.kind === 'publishing' || state.kind === 'reconciling';
		container.setAttribute('aria-busy', busy ? 'true' : 'false');

		this.renderHeader(container, state);
		this.renderLiveStatus(container, state);
		this.renderBatchStatusBanner(container, this.coordinator.getBatchState());
		this.renderContextBanners(container, state.context);
		if (shouldShowTruthRail(state)) {
			this.truthRailHostEl = container.createDiv({ cls: 'bp-truth-rail-host' });
			this.patchTruthRail();
		}
		if (shouldShowHistoryPanel(state)) {
			this.historyHostEl = container.createDiv({ cls: 'bp-history-host' });
			this.patchHistoryPanel();
		}
		this.renderPublicationTrail(container, state);
		this.renderStateBody(container, state);
	}

	public patchHistoryPanel(): void {
		if (!this.historyHostEl) {
			return;
		}
		const state = this.coordinator.getState();
		const record = state.context.existingRecord;
		if (!shouldShowHistoryPanel(state) || record === null) {
			this.historyHostEl.empty();
			this.historyPanelDom = null;
			this.activeHistoryDetailsEl = null;
			return;
		}

		const profile = state.context.profile;
		const entries = record.history;
		const siteOriginUrl = profile?.deploymentVerification?.siteOriginUrl ?? '';
		const siteBase = profile?.siteBase ?? '/';
		const live = record.lastVerifiedLive;
		const signature = JSON.stringify([
			record.localPath,
			record.profileId,
			siteOriginUrl,
			siteBase,
			live?.commitSha ?? null,
			live?.targetRepo ?? null,
			live?.targetBranch ?? null,
			live?.remotePath ?? null,
			live?.environment ?? null,
			live?.environmentUrl ?? null,
			live?.observedReleaseId ?? null,
			entries.map((entry) => entry.entryId).join(','),
		]);

		let dom = this.historyPanelDom;
		if (dom !== null && dom.signature === signature) {
			return;
		}

		if (dom === null) {
			const detailsEl = this.historyHostEl.createEl('details', { cls: 'bp-panel bp-history-panel' });
			detailsEl.open = this.historyExpanded;
			this.activeHistoryDetailsEl = detailsEl;
			detailsEl.addEventListener('toggle', () => {
				if (this.activeHistoryDetailsEl === detailsEl) {
					this.historyExpanded = detailsEl.open;
				}
			});

			const summaryEl = detailsEl.createEl('summary', { cls: 'bp-history-summary' });
			const summaryInner = summaryEl.createSpan({ cls: 'bp-history-summary-inner' });
			summaryInner.createSpan({ text: 'Recent publication history', cls: 'bp-panel-title' });
			summaryInner.appendChild(summaryInner.ownerDocument.createTextNode(' '));
			const countBadgeEl = summaryInner.createSpan({ cls: 'bp-badge bp-mono' });
			const bodyEl = detailsEl.createDiv({ cls: 'bp-history-body' });

			dom = {
				detailsEl,
				summaryEl,
				countBadgeEl,
				bodyEl,
				signature: '',
			};
			this.historyPanelDom = dom;
		}

		dom.summaryEl.setAttribute('aria-label', `Recent publication history (${entries.length})`);
		dom.countBadgeEl.setText(`(${entries.length})`);
		dom.bodyEl.empty();

		if (entries.length === 0) {
			dom.bodyEl.createEl('p', {
				text: 'No recorded publication events yet. Prepare and publish this note to start tracking history.',
				cls: 'bp-muted bp-history-empty',
			});
			dom.signature = signature;
			return;
		}

		const list = dom.bodyEl.createEl('ol', { cls: 'bp-history-list' });
		for (const entry of entries) {
			this.renderHistoryRow(list, entry, record, siteOriginUrl, siteBase);
		}
		dom.signature = signature;
	}

	private renderHistoryRow(
		list: HTMLElement,
		entry: PublicationHistoryEntryV2,
		record: PublicationIndexRecordV2,
		siteOriginUrl: string,
		siteBase: string,
	): void {
		const row = list.createEl('li', { cls: 'bp-history-row' });
		const head = row.createDiv({ cls: 'bp-history-row-head' });
		const badgeInfo = resolveHistoryBadgeDisplay(entry.kind);
		const badge = head.createSpan({ cls: 'bp-status' });
		badge.setAttribute('data-state', badgeInfo.dataState);
		badge.setText(badgeInfo.label);
		head.createSpan({ text: entry.recordedAt, cls: 'bp-muted bp-mono bp-history-time' });

		const meta = row.createDiv({ cls: 'bp-history-row-meta' });
		if (entry.commitSha !== null) {
			meta.createSpan({ text: entry.commitSha.slice(0, 8), cls: 'bp-badge bp-mono' });
		}

		const detailParts: string[] = [];
		if (entry.prNumber !== null) {
			detailParts.push(`PR #${entry.prNumber}`);
		}
		if (entry.migratedFromRemotePath !== undefined && entry.oldPathDisposition !== undefined) {
			const safeOld = stripBidiAndControlChars(entry.migratedFromRemotePath);
			const safeNew = stripBidiAndControlChars(entry.remotePath);
			const suffix = entry.oldPathDeleted === true
				? 'deleted'
				: entry.oldPathDisposition === 'delete-old'
					? (entry.kind === 'pr-opened' || entry.kind === 'pr-updated')
						? 'pending PR merge'
						: (entry.kind === 'committed-direct' || entry.kind === 'pr-merged')
							? 'still present'
							: 'not deleted'
					: 'kept';
			detailParts.push(`${safeOld} -> ${safeNew} (old file ${suffix})`);
		} else {
			detailParts.push(sanitizeDisplayText(entry.remotePath, 120));
		}
		detailParts.push(resolveHistorySourceLabel(entry.source));
		if (entry.kind === 'verified-live' && entry.environment !== undefined) {
			detailParts.push(`env ${sanitizeDisplayText(entry.environment, 64)}`);
			detailParts.push(entry.treeShaVerified === true ? 'tree verified' : 'commit verified');
		}
		if (entry.postMergeDrift === true) {
			detailParts.push('drift detected');
		}
		if (entry.submittedMismatch === true) {
			detailParts.push('draft differed');
		}
		meta.createSpan({ text: detailParts.join(' · '), cls: 'bp-muted' });

		const safeLink = resolveSafeHistoryLink(entry, record, siteOriginUrl, siteBase);
		if (safeLink !== null) {
			const link = meta.createEl('a', {
				text: safeLink.label,
				cls: 'bp-link bp-history-link',
			});
			link.href = safeLink.href;
			link.target = '_blank';
			link.rel = 'noopener noreferrer';
		}
	}

	public patchTruthRail(): void {
		if (!this.truthRailHostEl) {
			return;
		}
		const state = this.coordinator.getState();
		const record = state.context.existingRecord;
		const profile = state.context.profile;
		if (!shouldShowTruthRail(state) || record === null || profile === null) {
			if (this.truthRailDom) {
				this.truthRailDom.rootEl.hidden = true;
			}
			return;
		}

		const dom = this.truthRailDom ?? this.createTruthRailDom(this.truthRailHostEl);
		this.truthRailDom = dom;
		dom.rootEl.hidden = false;

		const snapshot = this.coordinator.getDeploymentObservation();
		dom.sublabelEl.setText(resolveTruthSublabel(snapshot));
		const activeEl = document.activeElement;
		const hadCiFocus = activeEl === dom.checkCiBtnEl;
		const hadLiveFocus = activeEl === dom.verifyBtnEl;

		const ciLoading = snapshot.ci.state === 'loading';
		dom.tier1El.setAttribute('aria-busy', ciLoading ? 'true' : 'false');
		dom.tier1LabelEl.setText(
			snapshot.target.kind === 'merged-commit'
				? 'Merged in Git'
				: snapshot.target.kind === 'pr-head'
					? 'PR check (not merged)'
					: 'No commit recorded yet',
		);

		if (snapshot.target.kind !== 'none') {
			dom.tier1ShaEl.hidden = false;
			dom.tier1ShaEl.setText(snapshot.target.commitSha.slice(0, 8));
		} else {
			dom.tier1ShaEl.hidden = true;
			dom.tier1ShaEl.setText('');
		}

		const ciBadgeInfo = resolveCiBadgeDisplay(snapshot);
		dom.ciBadgeEl.setAttribute('data-state', ciBadgeInfo.dataState);
		dom.ciBadgeEl.setText(ciBadgeInfo.label);

		const ciDisabledReason = resolveCheckCiDisabledReason(state, snapshot);
		if (hadCiFocus && ciDisabledReason !== null && ciLoading) {
			this.pendingTruthRailFocus = 'ci';
		}
		dom.checkCiBtnEl.setText(ciLoading ? 'Checking...' : 'Check status');
		dom.checkCiBtnEl.disabled = ciDisabledReason !== null;
		if (ciDisabledReason !== null) {
			dom.ciReasonEl.hidden = false;
			dom.ciReasonEl.setText(ciDisabledReason);
			dom.checkCiBtnEl.setAttribute('aria-describedby', dom.ciReasonEl.id);
		} else {
			dom.ciReasonEl.hidden = true;
			dom.ciReasonEl.setText('');
			dom.checkCiBtnEl.removeAttribute('aria-describedby');
		}

		this.updateCiDetails(dom, snapshot.ci.result, record.targetRepo);

		const liveLoading = snapshot.live.state === 'loading';
		dom.tier2El.setAttribute('aria-busy', liveLoading ? 'true' : 'false');

		const liveBadgeInfo = resolveLiveBadgeDisplay(snapshot);
		dom.liveBadgeEl.setAttribute('data-state', liveBadgeInfo.dataState);
		dom.liveBadgeEl.setText(liveBadgeInfo.label);

		dom.unpublishedBadgeEl.hidden = !(
			snapshot.sourceChangedFromBaseline
			&& (
				liveBadgeInfo.showUnpublishedNotice
				|| snapshot.lastVerifiedInSession !== undefined
				|| snapshot.lastVerifiedLive !== null
			)
		);

		const liveDisabledReason = resolveVerifyLiveDisabledReason(state, snapshot);
		if (hadLiveFocus && liveDisabledReason !== null && liveLoading) {
			this.pendingTruthRailFocus = 'live';
		}
		dom.verifyBtnEl.setText(liveLoading ? 'Verifying...' : 'Verify live site');
		dom.verifyBtnEl.disabled = liveDisabledReason !== null;
		if (liveDisabledReason !== null) {
			dom.liveReasonEl.hidden = false;
			dom.liveReasonEl.setText(liveDisabledReason);
			dom.verifyBtnEl.setAttribute('aria-describedby', dom.liveReasonEl.id);
		} else {
			dom.liveReasonEl.hidden = true;
			dom.liveReasonEl.setText('');
			dom.verifyBtnEl.removeAttribute('aria-describedby');
		}

		this.updateLiveDetails(
			dom,
			snapshot,
			profile.deploymentVerification?.siteOriginUrl ?? '',
			profile.siteBase,
		);

		const postActiveEl = document.activeElement;
		const focusDroppedToBody = postActiveEl === null || postActiveEl === document.body;
		if (this.pendingTruthRailFocus === 'ci' && !ciLoading) {
			if (!dom.checkCiBtnEl.disabled && focusDroppedToBody) {
				dom.checkCiBtnEl.focus();
			}
			this.pendingTruthRailFocus = null;
		} else if (this.pendingTruthRailFocus === 'live' && !liveLoading) {
			if (!dom.verifyBtnEl.disabled && focusDroppedToBody) {
				dom.verifyBtnEl.focus();
			}
			this.pendingTruthRailFocus = null;
		} else if (!ciLoading && !liveLoading && !focusDroppedToBody) {
			this.pendingTruthRailFocus = null;
		}
	}

	private createTruthRailDom(host: HTMLElement): TruthRailDom {
		const card = host.createDiv({ cls: 'bp-panel bp-truth-card' });
		const header = card.createDiv({ cls: 'bp-panel-header bp-truth-header' });
		header.createEl('h3', { text: 'Delivery & live truth', cls: 'bp-panel-title' });
		const sublabelEl = header.createSpan({
			text: 'CI checks are session-only; verified live results save locally',
			cls: 'bp-truth-sublabel',
		});

		const tier1El = card.createDiv({ cls: 'bp-truth-tier' });
		const tier1Top = tier1El.createDiv({ cls: 'bp-truth-tier-row' });
		const tier1Meta = tier1Top.createDiv({ cls: 'bp-truth-tier-meta' });
		const tier1LabelEl = tier1Meta.createSpan({ cls: 'bp-truth-tier-label' });
		const tier1ShaEl = tier1Meta.createSpan({ cls: 'bp-badge bp-mono' });
		const ciBadgeEl = tier1Meta.createSpan({ cls: 'bp-truth-badge bp-status' });

		const tier1Actions = tier1Top.createDiv({ cls: 'bp-truth-actions' });
		const checkCiBtnEl = tier1Actions.createEl('button', { text: 'Check status', cls: 'bp-button' });
		checkCiBtnEl.type = 'button';
		checkCiBtnEl.addEventListener('click', () => {
			if (!checkCiBtnEl.disabled) {
				this.pendingTruthRailFocus = 'ci';
				void this.coordinator.observeActionsStatus();
			}
		});

		const ciReasonEl = tier1El.createEl('p', { cls: 'bp-truth-disabled-reason' });
		ciReasonEl.id = `bp-truth-ci-reason-${this.truthRailInstanceId}`;
		ciReasonEl.hidden = true;

		const ciFailingEl = tier1El.createDiv({ cls: 'bp-truth-detail' });
		ciFailingEl.hidden = true;

		const ciLinkEl = tier1El.createEl('a', {
			text: 'View check details on GitHub',
			cls: 'bp-link bp-truth-link',
		});
		ciLinkEl.target = '_blank';
		ciLinkEl.rel = 'noopener noreferrer';
		ciLinkEl.hidden = true;

		const ciCalloutEl = tier1El.createDiv({ cls: 'bp-truth-callout' });
		ciCalloutEl.setAttribute('aria-live', 'polite');
		ciCalloutEl.hidden = true;

		card.createDiv({ cls: 'bp-truth-divider' });

		const tier2El = card.createDiv({ cls: 'bp-truth-tier' });
		const tier2Top = tier2El.createDiv({ cls: 'bp-truth-tier-row' });
		const tier2Meta = tier2Top.createDiv({ cls: 'bp-truth-tier-meta' });
		tier2Meta.createSpan({
			text: 'Live verification · GitHub Pages',
			cls: 'bp-truth-tier-label',
		});
		const liveBadgeEl = tier2Meta.createSpan({ cls: 'bp-truth-badge bp-status' });
		const unpublishedBadgeEl = tier2Meta.createSpan({
			text: 'Local edits unpublished',
			cls: 'bp-badge',
		});
		unpublishedBadgeEl.hidden = true;

		const tier2Actions = tier2Top.createDiv({ cls: 'bp-truth-actions' });
		const verifyBtnEl = tier2Actions.createEl('button', { text: 'Verify live site', cls: 'bp-button' });
		verifyBtnEl.type = 'button';
		verifyBtnEl.addEventListener('click', () => {
			if (!verifyBtnEl.disabled) {
				this.pendingTruthRailFocus = 'live';
				void this.coordinator.verifyLiveDeployment();
			}
		});

		const liveReasonEl = tier2El.createEl('p', { cls: 'bp-truth-disabled-reason' });
		liveReasonEl.id = `bp-truth-live-reason-${this.truthRailInstanceId}`;
		liveReasonEl.hidden = true;

		const staleNoteEl = tier2El.createDiv({ cls: 'bp-truth-detail' });
		staleNoteEl.hidden = true;

		const liveLinkEl = tier2El.createEl('a', {
			text: 'Open verified live site',
			cls: 'bp-link bp-truth-link',
		});
		liveLinkEl.target = '_blank';
		liveLinkEl.rel = 'noopener noreferrer';
		liveLinkEl.hidden = true;

		const liveMetaEl = tier2El.createDiv({ cls: 'bp-truth-detail bp-mono' });
		liveMetaEl.hidden = true;

		const liveCalloutEl = tier2El.createDiv({ cls: 'bp-truth-callout' });
		liveCalloutEl.setAttribute('aria-live', 'polite');
		liveCalloutEl.hidden = true;

		const livePendingEl = tier2El.createDiv({ cls: 'bp-truth-detail' });
		livePendingEl.hidden = true;

		return {
			rootEl: card,
			sublabelEl,
			tier1El,
			tier1LabelEl,
			tier1ShaEl,
			ciBadgeEl,
			checkCiBtnEl,
			ciReasonEl,
			ciFailingEl,
			ciLinkEl,
			ciCalloutEl,
			tier2El,
			liveBadgeEl,
			unpublishedBadgeEl,
			verifyBtnEl,
			liveReasonEl,
			staleNoteEl,
			liveLinkEl,
			liveMetaEl,
			liveCalloutEl,
			livePendingEl,
		};
	}

	private updateCiDetails(
		dom: TruthRailDom,
		result: CiObservationResult | undefined,
		targetRepo: string,
	): void {
		if (!result) {
			dom.ciFailingEl.hidden = true;
			dom.ciFailingEl.setText('');
			dom.ciLinkEl.hidden = true;
			dom.ciLinkEl.removeAttribute('href');
			dom.ciCalloutEl.hidden = true;
			dom.ciCalloutEl.setText('');
			dom.ciCalloutEl.removeAttribute('data-severity');
			return;
		}

		if (result.failingNames.length > 0) {
			const cleanedNames = result.failingNames.map((name) => sanitizeDisplayText(name, 160));
			dom.ciFailingEl.hidden = false;
			dom.ciFailingEl.setText(`Failing checks: ${cleanedNames.join(', ')}`);
		} else {
			dom.ciFailingEl.hidden = true;
			dom.ciFailingEl.setText('');
		}

		const firstSafeItem = result.items.find(
			(item) => item.status === 'failure' && item.detailsUrl !== undefined && isSafeGitHubRepoUrl(item.detailsUrl, targetRepo),
		) ?? result.items.find(
			(item) => item.detailsUrl !== undefined && isSafeGitHubRepoUrl(item.detailsUrl, targetRepo),
		);
		if (firstSafeItem?.detailsUrl && isSafeGitHubRepoUrl(firstSafeItem.detailsUrl, targetRepo)) {
			dom.ciLinkEl.hidden = false;
			dom.ciLinkEl.href = firstSafeItem.detailsUrl;
		} else {
			dom.ciLinkEl.hidden = true;
			dom.ciLinkEl.removeAttribute('href');
		}

		if (result.status === 'failure' || result.status === 'permission-missing' || result.status === 'unavailable') {
			dom.ciCalloutEl.hidden = false;
			dom.ciCalloutEl.setAttribute('data-severity', result.status === 'failure' ? 'error' : 'warning');
			dom.ciCalloutEl.setText(buildCiCalloutText(result));
		} else {
			dom.ciCalloutEl.hidden = true;
			dom.ciCalloutEl.setText('');
			dom.ciCalloutEl.removeAttribute('data-severity');
		}
	}

	private updateLiveDetails(
		dom: TruthRailDom,
		snapshot: DeploymentObservationSnapshot,
		siteOriginUrl: string,
		siteBase: string,
	): void {
		const liveResult = snapshot.live.result;
		const persistedEvidence = snapshot.lastVerifiedLive;
		const staleCandidate = persistedEvidence ?? snapshot.lastVerifiedInSession ?? null;
		const isFreshLiveSession = liveResult?.status === 'verified-live'
			&& snapshot.isVerifiedLiveFresh;
		const isFreshHydrated = liveResult === undefined
			&& persistedEvidence !== null
			&& snapshot.isVerifiedLiveFresh;
		const hasStaleVerification = !isFreshLiveSession
			&& !isFreshHydrated
			&& staleCandidate !== null
			&& ((persistedEvidence !== null && !snapshot.isVerifiedLiveFresh) || snapshot.isSessionVerificationStale);

		if (hasStaleVerification && staleCandidate !== null) {
			const isNewerCommit = snapshot.target.kind === 'merged-commit'
				&& snapshot.target.commitSha !== staleCandidate.commitSha;
			const sourceWord = snapshot.verifiedSource === 'persisted' ? 'Saved' : 'Previous session';
			dom.staleNoteEl.hidden = false;
			dom.staleNoteEl.setText(
				isNewerCommit
					? `${sourceWord} live verification (${staleCandidate.commitSha.slice(0, 8)}, ${staleCandidate.verifiedAt}) is stale after a newer commit. Run Verify live site again.`
					: `${sourceWord} live verification (${staleCandidate.commitSha.slice(0, 8)}, ${staleCandidate.verifiedAt}) is stale after a target, relink, or profile configuration change. Run Verify live site again.`,
			);
		} else {
			dom.staleNoteEl.hidden = true;
			dom.staleNoteEl.setText('');
		}

		dom.liveLinkEl.hidden = true;
		dom.liveLinkEl.removeAttribute('href');
		dom.liveMetaEl.hidden = true;
		dom.liveMetaEl.setText('');
		dom.liveCalloutEl.hidden = true;
		dom.liveCalloutEl.setText('');
		dom.liveCalloutEl.removeAttribute('data-severity');
		dom.livePendingEl.hidden = true;
		dom.livePendingEl.setText('');

		if (isFreshLiveSession || isFreshHydrated) {
			const envUrl = liveResult?.environmentUrl ?? persistedEvidence?.environmentUrl;
			if (envUrl !== undefined && validateSiteOriginUrl(siteOriginUrl).ok) {
				const envCheck = validateEnvironmentUrl(envUrl, siteOriginUrl, siteBase);
				if (envCheck.ok) {
					dom.liveLinkEl.hidden = false;
					dom.liveLinkEl.href = envCheck.url;
				}
			}
			const commitSha = liveResult?.expectedCommitSha ?? persistedEvidence?.commitSha ?? '';
			const treeVerified = liveResult?.treeShaVerified ?? persistedEvidence?.treeShaVerified ?? false;
			const verifiedAt = persistedEvidence?.verifiedAt ?? liveResult?.verifiedAt;
			const releaseId = liveResult?.observedReleaseId ?? persistedEvidence?.observedReleaseId;
			const metaParts = [
				`Verified ${commitSha.slice(0, 8)}`.trim(),
				treeVerified ? 'tree verified' : 'commit verified (beacon omitted tree hash)',
			];
			if (verifiedAt) {
				metaParts.push(verifiedAt);
			}
			if (releaseId) {
				metaParts.push(`release ${sanitizeDisplayText(releaseId, 64)}`);
			}
			if (snapshot.verifiedSource === 'persisted') {
				metaParts.push('saved locally');
			}
			dom.liveMetaEl.hidden = false;
			dom.liveMetaEl.setText(metaParts.join(' · '));
		}

		if (snapshot.persistenceStatus === 'failed' && liveResult?.status === 'verified-live') {
			dom.liveCalloutEl.hidden = false;
			dom.liveCalloutEl.setAttribute('data-severity', 'warning');
			dom.liveCalloutEl.setText(
				`Session only — failed to save locally: ${sanitizeDisplayText(snapshot.persistenceWarning ?? 'Unknown write error', 220)}.`,
			);
			return;
		}

		if (isFreshLiveSession || isFreshHydrated || !liveResult) {
			return;
		}

		if (
			liveResult.status === 'deployment-failed'
			|| liveResult.status === 'superseded'
			|| liveResult.status === 'verification-mismatch'
			|| liveResult.status === 'permission-missing'
			|| liveResult.status === 'unavailable'
		) {
			const calloutText = buildLiveCalloutText(liveResult);
			dom.liveCalloutEl.hidden = false;
			dom.liveCalloutEl.setAttribute(
				'data-severity',
				liveResult.status === 'deployment-failed' || liveResult.status === 'verification-mismatch'
					? 'error'
					: 'warning',
			);
			dom.liveCalloutEl.setText(
				snapshot.persistenceStatus === 'failed'
					? `${calloutText} Previous save error: ${sanitizeDisplayText(snapshot.persistenceWarning ?? 'Unknown write error', 160)}.`
					: calloutText,
			);
			return;
		}

		if (liveResult.status === 'pending-deployment' && liveResult.message) {
			dom.livePendingEl.hidden = false;
			dom.livePendingEl.setText(sanitizeDisplayText(liveResult.message, 220));
		}
	}

	private renderHeader(container: HTMLElement, state: WorkflowViewState): void {
		const header = container.createDiv({ cls: 'bp-view-header' });
		const metaCol = header.createDiv({ cls: 'bp-header-meta' });

		const titleRow = metaCol.createDiv({ cls: 'bp-header-title-row' });
		const notePath = state.context.activeSourcePath;
		titleRow.createEl('h2', {
			text: notePath ?? 'No active Markdown note',
			cls: 'bp-view-title bp-mono',
		});
		if (notePath !== null) {
			titleRow.createSpan({
				text: 'Source note (read-only)',
				cls: 'bp-badge bp-mono',
			});
		}

		const profile = state.context.profile;
		const profileSummary = profile !== null && isValidGitHubRepoSlug(profile.targetRepo)
			? `${profile.profileId} · ${profile.targetRepo}@${profile.targetBranch} · ${profile.publishMode === 'direct' ? 'Direct commit' : 'Pull request mode'}${state.context.hasPat ? '' : ` · Missing token for ${profile.profileId}`}`
			: profile === null && state.context.availableProfiles.length > 0
				? 'No active profile selected'
				: 'Repository profile not configured';
		metaCol.createDiv({ text: profileSummary, cls: 'bp-profile-summary' });

		this.renderProfileSwitcher(metaCol, state);

		const actionCol = header.createDiv({ cls: 'bp-actions-col' });
		const actionRow = actionCol.createDiv({ cls: 'bp-actions' });
		const primary = this.resolvePrimaryAction(state);

		const primaryBtn = actionRow.createEl('button', {
			text: primary.label,
			cls: primary.warning
				? 'bp-button mod-warning'
				: 'bp-button bp-button--primary mod-cta',
		});
		primaryBtn.type = 'button';
		primaryBtn.disabled = primary.disabled;
		primaryBtn.addEventListener('click', () => {
			if (!primary.disabled) {
				primary.onClick();
			}
		});

		if (notePath !== null && profile !== null) {
			const relinkBtn = actionRow.createEl('button', {
				text: 'Relink...',
				cls: 'bp-button',
			});
			relinkBtn.type = 'button';
			relinkBtn.disabled = state.kind === 'preparing'
				|| state.kind === 'publishing'
				|| state.kind === 'reconciling'
				|| state.context.existingRecord?.pendingPublish !== undefined;
			relinkBtn.addEventListener('click', () => {
				this.openRelinkModal(
					profile.profileId,
					notePath,
					state.context.existingRecord?.remotePath ?? '',
				);
			});
		}

		const batchState = this.coordinator.getBatchState();
		const batchBtn = actionRow.createEl('button', {
			text: 'Batch publish...',
			cls: 'bp-button',
		});
		batchBtn.type = 'button';
		const batchDisabledReason = resolveBatchButtonDisabledReason(state, batchState);
		batchBtn.disabled = batchDisabledReason !== null;
		batchBtn.addEventListener('click', () => {
			if (batchDisabledReason === null) {
				this.openBatchPublishModal();
			}
		});
		if (profile === null || !isValidGitHubRepoSlug(profile.targetRepo) || !state.context.hasPat) {
			const settingsBtn = actionRow.createEl('button', {
				text: 'Open settings',
				cls: 'bp-button',
			});
			settingsBtn.type = 'button';
			settingsBtn.addEventListener('click', () => {
				this.onOpenSettings();
			});
		}

		if (primary.disabled && primary.disabledReason) {
			const disabledReasonEl = actionCol.createEl('p', {
				text: primary.disabledReason,
				cls: 'bp-disabled-reason',
			});
			disabledReasonEl.id = 'bp-primary-action-disabled-reason';
			primaryBtn.setAttribute('aria-describedby', 'bp-primary-action-disabled-reason');
		}

		if (batchDisabledReason !== null) {
			const batchReasonEl = actionCol.createEl('p', {
				text: batchDisabledReason,
				cls: 'bp-disabled-reason',
			});
			batchReasonEl.id = 'bp-batch-action-disabled-reason';
			batchBtn.setAttribute('aria-describedby', batchReasonEl.id);
		}
	}

	private renderBatchStatusBanner(container: HTMLElement, batchState: BatchWorkflowState): void {
		if (batchState.kind === 'idle') {
			return;
		}
		const isUrgent = batchState.kind === 'reconciliation-required'
			|| batchState.kind === 'error'
			|| batchState.kind === 'stale'
			|| batchState.kind === 'index-corrupted';
		const banner = container.createDiv({
			cls: isUrgent ? 'bp-banner bp-banner--warning bp-batch-banner' : 'bp-banner bp-banner--accent bp-batch-banner',
		});
		banner.setAttribute('aria-live', isUrgent ? 'assertive' : 'polite');
		const summaryText = batchState.kind === 'preparing'
			? `Batch pre-flight running (${batchState.currentIndex}/${batchState.totalCount}).`
			: batchState.kind === 'publishing'
				? 'Batch publish in progress on GitHub.'
				: batchState.kind === 'reconciling'
					? 'Reconciling pending batch publish...'
					: batchState.kind === 'reconciliation-required'
						? `Batch publish requires reconciliation across ${batchState.pendingRecords.length} notes.`
						: batchState.kind === 'completed'
							? `Batch publish recorded (${batchState.outcome.publishedRemotePaths.length} notes).`
							: batchState.kind === 'review-ready'
								? 'Batch review is ready.'
								: batchState.kind === 'confirming'
									? 'Batch confirmation is active.'
									: batchState.kind === 'stale'
										? 'Batch publish aborted due to changed files.'
										: batchState.kind === 'index-corrupted'
											? 'Local publication index is locked.'
											: `Batch publish did not complete: ${sanitizeDisplayText(batchState.summary, 180)}`;
		banner.createSpan({ text: summaryText });
		const openBtn = banner.createEl('button', {
			text: 'Open batch publish...',
			cls: 'bp-button',
		});
		openBtn.type = 'button';
		openBtn.addEventListener('click', () => {
			this.openBatchPublishModal();
		});
	}

	private openBatchPublishModal(): void {
		if (this.modalOpen) {
			return;
		}
		this.modalOpen = true;
		const profileId = this.coordinator.getState().context.profile?.profileId ?? null;
		const modal = new BatchPublishModal(this.app, this.coordinator, this.vault, () => {
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			this.modalOpen = false;
		});
		this.activeWorkflowModal = modal;
		this.activeModalProfileId = profileId;
		try {
			modal.open();
		} catch (error: unknown) {
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			this.modalOpen = false;
			new Notice(sanitizeErrorSummary(error));
		}
	}

	private renderProfileSwitcher(parent: HTMLElement, state: WorkflowViewState): void {
		const wrapper = parent.createDiv({ cls: 'bp-profile-switcher' });
		const selectId = `bp-workspace-profile-select-${this.truthRailInstanceId}`;
		const reasonId = `bp-profile-switcher-reason-${this.truthRailInstanceId}`;

		const label = wrapper.createEl('label', {
			text: 'Site profile',
			cls: 'bp-profile-switcher-label',
		});
		label.htmlFor = selectId;

		const selectEl = wrapper.createEl('select', {
			cls: 'dropdown bp-select bp-profile-switcher-select',
		});
		selectEl.id = selectId;

		const reasonEl = wrapper.createEl('p', {
			cls: 'bp-profile-switcher-reason',
		});
		reasonEl.id = reasonId;
		reasonEl.setAttribute('aria-live', 'polite');
		reasonEl.hidden = true;

		const { settingsCorruptedReason, availableProfiles, profile } = state.context;
		const switchCheck = this.coordinator.canSwitchProfile();

		if (settingsCorruptedReason !== null) {
			const opt = selectEl.createEl('option', { text: 'Settings unavailable' });
			opt.value = '';
			selectEl.disabled = true;
			reasonEl.hidden = false;
			reasonEl.setText('Plugin settings are corrupted or unsupported; open settings for details.');
			selectEl.setAttribute('aria-describedby', reasonId);
			return;
		}

		if (availableProfiles.length === 0) {
			const opt = selectEl.createEl('option', { text: 'No profiles configured' });
			opt.value = '';
			selectEl.disabled = true;
			reasonEl.hidden = false;
			reasonEl.setText('Create a site profile in settings to enable switching.');
			selectEl.setAttribute('aria-describedby', reasonId);
			return;
		}

		if (profile === null) {
			const placeholder = selectEl.createEl('option', { text: 'Select a site profile' });
			placeholder.value = '';
		}
		for (const item of availableProfiles) {
			const opt = selectEl.createEl('option', {
				text: `${item.profileId} (${item.targetRepo})`,
			});
			opt.value = item.profileId;
		}
		const previousProfileId = profile?.profileId ?? '';
		selectEl.value = previousProfileId;

		if (!switchCheck.allowed) {
			selectEl.disabled = true;
			reasonEl.hidden = false;
			reasonEl.setText(switchCheck.reason ?? 'Wait for the active workflow step to finish before switching.');
			selectEl.setAttribute('aria-describedby', reasonId);
			return;
		}

		selectEl.addEventListener('change', () => {
			const chosenValue = selectEl.value.length > 0 ? selectEl.value : null;
			reasonEl.hidden = true;
			reasonEl.setText('');
			void this.coordinator.switchProfile(chosenValue).catch((error: unknown) => {
				selectEl.value = previousProfileId;
				reasonEl.hidden = false;
				reasonEl.setText(sanitizeErrorSummary(error));
				selectEl.setAttribute('aria-describedby', reasonId);
			});
		});
	}

	private resolvePrimaryAction(state: WorkflowViewState): PrimaryActionSpec {
		const sourcePath = state.context.activeSourcePath;
		const hasValidSetup = state.context.profile !== null
			&& isValidGitHubRepoSlug(state.context.profile.targetRepo)
			&& state.context.hasPat;

		switch (state.kind) {
			case 'empty':
				return {
					label: 'Prepare publication',
					disabled: true,
					disabledReason: 'Open a Markdown note inside the vault content folder to prepare publication.',
					onClick: () => undefined,
				};
			case 'idle':
			case 'completed':
			case 'error':
				return {
					label: state.kind === 'idle' ? 'Prepare publication' : 'Refresh pre-flight',
					disabled: sourcePath === null || !hasValidSetup,
					disabledReason: !hasValidSetup
						? 'Configure target repository and GitHub token in settings before preparing.'
						: null,
					onClick: () => {
						if (sourcePath !== null) {
							void this.coordinator.prepareCurrentNote(sourcePath);
						}
					},
				};
			case 'unsaved-buffer':
				return {
					label: 'Resolve unsaved note...',
					disabled: false,
					disabledReason: null,
					onClick: () => {
						void this.openUnsavedFlow(state.sourcePath, state.unsavedViews);
					},
				};
			case 'preparing':
			case 'publishing':
			case 'reconciling':
			case 'confirming':
				return {
					label: 'Working...',
					disabled: true,
					disabledReason: 'Wait for the active step to finish before starting another action.',
					onClick: () => undefined,
				};
			case 'preflight-blocked':
				if (state.unresolvedPrivateLinks.length > 0) {
					return {
						label: 'Resolve unpublished links...',
						disabled: false,
						disabledReason: null,
						onClick: () => {
							void this.openPrivateLinkFlow(state);
						},
					};
				}
				return {
					label: 'Refresh pre-flight',
					disabled: !hasValidSetup,
					disabledReason: !hasValidSetup
						? 'Configure target repository and GitHub token in settings before refreshing.'
						: null,
					onClick: () => {
						void this.coordinator.prepareCurrentNote(state.sourcePath);
					},
				};
			case 'review-ready':
				if (state.review.isNoOp) {
					return {
						label: 'Refresh pre-flight',
						disabled: false,
						disabledReason: null,
						onClick: () => {
							void this.coordinator.prepareCurrentNote(state.sourcePath);
						},
					};
				}
				return {
					label: state.review.hasConflict
						? 'Review and confirm overwrite...'
						: 'Review and confirm publication...',
					disabled: state.review.hasConflict && !state.review.explicitOverwriteAcked,
					disabledReason: state.review.hasConflict && !state.review.explicitOverwriteAcked
						? 'Acknowledge remote drift below before opening publication confirmation.'
						: null,
					warning: state.review.hasConflict,
					onClick: () => {
						void this.openConfirmationFlow();
					},
				};
			case 'stale':
				return {
					label: 'Refresh pre-flight',
					disabled: false,
					disabledReason: null,
					onClick: () => {
						void this.coordinator.prepareCurrentNote(state.sourcePath);
					},
				};
			case 'reconciliation-required':
				return {
					label: 'Open reconciliation...',
					disabled: false,
					disabledReason: null,
					onClick: () => {
						this.openReconcileModal(state);
					},
				};
			case 'index-corrupted':
				return {
					label: 'Relink note...',
					disabled: state.context.activeSourcePath === null || state.context.profile === null,
					disabledReason: state.context.activeSourcePath === null || state.context.profile === null
						? 'Select a note with an active profile after repairing the corrupted index file.'
						: null,
					onClick: () => {
						if (state.context.activeSourcePath !== null && state.context.profile !== null) {
							this.openRelinkModal(
								state.context.profile.profileId,
								state.context.activeSourcePath,
								state.context.existingRecord?.remotePath ?? '',
							);
						}
					},
				};
		}
	}

	private renderLiveStatus(container: HTMLElement, state: WorkflowViewState): void {
		const isUrgent = state.kind === 'error'
			|| state.kind === 'stale'
			|| state.kind === 'reconciliation-required'
			|| state.kind === 'index-corrupted';

		const statusWrap = container.createDiv({ cls: 'bp-panel bp-status-bar' });
		statusWrap.setAttribute('aria-live', isUrgent ? 'assertive' : 'polite');

		const statusMeta = resolveStatusDisplay(state);
		const badge = statusWrap.createSpan({ cls: 'bp-status' });
		badge.setAttribute('data-state', statusMeta.dataState);
		badge.setText(statusMeta.label);

		statusWrap.createSpan({ text: statusMeta.detail, cls: 'bp-status-detail' });
	}

	private renderContextBanners(container: HTMLElement, context: WorkflowContextSummary): void {
		if (context.protectedNoteReason) {
			container.createDiv({
				text: context.protectedNoteReason,
				cls: 'bp-banner bp-banner--warning',
			});
		}
		if (context.recoveredFromBackup) {
			container.createDiv({
				text: 'Local publication index recovered automatically from the backup file.',
				cls: 'bp-banner bp-banner--warning',
			});
		}
		if (context.isLegacyV3Settings) {
			container.createDiv({
				text: 'Legacy settings (v3) are loaded in read-only compatibility mode. Upgrade to v4 in settings to enable multi-site profiles.',
				cls: 'bp-banner bp-banner--neutral',
			});
		}
		if (context.legacyQueueWarning) {
			container.createDiv({
				text: context.legacyQueueWarning,
				cls: 'bp-banner bp-banner--neutral',
			});
		}
		if (context.syncAdvisory) {
			container.createDiv({
				text: sanitizeDisplayText(context.syncAdvisory, 320),
				cls: 'bp-banner bp-banner--warning bp-advisory',
			});
		}
		if (context.sourceChangedFromBaseline && context.baselineShaShort) {
			container.createDiv({
				text: `Local source differs from last published baseline (${context.baselineShaShort}). Review changes before preparing an update.`,
				cls: 'bp-banner bp-banner--accent',
			});
		}
	}

	private renderPublicationTrail(container: HTMLElement, state: WorkflowViewState): void {
		const panel = container.createDiv({ cls: 'bp-panel' });
		const head = panel.createDiv({ cls: 'bp-panel-header' });
		head.createEl('h3', { text: 'Publication workflow', cls: 'bp-panel-title' });

		const trail = panel.createEl('ol', { cls: 'bp-publication-trail' });
		const activeStep = resolveActiveTrailStep(state);
		const steps: readonly { readonly title: string; readonly detail: string }[] = [
			{
				title: 'Source snapshot',
				detail: 'Captures read-only Markdown and referenced assets before processing.',
			},
			{
				title: 'Pre-flight checks',
				detail: 'Validates frontmatter, private wikilinks, image metadata, and remote tree state.',
			},
			{
				title: 'Human review and diff',
				detail: 'Compares read-only source against derived Markdown and remote repository content.',
			},
			{
				title: 'Remote delivery on GitHub',
				detail: 'Creates blobs, tree, commit, and branch or pull request only after final confirmation.',
			},
			{
				title: 'Deployment truth notice',
				detail: DEPLOYMENT_TRUTH_NOTICE,
			},
		];

		steps.forEach((step, index) => {
			const li = trail.createEl('li');
			if (index === activeStep) {
				li.setAttribute('data-current', 'true');
			}
			const body = li.createDiv({ cls: 'bp-trail-step' });
			body.createDiv({ text: step.title, cls: 'bp-trail-title' });
			body.createDiv({ text: step.detail, cls: 'bp-trail-detail' });
		});
	}

	private renderStateBody(container: HTMLElement, state: WorkflowViewState): void {
		switch (state.kind) {
			case 'empty': {
				const msg = container.createDiv({ cls: 'bp-state-message' });
				msg.createEl('p', {
					text: state.context.protectedNoteReason
						?? 'Open a Markdown note in your vault to inspect baseline status and prepare publication.',
				});
				return;
			}
			case 'idle': {
				const panel = container.createDiv({ cls: 'bp-panel' });
				panel.createDiv({ cls: 'bp-panel-header' }).createEl('h3', {
					text: 'Baseline status',
					cls: 'bp-panel-title',
				});
				const body = panel.createDiv({ cls: 'bp-panel-body' });
				if (state.context.existingRecord === null) {
					body.createEl('p', {
						text: 'This note has not been published for the active site profile yet. Select prepare publication to capture a snapshot and inspect remote state.',
					});
				} else {
					const rec = state.context.existingRecord;
					const kv = body.createEl('dl', { cls: 'bp-kv-list' });
					appendKv(kv, 'Remote path', rec.remotePath);
					appendKv(kv, 'Last merged hash', rec.lastMergedBlobSha ?? 'None');
					appendKv(kv, 'Last submitted hash', rec.lastSubmittedBlobSha ?? 'None');
					appendKv(
						kv,
						'Open pull request',
						rec.lastPrNumber !== null ? `#${rec.lastPrNumber} (${rec.prBranch ?? ''})` : 'None',
					);
				}
				return;
			}
			case 'unsaved-buffer': {
				const panel = container.createDiv({ cls: 'bp-state-message' });
				panel.createEl('h3', { text: 'Unsaved editor views detected', cls: 'bp-panel-title' });
				panel.createEl('p', {
					text: 'Save open note editors before capturing a read-only publication snapshot.',
				});
				const ul = panel.createEl('ul', { cls: 'bp-simple-list' });
				for (const name of state.unsavedViews) {
					ul.createEl('li', { text: name });
				}
				const btn = panel.createEl('button', {
					text: 'Save note and continue',
					cls: 'bp-button mod-cta',
				});
				btn.type = 'button';
				btn.addEventListener('click', () => {
					void this.openUnsavedFlow(state.sourcePath, state.unsavedViews);
				});
				return;
			}
			case 'preparing':
			case 'publishing':
			case 'reconciling': {
				const box = container.createDiv({ cls: 'bp-state-message' });
				if (state.kind === 'publishing' && state.progress) {
					box.createEl('p', { text: formatPublishProgressMessage(state.progress) });
					if (state.progress.phase === 'transferring-assets' && state.progress.currentAssetPath) {
						box.createEl('p', {
							text: state.progress.currentAssetPath,
							cls: 'bp-mono bp-muted',
						});
					}
				} else {
					box.createEl('p', {
						text: state.kind === 'preparing'
							? 'Capturing snapshot, checking media, and reading remote repository status...'
							: state.kind === 'publishing'
								? 'Writing blobs, tree, and commit to GitHub...'
								: 'Checking GitHub commit history to reconcile pending publish state...',
					});
				}
				return;
			}
			case 'preflight-blocked': {
				this.renderDiagnosticsSection(container, state.diagnostics);
				if (state.unresolvedPrivateLinks.length > 0) {
					const promptBox = container.createDiv({ cls: 'bp-panel bp-panel--highlight' });
					const body = promptBox.createDiv({ cls: 'bp-panel-body' });
					body.createEl('p', {
						text: `${state.unresolvedPrivateLinks.length} unpublished wikilink(s) need an explicit resolution before continuing.`,
					});
					const btn = body.createEl('button', {
						text: 'Resolve unpublished links...',
						cls: 'bp-button mod-cta',
					});
					btn.type = 'button';
					btn.addEventListener('click', () => {
						void this.openPrivateLinkFlow(state);
					});
				}
				if (state.snapshot && state.processedContent) {
					this.renderReviewGrid(
						container,
						state.snapshot.rawMarkdown,
						state.snapshot.sourceSha256,
						state.processedContent.derivedMarkdown,
						state.processedContent.targetNotePath,
						state.processedAssets,
						[],
						[],
						false,
					);
				}
				return;
			}
			case 'review-ready':
			case 'confirming': {
				this.renderReviewState(container, state.review, state.kind === 'confirming');
				return;
			}
			case 'stale': {
				const alertBox = container.createDiv({ cls: 'bp-state-message' });
				alertBox.setAttribute('role', 'alert');
				if (state.driftedPaths.length === 0) {
					alertBox.createEl('h3', { text: 'Active profile or workflow state changed', cls: 'bp-panel-title' });
					alertBox.createEl('p', {
						text: 'The active site profile or publication state changed before publishing could proceed. Run preflight again.',
					});
				} else {
					alertBox.createEl('h3', { text: 'Source files changed after preparation', cls: 'bp-panel-title' });
					alertBox.createEl('p', {
						text: 'Publication aborted safely before writing to the local index or GitHub because source or asset files changed after snapshot capture.',
					});
					const list = alertBox.createEl('ul', { cls: 'bp-simple-list bp-mono' });
					for (const path of state.driftedPaths) {
						list.createEl('li', { text: path });
					}
				}
				const btn = alertBox.createEl('button', {
					text: 'Refresh pre-flight',
					cls: 'bp-button mod-cta',
				});
				btn.type = 'button';
				btn.addEventListener('click', () => {
					void this.coordinator.prepareCurrentNote(state.sourcePath);
				});
				return;
			}
			case 'reconciliation-required': {
				const box = container.createDiv({ cls: 'bp-state-message' });
				box.setAttribute('role', 'alert');
				box.createEl('h3', { text: 'Pending publication requires reconciliation', cls: 'bp-panel-title' });
				box.createEl('p', { text: state.reason });
				if (state.actionError) {
					box.createEl('p', { text: state.actionError, cls: 'bp-error-inline' });
				}
				const actions = box.createDiv({ cls: 'bp-actions' });
				const retryBtn = actions.createEl('button', {
					text: 'Check GitHub automatically',
					cls: 'bp-button mod-cta',
				});
				retryBtn.type = 'button';
				retryBtn.addEventListener('click', () => {
					void this.coordinator.reconcilePending();
				});

				const manualBtn = actions.createEl('button', {
					text: 'Open manual reconciliation...',
					cls: 'bp-button',
				});
				manualBtn.type = 'button';
				manualBtn.addEventListener('click', () => {
					this.openReconcileModal(state);
				});
				return;
			}
			case 'index-corrupted': {
				const box = container.createDiv({ cls: 'bp-state-message' });
				box.setAttribute('role', 'alert');
				box.createEl('h3', { text: 'Local publication index is locked', cls: 'bp-panel-title' });
				box.createEl('p', {
					text: 'Both the primary and backup local publication index files failed validation. No index files were reset or overwritten.',
				});
				box.createEl('p', { text: `Primary error: ${state.primaryError}`, cls: 'bp-mono' });
				if (state.backupError) {
					box.createEl('p', { text: `Backup error: ${state.backupError}`, cls: 'bp-mono' });
				}
				if (state.actionError) {
					box.createEl('p', { text: state.actionError, cls: 'bp-error-inline' });
				}
				return;
			}
			case 'completed': {
				this.renderCompletedState(container, state.result);
				return;
			}
			case 'error': {
				const box = container.createDiv({ cls: 'bp-state-message' });
				box.setAttribute('role', 'alert');
				box.createEl('h3', { text: 'Publication did not complete', cls: 'bp-panel-title' });
				box.createEl('p', { text: state.summary });
				box.createEl('p', { text: state.unchangedMessage, cls: 'bp-muted' });
				return;
			}
		}
	}

	private renderReviewState(
		container: HTMLElement,
		review: PreparedReviewData,
		isConfirming: boolean,
	): void {
		if (review.isNoOp) {
			container.createDiv({
				text: 'Remote repository files already match the derived Markdown and processed assets. No commit is required.',
				cls: 'bp-banner bp-banner--success',
			});
		}

		if (review.targetAdvancementNotice) {
			container.createDiv({
				text: 'Target branch advanced on GitHub after the pull request was opened; review changes carefully.',
				cls: 'bp-banner bp-banner--warning',
			});
		}

		if (review.remoteSync.kind === 'ready-direct' && review.remoteSync.openPrAdvisory) {
			container.createDiv({
				text: sanitizeDisplayText(review.remoteSync.openPrAdvisory, 320),
				cls: 'bp-banner bp-banner--warning bp-advisory',
			});
		}

		if (review.migration !== null) {
			this.renderMigrationPanel(container, review.migration, isConfirming);
		}

		if (review.hasConflict) {
			const conflictPanel = container.createDiv({ cls: 'bp-confirmation' });
			conflictPanel.createEl('h3', { text: 'Remote baseline difference detected', cls: 'bp-panel-title' });
			conflictPanel.createEl('p', {
				text: review.conflictReason ?? 'Remote content differs from the expected baseline.',
			});
			const ackLabel = conflictPanel.createEl('label', { cls: 'bp-checkbox-row' });
			const checkbox = ackLabel.createEl('input');
			checkbox.type = 'checkbox';
			checkbox.checked = review.explicitOverwriteAcked;
			checkbox.disabled = isConfirming;
			checkbox.addEventListener('change', () => {
				this.coordinator.setConflictOverwriteAcknowledged(checkbox.checked);
			});
			ackLabel.createSpan({
				text: 'Acknowledge remote drift and enable overwrite confirmation',
			});
		}

		this.renderDiagnosticsSection(container, review.diagnostics);

		const showOpenPrDiff = review.remoteSync.kind === 'ready-pr' && review.remoteSync.existingOpenPr !== null;
		this.renderReviewGrid(
			container,
			review.snapshot.rawMarkdown,
			review.snapshot.sourceSha256,
			review.processedContent.derivedMarkdown,
			review.processedContent.targetNotePath,
			review.processedAssets,
			review.reusableAssetPaths,
			review.remoteDiffLines,
			review.hasConflict || showOpenPrDiff || review.remoteDiffLines.length > 0,
		);
	}

	private renderMigrationPanel(
		container: HTMLElement,
		migration: PreparedPathMigration,
		isConfirming: boolean,
	): void {
		const safeOld = stripBidiAndControlChars(migration.oldRemotePath);
		const safeNew = stripBidiAndControlChars(migration.newRemotePath);
		const panel = container.createDiv({ cls: 'bp-panel bp-migration-box' });
		const body = panel.createDiv({ cls: 'bp-panel-body' });
		body.createEl('p', {
			text: `Remote path migration detected: ${safeOld} -> ${safeNew}`,
			cls: 'bp-mono bp-migration-header',
		});
		body.createEl('p', {
			text: `Old remote file status: ${formatOldRemoteFileStatusText(migration.oldFileStatus)}`,
			cls: 'bp-muted',
		});

		const fieldset = body.createEl('fieldset', { cls: 'bp-migration-fieldset' });
		fieldset.createEl('legend', {
			text: 'Old remote file cleanup',
			cls: 'bp-field-label',
		});

		const radioName = `bp-migration-disposition-${this.truthRailInstanceId}`;
		const keepLabel = fieldset.createEl('label', { cls: 'bp-radio-row' });
		const keepRadio = keepLabel.createEl('input');
		keepRadio.type = 'radio';
		keepRadio.name = radioName;
		keepRadio.value = 'keep-old';
		keepRadio.checked = migration.oldPathDisposition === 'keep-old';
		keepRadio.disabled = isConfirming;
		keepRadio.addEventListener('change', () => {
			if (keepRadio.checked) {
				this.coordinator.setMigrationDeleteOldFile(false);
			}
		});
		keepLabel.createSpan({ text: 'Keep old remote file' });

		const deleteLabel = fieldset.createEl('label', { cls: 'bp-radio-row' });
		const deleteRadio = deleteLabel.createEl('input');
		deleteRadio.type = 'radio';
		deleteRadio.name = radioName;
		deleteRadio.value = 'delete-old';
		deleteRadio.checked = migration.oldPathDisposition === 'delete-old';
		const deleteDisabled = !migration.deleteOldEligible || isConfirming;
		deleteRadio.disabled = deleteDisabled;
		deleteRadio.addEventListener('change', () => {
			if (deleteRadio.checked) {
				this.coordinator.setMigrationDeleteOldFile(true);
			}
		});
		deleteLabel.createSpan({ text: 'Delete old remote file in the same commit' });

		const reasonText = !migration.deleteOldEligible
			? migration.deleteOldIneligibleReason
			: isConfirming
				? 'Confirmation dialog is open.'
				: null;
		if (reasonText !== null) {
			const reasonId = `bp-migration-delete-reason-${this.truthRailInstanceId}`;
			const reasonEl = fieldset.createEl('p', {
				text: reasonText,
				cls: 'bp-disabled-reason',
			});
			reasonEl.id = reasonId;
			deleteRadio.setAttribute('aria-describedby', reasonId);
		}

		body.createEl('p', {
			text: 'Deletion removes only the tracked old Markdown file. Previously published media assets are not deleted.',
			cls: 'bp-muted bp-migration-note',
		});
	}

	private renderDiagnosticsSection(
		container: HTMLElement,
		diagnostics: readonly PreflightDiagnosticItem[],
	): void {
		if (diagnostics.length === 0) {
			return;
		}
		const panel = container.createDiv({ cls: 'bp-panel bp-diagnostics' });
		panel.createDiv({ cls: 'bp-panel-header' }).createEl('h3', {
			text: 'Pre-flight diagnostics',
			cls: 'bp-panel-title',
		});
		const body = panel.createDiv({ cls: 'bp-panel-body bp-diag-groups' });

		const groups: readonly { readonly severity: PreflightDiagnosticItem['severity']; readonly title: string }[] = [
			{ severity: 'blocking', title: 'Blocking' },
			{ severity: 'decision-required', title: 'Decision required' },
			{ severity: 'advisory', title: 'Advisory' },
		];

		for (const group of groups) {
			const items = diagnostics.filter((item) => item.severity === group.severity);
			if (items.length === 0) {
				continue;
			}
			const groupEl = body.createDiv({ cls: `bp-diag-group bp-diag-group--${group.severity}` });
			groupEl.createEl('h4', {
				text: `${group.title} (${items.length})`,
				cls: 'bp-diag-group-title',
			});
			const list = groupEl.createEl('ul', { cls: 'bp-diag-list' });
			for (const item of items) {
				const li = list.createEl('li', { cls: 'bp-diag-item' });
				li.createSpan({ text: `[${group.title}] `, cls: 'bp-diag-severity' });
				li.createSpan({ text: item.code, cls: 'bp-code bp-diag-code' });
				if (item.line !== undefined) {
					li.createSpan({ text: ` line ${item.line}`, cls: 'bp-muted bp-mono' });
				}
				if (item.vaultPath !== undefined) {
					li.createSpan({ text: ` (${item.vaultPath})`, cls: 'bp-muted bp-mono' });
				}
				li.createDiv({ text: item.message, cls: 'bp-diag-message' });
			}
		}
	}

	private renderReviewGrid(
		container: HTMLElement,
		rawMarkdown: string,
		sourceSha256: string,
		derivedMarkdown: string,
		targetNotePath: PosixRelativePath,
		processedAssets: readonly GitPublishAssetEntry[],
		reusableAssetPaths: readonly PosixRelativePath[],
		diffLines: readonly DiffLine[],
		showDiffPane: boolean,
	): void {
		const grid = container.createDiv({ cls: 'bp-review-grid' });

		const sourcePane = grid.createDiv({ cls: 'bp-review-pane' });
		sourcePane.setAttribute('data-readonly', 'true');
		const sourceHead = sourcePane.createDiv({ cls: 'bp-panel-header' });
		sourceHead.createEl('h3', { text: 'Source snapshot (read-only)', cls: 'bp-panel-title' });
		sourceHead.createSpan({ text: `Hash ${sourceSha256.slice(0, 8)}`, cls: 'bp-badge bp-mono' });
		const sourcePre = sourcePane.createEl('pre', { cls: 'bp-pre' });
		sourcePre.textContent = rawMarkdown;

		const derivedPane = grid.createDiv({ cls: 'bp-review-pane' });
		const derivedHead = derivedPane.createDiv({ cls: 'bp-panel-header' });
		derivedHead.createEl('h3', { text: 'Derived public copy', cls: 'bp-panel-title' });
		derivedHead.createSpan({ text: targetNotePath, cls: 'bp-badge bp-mono' });
		derivedPane.createEl('p', {
			text: 'Preview shows derived Markdown and frontmatter only — not live site HTML rendering.',
			cls: 'bp-preview-disclaimer',
		});
		const derivedPre = derivedPane.createEl('pre', { cls: 'bp-pre' });
		derivedPre.textContent = derivedMarkdown;

		if (processedAssets.length > 0) {
			const assetPanel = container.createDiv({ cls: 'bp-panel' });
			assetPanel.createDiv({ cls: 'bp-panel-header' }).createEl('h3', {
				text: `Processed assets (${processedAssets.length})`,
				cls: 'bp-panel-title',
			});
			const tableWrap = assetPanel.createDiv({ cls: 'bp-table-wrap' });
			const table = tableWrap.createEl('table', { cls: 'bp-table' });
			const thead = table.createEl('thead');
			const reusableSet = new Set<string>(reusableAssetPaths);
			const headRow = thead.createEl('tr');
			headRow.createEl('th', { text: 'Source asset', attr: { scope: 'col' } });
			headRow.createEl('th', { text: 'Target path', attr: { scope: 'col' } });
			headRow.createEl('th', { text: 'Transform', attr: { scope: 'col' } });
			headRow.createEl('th', { text: 'Delivery', attr: { scope: 'col' } });
			headRow.createEl('th', { text: 'Blob hash', attr: { scope: 'col' } });

			const tbody = table.createEl('tbody');
			for (const asset of processedAssets) {
				const row = tbody.createEl('tr');
				row.createEl('td', { text: asset.sourceVaultPath, cls: 'bp-mono' });
				row.createEl('td', { text: asset.targetRepoPath, cls: 'bp-mono' });
				row.createEl('td', {
					text: asset.transformKind === 'lossless-strip'
						? 'Lossless strip'
						: asset.iccRetained
							? 'Oriented re-encode'
							: 'Oriented standard RGB re-encode',
				});
				const isReusable = reusableSet.has(asset.targetRepoPath);
				const deliveryCell = row.createEl('td');
				deliveryCell.createSpan({
					text: isReusable ? 'Reuse existing blob' : 'Upload new blob',
					cls: isReusable ? 'bp-badge bp-badge--reuse' : 'bp-badge',
				});
				row.createEl('td', { text: asset.gitBlobSha1.slice(0, 10), cls: 'bp-mono' });
			}
		}

		if (showDiffPane && diffLines.length > 0) {
			const diffPanel = container.createDiv({ cls: 'bp-panel' });
			diffPanel.createDiv({ cls: 'bp-panel-header' }).createEl('h3', {
				text: 'Remote vs derived diff',
				cls: 'bp-panel-title',
			});
			const diffBox = diffPanel.createEl('pre', { cls: 'bp-diff' });
			for (const line of diffLines) {
				const prefix = line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '  ';
				const lineEl = diffBox.createDiv({ cls: `bp-diff-line bp-diff-line--${line.kind}` });
				lineEl.textContent = `${prefix}${line.text}`;
			}
		}
	}

	private renderCompletedState(container: HTMLElement, result: CompletedPublishOutcome): void {
		const panel = container.createDiv({ cls: 'bp-panel' });
		panel.createDiv({ cls: 'bp-panel-header' }).createEl('h3', {
			text: result.outcome === 'unchanged-noop' ? 'No remote changes needed' : 'GitHub operation recorded',
			cls: 'bp-panel-title',
		});
		const body = panel.createDiv({ cls: 'bp-panel-body' });

		if (result.outcome === 'unchanged-noop') {
			body.createEl('p', { text: result.summary });
			const kv = body.createEl('dl', { cls: 'bp-kv-list' });
			appendKv(kv, 'Remote path', result.remotePath);
			if (result.assetTransfer && result.assetTransfer.totalAssets > 0) {
				appendKv(
					kv,
					'Asset transfer',
					`Uploaded ${result.assetTransfer.uploadedAssets}, reused ${result.assetTransfer.reusedAssets} of ${result.assetTransfer.totalAssets}`,
				);
			}
			return;
		}

		if (result.outcome === 'committed-direct') {
			const kv = body.createEl('dl', { cls: 'bp-kv-list' });
			appendKv(kv, 'Remote path', result.remotePath);
			if (result.migration !== undefined) {
				appendKv(kv, 'Migration', formatCompletedMigrationText(result.migration, false));
			}
			appendKv(kv, 'Commit hash', result.commitSha);
			appendKv(kv, 'Blob hash', result.publishedBlobSha);
			if (result.assetTransfer && result.assetTransfer.totalAssets > 0) {
				appendKv(
					kv,
					'Asset transfer',
					`Uploaded ${result.assetTransfer.uploadedAssets}, reused ${result.assetTransfer.reusedAssets} of ${result.assetTransfer.totalAssets}`,
				);
			}
			if (result.commitUrl && isSafeGitHubRepoUrl(result.commitUrl, result.updatedRecord.targetRepo)) {
				const link = body.createEl('a', { text: 'View commit on GitHub', cls: 'bp-link' });
				link.href = result.commitUrl;
				link.target = '_blank';
				link.rel = 'noopener noreferrer';
			}
		} else if (result.outcome === 'committed-pr') {
			const kv = body.createEl('dl', { cls: 'bp-kv-list' });
			appendKv(kv, 'Remote path', result.remotePath);
			if (result.migration !== undefined) {
				appendKv(kv, 'Migration', formatCompletedMigrationText(result.migration, true));
			}
			appendKv(kv, 'Pull request', `#${result.prNumber}`);
			appendKv(kv, 'Branch', result.prBranch);
			appendKv(kv, 'Commit hash', result.commitSha);
			if (result.assetTransfer && result.assetTransfer.totalAssets > 0) {
				appendKv(
					kv,
					'Asset transfer',
					`Uploaded ${result.assetTransfer.uploadedAssets}, reused ${result.assetTransfer.reusedAssets} of ${result.assetTransfer.totalAssets}`,
				);
			}
			if (result.prUrl && isSafeGitHubRepoUrl(result.prUrl, result.updatedRecord.targetRepo)) {
				const link = body.createEl('a', { text: 'View pull request on GitHub', cls: 'bp-link' });
				link.href = result.prUrl;
				link.target = '_blank';
				link.rel = 'noopener noreferrer';
			}
		} else {
			body.createEl('p', { text: result.summary });
			body.createDiv({ text: `Remote path: ${result.remotePath}`, cls: 'bp-mono' });
			if (result.migration !== undefined) {
				const isOpenPrReconcile = result.updatedRecord?.lastPrNumber !== null
					&& result.updatedRecord?.lastPrNumber !== undefined;
				body.createDiv({
					text: `Migration: ${formatCompletedMigrationText(result.migration, isOpenPrReconcile)}`,
					cls: 'bp-mono bp-migration-header',
				});
			}
		}

		body.createDiv({
			text: result.deploymentTruthNotice,
			cls: 'bp-banner bp-banner--neutral',
		});
	}

	private async openUnsavedFlow(sourcePath: PosixRelativePath, unsavedViews: readonly string[]): Promise<void> {
		if (this.modalOpen) {
			return;
		}
		this.modalOpen = true;
		const profileId = this.coordinator.getState().context.profile?.profileId ?? null;
		try {
			const shouldSave = await new Promise<boolean>((resolve) => {
				const modal = new UnsavedBufferModal(this.app, sourcePath, unsavedViews, resolve);
				this.activeWorkflowModal = modal;
				this.activeModalProfileId = profileId;
				modal.open();
			});
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			if (shouldSave) {
				await this.coordinator.saveUnsavedAndContinue(sourcePath);
			}
		} finally {
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			this.modalOpen = false;
		}
	}

	private async openPrivateLinkFlow(
		state: Extract<WorkflowViewState, { readonly kind: 'preflight-blocked' }>,
	): Promise<void> {
		if (this.modalOpen) {
			return;
		}
		this.modalOpen = true;
		const profileId = state.context.profile?.profileId ?? null;
		try {
			const chosen = await new Promise<Readonly<Record<string, UnresolvedRefAction>> | null>((resolve) => {
				const modal = new PrivateLinkResolutionModal(
					this.app,
					state.unresolvedPrivateLinks,
					state.appliedResolutions,
					resolve,
				);
				this.activeWorkflowModal = modal;
				this.activeModalProfileId = profileId;
				modal.open();
			});
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			if (chosen !== null) {
				await this.coordinator.resolvePrivateReferences(chosen);
			}
		} finally {
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			this.modalOpen = false;
		}
	}

	private async openConfirmationFlow(): Promise<void> {
		if (this.modalOpen) {
			return;
		}
		this.modalOpen = true;
		try {
			const summary = await this.coordinator.requestConfirmation();
			const latest = this.coordinator.getState();
			if (latest.kind !== 'confirming' || latest.context.profile?.profileId !== summary.profileId) {
				return;
			}
			const outcome = await new Promise<ConfirmationModalOutcome | null>((resolve) => {
				const modal = new PublicationConfirmModal(this.app, summary, resolve);
				this.activeWorkflowModal = modal;
				this.activeModalProfileId = summary.profileId;
				modal.open();
			});
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			if (outcome === null) {
				this.coordinator.cancelConfirmation();
				return;
			}
			const nextState = await this.coordinator.executeConfirmedPublish(
				summary.session.sessionId,
				outcome.commitMessage,
				outcome.prTitle,
				outcome.deleteOldRemotePathAcked,
				outcome.acknowledgedSafetyFindingIds,
			);
			if (nextState.kind === 'completed') {
				new Notice('GitHub publication update finished.');
			} else if (nextState.kind === 'reconciliation-required') {
				new Notice('Publication status is uncertain; open reconciliation to verify.');
			}
		} catch (error: unknown) {
			new Notice(sanitizeErrorSummary(error));
		} finally {
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			this.modalOpen = false;
		}
	}

	private openReconcileModal(
		state: Extract<WorkflowViewState, { readonly kind: 'reconciliation-required' }>,
	): void {
		if (this.modalOpen) {
			return;
		}
		this.modalOpen = true;
		const profileId = state.context.profile?.profileId ?? 'Unknown';
		const rawProfileId = state.context.profile?.profileId ?? null;
		this.activeModalProfileId = rawProfileId;
		void this.coordinator
			.getSiblingPendingCount(state.pendingPublish, rawProfileId ?? '')
			.then(
				(siblingCount) => {
					if (!this.modalOpen || (this.coordinator.getState().context.profile?.profileId ?? null) !== rawProfileId) {
						this.activeModalProfileId = null;
						this.modalOpen = false;
						return;
					}
					const modal = new TimeoutReconcileModal(
						this.app,
						profileId,
						state.pendingPublish,
						state.reason,
						state.historyUrl,
						state.pagesFetched,
						state.commitsScanned,
						{
							onBindCommitSha: async (commitSha) => {
								const updated = await this.coordinator.manualBindCommitSha(commitSha);
								if (updated.kind === 'reconciliation-required' && updated.actionError) {
									return updated.actionError;
								}
								return null;
							},
							onConfirmNotLanded: async () => {
								const updated = await this.coordinator.manualConfirmNotLanded();
								if (updated.kind === 'reconciliation-required' && updated.actionError) {
									return updated.actionError;
								}
								return null;
							},
						},
						() => {
							this.activeWorkflowModal = null;
							this.activeModalProfileId = null;
							this.modalOpen = false;
						},
						siblingCount > 1 ? siblingCount : undefined,
					);
					this.activeWorkflowModal = modal;
					this.activeModalProfileId = rawProfileId;
					try {
						modal.open();
					} catch (error: unknown) {
						this.activeWorkflowModal = null;
						this.activeModalProfileId = null;
						this.modalOpen = false;
						new Notice(sanitizeErrorSummary(error));
					}
				},
				(error: unknown) => {
					this.activeWorkflowModal = null;
					this.activeModalProfileId = null;
					this.modalOpen = false;
					new Notice(sanitizeErrorSummary(error));
				},
			);
	}

	private openRelinkModal(
		profileId: string,
		localPath: PosixRelativePath,
		initialRemotePath: string,
	): void {
		if (this.modalOpen) {
			return;
		}
		this.modalOpen = true;
		const modal = new ManualRelinkModal(
			this.app,
			profileId,
			localPath,
			initialRemotePath,
			async (submission) => {
				const next = await this.coordinator.manualRelink(
					submission.remotePath,
					submission.recoveredMergedBlobSha,
				);
				if (next.kind === 'index-corrupted' && next.actionError) {
					return next.actionError;
				}
				if (next.kind === 'error') {
					return next.summary;
				}
				return null;
			},
			() => {
				this.activeWorkflowModal = null;
				this.activeModalProfileId = null;
				this.modalOpen = false;
			},
		);
		this.activeWorkflowModal = modal;
		this.activeModalProfileId = profileId;
		try {
			modal.open();
		} catch (error: unknown) {
			this.activeWorkflowModal = null;
			this.activeModalProfileId = null;
			this.modalOpen = false;
			new Notice(sanitizeErrorSummary(error));
		}
	}
}

function resolveBatchButtonDisabledReason(
	state: WorkflowViewState,
	batchState: BatchWorkflowState,
): string | null {
	if (batchState.kind === 'preparing' || batchState.kind === 'publishing' || batchState.kind === 'reconciling') {
		return null;
	}
	if (state.kind === 'index-corrupted' || batchState.kind === 'index-corrupted') {
		return 'Repair the corrupted local publication index before batch publishing.';
	}
	if (
		state.kind === 'preparing'
		|| state.kind === 'confirming'
		|| state.kind === 'publishing'
		|| state.kind === 'reconciling'
		|| state.kind === 'reconciliation-required'
	) {
		return 'Finish or reconcile the active single-note step before starting a batch publish.';
	}
	const hasValidSetup = state.context.profile !== null
		&& isValidGitHubRepoSlug(state.context.profile.targetRepo)
		&& state.context.hasPat;
	if (!hasValidSetup && batchState.kind === 'idle') {
		return 'Configure target repository and GitHub token in settings before batch publishing.';
	}
	return null;
}

function resolveStatusDisplay(state: WorkflowViewState): {
	readonly label: string;
	readonly dataState: string;
	readonly detail: string;
} {
	switch (state.kind) {
		case 'empty':
			return {
				label: 'Idle (no note)',
				dataState: 'idle',
				detail: 'Select a Markdown note to review publication readiness.',
			};
		case 'idle':
			return {
				label: 'Idle',
				dataState: 'idle',
				detail: 'Ready to prepare snapshot and remote sync check.',
			};
		case 'unsaved-buffer':
			return {
				label: 'Action needed (unsaved buffer)',
				dataState: 'needs-human-intervention',
				detail: `${state.unsavedViews.length} open editor view(s) have unsaved changes.`,
			};
		case 'preparing':
			return {
				label: 'Preparing',
				dataState: 'producing',
				detail: 'Capturing snapshot, checking assets, and querying GitHub.',
			};
		case 'preflight-blocked':
			return {
				label: 'Pre-flight blocked',
				dataState: 'awaiting-human-review',
				detail: `${state.diagnostics.filter((d) => d.severity !== 'advisory').length} issue(s) must be resolved before confirmation.`,
			};
		case 'review-ready':
			return {
				label: state.review.isNoOp
					? 'Unchanged (no-op)'
					: state.review.hasConflict
						? 'Conflict review required'
						: 'Ready for confirmation',
				dataState: state.review.hasConflict ? 'needs-human-intervention' : 'awaiting-publish-confirmation',
				detail: state.review.isNoOp
					? 'Remote matches local output.'
					: state.review.hasConflict
						? 'Review diff and acknowledge overwrite before confirming.'
						: 'Review source, derived Markdown, and assets before confirming.',
			};
		case 'confirming':
			return {
				label: 'Awaiting confirmation',
				dataState: 'awaiting-publish-confirmation',
				detail: 'Confirmation dialog is open.',
			};
		case 'publishing':
			return {
				label: 'Publishing to GitHub',
				dataState: 'producing',
				detail: state.progress
					? formatPublishProgressMessage(state.progress)
					: 'Sending blobs, tree, and commit.',
			};
		case 'stale':
			return {
				label: 'Stale snapshot aborted',
				dataState: 'needs-human-intervention',
				detail: 'Files changed after preview; refresh preparation before publishing.',
			};
		case 'reconciling':
			return {
				label: 'Reconciling',
				dataState: 'producing',
				detail: 'Inspecting GitHub commit history for pending intent.',
			};
		case 'reconciliation-required':
			return {
				label: 'Reconciliation required',
				dataState: 'needs-human-intervention',
				detail: 'Verify on GitHub whether the pending commit landed.',
			};
		case 'index-corrupted':
			return {
				label: 'Index locked (corrupted)',
				dataState: 'error',
				detail: 'Primary and backup local index files failed validation.',
			};
		case 'completed':
			return {
				label: state.result.outcome === 'unchanged-noop' ? 'Unchanged' : 'Published to GitHub',
				dataState: 'published',
				detail: state.result.outcome === 'unchanged-noop'
					? 'No GitHub write was required.'
					: 'GitHub branch or pull request updated.',
			};
		case 'error':
			return {
				label: 'Error',
				dataState: 'error',
				detail: state.summary,
			};
	}
}

function resolveActiveTrailStep(state: WorkflowViewState): number {
	switch (state.kind) {
		case 'empty':
		case 'idle':
		case 'unsaved-buffer':
		case 'preparing':
		case 'index-corrupted':
			return 0;
		case 'preflight-blocked':
		case 'stale':
			return 1;
		case 'review-ready':
		case 'confirming':
			return 2;
		case 'publishing':
		case 'reconciling':
		case 'reconciliation-required':
		case 'error':
			return 3;
		case 'completed':
			return 4;
	}
}

function formatPublishProgressMessage(progress: PublishProgressEvent): string {
	const total = progress.totalAssets;
	const reused = progress.reusedAssets;
	switch (progress.phase) {
		case 'validating':
			return 'Validating publish payload and confirmation...';
		case 'verifying-base-tree':
			return 'Verifying reusable remote asset blobs in base commit tree...';
		case 'uploading-note':
			return 'Uploading derived Markdown note to GitHub...';
		case 'transferring-assets': {
			const index = progress.currentAssetIndex ?? Math.min(progress.processedAssets + 1, total);
			if (progress.currentAssetAction === 'reuse') {
				return reused > 0
					? `Reusing unchanged image ${index} of ${total} (${reused} reused)...`
					: `Reusing unchanged image ${index} of ${total}...`;
			}
			return reused > 0
				? `Uploading image ${index} of ${total} (${reused} unchanged reused)...`
				: `Uploading image ${index} of ${total}...`;
		}
		case 'creating-tree':
			return 'Creating Git tree on GitHub...';
		case 'creating-commit':
			return 'Creating Git commit on GitHub...';
		case 'updating-ref':
			return 'Updating target branch reference on GitHub...';
		case 'verifying-pr-head':
			return 'Verifying pull request branch head on GitHub...';
		case 'creating-pr':
			return 'Opening pull request on GitHub...';
	}
}

function formatCompletedMigrationText(
	migration: CompletedMigrationSummary,
	isOpenPr: boolean,
): string {
	const safeOld = stripBidiAndControlChars(migration.oldRemotePath);
	const safeNew = stripBidiAndControlChars(migration.newRemotePath);
	const statusText = isOpenPr
		? (migration.oldPathDisposition === 'delete-old'
			? 'old file scheduled for deletion when PR merges'
			: 'old file kept')
		: migration.oldPathDeleted
			? 'old file deleted'
			: migration.oldPathDisposition === 'delete-old'
				? 'old file still present'
				: 'old file kept';
	return `${safeOld} -> ${safeNew} (${statusText})`;
}

function appendKv(dl: HTMLElement, key: string, value: string): void {
	const item = dl.createDiv({ cls: 'bp-kv-item' });
	item.createEl('dt', { text: key, cls: 'bp-kv-key' });
	item.createEl('dd', { text: value, cls: 'bp-kv-value bp-mono' });
}

function shouldShowTruthRail(state: WorkflowViewState): boolean {
	if (state.context.existingRecord === null || state.context.profile === null) {
		return false;
	}
	return (
		state.kind === 'completed'
		|| state.kind === 'idle'
		|| state.kind === 'review-ready'
		|| state.kind === 'stale'
		|| state.kind === 'unsaved-buffer'
		|| state.kind === 'preflight-blocked'
		|| state.kind === 'error'
	);
}

function shouldShowHistoryPanel(state: WorkflowViewState): boolean {
	return state.kind !== 'empty' && state.context.existingRecord !== null;
}

function resolveTruthSublabel(snapshot: DeploymentObservationSnapshot): string {
	if (snapshot.persistenceStatus === 'failed') {
		return 'Live verification could not be saved locally (session only)';
	}
	if (snapshot.verifiedSource === 'persisted') {
		return 'CI checks are session-only; live verification is saved locally';
	}
	return 'CI checks are session-only; verified live results save locally';
}

function resolveHistoryBadgeDisplay(kind: PublicationHistoryEntryV2['kind']): {
	readonly label: string;
	readonly dataState: string;
} {
	switch (kind) {
		case 'committed-direct':
			return { label: 'Committed direct', dataState: 'published' };
		case 'pr-opened':
			return { label: 'Pull request opened', dataState: 'awaiting-human-review' };
		case 'pr-updated':
			return { label: 'Pull request updated', dataState: 'awaiting-human-review' };
		case 'pr-merged':
			return { label: 'Pull request merged', dataState: 'published' };
		case 'pr-closed':
			return { label: 'Pull request closed', dataState: 'needs-human-intervention' };
		case 'verified-live':
			return { label: 'Verified live', dataState: 'published' };
		case 'reconciled-not-landed':
			return { label: 'Not landed', dataState: 'idle' };
		case 'manual-relink':
			return { label: 'Manual relink', dataState: 'awaiting-human-review' };
	}
}

function resolveHistorySourceLabel(source: PublicationHistoryEntryV2['source']): string {
	switch (source) {
		case 'publish':
			return 'Publish';
		case 'sync-check':
			return 'Sync check';
		case 'auto-reconcile':
			return 'Auto reconcile';
		case 'manual-bind':
			return 'Manual bind';
		case 'manual-not-landed':
			return 'Manual clear';
		case 'manual-relink':
			return 'Manual relink';
		case 'live-verify':
			return 'Live verify';
	}
}

function resolveSafeHistoryLink(
	entry: PublicationHistoryEntryV2,
	record: PublicationIndexRecordV2,
	siteOriginUrl: string,
	siteBase: string,
): { readonly label: string; readonly href: string } | null {
	if (entry.kind === 'verified-live') {
		const live = record.lastVerifiedLive;
		if (
			live !== null
			&& entry.commitSha === live.commitSha
			&& entry.targetRepo === live.targetRepo
			&& entry.targetBranch === live.targetBranch
			&& entry.remotePath === live.remotePath
			&& entry.environment === live.environment
			&& entry.releaseId === live.observedReleaseId
			&& validateSiteOriginUrl(siteOriginUrl).ok
		) {
			const envCheck = validateEnvironmentUrl(live.environmentUrl, siteOriginUrl, siteBase);
			if (envCheck.ok) {
				return { label: 'Open live site', href: envCheck.url };
			}
		}
		return null;
	}
	if (!isValidGitHubRepoSlug(entry.targetRepo)) {
		return null;
	}
	const [owner = '', repo = ''] = entry.targetRepo.split('/');
	const encodedOwner = encodeURIComponent(owner);
	const encodedRepo = encodeURIComponent(repo);
	if (entry.prNumber !== null) {
		const candidate = `https://github.com/${encodedOwner}/${encodedRepo}/pull/${entry.prNumber}`;
		if (isSafeGitHubRepoUrl(candidate, entry.targetRepo)) {
			return { label: 'View pull request', href: candidate };
		}
	}
	if (entry.commitSha !== null) {
		const candidate = `https://github.com/${encodedOwner}/${encodedRepo}/commit/${entry.commitSha}`;
		if (isSafeGitHubRepoUrl(candidate, entry.targetRepo)) {
			return { label: 'View commit', href: candidate };
		}
	}
	return null;
}

function resolveCiBadgeDisplay(snapshot: DeploymentObservationSnapshot): {
	readonly label: string;
	readonly dataState: string;
} {
	if (snapshot.ci.state === 'loading') {
		return { label: 'Checking...', dataState: 'producing' };
	}
	const result = snapshot.ci.result;
	if (!result) {
		return { label: 'Not checked', dataState: 'idle' };
	}
	switch (result.status) {
		case 'queued':
			return { label: 'Queued', dataState: 'producing' };
		case 'in_progress':
			return { label: 'In progress', dataState: 'producing' };
		case 'success':
			return { label: 'Checks passed', dataState: 'published' };
		case 'failure':
			return { label: 'Checks failed', dataState: 'error' };
		case 'neutral-or-none':
			return { label: 'No checks', dataState: 'idle' };
		case 'permission-missing':
			return { label: 'Permission missing', dataState: 'awaiting-human-review' };
		case 'unavailable':
			return { label: 'Unavailable', dataState: 'awaiting-human-review' };
	}
}

function resolveLiveBadgeDisplay(snapshot: DeploymentObservationSnapshot): {
	readonly label: string;
	readonly dataState: string;
	readonly showUnpublishedNotice: boolean;
} {
	if (snapshot.live.state === 'loading') {
		return { label: 'Verifying...', dataState: 'producing', showUnpublishedNotice: false };
	}
	const staleCandidate = snapshot.lastVerifiedLive ?? snapshot.lastVerifiedInSession;
	const staleLabel = snapshot.target.kind === 'merged-commit'
		&& staleCandidate !== undefined
		&& snapshot.target.commitSha !== staleCandidate.commitSha
		? 'Verified live (stale — newer commit)'
		: 'Verified live (stale — target changed)';
	const result = snapshot.live.result;
	if (!result) {
		if (snapshot.lastVerifiedLive !== null && snapshot.isVerifiedLiveFresh) {
			return {
				label: 'Verified live · GitHub Pages',
				dataState: 'published',
				showUnpublishedNotice: true,
			};
		}
		if (
			(snapshot.lastVerifiedLive !== null && !snapshot.isVerifiedLiveFresh)
			|| (snapshot.isSessionVerificationStale && snapshot.lastVerifiedInSession !== undefined)
		) {
			return {
				label: staleLabel,
				dataState: 'awaiting-human-review',
				showUnpublishedNotice: true,
			};
		}
		return { label: 'Not verified', dataState: 'idle', showUnpublishedNotice: false };
	}
	switch (result.status) {
		case 'verified-live':
			if (!snapshot.isVerifiedLiveFresh) {
				return {
					label: staleLabel,
					dataState: 'awaiting-human-review',
					showUnpublishedNotice: true,
				};
			}
			if (snapshot.persistenceStatus === 'failed') {
				return {
					label: 'Verified live (session only)',
					dataState: 'published',
					showUnpublishedNotice: true,
				};
			}
			return {
				label: 'Verified live · GitHub Pages',
				dataState: 'published',
				showUnpublishedNotice: true,
			};
		case 'pending-deployment':
			return { label: 'Pending deployment', dataState: 'producing', showUnpublishedNotice: false };
		case 'deployment-failed':
			return { label: 'Deployment failed', dataState: 'error', showUnpublishedNotice: false };
		case 'superseded':
			return { label: 'Superseded before verify', dataState: 'awaiting-human-review', showUnpublishedNotice: false };
		case 'verification-mismatch':
			return { label: 'Verification mismatch', dataState: 'error', showUnpublishedNotice: false };
		case 'permission-missing':
			return { label: 'Permission missing', dataState: 'awaiting-human-review', showUnpublishedNotice: false };
		case 'not-eligible':
			return { label: 'Not eligible', dataState: 'idle', showUnpublishedNotice: false };
		case 'unavailable':
			return { label: 'Unavailable', dataState: 'awaiting-human-review', showUnpublishedNotice: false };
	}
}

function resolveCheckCiDisabledReason(
	state: WorkflowViewState,
	snapshot: DeploymentObservationSnapshot,
): string | null {
	if (snapshot.ci.state === 'loading') {
		return 'Waiting for GitHub check status response.';
	}
	if (state.context.existingRecord?.pendingPublish !== undefined) {
		return 'Pending publish must be reconciled before checking CI status.';
	}
	if (snapshot.target.kind === 'none') {
		return 'No commit SHA is recorded for this note yet.';
	}
	if (!state.context.hasPat) {
		return 'Save a GitHub personal access token in settings to check CI status.';
	}
	return null;
}

function resolveVerifyLiveDisabledReason(
	state: WorkflowViewState,
	snapshot: DeploymentObservationSnapshot,
): string | null {
	if (snapshot.live.state === 'loading') {
		return 'Waiting for GitHub deployment and live release beacon checks.';
	}
	if (state.context.existingRecord?.pendingPublish !== undefined) {
		return 'Pending publish must be reconciled before verifying live deployment.';
	}
	if (snapshot.target.kind === 'pr-head') {
		return snapshot.target.prNumber !== null
			? `Open PR #${snapshot.target.prNumber} must merge before live verification can run.`
			: 'Open pull request must merge before live verification can run.';
	}
	if (snapshot.target.kind === 'none') {
		return 'No merged commit SHA is recorded for this note yet.';
	}
	const dv = state.context.profile?.deploymentVerification;
	if (!dv?.enabled || !validateSiteOriginUrl(dv.siteOriginUrl).ok) {
		return 'Enable GitHub Pages deployment verification and set a valid site origin URL in settings.';
	}
	if (!state.context.hasPat) {
		return 'Save a GitHub personal access token in settings to verify live deployment.';
	}
	return null;
}

function buildCiCalloutText(result: CiObservationResult): string {
	const detail = result.message ? sanitizeDisplayText(result.message, 240) : '';
	if (result.status === 'failure') {
		return detail.length > 0
			? `CI checks failed on GitHub. ${detail} Fix the failing check and run Check status again.`
			: 'CI checks failed on GitHub. Inspect the failing check on GitHub and run Check status again.';
	}
	if (result.status === 'permission-missing') {
		const missing = result.missingCapabilities?.join(' and ') ?? 'checks or commit statuses';
		return `Missing read permission for ${missing}. Grant read-only fine-grained PAT permissions (Checks: Read, Commit statuses: Read) and run Check status again.`;
	}
	return detail.length > 0
		? `CI status is unavailable: ${detail} Try Check status again later.`
		: 'CI status is unavailable from GitHub right now. Try Check status again later.';
}

function buildLiveCalloutText(result: LiveVerificationResult): string {
	const detail = result.message ? sanitizeDisplayText(result.message, 240) : '';
	switch (result.status) {
		case 'deployment-failed':
			return detail.length > 0
				? `${detail} Review the deployment in GitHub and retry Verify live site after redeploying.`
				: 'GitHub reported a failed or inactive deployment. Redeploy on GitHub and verify again.';
		case 'superseded':
			return detail.length > 0
				? `${detail} Refresh pre-flight to load the latest commit before verifying again.`
				: 'A newer deployment superseded this commit before verification completed.';
		case 'verification-mismatch':
			return detail.length > 0
				? `Live site could not be verified: ${detail} Confirm your GitHub Pages release beacon matches this commit.`
				: 'Live site release beacon did not match the expected Git commit. Confirm deployment completed and retry.';
		case 'permission-missing':
			return 'Token may lack Deployments: Read permission or repository access. Grant read-only Deployments: Read in your fine-grained PAT and retry.';
		default:
			return detail.length > 0
				? `Live verification is unavailable: ${detail} Try Verify live site again later.`
				: 'Live verification is unavailable right now. Try Verify live site again later.';
	}
}
