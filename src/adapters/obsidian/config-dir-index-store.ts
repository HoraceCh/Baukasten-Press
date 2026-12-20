import { normalizePath, type App } from 'obsidian';

import type { IndexStoragePort } from '../../application/publication-index-service';
import { isPosixRelativePath } from '../../domain/v422-types';

const PLUGIN_ID = 'baukasten-press';
const INDEX_FILENAME = 'publication-index.json';
const BACKUP_FILENAME = 'publication-index.json.bak';

interface ScopedIndexPaths {
	readonly pluginsDir: string;
	readonly pluginDir: string;
	readonly primaryPath: string;
	readonly backupPath: string;
}

export function createObsidianSleep(): (ms: number) => Promise<void> {
	return (ms: number) => new Promise((resolve) => {
		window.setTimeout(resolve, ms);
	});
}

export class ObsidianConfigDirIndexStore implements IndexStoragePort {
	public constructor(private readonly app: App) {}

	public async readPrimary(): Promise<string | null> {
		const { primaryPath } = this.resolveScopedPaths();
		if (!(await this.app.vault.adapter.exists(primaryPath))) {
			return null;
		}
		return this.app.vault.adapter.read(primaryPath);
	}

	public async readBackup(): Promise<string | null> {
		const { backupPath } = this.resolveScopedPaths();
		if (!(await this.app.vault.adapter.exists(backupPath))) {
			return null;
		}
		return this.app.vault.adapter.read(backupPath);
	}

	public async writeBackup(content: string): Promise<void> {
		const paths = this.resolveScopedPaths();
		this.assertScopedWritePath(paths.backupPath, paths);
		await this.ensurePluginDir(paths);
		await this.app.vault.adapter.write(paths.backupPath, content);
	}

	public async writePrimary(content: string): Promise<void> {
		const paths = this.resolveScopedPaths();
		this.assertScopedWritePath(paths.primaryPath, paths);
		await this.ensurePluginDir(paths);
		await this.app.vault.adapter.write(paths.primaryPath, content);
	}

	private resolveScopedPaths(): ScopedIndexPaths {
		const normalizedConfigDir = normalizePath(this.app.vault.configDir).replace(/^\/+|\/+$/g, '');
		if (!isPosixRelativePath(normalizedConfigDir)) {
			throw new Error('Vault configDir resolved to an unsafe path; refusing index access.');
		}
		const pluginsDir = normalizePath(`${normalizedConfigDir}/plugins`);
		const pluginDir = normalizePath(`${pluginsDir}/${PLUGIN_ID}`);
		const primaryPath = normalizePath(`${pluginDir}/${INDEX_FILENAME}`);
		const backupPath = normalizePath(`${pluginDir}/${BACKUP_FILENAME}`);
		return {
			pluginsDir,
			pluginDir,
			primaryPath,
			backupPath,
		};
	}

	private assertScopedWritePath(targetPath: string, paths: ScopedIndexPaths): void {
		if (
			(targetPath !== paths.primaryPath && targetPath !== paths.backupPath)
			|| !targetPath.startsWith(`${paths.pluginDir}/`)
		) {
			throw new Error(`Refusing index write outside scoped plugin directory: "${targetPath}".`);
		}
	}

	private async ensurePluginDir(paths: ScopedIndexPaths): Promise<void> {
		if (!(await this.app.vault.adapter.exists(paths.pluginsDir))) {
			await this.app.vault.adapter.mkdir(paths.pluginsDir);
		}
		if (!(await this.app.vault.adapter.exists(paths.pluginDir))) {
			await this.app.vault.adapter.mkdir(paths.pluginDir);
		}
	}
}
