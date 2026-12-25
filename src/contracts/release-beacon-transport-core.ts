import {
	isValidBeaconRelativePath,
	isValidSiteBase,
	normalizeSiteBaseForUrl,
	parseReleaseBeaconV1,
	resolveBeaconUrl,
	validateSiteOriginUrl,
	type BeaconRelativePath,
	type ReleaseBeaconV1,
} from './deployment-verification';
import { hasControlCharacter, hasUnsafeKeysDeep, sanitizeErrorSummary } from './v422-security';

export const BEACON_MIN_TIMEOUT_MS = 1_000;
export const BEACON_REQUEST_TIMEOUT_MS = 15_000;
export const BEACON_MAX_TIMEOUT_MS = 15_000;
export const BEACON_MAX_RESPONSE_BYTES = 16_384;
export const BEACON_ALLOWED_OUTBOUND_HEADERS = ['Accept', 'Cache-Control'] as const;

const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const DECIMAL_INTEGER_PATTERN = /^\d+$/;
const utf8Encoder = new TextEncoder();

export type ReleaseBeaconFetchErrorCode =
	| 'invalid-origin'
	| 'invalid-config'
	| 'unexpected-redirect'
	| 'http-error'
	| 'invalid-content-type'
	| 'response-too-large'
	| 'invalid-utf8'
	| 'invalid-json'
	| 'unsafe-keys'
	| 'schema-mismatch'
	| 'timeout'
	| 'network-error';

export interface ReleaseBeaconFetchInput {
	readonly siteOriginUrl: string;
	readonly siteBase: string;
	readonly beaconRelativePath: BeaconRelativePath;
	readonly timeoutMs?: number;
}

export type ReleaseBeaconFetchOutcome =
	| {
		readonly ok: true;
		readonly beacon: ReleaseBeaconV1;
		readonly beaconUrl: string;
		readonly httpStatus: 200;
	}
	| {
		readonly ok: false;
		readonly code: ReleaseBeaconFetchErrorCode;
		readonly httpStatus?: number;
		readonly message: string;
	};

export interface BeaconHttpRequestParams {
	readonly url: string;
	readonly method: 'GET';
	readonly headers: {
		readonly Accept: 'application/json';
		readonly 'Cache-Control': 'no-cache';
	};
	readonly throw: false;
}

export interface BeaconHttpRawResponse {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly text: string;
	readonly arrayBuffer?: ArrayBuffer;
	readonly finalUrl?: string;
}

export interface ReleaseBeaconTransportDeps<TTimer = unknown> {
	readonly requestFn: (params: BeaconHttpRequestParams) => Promise<BeaconHttpRawResponse>;
	readonly setTimeoutFn: (fn: () => void, ms: number) => TTimer;
	readonly clearTimeoutFn: (id: TTimer) => void;
	readonly nonceFn?: () => string;
}

export function generateBeaconNonce(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	let hex = '';
	for (let index = 0; index < bytes.length; index += 1) {
		hex += (bytes[index] ?? 0).toString(16).padStart(2, '0');
	}
	return hex;
}

function getHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, name: string): string | undefined {
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target) {
			return value;
		}
	}
	return undefined;
}

function resolveBeaconTimeoutMs(timeoutMs?: number): number {
	if (timeoutMs === undefined) {
		return BEACON_REQUEST_TIMEOUT_MS;
	}
	if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new TypeError('Beacon timeoutMs must be a positive finite number.');
	}
	return Math.min(BEACON_MAX_TIMEOUT_MS, Math.max(BEACON_MIN_TIMEOUT_MS, Math.ceil(timeoutMs)));
}

function hasValidContentType(headers: Readonly<Record<string, string>>): boolean {
	const raw = getHeaderCaseInsensitive(headers, 'content-type');
	if (raw === undefined) {
		return false;
	}
	const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
	return mediaType === 'application/json';
}

function isFinalUrlAllowed(finalUrl: string, expectedOrigin: string, expectedPathname: string): boolean {
	if (finalUrl.length === 0 || finalUrl.trim() !== finalUrl || hasControlCharacter(finalUrl) || finalUrl.includes('\\')) {
		return false;
	}
	try {
		const parsed = new URL(finalUrl);
		return (
			parsed.protocol === 'https:'
			&& parsed.origin === expectedOrigin
			&& parsed.port === ''
			&& parsed.username === ''
			&& parsed.password === ''
			&& parsed.pathname === expectedPathname
			&& parsed.hash === ''
		);
	} catch {
		return false;
	}
}

