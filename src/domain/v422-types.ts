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

function uint32ToHex(value: number): string {
	let hex = '';
	for (let shift = 28; shift >= 0; shift -= 4) {
		hex += HEX_DIGITS[(value >>> shift) & 0x0f] ?? '0';
	}
	return hex;
}

const SHA256_K = new Int32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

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

function sha256ZeroCopy(bytes: Uint8Array): ContentSha256 {
	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	const w = new Int32Array(64);
	const block = new Uint8Array(64);

	const processBlock = (src: Uint8Array, offset: number): void => {
		for (let i = 0; i < 16; i += 1) {
			const base = offset + i * 4;
			w[i] = ((src[base] ?? 0) << 24)
				| ((src[base + 1] ?? 0) << 16)
				| ((src[base + 2] ?? 0) << 8)
				| (src[base + 3] ?? 0);
		}
		for (let i = 16; i < 64; i += 1) {
			const w15 = w[i - 15] ?? 0;
			const w2 = w[i - 2] ?? 0;
			const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
			const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
			w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) | 0;
		}

		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;

		for (let i = 0; i < 64; i += 1) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) | 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) | 0;

			h = g;
			g = f;
			f = e;
			e = (d + temp1) | 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) | 0;
		}

		h0 = (h0 + a) | 0;
		h1 = (h1 + b) | 0;
		h2 = (h2 + c) | 0;
		h3 = (h3 + d) | 0;
		h4 = (h4 + e) | 0;
		h5 = (h5 + f) | 0;
		h6 = (h6 + g) | 0;
		h7 = (h7 + h) | 0;
	};

	let offset = 0;
	const len = bytes.byteLength;
	while (offset + 64 <= len) {
		processBlock(bytes, offset);
		offset += 64;
	}

	let rem = len - offset;
	if (rem > 0) {
		block.set(bytes.subarray(offset), 0);
	}
	block[rem] = 0x80;
	rem += 1;
	if (rem > 56) {
		block.fill(0, rem, 64);
		processBlock(block, 0);
		rem = 0;
	}
	block.fill(0, rem, 56);

	const highBits = Math.floor(len / 0x20000000) >>> 0;
	const lowBits = (len << 3) >>> 0;
	block[56] = (highBits >>> 24) & 0xff;
	block[57] = (highBits >>> 16) & 0xff;
	block[58] = (highBits >>> 8) & 0xff;
	block[59] = highBits & 0xff;
	block[60] = (lowBits >>> 24) & 0xff;
	block[61] = (lowBits >>> 16) & 0xff;
	block[62] = (lowBits >>> 8) & 0xff;
	block[63] = lowBits & 0xff;
	processBlock(block, 0);

	return (
		uint32ToHex(h0 >>> 0)
		+ uint32ToHex(h1 >>> 0)
		+ uint32ToHex(h2 >>> 0)
		+ uint32ToHex(h3 >>> 0)
		+ uint32ToHex(h4 >>> 0)
		+ uint32ToHex(h5 >>> 0)
		+ uint32ToHex(h6 >>> 0)
		+ uint32ToHex(h7 >>> 0)
	) as ContentSha256;
}

export function sha256Bytes(bytes: Uint8Array): Promise<ContentSha256> {
	if (!(bytes instanceof Uint8Array)) {
		return Promise.reject(new TypeError('sha256Bytes requires a Uint8Array input'));
	}
	return Promise.resolve(sha256ZeroCopy(bytes));
}

export function sha256Text(text: string): Promise<ContentSha256> {
	if (typeof text !== 'string') {
		return Promise.reject(new TypeError('sha256Text requires a string input'));
	}
	return Promise.resolve(sha256ZeroCopy(utf8Encoder.encode(text)));
}

export function sha256TextSync(text: string): ContentSha256 {
	if (typeof text !== 'string') {
		throw new TypeError('sha256TextSync requires a string input');
	}
	return sha256ZeroCopy(utf8Encoder.encode(text));
}

