import { ItemView, Notice, type WorkspaceLeaf } from 'obsidian';

import type {
	CompletedPublishOutcome,
	PreflightDiagnosticItem,
	PreparedReviewData,
	PublishWorkflowCoordinator,
	WorkflowContextSummary,
	WorkflowViewState,
} from '../application/publish-workflow';
import { DEPLOYMENT_TRUTH_NOTICE } from '../application/publish-workflow';
import type { GitPublishAssetEntry, PublishProgressEvent } from '../contracts/git-provider';
import { isSafeHttpsUrl, isValidGitHubRepoSlug, sanitizeErrorSummary } from '../contracts/v422-security';
import type { DiffLine, PosixRelativePath } from '../domain/v422-types';
import {
	ManualRelinkModal,
	TimeoutReconcileModal,
	promptPrivateLinkResolutionModal,
	promptPublicationConfirmModal,
	promptUnsavedBufferModal,
} from './modals';

export const PUBLISHING_WORKSPACE_VIEW_TYPE = 'baukasten-press-workspace';

const VIEW_DISPLAY_TEXT = 'Baukasten Press';

interface PrimaryActionSpec {
	readonly label: string;
	readonly disabled: boolean;
	readonly disabledReason: string | null;
	readonly warning?: boolean;
	readonly onClick: () => void;
}

export class PublishingWorkspaceView extends ItemView {
	private unsubscribe: (() => void) | null = null;
	private modalOpen = false;

	public constructor(
		leaf: WorkspaceLeaf,
		private readonly coordinator: PublishWorkflowCoordinator,
		private readonly onOpenSettings: () => void,
	) {
		super(leaf);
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
		this.refreshView();
		return Promise.resolve();
	}

	public onClose(): Promise<void> {
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}
		this.contentEl.empty();
		return Promise.resolve();
	}

	public refreshView(): void {
		const state = this.coordinator.getState();
		const container = this.contentEl;
		container.empty();
		container.addClass('baukasten-press', 'bp-workspace');

		const busy = state.kind === 'preparing' || state.kind === 'publishing' || state.kind === 'reconciling';
		container.setAttribute('aria-busy', busy ? 'true' : 'false');

		this.renderHeader(container, state);
		this.renderLiveStatus(container, state);
		this.renderContextBanners(container, state.context);
		this.renderPublicationTrail(container, state);
		this.renderStateBody(container, state);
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
			? `${profile.targetRepo}@${profile.targetBranch} · ${profile.publishMode === 'direct' ? 'Direct commit' : 'Pull request mode'}${state.context.hasPat ? '' : ' · Missing token'}`
			: 'Repository profile not configured';
		metaCol.createDiv({ text: profileSummary, cls: 'bp-profile-summary' });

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
			relinkBtn.disabled = state.kind === 'preparing' || state.kind === 'publishing' || state.kind === 'reconciling';
			relinkBtn.addEventListener('click', () => {
				this.openRelinkModal(notePath, state.context.existingRecord?.remotePath ?? '');
			});
		}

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
						if (state.context.activeSourcePath !== null) {
							this.openRelinkModal(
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
		if (context.legacyQueueWarning) {
			container.createDiv({
				text: context.legacyQueueWarning,
				cls: 'bp-banner bp-banner--neutral',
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
				alertBox.createEl('h3', { text: 'Source files changed after preparation', cls: 'bp-panel-title' });
				alertBox.createEl('p', {
					text: 'Publication aborted safely before writing to the local index or GitHub because source or asset files changed after snapshot capture.',
				});
				const list = alertBox.createEl('ul', { cls: 'bp-simple-list bp-mono' });
				for (const path of state.driftedPaths) {
					list.createEl('li', { text: path });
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
			appendKv(kv, 'Commit hash', result.commitSha);
			appendKv(kv, 'Blob hash', result.publishedBlobSha);
			if (result.assetTransfer && result.assetTransfer.totalAssets > 0) {
				appendKv(
					kv,
					'Asset transfer',
					`Uploaded ${result.assetTransfer.uploadedAssets}, reused ${result.assetTransfer.reusedAssets} of ${result.assetTransfer.totalAssets}`,
				);
			}
			if (result.commitUrl && isSafeHttpsUrl(result.commitUrl, 'github.com')) {
				const link = body.createEl('a', { text: 'View commit on GitHub', cls: 'bp-link' });
				link.href = result.commitUrl;
				link.target = '_blank';
				link.rel = 'noopener noreferrer';
			}
		} else if (result.outcome === 'committed-pr') {
			const kv = body.createEl('dl', { cls: 'bp-kv-list' });
			appendKv(kv, 'Remote path', result.remotePath);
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
			if (result.prUrl && isSafeHttpsUrl(result.prUrl, 'github.com')) {
				const link = body.createEl('a', { text: 'View pull request on GitHub', cls: 'bp-link' });
				link.href = result.prUrl;
				link.target = '_blank';
				link.rel = 'noopener noreferrer';
			}
		} else {
			body.createEl('p', { text: result.summary });
			body.createDiv({ text: `Remote path: ${result.remotePath}`, cls: 'bp-mono' });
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
		try {
			const shouldSave = await promptUnsavedBufferModal(this.app, sourcePath, unsavedViews);
			if (shouldSave) {
				await this.coordinator.saveUnsavedAndContinue(sourcePath);
			}
		} finally {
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
		try {
			const chosen = await promptPrivateLinkResolutionModal(
				this.app,
				state.unresolvedPrivateLinks,
				state.appliedResolutions,
			);
			if (chosen !== null) {
				await this.coordinator.resolvePrivateReferences(chosen);
			}
		} finally {
			this.modalOpen = false;
		}
	}

	private async openConfirmationFlow(): Promise<void> {
		if (this.modalOpen) {
			return;
		}
		this.modalOpen = true;
		try {
			const summary = this.coordinator.requestConfirmation();
			const outcome = await promptPublicationConfirmModal(this.app, summary);
			if (outcome === null) {
				this.coordinator.cancelConfirmation();
				return;
			}
			const nextState = await this.coordinator.executeConfirmedPublish(
				summary.session.sessionId,
				outcome.commitMessage,
				outcome.prTitle,
			);
			if (nextState.kind === 'completed') {
				new Notice('GitHub publication update finished.');
			} else if (nextState.kind === 'reconciliation-required') {
				new Notice('Publication status is uncertain; open reconciliation to verify.');
			}
		} catch (error: unknown) {
			new Notice(sanitizeErrorSummary(error));
		} finally {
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
		const modal = new TimeoutReconcileModal(
			this.app,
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
				this.modalOpen = false;
			},
		);
		try {
			modal.open();
		} catch (error: unknown) {
			this.modalOpen = false;
			new Notice(sanitizeErrorSummary(error));
		}
	}

	private openRelinkModal(localPath: PosixRelativePath, initialRemotePath: string): void {
		if (this.modalOpen) {
			return;
		}
		this.modalOpen = true;
		const modal = new ManualRelinkModal(
			this.app,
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
				this.modalOpen = false;
			},
		);
		try {
			modal.open();
		} catch (error: unknown) {
			this.modalOpen = false;
			new Notice(sanitizeErrorSummary(error));
		}
	}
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

function appendKv(dl: HTMLElement, key: string, value: string): void {
	const item = dl.createDiv({ cls: 'bp-kv-item' });
	item.createEl('dt', { text: key, cls: 'bp-kv-key' });
	item.createEl('dd', { text: value, cls: 'bp-kv-value bp-mono' });
}
