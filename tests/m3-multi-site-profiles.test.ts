import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';

import { GitHubProvider } from '../src/adapters/github/github-provider';
import { ContentPipeline } from '../src/application/content-pipeline';
import { MediaPipeline } from '../src/application/media-pipeline';
import type {
	ClockPort,
	HttpRequestOptions,
	HttpResponseData,
	HttpTransportPort,
	ImageRotatorPort,
	LegacySecretMigrationPort,
	SecretCredentialPort,
	SiteProfileStorePort,
	VaultSourcePort,
	YamlCodecPort,
} from '../src/application/ports';
import {
	IndexCorruptedError,
	PublicationIndexService,
	type IndexStoragePort,
} from '../src/application/publication-index-service';
import { PublishWorkflowCoordinator } from '../src/application/publish-workflow';
import { SiteProfileService } from '../src/application/site-profile-service';
import {
	indexRecordKey,
	isVerifiedLiveFresh,
	toVerifiedLiveEvidence,
	type PendingPublishIntentV1,
	type PublicationIndexRecordV2,
} from '../src/contracts/publication-index';
import {
	MAX_PLUGIN_DATA_BYTES,
	resolvePluginDataFromDisk,
} from '../src/contracts/plugin-data-disk-fallback';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	MAX_SITE_PROFILES,
	parseAstroSiteProfileV1,
	parsePluginDataEnvelope,
	type AstroSiteProfileV1,
	type PluginDataLoadResult,
	type PluginSettingsEnvelopeV4,
} from '../src/contracts/site-profile';
import {
	ConfirmationSessionRegistry,
	GITHUB_PAT_SCOPED_SECRET_PREFIX,
	GITHUB_PAT_SECRET_ID,
	MAX_OBSIDIAN_SECRET_ID_LENGTH,
	githubPatSecretIdForProfile,
	isValidNewProfileId,
	isValidProfileId,
	validateGitHubPatInput,
} from '../src/contracts/v422-security';
import {
	asContentSha256,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	bytesToBase64,
	gitBlobSha1Text,
	type PosixRelativePath,
} from '../src/domain/v422-types';

const T0 = asIsoUtcTimestamp('2026-12-25T14:00:00.000Z');
const T1 = asIsoUtcTimestamp('2026-12-25T14:05:00.000Z');
const PAT_A = 'github_pat_profileA_synthetic_11111111';
const PAT_B = 'github_pat_profileB_synthetic_22222222';
const PAT_LEGACY = 'github_pat_legacyV3_synthetic_99999999';
const SNAP_A = asContentSha256('a'.repeat(64));
const BLOB_A = asGitBlobSha1('1'.repeat(40));
const COMMIT_A = asGitCommitSha1(sha1Hex('commit-a'));
const COMMIT_B = asGitCommitSha1(sha1Hex('commit-b'));
const TREE_A = asGitCommitSha1(sha1Hex('tree-a'));

function sha1Hex(label: string): string {
	return createHash('sha1').update(label).digest('hex');
}

function makeClock(): ClockPort {
	return {
		nowIso: () => T0,
		nowMs: () => Date.parse(T0),
	};
}

function makeProfile(overrides: Partial<AstroSiteProfileV1> & { readonly profileId: string }): AstroSiteProfileV1 {
	const parsed = parseAstroSiteProfileV1({
		...DEFAULT_ASTRO_SITE_PROFILE,
		targetRepo: 'horace/site-one',
		targetBranch: 'main',
		publishMode: 'direct',
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('src/assets/blog'),
		...overrides,
	});
	if (!parsed.ok) {
		throw new Error(parsed.error);
	}
	return parsed.value;
}

class MemorySecretVault implements SecretCredentialPort, LegacySecretMigrationPort {
	public readonly raw = new Map<string, string>();
	public available = true;
	public failReadBackFor: string | null = null;
	public failScrubKey: string | null = null;
	public failClearFor: string | null = null;
	public legacyReads = 0;

	public isSecretStorageAvailable(): boolean {
		return this.available;
	}

	public async getGitHubPat(profileId: string): Promise<string | null> {
		const secretId = githubPatSecretIdForProfile(profileId);
		if (!this.available) {
			return null;
		}
		const val = this.raw.get(secretId) ?? null;
		if (val === null || val.trim().length === 0) {
			return null;
		}
		const check = validateGitHubPatInput(val);
		return check.ok ? check.token : null;
	}

	public async setGitHubPat(profileId: string, token: string): Promise<void> {
		const secretId = githubPatSecretIdForProfile(profileId);
		const check = validateGitHubPatInput(token);
		if (!check.ok) {
			throw new TypeError(check.error);
		}
		if (!this.available) {
			throw new Error('SecretStorage unavailable');
		}
		this.raw.set(secretId, check.token);
	}

	public async clearGitHubPat(profileId: string): Promise<void> {
		const secretId = githubPatSecretIdForProfile(profileId);
		if (this.failClearFor === profileId) {
			throw new Error('Secret scrub failed');
		}
		if (!this.available) {
			throw new Error('SecretStorage unavailable');
		}
		this.raw.set(secretId, '');
		if (this.raw.get(secretId)?.trim()) {
			throw new Error('Verify failed');
		}
	}

	public async readLegacyV3GitHubPat(): Promise<string | null> {
		this.legacyReads += 1;
		if (!this.available) {
			return null;
		}
		const val = this.raw.get(GITHUB_PAT_SECRET_ID) ?? null;
		if (val === null || val.trim().length === 0) {
			return null;
		}
		const check = validateGitHubPatInput(val);
		return check.ok ? check.token : null;
	}

