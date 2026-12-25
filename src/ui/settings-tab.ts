import {
	PluginSettingTab,
	Setting,
	normalizePath,
	type App,
	type Plugin,
	type SettingDefinitionItem,
} from 'obsidian';

import type { GitProviderPort, SecretCredentialPort } from '../application/ports';
import type { SiteProfileService } from '../application/site-profile-service';
import {
	ALLOWED_BEACON_RELATIVE_PATHS,
	DEFAULT_GITHUB_PAGES_ENVIRONMENT,
	validateSiteOriginUrl,
	type BeaconRelativePath,
} from '../contracts/deployment-verification';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
} from '../contracts/site-profile';
import { isValidGitHubRepoSlug, sanitizeErrorSummary } from '../contracts/v422-security';

export interface BaukastenPressSettingTabDeps {
	readonly siteProfileService: SiteProfileService;
	readonly secretStore: SecretCredentialPort;
	readonly gitProvider: GitProviderPort;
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

function toEditableDraft(profile: AstroSiteProfileV1): EditableProfileDraft {
	const mapLines = Object.entries(profile.frontmatterFieldMap)
		.map(([src, dst]) => `${src}=${dst}`)
		.join('\n');
	const dv = profile.deploymentVerification;
	return {
		profileId: profile.profileId,
		targetRepo: profile.targetRepo,
		targetBranch: profile.targetBranch,
		publishMode: profile.publishMode,
		contentDir: profile.contentDir,
		assetMode: profile.assetMode,
		assetsDir: profile.assetsDir,
		siteBase: profile.siteBase,
		frontmatterImageKeysText: profile.frontmatterImageKeys.join(', '),
		frontmatterFieldMapText: mapLines,
		calloutMode: profile.calloutMode,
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

	private renderTab(): void {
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
		const [dataState, hasPat] = await Promise.all([
			this.deps.siteProfileService.loadState(),
			this.deps.siteProfileService.getPatPresence(),
		]);

		if (renderToken !== this.renderCounter) {
			return;
		}

		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass('baukasten-press', 'bp-settings');

		let initialProfile: AstroSiteProfileV1 | null = null;
		let isCorrupted = false;
		let corruptedMessage = '';
		let legacyArchiveNotice: string | null = null;

		if (dataState.kind === 'v3' || dataState.kind === 'fresh-empty') {
			initialProfile = dataState.envelope.activeProfile;
			if (dataState.envelope.legacyQueueArchive !== undefined) {
				legacyArchiveNotice = 'Archived legacy queue data is preserved safely in plugin data.';
			}
		} else if (dataState.kind === 'legacy-v1' || dataState.kind === 'legacy-v2') {
			legacyArchiveNotice = 'Legacy plugin data detected. Saving your site profile preserves archived history non-destructively.';
		} else {
			isCorrupted = true;
			corruptedMessage = dataState.error;
		}

		const draft = toEditableDraft(initialProfile ?? DEFAULT_ASTRO_SITE_PROFILE);
		let patPresent = hasPat;

		this.renderAuthSection(containerEl, () => patPresent, (nextPresent) => {
			patPresent = nextPresent;
		}, draft);

		this.renderProfileSection(
			containerEl,
			draft,
			isCorrupted,
			corruptedMessage,
			legacyArchiveNotice,
			() => {
				this.renderTab();
			},
		);

		this.renderLocalIndexSection(containerEl);
	}

	private renderAuthSection(
		containerEl: HTMLElement,
		getPatPresent: () => boolean,
		setPatPresent: (present: boolean) => void,
		draft: EditableProfileDraft,
	): void {
		new Setting(containerEl).setName('GitHub authentication').setHeading();

		const presenceEl = containerEl.createDiv({ cls: 'bp-setting-status' });
		presenceEl.setAttribute('aria-live', 'polite');

		const accessStatusEl = containerEl.createDiv({ cls: 'bp-setting-status bp-setting-status--secondary' });
		accessStatusEl.setAttribute('aria-live', 'polite');

		const syncPresenceText = (): void => {
			presenceEl.setText(
				getPatPresent()
					? 'Stored token: present in Obsidian secret storage.'
					: 'Stored token: not configured.',
			);
		};
		syncPresenceText();

		let tokenInputEl: HTMLInputElement | null = null;

		new Setting(containerEl)
			.setName('Fine-grained personal access token')
			.setDesc('Stored in Obsidian secret storage only; never saved in plugin settings JSON or displayed again.')
			.addText((text) => {
				text.setPlaceholder('Enter GitHub token');
				text.inputEl.type = 'password';
				text.inputEl.autocomplete = 'off';
				text.setValue('');
				tokenInputEl = text.inputEl;
			})
			.addButton((button) => {
				button.setButtonText('Save token');
				button.setCta();
				button.onClick(() => {
					const rawValue = tokenInputEl ? tokenInputEl.value : '';
					if (tokenInputEl) {
						tokenInputEl.value = '';
					}
					void this.deps.siteProfileService.savePat(rawValue).then(
						(res) => {
							if (!res.ok) {
								presenceEl.setText(res.error);
								return;
							}
							setPatPresent(true);
							syncPresenceText();
							accessStatusEl.setText(
								res.isFineGrained
									? 'Fine-grained token saved.'
									: 'Token saved. Fine-grained tokens are recommended.',
							);
							this.deps.onSettingsChanged();
						},
						(error: unknown) => {
							presenceEl.setText(sanitizeErrorSummary(error));
						},
					);
				});
			});

		new Setting(containerEl)
			.setName('Clear stored token')
			.setDesc('Removes the GitHub token from Obsidian secret storage.')
			.addButton((button) => {
				button.setButtonText('Clear stored token');
				button.onClick(() => {
					if (tokenInputEl) {
						tokenInputEl.value = '';
					}
					void this.deps.siteProfileService.clearPat().then(
						() => {
							setPatPresent(false);
							syncPresenceText();
							accessStatusEl.setText('Stored token cleared.');
							this.deps.onSettingsChanged();
						},
						(error: unknown) => {
							accessStatusEl.setText(sanitizeErrorSummary(error));
						},
					);
				});
			});

		new Setting(containerEl)
			.setName('Verify repository access')
			.setDesc('Runs a read-only check against GitHub using the saved repository profile and stored token.')
			.addButton((button) => {
				button.setButtonText('Verify access');
				button.onClick(() => {
					accessStatusEl.setText('Checking repository access...');
					void this.verifyRepositoryAccess(draft, accessStatusEl);
				});
			});
	}

	private async verifyRepositoryAccess(
		draft: EditableProfileDraft,
		statusEl: HTMLElement,
	): Promise<void> {
		const savedProfile = await this.deps.siteProfileService.getActiveProfile();
		if (savedProfile === null || !isValidGitHubRepoSlug(savedProfile.targetRepo)) {
			statusEl.setText('Save a valid target repository profile before verifying GitHub access.');
			return;
		}
		if (savedProfile.targetRepo !== draft.targetRepo.trim() || savedProfile.targetBranch !== draft.targetBranch.trim()) {
			statusEl.setText('Save your edited repository profile before verifying GitHub access.');
			return;
		}
		const token = await this.deps.secretStore.getGitHubPat();
		if (token === null) {
			statusEl.setText('Save a valid GitHub token before verifying repository access.');
			return;
		}

		const result = await this.deps.gitProvider.checkAccess(savedProfile, token);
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

	private renderProfileSection(
		containerEl: HTMLElement,
		draft: EditableProfileDraft,
		isCorrupted: boolean,
		corruptedMessage: string,
		legacyArchiveNotice: string | null,
		onSavedRefresh: () => void,
	): void {
		new Setting(containerEl).setName('Astro site profile').setHeading();

		if (isCorrupted) {
			const corruptionBanner = containerEl.createDiv({
				text: `Plugin settings data is corrupted (${corruptedMessage}). Saving is locked until plugin data is repaired.`,
				cls: 'bp-banner bp-banner--error',
			});
			corruptionBanner.id = 'bp-settings-corrupted-reason';
		}
		if (legacyArchiveNotice) {
			containerEl.createDiv({
				text: legacyArchiveNotice,
				cls: 'bp-banner bp-banner--neutral',
			});
		}

		new Setting(containerEl)
			.setName('Profile ID')
			.setDesc('Immutable identifier linking local publication index entries to this site profile.')
			.addText((text) => {
				text.setValue(draft.profileId);
				text.setDisabled(true);
			});

		new Setting(containerEl)
			.setName('Target repository')
			.setDesc('GitHub repository in owner/name format.')
			.addText((text) => {
				text.setPlaceholder('Owner/repo');
				text.setValue(draft.targetRepo);
				text.onChange((value) => {
					draft.targetRepo = value;
				});
			});

		new Setting(containerEl)
			.setName('Target branch')
			.setDesc('Base branch that receives direct commits or pull requests.')
			.addText((text) => {
				text.setPlaceholder('Main');
				text.setValue(draft.targetBranch);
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
				dropdown.onChange((value) => {
					if (value === '__baukasten/release.json' || value === 'baukasten/release.json') {
						draft.beaconRelativePath = value;
					}
				});
			});

		const saveStatusEl = containerEl.createDiv({ cls: 'bp-setting-status' });
		saveStatusEl.setAttribute('aria-live', 'polite');

		new Setting(containerEl)
			.setName('Save site profile')
			.setDesc('Validates and stores the active publication profile in plugin settings.')
			.addButton((button) => {
				button.setButtonText('Save profile');
				button.setCta();
				button.setDisabled(isCorrupted);
				if (isCorrupted) {
					button.buttonEl.setAttribute('aria-describedby', 'bp-settings-corrupted-reason');
				}
				button.onClick(() => {
					if (isCorrupted) {
						saveStatusEl.setText('Cannot save while plugin settings data is corrupted.');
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
						profileId: draft.profileId.trim(),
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
					void this.deps.siteProfileService.saveProfile(parsed.value).then(
						() => {
							saveStatusEl.setText('Site profile saved.');
							this.deps.onSettingsChanged();
							onSavedRefresh();
						},
						(error: unknown) => {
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
