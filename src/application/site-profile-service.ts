import {
	MAX_SITE_PROFILES,
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
	type PluginDataLoadResult,
	type PluginSettingsEnvelopeV4,
} from '../contracts/site-profile';
import {
	GITHUB_PAT_SECRET_ID,
	isValidNewProfileId,
	isValidProfileId,
	validateGitHubPatInput,
} from '../contracts/v422-security';
import type { PosixRelativePath } from '../domain/v422-types';
import type {
	LegacySecretMigrationPort,
	SecretCredentialPort,
	SiteProfileStorePort,
} from './ports';
import type { PublicationIndexService } from './publication-index-service';

export type ProfileIndexGuard = Pick<
	PublicationIndexService,
	'hasRecordsForProfile' | 'getPendingPathsForProfile' | 'hasOpenPrForProfile'
>;

export interface ProfileDuplicateOverrides {
	readonly targetRepo?: string;
	readonly targetBranch?: string;
	readonly contentDir?: PosixRelativePath;
}

function isLegacySecretMigrationPort(value: unknown): value is LegacySecretMigrationPort {
	if (typeof value !== 'object' || value === null) {
		return false;
	}
	return (
		'isSecretStorageAvailable' in value
		&& typeof value.isSecretStorageAvailable === 'function'
		&& 'readLegacyV3GitHubPat' in value
		&& typeof value.readLegacyV3GitHubPat === 'function'
		&& 'migrateLegacyV3PatToProfile' in value
		&& typeof value.migrateLegacyV3PatToProfile === 'function'
		&& 'clearLegacyV3GitHubPat' in value
		&& typeof value.clearLegacyV3GitHubPat === 'function'
		&& 'scrubOrphanSecretIfPresent' in value
		&& typeof value.scrubOrphanSecretIfPresent === 'function'
	);
}

function buildV4Envelope(
	profiles: readonly AstroSiteProfileV1[],
	activeProfileId: string | null,
	archive: { readonly present: boolean; readonly value: unknown },
): PluginSettingsEnvelopeV4 {
	return archive.present && archive.value !== undefined
		? {
			schemaVersion: 4,
			profiles: [...profiles],
			activeProfileId,
			legacyQueueArchive: archive.value,
		}
		: {
			schemaVersion: 4,
			profiles: [...profiles],
			activeProfileId,
		};
}

function readEnvelopeSnapshot(state: PluginDataLoadResult): {
	readonly profiles: readonly AstroSiteProfileV1[];
	readonly activeProfileId: string | null;
	readonly archive: { readonly present: boolean; readonly value: unknown };
} {
	if (state.kind === 'corrupted') {
		throw new Error(`Refusing to overwrite corrupted plugin settings data: ${state.error}`);
	}
	if (state.kind === 'v4' || state.kind === 'fresh-empty') {
		const hasArchive = Object.prototype.hasOwnProperty.call(state.envelope, 'legacyQueueArchive')
			&& state.envelope.legacyQueueArchive !== undefined;
		return {
			profiles: state.envelope.profiles,
			activeProfileId: state.envelope.activeProfileId,
			archive: { present: hasArchive, value: state.envelope.legacyQueueArchive },
		};
	}
	if (state.kind === 'v3') {
		const hasArchive = Object.prototype.hasOwnProperty.call(state.suggestedEnvelope, 'legacyQueueArchive')
			&& state.suggestedEnvelope.legacyQueueArchive !== undefined;
		return {
			profiles: state.suggestedEnvelope.profiles,
			activeProfileId: state.suggestedEnvelope.activeProfileId,
			archive: { present: hasArchive, value: state.suggestedEnvelope.legacyQueueArchive },
		};
	}
	return {
		profiles: [],
		activeProfileId: null,
		archive: { present: true, value: state.rawLegacyData },
	};
}