function sha1StreamingGitBlob(header: Uint8Array, body: Uint8Array): GitBlobSha1 {
	let h0 = 0x67452301;
	let h1 = 0xefcdab89;
	let h2 = 0x98badcfe;
	let h3 = 0x10325476;
	let h4 = 0xc3d2e1f0;

	const w = new Int32Array(80);
	const block = new Uint8Array(64);
	let blockLen = 0;

	const processBlock = (src: Uint8Array, offset: number): void => {
		for (let i = 0; i < 16; i += 1) {
			const base = offset + i * 4;
			w[i] = ((src[base] ?? 0) << 24)
				| ((src[base + 1] ?? 0) << 16)
				| ((src[base + 2] ?? 0) << 8)
				| (src[base + 3] ?? 0);
		}
		for (let i = 16; i < 80; i += 1) {
			const x = (w[i - 3] ?? 0) ^ (w[i - 8] ?? 0) ^ (w[i - 14] ?? 0) ^ (w[i - 16] ?? 0);
			w[i] = (x << 1) | (x >>> 31);
		}

		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;

		for (let i = 0; i < 80; i += 1) {
			let f: number;
			let k: number;
			if (i < 20) {
				f = (b & c) | (~b & d);
				k = 0x5a827999;
			} else if (i < 40) {
				f = b ^ c ^ d;
				k = 0x6ed9eba1;
			} else if (i < 60) {
				f = (b & c) | (b & d) | (c & d);
				k = 0x8f1bbcdc;
			} else {
				f = b ^ c ^ d;
				k = 0xca62c1d6;
			}
			const temp = (((a << 5) | (a >>> 27)) + f + e + k + (w[i] ?? 0)) | 0;
			e = d;
			d = c;
			c = (b << 30) | (b >>> 2);
			b = a;
			a = temp;
		}

		h0 = (h0 + a) | 0;
		h1 = (h1 + b) | 0;
		h2 = (h2 + c) | 0;
		h3 = (h3 + d) | 0;
		h4 = (h4 + e) | 0;
	};

	const update = (chunk: Uint8Array): void => {
		let offset = 0;
		const len = chunk.byteLength;
		if (blockLen > 0) {
			const take = Math.min(64 - blockLen, len);
			block.set(chunk.subarray(0, take), blockLen);
			blockLen += take;
			offset += take;
			if (blockLen === 64) {
				processBlock(block, 0);
				blockLen = 0;
			}
		}
		while (offset + 64 <= len) {
			processBlock(chunk, offset);
			offset += 64;
		}
		if (offset < len) {
			const rem = len - offset;
			block.set(chunk.subarray(offset), 0);
			blockLen = rem;
		}
	};

	update(header);
	update(body);

	const totalBytes = header.byteLength + body.byteLength;
	const highBits = Math.floor(totalBytes / 0x20000000) >>> 0;
	const lowBits = (totalBytes << 3) >>> 0;

	block[blockLen] = 0x80;
	blockLen += 1;
	if (blockLen > 56) {
		block.fill(0, blockLen, 64);
		processBlock(block, 0);
		blockLen = 0;
	}
	block.fill(0, blockLen, 56);
	block[56] = (highBits >>> 24) & 0xff;
	block[57] = (highBits >>> 16) & 0xff;
	block[58] = (highBits >>> 8) & 0xff;
	block[59] = highBits & 0xff;
	block[60] = (lowBits >>> 24) & 0xff;
	block[61] = (lowBits >>> 16) & 0xff;
	block[62] = (lowBits >>> 8) & 0xff;
	block[63] = lowBits & 0xff;
	processBlock(block, 0);

	return (
		uint32ToHex(h0 >>> 0)
		+ uint32ToHex(h1 >>> 0)
		+ uint32ToHex(h2 >>> 0)
		+ uint32ToHex(h3 >>> 0)
		+ uint32ToHex(h4 >>> 0)
	) as GitBlobSha1;
}

export function gitBlobSha1Bytes(bytes: Uint8Array): Promise<GitBlobSha1> {
	if (!(bytes instanceof Uint8Array)) {
		return Promise.reject(new TypeError('gitBlobSha1Bytes requires a Uint8Array input'));
	}
	const header = utf8Encoder.encode(`blob ${bytes.byteLength}\0`);
	return Promise.resolve(sha1StreamingGitBlob(header, bytes));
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
