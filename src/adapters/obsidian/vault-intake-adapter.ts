import { MarkdownView, TFile, normalizePath, type App } from 'obsidian';

import type { VaultSourcePort } from '../../application/ports';
import { safeVaultContentPath } from '../../contracts/v422-security';
import {
	asPosixRelativePath,
	isPosixRelativePath,
	normalizeLfText,
	type PosixRelativePath,
} from '../../domain/v422-types';

export class ObsidianVaultSourceAdapter implements VaultSourcePort {
	public constructor(private readonly app: App) {}

	public getConfigDir(): string {
		return normalizePath(this.app.vault.configDir).replace(/^\/+|\/+$/g, '');
	}

	public async findUnsavedViews(sourcePath: PosixRelativePath): Promise<readonly string[]> {
		if (!safeVaultContentPath(sourcePath, this.getConfigDir())) {
			return [];
		}
		const abstractFile = this.app.vault.getAbstractFileByPath(sourcePath);
		if (!(abstractFile instanceof TFile)) {
			return [];
		}
		const diskContent = await this.app.vault.read(abstractFile);
		const normalizedDiskContent = normalizeLfText(diskContent);
		const dirtyLeaves: string[] = [];

		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) {
				continue;
			}
			if (view.file?.path !== sourcePath) {
				continue;
			}
			if (normalizeLfText(view.editor.getValue()) !== normalizedDiskContent) {
				dirtyLeaves.push(view.getDisplayText() || sourcePath);
			}
		}

		return dirtyLeaves;
	}

	public async saveUnsavedViews(sourcePath: PosixRelativePath): Promise<void> {
		if (!safeVaultContentPath(sourcePath, this.getConfigDir())) {
			throw new TypeError('Refusing to save view outside safe vault content path.');
		}
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.file?.path === sourcePath) {
				await view.save();
			}
		}
	}

	public async readNote(sourcePath: PosixRelativePath): Promise<string | null> {
		if (!safeVaultContentPath(sourcePath, this.getConfigDir())) {
			return null;
		}
		const abstractFile = this.app.vault.getAbstractFileByPath(sourcePath);
		if (!(abstractFile instanceof TFile)) {
			return null;
		}
		return this.app.vault.read(abstractFile);
	}

	public async readAssetBytes(vaultPath: PosixRelativePath): Promise<Uint8Array | null> {
		if (!safeVaultContentPath(vaultPath, this.getConfigDir())) {
			return null;
		}
		const abstractFile = this.app.vault.getAbstractFileByPath(vaultPath);
		if (!(abstractFile instanceof TFile)) {
			return null;
		}
		const buffer = await this.app.vault.readBinary(abstractFile);
		return new Uint8Array(buffer);
	}

	public exists(vaultPath: PosixRelativePath): Promise<boolean> {
		if (!safeVaultContentPath(vaultPath, this.getConfigDir())) {
			return Promise.resolve(false);
		}
		return Promise.resolve(this.app.vault.getAbstractFileByPath(vaultPath) instanceof TFile);
	}

	public resolveLinkTarget(linkPath: string, fromSourcePath: PosixRelativePath): PosixRelativePath | null {
		const configDir = this.getConfigDir();
		if (!safeVaultContentPath(fromSourcePath, configDir)) {
			return null;
		}
		const target = this.app.metadataCache.getFirstLinkpathDest(linkPath, fromSourcePath);
		if (!target) {
			return null;
		}
		const normalized = normalizePath(target.path);
		if (!isPosixRelativePath(normalized)) {
			return null;
		}
		const relativePath = asPosixRelativePath(normalized);
		if (!safeVaultContentPath(relativePath, configDir)) {
			return null;
		}
		return relativePath;
	}

	public listMarkdownNotes(): readonly PosixRelativePath[] {
		const configDir = this.getConfigDir();
		const seen = new Set<string>();
		const notes: PosixRelativePath[] = [];

		for (const file of this.app.vault.getMarkdownFiles()) {
			const normalized = normalizePath(file.path);
			if (!isPosixRelativePath(normalized) || !normalized.toLowerCase().endsWith('.md')) {
				continue;
			}
			const relativePath = asPosixRelativePath(normalized);
			if (!safeVaultContentPath(relativePath, configDir)) {
				continue;
			}
			if (relativePath.split('/').some((segment) => segment.startsWith('.'))) {
				continue;
			}
			if (seen.has(relativePath)) {
				continue;
			}
			seen.add(relativePath);
			notes.push(relativePath);
		}

		notes.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
		return notes;
	}
}
