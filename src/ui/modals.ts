import { Modal, type App } from 'obsidian';

import type { UnresolvedRefAction } from '../application/content-pipeline';
import type { VaultSourcePort } from '../application/ports';
import type {
	BatchConfirmationSummary,
	BatchPreparedNote,
	BatchWorkflowState,
	PublishConfirmationSummary,
	PublishWorkflowCoordinator,
	UnresolvedPrivateLinkItem,
} from '../application/publish-workflow';
import { formatOldRemoteFileStatusText } from '../application/publish-workflow';
import {
	buildRepositoryVisibilityWarning,
	formatRepositoryVisibilityLabel,
	type SafetyFinding,
} from '../contracts/pre-publish-safety';
import type { PendingPublishIntentV1 } from '../contracts/publication-index';
import type { AstroSiteProfileV1 } from '../contracts/site-profile';
import {
	MAX_BATCH_NOTES,
	isSafeHttpsUrl,
	isValidGitBranchName,
	isValidGitHubRepoSlug,
	isValidNewProfileId,
	safeRepoTargetPath,
	sanitizeErrorSummary,
	stripBidiAndControlChars,
	validateBatchCommitText,
} from '../contracts/v422-security';
import { posixDirname } from '../domain/astro-paths';
import {
	asPosixRelativePath,
	isGitBlobSha1,
	isGitCommitSha1,
	isPosixRelativePath,
	type GitBlobSha1,
	type GitCommitSha1,
	type PosixRelativePath,
} from '../domain/v422-types';

export interface ConfirmationModalOutcome {
	readonly confirmed: true;
	readonly commitMessage: string;
	readonly prTitle: string;
	readonly deleteOldRemotePathAcked: boolean;
	readonly acknowledgedSafetyFindingIds: readonly string[];
}

function formatSafetyFindingLocation(finding: SafetyFinding): string {
	const parts: string[] = [];
	switch (finding.locationKind) {
		case 'frontmatter':
			parts.push(finding.field ? `Frontmatter (${stripBidiAndControlChars(finding.field)})` : 'Frontmatter');
			break;
		case 'body':
			parts.push('Markdown body');
			break;
		case 'filename':
			parts.push('Filename');
			break;
		case 'image-alt':
			parts.push('Image alt text');
			break;
	}
	if (finding.line !== undefined) {
		parts.push(`line ${finding.line}`);
	}
	return parts.join(', ');
}

export interface RelinkModalSubmission {
	readonly remotePath: PosixRelativePath;
	readonly recoveredMergedBlobSha: GitBlobSha1 | null;
}

export interface DuplicateProfileSubmission {
	readonly newProfileId: string;
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly contentDir: PosixRelativePath;
}

export class UnsavedBufferModal extends Modal {
	private settled = false;

	public constructor(
		app: App,
		private readonly sourcePath: PosixRelativePath,
		private readonly unsavedViews: readonly string[],
		private readonly onResolve: (shouldSave: boolean) => void,
	) {
		super(app);
	}

	public onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal');

		contentEl.createEl('h3', { text: 'Save note before preparing', cls: 'bp-modal-title' });
		contentEl.createEl('p', {
			text: 'The active note has unsaved changes in open editor views. Save the note to disk before capturing a publication snapshot.',
			cls: 'bp-modal-lead',
		});

		const details = contentEl.createDiv({ cls: 'bp-modal-section' });
		details.createDiv({ text: this.sourcePath, cls: 'bp-mono bp-path-label' });
		const list = details.createEl('ul', { cls: 'bp-simple-list' });
		for (const viewName of this.unsavedViews) {
			list.createEl('li', { text: viewName });
		}

		const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
		const cancelButton = actions.createEl('button', {
			text: 'Cancel',
			cls: 'bp-button',
		});
		cancelButton.type = 'button';
		cancelButton.addEventListener('click', () => {
			this.finish(false);
		});

		const saveButton = actions.createEl('button', {
			text: 'Save note and continue',
			cls: 'bp-button mod-cta',
		});
		saveButton.type = 'button';
		saveButton.addEventListener('click', () => {
			this.finish(true);
		});
	}

	public onClose(): void {
		this.contentEl.empty();
		if (!this.settled) {
			this.settled = true;
			this.onResolve(false);
		}
	}

	private finish(shouldSave: boolean): void {
		if (!this.settled) {
			this.settled = true;
			this.close();
			this.onResolve(shouldSave);
		}
	}
}

export function promptUnsavedBufferModal(
	app: App,
	sourcePath: PosixRelativePath,
	unsavedViews: readonly string[],
): Promise<boolean> {
	return new Promise((resolve) => {
		const modal = new UnsavedBufferModal(app, sourcePath, unsavedViews, resolve);
		modal.open();
	});
}

export class PrivateLinkResolutionModal extends Modal {
	private settled = false;
	private readonly selections = new Map<string, UnresolvedRefAction>();

	public constructor(
		app: App,
		private readonly items: readonly UnresolvedPrivateLinkItem[],
		initialResolutions: Readonly<Record<string, UnresolvedRefAction>>,
		private readonly onResolve: (resolutions: Readonly<Record<string, UnresolvedRefAction>> | null) => void,
	) {
		super(app);
		for (const item of items) {
			if (Object.prototype.hasOwnProperty.call(initialResolutions, item.refId)) {
				const existing = initialResolutions[item.refId];
				if (existing) {
					this.selections.set(item.refId, existing);
				}
			}
		}
	}

	public onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal');

		contentEl.createEl('h3', { text: 'Resolve unpublished references', cls: 'bp-modal-title' });
		contentEl.createEl('p', {
			text: 'Each link to an unpublished note must be resolved explicitly before preparing publication output.',
			cls: 'bp-modal-lead',
		});

		const listEl = contentEl.createDiv({ cls: 'bp-resolution-list' });
		const helperEl = contentEl.createEl('p', {
			text: 'Choose an explicit action for every unpublished reference before continuing.',
			cls: 'bp-disabled-reason',
		});
		helperEl.id = 'bp-private-link-disabled-reason';

		const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
		const cancelButton = actions.createEl('button', {
			text: 'Cancel preparation',
			cls: 'bp-button',
		});
		cancelButton.type = 'button';
		const applyButton = actions.createEl('button', {
			text: 'Apply resolutions',
			cls: 'bp-button mod-cta',
		});
		applyButton.type = 'button';

		const syncApplyState = (): void => {
			const allSelected = this.items.every((item) => this.selections.has(item.refId));
			applyButton.disabled = !allSelected;
			helperEl.hidden = allSelected;
			if (!allSelected) {
				applyButton.setAttribute('aria-describedby', 'bp-private-link-disabled-reason');
			} else {
				applyButton.removeAttribute('aria-describedby');
			}
		};

		for (const item of this.items) {
			const row = listEl.createDiv({ cls: 'bp-resolution-row' });
			const meta = row.createDiv({ cls: 'bp-resolution-meta' });
			meta.createEl('code', { text: stripBidiAndControlChars(item.rawText), cls: 'bp-code' });
			if (item.lines.length > 0) {
				meta.createSpan({
					text: `Line ${item.lines.join(', ')}`,
					cls: 'bp-muted bp-mono',
				});
			}

			const selectId = `bp-res-${encodeURIComponent(item.refId)}`;
			const label = row.createEl('label', { text: 'Action', cls: 'bp-field-label' });
			label.htmlFor = selectId;
			const selectEl = row.createEl('select', { cls: 'dropdown bp-select' });
			selectEl.id = selectId;

			const placeholderOpt = selectEl.createEl('option', { text: 'Choose action' });
			placeholderOpt.value = '';
			const redactOpt = selectEl.createEl('option', { text: 'Redact reference' });
			redactOpt.value = 'redact';
			const plainOpt = selectEl.createEl('option', {
				text: 'Keep display text only',
			});
			plainOpt.value = 'plain-text-confirmed';

			const current = this.selections.get(item.refId);
			selectEl.value = current ?? '';

			selectEl.addEventListener('change', () => {
				const chosen = selectEl.value;
				if (chosen === 'redact' || chosen === 'plain-text-confirmed') {
					this.selections.set(item.refId, chosen);
				} else {
					this.selections.delete(item.refId);
				}
				syncApplyState();
			});
		}

		cancelButton.addEventListener('click', () => {
			this.finish(null);
		});
		applyButton.addEventListener('click', () => {
			if (!this.items.every((item) => this.selections.has(item.refId))) {
				return;
			}
			const result: Record<string, UnresolvedRefAction> = {};
			for (const item of this.items) {
				const chosen = this.selections.get(item.refId);
				if (chosen) {
					result[item.refId] = chosen;
				}
			}
			this.finish(result);
		});

		syncApplyState();
	}

	public onClose(): void {
		this.contentEl.empty();
		if (!this.settled) {
			this.settled = true;
			this.onResolve(null);
		}
	}

	private finish(result: Readonly<Record<string, UnresolvedRefAction>> | null): void {
		if (!this.settled) {
			this.settled = true;
			this.close();
			this.onResolve(result);
		}
	}
}

export function promptPrivateLinkResolutionModal(
	app: App,
	items: readonly UnresolvedPrivateLinkItem[],
	initialResolutions: Readonly<Record<string, UnresolvedRefAction>>,
): Promise<Readonly<Record<string, UnresolvedRefAction>> | null> {
	return new Promise((resolve) => {
		const modal = new PrivateLinkResolutionModal(app, items, initialResolutions, resolve);
		modal.open();
	});
}

export class PublicationConfirmModal extends Modal {
	private settled = false;

	public constructor(
		app: App,
		private readonly summary: PublishConfirmationSummary,
		private readonly onResolve: (outcome: ConfirmationModalOutcome | null) => void,
	) {
		super(app);
	}

	public onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal');

		const title = this.summary.actionLabel === 'Direct commit'
			? `Confirm GitHub commit to ${this.summary.targetBranch}`
			: this.summary.actionLabel === 'Update pull request'
				? `Confirm pull request update (#${this.summary.existingPrNumber ?? ''})`
				: 'Confirm pull request creation';
		contentEl.createEl('h3', { text: title, cls: 'bp-modal-title' });

		const kvList = contentEl.createEl('dl', { cls: 'bp-kv-list' });
		appendKvPair(kvList, 'Profile', this.summary.profileId);
		appendKvPair(kvList, 'Action', this.summary.actionLabel);
		appendKvPair(kvList, 'Mode', this.summary.publishMode === 'direct' ? 'Direct commit' : 'Pull request');
		appendKvPair(kvList, 'Repository', `${stripBidiAndControlChars(this.summary.owner)}/${stripBidiAndControlChars(this.summary.repo)}`);
		appendKvPair(kvList, 'Branch', stripBidiAndControlChars(this.summary.targetBranch));
		appendKvPair(kvList, 'Content path', stripBidiAndControlChars(this.summary.remoteNotePath));
		appendKvPair(kvList, 'Visibility', formatRepositoryVisibilityLabel(this.summary.repositoryVisibility));
		if (this.summary.migration !== null) {
			const safeOld = stripBidiAndControlChars(this.summary.migration.oldRemotePath);
			const safeNew = stripBidiAndControlChars(this.summary.migration.newRemotePath);
			appendKvPair(kvList, 'Migration', `${safeOld} -> ${safeNew}`);
			appendKvPair(
				kvList,
				'Old remote file',
				this.summary.deleteOldRemotePath !== null
					? 'Delete in the same commit'
					: 'Keep old remote file',
			);
		}
		appendKvPair(kvList, 'Source snapshot', this.summary.snapshotHash.slice(0, 12));
		appendKvPair(kvList, 'Note hash', this.summary.noteBlobSha1.slice(0, 12));

		const visibilityWarning = buildRepositoryVisibilityWarning(
			this.summary.repositoryVisibility,
			this.summary.publishMode,
		);
		if (visibilityWarning !== null) {
			const warningText = this.summary.repositoryVisibility === 'unavailable' && this.summary.repositoryVisibilityReason
				? `${visibilityWarning} (${stripBidiAndControlChars(this.summary.repositoryVisibilityReason)})`
				: visibilityWarning;
			contentEl.createDiv({
				text: warningText,
				cls: 'bp-banner bp-banner--warning',
			});
		}

