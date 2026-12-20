import exifr from 'exifr';
import { transformExif } from '@uwx/exif-be-gone-web';

import type { ImageRotatorPort } from './ports';
import {
	MAX_ASSET_BYTES,
	MAX_ROTATION_DIMENSION,
	detectImageFormat,
	findJpegStartOfScanOffset,
	hasMalformedJpegExifHeader,
	hasStrippableJpegMetadataMarker,
	parsePngExifOrientationStrict,
	readJpegDimensions,
	readPngDimensions,
	scanPngChunks,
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

const EXIFR_META_WINDOW_BYTES = 262_144;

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

async function stripLosslessMetadata(
	rawBytes: Uint8Array,
	format: 'jpeg' | 'png',
): Promise<Uint8Array> {
	if (format === 'png') {
		const stripped = stripPngPrivacyChunks(rawBytes);
		if (stripped !== null) {
			return stripped;
		}
	} else if (format === 'jpeg') {
		const sosOffset = findJpegStartOfScanOffset(rawBytes);
		if (sosOffset !== null && !hasStrippableJpegMetadataMarker(rawBytes, sosOffset)) {
			const strippedHeader = await transformExif(rawBytes.subarray(0, sosOffset));
			const scanBytes = rawBytes.subarray(sosOffset);
			const combined = new Uint8Array(strippedHeader.byteLength + scanBytes.byteLength);
			combined.set(strippedHeader, 0);
			combined.set(scanBytes, strippedHeader.byteLength);
			return combined;
		}
	}
	return transformExif(rawBytes);
}

export function createBrowserCanvasImageRotator(createCanvas: () => HTMLCanvasElement): ImageRotatorPort {
	return {
		async rotateUpright(bytes: Uint8Array, mimeType: 'image/jpeg' | 'image/png'): Promise<Uint8Array> {
			const bytesCopy = new Uint8Array(bytes.byteLength);
			bytesCopy.set(bytes);
			const inputBlob = new Blob([bytesCopy], { type: mimeType });
			const bitmap = await createImageBitmap(inputBlob, { imageOrientation: 'from-image' });
			const canvas = createCanvas();

			try {
				canvas.width = bitmap.width;
				canvas.height = bitmap.height;
				const context = canvas.getContext('2d', { willReadFrequently: true });
				if (!context) {
					throw new Error('Could not acquire 2D canvas context for upright image rotation.');
				}
				context.drawImage(bitmap, 0, 0);

				const quality = mimeType === 'image/jpeg' ? 0.92 : undefined;
				const outputBlob = await new Promise<Blob>((resolve, reject) => {
					canvas.toBlob(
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

				return new Uint8Array(await outputBlob.arrayBuffer());
			} finally {
				bitmap.close();
				canvas.width = 0;
				canvas.height = 0;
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
		for (const vaultPath of assetPaths) {
			const rawBytes = await readAssetBytes(vaultPath);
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
			if (hasMalformedJpegExifHeader(rawBytes)) {
				diagnostics.push({
					code: 'MALFORMED_EXIF',
					severity: 'blocking',
					vaultPath,
					message: 'JPEG EXIF header or IFD0 structure is malformed.',
				});
				return;
			}

			const metaWindow = rawBytes.subarray(0, EXIFR_META_WINDOW_BYTES);
			let rawMeta: unknown;
			try {
				rawMeta = await exifr.parse(metaWindow, {
					exif: true,
					tiff: true,
					gps: true,
					xmp: true,
					iptc: true,
					translateValues: false,
				});
			} catch (error: unknown) {
				diagnostics.push({
					code: 'MALFORMED_EXIF',
					severity: 'blocking',
					vaultPath,
					message: `Failed to parse JPEG metadata: ${sanitizeErrorSummary(error)}`,
				});
				return;
			}

			if (rawMeta !== undefined && rawMeta !== null) {
				if (!isPlainRecord(rawMeta)) {
					diagnostics.push({
						code: 'MALFORMED_EXIF',
						severity: 'blocking',
						vaultPath,
						message: 'Parsed JPEG metadata was not a plain record.',
					});
					return;
				}
				if (Object.prototype.hasOwnProperty.call(rawMeta, 'Orientation') && rawMeta.Orientation !== undefined) {
					const rawOrientation = rawMeta.Orientation;
					if (
						typeof rawOrientation !== 'number'
						|| !Number.isInteger(rawOrientation)
						|| rawOrientation < 1
						|| rawOrientation > 8
					) {
						diagnostics.push({
							code: 'MALFORMED_EXIF',
							severity: 'blocking',
							vaultPath,
							message: 'JPEG EXIF Orientation value is invalid.',
						});
						return;
					}
					orientation = rawOrientation;
				}
			}
		}

		let outputBytes: Uint8Array;
		let transformKind: AssetTransformKind;
		let iccRetained: boolean;

		if (orientation === 1) {
			try {
				outputBytes = await stripLosslessMetadata(rawBytes, format);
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
			if (detectImageFormat(outputBytes) !== 'jpeg') {
				diagnostics.push({
					code: 'RESIDUAL_PRIVACY_TAGS',
					severity: 'blocking',
					vaultPath,
					message: 'Post-strip output is not a valid JPEG.',
				});
				return;
			}
			let postMeta: unknown;
			try {
				postMeta = await exifr.parse(outputBytes.subarray(0, EXIFR_META_WINDOW_BYTES), {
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
