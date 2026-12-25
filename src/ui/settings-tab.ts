import {
	PluginSettingTab,
	Setting,
	normalizePath,
	type App,
	type Plugin,
	type SettingDefinitionItem,
} from 'obsidian';

import type { GitProviderPort, LocalPublicationIndexPort } from '../application/ports';
import type { SiteProfileService } from '../application/site-profile-service';
import {
	ALLOWED_BEACON_RELATIVE_PATHS,
	DEFAULT_GITHUB_PAGES_ENVIRONMENT,
	validateSiteOriginUrl,
	type BeaconRelativePath,
} from '../contracts/deployment-verification';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	MAX_SITE_PROFILES,
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
} from '../contracts/site-profile';
import {
	isValidGitHubRepoSlug,
	isValidNewProfileId,
	sanitizeErrorSummary,
} from '../contracts/v422-security';
import { DuplicateProfileModal, promptDeleteProfileConfirmModal } from './modals';

export interface BaukastenPressSettingTabDeps {
	readonly siteProfileService: SiteProfileService;
	readonly indexService: LocalPublicationIndexPort;
	readonly gitProvider: GitProviderPort;
	readonly getWorkflowLockReason: () => string | null;
	readonly onProfileDeleted: (profileId: string) => void;
	readonly onSettingsChanged: () => void;
}

interface EditableProfileDraft {
	profileId: string;
	targetRepo: string;
	targetBranch: string;
	publishMode: 'direct' | 'pr';
	contentDir: string;
	assetMode: 'src-assets' | 'public';
	assetsDir: string;
	siteBase: string;
	frontmatterImageKeysText: string;
	frontmatterFieldMapText: string;
	calloutMode: 'preserve' | 'downgrade';
	deploymentVerificationEnabled: boolean;
	siteOriginUrl: string;
	githubEnvironment: string;
	beaconRelativePath: BeaconRelativePath;
}

function toEditableDraft(profile: AstroSiteProfileV1 | null): EditableProfileDraft {
	const base = profile ?? DEFAULT_ASTRO_SITE_PROFILE;
	const mapLines = Object.entries(base.frontmatterFieldMap)
		.map(([src, dst]) => `${src}=${dst}`)
		.join('\n');
	const dv = base.deploymentVerification;
	return {
		profileId: profile === null ? '' : profile.profileId,
		targetRepo: base.targetRepo,
		targetBranch: base.targetBranch,
		publishMode: base.publishMode,
		contentDir: base.contentDir,
		assetMode: base.assetMode,
		assetsDir: base.assetsDir,
		siteBase: base.siteBase,
		frontmatterImageKeysText: base.frontmatterImageKeys.join(', '),
		frontmatterFieldMapText: mapLines,
		calloutMode: base.calloutMode,
		deploymentVerificationEnabled: dv?.enabled ?? false,
		siteOriginUrl: dv?.siteOriginUrl ?? '',
		githubEnvironment: dv?.githubEnvironment ?? DEFAULT_GITHUB_PAGES_ENVIRONMENT,
		beaconRelativePath: dv?.beaconRelativePath ?? ALLOWED_BEACON_RELATIVE_PATHS[0],
	};
}

function parseFieldMapLines(raw: string): {
	readonly ok: true;
	readonly value: Readonly<Record<string, string>>;
} | {
	readonly ok: false;
	readonly error: string;
} {
	const out: Record<string, string> = {};
	const lines = raw.split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const trimmed = (lines[index] ?? '').trim();
		if (trimmed.length === 0) {
			continue;
		}
		const eqIdx = trimmed.indexOf('=');
		if (eqIdx <= 0 || eqIdx === trimmed.length - 1) {
			return {
				ok: false,
				error: `Field map line ${index + 1} must use key=target format.`,
			};
		}
		const sourceKey = trimmed.slice(0, eqIdx).trim();
		const targetKey = trimmed.slice(eqIdx + 1).trim();
		if (
			sourceKey.length === 0
			|| targetKey.length === 0
			|| sourceKey === '__proto__'
			|| sourceKey === 'constructor'
			|| sourceKey === 'prototype'
			|| targetKey === '__proto__'
			|| targetKey === 'constructor'
			|| targetKey === 'prototype'
		) {
			return {
				ok: false,
				error: `Field map line ${index + 1} contains an invalid key name.`,
			};
		}
		out[sourceKey] = targetKey;
	}
	return { ok: true, value: out };
}

export class BaukastenPressSettingTab extends PluginSettingTab {
	private renderCounter = 0;
	private selectedProfileId: string | null = null;
	private isCreatingNewDraft = false;
	private activeTokenInputEl: HTMLInputElement | null = null;
	private pendingFeedbackMessage: string | null = null;

	public constructor(
		app: App,
		plugin: Plugin,
		private readonly deps: BaukastenPressSettingTabDeps,
	) {
		super(app, plugin);
	}

	public getSettingDefinitions(): SettingDefinitionItem[] {
		return [];
	}

	public display(): void {
		this.renderTab();
	}

	public hide(): void {
		this.clearTokenInput();
		this.activeTokenInputEl = null;
		this.renderCounter += 1;
	}

	private clearTokenInput(): void {
		if (this.activeTokenInputEl) {
			this.activeTokenInputEl.value = '';
		}
	}

	private renderTab(): void {
		this.clearTokenInput();
		this.activeTokenInputEl = null;

		const currentRender = this.renderCounter + 1;
		this.renderCounter = currentRender;

		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass('baukasten-press', 'bp-settings');

		containerEl.createEl('p', {
			text: 'Loading settings...',
			cls: 'bp-muted',
		});

		void this.renderAsync(currentRender);
	}

