import {
	asPosixRelativePath,
	isContentSha256,
	isPosixRelativePath,
	type ContentSha256,
	type PosixRelativePath,
} from './v422-types';
import { isValidGitBranchName } from '../contracts/v422-security';
import type { AstroSiteProfileV1 } from '../contracts/site-profile';
import type { PublicationIndexRecordV1 } from '../contracts/publication-index';

export function normalizePosixSegments(raw: string): string[] {
	if (typeof raw !== 'string') {
		throw new TypeError('normalizePosixSegments requires a string input');
	}
	const stack: string[] = [];
	for (const segment of raw.split('/')) {
		if (segment === '' || segment === '.') {
			continue;
		}
		if (segment === '..') {
			if (stack.length > 0 && stack[stack.length - 1] !== '..') {
				stack.pop();
			} else {
				stack.push('..');
			}
			continue;
		}
		stack.push(segment);
	}
	return stack;
}

export function posixDirname(filePath: PosixRelativePath | string): string {
	const segments = normalizePosixSegments(filePath);
	if (segments.length <= 1) {
		return '';
	}
	return segments.slice(0, -1).join('/');
}

export function posixBasename(filePath: string): string {
	const segments = normalizePosixSegments(filePath);
	return segments[segments.length - 1] ?? '';
}

export function posixExtname(filePath: string): string {
	const base = posixBasename(filePath);
	const dotIndex = base.lastIndexOf('.');
	if (dotIndex <= 0) {
		return '';
	}
	return base.slice(dotIndex).toLowerCase();
}

export function posixJoin(...parts: readonly string[]): PosixRelativePath {
	const segments: string[] = [];
	for (const part of parts) {
		if (part === '') {
			continue;
		}
		if (part.includes('\\') || part.startsWith('/') || part.endsWith('/') || part.includes('//')) {
			throw new TypeError('posixJoin requires clean relative POSIX path segments');
		}
		for (const segment of part.split('/')) {
			if (segment === '' || segment === '.' || segment === '..') {
				throw new TypeError('posixJoin rejects empty, ".", or ".." segments');
			}
			segments.push(segment);
		}
	}
	return asPosixRelativePath(segments.join('/'));
}

export function posixRelative(fromDir: string, toPath: string): string {
	const fromParts = normalizePosixSegments(fromDir);
	const toParts = normalizePosixSegments(toPath);
	if (fromParts.includes('..') || toParts.includes('..')) {
		throw new TypeError('posixRelative does not accept unresolved ".." segments');
	}
	let common = 0;
	while (
		common < fromParts.length
		&& common < toParts.length
		&& fromParts[common] === toParts[common]
	) {
		common += 1;
	}
	const upSegments = Array.from({ length: fromParts.length - common }, () => '..');
	const downSegments = toParts.slice(common);
	const combined = [...upSegments, ...downSegments].join('/');
	return combined === '' ? '.' : combined;
}

export function computeAstroRelativeAssetPath(
	targetMdPath: PosixRelativePath,
	targetAssetPath: PosixRelativePath,
): string {
	const relative = posixRelative(posixDirname(targetMdPath), targetAssetPath);
	return relative === '.' || relative === '..' || relative.startsWith('./') || relative.startsWith('../')
		? relative
		: `./${relative}`;
}

export function computePublicAssetUrl(
	targetAssetPath: PosixRelativePath,
	siteBase: string,
): string {
	const publicRel = targetAssetPath.startsWith('public/')
		? targetAssetPath.slice('public/'.length)
		: targetAssetPath === 'public'
			? ''
			: targetAssetPath;
	const cleanBase = siteBase === '/' ? '' : siteBase.replace(/\/+$/, '');
	if (publicRel === '') {
		return cleanBase === '' ? '/' : cleanBase;
	}
	return `${cleanBase}/${publicRel}`;
}

export function computeDeterministicAssetName(
	vaultFilename: string,
	outputSha256: ContentSha256,
	hashLength: 8 | 16 = 8,
): string {
	const nfc = posixBasename(vaultFilename).normalize('NFC').toLowerCase();
	const dotIndex = nfc.lastIndexOf('.');
	let rawStem: string;
	let rawExt: string;

	if (dotIndex > 0) {
		rawStem = nfc.slice(0, dotIndex);
		const cleanedExt = nfc.slice(dotIndex + 1).replace(/[^a-z0-9]/g, '');
		rawExt = cleanedExt.length > 0 ? cleanedExt : 'bin';
	} else {
		rawStem = nfc;
		rawExt = 'bin';
	}

	const cleanStem = rawStem
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '') || 'asset';

	return `${cleanStem}-${outputSha256.slice(0, hashLength)}.${rawExt}`;
}

export function slugifyTitleOrStem(raw: string): string {
	const normalized = raw
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase();
	const slug = normalized
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
	return slug.length > 0 ? slug : 'untitled';
}

export interface DerivedTargetNotePathResult {
	readonly slug: string;
	readonly targetPath: PosixRelativePath;
	readonly diagnostic: {
		readonly code: 'SLUG_CHANGE_UNSUPPORTED_IN_M1' | 'MALFORMED_YAML';
		readonly message: string;
	} | null;
}

