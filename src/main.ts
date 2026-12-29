import { Notice, Plugin, TFile, normalizePath, type WorkspaceLeaf } from 'obsidian';

import { GitHubProvider, formatGitHubUserAgent } from './adapters/github/github-provider';
import {
	ObsidianConfigDirIndexStore,
	createObsidianSleep,
} from './adapters/obsidian/config-dir-index-store';
import { createObsidianCanvasImageRotator } from './adapters/obsidian/obsidian-canvas-rotator';
import { ObsidianHttpTransport } from './adapters/obsidian/obsidian-http-transport';
import { ObsidianReleaseBeaconTransport } from './adapters/obsidian/obsidian-release-beacon-transport';
import { ObsidianYamlCodec } from './adapters/obsidian/obsidian-yaml-codec';
import {
	ObsidianSecretCredentialStore,
	ObsidianSiteProfileStore,
} from './adapters/obsidian/plugin-data-store';
import { ObsidianVaultSourceAdapter } from './adapters/obsidian/vault-intake-adapter';
import { ContentPipeline } from './application/content-pipeline';
import { MediaPipeline } from './application/media-pipeline';
import type { ClockPort } from './application/ports';
import { PublicationIndexService } from './application/publication-index-service';
import { PublishWorkflowCoordinator } from './application/publish-workflow';
import { SiteProfileService } from './application/site-profile-service';
import { ConfirmationSessionRegistry, safeVaultContentPath, sanitizeErrorSummary } from './contracts/v422-security';
import {
	asIsoUtcTimestamp,
	asPosixRelativePath,
	isPosixRelativePath,
	type PosixRelativePath,
} from './domain/v422-types';
import { BaukastenPressSettingTab } from './ui/settings-tab';
import { BatchPublishModal } from './ui/modals';
import {
	PUBLISHING_WORKSPACE_VIEW_TYPE,
	PublishingWorkspaceView,
} from './ui/workspace-view';

interface ObsidianSettingManagerLike {
	readonly open: () => void;
	readonly openTabById: (id: string) => void;
}

interface AppWithSettingManager {
	readonly setting: ObsidianSettingManagerLike;
}

function hasSettingManager(value: unknown): value is AppWithSettingManager {
	if (typeof value !== 'object' || value === null || !('setting' in value)) {
		return false;
	}
	const settingValue = value.setting;
	if (typeof settingValue !== 'object' || settingValue === null) {
		return false;
	}
	return (
		'open' in settingValue
		&& typeof settingValue.open === 'function'
		&& 'openTabById' in settingValue
		&& typeof settingValue.openTabById === 'function'
	);
}

export default class BaukastenPressPlugin extends Plugin {
	private activeBatchModal: BatchPublishModal | null = null;

	public onunload(): void {
		this.activeBatchModal?.close();
		this.activeBatchModal = null;
	}

