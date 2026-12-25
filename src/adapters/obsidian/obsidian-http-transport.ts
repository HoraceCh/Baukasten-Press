import { requestUrl } from 'obsidian';

import type { HttpRequestOptions, HttpResponseData, HttpTransportPort } from '../../application/ports';
import {
	GET_TIMEOUT_MS,
	MAX_TIMEOUT_MS,
	MIN_TIMEOUT_MS,
	WRITE_TIMEOUT_MS,
	executeGitHubHttpRequest,
	resolveHttpRequestTimeoutMs,
} from '../../contracts/github-http-transport-core';

export {
	GET_TIMEOUT_MS,
	MAX_TIMEOUT_MS,
	MIN_TIMEOUT_MS,
	WRITE_TIMEOUT_MS,
	resolveHttpRequestTimeoutMs,
};

export class ObsidianHttpTransport implements HttpTransportPort {
	public request(options: HttpRequestOptions): Promise<HttpResponseData> {
		return executeGitHubHttpRequest(options, {
			requestFn: (params) => requestUrl(params),
			setTimeoutFn: (fn, ms) => window.setTimeout(fn, ms),
			clearTimeoutFn: (id) => {
				window.clearTimeout(id);
			},
		});
	}
}