		if (this.summary.migration !== null) {
			const timingText = this.summary.deleteOldRemotePath !== null
				? this.summary.publishMode === 'direct'
					? 'Old remote file deletion applies immediately upon commit.'
					: 'Old remote file is deleted only when this pull request is merged.'
				: 'Old remote file remains on GitHub.';
			contentEl.createDiv({
				text: timingText,
				cls: this.summary.deleteOldRemotePath !== null
					? 'bp-banner bp-banner--warning'
					: 'bp-banner bp-banner--neutral',
			});
		}

		const filesSection = contentEl.createDiv({ cls: 'bp-modal-section' });
		filesSection.createDiv({ text: 'Files to write', cls: 'bp-field-label' });
		const fileList = filesSection.createEl('ul', { cls: 'bp-simple-list bp-mono' });
		for (const filePath of this.summary.filesToWrite) {
			fileList.createEl('li', { text: stripBidiAndControlChars(filePath) });
		}

		let deleteAckCheckbox: HTMLInputElement | null = null;
		let deleteHelper: HTMLParagraphElement | null = null;
		if (this.summary.deleteOldRemotePath !== null) {
			const safeDeletePath = stripBidiAndControlChars(this.summary.deleteOldRemotePath);
			const deleteSection = contentEl.createDiv({ cls: 'bp-modal-section bp-delete-box' });
			deleteSection.createDiv({ text: 'Files to delete (same commit)', cls: 'bp-field-label' });
			const deleteList = deleteSection.createEl('ul', { cls: 'bp-simple-list bp-mono' });
			deleteList.createEl('li', { text: safeDeletePath });

			const deleteCheckLabel = deleteSection.createEl('label', { cls: 'bp-checkbox-row' });
			deleteAckCheckbox = deleteCheckLabel.createEl('input');
			deleteAckCheckbox.type = 'checkbox';
			deleteAckCheckbox.checked = false;
			deleteAckCheckbox.id = 'bp-confirm-delete-old-checkbox';
			deleteCheckLabel.createSpan({
				text: `Confirm deleting ${safeDeletePath} in the same commit`,
			});
			deleteHelper = deleteSection.createEl('p', {
				text: 'Check the delete acknowledgement box above to enable commit confirmation.',
				cls: 'bp-disabled-reason',
			});
			deleteHelper.id = 'bp-confirm-delete-disabled-reason';
		}

		const safetyChecks = new Map<string, HTMLInputElement>();
		let safetyHelper: HTMLParagraphElement | null = null;
		if (this.summary.safetyReviewFindings.length > 0) {
			const safetyBox = contentEl.createDiv({ cls: 'bp-modal-section bp-safety-review-box' });
			safetyBox.createDiv({
				text: `Pre-publication privacy review (${this.summary.safetyReviewFindings.length})`,
				cls: 'bp-field-label',
			});
			safetyBox.createEl('p', {
				text: 'Review and confirm each flagged item before publishing. Matched secret values are never displayed.',
				cls: 'bp-muted',
			});
			if (this.summary.safetyScanTruncated) {
				safetyBox.createDiv({
					text: 'Additional reviewable findings were omitted after reaching the per-note display limit. Review the full file carefully before confirming.',
					cls: 'bp-banner bp-banner--warning',
				});
			}
			this.summary.safetyReviewFindings.forEach((finding, index) => {
				const checkLabel = safetyBox.createEl('label', { cls: 'bp-checkbox-row' });
				const checkbox = checkLabel.createEl('input');
				checkbox.type = 'checkbox';
				checkbox.checked = false;
				checkbox.id = `bp-confirm-safety-${index}`;
				checkLabel.createSpan({
					text: `${formatSafetyFindingLocation(finding)} — ${stripBidiAndControlChars(finding.summary)}`,
				});
				safetyChecks.set(finding.id, checkbox);
			});
			safetyHelper = safetyBox.createEl('p', {
				text: 'Check every privacy review item above to enable commit confirmation.',
				cls: 'bp-disabled-reason',
			});
			safetyHelper.id = 'bp-confirm-safety-disabled-reason';
		}

		if (this.summary.advisories.length > 0) {
			const advBox = contentEl.createDiv({ cls: 'bp-modal-section bp-advisory-box' });
			advBox.createDiv({ text: 'Advisories', cls: 'bp-field-label' });
			const advList = advBox.createEl('ul', { cls: 'bp-simple-list' });
			for (const adv of this.summary.advisories) {
				advList.createEl('li', { text: stripBidiAndControlChars(adv.message) });
			}
		}

		const textValidationEl = contentEl.createEl('p', { cls: 'bp-error-inline' });
		textValidationEl.id = 'bp-confirm-text-error';
		textValidationEl.setAttribute('aria-live', 'polite');
		textValidationEl.hidden = true;

		const commitField = contentEl.createDiv({ cls: 'bp-field' });
		const commitLabel = commitField.createEl('label', { text: 'Commit message', cls: 'bp-field-label' });
		commitLabel.htmlFor = 'bp-confirm-commit-message';
		const commitInput = commitField.createEl('input', {
			cls: 'bp-input',
		});
		commitInput.type = 'text';
		commitInput.value = this.summary.defaultCommitMessage;
		commitInput.id = 'bp-confirm-commit-message';

		let prTitleInput: HTMLInputElement | null = null;
		if (this.summary.actionLabel !== 'Direct commit') {
			const prField = contentEl.createDiv({ cls: 'bp-field' });
			const prLabel = prField.createEl('label', { text: 'Pull request title', cls: 'bp-field-label' });
			prLabel.htmlFor = 'bp-confirm-pr-title';
			prTitleInput = prField.createEl('input', {
				cls: 'bp-input',
			});
			prTitleInput.type = 'text';
			prTitleInput.value = this.summary.defaultPrTitle;
			prTitleInput.id = 'bp-confirm-pr-title';
		}

		let overwriteAckCheckbox: HTMLInputElement | null = null;
		let conflictHelper: HTMLParagraphElement | null = null;
		if (this.summary.hasConflict) {
			const conflictBox = contentEl.createDiv({ cls: 'bp-modal-section bp-conflict-box' });
			conflictBox.createEl('p', {
				text: this.summary.conflictReason ?? 'Remote repository content changed outside local tracking.',
				cls: 'bp-conflict-reason',
			});
			const checkLabel = conflictBox.createEl('label', { cls: 'bp-checkbox-row' });
			overwriteAckCheckbox = checkLabel.createEl('input');
			overwriteAckCheckbox.type = 'checkbox';
			overwriteAckCheckbox.checked = false;
			checkLabel.createSpan({
				text: 'Acknowledge remote drift and overwrite the remote file',
			});
			conflictHelper = conflictBox.createEl('p', {
				text: 'Check the overwrite acknowledgement box above to enable commit confirmation.',
				cls: 'bp-disabled-reason',
			});
			conflictHelper.id = 'bp-confirm-overwrite-disabled-reason';
		}

		contentEl.createDiv({
			text: this.summary.deploymentTruthNotice,
			cls: 'bp-banner bp-banner--neutral',
		});

		const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
		const backButton = actions.createEl('button', {
			text: 'Back to review',
			cls: 'bp-button',
		});
		backButton.type = 'button';
		const confirmText = this.summary.actionLabel === 'Direct commit'
			? 'Confirm direct commit'
			: 'Confirm pull request commit';
		const isWarningAction = this.summary.hasConflict
			|| this.summary.deleteOldRemotePath !== null
			|| this.summary.safetyReviewFindings.length > 0
			|| this.summary.repositoryVisibility === 'public'
			|| this.summary.repositoryVisibility === 'unavailable';
		const confirmButton = actions.createEl('button', {
			text: confirmText,
			cls: isWarningAction ? 'bp-button mod-warning' : 'bp-button mod-cta',
		});
		confirmButton.type = 'button';

		const syncConfirmState = (): void => {
			const commitMessage = commitInput.value.trim() || this.summary.defaultCommitMessage;
			const prTitle = prTitleInput ? (prTitleInput.value.trim() || this.summary.defaultPrTitle) : undefined;
			const textCheck = validateBatchCommitText({
				commitMessage,
				...(prTitle !== undefined ? { prTitle } : {}),
			});
			const conflictOk = !this.summary.hasConflict || (overwriteAckCheckbox?.checked === true);
			const deleteOk = this.summary.deleteOldRemotePath === null || (deleteAckCheckbox?.checked === true);
			const safetyOk = this.summary.safetyReviewFindings.every(
				(finding) => safetyChecks.get(finding.id)?.checked === true,
			);
			const describedBy: string[] = [];
			if (!textCheck.ok) {
				textValidationEl.hidden = false;
				textValidationEl.setText(textCheck.error);
				describedBy.push(textValidationEl.id);
			} else {
				textValidationEl.hidden = true;
				textValidationEl.setText('');
			}
			if (conflictHelper) {
				conflictHelper.hidden = conflictOk;
				if (!conflictOk) {
					describedBy.push(conflictHelper.id);
				}
			}
			if (deleteHelper) {
				deleteHelper.hidden = deleteOk;
				if (!deleteOk) {
					describedBy.push(deleteHelper.id);
				}
			}
			if (safetyHelper) {
				safetyHelper.hidden = safetyOk;
				if (!safetyOk) {
					describedBy.push(safetyHelper.id);
				}
			}
			confirmButton.disabled = !(textCheck.ok && conflictOk && deleteOk && safetyOk);
			if (describedBy.length > 0) {
				confirmButton.setAttribute('aria-describedby', describedBy.join(' '));
			} else {
				confirmButton.removeAttribute('aria-describedby');
			}
		};

		commitInput.addEventListener('input', syncConfirmState);
		if (prTitleInput) {
			prTitleInput.addEventListener('input', syncConfirmState);
		}
		if (overwriteAckCheckbox) {
			overwriteAckCheckbox.addEventListener('change', syncConfirmState);
		}
		if (deleteAckCheckbox) {
			deleteAckCheckbox.addEventListener('change', syncConfirmState);
		}
		for (const checkbox of safetyChecks.values()) {
			checkbox.addEventListener('change', syncConfirmState);
		}
		syncConfirmState();

		backButton.addEventListener('click', () => {
			this.finish(null);
		});
		confirmButton.addEventListener('click', () => {
			const commitMessage = commitInput.value.trim() || this.summary.defaultCommitMessage;
			const prTitle = prTitleInput ? (prTitleInput.value.trim() || this.summary.defaultPrTitle) : this.summary.defaultPrTitle;
			const textCheck = validateBatchCommitText({
				commitMessage,
				...(prTitleInput ? { prTitle } : {}),
			});
			const acknowledgedSafetyFindingIds = this.summary.safetyReviewFindings
				.filter((finding) => safetyChecks.get(finding.id)?.checked === true)
				.map((finding) => finding.id);
			if (!textCheck.ok) {
				syncConfirmState();
				return;
			}
			if (this.summary.hasConflict && (!overwriteAckCheckbox || !overwriteAckCheckbox.checked)) {
				return;
			}
			if (this.summary.deleteOldRemotePath !== null && (!deleteAckCheckbox || !deleteAckCheckbox.checked)) {
				return;
			}
			if (acknowledgedSafetyFindingIds.length !== this.summary.safetyReviewFindings.length) {
				syncConfirmState();
				return;
			}
			this.finish({
				confirmed: true,
				commitMessage,
				prTitle,
				deleteOldRemotePathAcked: deleteAckCheckbox?.checked === true,
				acknowledgedSafetyFindingIds,
			});
		});
	}

	public onClose(): void {
		this.contentEl.empty();
		if (!this.settled) {
			this.settled = true;
			this.onResolve(null);
		}
	}

	private finish(outcome: ConfirmationModalOutcome | null): void {
		if (!this.settled) {
			this.settled = true;
			this.close();
			this.onResolve(outcome);
		}
	}
}

export function promptPublicationConfirmModal(
	app: App,
	summary: PublishConfirmationSummary,
): Promise<ConfirmationModalOutcome | null> {
	return new Promise((resolve) => {
		const modal = new PublicationConfirmModal(app, summary, resolve);
		modal.open();
	});
}