	private async renderAsync(renderToken: number): Promise<void> {
		const dataState = await this.deps.siteProfileService.loadState();
		if (renderToken !== this.renderCounter) {
			return;
		}

		let profiles: readonly AstroSiteProfileV1[] = [];
		let activeProfileId: string | null = null;
		let isCorrupted = false;
		let isUnsupportedFuture = false;
		let corruptedMessage = '';
		let isLegacyV3 = false;
		let isLegacyV1OrV2 = false;
		let isFreshEmpty = false;
		let legacyArchiveNotice: string | null = null;

		if (dataState.kind === 'v4') {
			profiles = dataState.envelope.profiles;
			activeProfileId = dataState.envelope.activeProfileId;
			if (dataState.envelope.legacyQueueArchive !== undefined) {
				legacyArchiveNotice = 'Archived legacy queue data is preserved safely in plugin data.';
			}
		} else if (dataState.kind === 'fresh-empty') {
			isFreshEmpty = true;
		} else if (dataState.kind === 'v3') {
			isLegacyV3 = true;
			profiles = dataState.suggestedEnvelope.profiles;
			activeProfileId = dataState.suggestedEnvelope.activeProfileId;
			if (dataState.envelope.legacyQueueArchive !== undefined) {
				legacyArchiveNotice = 'Archived legacy queue data is preserved safely in plugin data.';
			}
		} else if (dataState.kind === 'legacy-v1' || dataState.kind === 'legacy-v2') {
			isLegacyV1OrV2 = true;
			legacyArchiveNotice = 'Legacy plugin data detected. Saving your site profile preserves archived history non-destructively.';
		} else {
			isCorrupted = true;
			isUnsupportedFuture = dataState.unsupportedFutureVersion === true;
			corruptedMessage = dataState.error;
		}

		let selectedProfile: AstroSiteProfileV1 | null = null;
		if (!isCorrupted) {
			if (this.isCreatingNewDraft) {
				selectedProfile = null;
			} else if (this.selectedProfileId !== null) {
				selectedProfile = profiles.find((p) => p.profileId === this.selectedProfileId) ?? null;
			}
			if (!this.isCreatingNewDraft && selectedProfile === null) {
				if (activeProfileId !== null) {
					selectedProfile = profiles.find((p) => p.profileId === activeProfileId) ?? null;
				}
				if (selectedProfile === null && profiles.length > 0) {
					selectedProfile = profiles[0] ?? null;
				}
				this.selectedProfileId = selectedProfile?.profileId ?? null;
			}
		}

		const hasPat = selectedProfile !== null && !isCorrupted
			? await this.deps.siteProfileService.getPatPresence(selectedProfile.profileId)
			: false;
		if (renderToken !== this.renderCounter) {
			return;
		}

		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass('baukasten-press', 'bp-settings');

		const workflowLockReason = this.deps.getWorkflowLockReason();
		const lockReasonId = isCorrupted
			? 'bp-settings-corrupted-reason'
			: workflowLockReason !== null
				? 'bp-settings-workflow-lock-reason'
				: null;
		const controlsLocked = isCorrupted || workflowLockReason !== null;

		const feedbackMessage = this.pendingFeedbackMessage;
		this.pendingFeedbackMessage = null;

		this.renderTopBanners(containerEl, {
			isCorrupted,
			isUnsupportedFuture,
			corruptedMessage,
			isLegacyV3,
			isLegacyV1OrV2,
			isFreshEmpty,
			profilesCount: profiles.length,
			activeProfileId,
			legacyArchiveNotice,
			workflowLockReason,
			controlsLocked,
			lockReasonId,
			renderToken,
		});

		const draft = toEditableDraft(selectedProfile);
		let patPresent = hasPat;
		let tokenSectionSync: (() => void) | null = null;
		const targetProfileId = selectedProfile?.profileId ?? null;

		this.renderProfilesSection(containerEl, {
			profiles,
			activeProfileId,
			selectedProfile,
			controlsLocked,
			lockReasonId,
			feedbackMessage,
			renderToken,
		});

		tokenSectionSync = this.renderAuthSection(
			containerEl,
			targetProfileId,
			() => patPresent,
			(nextPresent) => {
				patPresent = nextPresent;
			},
			draft,
			controlsLocked,
			lockReasonId,
			renderToken,
		);

		this.renderProfileEditorSection(containerEl, {
			profiles,
			selectedProfile,
			draft,
			getPatPresent: () => patPresent,
			controlsLocked,
			lockReasonId,
			renderToken,
			onAfterSave: () => {
				tokenSectionSync?.();
				this.renderTab();
			},
		});

		this.renderLocalIndexSection(containerEl);
	}

