import { normalizePath, requireApiVersion, type App, type Plugin } from 'obsidian';

import type {
	LegacySecretMigrationPort,
	SecretCredentialPort,
	SiteProfileStorePort,
} from '../../application/ports';
import {
	isSafeManifestId,
	resolvePluginDataFromDisk,
} from '../../contracts/plugin-data-disk-fallback';
import {
	parsePluginDataEnvelope,
	type PluginDataLoadResult,
	type PluginSettingsEnvelopeV4,
} from '../../contracts/site-profile';
import {
	GITHUB_PAT_SECRET_ID,
	githubPatSecretIdForProfile,
	validateGitHubPatInput,
} from '../../contracts/v422-security';
import { isPosixRelativePath } from '../../domain/v422-types';

type SiteProfilePluginLike = Pick<Plugin, 'loadData' | 'saveData'> & {
	readonly app?: Pick<App, 'vault'>;
	readonly manifest?: { readonly id: string };
};

export class ObsidianSiteProfileStore implements SiteProfileStorePort {
	public constructor(private readonly plugin: SiteProfilePluginLike) {}

	public async loadEnvelope(): Promise<PluginDataLoadResult> {
		const rawData: unknown = await this.plugin.loadData();
		const app = this.plugin.app;
		const manifestId = this.plugin.manifest?.id;
		if ((rawData === null || rawData === undefined) && app?.vault?.adapter && typeof manifestId === 'string') {
			const configDir = normalizePath(app.vault.configDir).replace(/^\/+|\/+$/g, '');
			if (isPosixRelativePath(configDir) && isSafeManifestId(manifestId)) {
				const dataPath = normalizePath(`${configDir}/plugins/${manifestId}/data.json`);
				const fromDisk = await resolvePluginDataFromDisk(app.vault.adapter, dataPath);
				if (fromDisk !== null) {
					return fromDisk;
				}
			}
		}
		return parsePluginDataEnvelope(rawData);
	}

	public async saveEnvelope(envelope: PluginSettingsEnvelopeV4): Promise<void> {
		const validated = parsePluginDataEnvelope(envelope);
		if (validated.kind !== 'v4') {
			throw new TypeError('Refusing to persist invalid v4 plugin settings envelope.');
		}
		await this.plugin.saveData(validated.envelope);
	}
}

export class ObsidianSecretCredentialStore implements SecretCredentialPort, LegacySecretMigrationPort {
	public constructor(private readonly app: App) {}

	public isSecretStorageAvailable(): boolean {
		return requireApiVersion('1.11.4') && Boolean(this.app.secretStorage);
	}

	public getGitHubPat(profileId: string): Promise<string | null> {
		let secretId: string;
		try {
			secretId = githubPatSecretIdForProfile(profileId);
		} catch (error: unknown) {
			return Promise.reject(error instanceof Error ? error : new TypeError('Invalid profileId for credential lookup.'));
		}
		if (secretId === GITHUB_PAT_SECRET_ID || !this.isSecretStorageAvailable() || !this.app.secretStorage) {
			return Promise.resolve(null);
		}
		const raw = this.app.secretStorage.getSecret(secretId);
		if (raw === null || raw.trim().length === 0) {
			return Promise.resolve(null);
		}
		const validated = validateGitHubPatInput(raw);
		if (!validated.ok) {
			return Promise.resolve(null);
		}
		return Promise.resolve(validated.token);
	}

	public setGitHubPat(profileId: string, token: string): Promise<void> {
		let secretId: string;
		try {
			secretId = githubPatSecretIdForProfile(profileId);
		} catch (error: unknown) {
			return Promise.reject(error instanceof Error ? error : new TypeError('Invalid profileId for credential storage.'));
		}
		if (secretId === GITHUB_PAT_SECRET_ID) {
			return Promise.reject(new TypeError('Refusing to write a profile token to the reserved legacy secret slot.'));
		}
		const validated = validateGitHubPatInput(token);
		if (!validated.ok) {
			return Promise.reject(new TypeError(validated.error));
		}
		if (!this.isSecretStorageAvailable() || !this.app.secretStorage) {
			return Promise.reject(new Error('Obsidian SecretStorage API (v1.11.4+) is unavailable; cannot store GitHub token safely.'));
		}
		this.app.secretStorage.setSecret(secretId, validated.token);
		return Promise.resolve();
	}

	public clearGitHubPat(profileId: string): Promise<void> {
		let secretId: string;
		try {
			secretId = githubPatSecretIdForProfile(profileId);
		} catch (error: unknown) {
			return Promise.reject(error instanceof Error ? error : new TypeError('Invalid profileId for credential clearing.'));
		}
		if (secretId === GITHUB_PAT_SECRET_ID) {
			return Promise.reject(new TypeError('Refusing to clear the reserved legacy secret slot via profile credential API.'));
		}
		if (!this.isSecretStorageAvailable() || !this.app.secretStorage) {
			return Promise.reject(new Error('Obsidian SecretStorage API (v1.11.4+) is unavailable; cannot clear GitHub token.'));
		}
		this.app.secretStorage.setSecret(secretId, '');
		const after = this.app.secretStorage.getSecret(secretId);
		if (after !== null && after.trim().length > 0) {
			return Promise.reject(new Error('Failed to verify that the stored GitHub token was cleared.'));
		}
		return Promise.resolve();
	}