function findDestinationOverlap(
	profiles: readonly AstroSiteProfileV1[],
	candidate: Pick<AstroSiteProfileV1, 'targetRepo' | 'targetBranch' | 'contentDir'>,
	excludeProfileId?: string,
): AstroSiteProfileV1 | null {
	const repoLower = candidate.targetRepo.toLowerCase();
	for (const existing of profiles) {
		if (excludeProfileId !== undefined && existing.profileId === excludeProfileId) {
			continue;
		}
		if (
			existing.targetRepo.toLowerCase() === repoLower
			&& existing.targetBranch === candidate.targetBranch
			&& existing.contentDir === candidate.contentDir
		) {
			return existing;
		}
	}
	return null;
}

export class SiteProfileService {
	private readonly legacySecrets: LegacySecretMigrationPort | undefined;
	private writeQueue: Promise<void> = Promise.resolve();

	public constructor(
		private readonly store: SiteProfileStorePort,
		private readonly secrets: SecretCredentialPort,
		legacySecrets?: LegacySecretMigrationPort,
	) {
		this.legacySecrets = legacySecrets ?? (isLegacySecretMigrationPort(secrets) ? secrets : undefined);
	}

	public loadState(): Promise<PluginDataLoadResult> {
		return this.store.loadEnvelope();
	}

	public async listProfiles(): Promise<readonly AstroSiteProfileV1[]> {
		const loaded = await this.store.loadEnvelope();
		if (loaded.kind === 'v4' || loaded.kind === 'fresh-empty') {
			return loaded.envelope.profiles;
		}
		if (loaded.kind === 'v3') {
			return loaded.suggestedEnvelope.profiles;
		}
		return [];
	}

	public async getProfile(profileId: string): Promise<AstroSiteProfileV1 | null> {
		if (!isValidProfileId(profileId)) {
			return null;
		}
		const profiles = await this.listProfiles();
		return profiles.find((profile) => profile.profileId === profileId) ?? null;
	}

	public async getActiveProfile(): Promise<AstroSiteProfileV1 | null> {
		const loaded = await this.store.loadEnvelope();
		if (loaded.kind === 'v4' || loaded.kind === 'fresh-empty') {
			if (loaded.envelope.activeProfileId === null) {
				return null;
			}
			return loaded.envelope.profiles.find((p) => p.profileId === loaded.envelope.activeProfileId) ?? null;
		}
		if (loaded.kind === 'v3') {
			return loaded.envelope.activeProfile;
		}
		return null;
	}

	public async getPatPresence(profileId: string): Promise<boolean> {
		const token = await this.resolveRuntimeGitHubPat(profileId);
		return token !== null;
	}

	public async resolveRuntimeGitHubPat(profileId: string): Promise<string | null> {
		if (!isValidProfileId(profileId) || profileId.toLowerCase() === GITHUB_PAT_SECRET_ID) {
			return null;
		}
		const scopedRaw = await this.secrets.getGitHubPat(profileId);
		if (scopedRaw !== null) {
			const validated = validateGitHubPatInput(scopedRaw);
			if (validated.ok) {
				return validated.token;
			}
		}
		const currentState = await this.store.loadEnvelope();
		if (
			currentState.kind === 'v3'
			&& currentState.envelope.activeProfile !== null
			&& currentState.envelope.activeProfile.profileId === profileId
			&& this.legacySecrets
		) {
			const legacyRaw = await this.legacySecrets.readLegacyV3GitHubPat();
			if (legacyRaw !== null) {
				const validatedLegacy = validateGitHubPatInput(legacyRaw);
				if (validatedLegacy.ok) {
					return validatedLegacy.token;
				}
			}
		}
		return null;
	}

	public createProfile(
		candidate: unknown,
		options?: {
			readonly setActive?: boolean;
			readonly indexService?: Pick<ProfileIndexGuard, 'hasRecordsForProfile'>;
		},
	): Promise<{ readonly profile: AstroSiteProfileV1; readonly migrationWarning?: string }> {
		const parsedProfile = parseAstroSiteProfileV1(candidate);
		if (!parsedProfile.ok) {
			return Promise.reject(new TypeError(parsedProfile.error));
		}
		const profile = parsedProfile.value;
		if (!isValidNewProfileId(profile.profileId)) {
			return Promise.reject(
				new TypeError(
					'New profile ID must be 1-44 lowercase letters, numbers, or single hyphens, and cannot start with "x-".',
				),
			);
		}
		return this.serial(() => this.createProfileInternal(profile, options));
	}

