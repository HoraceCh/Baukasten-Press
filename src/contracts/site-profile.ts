import { asPosixRelativePath, type PosixRelativePath } from '../domain/v422-types';
import {
	isValidSiteBase,
	parseDeploymentVerificationConfigV1,
	type DeploymentVerificationConfigV1,
} from './deployment-verification';
import {
	GITHUB_PAT_SECRET_ID,
	githubPatSecretIdForProfile,
	hasControlCharacter,
	hasUnsafeKeysDeep,
	isPlainRecord,
	isValidGitBranchName,
	isValidGitHubRepoSlug,
	isValidProfileId,
	safeRepoTargetPath,
} from './v422-security';

export { isValidSiteBase };

export const MAX_SITE_PROFILES = 20 as const;

export interface AstroSiteProfileV1 {
	readonly schemaVersion: 1;
	readonly profileId: string;
	readonly targetRepo: string;
	readonly targetBranch: string;
	readonly publishMode: 'direct' | 'pr';
	readonly contentDir: PosixRelativePath;
	readonly assetMode: 'src-assets' | 'public';
	readonly assetsDir: PosixRelativePath;
	readonly siteBase: string;
	readonly frontmatterImageKeys: readonly string[];
	readonly frontmatterFieldMap: Readonly<Record<string, string>>;
	readonly calloutMode: 'preserve' | 'downgrade';
	readonly deploymentVerification?: DeploymentVerificationConfigV1;
}

export interface PluginSettingsEnvelopeV3 {
	readonly schemaVersion: 3;
	readonly activeProfile: AstroSiteProfileV1 | null;
	readonly legacyQueueArchive?: unknown;
}

export interface PluginSettingsEnvelopeV4 {
	readonly schemaVersion: 4;
	readonly profiles: readonly AstroSiteProfileV1[];
	readonly activeProfileId: string | null;
	readonly legacyQueueArchive?: unknown;
}

export type PluginDataLoadResult =
	| { readonly kind: 'fresh-empty'; readonly envelope: PluginSettingsEnvelopeV4 }
	| { readonly kind: 'v4'; readonly envelope: PluginSettingsEnvelopeV4 }
	| { readonly kind: 'v3'; readonly envelope: PluginSettingsEnvelopeV3; readonly suggestedEnvelope: PluginSettingsEnvelopeV4 }
	| { readonly kind: 'legacy-v1'; readonly rawLegacyData: unknown; readonly suggestedEnvelope: PluginSettingsEnvelopeV4 }
	| { readonly kind: 'legacy-v2'; readonly rawLegacyData: unknown; readonly suggestedEnvelope: PluginSettingsEnvelopeV4 }
	| { readonly kind: 'corrupted'; readonly error: string; readonly rawData: unknown; readonly unsupportedFutureVersion?: boolean };

export type SiteProfileParseResult =
	| { readonly ok: true; readonly value: AstroSiteProfileV1 }
	| { readonly ok: false; readonly error: string };

export const DEFAULT_ASTRO_SITE_PROFILE: AstroSiteProfileV1 = Object.freeze({
	schemaVersion: 1,
	profileId: 'default-astro',
	targetRepo: '',
	targetBranch: 'main',
	publishMode: 'pr',
	contentDir: asPosixRelativePath('src/content/blog'),
	assetMode: 'src-assets',
	assetsDir: asPosixRelativePath('src/assets/blog'),
	siteBase: '/',
	frontmatterImageKeys: Object.freeze(['cover', 'heroImage', 'image']),
	frontmatterFieldMap: Object.freeze({}),
	calloutMode: 'preserve',
});

const PROFILE_REQUIRED_KEYS: readonly string[] = [
	'schemaVersion',
	'profileId',
	'targetRepo',
	'targetBranch',
	'publishMode',
	'contentDir',
	'assetMode',
	'assetsDir',
	'siteBase',
	'frontmatterImageKeys',
	'frontmatterFieldMap',
	'calloutMode',
];

const PROFILE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	...PROFILE_REQUIRED_KEYS,
	'deploymentVerification',
]);

const V3_ENVELOPE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	'schemaVersion',
	'activeProfile',
	'legacyQueueArchive',
]);

const V4_ENVELOPE_REQUIRED_KEYS: readonly string[] = [
	'schemaVersion',
	'profiles',
	'activeProfileId',
];

const V4_ENVELOPE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	...V4_ENVELOPE_REQUIRED_KEYS,
	'legacyQueueArchive',
]);