	private renderTopBanners(
		containerEl: HTMLElement,
		info: {
			readonly isCorrupted: boolean;
			readonly isUnsupportedFuture: boolean;
			readonly corruptedMessage: string;
			readonly isLegacyV3: boolean;
			readonly isLegacyV1OrV2: boolean;
			readonly isFreshEmpty: boolean;
			readonly profilesCount: number;
			readonly activeProfileId: string | null;
			readonly legacyArchiveNotice: string | null;
			readonly workflowLockReason: string | null;
			readonly controlsLocked: boolean;
			readonly lockReasonId: string | null;
			readonly renderToken: number;
		},
	): void {
		if (info.isCorrupted) {
			const bannerText = info.isUnsupportedFuture
				? info.corruptedMessage
				: `Plugin settings data is corrupted (${info.corruptedMessage}). Saving is locked until plugin data is repaired.`;
			const corruptionBanner = containerEl.createDiv({
				text: bannerText,
				cls: 'bp-banner bp-banner--error',
			});
			corruptionBanner.id = 'bp-settings-corrupted-reason';
		}

		if (info.workflowLockReason !== null && !info.isCorrupted) {
			const lockBanner = containerEl.createDiv({
				text: `Settings modifications are temporarily locked: ${info.workflowLockReason}`,
				cls: 'bp-banner bp-banner--warning',
			});
			lockBanner.id = 'bp-settings-workflow-lock-reason';
		}

		if (info.isLegacyV3) {
			containerEl.createDiv({
				text: 'Legacy settings (v3) are loaded in read-only mode. Upgrade to v4 to manage multiple site profiles and isolate per-profile credentials.',
				cls: 'bp-banner bp-banner--neutral',
			});
			const upgradeStatusEl = containerEl.createDiv({ cls: 'bp-setting-status bp-setting-status--secondary' });
			upgradeStatusEl.setAttribute('aria-live', 'polite');
			new Setting(containerEl)
				.setName('Upgrade settings format')
				.setDesc('Converts v3 settings to v4 and migrates any legacy stored token safely.')
				.addButton((button) => {
					button.setButtonText('Upgrade settings to v4');
					button.setCta();
					button.setDisabled(info.controlsLocked);
					if (info.controlsLocked && info.lockReasonId) {
						button.buttonEl.setAttribute('aria-describedby', info.lockReasonId);
					}
					button.onClick(() => {
						if (info.controlsLocked) {
							return;
						}
						upgradeStatusEl.setText('Upgrading settings to v4...');
						void this.deps.siteProfileService.upgradeV3ToV4().then(
							(res) => {
								if (info.renderToken !== this.renderCounter) {
									return;
								}
								this.pendingFeedbackMessage = res.migrationWarning
									? `Settings upgraded to v4. ${res.migrationWarning}`
									: 'Settings upgraded to v4.';
								this.deps.onSettingsChanged();
								this.renderTab();
							},
							(error: unknown) => {
								if (info.renderToken !== this.renderCounter) {
									return;
								}
								upgradeStatusEl.setText(sanitizeErrorSummary(error));
							},
						);
					});
				});
		}

		if (info.isLegacyV1OrV2) {
			containerEl.createDiv({
				text: 'Legacy queue settings detected. Create a site profile below to start using v4 settings without losing archived queue data.',
				cls: 'bp-banner bp-banner--neutral',
			});
		}

		if (info.isFreshEmpty || (info.profilesCount === 0 && !info.isCorrupted && !info.isLegacyV1OrV2)) {
			containerEl.createDiv({
				text: 'No site profiles are configured yet. Fill in the profile form below and select Save profile to create your first site profile.',
				cls: 'bp-banner bp-banner--neutral',
			});
		} else if (info.profilesCount > 0 && info.activeProfileId === null && !info.isCorrupted) {
			containerEl.createDiv({
				text: 'No site profile is currently active. Choose a profile and select Set active before publishing.',
				cls: 'bp-banner bp-banner--warning',
			});
		}

		if (info.legacyArchiveNotice) {
			containerEl.createDiv({
				text: info.legacyArchiveNotice,
				cls: 'bp-banner bp-banner--neutral',
			});
		}
	}

