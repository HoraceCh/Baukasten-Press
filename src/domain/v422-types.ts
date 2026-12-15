declare const contentSha256Brand: unique symbol;
declare const gitBlobSha1Brand: unique symbol;
declare const gitCommitSha1Brand: unique symbol;
declare const posixRelativePathBrand: unique symbol;
declare const isoUtcTimestampBrand: unique symbol;

export type ContentSha256 = string & { readonly [contentSha256Brand]: 'ContentSha256' };
export type GitBlobSha1 = string & { readonly [gitBlobSha1Brand]: 'GitBlobSha1' };
export type GitCommitSha1 = string & { readonly [gitCommitSha1Brand]: 'GitCommitSha1' };
export type PosixRelativePath = string & { readonly [posixRelativePathBrand]: 'PosixRelativePath' };
export type IsoUtcTimestamp = string & { readonly [isoUtcTimestampBrand]: 'IsoUtcTimestamp' };

export const CONTENT_SHA256_PATTERN = /^[a-f0-9]{64}$/;
export const GIT_SHA1_PATTERN = /^[a-f0-9]{40}$/;

const HEX_DIGITS = '0123456789abcdef';
const BASE64_CHUNK_SIZE = 0x8000;
const MAX_LCS_CELLS = 2_000_000;
const utf8Encoder = new TextEncoder();

function hasControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) {
			return true;
		}
	}
	return false;
}

function isValidPosixRelativePathString(value: string): boolean {
	if (value.length === 0) return false;
	if (hasControlCharacter(value)) return false;
	if (value.startsWith('/') || value.endsWith('/')) return false;
	if (value.includes('\\')) return false;
	if (/^[A-Za-z]:/.test(value)) return false;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) return false;
	if (value.includes('//')) return false;

	const segments = value.split('/');
	for (const segment of segments) {
		if (segment === '' || segment === '.' || segment === '..') {
			return false;
		}
	}
	return true;
}

function bytesToHex(bytes: Uint8Array): string {
	let hex = '';
	for (let index = 0; index < bytes.length; index += 1) {
		const byte = bytes[index] ?? 0;
		hex += HEX_DIGITS[(byte >>> 4) & 0x0f] ?? '0';
		hex += HEX_DIGITS[byte & 0x0f] ?? '0';
	}
	return hex;
}

export function isContentSha256(value: unknown): value is ContentSha256 {
	return typeof value === 'string' && CONTENT_SHA256_PATTERN.test(value);
}

export function asContentSha256(value: unknown): ContentSha256 {
	if (!isContentSha256(value)) {
		throw new TypeError('Expected a 64-character lowercase hex SHA-256 digest');
	}
	return value;
}

export function isGitBlobSha1(value: unknown): value is GitBlobSha1 {
	return typeof value === 'string' && GIT_SHA1_PATTERN.test(value);
}

export function asGitBlobSha1(value: unknown): GitBlobSha1 {
	if (!isGitBlobSha1(value)) {
		throw new TypeError('Expected a 40-character lowercase hex Git blob SHA-1 digest');
	}
	return value;
}

export function isGitCommitSha1(value: unknown): value is GitCommitSha1 {
	return typeof value === 'string' && GIT_SHA1_PATTERN.test(value);
}

export function asGitCommitSha1(value: unknown): GitCommitSha1 {
	if (!isGitCommitSha1(value)) {
		throw new TypeError('Expected a 40-character lowercase hex Git commit SHA-1 digest');
	}
	return value;
}

export function isPosixRelativePath(value: unknown): value is PosixRelativePath {
	return typeof value === 'string' && isValidPosixRelativePathString(value);
}

export function asPosixRelativePath(value: unknown): PosixRelativePath {
	if (typeof value !== 'string') {
		throw new TypeError('Expected a relative POSIX path string');
	}
	const normalized = value.normalize('NFC');
	if (!isValidPosixRelativePathString(normalized)) {
		throw new TypeError('Expected a clean relative POSIX path without traversal, drive letters, URI schemes, or control characters');
	}
	return normalized as PosixRelativePath;
}

export function isIsoUtcTimestamp(value: unknown): value is IsoUtcTimestamp {
	if (typeof value !== 'string' || value.length === 0) {
		return false;
	}
	const parsed = new Date(value);
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

export function asIsoUtcTimestamp(value: unknown): IsoUtcTimestamp {
	if (!isIsoUtcTimestamp(value)) {
		throw new TypeError('Expected a strict UTC ISO-8601 timestamp');
	}
	return value;
}

export async function sha256Bytes(bytes: Uint8Array): Promise<ContentSha256> {
	if (!(bytes instanceof Uint8Array)) {
		throw new TypeError('sha256Bytes requires a Uint8Array input');
	}
	const bufferCopy = new Uint8Array(bytes.byteLength);
	bufferCopy.set(bytes);
	const digest = await crypto.subtle.digest('SHA-256', bufferCopy);
	return bytesToHex(new Uint8Array(digest)) as ContentSha256;
}

export async function sha256Text(text: string): Promise<ContentSha256> {
	if (typeof text !== 'string') {
		throw new TypeError('sha256Text requires a string input');
	}
	const digest = await crypto.subtle.digest('SHA-256', utf8Encoder.encode(text));
	return bytesToHex(new Uint8Array(digest)) as ContentSha256;
}

export async function gitBlobSha1Bytes(bytes: Uint8Array): Promise<GitBlobSha1> {
	if (!(bytes instanceof Uint8Array)) {
		throw new TypeError('gitBlobSha1Bytes requires a Uint8Array input');
	}
	const header = utf8Encoder.encode(`blob ${bytes.byteLength}\0`);
	const payload = new Uint8Array(header.byteLength + bytes.byteLength);
	payload.set(header, 0);
	payload.set(bytes, header.byteLength);
	const digest = await crypto.subtle.digest('SHA-1', payload);
	return bytesToHex(new Uint8Array(digest)) as GitBlobSha1;
}

export async function gitBlobSha1Text(lfNormalizedText: string): Promise<GitBlobSha1> {
	if (typeof lfNormalizedText !== 'string') {
		throw new TypeError('gitBlobSha1Text requires a string input');
	}
	return gitBlobSha1Bytes(utf8Encoder.encode(lfNormalizedText));
}

export function normalizeLfText(raw: string): string {
	if (typeof raw !== 'string') {
		throw new TypeError('normalizeLfText requires a string input');
	}
	const withoutBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
	return withoutBom.replace(/\r\n?/g, '\n');
}

export function bytesToBase64(bytes: Uint8Array): string {
	if (!(bytes instanceof Uint8Array)) {
		throw new TypeError('bytesToBase64 requires a Uint8Array input');
	}
	if (bytes.byteLength === 0) {
		return '';
	}
	const chunks: string[] = [];
	for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_SIZE) {
		const slice = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
		chunks.push(String.fromCharCode(...slice));
	}
	return btoa(chunks.join(''));
}