	public updateProfile(
		candidate: unknown,
		options?: {
			readonly setActive?: boolean;
			readonly indexService?: Pick<ProfileIndexGuard, 'getPendingPathsForProfile' | 'hasOpenPrForProfile'>;
		},
	): Promise<{ readonly profile: AstroSiteProfileV1; readonly migrationWarning?: string }> {
		const parsedProfile = parseAstroSiteProfileV1(candidate);
		if (!parsedProfile.ok) {
			return Promise.reject(new TypeError(parsedProfile.error));
		}
		const next = parsedProfile.value;
		return this.serial(async () => {
			const currentState = await this.store.loadEnvelope();
			const snapshot = readEnvelopeSnapshot(currentState);
			const existing = snapshot.profiles.find((entry) => entry.profileId === next.profileId);
			if (!existing) {
				throw new Error(`Site profile "${next.profileId}" does not exist.`);
			}
			return this.updateExistingProfileInternal(currentState, snapshot, existing, next, options);
		});
	}

	public saveProfile(
		candidate: unknown,
		options?: {
			readonly setActive?: boolean;
			readonly allowCreateIfMissing?: boolean;
			readonly indexService?: ProfileIndexGuard;
		},
	): Promise<{ readonly profile: AstroSiteProfileV1; readonly migrationWarning?: string }> {
		const parsedProfile = parseAstroSiteProfileV1(candidate);
		if (!parsedProfile.ok) {
			return Promise.reject(new TypeError(parsedProfile.error));
		}
		const next = parsedProfile.value;
		return this.serial(async () => {
			const currentState = await this.store.loadEnvelope();
			const snapshot = readEnvelopeSnapshot(currentState);
			const existing = snapshot.profiles.find((entry) => entry.profileId === next.profileId);
			if (existing) {
				return this.updateExistingProfileInternal(currentState, snapshot, existing, next, options);
			}
			const allowCreate = options?.allowCreateIfMissing ?? snapshot.profiles.length === 0;
			if (!allowCreate) {
				throw new Error(`Site profile "${next.profileId}" does not exist.`);
			}
			if (!isValidNewProfileId(next.profileId)) {
				throw new TypeError(
					'New profile ID must be 1-44 lowercase letters, numbers, or single hyphens, and cannot start with "x-".',
				);
			}
			return this.createProfileInternal(next, options, currentState, snapshot);
		});
	}

	public duplicateProfile(
		sourceProfileId: string,
		newProfileId: string,
		overrides?: ProfileDuplicateOverrides,
		options?: {
			readonly setActive?: boolean;
			readonly indexService?: Pick<ProfileIndexGuard, 'hasRecordsForProfile'>;
		},
	): Promise<{ readonly profile: AstroSiteProfileV1; readonly migrationWarning?: string }> {
		if (!isValidProfileId(sourceProfileId)) {
			return Promise.reject(new TypeError('Source profile ID is invalid.'));
		}
		if (!isValidNewProfileId(newProfileId)) {
			return Promise.reject(
				new TypeError(
					'New profile ID must be 1-44 lowercase letters, numbers, or single hyphens, and cannot start with "x-".',
				),
			);
		}
		return this.serial(async () => {
			const currentState = await this.store.loadEnvelope();
			const snapshot = readEnvelopeSnapshot(currentState);
			const source = snapshot.profiles.find((entry) => entry.profileId === sourceProfileId);
			if (!source) {
				throw new Error(`Source site profile "${sourceProfileId}" does not exist.`);
			}
			const candidateRaw = {
				schemaVersion: 1,
				profileId: newProfileId,
				targetRepo: overrides?.targetRepo?.trim() || source.targetRepo,
				targetBranch: overrides?.targetBranch?.trim() || source.targetBranch,
				publishMode: source.publishMode,
				contentDir: overrides?.contentDir?.trim() || source.contentDir,
				assetMode: source.assetMode,
				assetsDir: source.assetsDir,
				siteBase: source.siteBase,
				frontmatterImageKeys: [...source.frontmatterImageKeys],
				frontmatterFieldMap: { ...source.frontmatterFieldMap },
				calloutMode: source.calloutMode,
				...(source.deploymentVerification !== undefined
					? { deploymentVerification: { ...source.deploymentVerification } }
					: {}),
			};
			const parsed = parseAstroSiteProfileV1(candidateRaw);
			if (!parsed.ok) {
				throw new TypeError(parsed.error);
			}
			return this.createProfileInternal(parsed.value, options, currentState, snapshot);
		});
	}