	private renderProfilesSection(
		containerEl: HTMLElement,
		info: {
			readonly profiles: readonly AstroSiteProfileV1[];
			readonly activeProfileId: string | null;
			readonly selectedProfile: AstroSiteProfileV1 | null;
			readonly controlsLocked: boolean;
			readonly lockReasonId: string | null;
			readonly feedbackMessage: string | null;
			readonly renderToken: number;
		},
	): void {
		new Setting(containerEl).setName('Site profiles').setHeading();

		const statusEl = containerEl.createDiv({ cls: 'bp-setting-status' });
		statusEl.setAttribute('aria-live', 'polite');
		if (info.feedbackMessage) {
			statusEl.setText(info.feedbackMessage);
		} else if (info.selectedProfile === null) {
			statusEl.setText(
				info.profiles.length === 0
					? 'Editing unsaved initial site profile.'
					: 'Editing unsaved new site profile draft.',
			);
		} else {
			statusEl.setText(
				info.selectedProfile.profileId === info.activeProfileId
					? `Selected profile "${info.selectedProfile.profileId}" is currently active.`
					: `Selected profile "${info.selectedProfile.profileId}" is inactive.`,
			);
		}

		const selectSetting = new Setting(containerEl)
			.setName('Selected profile')
			.setDesc(`Manage up to ${MAX_SITE_PROFILES} isolated site profiles and destinations.`);

		selectSetting.addDropdown((dropdown) => {
			if (info.profiles.length === 0 && !this.isCreatingNewDraft) {
				dropdown.addOption('__new__', '(Unsaved new profile)');
				dropdown.setValue('__new__');
				dropdown.setDisabled(true);
				return;
			}
			for (const profile of info.profiles) {
				const isActive = profile.profileId === info.activeProfileId;
				const label = `${profile.profileId} (${profile.targetRepo})${isActive ? ' — active' : ''}`;
				dropdown.addOption(profile.profileId, label);
			}
			if (this.isCreatingNewDraft) {
				dropdown.addOption('__new__', '(Unsaved new profile)');
				dropdown.setValue('__new__');
			} else if (info.selectedProfile !== null) {
				dropdown.setValue(info.selectedProfile.profileId);
			}
			dropdown.setDisabled(info.controlsLocked);
			if (info.controlsLocked && info.lockReasonId) {
				dropdown.selectEl.setAttribute('aria-describedby', info.lockReasonId);
			}
			dropdown.onChange((value) => {
				this.clearTokenInput();
				if (value === '__new__') {
					this.isCreatingNewDraft = true;
					this.selectedProfileId = null;
				} else {
					this.isCreatingNewDraft = false;
					this.selectedProfileId = value;
				}
				this.renderTab();
			});
		});

		const actionsRow = containerEl.createDiv({ cls: 'bp-settings-profile-actions' });
		const atProfileLimit = info.profiles.length >= MAX_SITE_PROFILES;

		const newBtn = actionsRow.createEl('button', { text: 'New profile', cls: 'bp-button' });
		newBtn.type = 'button';
		newBtn.disabled = info.controlsLocked || atProfileLimit;
		if (info.controlsLocked && info.lockReasonId) {
			newBtn.setAttribute('aria-describedby', info.lockReasonId);
		}
		newBtn.addEventListener('click', () => {
			this.clearTokenInput();
			this.isCreatingNewDraft = true;
			this.selectedProfileId = null;
			this.renderTab();
		});

		const duplicateBtn = actionsRow.createEl('button', { text: 'Duplicate profile', cls: 'bp-button' });
		duplicateBtn.type = 'button';
		duplicateBtn.disabled = info.controlsLocked || info.selectedProfile === null || atProfileLimit;
		if (info.controlsLocked && info.lockReasonId) {
			duplicateBtn.setAttribute('aria-describedby', info.lockReasonId);
		}
		duplicateBtn.addEventListener('click', () => {
			if (info.controlsLocked || info.selectedProfile === null) {
				return;
			}
			const sourceProfile = info.selectedProfile;
			const modal = new DuplicateProfileModal(
				this.app,
				sourceProfile,
				info.profiles,
				async (submission) => {
					try {
						const created = await this.deps.siteProfileService.duplicateProfile(
							sourceProfile.profileId,
							submission.newProfileId,
							{
								targetRepo: submission.targetRepo,
								targetBranch: submission.targetBranch,
								contentDir: submission.contentDir,
							},
							{ indexService: this.deps.indexService },
						);
						if (info.renderToken !== this.renderCounter) {
							return null;
						}
						this.clearTokenInput();
						this.isCreatingNewDraft = false;
						this.selectedProfileId = created.profile.profileId;
						this.pendingFeedbackMessage = created.migrationWarning
							? `Duplicated "${sourceProfile.profileId}" to "${created.profile.profileId}". Save a token for this new profile. ${created.migrationWarning}`
							: `Duplicated "${sourceProfile.profileId}" to "${created.profile.profileId}". Credentials were not copied.`;
						this.deps.onSettingsChanged();
						this.renderTab();
						return null;
					} catch (error: unknown) {
						return sanitizeErrorSummary(error);
					}
				},
			);
			modal.open();
		});

		const setActiveBtn = actionsRow.createEl('button', { text: 'Set active', cls: 'bp-button' });
		setActiveBtn.type = 'button';
		setActiveBtn.disabled = info.controlsLocked
			|| info.selectedProfile === null
			|| info.selectedProfile.profileId === info.activeProfileId;
		if (info.controlsLocked && info.lockReasonId) {
			setActiveBtn.setAttribute('aria-describedby', info.lockReasonId);
		}
		setActiveBtn.addEventListener('click', () => {
			if (info.controlsLocked || info.selectedProfile === null) {
				return;
			}
			const targetId = info.selectedProfile.profileId;
			statusEl.setText(`Setting "${targetId}" active...`);
			void this.deps.siteProfileService.setActiveProfile(targetId).then(
				(res) => {
					if (info.renderToken !== this.renderCounter) {
						return;
					}
					this.pendingFeedbackMessage = res.migrationWarning
						? `Active profile set to "${targetId}". ${res.migrationWarning}`
						: `Active profile set to "${targetId}".`;
					this.deps.onSettingsChanged();
					this.renderTab();
				},
				(error: unknown) => {
					if (info.renderToken !== this.renderCounter) {
						return;
					}
					statusEl.setText(sanitizeErrorSummary(error));
				},
			);
		});

		if (atProfileLimit) {
			containerEl.createEl('p', {
				text: `Maximum of ${MAX_SITE_PROFILES} site profiles reached. Delete an unused profile before adding another.`,
				cls: 'bp-muted',
			});
		}

		const dangerRow = containerEl.createDiv({ cls: 'bp-settings-danger-row' });
		const deleteBtn = dangerRow.createEl('button', {
			text: 'Delete profile',
			cls: 'bp-button bp-button--danger mod-warning',
		});
		deleteBtn.type = 'button';
		deleteBtn.disabled = info.controlsLocked || info.selectedProfile === null;
		if (info.controlsLocked && info.lockReasonId) {
			deleteBtn.setAttribute('aria-describedby', info.lockReasonId);
		}
		deleteBtn.addEventListener('click', () => {
			if (info.controlsLocked || info.selectedProfile === null) {
				return;
			}
			const targetProfile = info.selectedProfile;
			const isActive = targetProfile.profileId === info.activeProfileId;
			void this.handleDeleteProfileClick(targetProfile, isActive, statusEl, info.renderToken);
		});
	}

	private async handleDeleteProfileClick(
		targetProfile: AstroSiteProfileV1,
		isActive: boolean,
		statusEl: HTMLElement,
		renderToken: number,
	): Promise<void> {
		let pendingPaths: readonly string[];
		try {
			pendingPaths = await this.deps.indexService.getPendingPathsForProfile(targetProfile.profileId);
		} catch (error: unknown) {
			if (renderToken !== this.renderCounter) {
				return;
			}
			statusEl.setText(
				`Cannot delete "${targetProfile.profileId}" because local publication index validation failed: ${sanitizeErrorSummary(error)}`,
			);
			return;
		}
		if (renderToken !== this.renderCounter) {
			return;
		}
		if (pendingPaths.length > 0) {
			statusEl.setText(
				`Cannot delete "${targetProfile.profileId}" while pending publish operations exist for: ${pendingPaths.join(', ')}. Reconcile them first.`,
			);
			return;
		}

		const confirmed = await promptDeleteProfileConfirmModal(this.app, targetProfile, isActive);
		if (!confirmed || renderToken !== this.renderCounter) {
			return;
		}

		statusEl.setText(`Deleting profile "${targetProfile.profileId}"...`);
		try {
			const res = await this.deps.siteProfileService.deleteProfile(targetProfile.profileId, {
				indexService: this.deps.indexService,
			});
			if (renderToken !== this.renderCounter) {
				return;
			}
			this.clearTokenInput();
			this.selectedProfileId = null;
			this.isCreatingNewDraft = false;
			this.pendingFeedbackMessage = res.nextActiveProfileId === null && isActive
				? `Deleted profile "${res.deletedProfileId}". No profile is currently active.`
				: `Deleted profile "${res.deletedProfileId}".`;
			this.deps.onProfileDeleted(res.deletedProfileId);
			this.deps.onSettingsChanged();
			this.renderTab();
		} catch (error: unknown) {
			if (renderToken !== this.renderCounter) {
				return;
			}
			statusEl.setText(sanitizeErrorSummary(error));
		}
	}