function hasAllRequiredAndOnlyAllowedKeys(
	record: Record<string, unknown>,
	requiredKeys: readonly string[],
	allowedKeys: ReadonlySet<string>,
): boolean {
	const actualKeys = Object.keys(record);
	if (!requiredKeys.every((key) => Object.prototype.hasOwnProperty.call(record, key))) {
		return false;
	}
	return actualKeys.every((key) => allowedKeys.has(key));
}

export function parseAstroSiteProfileV1(raw: unknown): SiteProfileParseResult {
	if (hasUnsafeKeysDeep(raw)) {
		return { ok: false, error: 'Site profile contains unsafe keys or non-plain objects.' };
	}
	if (!isPlainRecord(raw) || !hasAllRequiredAndOnlyAllowedKeys(raw, PROFILE_REQUIRED_KEYS, PROFILE_ALLOWED_KEYS)) {
		return { ok: false, error: 'Site profile must be a plain object with exact schema v1 fields.' };
	}
	if (raw.schemaVersion !== 1) {
		return { ok: false, error: 'Site profile schemaVersion must be 1.' };
	}
	if (!isValidProfileId(raw.profileId)) {
		return { ok: false, error: 'Site profile profileId is invalid.' };
	}
	if (!isValidGitHubRepoSlug(raw.targetRepo)) {
		return { ok: false, error: 'Site profile targetRepo must be a valid owner/repo slug.' };
	}
	if (!isValidGitBranchName(raw.targetBranch)) {
		return { ok: false, error: 'Site profile targetBranch must be a valid Git branch name.' };
	}
	if (raw.publishMode !== 'direct' && raw.publishMode !== 'pr') {
		return { ok: false, error: 'Site profile publishMode must be direct or pr.' };
	}
	if (typeof raw.contentDir !== 'string' || !safeRepoTargetPath(raw.contentDir)) {
		return { ok: false, error: 'Site profile contentDir must be a safe repository relative path.' };
	}
	if (raw.assetMode !== 'src-assets' && raw.assetMode !== 'public') {
		return { ok: false, error: 'Site profile assetMode must be src-assets or public.' };
	}
	if (typeof raw.assetsDir !== 'string' || !safeRepoTargetPath(raw.assetsDir)) {
		return { ok: false, error: 'Site profile assetsDir must be a safe repository relative path.' };
	}

	const contentDir = asPosixRelativePath(raw.contentDir);
	const assetsDir = asPosixRelativePath(raw.assetsDir);

	if (raw.assetMode === 'public' && assetsDir !== 'public' && !assetsDir.startsWith('public/')) {
		return { ok: false, error: 'Site profile assetsDir must reside under public/ when assetMode is public.' };
	}
	if (!isValidSiteBase(raw.siteBase)) {
		return { ok: false, error: 'Site profile siteBase must start with / and contain no traversal or query fragments.' };
	}
	if (!Array.isArray(raw.frontmatterImageKeys)) {
		return { ok: false, error: 'Site profile frontmatterImageKeys must be an array.' };
	}

	const frontmatterImageKeys: string[] = [];
	const seenImageKeys = new Set<string>();
	for (const entry of raw.frontmatterImageKeys) {
		if (
			typeof entry !== 'string'
			|| entry.length === 0
			|| entry.trim() !== entry
			|| hasControlCharacter(entry)
			|| seenImageKeys.has(entry)
		) {
			return { ok: false, error: 'Site profile frontmatterImageKeys must contain unique non-empty strings.' };
		}
		seenImageKeys.add(entry);
		frontmatterImageKeys.push(entry);
	}

	if (!isPlainRecord(raw.frontmatterFieldMap)) {
		return { ok: false, error: 'Site profile frontmatterFieldMap must be a plain string-to-string map.' };
	}
	const frontmatterFieldMap: Record<string, string> = {};
	for (const [sourceKey, targetKey] of Object.entries(raw.frontmatterFieldMap)) {
		if (
			sourceKey.length === 0
			|| sourceKey.trim() !== sourceKey
			|| hasControlCharacter(sourceKey)
			|| typeof targetKey !== 'string'
			|| targetKey.length === 0
			|| targetKey.trim() !== targetKey
			|| hasControlCharacter(targetKey)
		) {
			return { ok: false, error: 'Site profile frontmatterFieldMap entries must be non-empty trimmed strings.' };
		}
		frontmatterFieldMap[sourceKey] = targetKey;
	}

	if (raw.calloutMode !== 'preserve' && raw.calloutMode !== 'downgrade') {
		return { ok: false, error: 'Site profile calloutMode must be preserve or downgrade.' };
	}

	let deploymentVerification: DeploymentVerificationConfigV1 | undefined;
	if (Object.prototype.hasOwnProperty.call(raw, 'deploymentVerification') && raw.deploymentVerification !== undefined) {
		try {
			deploymentVerification = parseDeploymentVerificationConfigV1(raw.deploymentVerification);
		} catch (error: unknown) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : 'Site profile deploymentVerification is invalid.',
			};
		}
	}

	return {
		ok: true,
		value: {
			schemaVersion: 1,
			profileId: raw.profileId,
			targetRepo: raw.targetRepo,
			targetBranch: raw.targetBranch,
			publishMode: raw.publishMode,
			contentDir,
			assetMode: raw.assetMode,
			assetsDir,
			siteBase: raw.siteBase,
			frontmatterImageKeys,
			frontmatterFieldMap,
			calloutMode: raw.calloutMode,
			...(deploymentVerification !== undefined ? { deploymentVerification } : {}),
		},
	};
}

