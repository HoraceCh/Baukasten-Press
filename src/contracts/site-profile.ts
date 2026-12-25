import { asPosixRelativePath, type PosixRelativePath } from '../domain/v422-types';
import {
	isValidSiteBase,
	parseDeploymentVerificationConfigV1,
	type DeploymentVerificationConfigV1,
} from './deployment-verification';
import {
	hasControlCharacter,
	hasUnsafeKeysDeep,
	isPlainRecord,
	isValidGitBranchName,
	isValidGitHubRepoSlug,
	isValidProfileId,
	safeRepoTargetPath,
} from './v422-security';

export { isValidSiteBase };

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

export type PluginDataLoadResult =
	| { readonly kind: 'fresh-empty'; readonly envelope: PluginSettingsEnvelopeV3 }
	| { readonly kind: 'v3'; readonly envelope: PluginSettingsEnvelopeV3 }
	| { readonly kind: 'legacy-v1'; readonly rawLegacyData: unknown; readonly suggestedEnvelope: PluginSettingsEnvelopeV3 }
	| { readonly kind: 'legacy-v2'; readonly rawLegacyData: unknown; readonly suggestedEnvelope: PluginSettingsEnvelopeV3 }
	| { readonly kind: 'corrupted'; readonly error: string; readonly rawData: unknown };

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
				schemaVersion: 3,
				activeProfile: null,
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
			activeProfile = parsedProfile.value;
		}

		const hasArchive = Object.prototype.hasOwnProperty.call(raw, 'legacyQueueArchive') && raw.legacyQueueArchive !== undefined;
		return {
			kind: 'v3',
			envelope: hasArchive
				? {
					schemaVersion: 3,
					activeProfile,
					legacyQueueArchive: raw.legacyQueueArchive,
				}
				: {
					schemaVersion: 3,
					activeProfile,
				},
		};
	}

	if (raw.schemaVersion === 1 && Array.isArray(raw.queue)) {
		return {
			kind: 'legacy-v1',
			rawLegacyData: raw,
			suggestedEnvelope: {
				schemaVersion: 3,
				activeProfile: null,
				legacyQueueArchive: raw,
			},
		};
	}

	if (raw.schemaVersion === 2 && Array.isArray(raw.entries)) {
		return {
			kind: 'legacy-v2',
			rawLegacyData: raw,
			suggestedEnvelope: {
				schemaVersion: 3,
				activeProfile: null,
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