	private renderAuthSection(
		containerEl: HTMLElement,
		targetProfileId: string | null,
		getPatPresent: () => boolean,
		setPatPresent: (present: boolean) => void,
		draft: EditableProfileDraft,
		controlsLocked: boolean,
		lockReasonId: string | null,
		renderToken: number,
	): () => void {
		const headingText = targetProfileId !== null
			? `GitHub authentication — ${targetProfileId}`
			: 'GitHub authentication';
		new Setting(containerEl).setName(headingText).setHeading();

		const authDisabled = controlsLocked || targetProfileId === null;
		if (targetProfileId === null && !controlsLocked) {
			containerEl.createDiv({
				text: 'Save the new site profile first before storing a GitHub personal access token for it.',
				cls: 'bp-banner bp-banner--neutral',
			});
		}

		const presenceEl = containerEl.createDiv({ cls: 'bp-setting-status' });
		presenceEl.setAttribute('aria-live', 'polite');

		const accessStatusEl = containerEl.createDiv({ cls: 'bp-setting-status bp-setting-status--secondary' });
		accessStatusEl.setAttribute('aria-live', 'polite');

		const syncPresenceText = (): void => {
			if (targetProfileId === null) {
				presenceEl.setText('Stored token: save this profile first to attach credentials.');
				return;
			}
			presenceEl.setText(
				getPatPresent()
					? `Stored token for "${targetProfileId}": present in Obsidian secret storage.`
					: `Stored token for "${targetProfileId}": not configured.`,
			);
		};
		syncPresenceText();

		let tokenInputEl: HTMLInputElement | null = null;

		new Setting(containerEl)
			.setName('Fine-grained personal access token')
			.setDesc('Stored per profile in Obsidian secret storage only; never saved in plugin settings JSON or displayed again.')
			.addText((text) => {
				text.setPlaceholder('Enter GitHub token');
				text.inputEl.type = 'password';
				text.inputEl.autocomplete = 'off';
				text.inputEl.spellcheck = false;
				text.setValue('');
				text.setDisabled(authDisabled);
				if (controlsLocked && lockReasonId) {
					text.inputEl.setAttribute('aria-describedby', lockReasonId);
				}
				tokenInputEl = text.inputEl;
				this.activeTokenInputEl = text.inputEl;
			})
			.addButton((button) => {
				button.setButtonText('Save token');
				button.setCta();
				button.setDisabled(authDisabled);
				if (controlsLocked && lockReasonId) {
					button.buttonEl.setAttribute('aria-describedby', lockReasonId);
				}
				button.onClick(() => {
					if (authDisabled || targetProfileId === null) {
						return;
					}
					const rawValue = tokenInputEl ? tokenInputEl.value : '';
					if (tokenInputEl) {
						tokenInputEl.value = '';
					}
					void this.deps.siteProfileService.savePat(targetProfileId, rawValue).then(
						(res) => {
							if (renderToken !== this.renderCounter) {
								return;
							}
							if (!res.ok) {
								presenceEl.setText(res.error);
								return;
							}
							setPatPresent(true);
							syncPresenceText();
							accessStatusEl.setText(
								res.isFineGrained
									? `Fine-grained token saved for "${targetProfileId}".`
									: `Token saved for "${targetProfileId}". Fine-grained tokens are recommended.`,
							);
							this.deps.onSettingsChanged();
						},
						(error: unknown) => {
							if (renderToken !== this.renderCounter) {
								return;
							}
							presenceEl.setText(sanitizeErrorSummary(error));
						},
					);
				});
			});

		new Setting(containerEl)
			.setName('Clear stored token')
			.setDesc('Removes the stored GitHub token for the selected profile from Obsidian secret storage.')
			.addButton((button) => {
				button.setButtonText('Clear stored token');
				button.setDisabled(authDisabled);
				if (controlsLocked && lockReasonId) {
					button.buttonEl.setAttribute('aria-describedby', lockReasonId);
				}
				button.onClick(() => {
					if (authDisabled || targetProfileId === null) {
						return;
					}
					if (tokenInputEl) {
						tokenInputEl.value = '';
					}
					void this.deps.siteProfileService.clearPat(targetProfileId).then(
						() => {
							if (renderToken !== this.renderCounter) {
								return;
							}
							setPatPresent(false);
							syncPresenceText();
							accessStatusEl.setText(`Stored token cleared for "${targetProfileId}".`);
							this.deps.onSettingsChanged();
						},
						(error: unknown) => {
							if (renderToken !== this.renderCounter) {
								return;
							}
							accessStatusEl.setText(sanitizeErrorSummary(error));
						},
					);
				});
			});

		new Setting(containerEl)
			.setName('Verify repository access')
			.setDesc('Runs a read-only check against GitHub using the selected saved profile and its stored token.')
			.addButton((button) => {
				button.setButtonText('Verify access');
				button.setDisabled(authDisabled);
				if (controlsLocked && lockReasonId) {
					button.buttonEl.setAttribute('aria-describedby', lockReasonId);
				}
				button.onClick(() => {
					if (authDisabled || targetProfileId === null) {
						return;
					}
					accessStatusEl.setText('Checking repository access...');
					void this.verifyRepositoryAccess(targetProfileId, draft, accessStatusEl, renderToken);
				});
			});

		return syncPresenceText;
	}