	public setActiveProfile(
		profileId: string | null,
	): Promise<{ readonly activeProfileId: string | null; readonly migrationWarning?: string }> {
		if (profileId !== null && !isValidProfileId(profileId)) {
			return Promise.reject(new TypeError('Active profile ID is invalid.'));
		}
		return this.serial(async () => {
			const currentState = await this.store.loadEnvelope();
			const snapshot = readEnvelopeSnapshot(currentState);
			if (profileId !== null && !snapshot.profiles.some((entry) => entry.profileId === profileId)) {
				throw new Error(`Site profile "${profileId}" does not exist.`);
			}
			if (currentState.kind === 'v4' && currentState.envelope.activeProfileId === profileId) {
				return { activeProfileId: profileId };
			}
			const migrationWarning = await this.ensureV3PatMigratedBeforeV4Write(currentState);
			const nextEnvelope = buildV4Envelope(snapshot.profiles, profileId, snapshot.archive);
			await this.store.saveEnvelope(nextEnvelope);
			return {
				activeProfileId: profileId,
				...(migrationWarning !== undefined ? { migrationWarning } : {}),
			};
		});
	}

	public upgradeV3ToV4(): Promise<{ readonly envelope: PluginSettingsEnvelopeV4; readonly migrationWarning?: string }> {
		return this.serial(async () => {
			const currentState = await this.store.loadEnvelope();
			if (currentState.kind === 'corrupted') {
				throw new Error(`Refusing to overwrite corrupted plugin settings data: ${currentState.error}`);
			}
			if (currentState.kind === 'v4') {
				return { envelope: currentState.envelope };
			}
			const snapshot = readEnvelopeSnapshot(currentState);
			const migrationWarning = await this.ensureV3PatMigratedBeforeV4Write(currentState);
			const nextEnvelope = buildV4Envelope(snapshot.profiles, snapshot.activeProfileId, snapshot.archive);
			await this.store.saveEnvelope(nextEnvelope);
			return {
				envelope: nextEnvelope,
				...(migrationWarning !== undefined ? { migrationWarning } : {}),
			};
		});
	}

	public deleteProfile(
		profileId: string,
		options?: {
			readonly indexService?: Pick<ProfileIndexGuard, 'getPendingPathsForProfile'>;
		},
	): Promise<{
		readonly deletedProfileId: string;
		readonly nextActiveProfileId: string | null;
		readonly migrationWarning?: string;
	}> {
		if (!isValidProfileId(profileId)) {
			return Promise.reject(new TypeError('Profile ID is invalid.'));
		}
		return this.serial(async () => {
			const currentState = await this.store.loadEnvelope();
			const snapshot = readEnvelopeSnapshot(currentState);
			const exists = snapshot.profiles.some((entry) => entry.profileId === profileId);
			if (!exists) {
				throw new Error(`Site profile "${profileId}" does not exist.`);
			}

			if (options?.indexService) {
				const pendingPaths = await options.indexService.getPendingPathsForProfile(profileId);
				if (pendingPaths.length > 0) {
					throw new Error(
						`Cannot delete profile "${profileId}" while pending publish operations exist for: ${pendingPaths.join(', ')}. Reconcile them first.`,
					);
				}
			}

			const storageAvailable = this.legacySecrets ? this.legacySecrets.isSecretStorageAvailable() : true;
			if (storageAvailable) {
				await this.secrets.clearGitHubPat(profileId);
				if (
					currentState.kind === 'v3'
					&& currentState.envelope.activeProfile?.profileId === profileId
					&& this.legacySecrets
				) {
					await this.legacySecrets.clearLegacyV3GitHubPat();
				}
			}

			const remaining = snapshot.profiles.filter((entry) => entry.profileId !== profileId);
			const nextActiveProfileId = snapshot.activeProfileId === profileId ? null : snapshot.activeProfileId;
			const nextEnvelope = buildV4Envelope(remaining, nextActiveProfileId, snapshot.archive);
			await this.store.saveEnvelope(nextEnvelope);
			return {
				deletedProfileId: profileId,
				nextActiveProfileId,
			};
		});
	}