	public async migrateLegacyV3PatToProfile(profileId: string): Promise<{ readonly migrated: boolean; readonly warning?: string }> {
		const secretId = githubPatSecretIdForProfile(profileId);
		if (!this.available) {
			return { migrated: false };
		}
		const legacyRaw = this.raw.get(GITHUB_PAT_SECRET_ID) ?? null;
		if (legacyRaw === null || legacyRaw.trim().length === 0) {
			return { migrated: false };
		}
		const legacyCheck = validateGitHubPatInput(legacyRaw);
		if (!legacyCheck.ok) {
			return {
				migrated: false,
				warning: 'Legacy token failed validation and was not copied.',
			};
		}
		const scopedRaw = this.raw.get(secretId) ?? null;
		if (scopedRaw !== null && scopedRaw.trim().length > 0) {
			const scopedCheck = validateGitHubPatInput(scopedRaw);
			if (!scopedCheck.ok) {
				return {
					migrated: false,
					warning: 'Existing unreadable scoped token preserved.',
				};
			}
			if (this.failScrubKey !== GITHUB_PAT_SECRET_ID) {
				this.raw.set(GITHUB_PAT_SECRET_ID, '');
			}
			if (this.raw.get(GITHUB_PAT_SECRET_ID)?.trim()) {
				throw new Error('Legacy scrub verification failed.');
			}
			if (scopedCheck.token === legacyCheck.token) {
				return { migrated: true };
			}
			return {
				migrated: false,
				warning: 'A distinct scoped token was already stored and preserved; legacy token cleared.',
			};
		}
		this.raw.set(secretId, legacyCheck.token);
		if (this.failReadBackFor === profileId) {
			throw new Error('Read-back verification failed.');
		}
		if (this.failScrubKey !== GITHUB_PAT_SECRET_ID) {
			this.raw.set(GITHUB_PAT_SECRET_ID, '');
		}
		if (this.raw.get(GITHUB_PAT_SECRET_ID)?.trim()) {
			throw new Error('Legacy scrub verification failed.');
		}
		return { migrated: true };
	}

	public async clearLegacyV3GitHubPat(): Promise<void> {
		if (!this.available) {
			throw new Error('SecretStorage unavailable');
		}
		this.raw.set(GITHUB_PAT_SECRET_ID, '');
	}

	public async scrubOrphanSecretIfPresent(profileId: string): Promise<void> {
		const secretId = githubPatSecretIdForProfile(profileId);
		if (!this.available) {
			return;
		}
		const existing = this.raw.get(secretId) ?? '';
		if (existing.trim().length > 0) {
			this.raw.set(secretId, '');
		}
	}
}

class MemoryStore implements SiteProfileStorePort {
	public saveCount = 0;
	public failNextSave = false;

	public constructor(public rawData: unknown) {}

	public async loadEnvelope(): Promise<PluginDataLoadResult> {
		return parsePluginDataEnvelope(this.rawData);
	}

	public async saveEnvelope(envelope: PluginSettingsEnvelopeV4): Promise<void> {
		if (this.failNextSave) {
			this.failNextSave = false;
			throw new Error('Disk save failure');
		}
		this.saveCount += 1;
		this.rawData = envelope;
	}
}

class MemoryIndexStorage implements IndexStoragePort {
	public primary: string | null = null;
	public backup: string | null = null;

	public async readPrimary(): Promise<string | null> {
		return this.primary;
	}

	public async readBackup(): Promise<string | null> {
		return this.backup;
	}

	public async writeBackup(content: string): Promise<void> {
		this.backup = content;
	}

	public async writePrimary(content: string): Promise<void> {
		this.primary = content;
	}
}

class MemoryVault implements VaultSourcePort {
	public readonly notes = new Map<string, string>();
	public readonly assets = new Map<string, Uint8Array>();

	public getConfigDir(): string {
		return `.${'obsidian'}`;
	}

	public findUnsavedViews(): readonly string[] {
		return [];
	}

	public async readNote(sourcePath: PosixRelativePath): Promise<string | null> {
		return this.notes.get(sourcePath) ?? null;
	}

	public async readAssetBytes(vaultPath: PosixRelativePath): Promise<Uint8Array | null> {
		return this.assets.get(vaultPath) ?? null;
	}

	public async exists(vaultPath: PosixRelativePath): Promise<boolean> {
		return this.notes.has(vaultPath) || this.assets.has(vaultPath);
	}

	public resolveLinkTarget(): PosixRelativePath | null {
		return null;
	}
}

const yamlCodec: YamlCodecPort = {
	parse: (text: string) => yaml.load(text),
	stringify: (value: unknown) => yaml.dump(value, { lineWidth: -1, noRefs: true }),
};

const passthroughRotator: ImageRotatorPort = {
	rotateUpright: async (bytes) => bytes,
};

function makeRecord(overrides: Partial<PublicationIndexRecordV2>): PublicationIndexRecordV2 {
	return {
		localPath: asPosixRelativePath('Notes/Post.md'),
		profileId: 'site-a',
		targetRepo: 'horace/site-one',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		lastMergedBlobSha: BLOB_A,
		lastSubmittedBlobSha: BLOB_A,
		lastCommitSha: COMMIT_A,
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
		lastVerifiedLive: null,
		history: [],
		...overrides,
	};
}

function makePending(overrides: Partial<PendingPublishIntentV1> = {}): PendingPublishIntentV1 {
	return {
		intentId: 'intent-1',
		publishMode: 'direct',
		targetRepo: 'horace/site-one',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		expectedBlobSha: BLOB_A,
		snapshotHash: SNAP_A,
		prBranch: null,
		startedAt: T0,
		baseCommitSha: COMMIT_A,
		...overrides,
	};
}

function makeJsonResp(status: number, payload: unknown): HttpResponseData {
	return {
		status,
		headers: {},
		text: JSON.stringify(payload),
		json: payload,
	};
}