	private async verifyRepositoryAccess(
		targetProfileId: string,
		draft: EditableProfileDraft,
		statusEl: HTMLElement,
		renderToken: number,
	): Promise<void> {
		const savedProfile = await this.deps.siteProfileService.getProfile(targetProfileId);
		if (renderToken !== this.renderCounter) {
			return;
		}
		if (savedProfile === null || !isValidGitHubRepoSlug(savedProfile.targetRepo)) {
			statusEl.setText('Save a valid target repository profile before verifying GitHub access.');
			return;
		}
		if (savedProfile.targetRepo !== draft.targetRepo.trim() || savedProfile.targetBranch !== draft.targetBranch.trim()) {
			statusEl.setText('Save your edited repository profile before verifying GitHub access.');
			return;
		}
		const token = await this.deps.siteProfileService.resolveRuntimeGitHubPat(targetProfileId);
		if (renderToken !== this.renderCounter) {
			return;
		}
		if (token === null) {
			statusEl.setText(`Save a valid GitHub token for "${targetProfileId}" before verifying repository access.`);
			return;
		}

		const result = await this.deps.gitProvider.checkAccess(savedProfile, token);
		if (renderToken !== this.renderCounter) {
			return;
		}
		if (!result.ok) {
			statusEl.setText(result.summary);
			return;
		}
		const branchNote = result.targetBranchExists
			? `target branch "${savedProfile.targetBranch}" exists`
			: `target branch "${savedProfile.targetBranch}" does not exist yet`;
		const pushNote = result.canPush ? 'push permission confirmed' : 'push permission missing';
		statusEl.setText(
			`Verified ${result.owner}/${result.repo}: default branch "${result.defaultBranch}", ${branchNote}, ${pushNote}.`,
		);
	}