export interface TimeoutReconcileHandlers {
	readonly onBindCommitSha: (commitSha: GitCommitSha1) => Promise<string | null>;
	readonly onConfirmNotLanded: () => Promise<string | null>;
}

export class TimeoutReconcileModal extends Modal {
	public constructor(
		app: App,
		private readonly profileId: string,
		private readonly pendingPublish: PendingPublishIntentV1,
		private readonly reason: string,
		private readonly historyUrl: string,
		private readonly pagesFetched: number,
		private readonly commitsScanned: number,
		private readonly handlers: TimeoutReconcileHandlers,
		private readonly onDidClose?: () => void,
		private readonly siblingPendingCount?: number,
	) {
		super(app);
	}

	public onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal');

		contentEl.createEl('h3', { text: 'Reconcile pending GitHub publish', cls: 'bp-modal-title' });
		contentEl.createEl('p', { text: stripBidiAndControlChars(this.reason), cls: 'bp-modal-lead' });

		if (this.siblingPendingCount !== undefined && this.siblingPendingCount > 1) {
			contentEl.createDiv({
				text: `This note belongs to a batch publish with ${this.siblingPendingCount} notes sharing the same pending intent. Reconciling updates all sibling notes together.`,
				cls: 'bp-banner bp-banner--warning',
			});
		}

		const kvList = contentEl.createEl('dl', { cls: 'bp-kv-list' });
		appendKvPair(kvList, 'Profile', this.profileId);
		appendKvPair(kvList, 'Repository', this.pendingPublish.targetRepo);
		appendKvPair(
			kvList,
			'Branch',
			this.pendingPublish.publishMode === 'pr' && this.pendingPublish.prBranch
				? this.pendingPublish.prBranch
				: this.pendingPublish.targetBranch,
		);
		appendKvPair(kvList, 'Remote path', this.pendingPublish.remotePath);
		appendKvPair(kvList, 'Expected note hash', this.pendingPublish.expectedBlobSha.slice(0, 12));
		appendKvPair(kvList, 'Commits checked', `${this.commitsScanned} (${this.pagesFetched} page(s))`);

		if (isSafeHttpsUrl(this.historyUrl, 'github.com')) {
			const linkRow = contentEl.createDiv({ cls: 'bp-modal-section' });
			const linkEl = linkRow.createEl('a', {
				text: 'Open GitHub branch commit history',
				cls: 'bp-link',
			});
			linkEl.href = this.historyUrl;
			linkEl.target = '_blank';
			linkEl.rel = 'noopener noreferrer';
		}

		const statusEl = contentEl.createEl('p', { cls: 'bp-error-inline' });
		statusEl.setAttribute('aria-live', 'polite');

		const shaField = contentEl.createDiv({ cls: 'bp-field' });
		const shaLabel = shaField.createEl('label', { text: 'Commit hash from GitHub', cls: 'bp-field-label' });
		shaLabel.htmlFor = 'bp-reconcile-sha-input';
		const shaInput = shaField.createEl('input', {
			cls: 'bp-input bp-mono',
		});
		shaInput.type = 'text';
		shaInput.placeholder = 'Paste 40-character commit hash';
		shaInput.id = 'bp-reconcile-sha-input';

		const actions = contentEl.createDiv({ cls: 'bp-modal-actions bp-modal-actions--wrap' });
		const closeButton = actions.createEl('button', {
			text: 'Close',
			cls: 'bp-button',
		});
		closeButton.type = 'button';
		const notLandedButton = actions.createEl('button', {
			text: 'Confirm did not land',
			cls: 'bp-button',
		});
		notLandedButton.type = 'button';
		const bindButton = actions.createEl('button', {
			text: 'Confirm landed remotely',
			cls: 'bp-button mod-cta',
		});
		bindButton.type = 'button';

		const setBusy = (busy: boolean): void => {
			bindButton.disabled = busy;
			notLandedButton.disabled = busy;
			closeButton.disabled = busy;
		};

		closeButton.addEventListener('click', () => {
			this.close();
		});

		bindButton.addEventListener('click', () => {
			const normalized = shaInput.value.trim().toLowerCase();
			if (!isGitCommitSha1(normalized)) {
				statusEl.setText('Enter a valid 40-character lowercase hexadecimal commit hash.');
				return;
			}
			statusEl.setText('');
			setBusy(true);
			void this.handlers.onBindCommitSha(normalized).then(
				(err) => {
					setBusy(false);
					if (err === null) {
						this.close();
					} else {
						statusEl.setText(err);
					}
				},
				(error: unknown) => {
					setBusy(false);
					statusEl.setText(sanitizeErrorSummary(error));
				},
			);
		});

		notLandedButton.addEventListener('click', () => {
			statusEl.setText('');
			setBusy(true);
			void this.handlers.onConfirmNotLanded().then(
				(err) => {
					setBusy(false);
					if (err === null) {
						this.close();
					} else {
						statusEl.setText(err);
					}
				},
				(error: unknown) => {
					setBusy(false);
					statusEl.setText(sanitizeErrorSummary(error));
				},
			);
		});
	}

	public onClose(): void {
		this.contentEl.empty();
		this.onDidClose?.();
	}
}

export class ManualRelinkModal extends Modal {
	public constructor(
		app: App,
		private readonly profileId: string,
		private readonly localPath: PosixRelativePath,
		private readonly initialRemotePath: string,
		private readonly onSubmit: (submission: RelinkModalSubmission) => Promise<string | null>,
		private readonly onDidClose?: () => void,
	) {
		super(app);
	}

	public onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal');

		contentEl.createEl('h3', { text: 'Relink local note to repository path', cls: 'bp-modal-title' });
		const kvList = contentEl.createEl('dl', { cls: 'bp-kv-list' });
		appendKvPair(kvList, 'Profile', this.profileId);
		appendKvPair(kvList, 'Local source note', this.localPath);

		const statusEl = contentEl.createEl('p', { cls: 'bp-error-inline' });
		statusEl.setAttribute('aria-live', 'polite');

		const pathField = contentEl.createDiv({ cls: 'bp-field' });
		const pathLabel = pathField.createEl('label', { text: 'Target repository path', cls: 'bp-field-label' });
		pathLabel.htmlFor = 'bp-relink-remote-path';
		const pathInput = pathField.createEl('input', {
			cls: 'bp-input bp-mono',
		});
		pathInput.type = 'text';
		pathInput.value = this.initialRemotePath;
		pathInput.placeholder = 'src/content/blog/example.md';
		pathInput.id = 'bp-relink-remote-path';

		const blobField = contentEl.createDiv({ cls: 'bp-field' });
		const blobLabel = blobField.createEl('label', {
			text: 'Recovered merged blob hash (optional)',
			cls: 'bp-field-label',
		});
		blobLabel.htmlFor = 'bp-relink-blob-sha';
		const blobInput = blobField.createEl('input', {
			cls: 'bp-input bp-mono',
		});
		blobInput.type = 'text';
		blobInput.placeholder = 'Optional 40-character blob hash';
		blobInput.id = 'bp-relink-blob-sha';

		const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
		const cancelButton = actions.createEl('button', {
			text: 'Cancel',
			cls: 'bp-button',
		});
		cancelButton.type = 'button';
		const submitButton = actions.createEl('button', {
			text: 'Relink local note',
			cls: 'bp-button mod-cta',
		});
		submitButton.type = 'button';

		cancelButton.addEventListener('click', () => {
			this.close();
		});

		submitButton.addEventListener('click', () => {
			const rawPath = pathInput.value.trim();
			if (!isPosixRelativePath(rawPath) || !safeRepoTargetPath(rawPath)) {
				statusEl.setText('Enter a valid repository relative Markdown path outside protected directories.');
				return;
			}
			const remotePath = asPosixRelativePath(rawPath);
			const rawBlob = blobInput.value.trim().toLowerCase();
			let recoveredMergedBlobSha: GitBlobSha1 | null = null;
			if (rawBlob.length > 0) {
				if (!isGitBlobSha1(rawBlob)) {
					statusEl.setText('Optional blob hash must be a 40-character lowercase hexadecimal string.');
					return;
				}
				recoveredMergedBlobSha = rawBlob;
			}

			statusEl.setText('');
			submitButton.disabled = true;
			void this.onSubmit({ remotePath, recoveredMergedBlobSha }).then(
				(err) => {
					submitButton.disabled = false;
					if (err === null) {
						this.close();
					} else {
						statusEl.setText(err);
					}
				},
				(error: unknown) => {
					submitButton.disabled = false;
					statusEl.setText(sanitizeErrorSummary(error));
				},
			);
		});
	}

	public onClose(): void {
		this.contentEl.empty();
		this.onDidClose?.();
	}
}

export class DuplicateProfileModal extends Modal {
	public constructor(
		app: App,
		private readonly sourceProfile: AstroSiteProfileV1,
		private readonly existingProfiles: readonly AstroSiteProfileV1[],
		private readonly onSubmit: (submission: DuplicateProfileSubmission) => Promise<string | null>,
		private readonly onDidClose?: () => void,
	) {
		super(app);
	}

	public onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal');

		contentEl.createEl('h3', {
			text: `Duplicate profile ${this.sourceProfile.profileId}`,
			cls: 'bp-modal-title',
		});
		contentEl.createDiv({
			text: 'Credentials (personal access token) are not copied to the duplicated profile.',
			cls: 'bp-banner bp-banner--warning',
		});
		contentEl.createEl('p', {
			text: 'Choose a new profile ID and adjust the target repository, branch, or content directory so it does not overlap an existing profile.',
			cls: 'bp-modal-lead',
		});

		const statusEl = contentEl.createEl('p', { cls: 'bp-error-inline' });
		statusEl.setAttribute('aria-live', 'polite');

		const idField = contentEl.createDiv({ cls: 'bp-field' });
		const idLabel = idField.createEl('label', { text: 'New profile ID', cls: 'bp-field-label' });
		idLabel.htmlFor = 'bp-duplicate-profile-id';
		const idInput = idField.createEl('input', { cls: 'bp-input bp-mono' });
		idInput.type = 'text';
		idInput.placeholder = 'Enter a lowercase profile ID';
		idInput.id = 'bp-duplicate-profile-id';

		const repoField = contentEl.createDiv({ cls: 'bp-field' });
		const repoLabel = repoField.createEl('label', { text: 'Target repository', cls: 'bp-field-label' });
		repoLabel.htmlFor = 'bp-duplicate-target-repo';
		const repoInput = repoField.createEl('input', { cls: 'bp-input bp-mono' });
		repoInput.type = 'text';
		repoInput.value = this.sourceProfile.targetRepo;
		repoInput.id = 'bp-duplicate-target-repo';

		const branchField = contentEl.createDiv({ cls: 'bp-field' });
		const branchLabel = branchField.createEl('label', { text: 'Target branch', cls: 'bp-field-label' });
		branchLabel.htmlFor = 'bp-duplicate-target-branch';
		const branchInput = branchField.createEl('input', { cls: 'bp-input bp-mono' });
		branchInput.type = 'text';
		branchInput.value = this.sourceProfile.targetBranch;
		branchInput.id = 'bp-duplicate-target-branch';

		const contentDirField = contentEl.createDiv({ cls: 'bp-field' });
		const contentDirLabel = contentDirField.createEl('label', { text: 'Content directory', cls: 'bp-field-label' });
		contentDirLabel.htmlFor = 'bp-duplicate-content-dir';
		const contentDirInput = contentDirField.createEl('input', { cls: 'bp-input bp-mono' });
		contentDirInput.type = 'text';
		contentDirInput.value = this.sourceProfile.contentDir;
		contentDirInput.id = 'bp-duplicate-content-dir';

		const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
		const cancelButton = actions.createEl('button', { text: 'Cancel', cls: 'bp-button' });
		cancelButton.type = 'button';
		const submitButton = actions.createEl('button', { text: 'Create duplicate profile', cls: 'bp-button mod-cta' });
		submitButton.type = 'button';

