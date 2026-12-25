import { requestUrl } from 'obsidian';

import type { ReleaseBeaconTransportPort } from '../../application/ports';
import {
	executeReleaseBeaconRequest,
	type ReleaseBeaconFetchInput,
	type ReleaseBeaconFetchOutcome,
} from '../../contracts/release-beacon-transport-core';

function extractResponseFinalUrl(rawResponse: unknown): string | undefined {
	if (typeof rawResponse !== 'object' || rawResponse === null) {
		return undefined;
	}
	if ('finalUrl' in rawResponse && typeof rawResponse.finalUrl === 'string') {
		return rawResponse.finalUrl;
	}
	if ('url' in rawResponse && typeof rawResponse.url === 'string') {
		return rawResponse.url;
	}
	return undefined;
}

export class ObsidianReleaseBeaconTransport implements ReleaseBeaconTransportPort {
	public fetchBeacon(input: ReleaseBeaconFetchInput): Promise<ReleaseBeaconFetchOutcome> {
		return executeReleaseBeaconRequest(input, {
			requestFn: async (params) => {
				const response = await requestUrl({
					url: params.url,
					method: params.method,
					headers: {
						Accept: params.headers.Accept,
						'Cache-Control': params.headers['Cache-Control'],
					},
					throw: false,
				});
				const finalUrl = extractResponseFinalUrl(response);
				return {
					status: response.status,
					headers: response.headers,
					text: response.text,
					arrayBuffer: response.arrayBuffer,
					...(finalUrl !== undefined ? { finalUrl } : {}),
				};
			},
			setTimeoutFn: (fn, ms) => window.setTimeout(fn, ms),
			clearTimeoutFn: (id) => {
				window.clearTimeout(id);
			},
		});
	}
}