	private renderProfileEditorSection(
		containerEl: HTMLElement,
		info: {
			readonly profiles: readonly AstroSiteProfileV1[];
			readonly selectedProfile: AstroSiteProfileV1 | null;
			readonly draft: EditableProfileDraft;
			readonly getPatPresent: () => boolean;
			readonly controlsLocked: boolean;
			readonly lockReasonId: string | null;
			readonly renderToken: number;
			readonly onAfterSave: () => void;
		},
	): void {
		const isNewDraft = info.selectedProfile === null;
		const { draft } = info;
		new Setting(containerEl).setName('Astro site profile').setHeading();

		let repoTokenConfirmBox: HTMLElement | null = null;
		let repoTokenConfirmCheckbox: HTMLInputElement | null = null;

		const syncRepoTokenConfirmVisibility = (): void => {
			if (!repoTokenConfirmBox || !repoTokenConfirmCheckbox) {
				return;
			}
			const needsConfirm = !isNewDraft
				&& info.selectedProfile !== null
				&& info.getPatPresent()
				&& draft.targetRepo.trim() !== info.selectedProfile.targetRepo;
			repoTokenConfirmBox.hidden = !needsConfirm;
			if (!needsConfirm) {
				repoTokenConfirmCheckbox.checked = false;
			}
		};

		new Setting(containerEl)
			.setName('Profile ID')
			.setDesc(
				isNewDraft
					? 'Permanent lowercase identifier (1-44 letters, numbers, or single hyphens). Cannot start with "x-".'
					: 'Immutable identifier linking local publication index entries and stored credentials to this site profile.',
			)
			.addText((text) => {
				text.setPlaceholder('Enter a lowercase profile ID');
				text.setValue(draft.profileId);
				text.setDisabled(!isNewDraft || info.controlsLocked);
				text.onChange((value) => {
					draft.profileId = value;
				});
			});

		new Setting(containerEl)
			.setName('Target repository')
			.setDesc('GitHub repository in owner/name format.')
			.addText((text) => {
				text.setPlaceholder('Owner/repo');
				text.setValue(draft.targetRepo);
				text.setDisabled(info.controlsLocked);
				text.onChange((value) => {
					draft.targetRepo = value;
					syncRepoTokenConfirmVisibility();
				});
			});

		repoTokenConfirmBox = containerEl.createDiv({ cls: 'bp-modal-section bp-conflict-box' });
		repoTokenConfirmBox.hidden = true;
		repoTokenConfirmBox.createEl('p', {
			text: 'Changing the target repository while a stored GitHub token exists requires explicit confirmation or clearing the token first.',
			cls: 'bp-conflict-reason',
		});
		const confirmLabel = repoTokenConfirmBox.createEl('label', { cls: 'bp-checkbox-row' });
		repoTokenConfirmCheckbox = confirmLabel.createEl('input');
		repoTokenConfirmCheckbox.type = 'checkbox';
		repoTokenConfirmCheckbox.checked = false;
		confirmLabel.createSpan({
			text: 'Confirm using this profile\'s stored token with the updated repository',
		});

		new Setting(containerEl)
			.setName('Target branch')
			.setDesc('Base branch that receives direct commits or pull requests.')
			.addText((text) => {
				text.setPlaceholder('Main');
				text.setValue(draft.targetBranch);
				text.setDisabled(info.controlsLocked);
				text.onChange((value) => {
					draft.targetBranch = value;
				});
			});

		new Setting(containerEl)
			.setName('Publish mode')
			.setDesc('Choose pull request branches or direct commits to the target branch.')
			.addDropdown((dropdown) => {
				dropdown.addOption('pr', 'Pull request');
				dropdown.addOption('direct', 'Direct commit');
				dropdown.setValue(draft.publishMode);
				dropdown.setDisabled(info.controlsLocked);
				dropdown.onChange((value) => {
					if (value === 'pr' || value === 'direct') {
						draft.publishMode = value;
					}
				});
			});

		new Setting(containerEl)
			.setName('Content directory')
			.setDesc('Repository directory where published Markdown notes are written.')
			.addText((text) => {
				text.setPlaceholder('Src/content/blog');
				text.setValue(draft.contentDir);
				text.setDisabled(info.controlsLocked);
				text.onChange((value) => {
					draft.contentDir = value;
				});
			});

		new Setting(containerEl)
			.setName('Asset placement mode')
			.setDesc('Select relative source assets or static public directory urls.')
			.addDropdown((dropdown) => {
				dropdown.addOption('src-assets', 'Relative source assets');
				dropdown.addOption('public', 'Public directory urls');
				dropdown.setValue(draft.assetMode);
				dropdown.setDisabled(info.controlsLocked);
				dropdown.onChange((value) => {
					if (value === 'src-assets' || value === 'public') {
						draft.assetMode = value;
					}
				});
			});

		new Setting(containerEl)
			.setName('Assets directory')
			.setDesc('Repository directory where stripped or re-encoded image files are placed.')
			.addText((text) => {
				text.setPlaceholder('Src/assets/blog');
				text.setValue(draft.assetsDir);
				text.setDisabled(info.controlsLocked);
				text.onChange((value) => {
					draft.assetsDir = value;
				});
			});

		new Setting(containerEl)
			.setName('Site base path')
			.setDesc('Leading-slash URL base path for site links and public assets.')
			.addText((text) => {
				text.setPlaceholder('/');
				text.setValue(draft.siteBase);
				text.setDisabled(info.controlsLocked);
				text.onChange((value) => {
					draft.siteBase = value;
				});
			});

		new Setting(containerEl)
			.setName('Frontmatter image keys')
			.setDesc('Comma-separated frontmatter keys inspected for local image attachments.')
			.addText((text) => {
				text.setPlaceholder('Cover, image');
				text.setValue(draft.frontmatterImageKeysText);
				text.setDisabled(info.controlsLocked);
				text.onChange((value) => {
					draft.frontmatterImageKeysText = value;
				});
			});

		new Setting(containerEl)
			.setName('Frontmatter field map')
			.setDesc('Optional key=target lines to rename frontmatter keys on export.')
			.addTextArea((area) => {
				area.setPlaceholder('Source=target');
				area.setValue(draft.frontmatterFieldMapText);
				area.setDisabled(info.controlsLocked);
				area.onChange((value) => {
					draft.frontmatterFieldMapText = value;
				});
			});

		new Setting(containerEl)
			.setName('Callout handling')
			.setDesc('Choose whether Obsidian callouts stay marked in blockquotes or downgrade to plain blockquotes.')
			.addDropdown((dropdown) => {
				dropdown.addOption('preserve', 'Preserve callouts');
				dropdown.addOption('downgrade', 'Downgrade to plain blockquotes');
				dropdown.setValue(draft.calloutMode);
				dropdown.setDisabled(info.controlsLocked);
				dropdown.onChange((value) => {
					if (value === 'preserve' || value === 'downgrade') {
						draft.calloutMode = value;
					}
				});
			});

		new Setting(containerEl).setName('Deployment verification (GitHub pages)').setHeading();

		containerEl.createDiv({
			text: 'Optional read-only fine-grained PAT permissions: Checks: Read, Commit statuses: Read, Deployments: Read. Zero workflow scope and zero automatic edits to .github/workflows/*.yml. See docs/guides/GITHUB_PAGES_RELEASE_BEACON.md for the release beacon template.',
			cls: 'bp-banner bp-banner--neutral',
		});

		new Setting(containerEl)
			.setName('Enable GitHub pages live verification')
			.setDesc('Checks GitHub deployment status and fetches your public release beacon on demand.')
			.addToggle((toggle) => {
				toggle.setValue(draft.deploymentVerificationEnabled);
				toggle.setDisabled(info.controlsLocked);
				toggle.onChange((value) => {
					draft.deploymentVerificationEnabled = value;
				});
			});

		new Setting(containerEl)
			.setName('Site origin URL')
			.setDesc('Canonical HTTPS origin without path, query, fragment, or trailing slash.')
			.addText((text) => {
				text.setPlaceholder('https://username.github.io');
				text.setValue(draft.siteOriginUrl);
				text.setDisabled(info.controlsLocked);
				text.onChange((value) => {
					draft.siteOriginUrl = value;
				});
			});

		new Setting(containerEl)
			.setName('GitHub environment')
			.setDesc('Deployment environment name reported by GitHub pages.')
			.addText((text) => {
				text.setPlaceholder(DEFAULT_GITHUB_PAGES_ENVIRONMENT);
				text.setValue(draft.githubEnvironment);
				text.setDisabled(info.controlsLocked);
				text.onChange((value) => {
					draft.githubEnvironment = value;
				});
			});

		new Setting(containerEl)
			.setName('Release beacon path')
			.setDesc('Public JSON path served under your site base path.')
			.addDropdown((dropdown) => {
				dropdown.addOption('__baukasten/release.json', '__baukasten/release.json');
				dropdown.addOption('baukasten/release.json', 'baukasten/release.json');
				dropdown.setValue(draft.beaconRelativePath);
				dropdown.setDisabled(info.controlsLocked);
				dropdown.onChange((value) => {
					if (value === '__baukasten/release.json' || value === 'baukasten/release.json') {
						draft.beaconRelativePath = value;
					}
				});
			});

		const saveStatusEl = containerEl.createDiv({ cls: 'bp-setting-status' });
		saveStatusEl.setAttribute('aria-live', 'polite');

		syncRepoTokenConfirmVisibility();

		new Setting(containerEl)
			.setName('Save site profile')
			.setDesc(
				isNewDraft
					? 'Validates and creates this new publication profile in plugin settings.'
					: 'Validates and updates the selected publication profile in plugin settings.',
			)
			.addButton((button) => {
				button.setButtonText('Save profile');
				button.setCta();
				button.setDisabled(info.controlsLocked);
				if (info.controlsLocked && info.lockReasonId) {
					button.buttonEl.setAttribute('aria-describedby', info.lockReasonId);
				}
				button.onClick(() => {
					if (info.controlsLocked) {
						saveStatusEl.setText('Cannot save while plugin settings are locked.');
						return;
					}
					const trimmedId = draft.profileId.trim();
					if (isNewDraft && !isValidNewProfileId(trimmedId)) {
						saveStatusEl.setText(
							'New profile ID must be 1-44 lowercase letters, numbers, or single hyphens without a reserved prefix.',
						);
						return;
					}
					if (
						!isNewDraft
						&& info.selectedProfile !== null
						&& info.getPatPresent()
						&& draft.targetRepo.trim() !== info.selectedProfile.targetRepo
						&& (!repoTokenConfirmCheckbox || !repoTokenConfirmCheckbox.checked)
					) {
						syncRepoTokenConfirmVisibility();
						saveStatusEl.setText(
							'Confirm using this profile\'s stored token with the updated repository before saving.',
						);
						return;
					}
					const fieldMapRes = parseFieldMapLines(draft.frontmatterFieldMapText);
					if (!fieldMapRes.ok) {
						saveStatusEl.setText(fieldMapRes.error);
						return;
					}
					const imageKeys = draft.frontmatterImageKeysText
						.split(',')
						.map((item) => item.trim())
						.filter((item) => item.length > 0);

					const trimmedOrigin = draft.siteOriginUrl.trim();
					const trimmedEnv = draft.githubEnvironment.trim();
					if (draft.deploymentVerificationEnabled) {
						const originCheck = validateSiteOriginUrl(trimmedOrigin);
						if (!originCheck.ok) {
							saveStatusEl.setText(originCheck.error);
							return;
						}
					}
					const shouldIncludeDeploymentConfig = draft.deploymentVerificationEnabled
						|| trimmedOrigin.length > 0
						|| trimmedEnv !== DEFAULT_GITHUB_PAGES_ENVIRONMENT
						|| draft.beaconRelativePath !== ALLOWED_BEACON_RELATIVE_PATHS[0];

					const candidate = {
						schemaVersion: 1,
						profileId: trimmedId,
						targetRepo: draft.targetRepo.trim(),
						targetBranch: draft.targetBranch.trim(),
						publishMode: draft.publishMode,
						contentDir: draft.contentDir.trim(),
						assetMode: draft.assetMode,
						assetsDir: draft.assetsDir.trim(),
						siteBase: draft.siteBase.trim(),
						frontmatterImageKeys: imageKeys,
						frontmatterFieldMap: fieldMapRes.value,
						calloutMode: draft.calloutMode,
						...(shouldIncludeDeploymentConfig
							? {
								deploymentVerification: {
									enabled: draft.deploymentVerificationEnabled,
									provider: 'github-pages' as const,
									siteOriginUrl: trimmedOrigin,
									githubEnvironment: trimmedEnv.length > 0 ? trimmedEnv : DEFAULT_GITHUB_PAGES_ENVIRONMENT,
									beaconRelativePath: draft.beaconRelativePath,
								},
							}
							: {}),
					};

					const parsed = parseAstroSiteProfileV1(candidate);
					if (!parsed.ok) {
						saveStatusEl.setText(parsed.error);
						return;
					}

					saveStatusEl.setText('Saving profile...');
					const op = isNewDraft
						? this.deps.siteProfileService.createProfile(parsed.value, {
							setActive: info.profiles.length === 0,
							indexService: this.deps.indexService,
						})
						: this.deps.siteProfileService.updateProfile(parsed.value, {
							indexService: this.deps.indexService,
						});

					void op.then(
						(saved) => {
							if (info.renderToken !== this.renderCounter) {
								return;
							}
							this.clearTokenInput();
							this.isCreatingNewDraft = false;
							this.selectedProfileId = saved.profile.profileId;
							this.pendingFeedbackMessage = saved.migrationWarning
								? `Site profile "${saved.profile.profileId}" saved. ${saved.migrationWarning}`
								: `Site profile "${saved.profile.profileId}" saved.`;
							this.deps.onSettingsChanged();
							info.onAfterSave();
						},
						(error: unknown) => {
							if (info.renderToken !== this.renderCounter) {
								return;
							}
							saveStatusEl.setText(sanitizeErrorSummary(error));
						},
					);
				});
			});
	}

	private renderLocalIndexSection(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('Local index boundaries').setHeading();

		const configDir = normalizePath(this.app.vault.configDir).replace(/^\/+|\/+$/g, '');
		const primaryPath = `${configDir}/plugins/baukasten-press/publication-index.json`;
		const backupPath = `${configDir}/plugins/baukasten-press/publication-index.json.bak`;

		new Setting(containerEl)
			.setName('Primary local index path')
			.setDesc('Only local index file written inside the vault configuration folder.')
			.addText((text) => {
				text.setValue(primaryPath);
				text.setDisabled(true);
			});

		new Setting(containerEl)
			.setName('Backup local index path')
			.setDesc('Automatic single-generation backup used when primary validation fails.')
			.addText((text) => {
				text.setValue(backupPath);
				text.setDisabled(true);
			});

		containerEl.createDiv({
			text: 'Single-machine Windows desktop boundary: avoid running concurrent vault sync over active plugin index writes, and never treat vault notes as mutable publish targets.',
			cls: 'bp-banner bp-banner--neutral',
		});
	}
}