	public async onload(): Promise<void> {
		let unloaded = false;
		this.register(() => { unloaded = true; });
		const clock: ClockPort = {
			nowIso: () => asIsoUtcTimestamp(new Date().toISOString()),
			nowMs: () => Date.now(),
		};

		const vault = new ObsidianVaultSourceAdapter(this.app);
		const yamlCodec = new ObsidianYamlCodec();
		const imageRotator = createObsidianCanvasImageRotator();
		const httpTransport = new ObsidianHttpTransport();
		const siteProfileStore = new ObsidianSiteProfileStore(this);
		const secretStore = new ObsidianSecretCredentialStore(this.app);
		const siteProfileService = new SiteProfileService(siteProfileStore, secretStore);
		const indexStore = new ObsidianConfigDirIndexStore(this.app);
		const indexService = new PublicationIndexService(indexStore, {
			sleep: createObsidianSleep(),
			clock,
		});
		const contentPipeline = new ContentPipeline(vault, yamlCodec, clock);
		const mediaPipeline = new MediaPipeline(imageRotator);
		const confirmationRegistry = new ConfirmationSessionRegistry(() => clock.nowIso());
		const gitProvider = new GitHubProvider(
			httpTransport,
			clock,
			confirmationRegistry,
			formatGitHubUserAgent(this.manifest.version),
		);

		const coordinator = new PublishWorkflowCoordinator({
			vault,
			siteProfileService,
			indexService,
			contentPipeline,
			mediaPipeline,
			gitProvider,
			gitObserver: gitProvider,
			beaconTransport: new ObsidianReleaseBeaconTransport(),
			secretStore,
			confirmationRegistry,
			clock,
		});

		this.registerView(
			PUBLISHING_WORKSPACE_VIEW_TYPE,
			(leaf: WorkspaceLeaf) => new PublishingWorkspaceView(
				leaf,
				coordinator,
				() => {
					this.openPluginSettings();
				},
				vault,
			),
		);

		this.addSettingTab(
			new BaukastenPressSettingTab(this.app, this, {
				siteProfileService,
				indexService,
				gitProvider,
				getWorkflowLockReason: () => {
					const check = coordinator.canSwitchProfile();
					return check.allowed ? null : check.reason;
				},
				onProfileDeleted: (profileId: string) => {
					coordinator.clearObservationsForProfile(profileId);
				},
				onSettingsChanged: () => {
					if (coordinator.isWriteOperationInFlight() || !coordinator.canSwitchProfile().allowed) {
						return;
					}
					void this.syncActiveMarkdownNote(coordinator, true);
				},
			}),
		);

		this.addRibbonIcon('send', 'Open publishing workspace', () => {
			void this.activateWorkspaceView();
		});

		this.addCommand({
			id: 'open-publishing-workspace',
			name: 'Open publishing workspace',
			callback: () => {
				void this.activateWorkspaceView();
			},
		});

		this.addCommand({
			id: 'prepare-current-note-for-publication',
			name: 'Prepare current note for publication',
			checkCallback: (checking: boolean): boolean => {
				const activePath = this.resolveActiveMarkdownNotePath();
				if (activePath === null || !safeVaultContentPath(activePath, vault.getConfigDir())) {
					return false;
				}
				if (!checking) {
					void this.activateWorkspaceView().then(() => coordinator.prepareCurrentNote(activePath));
				}
				return true;
			},
		});

		this.addCommand({
			id: 'open-publishing-settings',
			name: 'Open publishing settings',
			callback: () => {
				this.openPluginSettings();
			},
		});

		this.addCommand({
			id: 'batch-publish-notes',
			name: 'Batch publish notes...',
			callback: () => {
				if (this.activeBatchModal !== null) {
					return;
				}
				const modal = new BatchPublishModal(this.app, coordinator, vault, () => {
					if (this.activeBatchModal === modal) {
						this.activeBatchModal = null;
					}
				});
				this.activeBatchModal = modal;
				try {
					modal.open();
				} catch (error: unknown) {
					this.activeBatchModal = null;
					new Notice(sanitizeErrorSummary(error));
				}
			},
		});

		this.registerEvent(
			this.app.workspace.on('active-leaf-change', (leaf) => {
				if (leaf?.view instanceof PublishingWorkspaceView) {
					return;
				}
				if (coordinator.getBatchState().kind !== 'idle') {
					return;
				}
				const activePath = this.resolveActiveMarkdownNotePath();
				const currentState = coordinator.getState();
				if (activePath !== null && activePath === currentState.context.activeSourcePath && currentState.kind !== 'empty') {
					return;
				}
				void this.syncActiveMarkdownNote(coordinator, false);
			}),
		);

		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') {
					return;
				}
				const configDir = vault.getConfigDir();
				const normalizedOld = normalizePath(oldPath);
				const normalizedNew = normalizePath(file.path);
				if (!isPosixRelativePath(normalizedOld) || !isPosixRelativePath(normalizedNew)) {
					return;
				}
				const oldRel = asPosixRelativePath(normalizedOld);
				const newRel = asPosixRelativePath(normalizedNew);
				if (!safeVaultContentPath(newRel, configDir)) {
					return;
				}
				if (coordinator.isWriteOperationInFlight()) {
					console.warn('Deferred publication index rename update while publish or reconciliation is in flight.');
					return;
				}
				void indexService.rekeyOnRename(oldRel, newRel).then(
					(moved) => {
						if (moved) {
							void this.syncActiveMarkdownNote(coordinator, true);
						}
					},
					(error: unknown) => {
						console.warn('Failed to update publication index on note rename.', sanitizeErrorSummary(error));
					},
				);
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			if (unloaded) return;
			void this.syncActiveMarkdownNote(coordinator, true);
		});
	}

	private resolveActiveMarkdownNotePath(): PosixRelativePath | null {
		const activeFile = this.app.workspace.getActiveFile();
		if (!(activeFile instanceof TFile) || activeFile.extension.toLowerCase() !== 'md') {
			return null;
		}
		const normalized = normalizePath(activeFile.path);
		if (!isPosixRelativePath(normalized)) {
			return null;
		}
		return asPosixRelativePath(normalized);
	}

	private async syncActiveMarkdownNote(
		coordinator: PublishWorkflowCoordinator,
		forceRefresh = false,
	): Promise<void> {
		const activePath = this.resolveActiveMarkdownNotePath();
		await coordinator.selectNote(activePath, { forceRefresh });
	}

	private async activateWorkspaceView(): Promise<void> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(PUBLISHING_WORKSPACE_VIEW_TYPE);
		const targetLeaf = existing[0] ?? workspace.getRightLeaf(false) ?? workspace.getLeaf(true);
		await targetLeaf.setViewState({
			type: PUBLISHING_WORKSPACE_VIEW_TYPE,
			active: true,
		});
		await workspace.revealLeaf(targetLeaf);
	}

	private openPluginSettings(): void {
		const rawApp: unknown = this.app;
		if (hasSettingManager(rawApp)) {
			rawApp.setting.open();
			rawApp.setting.openTabById(this.manifest.id);
			return;
		}
		new Notice('Open Obsidian settings to configure the publishing plugin.');
	}
}