export function parsePluginDataEnvelope(raw: unknown): PluginDataLoadResult {
	if (raw === null || raw === undefined) {
		return {
			kind: 'fresh-empty',
			envelope: {
				schemaVersion: 4,
				profiles: [],
				activeProfileId: null,
			},
		};
	}

	if (hasUnsafeKeysDeep(raw) || !isPlainRecord(raw)) {
		return {
			kind: 'corrupted',
			error: 'Plugin data has unsafe keys or is not a plain object.',
			rawData: raw,
		};
	}

	if (typeof raw.schemaVersion === 'number' && Number.isFinite(raw.schemaVersion) && raw.schemaVersion > 4) {
		return {
			kind: 'corrupted',
			error: `Plugin settings schema version ${raw.schemaVersion} is newer than this version of Baukasten Press supports. Upgrade the plugin before modifying settings.`,
			rawData: raw,
			unsupportedFutureVersion: true,
		};
	}

	if (raw.schemaVersion === 4) {
		if (!hasAllRequiredAndOnlyAllowedKeys(raw, V4_ENVELOPE_REQUIRED_KEYS, V4_ENVELOPE_ALLOWED_KEYS)) {
			return {
				kind: 'corrupted',
				error: 'Plugin data v4 envelope has unexpected or missing keys.',
				rawData: raw,
			};
		}
		if (!Array.isArray(raw.profiles)) {
			return {
				kind: 'corrupted',
				error: 'Plugin data v4 profiles must be an array.',
				rawData: raw,
			};
		}
		if (raw.profiles.length > MAX_SITE_PROFILES) {
			return {
				kind: 'corrupted',
				error: `Plugin data v4 exceeds maximum of ${MAX_SITE_PROFILES} site profiles.`,
				rawData: raw,
			};
		}

		const profiles: AstroSiteProfileV1[] = [];
		const exactIds = new Set<string>();
		const seenLowerIds = new Set<string>();
		const seenSecretIds = new Set<string>();

		for (let index = 0; index < raw.profiles.length; index += 1) {
			if (!Object.prototype.hasOwnProperty.call(raw.profiles, index)) {
				return {
					kind: 'corrupted',
					error: 'Plugin data v4 profiles array must not contain sparse holes.',
					rawData: raw,
				};
			}
			const parsedProfile = parseAstroSiteProfileV1(raw.profiles[index]);
			if (!parsedProfile.ok) {
				return {
					kind: 'corrupted',
					error: parsedProfile.error,
					rawData: raw,
				};
			}
			const profile = parsedProfile.value;
			const lowerId = profile.profileId.toLowerCase();
			if (lowerId === GITHUB_PAT_SECRET_ID) {
				return {
					kind: 'corrupted',
					error: `Site profile ID "${profile.profileId}" collides with a reserved secret identifier.`,
					rawData: raw,
				};
			}
			if (exactIds.has(profile.profileId) || seenLowerIds.has(lowerId)) {
				return {
					kind: 'corrupted',
					error: `Duplicate site profile ID "${profile.profileId}" detected (case-insensitive uniqueness required).`,
					rawData: raw,
				};
			}
			let secretId: string;
			try {
				secretId = githubPatSecretIdForProfile(profile.profileId);
			} catch (error: unknown) {
				return {
					kind: 'corrupted',
					error: error instanceof Error ? error.message : 'Invalid site profile ID for secret derivation.',
					rawData: raw,
				};
			}
			if (seenSecretIds.has(secretId)) {
				return {
					kind: 'corrupted',
					error: `Site profile ID "${profile.profileId}" collides on derived credential storage key.`,
					rawData: raw,
				};
			}
			exactIds.add(profile.profileId);
			seenLowerIds.add(lowerId);
			seenSecretIds.add(secretId);
			profiles.push(profile);
		}

		let activeProfileId: string | null = null;
		if (raw.activeProfileId !== null) {
			if (!isValidProfileId(raw.activeProfileId) || !exactIds.has(raw.activeProfileId)) {
				return {
					kind: 'corrupted',
					error: 'Plugin data v4 activeProfileId does not match any configured profile.',
					rawData: raw,
				};
			}
			activeProfileId = raw.activeProfileId;
		}
		if (profiles.length === 0 && activeProfileId !== null) {
			return {
				kind: 'corrupted',
				error: 'Plugin data v4 activeProfileId must be null when no profiles exist.',
				rawData: raw,
			};
		}

		const hasArchive = Object.prototype.hasOwnProperty.call(raw, 'legacyQueueArchive') && raw.legacyQueueArchive !== undefined;
		return {
			kind: 'v4',
			envelope: hasArchive
				? {
					schemaVersion: 4,
					profiles,
					activeProfileId,
					legacyQueueArchive: raw.legacyQueueArchive,
				}
				: {
					schemaVersion: 4,
					profiles,
					activeProfileId,
				},
		};
	}

	if (raw.schemaVersion === 3) {
		const keys = Object.keys(raw);
		if (!Object.prototype.hasOwnProperty.call(raw, 'activeProfile') || keys.some((key) => !V3_ENVELOPE_ALLOWED_KEYS.has(key))) {
			return {
				kind: 'corrupted',
				error: 'Plugin data v3 envelope has unexpected or missing keys.',
				rawData: raw,
			};
		}

		let activeProfile: AstroSiteProfileV1 | null = null;
		if (raw.activeProfile !== null) {
			const parsedProfile = parseAstroSiteProfileV1(raw.activeProfile);
			if (!parsedProfile.ok) {
				return {
					kind: 'corrupted',
					error: parsedProfile.error,
					rawData: raw,
				};
			}
			if (parsedProfile.value.profileId.toLowerCase() === GITHUB_PAT_SECRET_ID) {
				return {
					kind: 'corrupted',
					error: `Site profile ID "${parsedProfile.value.profileId}" collides with a reserved secret identifier.`,
					rawData: raw,
				};
			}
			activeProfile = parsedProfile.value;
		}

		const hasArchive = Object.prototype.hasOwnProperty.call(raw, 'legacyQueueArchive') && raw.legacyQueueArchive !== undefined;
		const v3Envelope: PluginSettingsEnvelopeV3 = hasArchive
			? {
				schemaVersion: 3,
				activeProfile,
				legacyQueueArchive: raw.legacyQueueArchive,
			}
			: {
				schemaVersion: 3,
				activeProfile,
			};
		const suggestedEnvelope: PluginSettingsEnvelopeV4 = hasArchive
			? {
				schemaVersion: 4,
				profiles: activeProfile ? [activeProfile] : [],
				activeProfileId: activeProfile?.profileId ?? null,
				legacyQueueArchive: raw.legacyQueueArchive,
			}
			: {
				schemaVersion: 4,
				profiles: activeProfile ? [activeProfile] : [],
				activeProfileId: activeProfile?.profileId ?? null,
			};
		return {
			kind: 'v3',
			envelope: v3Envelope,
			suggestedEnvelope,
		};
	}

	if (raw.schemaVersion === 1 && Array.isArray(raw.queue)) {
		return {
			kind: 'legacy-v1',
			rawLegacyData: raw,
			suggestedEnvelope: {
				schemaVersion: 4,
				profiles: [],
				activeProfileId: null,
				legacyQueueArchive: raw,
			},
		};
	}

	if (raw.schemaVersion === 2 && Array.isArray(raw.entries)) {
		return {
			kind: 'legacy-v2',
			rawLegacyData: raw,
			suggestedEnvelope: {
				schemaVersion: 4,
				profiles: [],
				activeProfileId: null,
				legacyQueueArchive: raw,
			},
		};
	}

	return {
		kind: 'corrupted',
		error: 'Unrecognized or malformed plugin data schema.',
		rawData: raw,
	};
}
