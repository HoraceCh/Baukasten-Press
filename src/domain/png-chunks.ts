export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_ROTATION_DIMENSION = 4096;

const PNG_SIGNATURE: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PRIVACY_PNG_CHUNKS: ReadonlySet<string> = new Set([
	'tEXt',
	'iTXt',
	'zTXt',
	'tIME',
	'eXIf',
	'dSIG',
]);

const CRC32_TABLE: Uint32Array = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) {
			c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

function u8(bytes: Uint8Array, offset: number): number {
	return bytes[offset] ?? 0;
}

function u16BE(bytes: Uint8Array, offset: number): number {
	return ((u8(bytes, offset) << 8) | u8(bytes, offset + 1)) >>> 0;
}

function u16LE(bytes: Uint8Array, offset: number): number {
	return (u8(bytes, offset) | (u8(bytes, offset + 1) << 8)) >>> 0;
}

function u32BE(bytes: Uint8Array, offset: number): number {
	return (
		((u8(bytes, offset) << 24)
			| (u8(bytes, offset + 1) << 16)
			| (u8(bytes, offset + 2) << 8)
			| u8(bytes, offset + 3))
		>>> 0
	);
}

function u32LE(bytes: Uint8Array, offset: number): number {
	return (
		(u8(bytes, offset)
			| (u8(bytes, offset + 1) << 8)
			| (u8(bytes, offset + 2) << 16)
			| (u8(bytes, offset + 3) << 24))
		>>> 0
	);
}

function isAsciiLetter(code: number): boolean {
	return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isPngSignature(bytes: Uint8Array): boolean {
	if (bytes.byteLength < PNG_SIGNATURE.length) {
		return false;
	}
	for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
		if (bytes[index] !== PNG_SIGNATURE[index]) {
			return false;
		}
	}
	return true;
}

export function computeCrc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let index = 0; index < bytes.byteLength; index += 1) {
		const tableValue = CRC32_TABLE[(crc ^ u8(bytes, index)) & 0xff] ?? 0;
		crc = (tableValue ^ (crc >>> 8)) >>> 0;
	}
	return (crc ^ 0xffffffff) >>> 0;
}

export function detectImageFormat(bytes: Uint8Array): 'jpeg' | 'png' | null {
	if (isPngSignature(bytes)) {
		return 'png';
	}
	if (bytes.byteLength >= 3 && u8(bytes, 0) === 0xff && u8(bytes, 1) === 0xd8 && u8(bytes, 2) === 0xff) {
		return 'jpeg';
	}
	return null;
}

export interface PngChunkInfo {
	readonly type: string;
	readonly length: number;
	readonly dataOffset: number;
}

export interface PngChunkScanResult {
	readonly valid: boolean;
	readonly width: number | null;
	readonly height: number | null;
	readonly chunks: readonly PngChunkInfo[];
	readonly privacyChunks: readonly PngChunkInfo[];
	readonly hasExifChunk: boolean;
	readonly hasIccpChunk: boolean;
	readonly error?: string;
}

function failPngScan(
	error: string,
	chunks: readonly PngChunkInfo[] = [],
	privacyChunks: readonly PngChunkInfo[] = [],
	hasExifChunk = false,
	hasIccpChunk = false,
): PngChunkScanResult {
	return {
		valid: false,
		width: null,
		height: null,
		chunks,
		privacyChunks,
		hasExifChunk,
		hasIccpChunk,
		error,
	};
}

