import { requestUrl, type RequestUrlParam } from 'obsidian';

import type { HttpRequestOptions, HttpResponseData, HttpTransportPort } from '../../application/ports';
import { isSafeHttpsUrl } from '../../contracts/v422-security';

const GITHUB_API_HOST = 'api.github.com';
const GET_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 30_000;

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

export class ObsidianHttpTransport implements HttpTransportPort {
	public async request(options: HttpRequestOptions): Promise<HttpResponseData> {
		if (!isSafeHttpsUrl(options.url, GITHUB_API_HOST)) {
			throw new TypeError(`Refusing HTTP request outside https://${GITHUB_API_HOST}.`);
		}

		const forwardedHeaders: Record<string, string> = {};
		let contentType: string | undefined;
		if (options.headers) {
			for (const [key, value] of Object.entries(options.headers)) {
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

		const requestParams: RequestUrlParam = {
			url: options.url,
			method: options.method,
			headers: forwardedHeaders,
			throw: false,
			...(contentType !== undefined ? { contentType } : {}),
			...(body !== undefined ? { body } : {}),
		};

		const timeoutMs = options.method === 'GET' ? GET_TIMEOUT_MS : WRITE_TIMEOUT_MS;
		let timeoutId: number | undefined;
		const timeoutPromise = new Promise<never>((_, reject) => {
			timeoutId = window.setTimeout(() => {
				reject(new Error(`GitHub API request timed out after ${timeoutMs} ms.`));
			}, timeoutMs);
		});

		try {
			const response = await Promise.race([requestUrl(requestParams), timeoutPromise]);
			return {
				status: response.status,
				headers: normalizeHeaders(response.headers),
				text: response.text,
				json: parseResponseJsonSafely(response.text),
			};
		} finally {
			if (timeoutId !== undefined) {
				window.clearTimeout(timeoutId);
			}
		}
	}
}