		const validateInputs = (): { readonly ok: true; readonly submission: DuplicateProfileSubmission } | { readonly ok: false; readonly error: string } => {
			const newProfileId = idInput.value.trim();
			const targetRepo = repoInput.value.trim();
			const targetBranch = branchInput.value.trim();
			const contentDirRaw = contentDirInput.value.trim();

			if (!isValidNewProfileId(newProfileId)) {
				return {
					ok: false,
					error: 'New profile ID must be 1-44 lowercase letters, numbers, or single hyphens, and cannot start with "x-".',
				};
			}
			const lowerId = newProfileId.toLowerCase();
			if (this.existingProfiles.some((entry) => entry.profileId.toLowerCase() === lowerId)) {
				return {
					ok: false,
					error: `A site profile with ID "${newProfileId}" already exists.`,
				};
			}
			if (!isValidGitHubRepoSlug(targetRepo)) {
				return {
					ok: false,
					error: 'Target repository must be a valid owner/name slug.',
				};
			}
			if (!isValidGitBranchName(targetBranch)) {
				return {
					ok: false,
					error: 'Target branch must be a valid Git branch name.',
				};
			}
			if (!isPosixRelativePath(contentDirRaw) || !safeRepoTargetPath(contentDirRaw)) {
				return {
					ok: false,
					error: 'Content directory must be a safe repository relative path.',
				};
			}
			const contentDir = asPosixRelativePath(contentDirRaw);
			const overlap = this.existingProfiles.find(
				(entry) => entry.targetRepo.toLowerCase() === targetRepo.toLowerCase()
					&& entry.targetBranch === targetBranch
					&& entry.contentDir === contentDir,
			);
			if (overlap) {
				return {
					ok: false,
					error: `Destination ${targetRepo}@${targetBranch} (${contentDir}) is already used by profile "${overlap.profileId}".`,
				};
			}
			return {
				ok: true,
				submission: {
					newProfileId,
					targetRepo,
					targetBranch,
					contentDir,
				},
			};
		};

		cancelButton.addEventListener('click', () => {
			this.close();
		});

		submitButton.addEventListener('click', () => {
			const validation = validateInputs();
			if (!validation.ok) {
				statusEl.setText(validation.error);
				return;
			}
			statusEl.setText('');
			submitButton.disabled = true;
			void this.onSubmit(validation.submission).then(
				(err) => {
					submitButton.disabled = false;
					if (err === null) {
						this.close();
					} else {
						statusEl.setText(err);
					}
				},
				(error: unknown) => {
					submitButton.disabled = false;
					statusEl.setText(sanitizeErrorSummary(error));
				},
			);
		});
	}

	public onClose(): void {
		this.contentEl.empty();
		this.onDidClose?.();
	}
}

export class DeleteProfileConfirmModal extends Modal {
	private settled = false;

	public constructor(
		app: App,
		private readonly profile: AstroSiteProfileV1,
		private readonly isActive: boolean,
		private readonly onResolve: (confirmed: boolean) => void,
	) {
		super(app);
	}

	public onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal');

		contentEl.createEl('h3', {
			text: `Delete profile ${this.profile.profileId}`,
			cls: 'bp-modal-title',
		});

		const kvList = contentEl.createEl('dl', { cls: 'bp-kv-list' });
		appendKvPair(kvList, 'Profile', this.profile.profileId);
		appendKvPair(kvList, 'Destination', `${this.profile.targetRepo}@${this.profile.targetBranch}`);
		appendKvPair(
			kvList,
			'Status',
			this.isActive
				? 'Currently active (active profile will become unselected)'
				: 'Inactive',
		);

		contentEl.createDiv({
			text: 'This removes the profile configuration and clears its stored GitHub token. Files on GitHub and local publication index history remain untouched.',
			cls: 'bp-banner bp-banner--warning',
		});

		const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
		const cancelButton = actions.createEl('button', { text: 'Cancel', cls: 'bp-button' });
		cancelButton.type = 'button';
		const deleteButton = actions.createEl('button', {
			text: `Delete profile ${this.profile.profileId}`,
			cls: 'bp-button bp-button--danger mod-warning',
		});
		deleteButton.type = 'button';

		cancelButton.addEventListener('click', () => {
			this.finish(false);
		});
		deleteButton.addEventListener('click', () => {
			this.finish(true);
		});
	}

	public onClose(): void {
		this.contentEl.empty();
		if (!this.settled) {
			this.settled = true;
			this.onResolve(false);
		}
	}

	private finish(confirmed: boolean): void {
		if (!this.settled) {
			this.settled = true;
			this.close();
			this.onResolve(confirmed);
		}
	}
}

export function promptDeleteProfileConfirmModal(
	app: App,
	profile: AstroSiteProfileV1,
	isActive: boolean,
): Promise<boolean> {
	return new Promise((resolve) => {
		const modal = new DeleteProfileConfirmModal(app, profile, isActive, resolve);
		modal.open();
	});
}

function appendKvPair(container: HTMLElement, label: string, value: string): void {
	const item = container.createDiv({ cls: 'bp-kv-item' });
	item.createEl('dt', { text: label, cls: 'bp-kv-key' });
	item.createEl('dd', { text: value, cls: 'bp-kv-value bp-mono' });
}

export interface BatchConfirmModalOutcome {
	readonly confirmed: true;
	readonly commitMessage: string;
	readonly prTitle: string;
	readonly acknowledgedConflictPaths: readonly PosixRelativePath[];
	readonly acknowledgedDeleteOldPaths: readonly PosixRelativePath[];
	readonly acknowledgedSafetyFindingIds: readonly string[];
}

const ALL_FOLDERS_VALUE = '__all__';

