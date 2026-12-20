import { deriveBranchSlug } from '../../domain/astro-paths';
import {
	asGitBlobSha1,
	asGitCommitSha1,
	base64ToBytes,
	bytesToBase64,
	isContentSha256,
	isGitBlobSha1,
	isGitCommitSha1,
	normalizeLfText,
	type GitBlobSha1,
	type GitCommitSha1,
	type PosixRelativePath,
} from '../../domain/v422-types';
import {
	ConfirmationSessionRegistry,
	hasForbiddenOAuthScopes,
	hasUnsafeKeysDeep,
	isPlainRecord,
	isSafeHttpsUrl,
	isValidGitBranchName,
	isValidGitHubRepoSlug,
	safeRepoTargetPath,
	sanitizeErrorSummary,
	validateGitHubPatInput,
	type PublishConfirmationArtifactPin,
} from '../../contracts/v422-security';
import {
	evaluateRemoteTreeMatch,
	type CommitVerificationResult,
	type GitHubPublishPayload,
	type GitProviderErrorCode,
	type ManualReconcileOutcome,
	type PublishExecutionResult,
	type RecoveredBaselineCleanup,
	type RemoteSyncStatus,
	type RemoteTreeAssetCollision,
	type RemoteTreeMatchResult,
	type RepositoryAccessCheckResult,
} from '../../contracts/git-provider';

export {
	evaluateRemoteTreeMatch,
	type RemoteTreeAssetCollision,
	type RemoteTreeMatchResult,
};
import type { PublicationIndexRecordV1 } from '../../contracts/publication-index';
import { parseAstroSiteProfileV1, type AstroSiteProfileV1 } from '../../contracts/site-profile';
import type {
	ClockPort,
	GitProviderPort,
	HttpRequestOptions,
	HttpResponseData,
	HttpTransportPort,
} from '../../application/ports';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const GITHUB_API_HOST = 'api.github.com';
const MAX_GET_RETRIES = 2;
const RETRYABLE_GET_STATUSES = new Set([502, 503, 504]);
const MAX_RECONCILE_PAGES = 3;
const RECONCILE_PER_PAGE = 30;
const RECONCILE_LOOKBACK_GRACE_MS = 10 * 60 * 1000;
const MAX_COMPARE_AHEAD_BY = 250;
const textDecoder = new TextDecoder();

export class GitHubProviderError extends Error {
	public readonly code: GitProviderErrorCode;
	public readonly httpStatus?: number;
	public readonly forbiddenScopes?: readonly string[];

	public constructor(
		code: GitProviderErrorCode,
		message: string,
		options?: { readonly httpStatus?: number; readonly forbiddenScopes?: readonly string[] },
	) {
		super(sanitizeErrorSummary(message));
		this.name = 'GitHubProviderError';
		this.code = code;
		if (options?.httpStatus !== undefined) {
			this.httpStatus = options.httpStatus;
		}
		if (options?.forbiddenScopes !== undefined) {
			this.forbiddenScopes = options.forbiddenScopes;
		}
	}
}

interface ParsedRepoSlug {
	readonly owner: string;
	readonly repo: string;
	readonly encodedOwner: string;
	readonly encodedRepo: string;
}

interface RemoteFileSnapshot {
	readonly blobSha: GitBlobSha1;
	readonly content: string;
}

function parseRepoSlug(targetRepo: string): ParsedRepoSlug {
	if (!isValidGitHubRepoSlug(targetRepo)) {
		throw new GitHubProviderError('validation-error', 'Target repository must be a valid owner/repo slug.');
	}
	const parts = targetRepo.split('/');
	const owner = parts[0] ?? '';
	const repo = parts[1] ?? '';
	return {
		owner,
		repo,
		encodedOwner: encodeURIComponent(owner),
		encodedRepo: encodeURIComponent(repo),
	};
}

function encodePathSegments(path: string): string {
	return path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

function getHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, headerName: string): string | undefined {
	const target = headerName.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target) {
			return value;
		}
	}
	return undefined;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}

function parseJsonBodySafely(response: HttpResponseData): unknown {
	if (response.json !== undefined && response.json !== null) {
		return response.json;
	}
	if (response.text.trim().length === 0) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(response.text);
		return parsed;
	} catch {
		return null;
	}
}

function extractApiMessage(body: unknown, fallback: string): string {
	if (isPlainRecord(body) && typeof body.message === 'string' && body.message.trim().length > 0) {
		return sanitizeErrorSummary(body.message);
	}
	return sanitizeErrorSummary(fallback);
}

function mapHttpErrorCode(status: number, headers: Readonly<Record<string, string>>, message: string): GitProviderErrorCode {
	if (status === 401) {
		return 'unauthorized';
	}
	if (status === 403) {
		const remaining = getHeaderCaseInsensitive(headers, 'x-ratelimit-remaining');
		if (remaining === '0' || /rate limit/i.test(message)) {
			return 'rate-limited';
		}
		return 'forbidden';
	}
	if (status === 404) {
		return 'not-found';
	}
	if (status === 422) {
		return 'validation-error';
	}
	return 'api-error';
}

function formatCommitMessageWithIntent(commitMessage: string, intentId: string): string {
	const trimmed = commitMessage.trimEnd();
	const base = trimmed.length > 0 ? trimmed : 'Publish note via Baukasten Press';
	return `${base}\n\nBaukasten-Publish-Id: ${intentId}`;
}

function buildConfirmationPins(payload: GitHubPublishPayload): PublishConfirmationArtifactPin[] {
	const pins: PublishConfirmationArtifactPin[] = [
		{
			repoPath: payload.remotePath,
			contentSha256: payload.markdownSha256,
			gitBlobSha1: payload.markdownBlobSha1,
		},
	];
	for (const asset of payload.assets) {
		pins.push({
			repoPath: asset.targetRepoPath,
			contentSha256: asset.outputSha256,
			gitBlobSha1: asset.gitBlobSha1,
		});
	}
	return pins;
}

function toProviderError(error: unknown): GitHubProviderError {
	if (error instanceof GitHubProviderError) {
		return error;
	}
	return new GitHubProviderError('network-error', sanitizeErrorSummary(error));
}

export class GitHubProvider implements GitProviderPort {
	public constructor(
		private readonly http: HttpTransportPort,
		private readonly clock: ClockPort,
		private readonly confirmationRegistry: ConfirmationSessionRegistry,
		private readonly userAgent = 'Baukasten-Press/0.1.0',
	) {}

	public async checkAccess(profile: AstroSiteProfileV1, token: string): Promise<RepositoryAccessCheckResult> {
		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return {
				ok: false,
				code: 'invalid-token',
				summary: validatedToken.error,
			};
		}
		const parsedProfile = parseAstroSiteProfileV1(profile);
		if (!parsedProfile.ok) {
			return {
				ok: false,
				code: 'validation-error',
				summary: parsedProfile.error,
			};
		}

		const slug = parseRepoSlug(parsedProfile.value.targetRepo);

