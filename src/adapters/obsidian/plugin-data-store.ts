import { requireApiVersion, type App, type Plugin } from 'obsidian';

import type { SecretCredentialPort, SiteProfileStorePort } from '../../application/ports';
import {
	parsePluginDataEnvelope,
	type PluginDataLoadResult,
	type PluginSettingsEnvelopeV3,
} from '../../contracts/site-profile';
import { GITHUB_PAT_SECRET_ID, validateGitHubPatInput } from '../../contracts/v422-security';

export class ObsidianSiteProfileStore implements SiteProfileStorePort {
	public constructor(private readonly plugin: Pick<Plugin, 'loadData' | 'saveData'>) {}

	public async loadEnvelope(): Promise<PluginDataLoadResult> {
		const rawData: unknown = await this.plugin.loadData();
		return parsePluginDataEnvelope(rawData);
	}

	public async saveEnvelope(envelope: PluginSettingsEnvelopeV3): Promise<void> {
		const validated = parsePluginDataEnvelope(envelope);
		if (validated.kind !== 'v3') {
			throw new TypeError('Refusing to persist invalid v3 plugin settings envelope.');
		}
		await this.plugin.saveData(validated.envelope);
	}
}

export class ObsidianSecretCredentialStore implements SecretCredentialPort {
	public constructor(private readonly app: App) {}

	public getGitHubPat(): Promise<string | null> {
		if (requireApiVersion('1.11.4')) {
			if (!this.app.secretStorage) {
				return Promise.resolve(null);
			}
			const raw = this.app.secretStorage.getSecret(GITHUB_PAT_SECRET_ID);
			if (raw === null || raw.trim().length === 0) {
				return Promise.resolve(null);
			}
			return Promise.resolve(raw);
		}
		return Promise.resolve(null);
	}

	public setGitHubPat(token: string): Promise<void> {
		const validated = validateGitHubPatInput(token);
		if (!validated.ok) {
			return Promise.reject(new TypeError(validated.error));
		}
		if (requireApiVersion('1.11.4')) {
			if (this.app.secretStorage) {
				this.app.secretStorage.setSecret(GITHUB_PAT_SECRET_ID, validated.token);
				return Promise.resolve();
			}
		}
		return Promise.reject(new Error('Obsidian SecretStorage API (v1.11.4+) is unavailable; cannot store GitHub token safely.'));
	}

	public clearGitHubPat(): Promise<void> {
		if (requireApiVersion('1.11.4')) {
			if (this.app.secretStorage) {
				this.app.secretStorage.setSecret(GITHUB_PAT_SECRET_ID, '');
				return Promise.resolve();
			}
		}
		return Promise.reject(new Error('Obsidian SecretStorage API (v1.11.4+) is unavailable; cannot clear GitHub token.'));
	}
}