function slugFromRepoPath(repoPath: PosixRelativePath, contentDir: PosixRelativePath): string {
	const prefix = `${contentDir}/`;
	const relative = repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : posixBasename(repoPath);
	return relative.toLowerCase().endsWith('.md') ? relative.slice(0, -3) : relative;
}

export function deriveTargetNoteSlugAndPath(
	sourcePath: PosixRelativePath,
	frontmatter: Readonly<Record<string, unknown>>,
	profile: AstroSiteProfileV1,
	existingRecord: PublicationIndexRecordV1 | null,
): DerivedTargetNotePathResult {
	let slug: string;
	const rawSlugValue = frontmatter.slug;

	if (rawSlugValue !== undefined && rawSlugValue !== null) {
		if (typeof rawSlugValue !== 'string') {
			return {
				slug: 'untitled',
				targetPath: existingRecord?.remotePath ?? posixJoin(profile.contentDir, 'untitled.md'),
				diagnostic: {
					code: 'MALFORMED_YAML',
					message: 'Frontmatter "slug" must be a string.',
				},
			};
		}

		const trimmedSlug = rawSlugValue.trim();
		if (trimmedSlug.length > 0) {
			if (!isPosixRelativePath(trimmedSlug)) {
				return {
					slug: 'untitled',
					targetPath: existingRecord?.remotePath ?? posixJoin(profile.contentDir, 'untitled.md'),
					diagnostic: {
						code: 'MALFORMED_YAML',
						message: 'Frontmatter "slug" must be a clean relative POSIX path without traversal or leading/trailing slashes.',
					},
				};
			}

			const segments = trimmedSlug.split('/');
			if (segments.some((segment) => {
				const lower = segment.toLowerCase();
				return lower === '.git' || lower === '.github' || lower.startsWith('.');
			})) {
				return {
					slug: 'untitled',
					targetPath: existingRecord?.remotePath ?? posixJoin(profile.contentDir, 'untitled.md'),
					diagnostic: {
						code: 'MALFORMED_YAML',
						message: 'Frontmatter "slug" cannot reference hidden or repository-control directories.',
					},
				};
			}

			const cleanedSegments = segments.map((segment, index) => {
				const rawSegment = index === segments.length - 1 && segment.toLowerCase().endsWith('.md')
					? segment.slice(0, -3)
					: segment;
				return slugifyTitleOrStem(rawSegment);
			});
			slug = cleanedSegments.join('/');
		} else {
			const base = posixBasename(sourcePath);
			const ext = posixExtname(base);
			const stem = ext.length > 0 ? base.slice(0, base.length - ext.length) : base;
			slug = slugifyTitleOrStem(stem);
		}
	} else {
		const base = posixBasename(sourcePath);
		const ext = posixExtname(base);
		const stem = ext.length > 0 ? base.slice(0, base.length - ext.length) : base;
		slug = slugifyTitleOrStem(stem);
	}

	const derivedPath = posixJoin(profile.contentDir, `${slug}.md`);

	if (existingRecord !== null) {
		if (derivedPath !== existingRecord.remotePath) {
			return {
				slug: slugFromRepoPath(existingRecord.remotePath, profile.contentDir),
				targetPath: existingRecord.remotePath,
				diagnostic: {
					code: 'SLUG_CHANGE_UNSUPPORTED_IN_M1',
					message: `Target path "${derivedPath}" differs from existing published path "${existingRecord.remotePath}"; changing note slugs in-place is not supported in M1.`,
				},
			};
		}
		return {
			slug,
			targetPath: existingRecord.remotePath,
			diagnostic: null,
		};
	}

	return {
		slug,
		targetPath: derivedPath,
		diagnostic: null,
	};
}

export function deriveBranchSlug(remotePath: PosixRelativePath): string {
	const segments = remotePath.split('/');
	const last = segments[segments.length - 1] ?? 'note';
	const stem = last.toLowerCase().endsWith('.md') ? last.slice(0, -3) : last;
	const normalized = stem
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
	const candidate = normalized.length > 0 ? normalized.slice(0, 64) : 'note';
	return candidate.replace(/-+$/g, '') || 'note';
}

export function deriveDefaultPrBranch(remotePath: PosixRelativePath): string {
	return `baukasten/${deriveBranchSlug(remotePath)}`;
}

export const BATCH_PR_BRANCH_PATTERN = /^baukasten\/batch-[a-f0-9]{12}(?:-[A-Za-z0-9_-]{1,8})?$/;

export function deriveDefaultBatchPrBranch(batchSnapshotHash: ContentSha256): string {
	if (!isContentSha256(batchSnapshotHash)) {
		throw new TypeError('deriveDefaultBatchPrBranch requires a valid ContentSha256 digest.');
	}
	return `baukasten/batch-${batchSnapshotHash.slice(0, 12)}`;
}

export function isValidBatchPrBranch(value: unknown): value is string {
	return (
		typeof value === 'string'
		&& BATCH_PR_BRANCH_PATTERN.test(value)
		&& isValidGitBranchName(value)
	);
}