		try {
			const repoResponse = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}`,
				validatedToken.token,
			);
			if (repoResponse.status >= 400) {
				const message = extractApiMessage(repoResponse.body, `GitHub API returned HTTP ${repoResponse.status}.`);
				return {
					ok: false,
					code: mapHttpErrorCode(repoResponse.status, repoResponse.headers, message),
					summary: message,
				};
			}
			if (!isPlainRecord(repoResponse.body) || typeof repoResponse.body.default_branch !== 'string') {
				return {
					ok: false,
					code: 'api-error',
					summary: 'GitHub repository response did not include expected metadata.',
				};
			}

			const canPush = isPlainRecord(repoResponse.body.permissions)
				? repoResponse.body.permissions.push === true
				: false;
			const oauthScopes = this.parseScopesHeader(repoResponse.headers);

			const refResponse = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/ref/heads/${encodePathSegments(parsedProfile.value.targetBranch)}`,
				validatedToken.token,
			);
			let targetBranchExists = false;
			if (refResponse.status === 200) {
				targetBranchExists = true;
			} else if (refResponse.status === 404 || refResponse.status === 409) {
				targetBranchExists = false;
			} else {
				const message = extractApiMessage(refResponse.body, `GitHub branch check failed with HTTP ${refResponse.status}.`);
				return {
					ok: false,
					code: mapHttpErrorCode(refResponse.status, refResponse.headers, message),
					summary: message,
				};
			}

			return {
				ok: true,
				owner: slug.owner,
				repo: slug.repo,
				defaultBranch: repoResponse.body.default_branch,
				targetBranchExists,
				canPush,
				oauthScopes,
				isFineGrainedToken: validatedToken.isFineGrained,
			};
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return {
				ok: false,
				code: providerError.code,
				summary: providerError.message,
				...(providerError.forbiddenScopes !== undefined ? { forbiddenScopes: providerError.forbiddenScopes } : {}),
			};
		}
	}

	public async checkRemoteSyncStatus(
		profile: AstroSiteProfileV1,
		token: string,
		remotePath: PosixRelativePath,
		existingRecord: PublicationIndexRecordV1 | null,
	): Promise<RemoteSyncStatus> {
		const validatedToken = this.requireValidToken(token);
		const validProfile = this.requireValidProfile(profile);
		if (!safeRepoTargetPath(remotePath)) {
			throw new GitHubProviderError('validation-error', 'Target remotePath is invalid or targets a protected directory.');
		}

		if (existingRecord?.pendingPublish !== undefined) {
			return {
				kind: 'reconciliation-required',
				pendingIntent: existingRecord.pendingPublish,
				reason: 'A previous publish attempt is pending reconciliation; reconcile before publishing again.',
				remoteHeadCommitSha: existingRecord.prHeadSha ?? existingRecord.lastCommitSha,
				remoteBlobSha: existingRecord.lastSubmittedBlobSha ?? existingRecord.lastMergedBlobSha,
				openPrNumber: existingRecord.lastPrNumber,
			};
		}

		try {
			const slug = parseRepoSlug(validProfile.targetRepo);
			const targetRef = await this.getBranchHeadSha(slug, validProfile.targetBranch, validatedToken);
			if (targetRef === null) {
				return {
					kind: 'empty-repository',
					targetBranch: validProfile.targetBranch,
				};
			}

			const targetTreeSha = await this.getCommitTreeSha(slug, targetRef, validatedToken);
			const targetRemoteFile = await this.getRemoteFileAtRef(slug, remotePath, targetRef, validatedToken);

			let recoveredBaseline: RecoveredBaselineCleanup | undefined;
			let effectiveLastMergedBlobSha: GitBlobSha1 | null = existingRecord?.lastMergedBlobSha ?? null;

			if (existingRecord !== null && existingRecord.lastPrNumber !== null) {
				const prState = await this.getPullRequest(slug, existingRecord.lastPrNumber, validatedToken);

				if (prState.merged) {
					const mergeCommitSha = prState.mergeCommitSha;
					if (mergeCommitSha === null) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastMergedBlobSha,
							conflictReason: 'MERGE_COMMIT_UNREACHABLE',
						};
					}

					const mergeFile = await this.tryGetRemoteFileAtRefStrict(slug, remotePath, mergeCommitSha, validatedToken);
					if (mergeFile === null) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastMergedBlobSha,
							conflictReason: 'MERGE_COMMIT_UNREACHABLE',
						};
					}

					const updatedRecord: PublicationIndexRecordV1 = {
						...existingRecord,
						lastMergedBlobSha: mergeFile.blobSha,
						lastSubmittedBlobSha: mergeFile.blobSha,
						lastCommitSha: mergeCommitSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: this.clock.nowIso(),
					};
					recoveredBaseline = {
						kind: 'pr-merged',
						prNumber: existingRecord.lastPrNumber,
						mergedCommitSha: mergeCommitSha,
						promotedMergedBlobSha: mergeFile.blobSha,
						updatedRecord,
					};
					effectiveLastMergedBlobSha = mergeFile.blobSha;

					if ((targetRemoteFile?.blobSha ?? null) !== mergeFile.blobSha) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: mergeFile.blobSha,
							conflictReason: 'POST_MERGE_EXTERNAL_MODIFICATION_DETECTED',
							recoveredBaseline,
						};
					}
				} else if (prState.state === 'closed') {
					const updatedRecord: PublicationIndexRecordV1 = {
						...existingRecord,
						lastSubmittedBlobSha: existingRecord.lastMergedBlobSha,
						lastPrNumber: null,
						prBranch: null,
						prHeadSha: null,
						updatedAt: this.clock.nowIso(),
					};
					recoveredBaseline = {
						kind: 'pr-closed',
						prNumber: existingRecord.lastPrNumber,
						updatedRecord,
					};
					effectiveLastMergedBlobSha = existingRecord.lastMergedBlobSha;
				} else if (prState.state === 'open') {
					const prBranch = existingRecord.prBranch ?? prState.headRef;
					if (!prBranch || !isValidGitBranchName(prBranch)) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
							conflictReason: 'PR_BRANCH_DELETED',
						};
					}

					// Synchronously query git ref heads rather than laggy /pulls/{number}/commits.
					const actualPrHeadSha = await this.getBranchHeadSha(slug, prBranch, validatedToken);
					if (actualPrHeadSha === null) {
						return {
							kind: 'conflict',
							baseCommitSha: targetRef,
							remoteBlobSha: targetRemoteFile?.blobSha ?? null,
							remoteContent: targetRemoteFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
							conflictReason: 'PR_BRANCH_DELETED',
						};
					}

					const prFile = await this.getRemoteFileAtRef(slug, remotePath, actualPrHeadSha, validatedToken);
					const prBlobDrifted = existingRecord.lastSubmittedBlobSha !== null
						&& (prFile?.blobSha ?? null) !== existingRecord.lastSubmittedBlobSha;
					const prHeadDrifted = existingRecord.prHeadSha !== null && actualPrHeadSha !== existingRecord.prHeadSha;

					if (prBlobDrifted || prHeadDrifted) {
						return {
							kind: 'conflict',
							baseCommitSha: actualPrHeadSha,
							remoteBlobSha: prFile?.blobSha ?? null,
							remoteContent: prFile?.content ?? null,
							expectedBaselineBlobSha: existingRecord.lastSubmittedBlobSha,
							conflictReason: 'PR_BRANCH_EXTERNAL_MODIFICATION',
						};
					}

					if (validProfile.publishMode === 'pr') {
						const prTreeSha = await this.getCommitTreeSha(slug, actualPrHeadSha, validatedToken);
						const remoteTreeBlobs = await this.getTreeBlobs(slug, prTreeSha, validatedToken);
						const targetAdvancementNotice = await this.hasTargetBranchAdvanced(
							slug,
							actualPrHeadSha,
							targetRef,
							prState.baseSha,
							validatedToken,
						);

						return {
							kind: 'ready-pr',
							baseCommitSha: actualPrHeadSha,
							baseTreeSha: prTreeSha,
							remoteBlobSha: prFile?.blobSha ?? null,
							remoteContent: prFile?.content ?? null,
							currentPrBlobSha: prFile?.blobSha ?? null,
							targetAdvancementNotice,
							remoteTreeBlobs,
							existingOpenPr: {
								prNumber: existingRecord.lastPrNumber,
								prBranch,
								prHeadSha: actualPrHeadSha,
							},
						};
					}
				}
			}

			if (effectiveLastMergedBlobSha === null && targetRemoteFile !== null) {
				return {
					kind: 'conflict',
					baseCommitSha: targetRef,
					remoteBlobSha: targetRemoteFile.blobSha,
					remoteContent: targetRemoteFile.content,
					expectedBaselineBlobSha: null,
					conflictReason: 'REMOTE_FILE_ALREADY_EXISTS',
					...(recoveredBaseline ? { recoveredBaseline } : {}),
				};
			}

			if (effectiveLastMergedBlobSha !== null && (targetRemoteFile?.blobSha ?? null) !== effectiveLastMergedBlobSha) {
				return {
					kind: 'conflict',
					baseCommitSha: targetRef,
					remoteBlobSha: targetRemoteFile?.blobSha ?? null,
					remoteContent: targetRemoteFile?.content ?? null,
					expectedBaselineBlobSha: effectiveLastMergedBlobSha,
					conflictReason: 'REMOTE_BASELINE_DRIFT',
					...(recoveredBaseline ? { recoveredBaseline } : {}),
				};
			}

			const remoteTreeBlobs = await this.getTreeBlobs(slug, targetTreeSha, validatedToken);

			if (validProfile.publishMode === 'pr') {
				return {
					kind: 'ready-pr',
					baseCommitSha: targetRef,
					baseTreeSha: targetTreeSha,
					remoteBlobSha: targetRemoteFile?.blobSha ?? null,
					remoteContent: targetRemoteFile?.content ?? null,
					remoteTreeBlobs,
					existingOpenPr: null,
					...(recoveredBaseline ? { recoveredBaseline } : {}),
				};
			}

			return {
				kind: 'ready-direct',
				baseCommitSha: targetRef,
				baseTreeSha: targetTreeSha,
				remoteBlobSha: targetRemoteFile?.blobSha ?? null,
				remoteContent: targetRemoteFile?.content ?? null,
				remoteTreeBlobs,
				...(recoveredBaseline ? { recoveredBaseline } : {}),
			};
		} catch (error: unknown) {
			throw toProviderError(error);
		}
	}

	public async publish(payload: GitHubPublishPayload, token: string): Promise<PublishExecutionResult> {
		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return {
				status: 'failed',
				code: 'invalid-token',
				summary: validatedToken.error,
				retryable: false,
			};
		}

		const parsedProfile = parseAstroSiteProfileV1(payload.profile);
		if (!parsedProfile.ok) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: parsedProfile.error,
				retryable: false,
			};
		}
		const profile = parsedProfile.value;

		if (!safeRepoTargetPath(payload.remotePath)) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Target remotePath is invalid or targets a protected path.',
				retryable: false,
			};
		}
		for (const asset of payload.assets) {
			if (!safeRepoTargetPath(asset.targetRepoPath)) {
				return {
					status: 'failed',
					code: 'validation-error',
					summary: `Asset path "${asset.targetRepoPath}" is invalid or targets a protected path.`,
					retryable: false,
				};
			}
		}
		if (
			!isContentSha256(payload.markdownSha256)
			|| !isGitBlobSha1(payload.markdownBlobSha1)
			|| !isContentSha256(payload.snapshotHash)
		) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Publish payload digests are invalid.',
				retryable: false,
			};
		}
		if (payload.baseCommitSha !== null && !isGitCommitSha1(payload.baseCommitSha)) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Publish payload baseCommitSha is invalid.',
				retryable: false,
			};
		}
		if (
			payload.existingPrBranch !== undefined
			&& payload.existingPrBranch !== null
			&& !isValidGitBranchName(payload.existingPrBranch)
		) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Publish payload existingPrBranch is invalid.',
				retryable: false,
			};
		}

		const slug = parseRepoSlug(profile.targetRepo);
		const consumed = this.confirmationRegistry.consume(payload.confirmationSessionId, {
			now: this.clock.nowIso(),
			profileId: profile.profileId,
			destination: {
				owner: slug.owner,
				repo: slug.repo,
				targetBranch: profile.targetBranch,
				publishMode: profile.publishMode,
				contentDir: profile.contentDir,
				assetsDir: profile.assetsDir,
			},
			snapshotHash: payload.snapshotHash,
			artifactPins: buildConfirmationPins(payload),
		});
		if (!consumed.ok) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: consumed.reason,
				retryable: false,
			};
		}

		if (profile.publishMode === 'pr' && payload.baseCommitSha === null) {
			return {
				status: 'failed',
				code: 'validation-error',
				summary: 'Cannot open a pull request on an empty repository before the target branch exists.',
				retryable: false,
			};
		}

		try {
			const existingOpenPrNumber = payload.existingPrNumber ?? null;
			const existingOpenPrBranch = payload.existingPrBranch ?? null;
			const isUpdatingOpenPr = profile.publishMode === 'pr'
				&& existingOpenPrNumber !== null
				&& existingOpenPrBranch !== null;

			let prBranch: string | null = null;
			if (profile.publishMode === 'pr') {
				if (isUpdatingOpenPr) {
					prBranch = existingOpenPrBranch;
				} else {
					prBranch = await this.chooseNonCollidingPrBranch(
						slug,
						payload.remotePath,
						payload.intentId,
						validatedToken.token,
					);
				}
			}

			let baseTreeSha: string | null = payload.baseTreeSha ?? null;
			if (baseTreeSha === null && payload.baseCommitSha !== null) {
				baseTreeSha = await this.getCommitTreeSha(slug, payload.baseCommitSha, validatedToken.token);
			}

			const noteContentBase64 = bytesToBase64(new TextEncoder().encode(payload.markdownContent));
			const createdNoteBlobSha = await this.createGitBlob(
				slug,
				noteContentBase64,
				payload.markdownBlobSha1,
				validatedToken.token,
			);

			const treeEntries: Array<{
				readonly path: string;
				readonly mode: '100644';
				readonly type: 'blob';
				readonly sha: GitBlobSha1;
			}> = [
				{
					path: payload.remotePath,
					mode: '100644',
					type: 'blob',
					sha: createdNoteBlobSha,
				},
			];

			for (const asset of payload.assets) {
				const assetBlobSha = await this.createGitBlob(
					slug,
					bytesToBase64(asset.outputBytes),
					asset.gitBlobSha1,
					validatedToken.token,
				);
				treeEntries.push({
					path: asset.targetRepoPath,
					mode: '100644',
					type: 'blob',
					sha: assetBlobSha,
				});
			}

			const createdTreeSha = await this.createGitTree(slug, baseTreeSha, treeEntries, validatedToken.token);
			const createdCommitSha = await this.createGitCommit(
				slug,
				formatCommitMessageWithIntent(payload.commitMessage, payload.intentId),
				createdTreeSha,
				payload.baseCommitSha !== null ? [payload.baseCommitSha] : [],
				validatedToken.token,
			);

			if (profile.publishMode === 'direct') {
				if (payload.baseCommitSha === null) {
					const refOutcome = await this.createGitRefWithOutcome(
						slug,
						`refs/heads/${profile.targetBranch}`,
						createdCommitSha,
						validatedToken.token,
					);
					if (refOutcome.kind === 'conflict') {
						return this.buildPublishConflict(slug, profile.targetBranch, payload.remotePath, createdCommitSha, payload.markdownBlobSha1, validatedToken.token, refOutcome.reason);
					}
					if (refOutcome.kind === 'uncertain') {
						return {
							status: 'reconciliation-required',
							reason: refOutcome.reason,
							partialCommitSha: createdCommitSha,
							prNumber: null,
							prBranch: null,
							prHeadSha: null,
						};
					}
				} else {
					const patchOutcome = await this.patchGitRefWithOutcome(
						slug,
						profile.targetBranch,
						createdCommitSha,
						validatedToken.token,
					);
					if (patchOutcome.kind === 'conflict') {
						return this.buildPublishConflict(slug, profile.targetBranch, payload.remotePath, createdCommitSha, payload.markdownBlobSha1, validatedToken.token, patchOutcome.reason);
					}
					if (patchOutcome.kind === 'uncertain') {
						return {
							status: 'reconciliation-required',
							reason: patchOutcome.reason,
							partialCommitSha: createdCommitSha,
							prNumber: null,
							prBranch: null,
							prHeadSha: null,
						};
					}
				}

				return {
					status: 'succeeded-direct',
					commitSha: createdCommitSha,
					publishedBlobSha: createdNoteBlobSha,
					commitUrl: `https://github.com/${slug.owner}/${slug.repo}/commit/${createdCommitSha}`,
					updatedAt: this.clock.nowIso(),
				};
			}

			if (prBranch === null) {
				return {
					status: 'failed',
					code: 'validation-error',
					summary: 'PR branch could not be determined.',
					retryable: false,
				};
			}

			if (isUpdatingOpenPr && existingOpenPrNumber !== null) {
				const patchOutcome = await this.patchGitRefWithOutcome(
					slug,
					prBranch,
					createdCommitSha,
					validatedToken.token,
				);
				if (patchOutcome.kind === 'conflict') {
					return this.buildPublishConflict(slug, prBranch, payload.remotePath, createdCommitSha, payload.markdownBlobSha1, validatedToken.token, patchOutcome.reason);
				}
				if (patchOutcome.kind === 'uncertain') {
					return {
						status: 'reconciliation-required',
						reason: patchOutcome.reason,
						partialCommitSha: createdCommitSha,
						prNumber: existingOpenPrNumber,
						prBranch,
						prHeadSha: createdCommitSha,
					};
				}

				const verifiedHeadSha = await this.getBranchHeadSha(slug, prBranch, validatedToken.token);
				if (verifiedHeadSha === null || verifiedHeadSha !== createdCommitSha) {
					return {
						status: 'reconciliation-required',
						reason: 'PR branch head could not be synchronously verified after update.',
						partialCommitSha: createdCommitSha,
						prNumber: existingOpenPrNumber,
						prBranch,
						prHeadSha: verifiedHeadSha ?? createdCommitSha,
					};
				}

				return {
					status: 'succeeded-pr',
					commitSha: createdCommitSha,
					publishedBlobSha: createdNoteBlobSha,
					prNumber: existingOpenPrNumber,
					prBranch,
					prHeadSha: verifiedHeadSha,
					prUrl: `https://github.com/${slug.owner}/${slug.repo}/pull/${existingOpenPrNumber}`,
					updatedAt: this.clock.nowIso(),
				};
			}

			const createRefOutcome = await this.createGitRefWithOutcome(
				slug,
				`refs/heads/${prBranch}`,
				createdCommitSha,
				validatedToken.token,
			);
			if (createRefOutcome.kind === 'conflict') {
				return this.buildPublishConflict(slug, prBranch, payload.remotePath, createdCommitSha, payload.markdownBlobSha1, validatedToken.token, createRefOutcome.reason);
			}
			if (createRefOutcome.kind === 'uncertain') {
				return {
					status: 'reconciliation-required',
					reason: createRefOutcome.reason,
					partialCommitSha: createdCommitSha,
					prNumber: null,
					prBranch,
					prHeadSha: createdCommitSha,
				};
			}

			try {
				const createdPr = await this.createPullRequest(
					slug,
					{
						title: payload.prTitle && payload.prTitle.trim().length > 0
							? payload.prTitle.trim()
							: `Publish ${payload.remotePath}`,
						head: prBranch,
						base: profile.targetBranch,
						body: payload.prBody ?? `Published via Baukasten Press (${payload.intentId}).`,
					},
					validatedToken.token,
				);

				return {
					status: 'succeeded-pr',
					commitSha: createdCommitSha,
					publishedBlobSha: createdNoteBlobSha,
					prNumber: createdPr.prNumber,
					prBranch,
					prHeadSha: createdCommitSha,
					prUrl: createdPr.prUrl,
					updatedAt: this.clock.nowIso(),
				};
			} catch (error: unknown) {
				const providerError = toProviderError(error);
				return {
					status: 'reconciliation-required',
					reason: providerError.message,
					partialCommitSha: createdCommitSha,
					prNumber: null,
					prBranch,
					prHeadSha: createdCommitSha,
				};
			}
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return {
				status: 'failed',
				code: providerError.code,
				summary: providerError.message,
				retryable: providerError.code === 'network-error' || providerError.code === 'api-error',
				...(providerError.httpStatus !== undefined ? { httpStatus: providerError.httpStatus } : {}),
			};
		}
	}

	public async reconcilePending(
		profile: AstroSiteProfileV1,
		token: string,
		record: PublicationIndexRecordV1,
	): Promise<ManualReconcileOutcome> {
		const pending = record.pendingPublish;
		if (!pending) {
			return {
				status: 'failed',
				summary: 'No pending publish intent exists on this publication index record.',
				retryable: false,
			};
		}

		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return {
				status: 'failed',
				summary: validatedToken.error,
				retryable: false,
			};
		}
		const parsedProfile = parseAstroSiteProfileV1(profile);
		if (!parsedProfile.ok) {
			return {
				status: 'failed',
				summary: parsedProfile.error,
				retryable: false,
			};
		}

		const activeBranch = pending.publishMode === 'pr' && pending.prBranch
			? pending.prBranch
			: pending.targetBranch;
		if (!safeRepoTargetPath(pending.remotePath)) {
			return {
				status: 'failed',
				summary: 'Pending publish remotePath is invalid or targets a protected directory.',
				retryable: false,
			};
		}
		if (!isValidGitBranchName(activeBranch)) {
			return {
				status: 'failed',
				summary: 'Pending publish active branch name is invalid.',
				retryable: false,
			};
		}

		try {
			const slug = parseRepoSlug(pending.targetRepo);
			const candidateBranches: string[] = [activeBranch];
			if (pending.publishMode === 'pr' && pending.prBranch !== null) {
				const suffix = pending.intentId.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 8) || 'publish';
				const fallbackBranch = `${pending.prBranch}-${suffix}`;
				if (
					!pending.prBranch.endsWith(`-${suffix}`)
					&& fallbackBranch !== activeBranch
					&& isValidGitBranchName(fallbackBranch)
				) {
					candidateBranches.push(fallbackBranch);
				}
			}

			const baseCommitSha = pending.baseCommitSha ?? null;
			const marker = `Baukasten-Publish-Id: ${pending.intentId}`;
			const startedAtMs = Date.parse(pending.startedAt);
			const cutoffMs = Number.isFinite(startedAtMs)
				? startedAtMs - RECONCILE_LOOKBACK_GRACE_MS
				: Number.NEGATIVE_INFINITY;

			let matchedCommitSha: GitCommitSha1 | null = null;
			let matchedBranch: string = activeBranch;
			let pagesFetched = 0;
			let commitsScanned = 0;
			let sawExistingBranch = false;
			let sawMovedBranch = false;
			let anyBranchInconclusive = false;

			for (const candidateBranch of candidateBranches) {
				const currentHeadSha = await this.getBranchHeadSha(slug, candidateBranch, validatedToken.token);
				if (currentHeadSha === null) {
					continue;
				}
				sawExistingBranch = true;

				if (baseCommitSha !== null && currentHeadSha === baseCommitSha) {
					continue;
				}
				sawMovedBranch = true;

				let branchDefinitivelyExhausted = false;
				if (baseCommitSha !== null) {
					const compareResult = await this.tryCompareCommits(slug, baseCommitSha, currentHeadSha, validatedToken.token);
					if (compareResult !== null && compareResult.aheadBy <= MAX_COMPARE_AHEAD_BY) {
						commitsScanned += compareResult.commits.length;
						for (const item of compareResult.commits) {
							if (item.message.includes(marker)) {
								matchedCommitSha = item.sha;
								matchedBranch = candidateBranch;
								break;
							}
						}
						if (matchedCommitSha === null && (compareResult.status === 'ahead' || compareResult.status === 'identical')) {
							branchDefinitivelyExhausted = true;
						}
					}
				}

				if (matchedCommitSha === null && !branchDefinitivelyExhausted) {
					let stoppedEarly = false;
					for (let page = 1; page <= MAX_RECONCILE_PAGES; page += 1) {
						const pageCommits = await this.listBranchCommitsPage(
							slug,
							candidateBranch,
							page,
							RECONCILE_PER_PAGE,
							validatedToken.token,
						);
						pagesFetched += 1;

						for (const item of pageCommits) {
							commitsScanned += 1;
							if (baseCommitSha !== null && item.sha === baseCommitSha) {
								stoppedEarly = true;
								break;
							}
							if (item.message.includes(marker)) {
								matchedCommitSha = item.sha;
								matchedBranch = candidateBranch;
								break;
							}
							if (item.committerDateMs !== null && item.committerDateMs < cutoffMs) {
								stoppedEarly = true;
								break;
							}
						}

						if (matchedCommitSha !== null || stoppedEarly || pageCommits.length < RECONCILE_PER_PAGE) {
							if (matchedCommitSha === null && (stoppedEarly || pageCommits.length < RECONCILE_PER_PAGE)) {
								branchDefinitivelyExhausted = true;
							}
							break;
						}
					}
				}

				if (matchedCommitSha !== null) {
					break;
				}
				if (!branchDefinitivelyExhausted) {
					anyBranchInconclusive = true;
				}
			}

			const historyUrl = `https://github.com/${slug.owner}/${slug.repo}/commits/${encodePathSegments(matchedBranch)}`;

			if (matchedCommitSha === null) {
				if (!anyBranchInconclusive) {
					const reason = !sawExistingBranch
						? (pending.publishMode === 'pr'
							? 'Pending pull request branch does not exist on GitHub.'
							: 'Target branch does not exist on GitHub.')
						: !sawMovedBranch
							? 'Remote branch head still matches the pre-publish base commit.'
							: 'Pending publish intent trailer was not found in remote history.';
					return {
						status: 'not-found-cleared',
						reason,
						updatedAt: this.clock.nowIso(),
					};
				}
				return {
					status: 'unresolved-reconciliation-required',
					reason: `Scanned ${commitsScanned} commits across ${pagesFetched} page(s) without finding the pending publish trailer.`,
					historyUrl,
					pagesFetched,
					commitsScanned,
					updatedAt: this.clock.nowIso(),
				};
			}

			if (pending.publishMode === 'direct') {
				const committedFile = await this.getRemoteFileAtRef(slug, pending.remotePath, matchedCommitSha, validatedToken.token);
				if (committedFile === null) {
					return {
						status: 'unresolved-reconciliation-required',
						reason: `Matched commit ${matchedCommitSha.slice(0, 8)} does not contain "${pending.remotePath}"; cannot verify remote baseline blob SHA.`,
						historyUrl,
						pagesFetched,
						commitsScanned,
						updatedAt: this.clock.nowIso(),
					};
				}
				return {
					status: 'committed-and-merged',
					commitSha: matchedCommitSha,
					blobSha: committedFile.blobSha,
					updatedAt: this.clock.nowIso(),
				};
			}

			const matchedPr = await this.findPullRequestForHead(slug, matchedBranch, validatedToken.token);
			if (matchedPr !== null && matchedPr.state === 'open') {
				const committedFile = await this.getRemoteFileAtRef(slug, pending.remotePath, matchedCommitSha, validatedToken.token);
				if (committedFile === null) {
					return {
						status: 'unresolved-reconciliation-required',
						reason: `Matched PR commit ${matchedCommitSha.slice(0, 8)} does not contain "${pending.remotePath}"; cannot verify remote blob SHA.`,
						historyUrl,
						pagesFetched,
						commitsScanned,
						updatedAt: this.clock.nowIso(),
					};
				}
				return {
					status: 'pr-open',
					prNumber: matchedPr.number,
					prBranch: matchedBranch,
					prHeadSha: matchedCommitSha,
					blobSha: committedFile.blobSha,
					updatedAt: this.clock.nowIso(),
				};
			}
			if (matchedPr !== null && matchedPr.merged) {
				if (matchedPr.mergeCommitSha === null) {
					return {
						status: 'unresolved-reconciliation-required',
						reason: `Pull request #${matchedPr.number} is marked merged, but GitHub did not return a merge commit SHA.`,
						historyUrl,
						pagesFetched,
						commitsScanned,
						updatedAt: this.clock.nowIso(),
					};
				}
				const mergedFile = await this.tryGetRemoteFileAtRefStrict(
					slug,
					pending.remotePath,
					matchedPr.mergeCommitSha,
					validatedToken.token,
				);
				if (mergedFile === null) {
					return {
						status: 'unresolved-reconciliation-required',
						reason: `Merged pull request #${matchedPr.number} commit ${matchedPr.mergeCommitSha.slice(0, 8)} is unreachable or does not contain "${pending.remotePath}".`,
						historyUrl,
						pagesFetched,
						commitsScanned,
						updatedAt: this.clock.nowIso(),
					};
				}
				return {
					status: 'pr-merged',
					prNumber: matchedPr.number,
					commitSha: matchedPr.mergeCommitSha,
					blobSha: mergedFile.blobSha,
					updatedAt: this.clock.nowIso(),
				};
			}

			return {
				status: 'unresolved-reconciliation-required',
				reason: 'Commit was pushed to the PR branch, but no open or merged pull request was found.',
				historyUrl,
				pagesFetched,
				commitsScanned,
				updatedAt: this.clock.nowIso(),
			};
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return {
				status: 'failed',
				summary: providerError.message,
				retryable: providerError.code === 'network-error' || providerError.code === 'api-error',
			};
		}
	}

	public async verifyCommitBySha(
		profile: AstroSiteProfileV1,
		token: string,
		commitSha: GitCommitSha1,
		remotePath: PosixRelativePath,
	): Promise<CommitVerificationResult> {
		const validatedToken = validateGitHubPatInput(token);
		if (!validatedToken.ok) {
			return { ok: false, code: 'invalid-token', summary: validatedToken.error };
		}
		const parsedProfile = parseAstroSiteProfileV1(profile);
		if (!parsedProfile.ok) {
			return { ok: false, code: 'validation-error', summary: parsedProfile.error };
		}
		if (!isGitCommitSha1(commitSha)) {
			return { ok: false, code: 'validation-error', summary: 'Commit SHA must be a 40-character lowercase hex SHA-1.' };
		}
		if (!safeRepoTargetPath(remotePath)) {
			return { ok: false, code: 'validation-error', summary: 'Remote path is invalid or targets a protected path.' };
		}

		const slug = parseRepoSlug(parsedProfile.value.targetRepo);
		try {
			const commitResponse = await this.requestJson(
				'GET',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/commits/${commitSha}`,
				validatedToken.token,
			);
			if (commitResponse.status >= 400) {
				const message = extractApiMessage(commitResponse.body, `Commit verification failed with HTTP ${commitResponse.status}.`);
				return {
					ok: false,
					code: mapHttpErrorCode(commitResponse.status, commitResponse.headers, message),
					summary: message,
				};
			}
			if (!isPlainRecord(commitResponse.body) || commitResponse.body.sha !== commitSha) {
				return {
					ok: false,
					code: 'api-error',
					summary: 'GitHub commit verification returned unexpected commit metadata.',
				};
			}

			const htmlUrl = typeof commitResponse.body.html_url === 'string' && isSafeHttpsUrl(commitResponse.body.html_url, 'github.com')
				? commitResponse.body.html_url
				: `https://github.com/${slug.owner}/${slug.repo}/commit/${commitSha}`;

			const remoteFile = await this.getRemoteFileAtRef(slug, remotePath, commitSha, validatedToken.token);
			return {
				ok: true,
				commitSha,
				blobSha: remoteFile?.blobSha ?? null,
				commitUrl: htmlUrl,
			};
		} catch (error: unknown) {
			const providerError = toProviderError(error);
			return {
				ok: false,
				code: providerError.code,
				summary: providerError.message,
			};
		}
	}

	private requireValidToken(token: string): string {
		const validated = validateGitHubPatInput(token);
		if (!validated.ok) {
			throw new GitHubProviderError('invalid-token', validated.error);
		}
		return validated.token;
	}

	private requireValidProfile(profile: AstroSiteProfileV1): AstroSiteProfileV1 {
		const parsed = parseAstroSiteProfileV1(profile);
		if (!parsed.ok) {
			throw new GitHubProviderError('validation-error', parsed.error);
		}
		return parsed.value;
	}

	private parseScopesHeader(headers: Readonly<Record<string, string>>): readonly string[] {
		const raw = getHeaderCaseInsensitive(headers, 'x-oauth-scopes');
		if (!raw || raw.trim().length === 0) {
			return [];
		}
		return raw
			.split(',')
			.map((scope) => scope.trim())
			.filter((scope) => scope.length > 0);
	}

	private async requestJson(
		method: HttpRequestOptions['method'],
		path: string,
		token: string,
		bodyObj?: unknown,
	): Promise<{ readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: unknown }> {
		const url = `${GITHUB_API_BASE}${path}`;
		if (!isSafeHttpsUrl(url, GITHUB_API_HOST)) {
			throw new GitHubProviderError('validation-error', 'Refusing request outside api.github.com.');
		}

		const headers: Record<string, string> = {
			Accept: 'application/vnd.github+json',
			Authorization: `Bearer ${token}`,
			'X-GitHub-Api-Version': GITHUB_API_VERSION,
			'User-Agent': this.userAgent,
		};
		let bodyText: string | undefined;
		if (bodyObj !== undefined) {
			headers['Content-Type'] = 'application/json';
			bodyText = JSON.stringify(bodyObj);
		}

		const maxAttempts = method === 'GET' ? 1 + MAX_GET_RETRIES : 1;
		let lastResponse: { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: unknown } | null = null;

		for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
			const response = await this.http.request({
				url,
				method,
				headers,
				...(bodyText !== undefined ? { body: bodyText } : {}),
				throwOnHttpError: false,
			});

			const scopesHeader = getHeaderCaseInsensitive(response.headers, 'x-oauth-scopes');
			const forbiddenScopes = hasForbiddenOAuthScopes(scopesHeader);
			if (forbiddenScopes.length > 0) {
				throw new GitHubProviderError(
					'forbidden-scope',
					`GitHub token carries forbidden OAuth scope(s): ${forbiddenScopes.join(', ')}.`,
					{ httpStatus: response.status, forbiddenScopes },
				);
			}

			const parsedBody = parseJsonBodySafely(response);
			if (parsedBody !== null && hasUnsafeKeysDeep(parsedBody)) {
				throw new GitHubProviderError('api-error', 'GitHub API response contained unsafe keys.', {
					httpStatus: response.status,
				});
			}

			lastResponse = {
				status: response.status,
				headers: response.headers,
				body: parsedBody,
			};

			if (method !== 'GET' || !RETRYABLE_GET_STATUSES.has(response.status) || attempt === maxAttempts - 1) {
				return lastResponse;
			}
		}

		if (lastResponse === null) {
			throw new GitHubProviderError('network-error', 'GitHub API request produced no response.');
		}
		return lastResponse;
	}

	private async getBranchHeadSha(
		slug: ParsedRepoSlug,
		branch: string,
		token: string,
	): Promise<GitCommitSha1 | null> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/ref/heads/${encodePathSegments(branch)}`,
			token,
		);
		if (res.status === 404 || res.status === 409) {
			return null;
		}
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read branch "${branch}" (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isPlainRecord(res.body.object) || !isGitCommitSha1(res.body.object.sha)) {
			throw new GitHubProviderError('api-error', 'GitHub branch ref response did not contain a valid commit SHA.');
		}
		return asGitCommitSha1(res.body.object.sha);
	}

	private async getCommitTreeSha(slug: ParsedRepoSlug, commitSha: GitCommitSha1, token: string): Promise<string> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/commits/${commitSha}`,
			token,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read commit ${commitSha} (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isPlainRecord(res.body.tree) || typeof res.body.tree.sha !== 'string') {
			throw new GitHubProviderError('api-error', 'GitHub commit response did not contain a tree SHA.');
		}
		return res.body.tree.sha;
	}

	private async getRemoteFileAtRef(
		slug: ParsedRepoSlug,
		remotePath: PosixRelativePath,
		refSha: GitCommitSha1,
		token: string,
	): Promise<RemoteFileSnapshot | null> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/contents/${encodePathSegments(remotePath)}?ref=${encodeURIComponent(refSha)}`,
			token,
		);
		if (res.status === 404) {
			return null;
		}
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read remote file "${remotePath}" (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		return this.decodeRemoteFileBody(slug, res.body, token);
	}

	private async tryGetRemoteFileAtRefStrict(
		slug: ParsedRepoSlug,
		remotePath: PosixRelativePath,
		refSha: GitCommitSha1,
		token: string,
	): Promise<RemoteFileSnapshot | null> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/contents/${encodePathSegments(remotePath)}?ref=${encodeURIComponent(refSha)}`,
			token,
		);
		if (res.status === 404 || res.status === 422) {
			return null;
		}
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read merge commit file "${remotePath}" (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		return this.decodeRemoteFileBody(slug, res.body, token);
	}

	private async decodeRemoteFileBody(
		slug: ParsedRepoSlug,
		body: unknown,
		token: string,
	): Promise<RemoteFileSnapshot> {
		if (!isPlainRecord(body) || !isGitBlobSha1(body.sha)) {
			throw new GitHubProviderError('api-error', 'GitHub contents response did not contain a valid blob SHA.');
		}
		const blobSha = asGitBlobSha1(body.sha);
		if (typeof body.content === 'string') {
			return {
				blobSha,
				content: normalizeLfText(textDecoder.decode(base64ToBytes(body.content))),
			};
		}

		const blobRes = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/blobs/${blobSha}`,
			token,
		);
		if (blobRes.status >= 400 || !isPlainRecord(blobRes.body) || typeof blobRes.body.content !== 'string') {
			throw new GitHubProviderError('api-error', 'GitHub blob fetch failed for remote file content.');
		}
		return {
			blobSha,
			content: normalizeLfText(textDecoder.decode(base64ToBytes(blobRes.body.content))),
		};
	}

	private async getTreeBlobs(
		slug: ParsedRepoSlug,
		treeSha: string,
		token: string,
	): Promise<Readonly<Record<string, GitBlobSha1>>> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
			token,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read repository tree (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isUnknownArray(res.body.tree)) {
			throw new GitHubProviderError('api-error', 'GitHub tree response did not include a tree array.');
		}

		const blobs: Record<string, GitBlobSha1> = {};
		for (const item of res.body.tree) {
			if (
				isPlainRecord(item)
				&& item.type === 'blob'
				&& typeof item.path === 'string'
				&& isGitBlobSha1(item.sha)
			) {
				blobs[item.path] = asGitBlobSha1(item.sha);
			}
		}
		return blobs;
	}

	private async getPullRequest(
		slug: ParsedRepoSlug,
		prNumber: number,
		token: string,
	): Promise<{
		readonly state: 'open' | 'closed';
		readonly merged: boolean;
		readonly mergeCommitSha: GitCommitSha1 | null;
		readonly headRef: string | null;
		readonly baseSha: GitCommitSha1 | null;
	}> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/pulls/${prNumber}`,
			token,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to read pull request #${prNumber} (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || (res.body.state !== 'open' && res.body.state !== 'closed')) {
			throw new GitHubProviderError('api-error', `Pull request #${prNumber} response was malformed.`);
		}

		const merged = res.body.merged === true || (typeof res.body.merged_at === 'string' && res.body.merged_at.length > 0);
		const mergeCommitSha = isGitCommitSha1(res.body.merge_commit_sha)
			? asGitCommitSha1(res.body.merge_commit_sha)
			: null;
		const headRef = isPlainRecord(res.body.head) && typeof res.body.head.ref === 'string'
			? res.body.head.ref
			: null;
		const baseSha = isPlainRecord(res.body.base) && isGitCommitSha1(res.body.base.sha)
			? asGitCommitSha1(res.body.base.sha)
			: null;

		return {
			state: res.body.state,
			merged,
			mergeCommitSha,
			headRef,
			baseSha,
		};
	}

	private async hasTargetBranchAdvanced(
		slug: ParsedRepoSlug,
		prHeadSha: GitCommitSha1,
		targetHeadSha: GitCommitSha1,
		prBaseSha: GitCommitSha1 | null,
		token: string,
	): Promise<boolean> {
		if (prHeadSha === targetHeadSha) {
			return false;
		}
		const compareResult = await this.tryCompareCommits(slug, prHeadSha, targetHeadSha, token);
		if (compareResult !== null) {
			return compareResult.aheadBy > 0;
		}
		return prBaseSha !== null && prBaseSha !== targetHeadSha;
	}

	private async tryCompareCommits(
		slug: ParsedRepoSlug,
		baseSha: GitCommitSha1,
		headSha: GitCommitSha1,
		token: string,
	): Promise<{
		readonly status: string;
		readonly aheadBy: number;
		readonly commits: readonly { readonly sha: GitCommitSha1; readonly message: string }[];
	} | null> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/compare/${baseSha}...${headSha}`,
			token,
		);
		if (res.status === 404 || res.status === 422) {
			return null;
		}
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `GitHub compare failed (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || typeof res.body.ahead_by !== 'number' || !isUnknownArray(res.body.commits)) {
			return null;
		}

		const commits: Array<{ readonly sha: GitCommitSha1; readonly message: string }> = [];
		for (const entry of res.body.commits) {
			if (
				isPlainRecord(entry)
				&& isGitCommitSha1(entry.sha)
				&& isPlainRecord(entry.commit)
				&& typeof entry.commit.message === 'string'
			) {
				commits.push({
					sha: asGitCommitSha1(entry.sha),
					message: entry.commit.message,
				});
			}
		}

		return {
			status: typeof res.body.status === 'string' ? res.body.status : 'unknown',
			aheadBy: res.body.ahead_by,
			commits,
		};
	}

	private async listBranchCommitsPage(
		slug: ParsedRepoSlug,
		branch: string,
		page: number,
		perPage: number,
		token: string,
	): Promise<readonly { readonly sha: GitCommitSha1; readonly message: string; readonly committerDateMs: number | null }[]> {
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/commits?sha=${encodeURIComponent(branch)}&per_page=${perPage}&page=${page}`,
			token,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to list commits (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isUnknownArray(res.body)) {
			throw new GitHubProviderError('api-error', 'GitHub commits response was not an array.');
		}

		const out: Array<{ readonly sha: GitCommitSha1; readonly message: string; readonly committerDateMs: number | null }> = [];
		for (const entry of res.body) {
			if (
				!isPlainRecord(entry)
				|| !isGitCommitSha1(entry.sha)
				|| !isPlainRecord(entry.commit)
				|| typeof entry.commit.message !== 'string'
			) {
				continue;
			}
			let committerDateMs: number | null = null;
			if (isPlainRecord(entry.commit.committer) && typeof entry.commit.committer.date === 'string') {
				const parsedDate = Date.parse(entry.commit.committer.date);
				if (Number.isFinite(parsedDate)) {
					committerDateMs = parsedDate;
				}
			}
			out.push({
				sha: asGitCommitSha1(entry.sha),
				message: entry.commit.message,
				committerDateMs,
			});
		}
		return out;
	}

	private async findPullRequestForHead(
		slug: ParsedRepoSlug,
		branch: string,
		token: string,
	): Promise<{ readonly number: number; readonly state: 'open' | 'closed'; readonly merged: boolean; readonly mergeCommitSha: GitCommitSha1 | null } | null> {
		const headQuery = `${slug.owner}:${branch}`;
		const res = await this.requestJson(
			'GET',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/pulls?head=${encodeURIComponent(headQuery)}&state=all&per_page=10`,
			token,
		);
		if (res.status >= 400 || !isUnknownArray(res.body)) {
			return null;
		}

		let closedMergedCandidate: {
			readonly number: number;
			readonly state: 'open' | 'closed';
			readonly merged: boolean;
			readonly mergeCommitSha: GitCommitSha1 | null;
		} | null = null;

		for (const item of res.body) {
			if (!isPlainRecord(item) || typeof item.number !== 'number' || (item.state !== 'open' && item.state !== 'closed')) {
				continue;
			}
			const merged = item.merged === true || (typeof item.merged_at === 'string' && item.merged_at.length > 0);
			const mergeCommitSha = isGitCommitSha1(item.merge_commit_sha) ? asGitCommitSha1(item.merge_commit_sha) : null;
			if (item.state === 'open') {
				return {
					number: item.number,
					state: 'open',
					merged: false,
					mergeCommitSha: null,
				};
			}
			if (merged && closedMergedCandidate === null) {
				closedMergedCandidate = {
					number: item.number,
					state: 'closed',
					merged: true,
					mergeCommitSha,
				};
			}
		}

		return closedMergedCandidate;
	}

	private async chooseNonCollidingPrBranch(
		slug: ParsedRepoSlug,
		remotePath: PosixRelativePath,
		intentId: string,
		token: string,
	): Promise<string> {
		const baseSlug = deriveBranchSlug(remotePath);
		const primaryCandidate = `baukasten/${baseSlug}`;
		if (!isValidGitBranchName(primaryCandidate)) {
			throw new GitHubProviderError('validation-error', 'Derived PR branch name is invalid.');
		}
		const existingPrimary = await this.getBranchHeadSha(slug, primaryCandidate, token);
		if (existingPrimary === null) {
			return primaryCandidate;
		}

		const suffix = intentId.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 8) || 'publish';
		const fallbackCandidate = `baukasten/${baseSlug}-${suffix}`;
		if (!isValidGitBranchName(fallbackCandidate)) {
			throw new GitHubProviderError('validation-error', 'Fallback PR branch name is invalid.');
		}
		const existingFallback = await this.getBranchHeadSha(slug, fallbackCandidate, token);
		if (existingFallback === null) {
			return fallbackCandidate;
		}

		throw new GitHubProviderError('validation-error', `PR branch "${fallbackCandidate}" already exists.`);
	}

	private async createGitBlob(
		slug: ParsedRepoSlug,
		base64Content: string,
		expectedBlobSha: GitBlobSha1,
		token: string,
	): Promise<GitBlobSha1> {
		const res = await this.requestJson(
			'POST',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/blobs`,
			token,
			{
				content: base64Content,
				encoding: 'base64',
			},
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to create Git blob (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isGitBlobSha1(res.body.sha)) {
			throw new GitHubProviderError('api-error', 'GitHub blob creation did not return a valid SHA-1.');
		}
		const actualSha = asGitBlobSha1(res.body.sha);
		if (actualSha !== expectedBlobSha) {
			throw new GitHubProviderError(
				'api-error',
				`GitHub blob SHA mismatch: expected ${expectedBlobSha}, received ${actualSha}.`,
			);
		}
		return actualSha;
	}

	private async createGitTree(
		slug: ParsedRepoSlug,
		baseTreeSha: string | null,
		entries: readonly {
			readonly path: string;
			readonly mode: '100644';
			readonly type: 'blob';
			readonly sha: GitBlobSha1;
		}[],
		token: string,
	): Promise<string> {
		const body = baseTreeSha !== null
			? { base_tree: baseTreeSha, tree: entries }
			: { tree: entries };
		const res = await this.requestJson(
			'POST',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/trees`,
			token,
			body,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to create Git tree (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || typeof res.body.sha !== 'string' || res.body.sha.length === 0) {
			throw new GitHubProviderError('api-error', 'GitHub tree creation did not return a tree SHA.');
		}
		return res.body.sha;
	}

	private async createGitCommit(
		slug: ParsedRepoSlug,
		messageText: string,
		treeSha: string,
		parents: readonly GitCommitSha1[],
		token: string,
	): Promise<GitCommitSha1> {
		const res = await this.requestJson(
			'POST',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/commits`,
			token,
			{
				message: messageText,
				tree: treeSha,
				parents,
			},
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to create Git commit (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || !isGitCommitSha1(res.body.sha)) {
			throw new GitHubProviderError('api-error', 'GitHub commit creation did not return a valid commit SHA.');
		}
		return asGitCommitSha1(res.body.sha);
	}

	private async patchGitRefWithOutcome(
		slug: ParsedRepoSlug,
		branch: string,
		commitSha: GitCommitSha1,
		token: string,
	): Promise<{ readonly kind: 'ok' } | { readonly kind: 'conflict'; readonly reason: string } | { readonly kind: 'uncertain'; readonly reason: string }> {
		try {
			const res = await this.requestJson(
				'PATCH',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/refs/heads/${encodePathSegments(branch)}`,
				token,
				{
					sha: commitSha,
					force: false,
				},
			);
			if (res.status >= 200 && res.status < 300) {
				return { kind: 'ok' };
			}
			const message = extractApiMessage(res.body, `Failed to update ref "${branch}" (HTTP ${res.status}).`);
			if (res.status === 409 || res.status === 422) {
				return { kind: 'conflict', reason: message };
			}
			return { kind: 'uncertain', reason: message };
		} catch (error: unknown) {
			return { kind: 'uncertain', reason: toProviderError(error).message };
		}
	}

	private async createGitRefWithOutcome(
		slug: ParsedRepoSlug,
		fullRef: string,
		commitSha: GitCommitSha1,
		token: string,
	): Promise<{ readonly kind: 'ok' } | { readonly kind: 'conflict'; readonly reason: string } | { readonly kind: 'uncertain'; readonly reason: string }> {
		try {
			const res = await this.requestJson(
				'POST',
				`/repos/${slug.encodedOwner}/${slug.encodedRepo}/git/refs`,
				token,
				{
					ref: fullRef,
					sha: commitSha,
				},
			);
			if (res.status >= 200 && res.status < 300) {
				return { kind: 'ok' };
			}
			const message = extractApiMessage(res.body, `Failed to create ref "${fullRef}" (HTTP ${res.status}).`);
			if (res.status === 409 || res.status === 422) {
				return { kind: 'conflict', reason: message };
			}
			return { kind: 'uncertain', reason: message };
		} catch (error: unknown) {
			return { kind: 'uncertain', reason: toProviderError(error).message };
		}
	}

	private async buildPublishConflict(
		slug: ParsedRepoSlug,
		branch: string,
		remotePath: PosixRelativePath,
		fallbackCommitSha: GitCommitSha1,
		fallbackBlobSha: GitBlobSha1,
		token: string,
		reason: string,
	): Promise<PublishExecutionResult> {
		try {
			const latestCommit = (await this.getBranchHeadSha(slug, branch, token)) ?? fallbackCommitSha;
			const latestFile = await this.getRemoteFileAtRef(slug, remotePath, latestCommit, token);
			return {
				status: 'conflict',
				reason,
				remoteCommitSha: latestCommit,
				remoteBlobSha: latestFile?.blobSha ?? fallbackBlobSha,
			};
		} catch {
			return {
				status: 'conflict',
				reason,
				remoteCommitSha: fallbackCommitSha,
				remoteBlobSha: fallbackBlobSha,
			};
		}
	}

	private async createPullRequest(
		slug: ParsedRepoSlug,
		input: { readonly title: string; readonly head: string; readonly base: string; readonly body: string },
		token: string,
	): Promise<{ readonly prNumber: number; readonly prUrl: string | null }> {
		const res = await this.requestJson(
			'POST',
			`/repos/${slug.encodedOwner}/${slug.encodedRepo}/pulls`,
			token,
			input,
		);
		if (res.status >= 400) {
			const message = extractApiMessage(res.body, `Failed to open pull request (HTTP ${res.status}).`);
			throw new GitHubProviderError(mapHttpErrorCode(res.status, res.headers, message), message, {
				httpStatus: res.status,
			});
		}
		if (!isPlainRecord(res.body) || typeof res.body.number !== 'number' || !Number.isSafeInteger(res.body.number)) {
			throw new GitHubProviderError('api-error', 'GitHub pull request creation did not return a valid PR number.');
		}
		const prUrl = typeof res.body.html_url === 'string' && isSafeHttpsUrl(res.body.html_url, 'github.com')
			? res.body.html_url
			: `https://github.com/${slug.owner}/${slug.repo}/pull/${res.body.number}`;
		return {
			prNumber: res.body.number,
			prUrl,
		};
	}
}
