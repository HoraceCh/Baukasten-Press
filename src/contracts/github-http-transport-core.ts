import type { HttpRequestOptions, HttpResponseData } from '../application/ports';
import { hasControlCharacter, isSafeHttpsUrl } from './v422-security';

export const GITHUB_API_HOST = 'api.github.com';
export const MIN_TIMEOUT_MS = 1_000;
export const GET_TIMEOUT_MS = 15_000;
export const WRITE_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 120_000;

export interface GitHubHttpRequestParams {
	readonly url: string;
	readonly method: HttpRequestOptions['method'];
	readonly headers: Record<string, string>;
	readonly contentType?: string;
	readonly body?: string | ArrayBuffer;
	readonly throw: false;
}

export interface GitHubHttpRawResponse {
	readonly status: number;
	readonly headers: Record<string, string>;
	readonly text: string;
}

export interface GitHubHttpTransportDeps<TTimer = unknown> {
	readonly requestFn: (params: GitHubHttpRequestParams) => Promise<GitHubHttpRawResponse>;
	readonly setTimeoutFn: (fn: () => void, ms: number) => TTimer;
	readonly clearTimeoutFn: (id: TTimer) => void;
}

export function resolveHttpRequestTimeoutMs(
	method: HttpRequestOptions['method'],
	timeoutMs?: number,
): number {
	if (timeoutMs === undefined) {
		return method === 'GET' ? GET_TIMEOUT_MS : WRITE_TIMEOUT_MS;
	}
	if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new TypeError('HTTP request timeoutMs must be a positive finite number.');
	}
	return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.ceil(timeoutMs)));
}

function parseResponseJsonSafely(text: string): unknown {
	if (text.trim().length === 0) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed;
	} catch {
		return null;
	}
}

function normalizeHeaders(headers: Record<string, string>): Readonly<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		out[key.toLowerCase()] = value;
	}
	return out;
}

export async function executeGitHubHttpRequest<TTimer = unknown>(
	options: HttpRequestOptions,
	deps: GitHubHttpTransportDeps<TTimer>,
): Promise<HttpResponseData> {
	if (!isSafeHttpsUrl(options.url, GITHUB_API_HOST)) {
		throw new TypeError(`Refusing HTTP request outside https://${GITHUB_API_HOST}.`);
	}

	const forwardedHeaders: Record<string, string> = {};
	let contentType: string | undefined;
	if (options.headers) {
		for (const [key, value] of Object.entries(options.headers)) {
			if (hasControlCharacter(key) || hasControlCharacter(value)) {
				throw new TypeError('Refusing HTTP request with control characters in headers.');
			}
			if (key.toLowerCase() === 'content-type') {
				contentType = value;
			} else {
				forwardedHeaders[key] = value;
			}
		}
	}

	let body: string | ArrayBuffer | undefined;
	if (options.body instanceof Uint8Array) {
		const copy = new Uint8Array(options.body.byteLength);
		copy.set(options.body);
		body = copy.buffer;
	} else if (typeof options.body === 'string') {
		body = options.body;
	}

	const requestParams: GitHubHttpRequestParams = {
		url: options.url,
		method: options.method,
		headers: forwardedHeaders,
		throw: false,
		...(contentType !== undefined ? { contentType } : {}),
		...(body !== undefined ? { body } : {}),
	};

	const timeoutMs = resolveHttpRequestTimeoutMs(options.method, options.timeoutMs);
	let timeoutId: TTimer | undefined;
	const timeoutPromise = new Promise<never>((_, reject) => {
		timeoutId = deps.setTimeoutFn(() => {
			reject(new Error(`GitHub API request timed out after ${timeoutMs} ms.`));
		}, timeoutMs);
	});

	try {
		const response = await Promise.race([deps.requestFn(requestParams), timeoutPromise]);
		return {
			status: response.status,
			headers: normalizeHeaders(response.headers),
			text: response.text,
			json: parseResponseJsonSafely(response.text),
		};
	} finally {
		if (timeoutId !== undefined) {
			deps.clearTimeoutFn(timeoutId);
		}
	}
}