// 1. Secret ID derivation & validation
test('M3-1: githubPatSecretIdForProfile guarantees charset, collision freedom, reserved legacy rejection, and strict new ID validation', () => {
	assert.equal(GITHUB_PAT_SCOPED_SECRET_PREFIX, 'baukasten-press-pat-');
	assert.equal(githubPatSecretIdForProfile('default-astro'), 'baukasten-press-pat-default-astro');
	assert.equal(githubPatSecretIdForProfile('a'), 'baukasten-press-pat-a');

	const encodedIds = [
		'Legacy.Site',
		'legacy_site',
		'x-prefixed',
		'double--dash',
		'MixedCase',
		`${'A'.repeat(32)}.${'z'.repeat(31)}`,
		'a'.repeat(45),
	];
	const derived = new Set<string>();
	for (const id of encodedIds) {
		assert.equal(isValidProfileId(id), true, id);
		assert.equal(isValidNewProfileId(id), false, id);
		const secretId = githubPatSecretIdForProfile(id);
		assert.ok(secretId.startsWith(`${GITHUB_PAT_SCOPED_SECRET_PREFIX}x-`), `${id} -> ${secretId}`);
		assert.equal(secretId.length, MAX_OBSIDIAN_SECRET_ID_LENGTH, `${id} -> ${secretId} (${secretId.length})`);
		assert.match(secretId, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
		assert.notEqual(secretId, GITHUB_PAT_SECRET_ID);
		assert.equal(derived.has(secretId), false, `Collision for ${id}`);
		derived.add(secretId);
	}
	assert.equal(isValidNewProfileId('mixedcase'), true);
	assert.notEqual(githubPatSecretIdForProfile('MixedCase'), githubPatSecretIdForProfile('mixedcase'));

	assert.equal(isValidNewProfileId('site-one'), true);
	assert.equal(isValidNewProfileId('a'), true);
	assert.equal(isValidNewProfileId('a'.repeat(44)), true);
	assert.equal(githubPatSecretIdForProfile('a'.repeat(44)).length, MAX_OBSIDIAN_SECRET_ID_LENGTH);
	assert.equal(isValidNewProfileId('a'.repeat(45)), false);
	assert.equal(isValidNewProfileId('-leading'), false);
	assert.equal(isValidNewProfileId('trailing-'), false);
	assert.equal(isValidNewProfileId('has..dot'), false);
	assert.equal(isValidNewProfileId(GITHUB_PAT_SECRET_ID), false);

	for (const bad of ['', 'bad id', 'a/b', 'a..b', GITHUB_PAT_SECRET_ID, GITHUB_PAT_SECRET_ID.toUpperCase()]) {
		assert.throws(() => githubPatSecretIdForProfile(bad));
	}
});

// 2. Envelope v4 parsing & disk fallback
test('M3-2: PluginSettingsEnvelopeV4 parsing and disk fallback enforce strict invariants', async () => {
	const p1 = makeProfile({ profileId: 'site-one', targetRepo: 'horace/site-one' });
	const p2 = makeProfile({ profileId: 'site-two', targetRepo: 'horace/site-two' });

	assert.deepEqual(parsePluginDataEnvelope(null), {
		kind: 'fresh-empty',
		envelope: { schemaVersion: 4, profiles: [], activeProfileId: null },
	});

	assert.equal(
		parsePluginDataEnvelope({ schemaVersion: 4, profiles: [], activeProfileId: null }).kind,
		'v4',
	);
	assert.equal(
		parsePluginDataEnvelope({ schemaVersion: 4, profiles: [p1], activeProfileId: 'site-one' }).kind,
		'v4',
	);
	assert.equal(
		parsePluginDataEnvelope({ schemaVersion: 4, profiles: [p1, p2], activeProfileId: null }).kind,
		'v4',
	);

	// Empty profiles with non-null activeProfileId rejected.
	assert.equal(
		parsePluginDataEnvelope({ schemaVersion: 4, profiles: [], activeProfileId: 'site-one' }).kind,
		'corrupted',
	);
	// Dangling & case-mismatched activeProfileId rejected.
	assert.equal(
		parsePluginDataEnvelope({ schemaVersion: 4, profiles: [p1], activeProfileId: 'missing' }).kind,
		'corrupted',
	);
	assert.equal(
		parsePluginDataEnvelope({ schemaVersion: 4, profiles: [p1], activeProfileId: 'Site-One' }).kind,
		'corrupted',
	);
	// Exact & case-insensitive duplicate IDs rejected.
	assert.equal(
		parsePluginDataEnvelope({
			schemaVersion: 4,
			profiles: [p1, makeProfile({ profileId: 'Site-One', targetRepo: 'horace/other' })],
			activeProfileId: 'site-one',
		}).kind,
		'corrupted',
	);
	// Reserved legacy secret ID rejected in v3 and v4.
	assert.equal(
		parsePluginDataEnvelope({
			schemaVersion: 4,
			profiles: [makeProfile({ profileId: GITHUB_PAT_SECRET_ID })],
			activeProfileId: null,
		}).kind,
		'corrupted',
	);
	assert.equal(
		parsePluginDataEnvelope({
			schemaVersion: 3,
			activeProfile: makeProfile({ profileId: GITHUB_PAT_SECRET_ID }),
		}).kind,
		'corrupted',
	);

	// Sparse array rejected.
	const sparse: unknown[] = [];
	sparse[0] = p1;
	sparse[2] = p2;
	assert.equal(
		parsePluginDataEnvelope({ schemaVersion: 4, profiles: sparse, activeProfileId: 'site-one' }).kind,
		'corrupted',
	);

	// MAX_SITE_PROFILES allowed; MAX_SITE_PROFILES + 1 rejected.
	const maxProfiles = Array.from({ length: MAX_SITE_PROFILES }, (_, i) =>
		makeProfile({ profileId: `site-${i}`, targetRepo: `horace/repo-${i}` }),
	);
	assert.equal(
		parsePluginDataEnvelope({ schemaVersion: 4, profiles: maxProfiles, activeProfileId: 'site-0' }).kind,
		'v4',
	);
	assert.equal(
		parsePluginDataEnvelope({
			schemaVersion: 4,
			profiles: [...maxProfiles, makeProfile({ profileId: 'site-overflow', targetRepo: 'horace/overflow' })],
			activeProfileId: 'site-0',
		}).kind,
		'corrupted',
	);

	// Unsafe keys rejected.
	assert.equal(
		parsePluginDataEnvelope(JSON.parse('{"schemaVersion":4,"profiles":[],"activeProfileId":null,"__proto__":{"polluted":true}}')).kind,
		'corrupted',
	);

	// Future schemaVersion: 5 sets unsupportedFutureVersion: true.
	const future = parsePluginDataEnvelope({ schemaVersion: 5, profiles: [], activeProfileId: null });
	assert.equal(future.kind, 'corrupted');
	if (future.kind === 'corrupted') {
		assert.equal(future.unsupportedFutureVersion, true);
		assert.match(future.error, /Upgrade/i);
	}

	// Disk fallback: literal null -> corrupted; oversized -> corrupted.
	const literalNull = await resolvePluginDataFromDisk(
		{ exists: async () => true, read: async () => 'null' },
		'cfg/plugins/baukasten-press/data.json',
	);
	assert.equal(literalNull?.kind, 'corrupted');

	const oversized = await resolvePluginDataFromDisk(
		{ exists: async () => true, read: async () => 'x'.repeat(MAX_PLUGIN_DATA_BYTES + 1) },
		'cfg/plugins/baukasten-press/data.json',
	);
	assert.equal(oversized?.kind, 'corrupted');
	if (oversized?.kind === 'corrupted') {
		assert.equal(oversized.rawData, '[oversized]');
	}
});

// 3. Lazy v3->v4 migration & crash-safe PAT isolation
test('M3-3: lazy v3->v4 zero-write-on-read, crash-safe legacy PAT migration, v4 zero fallback, and clearPat scrubbing', async () => {
	const legacyProfile = makeProfile({ profileId: 'Legacy.Site', targetRepo: 'horace/legacy-site' });
	const legacyArchive = { schemaVersion: 1, queue: [{ sourcePath: 'Notes/Old.md' }] };
	const store = new MemoryStore({
		schemaVersion: 3,
		activeProfile: legacyProfile,
		legacyQueueArchive: legacyArchive,
	});
	const secrets = new MemorySecretVault();
	secrets.raw.set(GITHUB_PAT_SECRET_ID, PAT_LEGACY);

	const service = new SiteProfileService(store, secrets);

	// Read-only calls perform zero writes while still resolving legacy PAT for the single v3 active profile.
	assert.equal((await service.loadState()).kind, 'v3');
	assert.deepEqual(await service.listProfiles(), [legacyProfile]);
	assert.equal((await service.getActiveProfile())?.profileId, 'Legacy.Site');
	assert.equal(await service.getPatPresence('Legacy.Site'), true);
	assert.equal(await service.resolveRuntimeGitHubPat('Legacy.Site'), PAT_LEGACY);
	assert.equal(await service.resolveRuntimeGitHubPat('other-site'), null);
	assert.equal(store.saveCount, 0);
	assert.equal(secrets.raw.get(GITHUB_PAT_SECRET_ID), PAT_LEGACY);

	// Abort migration cleanly if read-back verify fails (legacy secret remains intact, store stays v3).
	secrets.failReadBackFor = 'Legacy.Site';
	await assert.rejects(() => service.upgradeV3ToV4(), /Read-back verification failed/);
	assert.equal(store.saveCount, 0);
	assert.equal(secrets.raw.get(GITHUB_PAT_SECRET_ID), PAT_LEGACY);
	secrets.failReadBackFor = null;
	secrets.raw.delete(githubPatSecretIdForProfile('Legacy.Site'));

	// Happy-path upgrade copies PAT to scoped key, scrubs legacy slot, upgrades to v4, preserves archive verbatim.
	const upgraded = await service.upgradeV3ToV4();
	assert.equal(upgraded.envelope.schemaVersion, 4);
	assert.equal(upgraded.envelope.activeProfileId, 'Legacy.Site');
	assert.deepEqual(upgraded.envelope.legacyQueueArchive, legacyArchive);
	assert.equal(secrets.raw.get(githubPatSecretIdForProfile('Legacy.Site')), PAT_LEGACY);
	assert.equal(secrets.raw.get(GITHUB_PAT_SECRET_ID), '');

	// Once in v4, manually repopulating legacy slot MUST NEVER be read as fallback.
	secrets.raw.set(githubPatSecretIdForProfile('Legacy.Site'), '');
	secrets.raw.set(GITHUB_PAT_SECRET_ID, PAT_LEGACY);
	const readsBefore = secrets.legacyReads;
	assert.equal(await service.resolveRuntimeGitHubPat('Legacy.Site'), null);
	assert.equal(await service.getPatPresence('Legacy.Site'), false);
	assert.equal(secrets.legacyReads, readsBefore);

	// Distinct pre-populated scoped token is preserved with warning.
	const distinctStore = new MemoryStore({ schemaVersion: 3, activeProfile: legacyProfile });
	const distinctSecrets = new MemorySecretVault();
	distinctSecrets.raw.set(GITHUB_PAT_SECRET_ID, PAT_LEGACY);
	distinctSecrets.raw.set(githubPatSecretIdForProfile('Legacy.Site'), PAT_A);
	const distinctRes = await new SiteProfileService(distinctStore, distinctSecrets).upgradeV3ToV4();
	assert.ok(distinctRes.migrationWarning);
	assert.equal(distinctSecrets.raw.get(githubPatSecretIdForProfile('Legacy.Site')), PAT_A);
	assert.equal(distinctSecrets.raw.get(GITHUB_PAT_SECRET_ID), '');

	// Malformed legacy PAT is never copied into scoped slot.
	const badLegacyStore = new MemoryStore({ schemaVersion: 3, activeProfile: legacyProfile });
	const badLegacySecrets = new MemorySecretVault();
	badLegacySecrets.raw.set(GITHUB_PAT_SECRET_ID, 'Bearer invalid\npat');
	const badLegacyRes = await new SiteProfileService(badLegacyStore, badLegacySecrets).upgradeV3ToV4();
	assert.ok(badLegacyRes.migrationWarning);
	assert.equal(badLegacySecrets.raw.get(githubPatSecretIdForProfile('Legacy.Site')), undefined);

	// Identical pre-populated scoped token succeeds cleanly and scrubs legacy slot.
	const sameStore = new MemoryStore({ schemaVersion: 3, activeProfile: legacyProfile });
	const sameSecrets = new MemorySecretVault();
	sameSecrets.raw.set(GITHUB_PAT_SECRET_ID, PAT_LEGACY);
	sameSecrets.raw.set(githubPatSecretIdForProfile('Legacy.Site'), PAT_LEGACY);
	const sameRes = await new SiteProfileService(sameStore, sameSecrets).upgradeV3ToV4();
	assert.equal(sameRes.migrationWarning, undefined);
	assert.equal(sameSecrets.raw.get(GITHUB_PAT_SECRET_ID), '');

	// v3 activeProfile: null upgrades cleanly to empty v4.
	const nullV3Store = new MemoryStore({ schemaVersion: 3, activeProfile: null });
	const nullV3Res = await new SiteProfileService(nullV3Store, new MemorySecretVault()).upgradeV3ToV4();
	assert.deepEqual(nullV3Res.envelope, { schemaVersion: 4, profiles: [], activeProfileId: null });

	// clearPat on unmigrated v3 scrubs legacy slot so PAT cannot resurrect.
	const clearV3Store = new MemoryStore({ schemaVersion: 3, activeProfile: legacyProfile });
	const clearV3Secrets = new MemorySecretVault();
	clearV3Secrets.raw.set(GITHUB_PAT_SECRET_ID, PAT_LEGACY);
	const clearV3Service = new SiteProfileService(clearV3Store, clearV3Secrets);
	await clearV3Service.clearPat('Legacy.Site');
	assert.equal(clearV3Secrets.raw.get(GITHUB_PAT_SECRET_ID), '');
	assert.equal(await clearV3Service.resolveRuntimeGitHubPat('Legacy.Site'), null);
});

// 4. SiteProfileService CRUD & writeQueue concurrency
test('M3-4: SiteProfileService CRUD enforces overlap, tombstones, orphan scrub, open-PR/pending guards, delete semantics, and serialized concurrency', async () => {
	const store = new MemoryStore(null);
	const secrets = new MemorySecretVault();
	const indexStorage = new MemoryIndexStorage();
	const indexService = new PublicationIndexService(indexStorage, { clock: makeClock() });
	const service = new SiteProfileService(store, secrets);

	const p1 = makeProfile({ profileId: 'site-a', targetRepo: 'horace/repo-a', targetBranch: 'main' });
	const p2 = makeProfile({ profileId: 'site-b', targetRepo: 'horace/repo-b', targetBranch: 'main' });

	// Orphan secret present before creating site-a is scrubbed.
	secrets.raw.set(githubPatSecretIdForProfile('site-a'), PAT_A);

	// Concurrent createProfile calls serialize cleanly via writeQueue without losing either profile.
	await Promise.all([
		service.createProfile(p1, { indexService }),
		service.createProfile(p2, { indexService }),
	]);
	assert.equal((await service.listProfiles()).length, 2);
	assert.equal(secrets.raw.get(githubPatSecretIdForProfile('site-a')), '');

	// Reject exact destination triple overlap (case-insensitive repo) and invalid new ID.
	await assert.rejects(
		() => service.createProfile(makeProfile({ profileId: 'site-dup', targetRepo: 'HORACE/REPO-A', targetBranch: 'main' }), { indexService }),
		/already used by profile "site-a"/,
	);
	await assert.rejects(
		() => service.createProfile(makeProfile({ profileId: 'x-invalid', targetRepo: 'horace/repo-x' }), { indexService }),
		/1-44 lowercase/,
	);

	// Tombstone check prevents reusing profileId with index history.
	await indexService.upsertRecord(makeRecord({ profileId: 'tombstone-id', targetRepo: 'horace/old' }));
	await assert.rejects(
		() => service.createProfile(makeProfile({ profileId: 'tombstone-id', targetRepo: 'horace/new' }), { indexService }),
		/historical records/,
	);

	// Saving a PAT for a nonexistent profile ID fails closed without writing an orphan secret.
	const missingPatRes = await service.savePat('nonexistent-id', PAT_A);
	assert.equal(missingPatRes.ok, false);
	assert.equal(secrets.raw.get(githubPatSecretIdForProfile('nonexistent-id')), undefined);

	// Duplicate rejects identical destination triple, succeeds with override, and does NOT copy PAT.
	await service.savePat('site-a', PAT_A);
	await assert.rejects(
		() => service.duplicateProfile('site-a', 'site-a-copy', undefined, { indexService }),
		/already used/,
	);
	await service.duplicateProfile(
		'site-a',
		'site-a-copy',
		{ targetBranch: 'staging' },
		{ indexService },
	);
	assert.equal(await service.getPatPresence('site-a-copy'), false);

	// Update blocks targetRepo / targetBranch change when open PR or pending publish exists.
	await indexService.upsertRecord(makeRecord({
		profileId: 'site-a',
		targetRepo: 'horace/repo-a',
		targetBranch: 'main',
		lastPrNumber: 12,
		prBranch: 'baukasten/post',
		prHeadSha: COMMIT_A,
	}));
	await assert.rejects(
		() => service.updateProfile(makeProfile({ profileId: 'site-a', targetRepo: 'horace/repo-a2' }), { indexService }),
		/open pull request/,
	);
	await indexService.upsertRecord(makeRecord({
		profileId: 'site-b',
		targetRepo: 'horace/repo-b',
		targetBranch: 'main',
		pendingPublish: makePending({ targetRepo: 'horace/repo-b' }),
	}));
	await assert.rejects(
		() => service.updateProfile(makeProfile({ profileId: 'site-b', targetBranch: 'develop' }), { indexService }),
		/pending publish/,
	);

	// Delete blocks on pending publish or corrupted index.
	await assert.rejects(() => service.deleteProfile('site-b', { indexService }), /pending publish/);
	indexStorage.primary = '{broken';
	indexStorage.backup = '{broken';
	await assert.rejects(() => service.deleteProfile('site-a-copy', { indexService }), IndexCorruptedError);
	indexStorage.primary = null;
	indexStorage.backup = null;

	// Delete aborts if secret scrub fails; succeeds once scrub succeeds, sets activeProfileId=null when active deleted, preserves index.
	await indexService.upsertRecord(makeRecord({ profileId: 'site-a', targetRepo: 'horace/repo-a' }));
	await service.setActiveProfile('site-a');
	secrets.failClearFor = 'site-a';
	await assert.rejects(() => service.deleteProfile('site-a', { indexService }), /Secret scrub failed/);
	assert.equal((await service.getActiveProfile())?.profileId, 'site-a');
	secrets.failClearFor = null;

	const deleted = await service.deleteProfile('site-a', { indexService });
	assert.equal(deleted.deletedProfileId, 'site-a');
	assert.equal(deleted.nextActiveProfileId, null);
	assert.equal(await service.getActiveProfile(), null);
	assert.equal(secrets.raw.get(githubPatSecretIdForProfile('site-a')), '');
	assert.ok(await indexService.getRecord(asPosixRelativePath('Notes/Post.md'), 'site-a'));

	// Delete succeeds when SecretStorage is unavailable (pre-1.11.4).
	secrets.available = false;
	const deletedNoStorage = await service.deleteProfile('site-a-copy', { indexService });
	assert.equal(deletedNoStorage.deletedProfileId, 'site-a-copy');
});

// 5. Cross-profile publication isolation
test('M3-5: cross-profile isolation guards slug map, live evidence, pendingPublish, manualRelink, drift checks, confirmation, and observations', async () => {
	const pA = makeProfile({ profileId: 'site-a', targetRepo: 'horace/site-one', targetBranch: 'main', contentDir: asPosixRelativePath('src/content/blog') });
	const pB = makeProfile({ profileId: 'site-b', targetRepo: 'horace/site-two', targetBranch: 'main', contentDir: asPosixRelativePath('src/content/notes') });

	const indexStorage = new MemoryIndexStorage();
	const indexService = new PublicationIndexService(indexStorage, { clock: makeClock() });
	const notePath = asPosixRelativePath('Notes/Post.md');

	// Slug map requires profileId, targetRepo, targetBranch, contentDir prefix, AND lastMergedBlobSha !== null.
	await indexService.upsertRecord(makeRecord({
		localPath: notePath,
		profileId: 'site-a',
		targetRepo: 'horace/site-one',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/merged.md'),
		lastMergedBlobSha: BLOB_A,
	}));
	await indexService.upsertRecord(makeRecord({
		localPath: asPosixRelativePath('Notes/UnmergedPr.md'),
		profileId: 'site-a',
		targetRepo: 'horace/site-one',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/unmerged.md'),
		lastMergedBlobSha: null,
		lastCommitSha: COMMIT_A,
		lastPrNumber: 5,
		prBranch: 'baukasten/unmerged',
		prHeadSha: COMMIT_A,
	}));
	await indexService.upsertRecord(makeRecord({
		localPath: asPosixRelativePath('Notes/WrongBranch.md'),
		profileId: 'site-a',
		targetRepo: 'horace/site-one',
		targetBranch: 'staging',
		remotePath: asPosixRelativePath('src/content/blog/staging.md'),
		lastMergedBlobSha: BLOB_A,
	}));
	await indexService.upsertRecord(makeRecord({
		localPath: asPosixRelativePath('Notes/WrongDir.md'),
		profileId: 'site-a',
		targetRepo: 'horace/site-one',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('other/dir/post.md'),
		lastMergedBlobSha: BLOB_A,
	}));
	const slugMapA = await indexService.buildPublishedSlugMap(pA);
	assert.equal(slugMapA.size > 0, true);
	assert.equal(slugMapA.has('Notes/Post'), true);
	assert.equal(slugMapA.has('Notes/UnmergedPr'), false);
	assert.equal(slugMapA.has('Notes/WrongBranch'), false);
	assert.equal(slugMapA.has('Notes/WrongDir'), false);
	assert.equal((await indexService.buildPublishedSlugMap(pB)).size, 0);

	// isVerifiedLiveFresh & toVerifiedLiveEvidence enforce record.profileId === profile.profileId.
	const pAdv = makeProfile({
		profileId: 'site-a',
		targetRepo: 'horace/site-one',
		deploymentVerification: {
			enabled: true,
			provider: 'github-pages',
			siteOriginUrl: 'https://horace.github.io',
			githubEnvironment: 'github-pages',
			beaconRelativePath: '__baukasten/release.json',
		},
	});
	const pBdv = makeProfile({ ...pAdv, profileId: 'site-b' });
	const recA = makeRecord({ profileId: 'site-a', lastCommitSha: COMMIT_A });
	const liveResult = {
		status: 'verified-live' as const,
		reasonCode: 'VERIFIED' as const,
		targetRepo: 'horace/site-one',
		expectedCommitSha: COMMIT_A,
		observedCommitSha: COMMIT_A,
		environment: 'github-pages',
		environmentUrl: 'https://horace.github.io/',
		beaconUrl: 'https://horace.github.io/__baukasten/release.json',
		beaconSchemaVersion: 1 as const,
		treeShaVerified: false,
		verifiedAt: T0,
	};
	const evidence = toVerifiedLiveEvidence(liveResult, recA, pAdv);
	assert.ok(evidence);
	assert.equal(toVerifiedLiveEvidence(liveResult, recA, pBdv), null);
	assert.equal(isVerifiedLiveFresh(evidence, recA, pAdv), true);
	assert.equal(isVerifiedLiveFresh(evidence, recA, pBdv), false);

	// setPendingPublish intentId guard & manualRelink pending guard.
	await indexService.setPendingPublish(notePath, 'site-a', recA, makePending({ intentId: 'intent-x' }));
	await assert.rejects(
		() => indexService.setPendingPublish(notePath, 'site-a', recA, makePending({ intentId: 'intent-y' })),
		/unresolved pending publish intent/,
	);
	await indexService.setPendingPublish(notePath, 'site-a', recA, makePending({ intentId: 'intent-x', prBranch: 'baukasten/post' }));
	await assert.rejects(
		() => indexService.manualRelink({ localPath: notePath, remotePath: asPosixRelativePath('src/content/blog/other.md'), profile: pA }),
		/unresolved/,
	);
	await indexService.clearPendingPublish(notePath, 'site-a');

	// ConfirmationSessionRegistry.consume requires valid matching profileId.
	const registry = new ConfirmationSessionRegistry(() => T0);
	const dest = {
		owner: 'horace',
		repo: 'site-one',
		targetBranch: 'main',
		publishMode: 'direct' as const,
		contentDir: asPosixRelativePath('src/content/blog'),
		assetsDir: asPosixRelativePath('src/assets/blog'),
	};
	const pin = { repoPath: asPosixRelativePath('src/content/blog/post.md'), contentSha256: SNAP_A, gitBlobSha1: BLOB_A };
	const session = registry.issue({
		profileId: 'site-a',
		destination: dest,
		snapshotHash: SNAP_A,
		artifactPins: [pin],
		issuedAt: T0,
		expiresAt: T1,
	});
	const wrongProf = registry.consume(session.sessionId, {
		profileId: 'site-b',
		destination: dest,
		snapshotHash: SNAP_A,
		artifactPins: [pin],
	});
	assert.equal(wrongProf.ok, false);
	if (!wrongProf.ok) assert.equal(wrongProf.code, 'destination_mismatch');

	// Coordinator: prepareCurrentNote destination mismatch, switchProfile isolation, pre/post-PAT drift checks, ObservationPin.
	const vault = new MemoryVault();
	const noteText = '---\ntitle: Post\npubDate: \'2026-12-25\'\n---\n\nBody.\n';
	vault.notes.set(notePath, noteText);
	const store = new MemoryStore({ schemaVersion: 4, profiles: [pA, pB], activeProfileId: 'site-a' });
	const secrets = new MemorySecretVault();
	await secrets.setGitHubPat('site-a', PAT_A);
	await secrets.setGitHubPat('site-b', PAT_B);
	const profileService = new SiteProfileService(store, secrets);

	let resolveCheckStarted!: () => void;
	const checkStarted = new Promise<void>((resolve) => {
		resolveCheckStarted = resolve;
	});
	let resolveLateCheck!: (resp: HttpResponseData) => void;
	const transport: HttpTransportPort = {
		request: async (req: HttpRequestOptions) => {
			if (req.url.includes('/check-runs')) {
				resolveCheckStarted();
				return new Promise<HttpResponseData>((resolve) => {
					resolveLateCheck = resolve;
				});
			}
			if (req.url.includes('/statuses')) {
				return makeJsonResp(200, { state: 'success', statuses: [] });
			}
			if (req.url.endsWith('/git/ref/heads/main')) {
				return makeJsonResp(200, { object: { sha: COMMIT_A } });
			}
			if (req.url.endsWith(`/git/commits/${COMMIT_A}`)) {
				return makeJsonResp(200, { sha: COMMIT_A, tree: { sha: TREE_A } });
			}
			if (req.url.includes('/contents/')) {
				return makeJsonResp(200, {
					type: 'file',
					path: 'src/content/blog/post.md',
					sha: await gitBlobSha1Text(noteText),
					content: bytesToBase64(new TextEncoder().encode(noteText)),
				});
			}
			if (req.url.includes('/git/trees/')) {
				return makeJsonResp(200, { tree: [] });
			}
			throw new Error(`Unexpected request: ${req.method} ${req.url}`);
		},
	};
	const clock = makeClock();
	const gitProvider = new GitHubProvider(transport, clock, registry);
	const coordinator = new PublishWorkflowCoordinator({
		vault,
		siteProfileService: profileService,
		indexService,
		contentPipeline: new ContentPipeline(vault, yamlCodec, clock),
		mediaPipeline: new MediaPipeline(passthroughRotator),
		gitProvider,
		gitObserver: gitProvider,
		secretStore: secrets,
		confirmationRegistry: registry,
		clock,
	});

	// Destination mismatch blocks prepareCurrentNote.
	await indexService.upsertRecord(makeRecord({
		localPath: notePath,
		profileId: 'site-a',
		targetRepo: 'horace/wrong-repo',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/merged.md'),
	}));
	const mismatchState = await coordinator.prepareCurrentNote(notePath);
	assert.equal(mismatchState.kind, 'preflight-blocked');
	if (mismatchState.kind === 'preflight-blocked') {
		assert.equal(mismatchState.diagnostics.some((d) => d.code === 'DESTINATION_MISMATCH'), true);
	}

	// Restore matching record, confirm observation pin drops stale response across switchProfile, and clearObservationsForProfile works.
	await indexService.upsertRecord(makeRecord({
		localPath: notePath,
		profileId: 'site-a',
		targetRepo: 'horace/site-one',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/merged.md'),
		lastCommitSha: COMMIT_B,
	}));
	await coordinator.selectNote(notePath, { forceRefresh: true });
	const ciPromise = coordinator.observeActionsStatus();
	await checkStarted;
	await coordinator.switchProfile('site-b');
	resolveLateCheck(makeJsonResp(200, { total_count: 1, check_runs: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success' }] }));
	const dropped = await ciPromise;
	assert.equal(dropped.ci.result, undefined);
	assert.equal(coordinator.getState().context.profile?.profileId, 'site-b');

	coordinator.clearObservationsForProfile('site-a');
	await coordinator.switchProfile('site-a');
	assert.equal(coordinator.getDeploymentObservation().ci.result, undefined);

	// Pre-PAT and post-PAT drift in executeConfirmedPublish abort into stale without calling GitHub writes or leaking PAT.
	await indexService.upsertRecord(makeRecord({
		localPath: notePath,
		profileId: 'site-a',
		targetRepo: 'horace/site-one',
		targetBranch: 'main',
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		lastMergedBlobSha: BLOB_A,
		lastSubmittedBlobSha: BLOB_A,
	}));
	const preDriftReady = await coordinator.prepareCurrentNote(notePath);
	assert.equal(preDriftReady.kind, 'review-ready');
	if (preDriftReady.kind === 'review-ready') {
		coordinator.setConflictOverwriteAcknowledged(true);
	}
	const conf1 = await coordinator.requestConfirmation();
	assert.equal(conf1.profileId, 'site-a');
	assert.equal(conf1.targetRepo, 'horace/site-one');
	assert.equal(conf1.publishMode, 'direct');

	// Drift active profile right before executeConfirmedPublish (pre-PAT check).
	await profileService.setActiveProfile('site-b');
	const prePatStale = await coordinator.executeConfirmedPublish(conf1.session.sessionId);
	assert.equal(prePatStale.kind, 'stale');
	assert.equal(JSON.stringify(prePatStale).includes(PAT_A), false);
	assert.equal(JSON.stringify(prePatStale).includes(PAT_B), false);

	// Post-PAT drift check via spied getActiveProfile.
	await profileService.setActiveProfile('site-a');
	await coordinator.prepareCurrentNote(notePath);
	coordinator.setConflictOverwriteAcknowledged(true);
	const conf2 = await coordinator.requestConfirmation();
	const origGetActive = profileService.getActiveProfile.bind(profileService);
	let activeChecks = 0;
	profileService.getActiveProfile = async () => {
		activeChecks += 1;
		return activeChecks === 1 ? pA : pB;
	};
	try {
		const postPatStale = await coordinator.executeConfirmedPublish(conf2.session.sessionId);
		assert.equal(postPatStale.kind, 'stale');
	} finally {
		profileService.getActiveProfile = origGetActive;
	}

	// Concurrent requestConfirmation() + switchProfile('site-b') serialize cleanly with zero cross-profile confirming state.
	await coordinator.prepareCurrentNote(notePath);
	coordinator.setConflictOverwriteAcknowledged(true);
	const [reqFirst, switchSecond] = await Promise.allSettled([
		coordinator.requestConfirmation(),
		coordinator.switchProfile('site-b'),
	]);
	assert.equal(reqFirst.status, 'fulfilled');
	assert.equal(switchSecond.status, 'fulfilled');
	assert.equal(coordinator.getState().kind, 'confirming');
	assert.equal(coordinator.getState().context.profile?.profileId, 'site-a');
	coordinator.cancelConfirmation();

	const [switchFirst, reqSecond] = await Promise.allSettled([
		coordinator.switchProfile('site-b'),
		coordinator.requestConfirmation(),
	]);
	assert.equal(switchFirst.status, 'fulfilled');
	assert.equal(reqSecond.status, 'rejected');
	assert.equal(coordinator.getState().kind, 'idle');
	assert.equal(coordinator.getState().context.profile?.profileId, 'site-b');

	// selectNote(otherPath) while confirming revokes the active confirmation session.
	await coordinator.switchProfile('site-a');
	await coordinator.prepareCurrentNote(notePath);
	coordinator.setConflictOverwriteAcknowledged(true);
	const conf3 = await coordinator.requestConfirmation();
	const otherNotePath = asPosixRelativePath('Notes/Other.md');
	vault.notes.set(otherNotePath, '---\ntitle: Other\n---\n\nOther body.\n');
	const switchedNoteState = await coordinator.selectNote(otherNotePath);
	assert.equal(switchedNoteState.kind, 'idle');
	const replayAfterSelectNote = registry.consume(conf3.session.sessionId, {
		profileId: conf3.profileId,
		destination: conf3.session.destination,
		snapshotHash: conf3.snapshotHash,
		artifactPins: conf3.session.artifactPins,
	});
	assert.equal(replayAfterSelectNote.ok, false);
	if (!replayAfterSelectNote.ok) {
		assert.equal(replayAfterSelectNote.code, 'already_consumed');
	}
});

// 6. Structural UI & CSS checks
test('M3-6: UI, modal, adapter, entry point, and CSS structural invariants hold for multi-site profiles', () => {
	const root = process.cwd();
	const modalsSource = readFileSync(path.join(root, 'src', 'ui', 'modals.ts'), 'utf8');
	const workspaceSource = readFileSync(path.join(root, 'src', 'ui', 'workspace-view.ts'), 'utf8');
	const settingsSource = readFileSync(path.join(root, 'src', 'ui', 'settings-tab.ts'), 'utf8');
	const storeSource = readFileSync(path.join(root, 'src', 'adapters', 'obsidian', 'plugin-data-store.ts'), 'utf8');
	const mainSource = readFileSync(path.join(root, 'src', 'main.ts'), 'utf8');
	const stylesText = readFileSync(path.join(root, 'styles.css'), 'utf8');

	assert.ok(modalsSource.includes("appendKvPair(kvList, 'Profile', this.summary.profileId)"));
	assert.ok(modalsSource.includes("appendKvPair(kvList, 'Profile', this.profileId)"));
	assert.ok(modalsSource.includes('export class DuplicateProfileModal'));
	assert.ok(modalsSource.includes('export class DeleteProfileConfirmModal'));

	assert.ok(workspaceSource.includes('bp-profile-switcher-select'));
	assert.ok(workspaceSource.includes('bp-workspace-profile-select-'));
	assert.ok(workspaceSource.includes('activeWorkflowModal'));
	assert.ok(workspaceSource.includes("createEl('select'"));

	assert.ok(settingsSource.includes('Upgrade settings to v4'));
	assert.ok(settingsSource.includes('Duplicate profile'));
	assert.ok(settingsSource.includes('Delete profile'));
	assert.ok(settingsSource.includes('spellcheck = false'));
	assert.ok(settingsSource.includes('Confirm using this profile'));
	assert.ok(settingsSource.includes('getWorkflowLockReason'));

	assert.ok(storeSource.includes("requireApiVersion('1.11.4')"));
	assert.ok(storeSource.includes('migrateLegacyV3PatToProfile'));
	assert.ok(storeSource.includes('scrubOrphanSecretIfPresent'));

	assert.ok(mainSource.includes('isWriteOperationInFlight'));
	assert.ok(mainSource.includes('clearObservationsForProfile'));
	assert.ok(stylesText.includes('.baukasten-press .bp-profile-switcher'));
	assert.ok(stylesText.includes('.baukasten-press .bp-settings-danger-row'));
	assert.ok(stylesText.includes('.baukasten-press .bp-select:disabled'));

	for (const [label, src] of [
		['modals.ts', modalsSource],
		['workspace-view.ts', workspaceSource],
		['settings-tab.ts', settingsSource],
		['plugin-data-store.ts', storeSource],
		['main.ts', mainSource],
	] as const) {
		assert.equal(/\.style\.|innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), false, label);
		assert.equal(/['"]node:/.test(src), false, label);
		assert.equal(/Object\.assign|globalThis/.test(src), false, label);
		assert.equal(/publication-queue|durable-ledger|processing-orchestrator|publication-state-machine|domain\/publication/.test(src), false, label);
	}

	assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stylesText), false);
	assert.equal(stylesText.includes('prefers-color-scheme'), false);
	assert.equal(/(?:^|[^a-zA-Z0-9_.-])(:root|body|\.theme-dark|\.theme-light)\b/.test(stylesText), false);

	const indexEntry = indexRecordKey(asPosixRelativePath('Notes/Post.md'), 'site-a');
	assert.equal(indexEntry, 'Notes/Post.md::site-a');
});
