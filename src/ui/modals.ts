import { Modal, type App } from 'obsidian';

import type { UnresolvedRefAction } from '../application/content-pipeline';
import type {
	PublishConfirmationSummary,
	UnresolvedPrivateLinkItem,
} from '../application/publish-workflow';
import type { PendingPublishIntentV1 } from '../contracts/publication-index';
import type { AstroSiteProfileV1 } from '../contracts/site-profile';
import {
	isSafeHttpsUrl,
	isValidGitBranchName,
	isValidGitHubRepoSlug,
	isValidNewProfileId,
	safeRepoTargetPath,
	sanitizeErrorSummary,
} from '../contracts/v422-security';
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
			meta.createEl('code', { text: item.rawText, cls: 'bp-code' });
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
		appendKvPair(kvList, 'Destination', this.summary.destinationSummary);
		appendKvPair(kvList, 'Source snapshot', this.summary.snapshotHash.slice(0, 12));
		appendKvPair(kvList, 'Note hash', this.summary.noteBlobSha1.slice(0, 12));

		const filesSection = contentEl.createDiv({ cls: 'bp-modal-section' });
		filesSection.createDiv({ text: 'Files to write', cls: 'bp-field-label' });
		const fileList = filesSection.createEl('ul', { cls: 'bp-simple-list bp-mono' });
		for (const filePath of this.summary.filesToWrite) {
			fileList.createEl('li', { text: filePath });
		}

		if (this.summary.advisories.length > 0) {
			const advBox = contentEl.createDiv({ cls: 'bp-modal-section bp-advisory-box' });
			advBox.createDiv({ text: 'Advisories', cls: 'bp-field-label' });
			const advList = advBox.createEl('ul', { cls: 'bp-simple-list' });
			for (const adv of this.summary.advisories) {
				advList.createEl('li', { text: adv.message });
			}
		}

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
		const confirmButton = actions.createEl('button', {
			text: confirmText,
			cls: this.summary.hasConflict ? 'bp-button mod-warning' : 'bp-button mod-cta',
		});
		confirmButton.type = 'button';

		const syncConfirmState = (): void => {
			if (!this.summary.hasConflict || overwriteAckCheckbox === null) {
				confirmButton.disabled = false;
				confirmButton.removeAttribute('aria-describedby');
				return;
			}
			const acked = overwriteAckCheckbox.checked;
			confirmButton.disabled = !acked;
			if (conflictHelper) {
				conflictHelper.hidden = acked;
				if (!acked) {
					confirmButton.setAttribute('aria-describedby', 'bp-confirm-overwrite-disabled-reason');
				} else {
					confirmButton.removeAttribute('aria-describedby');
				}
			}
		};

		if (overwriteAckCheckbox) {
			overwriteAckCheckbox.addEventListener('change', syncConfirmState);
		}
		syncConfirmState();

		backButton.addEventListener('click', () => {
			this.finish(null);
		});
		confirmButton.addEventListener('click', () => {
			if (this.summary.hasConflict && (!overwriteAckCheckbox || !overwriteAckCheckbox.checked)) {
				return;
			}
			this.finish({
				confirmed: true,
				commitMessage: commitInput.value.trim() || this.summary.defaultCommitMessage,
				prTitle: prTitleInput ? (prTitleInput.value.trim() || this.summary.defaultPrTitle) : this.summary.defaultPrTitle,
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
	) {
		super(app);
	}

	public onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('baukasten-press', 'bp-modal');

		contentEl.createEl('h3', { text: 'Reconcile pending GitHub publish', cls: 'bp-modal-title' });
		contentEl.createEl('p', { text: this.reason, cls: 'bp-modal-lead' });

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
