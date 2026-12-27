import {
	asPosixRelativePath,
	isContentSha256,
	isGitBlobSha1,
	isPosixRelativePath,
	type ContentSha256,
	type PosixRelativePath,
} from './v422-types';
import {
	hasBidiOrInvisibleChar,
	isSafeBatchRepoTargetPath,
	isValidGitBranchName,
	safeRepoTargetPath,
	safeVaultContentPath,
} from '../contracts/v422-security';
import { isValidSiteBase } from '../contracts/deployment-verification';
import type { AstroSiteProfileV1 } from '../contracts/site-profile';
import type {
	PublicationIndexRecordV1,
	PublicationIndexRecordV2,
} from '../contracts/publication-index';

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

export interface RemotePathMigrationInfo {
	readonly oldRemotePath: PosixRelativePath;
	readonly newRemotePath: PosixRelativePath;
}

export interface DerivedTargetNotePathResult {
	readonly slug: string;
	readonly targetPath: PosixRelativePath;
	readonly diagnostic: {
		readonly code: 'MALFORMED_YAML';
		readonly message: string;
	} | null;
	readonly migration: RemotePathMigrationInfo | null;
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
				migration: null,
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
					migration: null,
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
					migration: null,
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

	if (
		existingRecord !== null
		&& existingRecord.targetRepo === profile.targetRepo
		&& existingRecord.targetBranch === profile.targetBranch
		&& derivedPath !== existingRecord.remotePath
	) {
		return {
			slug,
			targetPath: derivedPath,
			diagnostic: null,
			migration: {
				oldRemotePath: existingRecord.remotePath,
				newRemotePath: derivedPath,
			},
		};
	}