export function base64ToBytes(base64: string): Uint8Array {
	if (typeof base64 !== 'string') {
		throw new TypeError('base64ToBytes requires a string input');
	}
	const cleaned = base64.replace(/\s+/g, '');
	if (cleaned.length === 0) {
		return new Uint8Array(0);
	}
	const binary = atob(cleaned);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

export interface DiffLine {
	readonly kind: 'context' | 'add' | 'remove';
	readonly text: string;
}

function splitDiffLines(text: string): readonly string[] {
	if (text.length === 0) {
		return [];
	}
	return text.replace(/\r\n?/g, '\n').split('\n');
}

export function computeLineDiff(remoteText: string, localText: string): readonly DiffLine[] {
	if (typeof remoteText !== 'string' || typeof localText !== 'string') {
		throw new TypeError('computeLineDiff requires string inputs');
	}
	const remoteLines = splitDiffLines(remoteText);
	const localLines = splitDiffLines(localText);

	const prefix: DiffLine[] = [];
	let start = 0;
	let remoteEnd = remoteLines.length;
	let localEnd = localLines.length;

	while (start < remoteEnd && start < localEnd) {
		const remoteLine = remoteLines[start];
		const localLine = localLines[start];
		if (remoteLine === undefined || localLine === undefined || remoteLine !== localLine) {
			break;
		}
		prefix.push({ kind: 'context', text: remoteLine });
		start += 1;
	}

	const suffix: DiffLine[] = [];
	while (remoteEnd > start && localEnd > start) {
		const remoteLine = remoteLines[remoteEnd - 1];
		const localLine = localLines[localEnd - 1];
		if (remoteLine === undefined || localLine === undefined || remoteLine !== localLine) {
			break;
		}
		suffix.push({ kind: 'context', text: remoteLine });
		remoteEnd -= 1;
		localEnd -= 1;
	}
	suffix.reverse();

	const middle: DiffLine[] = [];
	const remoteMidLen = remoteEnd - start;
	const localMidLen = localEnd - start;

	if (remoteMidLen === 0) {
		for (let j = start; j < localEnd; j += 1) {
			middle.push({ kind: 'add', text: localLines[j] ?? '' });
		}
	} else if (localMidLen === 0) {
		for (let i = start; i < remoteEnd; i += 1) {
			middle.push({ kind: 'remove', text: remoteLines[i] ?? '' });
		}
	} else if (remoteMidLen * localMidLen > MAX_LCS_CELLS) {
		for (let i = start; i < remoteEnd; i += 1) {
			middle.push({ kind: 'remove', text: remoteLines[i] ?? '' });
		}
		for (let j = start; j < localEnd; j += 1) {
			middle.push({ kind: 'add', text: localLines[j] ?? '' });
		}
	} else {
		const stride = localMidLen + 1;
		const dp = new Int32Array((remoteMidLen + 1) * stride);

		for (let i = remoteMidLen - 1; i >= 0; i -= 1) {
			const remoteLine = remoteLines[start + i];
			for (let j = localMidLen - 1; j >= 0; j -= 1) {
				const localLine = localLines[start + j];
				const cell = i * stride + j;
				if (remoteLine === localLine) {
					dp[cell] = (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1;
				} else {
					const down = dp[(i + 1) * stride + j] ?? 0;
					const right = dp[i * stride + (j + 1)] ?? 0;
					dp[cell] = down >= right ? down : right;
				}
			}
		}

		let i = 0;
		let j = 0;
		while (i < remoteMidLen && j < localMidLen) {
			const remoteLine = remoteLines[start + i] ?? '';
			const localLine = localLines[start + j] ?? '';
			if (remoteLine === localLine) {
				middle.push({ kind: 'context', text: remoteLine });
				i += 1;
				j += 1;
			} else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
				middle.push({ kind: 'remove', text: remoteLine });
				i += 1;
			} else {
				middle.push({ kind: 'add', text: localLine });
				j += 1;
			}
		}
		while (i < remoteMidLen) {
			middle.push({ kind: 'remove', text: remoteLines[start + i] ?? '' });
			i += 1;
		}
		while (j < localMidLen) {
			middle.push({ kind: 'add', text: localLines[start + j] ?? '' });
			j += 1;
		}
	}

	return [...prefix, ...middle, ...suffix];
}
