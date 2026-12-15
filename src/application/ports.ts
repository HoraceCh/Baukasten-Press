import type {
	GitHubPublishPayload,
	ManualReconcileOutcome,
	PublishExecutionResult,
	RemoteSyncStatus,
	RepositoryAccessCheckResult,
} from '../contracts/git-provider';
import type {
	PendingPublishIntentV1,
	PublicationIndexFileV1,
	PublicationIndexRecordV1,
} from '../contracts/publication-index';
import type {
	AstroSiteProfileV1,
	PluginDataLoadResult,
	PluginSettingsEnvelopeV3,
} from '../contracts/site-profile';
import type { IsoUtcTimestamp, PosixRelativePath } from '../domain/v422-types';

export interface VaultSourcePort {
	getConfigDir(): string;
	findUnsavedViews(sourcePath: PosixRelativePath): Promise<readonly string[]> | readonly string[];
	readNote(sourcePath: PosixRelativePath): Promise<string | null>;
	readAssetBytes(vaultPath: PosixRelativePath): Promise<Uint8Array | null>;
	exists(vaultPath: PosixRelativePath): Promise<boolean>;
	resolveLinkTarget(linkPath: string, fromSourcePath: PosixRelativePath): PosixRelativePath | null;
}

export interface YamlCodecPort {
	parse(yamlText: string): unknown;
	stringify(value: unknown): string;
}

export interface ImageRotatorPort {
	rotateUpright(
		bytes: Uint8Array,
		mimeType: 'image/jpeg' | 'image/png',
	): Promise<Uint8Array>;
}

export interface SiteProfileStorePort {
	loadEnvelope(): Promise<PluginDataLoadResult>;
	saveEnvelope(envelope: PluginSettingsEnvelopeV3): Promise<void>;
}

export interface SecretCredentialPort {
	getGitHubPat(): Promise<string | null>;
	setGitHubPat(token: string): Promise<void>;
	clearGitHubPat(): Promise<void>;
}

export interface LocalPublicationIndexPort {
	load(): Promise<PublicationIndexFileV1>;
	getRecord(localPath: PosixRelativePath, profileId: string): Promise<PublicationIndexRecordV1 | null>;
	upsertRecord(record: PublicationIndexRecordV1): Promise<void>;
	setPendingPublish(
		localPath: PosixRelativePath,
		profileId: string,
		baseline: PublicationIndexRecordV1,
		pending: PendingPublishIntentV1,
	): Promise<PublicationIndexRecordV1>;
	clearPendingPublish(localPath: PosixRelativePath, profileId: string): Promise<PublicationIndexRecordV1 | null>;
}

export interface HttpRequestOptions {
	readonly url: string;
	readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	readonly headers?: Readonly<Record<string, string>>;
	readonly body?: string | Uint8Array;
	readonly throwOnHttpError?: boolean;
}

export interface HttpResponseData {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly text: string;
	readonly json: unknown;
}

export interface HttpTransportPort {
	request(options: HttpRequestOptions): Promise<HttpResponseData>;
}

export interface GitProviderPort {
	checkAccess(profile: AstroSiteProfileV1, token: string): Promise<RepositoryAccessCheckResult>;
	checkRemoteSyncStatus(
		profile: AstroSiteProfileV1,
		token: string,
		remotePath: PosixRelativePath,
		existingRecord: PublicationIndexRecordV1 | null,
	): Promise<RemoteSyncStatus>;
	publish(payload: GitHubPublishPayload, token: string): Promise<PublishExecutionResult>;
	reconcilePending(
		profile: AstroSiteProfileV1,
		token: string,
		record: PublicationIndexRecordV1,
	): Promise<ManualReconcileOutcome>;
}

export interface ClockPort {
	nowIso(): IsoUtcTimestamp;
	nowMs(): number;
}