function formatByteCount(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function batchClassificationBadge(classification: BatchPreparedNote['classification']): {
	readonly label: string;
	readonly dataState: string;
} {
	switch (classification) {
		case 'ready':
			return { label: 'Ready', dataState: 'awaiting-publish-confirmation' };
		case 'conflict':
			return { label: 'Conflict', dataState: 'needs-human-intervention' };
		case 'unchanged':
			return { label: 'Unchanged', dataState: 'idle' };
		case 'blocked':
			return { label: 'Blocked', dataState: 'error' };
	}
}

export class BatchPublishConfirmModal extends Modal {
	private settled = false;

	public constructor(
		app: App,
		private readonly summary: BatchConfirmationSummary,
		private readonly onResolve: (outcome: BatchConfirmModalOutcome | null) => void,
	) {
		super(app);
	}

	public onOpen(): void {
		const { contentEl } = this;
		this.modalEl.addClass('baukasten-press', 'bp-batch-modal-shell');
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal', 'bp-batch-modal');

		const title = this.summary.publishMode === 'direct'
			? `Confirm batch commit to ${stripBidiAndControlChars(this.summary.targetBranch)}`
			: 'Confirm batch pull request creation';
		contentEl.createEl('h3', { text: title, cls: 'bp-modal-title' });

		const kvList = contentEl.createEl('dl', { cls: 'bp-kv-list' });
		appendKvPair(kvList, 'Profile', stripBidiAndControlChars(this.summary.profileId));
		appendKvPair(kvList, 'Action', this.summary.actionLabel);
		appendKvPair(kvList, 'Mode', this.summary.publishMode === 'direct' ? 'Direct commit' : 'Pull request');
		appendKvPair(kvList, 'Repository', `${stripBidiAndControlChars(this.summary.owner)}/${stripBidiAndControlChars(this.summary.repo)}`);
		appendKvPair(kvList, 'Branch', stripBidiAndControlChars(this.summary.targetBranch));
		appendKvPair(kvList, 'Content directory', stripBidiAndControlChars(this.summary.contentDir));
		appendKvPair(kvList, 'Visibility', formatRepositoryVisibilityLabel(this.summary.repositoryVisibility));
		appendKvPair(kvList, 'Notes to publish', String(this.summary.notesToPublish.length));
		appendKvPair(kvList, 'Skipped', String(this.summary.skippedNotes.length));
		appendKvPair(
			kvList,
			'Assets',
			`${this.summary.assetCounts.totalAssetPaths} path(s) (${this.summary.assetCounts.uploadBlobs} upload, ${this.summary.assetCounts.reusableRemoteBlobs} reused, ${this.summary.assetCounts.deduplicatedWithinBatch} dedup)`,
		);
		appendKvPair(kvList, 'Batch snapshot', this.summary.batchSnapshotHash.slice(0, 12));

		const batchVisibilityWarning = buildRepositoryVisibilityWarning(
			this.summary.repositoryVisibility,
			this.summary.publishMode,
		);
		if (batchVisibilityWarning !== null) {
			const warningText = this.summary.repositoryVisibility === 'unavailable' && this.summary.repositoryVisibilityReason
				? `${batchVisibilityWarning} (${stripBidiAndControlChars(this.summary.repositoryVisibilityReason)})`
				: batchVisibilityWarning;
			contentEl.createDiv({
				text: warningText,
				cls: 'bp-banner bp-banner--warning',
			});
		}

		const filesSection = contentEl.createDiv({ cls: 'bp-modal-section' });
		filesSection.createDiv({
			text: `Files to write (${this.summary.filesToWrite.length})`,
			cls: 'bp-field-label',
		});
		const fileList = filesSection.createEl('ul', { cls: 'bp-simple-list bp-mono bp-batch-file-list' });
		for (const filePath of this.summary.filesToWrite) {
			fileList.createEl('li', { text: stripBidiAndControlChars(filePath) });
		}

		const deleteChecks = new Map<PosixRelativePath, HTMLInputElement>();
		let deleteHelper: HTMLParagraphElement | null = null;
		if (this.summary.filesToDelete.length > 0) {
			const deleteSection = contentEl.createDiv({ cls: 'bp-modal-section bp-delete-box' });
			deleteSection.createDiv({
				text: `Files to delete (same commit) (${this.summary.filesToDelete.length})`,
				cls: 'bp-field-label',
			});
			const timingText = this.summary.publishMode === 'direct'
				? 'Old remote file deletions apply immediately upon commit.'
				: 'Old remote files are deleted only when this pull request is merged.';
			deleteSection.createEl('p', { text: timingText, cls: 'bp-muted' });
			const deleteList = deleteSection.createEl('ul', { cls: 'bp-simple-list bp-mono bp-batch-file-list' });
			for (const deletePath of this.summary.filesToDelete) {
				deleteList.createEl('li', { text: stripBidiAndControlChars(deletePath) });
			}
			this.summary.filesToDelete.forEach((deletePath, index) => {
				const safeDeletePath = stripBidiAndControlChars(deletePath);
				const checkLabel = deleteSection.createEl('label', { cls: 'bp-checkbox-row' });
				const checkbox = checkLabel.createEl('input');
				checkbox.type = 'checkbox';
				checkbox.checked = false;
				checkbox.id = `bp-batch-confirm-delete-${index}`;
				checkLabel.createSpan({
					text: `Confirm deleting ${safeDeletePath} in the same commit`,
				});
				deleteChecks.set(deletePath, checkbox);
			});
			deleteHelper = deleteSection.createEl('p', {
				text: 'Check every file deletion box above to enable batch confirmation.',
				cls: 'bp-disabled-reason',
			});
			deleteHelper.id = 'bp-batch-confirm-delete-helper';
		}

		const safetyChecks = new Map<string, HTMLInputElement>();
		let safetyHelper: HTMLParagraphElement | null = null;
		if (this.summary.safetyReviewFindings.length > 0) {
			const findingsByFile = new Map<string, SafetyFinding[]>();
			for (const finding of this.summary.safetyReviewFindings) {
				const existing = findingsByFile.get(finding.filePath);
				if (existing) {
					existing.push(finding);
				} else {
					findingsByFile.set(finding.filePath, [finding]);
				}
			}
			const safetyBox = contentEl.createDiv({ cls: 'bp-modal-section bp-safety-review-box' });
			safetyBox.createDiv({
				text: `Pre-publication privacy review (${this.summary.safetyReviewFindings.length} item(s) across ${findingsByFile.size} affected file(s))`,
				cls: 'bp-field-label',
			});
			safetyBox.createEl('p', {
				text: 'Only affected files are listed below. Review and confirm each item before publishing.',
				cls: 'bp-muted',
			});
			if (this.summary.safetyScanTruncated) {
				safetyBox.createDiv({
					text: 'Additional reviewable findings were omitted after reaching the per-note display limit. Review affected files carefully before confirming.',
					cls: 'bp-banner bp-banner--warning',
				});
			}
			let safetyIndex = 0;
			for (const [filePath, fileFindings] of findingsByFile.entries()) {
				const groupEl = safetyBox.createEl('fieldset', { cls: 'bp-safety-file-group' });
				groupEl.createEl('legend', {
					text: stripBidiAndControlChars(filePath),
					cls: 'bp-safety-file-heading bp-mono',
				});
				for (const finding of fileFindings) {
					const checkLabel = groupEl.createEl('label', { cls: 'bp-checkbox-row' });
					const checkbox = checkLabel.createEl('input');
					checkbox.type = 'checkbox';
					checkbox.checked = false;
					checkbox.id = `bp-batch-confirm-safety-${safetyIndex}`;
					safetyIndex += 1;
					checkLabel.createSpan({
						text: `${formatSafetyFindingLocation(finding)} — ${stripBidiAndControlChars(finding.summary)}`,
					});
					safetyChecks.set(finding.id, checkbox);
				}
			}
			safetyHelper = safetyBox.createEl('p', {
				text: 'Check every privacy review item above to enable batch confirmation.',
				cls: 'bp-disabled-reason',
			});
			safetyHelper.id = 'bp-batch-confirm-safety-helper';
		}

		if (this.summary.skippedNotes.length > 0) {
			const skippedDetails = contentEl.createEl('details', { cls: 'bp-modal-section bp-batch-details' });
			skippedDetails.createEl('summary', {
				text: `Skipped notes (${this.summary.skippedNotes.length})`,
				cls: 'bp-field-label',
			});
			const skippedList = skippedDetails.createEl('ul', { cls: 'bp-simple-list bp-mono' });
			for (const skipped of this.summary.skippedNotes) {
				const reason = skipped.conflictReason ?? skipped.diagnostics[0]?.message ?? skipped.classification;
				skippedList.createEl('li', {
					text: `${stripBidiAndControlChars(skipped.localPath)} — ${skipped.classification}: ${stripBidiAndControlChars(reason)}`,
				});
			}
		}

		if (this.summary.advisories.length > 0) {
			const advBox = contentEl.createDiv({ cls: 'bp-modal-section bp-advisory-box' });
			advBox.createDiv({ text: 'Advisories', cls: 'bp-field-label' });
			const advList = advBox.createEl('ul', { cls: 'bp-simple-list' });
			for (const adv of this.summary.advisories) {
				advList.createEl('li', { text: stripBidiAndControlChars(adv.message) });
			}
		}

		const validationEl = contentEl.createEl('p', { cls: 'bp-error-inline' });
		validationEl.id = 'bp-batch-confirm-text-error';
		validationEl.setAttribute('aria-live', 'polite');
		validationEl.hidden = true;

		const commitField = contentEl.createDiv({ cls: 'bp-field' });
		const commitLabel = commitField.createEl('label', { text: 'Commit message', cls: 'bp-field-label' });
		commitLabel.htmlFor = 'bp-batch-confirm-commit-message';
		const commitInput = commitField.createEl('input', { cls: 'bp-input' });
		commitInput.type = 'text';
		commitInput.value = this.summary.defaultCommitMessage;
		commitInput.id = 'bp-batch-confirm-commit-message';

		let prTitleInput: HTMLInputElement | null = null;
		if (this.summary.publishMode === 'pr') {
			const prField = contentEl.createDiv({ cls: 'bp-field' });
			const prLabel = prField.createEl('label', { text: 'Pull request title', cls: 'bp-field-label' });
			prLabel.htmlFor = 'bp-batch-confirm-pr-title';
			prTitleInput = prField.createEl('input', { cls: 'bp-input' });
			prTitleInput.type = 'text';
			prTitleInput.value = this.summary.defaultPrTitle;
			prTitleInput.id = 'bp-batch-confirm-pr-title';
		}

		const conflictChecks = new Map<PosixRelativePath, HTMLInputElement>();
		let conflictHelper: HTMLParagraphElement | null = null;
		if (this.summary.includedConflictPaths.length > 0) {
			const conflictBox = contentEl.createDiv({ cls: 'bp-modal-section bp-conflict-box' });
			conflictBox.createEl('p', {
				text: 'Acknowledge each conflicting remote note individually before confirming overwrite.',
				cls: 'bp-conflict-reason',
			});
			this.summary.includedConflictPaths.forEach((conflictPath, index) => {
				const note = this.summary.notesToPublish.find((entry) => entry.localPath === conflictPath);
				const checkLabel = conflictBox.createEl('label', { cls: 'bp-checkbox-row' });
				const checkbox = checkLabel.createEl('input');
				checkbox.type = 'checkbox';
				checkbox.checked = false;
				checkbox.id = `bp-batch-confirm-conflict-${index}`;
				const reasonSuffix = note?.conflictReason ? ` (${stripBidiAndControlChars(note.conflictReason)})` : '';
				checkLabel.createSpan({
					text: `Overwrite ${stripBidiAndControlChars(note?.targetNotePath ?? conflictPath)}${reasonSuffix}`,
				});
				conflictChecks.set(conflictPath, checkbox);
			});
			conflictHelper = conflictBox.createEl('p', {
				text: 'Check every conflict overwrite box above to enable batch confirmation.',
				cls: 'bp-disabled-reason',
			});
			conflictHelper.id = 'bp-batch-confirm-conflict-helper';
		}

		const totalIntraBatchLinks = this.summary.notesToPublish.reduce(
			(sum, note) => sum + (note.intraBatchLinkCount ?? 0),
			0,
		);
		if (totalIntraBatchLinks > 0) {
			const timing = this.summary.publishMode === 'direct'
				? 'they resolve in the same atomic commit.'
				: 'they resolve together when the pull request merges.';
			contentEl.createDiv({
				text: `Resolved ${totalIntraBatchLinks} intra-batch link(s); ${timing}`,
				cls: 'bp-banner bp-banner--neutral',
			});
		}

		contentEl.createDiv({
			text: this.summary.deploymentTruthNotice,
			cls: 'bp-banner bp-banner--neutral',
		});

		const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
		const backButton = actions.createEl('button', {
			text: 'Back to review',
			cls: 'bp-button',
		});
		backButton.type = 'button';

		const isWarningAction = this.summary.includedConflictPaths.length > 0
			|| this.summary.filesToDelete.length > 0
			|| this.summary.safetyReviewFindings.length > 0
			|| this.summary.repositoryVisibility === 'public'
			|| this.summary.repositoryVisibility === 'unavailable';
		const confirmButton = actions.createEl('button', {
			text: this.summary.publishMode === 'direct'
				? 'Confirm batch direct commit'
				: 'Confirm batch pull request',
			cls: isWarningAction ? 'bp-button mod-warning' : 'bp-button mod-cta',
		});
		confirmButton.type = 'button';

		const syncState = (): void => {
			const commitMessage = commitInput.value;
			const prTitle = prTitleInput ? prTitleInput.value : undefined;
			const textCheck = validateBatchCommitText({
				commitMessage,
				...(prTitle !== undefined ? { prTitle } : {}),
			});
			const allConflictsAcked = this.summary.includedConflictPaths.every(
				(conflictPath) => conflictChecks.get(conflictPath)?.checked === true,
			);
			const allDeletesAcked = this.summary.filesToDelete.every(
				(deletePath) => deleteChecks.get(deletePath)?.checked === true,
			);
			const allSafetyAcked = this.summary.safetyReviewFindings.every(
				(finding) => safetyChecks.get(finding.id)?.checked === true,
			);

			if (!textCheck.ok) {
				validationEl.hidden = false;
				validationEl.setText(textCheck.error);
			} else {
				validationEl.hidden = true;
				validationEl.setText('');
			}
			if (conflictHelper) {
				conflictHelper.hidden = allConflictsAcked;
			}
			if (deleteHelper) {
				deleteHelper.hidden = allDeletesAcked;
			}
			if (safetyHelper) {
				safetyHelper.hidden = allSafetyAcked;
			}

			const describedBy: string[] = [];
			if (!textCheck.ok) {
				describedBy.push(validationEl.id);
			}
			if (!allConflictsAcked && conflictHelper) {
				describedBy.push(conflictHelper.id);
			}
			if (!allDeletesAcked && deleteHelper) {
				describedBy.push(deleteHelper.id);
			}
			if (!allSafetyAcked && safetyHelper) {
				describedBy.push(safetyHelper.id);
			}
			const enabled = textCheck.ok && allConflictsAcked && allDeletesAcked && allSafetyAcked;
			confirmButton.disabled = !enabled;
			if (describedBy.length > 0) {
				confirmButton.setAttribute('aria-describedby', describedBy.join(' '));
			} else {
				confirmButton.removeAttribute('aria-describedby');
			}
		};

		commitInput.addEventListener('input', syncState);
		if (prTitleInput) {
			prTitleInput.addEventListener('input', syncState);
		}
		for (const checkbox of conflictChecks.values()) {
			checkbox.addEventListener('change', syncState);
		}
		for (const checkbox of deleteChecks.values()) {
			checkbox.addEventListener('change', syncState);
		}
		for (const checkbox of safetyChecks.values()) {
			checkbox.addEventListener('change', syncState);
		}
		syncState();

		backButton.addEventListener('click', () => {
			this.finish(null);
		});
		confirmButton.addEventListener('click', () => {
			const textCheck = validateBatchCommitText({
				commitMessage: commitInput.value,
				...(prTitleInput ? { prTitle: prTitleInput.value } : {}),
			});
			const acknowledgedConflictPaths = this.summary.includedConflictPaths.filter(
				(conflictPath) => conflictChecks.get(conflictPath)?.checked === true,
			);
			const acknowledgedDeleteOldPaths = this.summary.filesToDelete.filter(
				(deletePath) => deleteChecks.get(deletePath)?.checked === true,
			);
			const acknowledgedSafetyFindingIds = this.summary.safetyReviewFindings
				.filter((finding) => safetyChecks.get(finding.id)?.checked === true)
				.map((finding) => finding.id);
			if (
				!textCheck.ok
				|| acknowledgedConflictPaths.length !== this.summary.includedConflictPaths.length
				|| acknowledgedDeleteOldPaths.length !== this.summary.filesToDelete.length
				|| acknowledgedSafetyFindingIds.length !== this.summary.safetyReviewFindings.length
			) {
				syncState();
				return;
			}
			this.finish({
				confirmed: true,
				commitMessage: commitInput.value,
				prTitle: prTitleInput ? prTitleInput.value : this.summary.defaultPrTitle,
				acknowledgedConflictPaths,
				acknowledgedDeleteOldPaths,
				acknowledgedSafetyFindingIds,
			});
		});
	}

	public onClose(): void {
		this.modalEl.removeClass('baukasten-press', 'bp-batch-modal-shell');
		this.contentEl.empty();
		if (!this.settled) {
			this.settled = true;
			this.onResolve(null);
		}
	}

	private finish(outcome: BatchConfirmModalOutcome | null): void {
		if (!this.settled) {
			this.settled = true;
			this.close();
			this.onResolve(outcome);
		}
	}
}

export class BatchPublishModal extends Modal {
	private unsubscribe: (() => void) | null = null;
	private phase: 'selection' | 'workflow' = 'selection';
	private allNotes: readonly PosixRelativePath[] = [];
	private selectedPaths = new Set<PosixRelativePath>();
	private includedConflictPaths = new Set<PosixRelativePath>();
	private deleteOldLocalPaths = new Set<PosixRelativePath>();
	private folderFilter: string = ALL_FOLDERS_VALUE;
	private searchQuery = '';
	private childConfirmModal: BatchPublishConfirmModal | null = null;

	public constructor(
		app: App,
		private readonly coordinator: PublishWorkflowCoordinator,
		private readonly vault: VaultSourcePort | undefined,
		private readonly onDidClose?: () => void,
	) {
		super(app);
	}

	public onOpen(): void {
		this.modalEl.addClass('baukasten-press', 'bp-batch-modal-shell');
		this.allNotes = this.vault?.listMarkdownNotes ? this.vault.listMarkdownNotes() : [];
		const activePath = this.coordinator.getState().context.activeSourcePath;
		if (activePath !== null && this.allNotes.includes(activePath)) {
			this.folderFilter = posixDirname(activePath);
			this.selectedPaths.add(activePath);
		} else {
			this.folderFilter = ALL_FOLDERS_VALUE;
		}

		const currentBatch = this.coordinator.getBatchState();
		if (currentBatch.kind !== 'idle') {
			this.phase = 'workflow';
		}

		this.unsubscribe = this.coordinator.subscribeBatch((state) => {
			if (state.kind !== 'idle') {
				this.phase = 'workflow';
			}
			this.render();
		});
		this.render();
	}

	public onClose(): void {
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}
		if (this.childConfirmModal) {
			const child = this.childConfirmModal;
			this.childConfirmModal = null;
			child.close();
		}
		const state = this.coordinator.getBatchState();
		if (state.kind === 'preparing') {
			this.coordinator.cancelBatchPreflight();
		} else if (state.kind === 'confirming') {
			this.deleteOldLocalPaths.clear();
			this.coordinator.resetBatchState();
		} else if (
			state.kind === 'review-ready'
			|| state.kind === 'stale'
			|| state.kind === 'error'
			|| state.kind === 'completed'
		) {
			this.deleteOldLocalPaths.clear();
			this.coordinator.resetBatchState();
		}
		this.modalEl.removeClass('baukasten-press', 'bp-batch-modal-shell');
		this.contentEl.empty();
		this.onDidClose?.();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal', 'bp-batch-modal');

		const batchState = this.coordinator.getBatchState();
		if (this.phase === 'selection' || batchState.kind === 'idle') {
			this.renderSelectionPhase(contentEl);
			return;
		}
		this.renderWorkflowPhase(contentEl, batchState);
	}

	private getFilteredNotes(): readonly PosixRelativePath[] {
		const query = this.searchQuery.trim().toLowerCase();
		return this.allNotes.filter((notePath) => {
			if (this.folderFilter !== ALL_FOLDERS_VALUE && posixDirname(notePath) !== this.folderFilter) {
				return false;
			}
			if (query.length > 0 && !notePath.toLowerCase().includes(query)) {
				return false;
			}
			return true;
		});
	}

	private renderSelectionPhase(contentEl: HTMLElement): void {
		const profile = this.coordinator.getState().context.profile;
		contentEl.setAttribute('aria-busy', 'false');
		contentEl.createEl('h3', { text: 'Batch publish notes', cls: 'bp-modal-title' });

		if (profile !== null) {
			const headerKv = contentEl.createEl('dl', { cls: 'bp-kv-list' });
			appendKvPair(headerKv, 'Profile', stripBidiAndControlChars(profile.profileId));
			appendKvPair(headerKv, 'Destination', stripBidiAndControlChars(`${profile.targetRepo}@${profile.targetBranch}`));
			appendKvPair(headerKv, 'Mode', profile.publishMode === 'direct' ? 'Direct commit' : 'Pull request');
		} else {
			contentEl.createDiv({
				text: 'Configure an active Astro site profile and GitHub token in settings before preparing a batch.',
				cls: 'bp-banner bp-banner--warning',
			});
		}

		contentEl.createDiv({
			text: 'Source notes are read-only inputs.',
			cls: 'bp-banner bp-banner--neutral',
		});

		const counterEl = contentEl.createDiv({ cls: 'bp-batch-counter bp-mono' });
		counterEl.setAttribute('aria-live', 'polite');

		const maxBanner = contentEl.createDiv({
			text: `Maximum of ${MAX_BATCH_NOTES} notes selected. Uncheck a note to select another.`,
			cls: 'bp-banner bp-banner--warning',
		});

		const folderSet = new Set<string>();
		for (const notePath of this.allNotes) {
			folderSet.add(posixDirname(notePath));
		}
		const folders = Array.from(folderSet).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

		const toolbar = contentEl.createDiv({ cls: 'bp-batch-toolbar' });
		const folderField = toolbar.createDiv({ cls: 'bp-batch-filter-field' });
		const folderLabel = folderField.createEl('label', { text: 'Folder', cls: 'bp-field-label' });
		folderLabel.htmlFor = 'bp-batch-folder-filter';
		const folderSelect = folderField.createEl('select', { cls: 'dropdown bp-select' });
		folderSelect.id = 'bp-batch-folder-filter';
		const allOpt = folderSelect.createEl('option', { text: 'All folders' });
		allOpt.value = ALL_FOLDERS_VALUE;
		for (const folder of folders) {
			const opt = folderSelect.createEl('option', {
				text: folder === '' ? 'Vault root' : stripBidiAndControlChars(folder),
			});
			opt.value = folder;
		}
		folderSelect.value = this.folderFilter;

		const searchField = toolbar.createDiv({ cls: 'bp-batch-filter-field' });
		const searchLabel = searchField.createEl('label', { text: 'Search notes', cls: 'bp-field-label' });
		searchLabel.htmlFor = 'bp-batch-search-input';
		const searchInput = searchField.createEl('input', { cls: 'bp-input' });
		searchInput.type = 'search';
		searchInput.id = 'bp-batch-search-input';
		searchInput.value = this.searchQuery;
		searchInput.placeholder = 'Filter by note path';

		const toolbarBtns = toolbar.createDiv({ cls: 'bp-actions' });
		const selectAllBtn = toolbarBtns.createEl('button', {
			text: 'Select all in folder',
			cls: 'bp-button',
		});
		selectAllBtn.type = 'button';
		const clearBtn = toolbarBtns.createEl('button', {
			text: 'Clear selection',
			cls: 'bp-button',
		});
		clearBtn.type = 'button';

		const listWrap = contentEl.createDiv({ cls: 'bp-batch-picker-list' });
		const helperEl = contentEl.createEl('p', {
			text: 'Select at least one Markdown note to prepare the batch.',
			cls: 'bp-disabled-reason',
		});
		helperEl.id = 'bp-batch-prepare-disabled-reason';

		const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
		const cancelBtn = actions.createEl('button', { text: 'Cancel', cls: 'bp-button' });
		cancelBtn.type = 'button';
		const prepareBtn = actions.createEl('button', {
			cls: 'bp-button mod-cta',
		});
		prepareBtn.type = 'button';

		const syncControls = (): void => {
			const count = this.selectedPaths.size;
			counterEl.setText(`Selected: ${count} of ${MAX_BATCH_NOTES} notes`);
			maxBanner.hidden = count < MAX_BATCH_NOTES;
			prepareBtn.setText(`Prepare batch (${count} notes)`);
			const canPrepare = count > 0 && profile !== null && this.coordinator.getState().context.hasPat;
			prepareBtn.disabled = !canPrepare;
			helperEl.hidden = canPrepare;
			if (!canPrepare) {
				helperEl.setText(
					profile === null || !this.coordinator.getState().context.hasPat
						? 'Configure an active profile and GitHub token in settings before preparing.'
						: 'Select at least one Markdown note to prepare the batch.',
				);
				prepareBtn.setAttribute('aria-describedby', helperEl.id);
			} else {
				prepareBtn.removeAttribute('aria-describedby');
			}
		};

		const checkboxEntries: Array<{ readonly notePath: PosixRelativePath; readonly checkbox: HTMLInputElement }> = [];
		const syncCheckboxDisabledStates = (): void => {
			const atMax = this.selectedPaths.size >= MAX_BATCH_NOTES;
			for (const entry of checkboxEntries) {
				const isChecked = this.selectedPaths.has(entry.notePath);
				entry.checkbox.checked = isChecked;
				entry.checkbox.disabled = atMax && !isChecked;
			}
		};

		const renderList = (): void => {
			listWrap.empty();
			checkboxEntries.length = 0;
			const filtered = this.getFilteredNotes();
			if (filtered.length === 0) {
				listWrap.createEl('p', {
					text: this.allNotes.length === 0
						? 'No publishable Markdown notes were found in this vault.'
						: 'No Markdown notes match the current folder and search filter.',
					cls: 'bp-muted',
				});
				return;
			}
			const atMax = this.selectedPaths.size >= MAX_BATCH_NOTES;
			filtered.forEach((notePath, index) => {
				const isChecked = this.selectedPaths.has(notePath);
				const rowLabel = listWrap.createEl('label', { cls: 'bp-checkbox-row bp-batch-picker-row' });
				const checkbox = rowLabel.createEl('input');
				checkbox.type = 'checkbox';
				checkbox.id = `bp-batch-item-${index}`;
				checkbox.checked = isChecked;
				checkbox.disabled = atMax && !isChecked;
				checkbox.addEventListener('change', () => {
					if (checkbox.checked) {
						if (this.selectedPaths.size < MAX_BATCH_NOTES) {
							this.selectedPaths.add(notePath);
						} else {
							checkbox.checked = false;
						}
					} else {
						this.selectedPaths.delete(notePath);
					}
					syncControls();
					syncCheckboxDisabledStates();
				});
				checkboxEntries.push({ notePath, checkbox });
				rowLabel.createSpan({
					text: stripBidiAndControlChars(notePath),
					cls: 'bp-mono',
				});
			});
		};

		folderSelect.addEventListener('change', () => {
			this.folderFilter = folderSelect.value;
			renderList();
		});
		searchInput.addEventListener('input', () => {
			this.searchQuery = searchInput.value;
			renderList();
		});
		selectAllBtn.addEventListener('click', () => {
			const filtered = this.getFilteredNotes();
			for (const notePath of filtered) {
				if (this.selectedPaths.size >= MAX_BATCH_NOTES) {
					break;
				}
				this.selectedPaths.add(notePath);
			}
			syncControls();
			syncCheckboxDisabledStates();
		});
		clearBtn.addEventListener('click', () => {
			this.selectedPaths.clear();
			syncControls();
			syncCheckboxDisabledStates();
		});
		cancelBtn.addEventListener('click', () => {
			this.close();
		});
		prepareBtn.addEventListener('click', () => {
			if (this.selectedPaths.size === 0) {
				return;
			}
			this.includedConflictPaths.clear();
			this.deleteOldLocalPaths.clear();
			this.phase = 'workflow';
			void this.coordinator.prepareBatch(Array.from(this.selectedPaths));
		});

		syncControls();
		renderList();
	}

	private renderWorkflowPhase(contentEl: HTMLElement, state: BatchWorkflowState): void {
		switch (state.kind) {
			case 'idle':
				this.renderSelectionPhase(contentEl);
				return;
			case 'preparing': {
				contentEl.setAttribute('aria-busy', 'true');
				contentEl.createEl('h3', { text: 'Preparing batch pre-flight', cls: 'bp-modal-title' });
				const liveEl = contentEl.createEl('p', {
					text: `Checking ${state.currentIndex} of ${state.totalCount} notes...`,
					cls: 'bp-modal-lead',
				});
				liveEl.setAttribute('aria-live', 'polite');
				if (state.currentPath) {
					contentEl.createDiv({
						text: stripBidiAndControlChars(state.currentPath),
						cls: 'bp-mono bp-muted',
					});
				}
				const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
				const cancelBtn = actions.createEl('button', {
					text: 'Cancel pre-flight',
					cls: 'bp-button',
				});
				cancelBtn.type = 'button';
				cancelBtn.addEventListener('click', () => {
					cancelBtn.disabled = true;
					cancelBtn.setText('Cancelling...');
					this.coordinator.cancelBatchPreflight();
					this.phase = 'selection';
				});
				return;
			}
			case 'review-ready':
			case 'confirming': {
				const { review } = state;
				contentEl.setAttribute('aria-busy', 'false');
				contentEl.createEl('h3', { text: 'Review batch publication', cls: 'bp-modal-title' });

				const counts = contentEl.createDiv({ cls: 'bp-batch-counts' });
				const badges: readonly { readonly text: string; readonly dataState: string }[] = [
					{ text: `Ready: ${review.summary.readyCount}`, dataState: 'awaiting-publish-confirmation' },
					{ text: `Conflict: ${review.summary.conflictCount}`, dataState: 'needs-human-intervention' },
					{ text: `Unchanged: ${review.summary.unchangedCount}`, dataState: 'idle' },
					{ text: `Blocked: ${review.summary.blockedCount}`, dataState: 'error' },
				];
				for (const item of badges) {
					const badge = counts.createSpan({ text: item.text, cls: 'bp-status' });
					badge.setAttribute('data-state', item.dataState);
				}

				contentEl.createDiv({
					text: `Assets: ${review.summary.totalAssetPaths} path(s) (${review.summary.uploadAssetBlobs} upload, ${review.summary.reusableRemoteBlobs} reused remotely, ${review.summary.deduplicatedWithinBatch} dedup) · Markdown ${formatByteCount(review.summary.totalMarkdownBytes)} · Media ${formatByteCount(review.summary.totalMediaBytes)}`,
					cls: 'bp-muted bp-mono',
				});

				const intraBatchBanner = contentEl.createDiv({
					text: review.profile.publishMode === 'direct'
						? 'Cross-note links within this batch resolve in the same atomic commit.'
						: 'Cross-note links within this batch resolve together when the pull request merges.',
					cls: 'bp-banner bp-banner--neutral',
				});
				intraBatchBanner.hidden = true;

				const tableWrap = contentEl.createDiv({ cls: 'bp-table-wrap bp-batch-review-table' });
				const table = tableWrap.createEl('table', { cls: 'bp-table bp-batch-table' });
				const headRow = table.createEl('thead').createEl('tr');
				headRow.createEl('th', { text: 'Include', attr: { scope: 'col' } });
				headRow.createEl('th', { text: 'Status', attr: { scope: 'col' } });
				headRow.createEl('th', { text: 'Source note (read-only)', attr: { scope: 'col' } });
				headRow.createEl('th', { text: 'Target path', attr: { scope: 'col' } });
				headRow.createEl('th', { text: 'Assets', attr: { scope: 'col' } });
				headRow.createEl('th', { text: 'Details', attr: { scope: 'col' } });

				const tbody = table.createEl('tbody');
				const migratedNotes = review.notes.filter(
					(note): note is BatchPreparedNote & { readonly migration: NonNullable<BatchPreparedNote['migration']> } => (
						note.migration !== null
					),
				);
				const migrationControls = new Map<PosixRelativePath, {
					readonly keepRadio: HTMLInputElement;
					readonly deleteRadio: HTMLInputElement;
					readonly reasonEl: HTMLParagraphElement;
					readonly note: BatchPreparedNote & { readonly migration: NonNullable<BatchPreparedNote['migration']> };
				}>();

				const syncMigrationControls = (): void => {
					for (const ctrl of migrationControls.values()) {
						const { note, keepRadio, deleteRadio, reasonEl } = ctrl;
						const excludedConflict = note.classification === 'conflict' && !this.includedConflictPaths.has(note.localPath);
						const blocked = note.classification === 'blocked';
						const isConfirming = state.kind === 'confirming';
						const referencedLegacyBase = note.classification === 'conflict' && review.notes.some(
							(other) => (
								(
									other.classification === 'ready'
									|| (other.classification === 'conflict' && this.includedConflictPaths.has(other.localPath))
								)
								&& other.resolvedLegacyBaseLocalPaths?.includes(note.localPath) === true
							),
						);
						const disabled = !note.migration.deleteOldEligible
							|| blocked
							|| excludedConflict
							|| referencedLegacyBase
							|| isConfirming;
						if (disabled && this.deleteOldLocalPaths.has(note.localPath)) {
							this.deleteOldLocalPaths.delete(note.localPath);
						}
						const shouldDelete = this.deleteOldLocalPaths.has(note.localPath);
						keepRadio.checked = !shouldDelete;
						deleteRadio.checked = shouldDelete;
						keepRadio.disabled = isConfirming || blocked || excludedConflict;
						deleteRadio.disabled = disabled;
						const reasonText = isConfirming
							? 'Confirmation dialog is open.'
							: blocked
								? 'Resolve blocking diagnostics before deleting this old remote file.'
								: excludedConflict
									? 'Include this conflicting note above to enable old file cleanup.'
									: referencedLegacyBase
										? 'Another note in this batch still links to this old remote URL; keep the old file or resolve the conflict and re-prepare the batch.'
										: !note.migration.deleteOldEligible
											? note.migration.deleteOldIneligibleReason
											: null;
						if (reasonText !== null) {
							reasonEl.hidden = false;
							reasonEl.setText(reasonText);
							deleteRadio.setAttribute('aria-describedby', reasonEl.id);
						} else {
							reasonEl.hidden = true;
							reasonEl.setText('');
							deleteRadio.removeAttribute('aria-describedby');
						}
					}
				};

				if (migratedNotes.length > 0) {
					const migrationsSection = contentEl.createDiv({ cls: 'bp-batch-migrations' });
					migrationsSection.createEl('h4', {
						text: `Path migrations (${migratedNotes.length})`,
						cls: 'bp-panel-title',
					});
					migrationsSection.createEl('p', {
						text: 'Deletion removes only the tracked old Markdown file. Previously published media assets are not deleted.',
						cls: 'bp-muted bp-migration-note',
					});
					migratedNotes.forEach((note, mIndex) => {
						const safeOld = stripBidiAndControlChars(note.migration.oldRemotePath);
						const safeNew = stripBidiAndControlChars(note.migration.newRemotePath);
						const fieldset = migrationsSection.createEl('fieldset', { cls: 'bp-panel bp-batch-migration-card' });
						fieldset.createEl('legend', {
							text: `${safeOld} -> ${safeNew}`,
							cls: 'bp-field-label bp-mono bp-migration-header',
						});
						fieldset.createEl('p', {
							text: `Old remote file status: ${formatOldRemoteFileStatusText(note.migration.oldFileStatus)}`,
							cls: 'bp-muted',
						});

						const radioName = `bp-batch-migration-${mIndex}`;
						const keepLabel = fieldset.createEl('label', { cls: 'bp-radio-row' });
						const keepRadio = keepLabel.createEl('input');
						keepRadio.type = 'radio';
						keepRadio.name = radioName;
						keepRadio.value = 'keep-old';
						keepRadio.addEventListener('change', () => {
							if (keepRadio.checked) {
								this.deleteOldLocalPaths.delete(note.localPath);
								syncMigrationControls();
							}
						});
						keepLabel.createSpan({ text: 'Keep old remote file' });

						const deleteLabel = fieldset.createEl('label', { cls: 'bp-radio-row' });
						const deleteRadio = deleteLabel.createEl('input');
						deleteRadio.type = 'radio';
						deleteRadio.name = radioName;
						deleteRadio.value = 'delete-old';
						deleteRadio.addEventListener('change', () => {
							if (deleteRadio.checked && note.migration.deleteOldEligible) {
								this.deleteOldLocalPaths.add(note.localPath);
								syncMigrationControls();
							}
						});
						deleteLabel.createSpan({ text: 'Delete old remote file in the same commit' });

						const reasonEl = fieldset.createEl('p', { cls: 'bp-disabled-reason' });
						reasonEl.id = `bp-batch-migration-reason-${mIndex}`;
						reasonEl.hidden = true;
						migrationControls.set(note.localPath, { keepRadio, deleteRadio, reasonEl, note });
					});
				}

				const helperEl = contentEl.createEl('p', { cls: 'bp-disabled-reason' });
				helperEl.id = 'bp-batch-review-disabled-reason';

				const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
				const backBtn = actions.createEl('button', {
					text: 'Back to selection',
					cls: 'bp-button',
				});
				backBtn.type = 'button';
				backBtn.disabled = state.kind === 'confirming';

				const confirmBtn = actions.createEl('button', { cls: 'bp-button' });
				confirmBtn.type = 'button';

				const syncReviewFooter = (): void => {
					const activeConflictCount = review.notes.filter(
						(note) => note.classification === 'conflict' && this.includedConflictPaths.has(note.localPath),
					).length;
					const hasIntraBatchLinks = review.notes.some(
						(note) => (
							(note.intraBatchLinkCount ?? 0) > 0
							&& (
								note.classification === 'ready'
								|| (note.classification === 'conflict' && this.includedConflictPaths.has(note.localPath))
							)
						),
					);
					intraBatchBanner.hidden = !hasIntraBatchLinks;
					const totalToPublish = review.summary.readyCount + activeConflictCount;
					confirmBtn.setText(`Review and confirm ${totalToPublish} notes...`);
					confirmBtn.className = activeConflictCount > 0 ? 'bp-button mod-warning' : 'bp-button mod-cta';
					const enabled = totalToPublish > 0 && state.kind === 'review-ready';
					confirmBtn.disabled = !enabled;
					if (totalToPublish === 0) {
						helperEl.hidden = false;
						helperEl.setText('No ready or selected conflict notes are available to publish.');
						confirmBtn.setAttribute('aria-describedby', helperEl.id);
					} else if (state.kind === 'confirming') {
						helperEl.hidden = false;
						helperEl.setText('Confirmation dialog is open.');
						confirmBtn.setAttribute('aria-describedby', helperEl.id);
					} else {
						helperEl.hidden = true;
						confirmBtn.removeAttribute('aria-describedby');
					}
					syncMigrationControls();
				};

				review.notes.forEach((note, index) => {
					const row = tbody.createEl('tr');
					const includeCell = row.createEl('td');
					if (note.classification === 'conflict') {
						const checkbox = includeCell.createEl('input');
						checkbox.type = 'checkbox';
						checkbox.id = `bp-batch-item-${index}`;
						checkbox.checked = this.includedConflictPaths.has(note.localPath);
						checkbox.disabled = state.kind === 'confirming';
						checkbox.setAttribute('aria-label', `Include conflicting note ${stripBidiAndControlChars(note.localPath)}`);
						checkbox.addEventListener('change', () => {
							if (checkbox.checked) {
								this.includedConflictPaths.add(note.localPath);
							} else {
								this.includedConflictPaths.delete(note.localPath);
								this.deleteOldLocalPaths.delete(note.localPath);
							}
							syncReviewFooter();
						});
					} else {
						includeCell.setText(note.classification === 'ready' ? 'Auto' : 'Skip');
					}

					const statusCell = row.createEl('td');
					const badgeInfo = batchClassificationBadge(note.classification);
					const statusBadge = statusCell.createSpan({ text: badgeInfo.label, cls: 'bp-status' });
					statusBadge.setAttribute('data-state', badgeInfo.dataState);

					row.createEl('td', { text: stripBidiAndControlChars(note.localPath), cls: 'bp-mono' });
					const targetText = note.migration !== null
						? `${stripBidiAndControlChars(note.migration.oldRemotePath)} -> ${stripBidiAndControlChars(note.migration.newRemotePath)}`
						: note.targetNotePath
							? stripBidiAndControlChars(note.targetNotePath)
							: '—';
					row.createEl('td', {
						text: targetText,
						cls: 'bp-mono',
					});
					row.createEl('td', { text: String(note.processedAssets.length), cls: 'bp-mono' });

					const detailParts: string[] = [];
					if (note.migration !== null) {
						detailParts.push(
							`Remote path migration detected: ${stripBidiAndControlChars(note.migration.oldRemotePath)} -> ${stripBidiAndControlChars(note.migration.newRemotePath)}`,
						);
					}
					if (note.conflictReason) {
						detailParts.push(stripBidiAndControlChars(note.conflictReason));
					}
					if (note.openPrAdvisory) {
						detailParts.push(stripBidiAndControlChars(note.openPrAdvisory));
					}
					for (const diag of note.diagnostics) {
						if (diag.severity !== 'advisory' || detailParts.length === 0) {
							detailParts.push(`${diag.code}: ${stripBidiAndControlChars(diag.message)}`);
						}
					}
					if (note.safetyReviewFindings.length > 0) {
						detailParts.push(
							`${note.safetyReviewFindings.length} privacy review item(s) to confirm.`,
						);
					}
					if (
						(note.intraBatchLinkCount ?? 0) > 0
						&& (note.classification === 'ready' || note.classification === 'conflict')
					) {
						detailParts.push(`Resolved ${note.intraBatchLinkCount} intra-batch link(s).`);
					}
					if (note.blockedByExcludedBatchLink === true) {
						detailParts.push('Links to a batch note that is blocked, conflicting, or excluded from this publish set.');
					}
					row.createEl('td', { text: detailParts.join(' · ') || 'Ready to publish.' });
				});

				backBtn.addEventListener('click', () => {
					this.phase = 'selection';
					this.deleteOldLocalPaths.clear();
					this.coordinator.resetBatchState();
				});
				confirmBtn.addEventListener('click', () => {
					void this.openConfirmStep();
				});
				syncReviewFooter();
				return;
			}
			case 'publishing': {
				contentEl.setAttribute('aria-busy', 'true');
				contentEl.createEl('h3', { text: 'Publishing batch to GitHub', cls: 'bp-modal-title' });
				const message = state.progress
					? `${stripBidiAndControlChars(state.progress.label)} (${state.progress.currentIndex}/${state.progress.totalCount})`
					: 'Writing local batch intent and uploading blobs serially...';
				const statusEl = contentEl.createEl('p', { text: message, cls: 'bp-modal-lead' });
				statusEl.setAttribute('aria-live', 'polite');
				return;
			}
			case 'completed': {
				const { outcome } = state;
				contentEl.setAttribute('aria-busy', 'false');
				contentEl.createEl('h3', { text: 'Batch publish recorded on GitHub', cls: 'bp-modal-title' });

				const kv = contentEl.createEl('dl', { cls: 'bp-kv-list' });
				appendKvPair(kv, 'Mode', outcome.mode === 'direct' ? 'Direct commit' : 'Pull request');
				appendKvPair(kv, 'Commit hash', outcome.commitSha);
				if (outcome.prNumber !== null) {
					appendKvPair(kv, 'Pull request', `#${outcome.prNumber}`);
				}
				if (outcome.prBranch !== null) {
					appendKvPair(kv, 'Branch', outcome.prBranch);
				}
				appendKvPair(
					kv,
					'Asset transfer',
					`${outcome.assetTransfer.totalAssetPaths} path(s) (${outcome.assetTransfer.uploadedBlobs} uploaded, ${outcome.assetTransfer.reusedRemoteBlobs} reused, ${outcome.assetTransfer.deduplicatedWithinBatch} dedup)`,
				);

				if (outcome.prUrl && isSafeHttpsUrl(outcome.prUrl, 'github.com')) {
					const prLink = contentEl.createEl('a', { text: 'Open pull request on GitHub', cls: 'bp-link' });
					prLink.href = outcome.prUrl;
					prLink.target = '_blank';
					prLink.rel = 'noopener noreferrer';
				}
				if (outcome.commitUrl && isSafeHttpsUrl(outcome.commitUrl, 'github.com')) {
					const commitLink = contentEl.createEl('a', { text: 'Open commit on GitHub', cls: 'bp-link' });
					commitLink.href = outcome.commitUrl;
					commitLink.target = '_blank';
					commitLink.rel = 'noopener noreferrer';
				}

				const pubSection = contentEl.createDiv({ cls: 'bp-modal-section' });
				pubSection.createDiv({
					text: `Published notes (${outcome.publishedRemotePaths.length})`,
					cls: 'bp-field-label',
				});
				const pubList = pubSection.createEl('ul', { cls: 'bp-simple-list bp-mono bp-batch-file-list' });
				for (const remotePath of outcome.publishedRemotePaths) {
					pubList.createEl('li', { text: stripBidiAndControlChars(remotePath) });
				}

				if (outcome.skippedNotes.length > 0) {
					const skipDetails = contentEl.createEl('details', { cls: 'bp-modal-section bp-batch-details' });
					skipDetails.createEl('summary', {
						text: `Skipped notes (${outcome.skippedNotes.length})`,
						cls: 'bp-field-label',
					});
					const skipList = skipDetails.createEl('ul', { cls: 'bp-simple-list bp-mono' });
					for (const skipped of outcome.skippedNotes) {
						skipList.createEl('li', {
							text: `${stripBidiAndControlChars(skipped.localPath)} — ${skipped.classification}: ${stripBidiAndControlChars(skipped.reason)}`,
						});
					}
				}

				contentEl.createDiv({
					text: outcome.deploymentTruthNotice,
					cls: 'bp-banner bp-banner--neutral',
				});

				const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
				const closeBtn = actions.createEl('button', { text: 'Close', cls: 'bp-button mod-cta' });
				closeBtn.type = 'button';
				closeBtn.addEventListener('click', () => {
					this.close();
				});
				return;
			}
			case 'stale': {
				contentEl.setAttribute('aria-busy', 'false');
				contentEl.createEl('h3', { text: 'Batch aborted due to changed files', cls: 'bp-modal-title' });
				contentEl.createEl('p', { text: stripBidiAndControlChars(state.reason), cls: 'bp-modal-lead' });
				if (state.driftedPaths.length > 0) {
					const list = contentEl.createEl('ul', { cls: 'bp-simple-list bp-mono' });
					for (const drifted of state.driftedPaths) {
						list.createEl('li', { text: stripBidiAndControlChars(drifted) });
					}
				}
				const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
				const backBtn = actions.createEl('button', { text: 'Back to selection', cls: 'bp-button' });
				backBtn.type = 'button';
				backBtn.addEventListener('click', () => {
					this.phase = 'selection';
					this.coordinator.resetBatchState();
				});
				const closeBtn = actions.createEl('button', { text: 'Close', cls: 'bp-button' });
				closeBtn.type = 'button';
				closeBtn.addEventListener('click', () => {
					this.close();
				});
				return;
			}
			case 'reconciling': {
				contentEl.setAttribute('aria-busy', 'true');
				contentEl.createEl('h3', { text: 'Reconciling batch publish', cls: 'bp-modal-title' });
				contentEl.createEl('p', { text: stripBidiAndControlChars(state.reason), cls: 'bp-modal-lead' });
				return;
			}
			case 'reconciliation-required': {
				contentEl.setAttribute('aria-busy', 'false');
				contentEl.createEl('h3', { text: 'Batch reconciliation required', cls: 'bp-modal-title' });
				contentEl.createEl('p', { text: stripBidiAndControlChars(state.reason), cls: 'bp-modal-lead' });
				contentEl.createDiv({
					text: `${state.pendingRecords.length} notes share pending intent ${state.pendingPublish.intentId.slice(0, 8)}. Reconciling updates all sibling notes together.`,
					cls: 'bp-banner bp-banner--warning',
				});
				if (state.actionError) {
					contentEl.createEl('p', { text: stripBidiAndControlChars(state.actionError), cls: 'bp-error-inline' });
				}
				if (isSafeHttpsUrl(state.historyUrl, 'github.com')) {
					const link = contentEl.createEl('a', { text: 'Open GitHub branch commit history', cls: 'bp-link' });
					link.href = state.historyUrl;
					link.target = '_blank';
					link.rel = 'noopener noreferrer';
				}
				const statusEl = contentEl.createEl('p', { cls: 'bp-error-inline' });
				statusEl.setAttribute('aria-live', 'polite');

				const shaField = contentEl.createDiv({ cls: 'bp-field' });
				const shaLabel = shaField.createEl('label', { text: 'Commit hash from GitHub', cls: 'bp-field-label' });
				shaLabel.htmlFor = 'bp-batch-reconcile-sha';
				const shaInput = shaField.createEl('input', { cls: 'bp-input bp-mono' });
				shaInput.type = 'text';
				shaInput.id = 'bp-batch-reconcile-sha';
				shaInput.placeholder = 'Paste 40-character commit hash';

				const actions = contentEl.createDiv({ cls: 'bp-modal-actions bp-modal-actions--wrap' });
				const closeBtn = actions.createEl('button', { text: 'Close', cls: 'bp-button' });
				closeBtn.type = 'button';
				const autoBtn = actions.createEl('button', { text: 'Check GitHub automatically', cls: 'bp-button mod-cta' });
				autoBtn.type = 'button';
				const notLandedBtn = actions.createEl('button', { text: 'Confirm did not land', cls: 'bp-button' });
				notLandedBtn.type = 'button';
				const bindBtn = actions.createEl('button', { text: 'Confirm landed remotely', cls: 'bp-button' });
				bindBtn.type = 'button';

				closeBtn.addEventListener('click', () => {
					this.close();
				});
				autoBtn.addEventListener('click', () => {
					void this.coordinator.reconcilePendingBatch();
				});
				notLandedBtn.addEventListener('click', () => {
					void this.coordinator.manualConfirmBatchNotLanded();
				});
				bindBtn.addEventListener('click', () => {
					const normalized = shaInput.value.trim().toLowerCase();
					if (!isGitCommitSha1(normalized)) {
						statusEl.setText('Enter a valid 40-character lowercase hexadecimal commit hash.');
						return;
					}
					statusEl.setText('');
					void this.coordinator.manualBindBatchCommitSha(normalized);
				});
				return;
			}
			case 'index-corrupted': {
				contentEl.setAttribute('aria-busy', 'false');
				contentEl.createEl('h3', { text: 'Local publication index is locked', cls: 'bp-modal-title' });
				contentEl.createEl('p', { text: `Primary error: ${stripBidiAndControlChars(state.primaryError)}`, cls: 'bp-mono' });
				if (state.backupError) {
					contentEl.createEl('p', { text: `Backup error: ${stripBidiAndControlChars(state.backupError)}`, cls: 'bp-mono' });
				}
				const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
				const closeBtn = actions.createEl('button', { text: 'Close', cls: 'bp-button' });
				closeBtn.type = 'button';
				closeBtn.addEventListener('click', () => {
					this.close();
				});
				return;
			}
			case 'error': {
				contentEl.setAttribute('aria-busy', 'false');
				contentEl.createEl('h3', { text: 'Batch publish did not complete', cls: 'bp-modal-title' });
				contentEl.createEl('p', { text: stripBidiAndControlChars(state.summary), cls: 'bp-error-inline' });
				contentEl.createEl('p', { text: stripBidiAndControlChars(state.unchangedMessage), cls: 'bp-muted' });
				const actions = contentEl.createDiv({ cls: 'bp-modal-actions' });
				const backBtn = actions.createEl('button', { text: 'Back to selection', cls: 'bp-button' });
				backBtn.type = 'button';
				backBtn.addEventListener('click', () => {
					this.phase = 'selection';
					this.coordinator.resetBatchState();
				});
				const closeBtn = actions.createEl('button', { text: 'Close', cls: 'bp-button' });
				closeBtn.type = 'button';
				closeBtn.addEventListener('click', () => {
					this.close();
				});
				return;
			}
		}
	}

	private async openConfirmStep(): Promise<void> {
		if (this.childConfirmModal) {
			return;
		}
		try {
			const summary = await this.coordinator.requestBatchConfirmation(
				Array.from(this.includedConflictPaths),
				Array.from(this.deleteOldLocalPaths),
			);
			const outcome = await new Promise<BatchConfirmModalOutcome | null>((resolve) => {
				const modal = new BatchPublishConfirmModal(this.app, summary, resolve);
				this.childConfirmModal = modal;
				modal.open();
			});
			this.childConfirmModal = null;
			if (outcome === null) {
				this.deleteOldLocalPaths.clear();
				this.coordinator.cancelBatchConfirmation();
				return;
			}
			await this.coordinator.executeConfirmedBatchPublish(summary.session.sessionId, {
				commitMessage: outcome.commitMessage,
				prTitle: outcome.prTitle,
				acknowledgedConflictPaths: outcome.acknowledgedConflictPaths,
				acknowledgedDeleteOldPaths: outcome.acknowledgedDeleteOldPaths,
				acknowledgedSafetyFindingIds: outcome.acknowledgedSafetyFindingIds,
			});
		} catch (error: unknown) {
			this.childConfirmModal = null;
			this.coordinator.cancelBatchConfirmation();
			const statusBox = this.contentEl.createEl('p', {
				text: sanitizeErrorSummary(error),
				cls: 'bp-error-inline',
			});
			statusBox.setAttribute('aria-live', 'assertive');
		}
	}
}
