import {
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
	type PluginDataLoadResult,
	type PluginSettingsEnvelopeV3,
} from '../contracts/site-profile';
import { validateGitHubPatInput } from '../contracts/v422-security';
import type { SecretCredentialPort, SiteProfileStorePort } from './ports';

export class SiteProfileService {
	public constructor(
		private readonly store: SiteProfileStorePort,
		private readonly secrets: SecretCredentialPort,
	) {}

	public loadState(): Promise<PluginDataLoadResult> {
		return this.store.loadEnvelope();
	}

	public async getActiveProfile(): Promise<AstroSiteProfileV1 | null> {
		const loaded = await this.store.loadEnvelope();
		if (loaded.kind === 'v3' || loaded.kind === 'fresh-empty') {
			return loaded.envelope.activeProfile;
		}
		return null;
	}

	public async saveProfile(candidate: unknown): Promise<AstroSiteProfileV1> {
		const parsedProfile = parseAstroSiteProfileV1(candidate);
		if (!parsedProfile.ok) {
			throw new TypeError(parsedProfile.error);
		}

		const currentState = await this.store.loadEnvelope();
		if (currentState.kind === 'corrupted') {
			throw new Error(`Refusing to overwrite corrupted plugin settings data: ${currentState.error}`);
		}

		let nextEnvelope: PluginSettingsEnvelopeV3;
		if (currentState.kind === 'legacy-v1' || currentState.kind === 'legacy-v2') {
			nextEnvelope = {
				schemaVersion: 3,
				activeProfile: parsedProfile.value,
				legacyQueueArchive: currentState.rawLegacyData,
			};
		} else if (
			currentState.kind === 'v3'
			&& Object.prototype.hasOwnProperty.call(currentState.envelope, 'legacyQueueArchive')
			&& currentState.envelope.legacyQueueArchive !== undefined
		) {
			nextEnvelope = {
				schemaVersion: 3,
				activeProfile: parsedProfile.value,
				legacyQueueArchive: currentState.envelope.legacyQueueArchive,
			};
		} else {
			nextEnvelope = {
				schemaVersion: 3,
				activeProfile: parsedProfile.value,
			};
		}

		await this.store.saveEnvelope(nextEnvelope);
		return parsedProfile.value;
	}

	public async getPatPresence(): Promise<boolean> {
		const raw = await this.secrets.getGitHubPat();
		if (raw === null) {
			return false;
		}
		return validateGitHubPatInput(raw).ok;
	}

	public async savePat(
		raw: string,
	): Promise<{ readonly ok: true; readonly isFineGrained: boolean } | { readonly ok: false; readonly error: string }> {
		const validated = validateGitHubPatInput(raw);
		if (!validated.ok) {
			return validated;
		}
		await this.secrets.setGitHubPat(validated.token);
		return {
			ok: true,
			isFineGrained: validated.isFineGrained,
		};
	}

	public clearPat(): Promise<void> {
		return this.secrets.clearGitHubPat();
	}
}
