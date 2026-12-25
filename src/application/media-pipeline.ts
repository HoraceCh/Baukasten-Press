import exifr from 'exifr';

import type { ImageRotatorPort } from './ports';
import {
	MAX_ASSET_BYTES,
	MAX_ROTATION_DIMENSION,
	detectImageFormat,
	parseJpegExifOrientationStrict,
	parsePngExifOrientationStrict,
	readJpegDimensions,
	readPngDimensions,
	scanJpegStructure,
	scanPngChunks,
	stripJpegMetadataLossless,
	stripPngPrivacyChunks,
} from '../domain/png-chunks';
import {
	computeDeterministicAssetName,
	posixBasename,
	posixJoin,
} from '../domain/astro-paths';
import {
	gitBlobSha1Bytes,
	sha256Bytes,
	type ContentSha256,
	type PosixRelativePath,
} from '../domain/v422-types';
import {
	isPlainRecord,
	safeRepoTargetPath,
	sanitizeErrorSummary,
} from '../contracts/v422-security';
import type {
	AssetTransformKind,
	GitPublishAssetEntry,
} from '../contracts/git-provider';

export interface SnapshotAssetPin {
	readonly vaultPath: PosixRelativePath;
	readonly assetSha256: ContentSha256;
	readonly bytes?: Uint8Array;
}

export interface CapturedAssetBytes extends SnapshotAssetPin {
	readonly bytes: Uint8Array;
}

export interface SerialVaultMediaPipelineResult extends MediaPipelineResult {
	readonly assetPins: readonly SnapshotAssetPin[];
}

export type MediaDiagnosticCode =
	| 'FILE_TOO_LARGE'
	| 'UNSUPPORTED_FORMAT'
	| 'MALFORMED_EXIF'
	| 'DIMENSION_EXCEEDS_ROTATION_LIMIT'
	| 'RESIDUAL_PRIVACY_TAGS'
	| 'SRGB_ICC_NOT_RETAINED'
	| 'ASSET_COLLISION';

export interface MediaDiagnostic {
	readonly code: MediaDiagnosticCode;
	readonly severity: 'blocking' | 'advisory';
	readonly vaultPath: PosixRelativePath;
	readonly message: string;
}

export interface MediaPipelineResult {
	readonly ok: boolean;
	readonly assets: readonly GitPublishAssetEntry[];
	readonly targetPathBySourceVaultPath: Readonly<Record<string, PosixRelativePath>>;
	readonly diagnostics: readonly MediaDiagnostic[];
}

export interface MediaProcessOptions {
	readonly formatAssetFileName?: (vaultPath: PosixRelativePath, outputSha256: ContentSha256) => string;
}

export const LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB = 150;
export const SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB = 180;
export const FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB = 180;
export const REPEATED_FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB = 200;

export type MediaMemoryBudgetViolationCode =
	| 'INVALID_MEASUREMENT'
	| 'SINGLE_LOSSLESS_BUDGET_EXCEEDED'
	| 'FIVE_LOSSLESS_BUDGET_EXCEEDED'
	| 'SINGLE_ROTATION_BUDGET_EXCEEDED'
	| 'FIVE_ROTATION_BUDGET_EXCEEDED'
	| 'POST_ROTATION_RECOVERY_EXCEEDED';

export interface MediaMemoryBudgetInput {
	readonly baselineMiB: number;
	readonly singleLosslessPeakDeltaMiB: number;
	readonly fiveLosslessPeakDeltaMiB: number;
	readonly singleRotationPeakDeltaMiB: number;
	readonly singleRotationSettledMiB: number;
	readonly fiveRotationPeakDeltaMiB: number;
	readonly fiveRotationSettledMiB: number;
	readonly repeatedSingleRotationPeakDeltaMiB: number;
	readonly repeatedSingleRotationSettledMiB: number;
	readonly repeatedFiveRotationPeakDeltaMiB: number;
	readonly repeatedFiveRotationSettledMiB: number;
}

export interface MediaMemoryBudgetResult {
	readonly ok: boolean;
	readonly budgetsMiB: {
		readonly losslessDeltaMiB: number;
		readonly singleRotationDeltaMiB: number;
		readonly fiveRotationDeltaMiB: number;
		readonly repeatedFiveRotationDeltaMiB: number;
	};
	readonly violations: readonly MediaMemoryBudgetViolationCode[];
}

