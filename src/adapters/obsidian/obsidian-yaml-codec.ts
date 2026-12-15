import { parseYaml, stringifyYaml } from 'obsidian';

import type { YamlCodecPort } from '../../application/ports';

export class ObsidianYamlCodec implements YamlCodecPort {
	public parse(yamlText: string): unknown {
		return parseYaml(yamlText);
	}

	public stringify(value: unknown): string {
		return stringifyYaml(value);
	}
}