export function scanPngChunks(bytes: Uint8Array): PngChunkScanResult {
	if (!isPngSignature(bytes)) {
		return failPngScan('Missing or invalid PNG signature.');
	}

	const chunks: PngChunkInfo[] = [];
	const privacyChunks: PngChunkInfo[] = [];
	let hasExifChunk = false;
	let hasIccpChunk = false;
	let width: number | null = null;
	let height: number | null = null;
	let ihdrCount = 0;
	let idatCount = 0;
	let idatPhaseEnded = false;
	let sawIend = false;
	let offset = PNG_SIGNATURE.length;

	while (offset < bytes.byteLength) {
		if (sawIend) {
			return failPngScan('Trailing bytes found after PNG IEND chunk.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
		}
		if (offset + 12 > bytes.byteLength) {
			return failPngScan('Truncated PNG chunk header.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
		}

		const length = u32BE(bytes, offset);
		if (length > 0x7fffffff || offset + 12 + length > bytes.byteLength) {
			return failPngScan('PNG chunk length exceeds available bytes.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
		}

		let chunkType = '';
		for (let i = 0; i < 4; i += 1) {
			const code = u8(bytes, offset + 4 + i);
			if (!isAsciiLetter(code)) {
				return failPngScan('PNG chunk type contains non-ASCII-letter bytes.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
			}
			chunkType += String.fromCharCode(code);
		}

		const dataOffset = offset + 8;
		const crcStart = offset + 4;
		const crcEnd = dataOffset + length;
		const expectedCrc = u32BE(bytes, crcEnd);
		const actualCrc = computeCrc32(bytes.subarray(crcStart, crcEnd));
		if (expectedCrc !== actualCrc) {
			return failPngScan(`PNG chunk "${chunkType}" CRC-32 mismatch.`, chunks, privacyChunks, hasExifChunk, hasIccpChunk);
		}

		const info: PngChunkInfo = { type: chunkType, length, dataOffset };
		chunks.push(info);

		if (chunks.length === 1 && chunkType !== 'IHDR') {
			return failPngScan('PNG must start with an IHDR chunk.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
		}

		if (chunkType === 'IHDR') {
			ihdrCount += 1;
			if (ihdrCount > 1 || length !== 13) {
				return failPngScan('PNG IHDR chunk is duplicated or has invalid length.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
			}
			const parsedWidth = u32BE(bytes, dataOffset);
			const parsedHeight = u32BE(bytes, dataOffset + 4);
			if (parsedWidth === 0 || parsedWidth > 0x7fffffff || parsedHeight === 0 || parsedHeight > 0x7fffffff) {
				return failPngScan('PNG IHDR dimensions are invalid.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
			}
			width = parsedWidth;
			height = parsedHeight;
		} else if (chunkType === 'IDAT') {
			if (idatPhaseEnded) {
				return failPngScan('PNG IDAT chunks are non-contiguous.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
			}
			idatCount += 1;
		} else {
			if (idatCount > 0) {
				idatPhaseEnded = true;
			}
			if (chunkType === 'IEND') {
				if (length !== 0) {
					return failPngScan('PNG IEND chunk must have zero length.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
				}
				sawIend = true;
			}
		}

		if (PRIVACY_PNG_CHUNKS.has(chunkType)) {
			privacyChunks.push(info);
			if (chunkType === 'eXIf') {
				hasExifChunk = true;
			}
		}
		if (chunkType === 'iCCP') {
			hasIccpChunk = true;
		}

		offset = crcEnd + 4;
	}

	if (ihdrCount !== 1 || idatCount < 1 || !sawIend) {
		return failPngScan('PNG is missing required IHDR, IDAT, or IEND chunks.', chunks, privacyChunks, hasExifChunk, hasIccpChunk);
	}

	return {
		valid: true,
		width,
		height,
		chunks,
		privacyChunks,
		hasExifChunk,
		hasIccpChunk,
	};
}

export function readPngDimensions(bytes: Uint8Array): { readonly width: number; readonly height: number } | null {
	const scan = scanPngChunks(bytes);
	if (!scan.valid || scan.width === null || scan.height === null) {
		return null;
	}
	return { width: scan.width, height: scan.height };
}

export function stripPngPrivacyChunks(bytes: Uint8Array): Uint8Array | null {
	const scan = scanPngChunks(bytes);
	if (!scan.valid) {
		return null;
	}

	let totalLength = PNG_SIGNATURE.length;
	for (const chunk of scan.chunks) {
		if (!PRIVACY_PNG_CHUNKS.has(chunk.type)) {
			totalLength += 12 + chunk.length;
		}
	}

	const output = new Uint8Array(totalLength);
	output.set(bytes.subarray(0, PNG_SIGNATURE.length), 0);
	let writeOffset = PNG_SIGNATURE.length;
	for (const chunk of scan.chunks) {
		if (PRIVACY_PNG_CHUNKS.has(chunk.type)) {
			continue;
		}
		const chunkStart = chunk.dataOffset - 8;
		const chunkEnd = chunk.dataOffset + chunk.length + 4;
		output.set(bytes.subarray(chunkStart, chunkEnd), writeOffset);
		writeOffset += chunkEnd - chunkStart;
	}
	return output;
}

function isJpegSofMarker(marker: number): boolean {
	return (
		(marker >= 0xc0 && marker <= 0xc3)
		|| (marker >= 0xc5 && marker <= 0xc7)
		|| (marker >= 0xc9 && marker <= 0xcb)
		|| (marker >= 0xcd && marker <= 0xcf)
	);
}

function isJpegStandaloneMarker(marker: number): boolean {
	return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9);
}

export function readJpegDimensions(bytes: Uint8Array): { readonly width: number; readonly height: number } | null {
	const scan = scanJpegStructure(bytes);
	if (!scan.valid || scan.width === null || scan.height === null) {
		return null;
	}
	return { width: scan.width, height: scan.height };
}

type TiffOrientationParseResult =
	| { readonly ok: true; readonly orientation: number }
	| { readonly ok: false; readonly error: string };

function parseTiffExifOrientationStrict(tiffBytes: Uint8Array): TiffOrientationParseResult {
	if (tiffBytes.byteLength < 8) {
		return { ok: false, error: 'TIFF EXIF header is truncated.' };
	}

	const b0 = u8(tiffBytes, 0);
	const b1 = u8(tiffBytes, 1);
	const b2 = u8(tiffBytes, 2);
	const b3 = u8(tiffBytes, 3);

	let littleEndian: boolean;
	if (b0 === 0x49 && b1 === 0x49 && b2 === 0x2a && b3 === 0x00) {
		littleEndian = true;
	} else if (b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && b3 === 0x2a) {
		littleEndian = false;
	} else {
		return { ok: false, error: 'TIFF EXIF byte-order marker or magic number is invalid.' };
	}

	const readU16 = littleEndian ? u16LE : u16BE;
	const readU32 = littleEndian ? u32LE : u32BE;

	const ifd0Offset = readU32(tiffBytes, 4);
	if (ifd0Offset < 8 || ifd0Offset + 2 > tiffBytes.byteLength) {
		return { ok: false, error: 'TIFF IFD0 offset is out of bounds.' };
	}

	const entryCount = readU16(tiffBytes, ifd0Offset);
	const entriesEnd = ifd0Offset + 2 + entryCount * 12;
	if (entriesEnd > tiffBytes.byteLength) {
		return { ok: false, error: 'TIFF IFD0 entry count exceeds available bytes.' };
	}

	let orientation: number | null = null;
	for (let index = 0; index < entryCount; index += 1) {
		const entryOffset = ifd0Offset + 2 + index * 12;
		const tag = readU16(tiffBytes, entryOffset);
		if (tag === 0x0112) {
			if (orientation !== null) {
				return { ok: false, error: 'Duplicate EXIF Orientation tags in IFD0.' };
			}
			const fieldType = readU16(tiffBytes, entryOffset + 2);
			const count = readU32(tiffBytes, entryOffset + 4);
			if (fieldType !== 3 || count !== 1) {
				return { ok: false, error: 'EXIF Orientation tag must be a single SHORT value.' };
			}
			const value = readU16(tiffBytes, entryOffset + 8);
			if (value < 1 || value > 8) {
				return { ok: false, error: 'EXIF Orientation value is outside valid range 1..8.' };
			}
			orientation = value;
		}
	}

	return { ok: true, orientation: orientation ?? 1 };
}

const JPEG_ICC_PROFILE_PREFIX: readonly number[] = [
	0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
];

function isJpegIccProfileApp2(bytes: Uint8Array, payloadStart: number, payloadLength: number): boolean {
	if (payloadLength < JPEG_ICC_PROFILE_PREFIX.length + 3) {
		return false;
	}
	for (let index = 0; index < JPEG_ICC_PROFILE_PREFIX.length; index += 1) {
		if (u8(bytes, payloadStart + index) !== JPEG_ICC_PROFILE_PREFIX[index]) {
			return false;
		}
	}
	const chunkNumber = u8(bytes, payloadStart + JPEG_ICC_PROFILE_PREFIX.length);
	const chunkCount = u8(bytes, payloadStart + JPEG_ICC_PROFILE_PREFIX.length + 1);
	return chunkNumber >= 1 && chunkCount >= 1 && chunkNumber <= chunkCount;
}

function isStrippableJpegSegmentMarker(
	marker: number,
	bytes: Uint8Array,
	payloadStart: number,
	payloadLength: number,
): boolean {
	if (marker === 0xe1) {
		return true;
	}
	if (marker === 0xe2) {
		return !isJpegIccProfileApp2(bytes, payloadStart, payloadLength);
	}
	return (marker >= 0xe3 && marker <= 0xed) || marker === 0xef || marker === 0xfe;
}

function isPreservedJpegSegmentMarker(
	marker: number,
	bytes: Uint8Array,
	payloadStart: number,
	payloadLength: number,
): boolean {
	if (marker === 0xe2) {
		return isJpegIccProfileApp2(bytes, payloadStart, payloadLength);
	}
	return (
		marker === 0xe0
		|| marker === 0xee
		|| marker === 0xdb
		|| marker === 0xc4
		|| marker === 0xdd
		|| marker === 0xcc
		|| marker === 0xdc
		|| marker === 0xde
		|| marker === 0xdf
	);
}

export interface JpegByteRange {
	readonly start: number;
	readonly end: number;
}

export interface JpegScanResult {
	readonly valid: boolean;
	readonly width: number | null;
	readonly height: number | null;
	readonly orientation: number;
	readonly firstSosOffset: number | null;
	readonly eoiEndOffset: number | null;
	readonly hasTrailingBytesAfterEoi: boolean;
	readonly strippableMarkerCount: number;
	readonly keptRanges: readonly JpegByteRange[];
	readonly error?: string;
}

function failJpegScan(error: string): JpegScanResult {
	return {
		valid: false,
		width: null,
		height: null,
		orientation: 1,
		firstSosOffset: null,
		eoiEndOffset: null,
		hasTrailingBytesAfterEoi: false,
		strippableMarkerCount: 0,
		keptRanges: [],
		error,
	};
}

function appendKeptRange(ranges: JpegByteRange[], start: number, end: number): void {
	if (end <= start) {
		return;
	}
	const prev = ranges[ranges.length - 1];
	if (prev !== undefined && prev.end === start) {
		ranges[ranges.length - 1] = { start: prev.start, end };
		return;
	}
	ranges.push({ start, end });
}

export function scanJpegStructure(bytes: Uint8Array): JpegScanResult {
	if (bytes.byteLength < 4 || u8(bytes, 0) !== 0xff || u8(bytes, 1) !== 0xd8) {
		return failJpegScan('Missing or invalid JPEG SOI signature.');
	}

	const keptRanges: JpegByteRange[] = [];
	appendKeptRange(keptRanges, 0, 2);

	let offset = 2;
	let sawSof = false;
	let sawSos = false;
	let width: number | null = null;
	let height: number | null = null;
	let firstSosOffset: number | null = null;
	let exifApp1Count = 0;
	let orientation = 1;
	let strippableMarkerCount = 0;

	while (offset < bytes.byteLength) {
		if (u8(bytes, offset) !== 0xff) {
			return failJpegScan('Expected JPEG marker prefix 0xFF.');
		}
		const markerStart = offset;
		while (offset < bytes.byteLength && u8(bytes, offset) === 0xff) {
			offset += 1;
		}
		if (offset >= bytes.byteLength) {
			return failJpegScan('Unexpected EOF after JPEG marker prefix.');
		}
		const marker = u8(bytes, offset);
		offset += 1;

		if (marker === 0x00) {
			return failJpegScan('Unexpected stuffed 0xFF 0x00 byte outside JPEG entropy scan.');
		}
		if (marker === 0xd8) {
			return failJpegScan('Unexpected nested JPEG SOI marker.');
		}

		if (marker === 0xd9) {
			if (!sawSof || !sawSos) {
				return failJpegScan('JPEG reached EOI before required SOF and SOS markers.');
			}
			appendKeptRange(keptRanges, markerStart, offset);
			return {
				valid: true,
				width,
				height,
				orientation,
				firstSosOffset,
				eoiEndOffset: offset,
				hasTrailingBytesAfterEoi: offset < bytes.byteLength,
				strippableMarkerCount,
				keptRanges,
			};
		}

		if (isJpegStandaloneMarker(marker)) {
			appendKeptRange(keptRanges, markerStart, offset);
			continue;
		}

		if (offset + 2 > bytes.byteLength) {
			return failJpegScan('Truncated JPEG segment length.');
		}
		const segmentLength = u16BE(bytes, offset);
		if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) {
			return failJpegScan('JPEG segment length is invalid or exceeds available bytes.');
		}

		const payloadStart = offset + 2;
		const payloadLength = segmentLength - 2;
		const segmentEnd = offset + segmentLength;

		if (isJpegSofMarker(marker)) {
			if (segmentLength < 8) {
				return failJpegScan('JPEG SOF segment is truncated.');
			}
			const sofHeight = u16BE(bytes, offset + 3);
			const sofWidth = u16BE(bytes, offset + 5);
			if (sofWidth === 0 || sofHeight === 0) {
				return failJpegScan('JPEG SOF dimensions are invalid.');
			}
			width = width === null ? sofWidth : Math.max(width, sofWidth);
			height = height === null ? sofHeight : Math.max(height, sofHeight);
			sawSof = true;
			appendKeptRange(keptRanges, markerStart, segmentEnd);
			offset = segmentEnd;
			continue;
		}

		if (marker === 0xda) {
			if (!sawSof) {
				return failJpegScan('JPEG SOS marker appeared before SOF marker.');
			}
			if (segmentLength < 6) {
				return failJpegScan('JPEG SOS header is truncated.');
			}
			if (firstSosOffset === null) {
				firstSosOffset = markerStart;
			}
			sawSos = true;

			let scanPos = segmentEnd;
			let nextMarkerOffset = -1;
			while (scanPos < bytes.byteLength) {
				if (u8(bytes, scanPos) !== 0xff) {
					scanPos += 1;
					continue;
				}
				const ffStart = scanPos;
				scanPos += 1;
				if (scanPos >= bytes.byteLength) {
					return failJpegScan('Unexpected EOF inside JPEG entropy scan.');
				}
				const next = u8(bytes, scanPos);
				if (next === 0x00) {
					scanPos += 1;
					continue;
				}
				if (next >= 0xd0 && next <= 0xd7) {
					scanPos += 1;
					continue;
				}
				if (next === 0xff) {
					while (scanPos < bytes.byteLength && u8(bytes, scanPos) === 0xff) {
						scanPos += 1;
					}
					if (scanPos >= bytes.byteLength) {
						return failJpegScan('Unexpected EOF after fill bytes in JPEG entropy scan.');
					}
					const code = u8(bytes, scanPos);
					if (code === 0x00) {
						return failJpegScan('Invalid 0xFF fill sequence followed by 0x00 in JPEG entropy scan.');
					}
					if (code >= 0xd0 && code <= 0xd7) {
						scanPos += 1;
						continue;
					}
					nextMarkerOffset = ffStart;
					break;
				}
				nextMarkerOffset = ffStart;
				break;
			}

			if (nextMarkerOffset < 0) {
				return failJpegScan('JPEG entropy scan reached EOF without terminating marker.');
			}
			appendKeptRange(keptRanges, markerStart, nextMarkerOffset);
			offset = nextMarkerOffset;
			continue;
		}

		if (marker === 0xe1) {
			if (
				payloadLength >= 4
				&& u8(bytes, payloadStart) === 0x45
				&& u8(bytes, payloadStart + 1) === 0x78
				&& u8(bytes, payloadStart + 2) === 0x69
				&& u8(bytes, payloadStart + 3) === 0x66
			) {
				if (
					payloadLength < 6
					|| u8(bytes, payloadStart + 4) !== 0x00
					|| u8(bytes, payloadStart + 5) !== 0x00
				) {
					return failJpegScan('Malformed JPEG APP1 Exif header.');
				}
				exifApp1Count += 1;
				if (exifApp1Count > 1) {
					return failJpegScan('Duplicate JPEG APP1 Exif segments are not permitted.');
				}
				const tiffBytes = bytes.subarray(payloadStart + 6, segmentEnd);
				const parsed = parseTiffExifOrientationStrict(tiffBytes);
				if (!parsed.ok) {
					return failJpegScan(parsed.error);
				}
				orientation = parsed.orientation;
			}
			strippableMarkerCount += 1;
			offset = segmentEnd;
			continue;
		}

		if (isStrippableJpegSegmentMarker(marker, bytes, payloadStart, payloadLength)) {
			strippableMarkerCount += 1;
		} else if (isPreservedJpegSegmentMarker(marker, bytes, payloadStart, payloadLength)) {
			appendKeptRange(keptRanges, markerStart, segmentEnd);
		} else {
			return failJpegScan(`Unsupported or reserved JPEG marker 0x${marker.toString(16).toUpperCase().padStart(2, '0')}.`);
		}
		offset = segmentEnd;
	}

	return failJpegScan('JPEG stream reached unexpected EOF without EOI marker.');
}

export function parseJpegExifOrientationStrict(bytes: Uint8Array): TiffOrientationParseResult {
	const scan = scanJpegStructure(bytes);
	if (!scan.valid) {
		return { ok: false, error: scan.error ?? 'Invalid JPEG structure.' };
	}
	return { ok: true, orientation: scan.orientation };
}

export function stripJpegMetadataLossless(bytes: Uint8Array): Uint8Array | null {
	const scan = scanJpegStructure(bytes);
	if (!scan.valid) {
		return null;
	}

	let totalLength = 0;
	for (const range of scan.keptRanges) {
		totalLength += range.end - range.start;
	}

	const output = new Uint8Array(totalLength);
	let writeOffset = 0;
	for (const range of scan.keptRanges) {
		output.set(bytes.subarray(range.start, range.end), writeOffset);
		writeOffset += range.end - range.start;
	}
	return output;
}

export function findJpegStartOfScanOffset(bytes: Uint8Array): number | null {
	const scan = scanJpegStructure(bytes);
	return scan.valid ? scan.firstSosOffset : null;
}

export function hasStrippableJpegMetadataMarker(bytes: Uint8Array, startOffset: number): boolean {
	for (let index = startOffset; index < bytes.byteLength - 1; index += 1) {
		if (u8(bytes, index) === 0xff) {
			const next = u8(bytes, index + 1);
			if ((next >= 0xe1 && next <= 0xed) || next === 0xef || next === 0xfe) {
				return true;
			}
		}
	}
	return false;
}

export function hasMalformedJpegExifHeader(bytes: Uint8Array): boolean {
	return !parseJpegExifOrientationStrict(bytes).ok;
}

export function parsePngExifOrientationStrict(bytes: Uint8Array): TiffOrientationParseResult {
	const scan = scanPngChunks(bytes);
	if (!scan.valid) {
		return { ok: false, error: scan.error ?? 'Invalid PNG structure.' };
	}

	const exifChunks = scan.chunks.filter((chunk) => chunk.type === 'eXIf');
	if (exifChunks.length === 0) {
		return { ok: true, orientation: 1 };
	}
	if (exifChunks.length > 1) {
		return { ok: false, error: 'PNG contains multiple eXIf chunks.' };
	}
	const exifChunk = exifChunks[0];
	if (!exifChunk) {
		return { ok: true, orientation: 1 };
	}
	const payload = bytes.subarray(exifChunk.dataOffset, exifChunk.dataOffset + exifChunk.length);
	return parseTiffExifOrientationStrict(payload);
}