	public savePat(
		profileId: string,
		raw: string,
	): Promise<{ readonly ok: true; readonly isFineGrained: boolean } | { readonly ok: false; readonly error: string }> {
		if (!isValidProfileId(profileId) || profileId.toLowerCase() === GITHUB_PAT_SECRET_ID) {
			return Promise.resolve({ ok: false, error: 'Select a valid site profile before saving a GitHub token.' });
		}
		const validated = validateGitHubPatInput(raw);
		if (!validated.ok) {
			return Promise.resolve(validated);
		}
		return this.serial(async () => {
			const currentState = await this.store.loadEnvelope();
			if (currentState.kind === 'corrupted') {
				throw new Error(`Refusing to modify credentials while plugin settings data is corrupted: ${currentState.error}`);
			}
			const snapshot = readEnvelopeSnapshot(currentState);
			if (!snapshot.profiles.some((entry) => entry.profileId === profileId)) {
				return { ok: false, error: `Site profile "${profileId}" does not exist.` };
			}
			await this.secrets.setGitHubPat(profileId, validated.token);
			return {
				ok: true,
				isFineGrained: validated.isFineGrained,
			};
		});
	}

	public clearPat(profileId: string): Promise<void> {
		if (!isValidProfileId(profileId) || profileId.toLowerCase() === GITHUB_PAT_SECRET_ID) {
			return Promise.reject(new TypeError('Select a valid site profile before clearing a GitHub token.'));
		}
		return this.serial(async () => {
			const currentState = await this.store.loadEnvelope();
			if (currentState.kind === 'corrupted') {
				throw new Error(`Refusing to modify credentials while plugin settings data is corrupted: ${currentState.error}`);
			}
			await this.secrets.clearGitHubPat(profileId);
			if (
				currentState.kind === 'v3'
				&& currentState.envelope.activeProfile?.profileId === profileId
				&& this.legacySecrets
			) {
				await this.legacySecrets.clearLegacyV3GitHubPat();
			}
		});
	}