	return {
		slug,
		targetPath: derivedPath,
		diagnostic: null,
		migration: null,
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

const STATIC_CONFIG_DIR_DEFAULT = `.${'obsidian'}`;

export interface PublishedSlugEntry {
	readonly localPath: PosixRelativePath;
	readonly remotePath: PosixRelativePath;
}

function stripMdExtension(filePath: string): string {
	return filePath.length > 3 && filePath.slice(-3).toLowerCase() === '.md'
		? filePath.slice(0, -3)
		: filePath;
}

function hasNonDotfileMdExtension(filePath: string): boolean {
	const base = posixBasename(filePath);
	const dotIndex = base.lastIndexOf('.');
	return dotIndex > 0 && base.slice(dotIndex).toLowerCase() === '.md';
}

function normSlugKey(value: string): string {
	return value.normalize('NFC').toLowerCase();
}

export function computePublishedNoteUrl(
	remotePath: PosixRelativePath,
	contentDir: PosixRelativePath,
	siteBase: string,
): string {
	if (!isValidSiteBase(siteBase) || hasBidiOrInvisibleChar(siteBase)) {
		throw new TypeError('siteBase must be a valid leading-slash path without bidi, invisible, or traversal characters.');
	}
	if (!safeRepoTargetPath(contentDir) || hasBidiOrInvisibleChar(contentDir)) {
		throw new TypeError('contentDir must be a safe repository relative path without bidi or invisible characters.');
	}
	const prefix = `${contentDir}/`;
	if (
		!isSafeBatchRepoTargetPath(remotePath)
		|| hasBidiOrInvisibleChar(remotePath)
		|| !hasNonDotfileMdExtension(remotePath)
		|| !remotePath.startsWith(prefix)
		|| remotePath.length <= prefix.length
	) {
		throw new TypeError('remotePath must be a safe non-dotfile Markdown file strictly inside contentDir.');
	}

	const relative = remotePath.slice(prefix.length);
	let slugPart = stripMdExtension(relative);
	if (slugPart.toLowerCase() === 'index') {
		slugPart = '';
	} else if (slugPart.toLowerCase().endsWith('/index')) {
		slugPart = slugPart.slice(0, -'/index'.length);
	}

	let encodedSlug = '';
	if (slugPart.length > 0) {
		const encodedSegments: string[] = [];
		for (const segment of slugPart.split('/')) {
			if (segment.length === 0 || segment === '.' || segment === '..') {
				throw new TypeError('Published note URL slug contains an empty or traversal segment.');
			}
			encodedSegments.push(
				encodeURIComponent(segment).replace(
					/[!'()*]/g,
					(ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
				),
			);
		}
		encodedSlug = encodedSegments.join('/');
	}

	const cleanBase = siteBase === '/' ? '' : siteBase.replace(/\/+$/, '');
	const url = encodedSlug.length === 0
		? (cleanBase === '' ? '/' : `${cleanBase}/`)
		: `${cleanBase}/${encodedSlug}/`;
	if (
		!url.startsWith('/')
		|| url.startsWith('//')
		|| /\s/.test(url)
		|| /[()<>\\"?#]/.test(url)
		|| hasBidiOrInvisibleChar(url)
	) {
		throw new TypeError('Computed published note URL failed safety invariants.');
	}
	return url;
}

export function isEligiblePublishedSlugRecord(
	record: PublicationIndexRecordV2,
	profile: AstroSiteProfileV1,
	staticConfigDir: string = STATIC_CONFIG_DIR_DEFAULT,
): boolean {
	if (
		record.profileId !== profile.profileId
		|| record.targetRepo !== profile.targetRepo
		|| record.targetBranch !== profile.targetBranch
		|| record.lastMergedBlobSha === null
		|| !isGitBlobSha1(record.lastMergedBlobSha)
	) {
		return false;
	}
	if (
		!safeRepoTargetPath(profile.contentDir)
		|| hasBidiOrInvisibleChar(profile.contentDir)
		|| !isValidSiteBase(profile.siteBase)
		|| hasBidiOrInvisibleChar(profile.siteBase)
	) {
		return false;
	}
	if (
		!safeVaultContentPath(record.localPath, staticConfigDir)
		|| hasBidiOrInvisibleChar(record.localPath)
		|| !hasNonDotfileMdExtension(record.localPath)
	) {
		return false;
	}
	const contentPrefix = `${profile.contentDir}/`;
	if (
		!isSafeBatchRepoTargetPath(record.remotePath)
		|| hasBidiOrInvisibleChar(record.remotePath)
		|| !hasNonDotfileMdExtension(record.remotePath)
		|| !record.remotePath.startsWith(contentPrefix)
		|| record.remotePath.length <= contentPrefix.length
	) {
		return false;
	}
	return true;
}

export function buildPublishedSlugMapFromEntries(
	profile: AstroSiteProfileV1,
	entries: readonly PublishedSlugEntry[],
): Map<string, string> {
	const slugMap = new Map<string, string>();
	if (
		!safeRepoTargetPath(profile.contentDir)
		|| hasBidiOrInvisibleChar(profile.contentDir)
		|| !isValidSiteBase(profile.siteBase)
		|| hasBidiOrInvisibleChar(profile.siteBase)
	) {
		return slugMap;
	}

	const contentPrefix = `${profile.contentDir}/`;
	const validEntries: Array<{
		readonly localPath: PosixRelativePath;
		readonly localPathKey: string;
		readonly localWithoutExt: string;
		readonly localWithoutExtKey: string;
		readonly stem: string;
		readonly stemKey: string;
		readonly memberId: string;
		readonly url: string;
	}> = [];

	for (const entry of entries) {
		if (
			hasBidiOrInvisibleChar(entry.localPath)
			|| hasBidiOrInvisibleChar(entry.remotePath)
			|| !isSafeBatchRepoTargetPath(entry.remotePath)
			|| !hasNonDotfileMdExtension(entry.localPath)
			|| !hasNonDotfileMdExtension(entry.remotePath)
			|| !entry.remotePath.startsWith(contentPrefix)
			|| entry.remotePath.length <= contentPrefix.length
		) {
			continue;
		}
		let url: string;
		try {
			url = computePublishedNoteUrl(entry.remotePath, profile.contentDir, profile.siteBase);
		} catch {
			continue;
		}
		const localWithoutExt = stripMdExtension(entry.localPath);
		const stem = stripMdExtension(posixBasename(entry.localPath));
		validEntries.push({
			localPath: entry.localPath,
			localPathKey: normSlugKey(entry.localPath),
			localWithoutExt,
			localWithoutExtKey: normSlugKey(localWithoutExt),
			stem,
			stemKey: normSlugKey(stem),
			memberId: `${entry.localPath}\0${url}`,
			url,
		});
	}

	const localPathBuckets = new Map<string, Set<string>>();
	const localWithoutExtBuckets = new Map<string, Set<string>>();
	const stemBuckets = new Map<string, Set<string>>();

	const addToBucket = (buckets: Map<string, Set<string>>, key: string, member: string): void => {
		let set = buckets.get(key);
		if (!set) {
			set = new Set<string>();
			buckets.set(key, set);
		}
		set.add(member);
	};

	for (const item of validEntries) {
		addToBucket(localPathBuckets, item.localPathKey, item.memberId);
		addToBucket(localWithoutExtBuckets, item.localWithoutExtKey, item.memberId);
		addToBucket(stemBuckets, item.stemKey, item.memberId);
	}

	const emittedLowerKeys = new Set<string>();
	const setIfNoCiCollision = (key: string, url: string): void => {
		const keyLower = normSlugKey(key);
		if (!slugMap.has(key) && !emittedLowerKeys.has(keyLower)) {
			slugMap.set(key, url);
			emittedLowerKeys.add(keyLower);
		}
	};

	for (const item of validEntries) {
		if (localPathBuckets.get(item.localPathKey)?.size === 1) {
			setIfNoCiCollision(item.localPath, item.url);
		}
		const isRootNote = !item.localPath.includes('/');
		if (
			localWithoutExtBuckets.get(item.localWithoutExtKey)?.size === 1
			&& (!isRootNote || stemBuckets.get(item.stemKey)?.size === 1)
		) {
			setIfNoCiCollision(item.localWithoutExt, item.url);
		}
	}

	for (const item of validEntries) {
		if (stemBuckets.get(item.stemKey)?.size === 1) {
			setIfNoCiCollision(item.stem, item.url);
		}
	}

	return slugMap;
}