	public readLegacyV3GitHubPat(): Promise<string | null> {
		if (!this.isSecretStorageAvailable() || !this.app.secretStorage) {
			return Promise.resolve(null);
		}
		const raw = this.app.secretStorage.getSecret(GITHUB_PAT_SECRET_ID);
		if (raw === null || raw.trim().length === 0) {
			return Promise.resolve(null);
		}
		const validated = validateGitHubPatInput(raw);
		return Promise.resolve(validated.ok ? validated.token : null);
	}

	public migrateLegacyV3PatToProfile(profileId: string): Promise<{ readonly migrated: boolean; readonly warning?: string }> {
		let secretId: string;
		try {
			secretId = githubPatSecretIdForProfile(profileId);
		} catch (error: unknown) {
			return Promise.reject(error instanceof Error ? error : new TypeError('Invalid profileId for legacy PAT migration.'));
		}
		if (!this.isSecretStorageAvailable() || !this.app.secretStorage) {
			return Promise.resolve({ migrated: false });
		}
		const storage = this.app.secretStorage;
		const legacyRaw = storage.getSecret(GITHUB_PAT_SECRET_ID);
		if (legacyRaw === null || legacyRaw.trim().length === 0) {
			return Promise.resolve({ migrated: false });
		}
		const legacyValidated = validateGitHubPatInput(legacyRaw);
		if (!legacyValidated.ok) {
			return Promise.resolve({
				migrated: false,
				warning: `The legacy v3 GitHub token failed validation and was not copied to "${profileId}". Save a valid token for this profile.`,
			});
		}

		const existingScopedRaw = storage.getSecret(secretId);
		if (existingScopedRaw !== null && existingScopedRaw.trim().length > 0) {
			const existingValidated = validateGitHubPatInput(existingScopedRaw);
			if (!existingValidated.ok) {
				return Promise.resolve({
					migrated: false,
					warning: `An unreadable token was already stored for "${profileId}" and was preserved; the legacy v3 token was not copied over it.`,
				});
			}
			storage.setSecret(GITHUB_PAT_SECRET_ID, '');
			const legacyAfter = storage.getSecret(GITHUB_PAT_SECRET_ID);
			if (legacyAfter !== null && legacyAfter.trim().length > 0) {
				return Promise.reject(new Error('Failed to verify scrubbing of the legacy v3 GitHub token after migration.'));
			}
			if (existingValidated.token === legacyValidated.token) {
				return Promise.resolve({ migrated: true });
			}
			return Promise.resolve({
				migrated: false,
				warning: `A distinct token was already stored for "${profileId}" and was preserved; the legacy v3 token was cleared.`,
			});
		}

		// Step 1: copy legacy token into scoped secret key.
		storage.setSecret(secretId, legacyValidated.token);
		// Step 2: read-back verify scoped secret before scrubbing legacy slot.
		const copiedRaw = storage.getSecret(secretId);
		const copiedValidated = copiedRaw === null ? null : validateGitHubPatInput(copiedRaw);
		if (!copiedValidated?.ok || copiedValidated.token !== legacyValidated.token) {
			return Promise.reject(new Error(`Failed to verify migrated GitHub token for profile "${profileId}".`));
		}
		// Step 3: scrub legacy slot and verify it is empty.
		storage.setSecret(GITHUB_PAT_SECRET_ID, '');
		const legacyAfter = storage.getSecret(GITHUB_PAT_SECRET_ID);
		if (legacyAfter !== null && legacyAfter.trim().length > 0) {
			return Promise.reject(new Error('Failed to verify scrubbing of the legacy v3 GitHub token after migration.'));
		}
		return Promise.resolve({ migrated: true });
	}

	public clearLegacyV3GitHubPat(): Promise<void> {
		if (!this.isSecretStorageAvailable() || !this.app.secretStorage) {
			return Promise.reject(new Error('Obsidian SecretStorage API (v1.11.4+) is unavailable; cannot clear legacy GitHub token.'));
		}
		this.app.secretStorage.setSecret(GITHUB_PAT_SECRET_ID, '');
		const after = this.app.secretStorage.getSecret(GITHUB_PAT_SECRET_ID);
		if (after !== null && after.trim().length > 0) {
			return Promise.reject(new Error('Failed to verify clearing of the legacy v3 GitHub token.'));
		}
		return Promise.resolve();
	}

	public scrubOrphanSecretIfPresent(profileId: string): Promise<void> {
		let secretId: string;
		try {
			secretId = githubPatSecretIdForProfile(profileId);
		} catch (error: unknown) {
			return Promise.reject(error instanceof Error ? error : new TypeError('Invalid profileId for orphan secret scrub.'));
		}
		if (!this.isSecretStorageAvailable() || !this.app.secretStorage) {
			return Promise.resolve();
		}
		const existing = this.app.secretStorage.getSecret(secretId);
		if (existing !== null && existing.trim().length > 0) {
			this.app.secretStorage.setSecret(secretId, '');
			const after = this.app.secretStorage.getSecret(secretId);
			if (after !== null && after.trim().length > 0) {
				return Promise.reject(new Error(`Failed to clear leftover credential for new profile "${profileId}".`));
			}
		}
		return Promise.resolve();
	}
}