export async function executeReleaseBeaconRequest<TTimer = unknown>(
	input: ReleaseBeaconFetchInput,
	deps: ReleaseBeaconTransportDeps<TTimer>,
): Promise<ReleaseBeaconFetchOutcome> {
	const originResult = validateSiteOriginUrl(input.siteOriginUrl);
	if (!originResult.ok) {
		return { ok: false, code: 'invalid-origin', message: originResult.error };
	}
	if (!isValidSiteBase(input.siteBase) || !isValidBeaconRelativePath(input.beaconRelativePath)) {
		return { ok: false, code: 'invalid-config', message: 'Release beacon site base path or beacon path is invalid.' };
	}

	let timeoutMs: number;
	try {
		timeoutMs = resolveBeaconTimeoutMs(input.timeoutMs);
	} catch (error: unknown) {
		return { ok: false, code: 'invalid-config', message: sanitizeErrorSummary(error) };
	}

	const nonceFn = deps.nonceFn ?? generateBeaconNonce;
	const nonce = nonceFn();
	if (typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) {
		return { ok: false, code: 'invalid-config', message: 'Release beacon nonce generation failed validation.' };
	}

	const canonicalUrl = resolveBeaconUrl(originResult.origin, input.siteBase, input.beaconRelativePath);
	const expectedPathname = `${normalizeSiteBaseForUrl(input.siteBase)}${input.beaconRelativePath}`;
	const requestUrl = new URL(canonicalUrl);
	requestUrl.searchParams.set('bp_nonce', nonce);

	if (
		requestUrl.protocol !== 'https:'
		|| requestUrl.origin !== originResult.origin
		|| requestUrl.port !== ''
		|| requestUrl.username !== ''
		|| requestUrl.password !== ''
		|| requestUrl.pathname !== expectedPathname
		|| requestUrl.hash !== ''
	) {
		return { ok: false, code: 'invalid-config', message: 'Release beacon request URL failed safety invariants.' };
	}

	const requestParams: BeaconHttpRequestParams = {
		url: requestUrl.href,
		method: 'GET',
		headers: {
			Accept: 'application/json',
			'Cache-Control': 'no-cache',
		},
		throw: false,
	};

	let timedOut = false;
	let timeoutId: TTimer | undefined;
	const timeoutPromise = new Promise<never>((_, reject) => {
		timeoutId = deps.setTimeoutFn(() => {
			timedOut = true;
			reject(new Error(`Release beacon request timed out after ${timeoutMs} ms.`));
		}, timeoutMs);
	});

	let response: BeaconHttpRawResponse;
	try {
		response = await Promise.race([deps.requestFn(requestParams), timeoutPromise]);
	} catch (error: unknown) {
		if (timedOut) {
			return {
				ok: false,
				code: 'timeout',
				message: `Release beacon request timed out after ${timeoutMs} ms.`,
			};
		}
		return {
			ok: false,
			code: 'network-error',
			message: sanitizeErrorSummary(error),
		};
	} finally {
		if (timeoutId !== undefined) {
			deps.clearTimeoutFn(timeoutId);
		}
	}

	if (response.status >= 300 && response.status < 400) {
		return {
			ok: false,
			code: 'unexpected-redirect',
			httpStatus: response.status,
			message: `Release beacon returned redirect status HTTP ${response.status}.`,
		};
	}

	if (response.finalUrl !== undefined && !isFinalUrlAllowed(response.finalUrl, originResult.origin, expectedPathname)) {
		return {
			ok: false,
			code: 'unexpected-redirect',
			httpStatus: response.status,
			message: 'Release beacon response resolved to an unexpected origin or path.',
		};
	}

	if (response.status !== 200) {
		return {
			ok: false,
			code: 'http-error',
			httpStatus: response.status,
			message: `Release beacon returned HTTP ${response.status}.`,
		};
	}

	if (!hasValidContentType(response.headers)) {
		return {
			ok: false,
			code: 'invalid-content-type',
			httpStatus: 200,
			message: 'Release beacon response Content-Type must be application/json.',
		};
	}

	const contentLengthRaw = getHeaderCaseInsensitive(response.headers, 'content-length');
	if (contentLengthRaw !== undefined) {
		const trimmedLength = contentLengthRaw.trim();
		if (!DECIMAL_INTEGER_PATTERN.test(trimmedLength) || Number(trimmedLength) > BEACON_MAX_RESPONSE_BYTES) {
			return {
				ok: false,
				code: 'response-too-large',
				httpStatus: 200,
				message: `Release beacon Content-Length exceeds ${BEACON_MAX_RESPONSE_BYTES} bytes or is invalid.`,
			};
		}
	}

	let decodedText: string;
	if (response.arrayBuffer instanceof ArrayBuffer) {
		if (response.arrayBuffer.byteLength > BEACON_MAX_RESPONSE_BYTES) {
			return {
				ok: false,
				code: 'response-too-large',
				httpStatus: 200,
				message: `Release beacon response body exceeds ${BEACON_MAX_RESPONSE_BYTES} bytes.`,
			};
		}
		try {
			decodedText = new TextDecoder('utf-8', { fatal: true }).decode(response.arrayBuffer);
		} catch {
			return {
				ok: false,
				code: 'invalid-utf8',
				httpStatus: 200,
				message: 'Release beacon response body is not valid UTF-8.',
			};
		}
	} else {
		const encoded = utf8Encoder.encode(response.text);
		if (encoded.byteLength > BEACON_MAX_RESPONSE_BYTES) {
			return {
				ok: false,
				code: 'response-too-large',
				httpStatus: 200,
				message: `Release beacon response body exceeds ${BEACON_MAX_RESPONSE_BYTES} bytes.`,
			};
		}
		decodedText = response.text;
	}

	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(decodedText);
	} catch {
		return {
			ok: false,
			code: 'invalid-json',
			httpStatus: 200,
			message: 'Release beacon response body is not valid JSON.',
		};
	}

	if (hasUnsafeKeysDeep(parsedJson)) {
		return {
			ok: false,
			code: 'unsafe-keys',
			httpStatus: 200,
			message: 'Release beacon JSON contains unsafe keys or non-plain structures.',
		};
	}

	const beaconResult = parseReleaseBeaconV1(parsedJson);
	if (!beaconResult.ok) {
		return {
			ok: false,
			code: 'schema-mismatch',
			httpStatus: 200,
			message: sanitizeErrorSummary(beaconResult.error),
		};
	}

	return {
		ok: true,
		beacon: beaconResult.beacon,
		beaconUrl: canonicalUrl,
		httpStatus: 200,
	};
}
