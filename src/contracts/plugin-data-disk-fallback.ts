import {
	parsePluginDataEnvelope,
	type PluginDataLoadResult,
} from './site-profile';
import {
	hasControlCharacter,
	sanitizeErrorSummary,
} from './v422-security';

export const MAX_PLUGIN_DATA_BYTES = 5 * 1024 * 1024;

const textEncoder = new TextEncoder();

export interface PluginDataDiskIo {
	exists(path: string): Promise<boolean>;
	read(path: string): Promise<string>;
}

export function isSafeManifestId(value: string): boolean {
	return (
		value.length > 0
		&& value !== '.'
		&& value !== '..'
		&& !value.includes('/')
		&& !value.includes('\\')
		&& !value.includes('..')
		&& !hasControlCharacter(value)
	);
}

export async function resolvePluginDataFromDisk(
	io: PluginDataDiskIo,
	dataPath: string,
): Promise<PluginDataLoadResult | null> {
	let exists = false;
	try {
		exists = await io.exists(dataPath);
	} catch (error: unknown) {
		return {
			kind: 'corrupted',
			error: `Failed to inspect plugin data.json: ${sanitizeErrorSummary(error)}`,
			rawData: null,
		};
	}
	if (!exists) {
		return null;
	}

	let rawText: string;
	try {
		rawText = await io.read(dataPath);
	} catch (error: unknown) {
		return {
			kind: 'corrupted',
			error: `Failed to read plugin data.json: ${sanitizeErrorSummary(error)}`,
			rawData: null,
		};
	}

	if (textEncoder.encode(rawText).byteLength > MAX_PLUGIN_DATA_BYTES) {
		return {
			kind: 'corrupted',
			error: 'Plugin data.json exceeds the maximum supported size (5 MiB).',
			rawData: '[oversized]',
		};
	}

	if (rawText.trim().length === 0) {
		return {
			kind: 'corrupted',
			error: 'Plugin data.json exists on disk but is empty.',
			rawData: rawText,
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error: unknown) {
		return {
			kind: 'corrupted',
			error: `Plugin data.json contains malformed JSON: ${sanitizeErrorSummary(error)}`,
			rawData: null,
		};
	}

	if (parsed === null) {
		return {
			kind: 'corrupted',
			error: 'Plugin data.json exists on disk but contains null.',
			rawData: rawText,
		};
	}
	return parsePluginDataEnvelope(parsed);
}