	private serial<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.writeQueue.then(operation, operation);
		this.writeQueue = run.then(() => undefined, () => undefined);
		return run;
	}

	private async ensureV3PatMigratedBeforeV4Write(state: PluginDataLoadResult): Promise<string | undefined> {
		if (state.kind !== 'v3' || state.envelope.activeProfile === null || !this.legacySecrets) {
			return undefined;
		}
		const res = await this.legacySecrets.migrateLegacyV3PatToProfile(state.envelope.activeProfile.profileId);
		return res.warning;
	}

	private async createProfileInternal(
		profile: AstroSiteProfileV1,
		options?: {
			readonly setActive?: boolean;
			readonly indexService?: Pick<ProfileIndexGuard, 'hasRecordsForProfile'>;
		},
		preloadedState?: PluginDataLoadResult,
		preloadedSnapshot?: ReturnType<typeof readEnvelopeSnapshot>,
	): Promise<{ readonly profile: AstroSiteProfileV1; readonly migrationWarning?: string }> {
		const currentState = preloadedState ?? await this.store.loadEnvelope();
		const snapshot = preloadedSnapshot ?? readEnvelopeSnapshot(currentState);

		if (snapshot.profiles.length >= MAX_SITE_PROFILES) {
			throw new Error(`Cannot create more than ${MAX_SITE_PROFILES} site profiles.`);
		}
		const lowerId = profile.profileId.toLowerCase();
		if (snapshot.profiles.some((entry) => entry.profileId.toLowerCase() === lowerId)) {
			throw new Error(`A site profile with ID "${profile.profileId}" already exists (case-insensitive).`);
		}
		const overlap = findDestinationOverlap(snapshot.profiles, profile);
		if (overlap) {
			throw new Error(
				`Destination ${profile.targetRepo}@${profile.targetBranch} (${profile.contentDir}) is already used by profile "${overlap.profileId}".`,
			);
		}
		if (options?.indexService) {
			const hasTombstone = await options.indexService.hasRecordsForProfile(profile.profileId);
			if (hasTombstone) {
				throw new Error(
					`Profile ID "${profile.profileId}" already has historical records in the local publication index. Choose a different profile ID.`,
				);
			}
		}

		const migrationWarning = await this.ensureV3PatMigratedBeforeV4Write(currentState);
		await this.legacySecrets?.scrubOrphanSecretIfPresent(profile.profileId);

		const nextProfiles = [...snapshot.profiles, profile];
		const nextActiveProfileId = options?.setActive === true || snapshot.profiles.length === 0
			? profile.profileId
			: snapshot.activeProfileId;
		const nextEnvelope = buildV4Envelope(nextProfiles, nextActiveProfileId, snapshot.archive);
		await this.store.saveEnvelope(nextEnvelope);
		return {
			profile,
			...(migrationWarning !== undefined ? { migrationWarning } : {}),
		};
	}

	private async updateExistingProfileInternal(
		currentState: PluginDataLoadResult,
		snapshot: ReturnType<typeof readEnvelopeSnapshot>,
		existing: AstroSiteProfileV1,
		next: AstroSiteProfileV1,
		options?: {
			readonly setActive?: boolean;
			readonly indexService?: Pick<ProfileIndexGuard, 'getPendingPathsForProfile' | 'hasOpenPrForProfile'>;
		},
	): Promise<{ readonly profile: AstroSiteProfileV1; readonly migrationWarning?: string }> {
		const destinationChanged = existing.targetRepo !== next.targetRepo
			|| existing.targetBranch !== next.targetBranch;
		if (destinationChanged && options?.indexService) {
			const pendingPaths = await options.indexService.getPendingPathsForProfile(next.profileId);
			if (pendingPaths.length > 0) {
				throw new Error(
					`Cannot change repository or branch for "${next.profileId}" while pending publish operations exist for: ${pendingPaths.join(', ')}. Reconcile them first.`,
				);
			}
			const hasOpenPr = await options.indexService.hasOpenPrForProfile(next.profileId);
			if (hasOpenPr) {
				throw new Error(
					`Cannot change repository or branch for "${next.profileId}" while an open pull request is tracked. Merge, close, or reconcile it first.`,
				);
			}
		}

		const overlap = findDestinationOverlap(snapshot.profiles, next, next.profileId);
		if (overlap) {
			throw new Error(
				`Destination ${next.targetRepo}@${next.targetBranch} (${next.contentDir}) is already used by profile "${overlap.profileId}".`,
			);
		}

		const migrationWarning = await this.ensureV3PatMigratedBeforeV4Write(currentState);
		const nextProfiles = snapshot.profiles.map((entry) => (
			entry.profileId === next.profileId ? next : entry
		));
		const nextActiveProfileId = options?.setActive === true
			? next.profileId
			: snapshot.activeProfileId;
		const nextEnvelope = buildV4Envelope(nextProfiles, nextActiveProfileId, snapshot.archive);
		await this.store.saveEnvelope(nextEnvelope);
		return {
			profile: next,
			...(migrationWarning !== undefined ? { migrationWarning } : {}),
		};
	}
}