function isFinitePositive(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNonNegative(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function evaluateMediaMemoryBudgets(input: MediaMemoryBudgetInput): MediaMemoryBudgetResult {
	const budgetsMiB = {
		losslessDeltaMiB: LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB,
		singleRotationDeltaMiB: SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
		fiveRotationDeltaMiB: FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
		repeatedFiveRotationDeltaMiB: REPEATED_FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
	};

	const candidate: unknown = input;
	if (
		!isPlainRecord(candidate)
		|| !isFinitePositive(input.baselineMiB)
		|| !isFiniteNonNegative(input.singleLosslessPeakDeltaMiB)
		|| !isFiniteNonNegative(input.fiveLosslessPeakDeltaMiB)
		|| !isFiniteNonNegative(input.singleRotationPeakDeltaMiB)
		|| !isFinitePositive(input.singleRotationSettledMiB)
		|| !isFiniteNonNegative(input.fiveRotationPeakDeltaMiB)
		|| !isFinitePositive(input.fiveRotationSettledMiB)
		|| !isFiniteNonNegative(input.repeatedSingleRotationPeakDeltaMiB)
		|| !isFinitePositive(input.repeatedSingleRotationSettledMiB)
		|| !isFiniteNonNegative(input.repeatedFiveRotationPeakDeltaMiB)
		|| !isFinitePositive(input.repeatedFiveRotationSettledMiB)
	) {
		return {
			ok: false,
			budgetsMiB,
			violations: ['INVALID_MEASUREMENT'],
		};
	}

	const violations: MediaMemoryBudgetViolationCode[] = [];

	if (input.singleLosslessPeakDeltaMiB > LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB) {
		violations.push('SINGLE_LOSSLESS_BUDGET_EXCEEDED');
	}
	if (input.fiveLosslessPeakDeltaMiB > LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB) {
		violations.push('FIVE_LOSSLESS_BUDGET_EXCEEDED');
	}
	if (
		input.singleRotationPeakDeltaMiB > SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| input.repeatedSingleRotationPeakDeltaMiB > SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
	) {
		violations.push('SINGLE_ROTATION_BUDGET_EXCEEDED');
	}
	if (
		input.fiveRotationPeakDeltaMiB > FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| input.repeatedFiveRotationPeakDeltaMiB > REPEATED_FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB
	) {
		violations.push('FIVE_ROTATION_BUDGET_EXCEEDED');
	}
	if (
		input.singleRotationSettledMiB > input.baselineMiB + SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| input.fiveRotationSettledMiB > input.baselineMiB + FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| input.repeatedSingleRotationSettledMiB > input.baselineMiB + SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| input.repeatedFiveRotationSettledMiB > input.baselineMiB + FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB
	) {
		violations.push('POST_ROTATION_RECOVERY_EXCEEDED');
	}

	return {
		ok: violations.length === 0,
		budgetsMiB,
		violations,
	};
}

function stripLosslessMetadata(
	rawBytes: Uint8Array,
	format: 'jpeg' | 'png',
): Uint8Array {
	if (format === 'png') {
		const stripped = stripPngPrivacyChunks(rawBytes);
		if (stripped === null) {
			throw new Error('Strict PNG privacy chunk stripping failed on invalid PNG structure.');
		}
		return stripped;
	}
	const stripped = stripJpegMetadataLossless(rawBytes);
	if (stripped === null) {
		throw new Error('Strict JPEG lossless metadata stripping failed on invalid JPEG structure.');
	}
	return stripped;
}

export function createBrowserCanvasImageRotator(
	createCanvas: () => HTMLCanvasElement,
	decodeImageBitmap: (source: Blob, options?: ImageBitmapOptions) => Promise<ImageBitmap> = createImageBitmap,
): ImageRotatorPort {
	return {
		async rotateUpright(bytes: Uint8Array, mimeType: 'image/jpeg' | 'image/png'): Promise<Uint8Array> {
			let blobBytes: Uint8Array<ArrayBuffer> | null = (
				bytes.buffer instanceof ArrayBuffer
				&& bytes.byteOffset === 0
				&& bytes.byteLength === bytes.buffer.byteLength
			)
				? new Uint8Array(bytes.buffer)
				: bytes.slice();
			let inputBlob: Blob | null = new Blob([blobBytes], { type: mimeType });
			const bitmap = await decodeImageBitmap(inputBlob, { imageOrientation: 'from-image' });
			inputBlob = null;
			blobBytes = null;
			let canvas: HTMLCanvasElement | null = null;
			let bitmapClosed = false;
			let canvasReleased = false;

			try {
				canvas = createCanvas();
				const activeCanvas = canvas;
				if (bitmap.width > MAX_ROTATION_DIMENSION || bitmap.height > MAX_ROTATION_DIMENSION) {
					throw new Error(
						`Decoded image dimensions (${bitmap.width}x${bitmap.height}) exceed ${MAX_ROTATION_DIMENSION}x${MAX_ROTATION_DIMENSION} rotation limit.`,
					);
				}
				activeCanvas.width = bitmap.width;
				activeCanvas.height = bitmap.height;
				const context = activeCanvas.getContext('2d', { willReadFrequently: true });
				if (!context) {
					throw new Error('Could not acquire 2D canvas context for upright image rotation.');
				}
				try {
					context.drawImage(bitmap, 0, 0);
				} finally {
					bitmapClosed = true;
					bitmap.close();
				}

				const quality = mimeType === 'image/jpeg' ? 0.85 : undefined;
				let outputBlob: Blob | null = await new Promise<Blob>((resolve, reject) => {
					activeCanvas.toBlob(
						(encoded) => {
							if (!encoded) {
								reject(new Error('Canvas image re-encoding returned null output.'));
								return;
							}
							resolve(encoded);
						},
						mimeType,
						quality,
					);
				});

				canvasReleased = true;
				activeCanvas.width = 0;
				activeCanvas.height = 0;

				const outBuffer = await outputBlob.arrayBuffer();
				outputBlob = null;
				return new Uint8Array(outBuffer);
			} finally {
				if (!bitmapClosed) {
					bitmap.close();
				}
				if (canvas && !canvasReleased) {
					canvas.width = 0;
					canvas.height = 0;
				}
			}
		},
	};
}

export class MediaPipeline {
	public constructor(private readonly imageRotator: ImageRotatorPort) {}

	public async processAssets(
		assets: readonly CapturedAssetBytes[],
		targetAssetDir: PosixRelativePath,
		options?: MediaProcessOptions,
	): Promise<MediaPipelineResult> {
		if (!safeRepoTargetPath(targetAssetDir)) {
			throw new TypeError('targetAssetDir must be a safe repository relative path.');
		}

		const diagnostics: MediaDiagnostic[] = [];
		const outputAssets: GitPublishAssetEntry[] = [];
		const emittedByTargetPath = new Map<string, GitPublishAssetEntry>();
		const targetPathBySourceVaultPath: Record<string, PosixRelativePath> = {};
		const formatFileName = options?.formatAssetFileName
			?? ((vaultPath: PosixRelativePath, outputSha256: ContentSha256) =>
				computeDeterministicAssetName(posixBasename(vaultPath), outputSha256, 8));

		// Process assets strictly serially (concurrency = 1) to stay within desktop memory budgets.
		for (const asset of assets) {
			await this.processSingleAsset(
				asset.vaultPath,
				asset.bytes,
				targetAssetDir,
				formatFileName,
				diagnostics,
				outputAssets,
				emittedByTargetPath,
				targetPathBySourceVaultPath,
			);
		}

		return {
			ok: diagnostics.every((diagnostic) => diagnostic.severity !== 'blocking'),
			assets: outputAssets,
			targetPathBySourceVaultPath,
			diagnostics,
		};
	}

	public async processAssetsSeriallyFromVault(
		assetPaths: readonly PosixRelativePath[],
		readAssetBytes: (vaultPath: PosixRelativePath) => Promise<Uint8Array | null>,
		targetAssetDir: PosixRelativePath,
		options?: MediaProcessOptions,
	): Promise<SerialVaultMediaPipelineResult> {
		if (!safeRepoTargetPath(targetAssetDir)) {
			throw new TypeError('targetAssetDir must be a safe repository relative path.');
		}

		const diagnostics: MediaDiagnostic[] = [];
		const outputAssets: GitPublishAssetEntry[] = [];
		const assetPins: SnapshotAssetPin[] = [];
		const emittedByTargetPath = new Map<string, GitPublishAssetEntry>();
		const targetPathBySourceVaultPath: Record<string, PosixRelativePath> = {};
		const formatFileName = options?.formatAssetFileName
			?? ((vaultPath: PosixRelativePath, outputSha256: ContentSha256) =>
				computeDeterministicAssetName(posixBasename(vaultPath), outputSha256, 8));

		// Read, pin, and process one vault asset at a time so multi-MB source buffers are not kept simultaneously.
		for (let index = 0; index < assetPaths.length; index += 1) {
			const vaultPath = assetPaths[index];
			if (vaultPath === undefined) {
				continue;
			}
			let rawBytes = await readAssetBytes(vaultPath);
			if (rawBytes === null) {
				continue;
			}
			const assetSha256 = await sha256Bytes(rawBytes);
			assetPins.push(Object.freeze({ vaultPath, assetSha256 }));
			await this.processSingleAsset(
				vaultPath,
				rawBytes,
				targetAssetDir,
				formatFileName,
				diagnostics,
				outputAssets,
				emittedByTargetPath,
				targetPathBySourceVaultPath,
			);
			rawBytes = null;
			if (index < assetPaths.length - 1 && typeof window !== 'undefined') {
				const lastAsset = outputAssets[outputAssets.length - 1];
				const wasRotated = lastAsset?.sourceVaultPath === vaultPath
					&& lastAsset.transformKind === 'oriented-srgb-reencode';
				const yieldMs = wasRotated ? 150 : 0;
				await new Promise<void>((resolve) => {
					window.setTimeout(resolve, yieldMs);
				});
			}
		}

		return {
			ok: diagnostics.every((diagnostic) => diagnostic.severity !== 'blocking'),
			assets: outputAssets,
			targetPathBySourceVaultPath,
			diagnostics,
			assetPins,
		};
	}

	private async processSingleAsset(
		vaultPath: PosixRelativePath,
		rawBytes: Uint8Array,
		targetAssetDir: PosixRelativePath,
		formatFileName: (vaultPath: PosixRelativePath, outputSha256: ContentSha256) => string,
		diagnostics: MediaDiagnostic[],
		outputAssets: GitPublishAssetEntry[],
		emittedByTargetPath: Map<string, GitPublishAssetEntry>,
		targetPathBySourceVaultPath: Record<string, PosixRelativePath>,
	): Promise<void> {
		if (rawBytes.byteLength > MAX_ASSET_BYTES) {
			diagnostics.push({
				code: 'FILE_TOO_LARGE',
				severity: 'blocking',
				vaultPath,
				message: `Asset exceeds 10 MiB limit (${rawBytes.byteLength} bytes).`,
			});
			return;
		}

		const format = detectImageFormat(rawBytes);
		if (format === null) {
			diagnostics.push({
				code: 'UNSUPPORTED_FORMAT',
				severity: 'blocking',
				vaultPath,
				message: 'Only JPEG and PNG image assets are supported.',
			});
			return;
		}

		let orientation = 1;
		if (format === 'png') {
			const pngOrientation = parsePngExifOrientationStrict(rawBytes);
			if (!pngOrientation.ok) {
				diagnostics.push({
					code: 'MALFORMED_EXIF',
					severity: 'blocking',
					vaultPath,
					message: pngOrientation.error,
				});
				return;
			}
			orientation = pngOrientation.orientation;
		} else {
			const jpegOrientation = parseJpegExifOrientationStrict(rawBytes);
			if (!jpegOrientation.ok) {
				diagnostics.push({
					code: 'MALFORMED_EXIF',
					severity: 'blocking',
					vaultPath,
					message: jpegOrientation.error,
				});
				return;
			}
			orientation = jpegOrientation.orientation;
		}

		let outputBytes: Uint8Array;
		let transformKind: AssetTransformKind;
		let iccRetained: boolean;

		if (orientation === 1) {
			try {
				outputBytes = stripLosslessMetadata(rawBytes, format);
			} catch (error: unknown) {
				diagnostics.push({
					code: 'MALFORMED_EXIF',
					severity: 'blocking',
					vaultPath,
					message: `Lossless metadata stripping failed: ${sanitizeErrorSummary(error)}`,
				});
				return;
			}
			transformKind = 'lossless-strip';
			iccRetained = true;
		} else {
			const dimensions = format === 'png'
				? readPngDimensions(rawBytes)
				: readJpegDimensions(rawBytes);

			if (dimensions === null) {
				diagnostics.push({
					code: 'MALFORMED_EXIF',
					severity: 'blocking',
					vaultPath,
					message: 'Could not determine image dimensions for orientation rotation.',
				});
				return;
			}

			if (dimensions.width > MAX_ROTATION_DIMENSION || dimensions.height > MAX_ROTATION_DIMENSION) {
				diagnostics.push({
					code: 'DIMENSION_EXCEEDS_ROTATION_LIMIT',
					severity: 'blocking',
					vaultPath,
					message: `Oriented image (${dimensions.width}x${dimensions.height}) exceeds ${MAX_ROTATION_DIMENSION}x${MAX_ROTATION_DIMENSION} rotation limit.`,
				});
				return;
			}

			const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
			try {
				outputBytes = await this.imageRotator.rotateUpright(rawBytes, mimeType);
			} catch (error: unknown) {
				diagnostics.push({
					code: 'MALFORMED_EXIF',
					severity: 'blocking',
					vaultPath,
					message: `Oriented image rotation failed: ${sanitizeErrorSummary(error)}`,
				});
				return;
			}

			transformKind = 'oriented-srgb-reencode';
			iccRetained = false;
			diagnostics.push({
				code: 'SRGB_ICC_NOT_RETAINED',
				severity: 'advisory',
				vaultPath,
				message: 'Oriented image will be re-encoded upright to sRGB via Canvas; original ICC profile is not retained.',
			});
		}

		if (format === 'png') {
			const postScan = scanPngChunks(outputBytes);
			if (!postScan.valid || postScan.privacyChunks.length > 0) {
				diagnostics.push({
					code: 'RESIDUAL_PRIVACY_TAGS',
					severity: 'blocking',
					vaultPath,
					message: postScan.valid
						? `Residual PNG privacy chunks remained after stripping: ${postScan.privacyChunks.map((chunk) => chunk.type).join(', ')}.`
						: `Post-strip PNG verification failed: ${postScan.error ?? 'invalid PNG structure'}`,
				});
				return;
			}
		} else {
			const postScan = scanJpegStructure(outputBytes);
			if (
				!postScan.valid
				|| postScan.firstSosOffset === null
				|| postScan.strippableMarkerCount > 0
				|| postScan.hasTrailingBytesAfterEoi
			) {
				diagnostics.push({
					code: 'RESIDUAL_PRIVACY_TAGS',
					severity: 'blocking',
					vaultPath,
					message: !postScan.valid
						? `Post-strip JPEG verification failed: ${postScan.error ?? 'invalid JPEG structure'}`
						: postScan.strippableMarkerCount > 0
							? `Residual strippable JPEG metadata markers (${postScan.strippableMarkerCount}) remained after stripping.`
							: 'Residual trailing bytes remained after JPEG EOI marker.',
				});
				return;
			}
			let postMeta: unknown;
			try {
				postMeta = await exifr.parse(outputBytes.subarray(0, postScan.firstSosOffset), {
					exif: true,
					tiff: true,
					gps: true,
					xmp: true,
					iptc: true,
					icc: false,
					jfif: false,
				});
			} catch (error: unknown) {
				diagnostics.push({
					code: 'RESIDUAL_PRIVACY_TAGS',
					severity: 'blocking',
					vaultPath,
					message: `Post-strip JPEG metadata verification failed: ${sanitizeErrorSummary(error)}`,
				});
				return;
			}
			if (postMeta !== undefined && postMeta !== null) {
				if (!isPlainRecord(postMeta) || Object.keys(postMeta).length > 0) {
					diagnostics.push({
						code: 'RESIDUAL_PRIVACY_TAGS',
						severity: 'blocking',
						vaultPath,
						message: 'Residual privacy metadata tags remained in JPEG after stripping.',
					});
					return;
				}
			}
		}

		const outputSha256 = await sha256Bytes(outputBytes);
		const gitBlobSha1 = await gitBlobSha1Bytes(outputBytes);
		const deterministicName = formatFileName(vaultPath, outputSha256);
		const targetRepoPath = posixJoin(targetAssetDir, deterministicName);
		if (!safeRepoTargetPath(targetRepoPath)) {
			diagnostics.push({
				code: 'ASSET_COLLISION',
				severity: 'blocking',
				vaultPath,
				message: 'Derived target repository asset path failed safety validation.',
			});
			return;
		}

		const existing = emittedByTargetPath.get(targetRepoPath);
		if (existing) {
			if (existing.outputSha256 === outputSha256) {
				targetPathBySourceVaultPath[vaultPath] = existing.targetRepoPath;
				return;
			}
			diagnostics.push({
				code: 'ASSET_COLLISION',
				severity: 'blocking',
				vaultPath,
				message: `Target asset path "${targetRepoPath}" collided with a different asset digest.`,
			});
			return;
		}

		const entry: GitPublishAssetEntry = {
			sourceVaultPath: vaultPath,
			targetRepoPath,
			outputBytes,
			outputSha256,
			gitBlobSha1,
			transformKind,
			iccRetained,
		};
		emittedByTargetPath.set(targetRepoPath, entry);
		outputAssets.push(entry);
		targetPathBySourceVaultPath[vaultPath] = targetRepoPath;
	}
}
