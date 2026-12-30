import { unified, type Plugin } from 'unified';
import { math } from 'micromark-extension-math';
import { mathFromMarkdown, mathToMarkdown } from 'mdast-util-math';
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item';
import { gfmTaskListItemFromMarkdown, gfmTaskListItemToMarkdown } from 'mdast-util-gfm-task-list-item';
import remarkParse from 'remark-parse';
import remarkFrontmatter from 'remark-frontmatter';
import remarkStringify from 'remark-stringify';
import type {
	BlockContent,
	Blockquote,
	Code,
	DefinitionContent,
	Heading,
	Image,
	Link,
	List,
	ListItem,
	Paragraph,
	PhrasingContent,
	Root,
	RootContent,
	Strong,
	Table,
	TableCell,
	TableRow,
	Text,
	Yaml,
} from 'mdast';

import type { ClockPort, VaultSourcePort, YamlCodecPort } from './ports';
import type { CapturedAssetBytes, SnapshotAssetPin } from './media-pipeline';
import {
	computeAstroRelativeAssetPath,
	computePublicAssetUrl,
	deriveTargetNoteSlugAndPath,
	posixExtname,
	posixJoin,
	type RemotePathMigrationInfo,
} from '../domain/astro-paths';
import {
	gitBlobSha1Text,
	normalizeLfText,
	sha256Bytes,
	sha256Text,
	type ContentSha256,
	type GitBlobSha1,
	type IsoUtcTimestamp,
	type PosixRelativePath,
} from '../domain/v422-types';
import {
	hasBidiOrInvisibleChar,
	hasUnsafeKeysDeep,
	isPlainRecord,
	safeRepoTargetPath,
	safeVaultContentPath,
	sanitizeErrorSummary,
	stripBidiAndControlChars,
} from '../contracts/v422-security';
import {
	extractRawFrontmatterPrivacyFlags,
	type OutboundPrivacyFlag,
} from '../contracts/pre-publish-safety';
import type { AstroSiteProfileV1 } from '../contracts/site-profile';
import type { PublicationIndexRecordV1 } from '../contracts/publication-index';

const SUPPORTED_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['.jpg', '.jpeg', '.png']);
const DYNAMIC_QUERY_CODE_LANGUAGES: ReadonlySet<string> = new Set(['dataview', 'dataviewjs', 'templater']);

// Keep the existing CommonMark dialect; only task markers and TeX gain syntax.
const authoringSyntax: Plugin<[], Root> = function () {
	const data = this.data();
	(data.micromarkExtensions ??= []).push(gfmTaskListItem(), math());
	(data.fromMarkdownExtensions ??= []).push(gfmTaskListItemFromMarkdown(), mathFromMarkdown());
	(data.toMarkdownExtensions ??= []).push(gfmTaskListItemToMarkdown(), mathToMarkdown());
};
const markdownBase = unified().use(remarkFrontmatter, ['yaml']).use(authoringSyntax);
const markdownParser = markdownBase().use(remarkParse).freeze();
const mathHandler = (singleDollarTextMath: boolean) => {
	const handler = mathToMarkdown({ singleDollarTextMath }).handlers?.inlineMath;
	if (!handler) throw new Error('Missing inline math serializer.');
	return handler;
};
const standardInlineMath = mathHandler(true);
const displayInlineMath = mathHandler(false);

function serializeMarkdown(tree: Root, source: string): string {
	// Obsidian and the site's renderer distinguish $x$ from a same-line $$x$$.
	// Let the official handlers escape nested fences; keep the original display intent.
	return markdownBase().use(remarkStringify, {
		fence: '`',
		handlers: {
			inlineMath(node: PhrasingContent, parent, state, info) {
				const start = node.position?.start.offset;
				const display = start !== undefined && source.startsWith('$$', start);
				return (display ? displayInlineMath : standardInlineMath)(node, parent, state, info);
			},
		},
	}).stringify(tree);
}


export interface PublishSnapshot {
	readonly sourcePath: PosixRelativePath;
	readonly rawMarkdown: string;
	readonly sourceSha256: ContentSha256;
	readonly capturedAt: IsoUtcTimestamp;
	readonly assets: readonly SnapshotAssetPin[];
}

export interface NoteSnapshotManifest {
	readonly sourcePath: PosixRelativePath;
	readonly rawMarkdown: string;
	readonly sourceSha256: ContentSha256;
	readonly capturedAt: IsoUtcTimestamp;
	readonly assetPaths: readonly PosixRelativePath[];
}

export type UnresolvedRefAction = 'redact' | 'plain-text-confirmed';

export interface UnresolvedRefResolution {
	readonly refId: string;
	readonly action: UnresolvedRefAction;
}

export type ContentDiagnosticCode =
	| 'UNSAVED_EDITOR_BUFFER'
	| 'MALFORMED_YAML'
	| 'UNCLOSED_COMMENT'
	| 'PRIVATE_WIKILINK'
	| 'UNSUPPORTED_EMBED'
	| 'UNSUPPORTED_SYNTAX'
	| 'SIZE_IGNORED'
	| 'MISSING_ASSET'
	| 'REMOTE_PATH_MIGRATION'
	| 'MIGRATION_CASE_ONLY_COLLISION'
	| 'REMOTE_CASE_VARIANT_PATH_COLLISION'
	| 'CALLOUT_FOLD_STRIPPED'
	| 'UNSAFE_FRONTMATTER_KEYS';

export interface ContentDiagnostic {
	readonly code: ContentDiagnosticCode;
	readonly severity: 'blocking' | 'advisory';
	readonly message: string;
	readonly line?: number;
	readonly refId?: string;
	readonly vaultPath?: PosixRelativePath;
}

export interface AssetJob {
	readonly vaultPath: PosixRelativePath;
	readonly targetAssetDir: PosixRelativePath;
}

export interface ProcessedContentResult {
	readonly ok: boolean;
	readonly sourcePath: PosixRelativePath;
	readonly targetNotePath: PosixRelativePath;
	readonly slug: string;
	readonly derivedMarkdown: string;
	readonly noteSha256: ContentSha256;
	readonly noteGitBlobSha1: GitBlobSha1;
	readonly frontmatter: Readonly<Record<string, unknown>>;
	readonly rawFrontmatterPrivacyFlags?: readonly OutboundPrivacyFlag[];
	readonly assetJobs: readonly AssetJob[];
	readonly strippedCommentCount: number;
	readonly diagnostics: readonly ContentDiagnostic[];
	readonly migration: RemotePathMigrationInfo | null;
}

export interface SnapshotFreshnessResult {
	readonly fresh: boolean;
	readonly driftedPaths: readonly PosixRelativePath[];
}

export type StringLookup = ReadonlyMap<string, string> | Readonly<Record<string, string>>;
export type AssetPathLookup = ReadonlyMap<string, PosixRelativePath> | Readonly<Record<string, PosixRelativePath>>;
export type ResolutionLookup = ReadonlyMap<string, UnresolvedRefAction> | Readonly<Record<string, UnresolvedRefAction>>;

export interface ContentProcessOptions {
	readonly publishedSlugMap: StringLookup;
	readonly existingRecord: PublicationIndexRecordV1 | null;
	readonly resolutions?: ResolutionLookup;
	readonly processedAssetPathsBySource: AssetPathLookup;
	readonly resolveVaultAssetPath: (linkTarget: string, fromSourcePath: PosixRelativePath) => PosixRelativePath | null;
	readonly onResolvedPublishedLink?: (noteTarget: string, resolvedUrl: string) => void;
}

function isReadonlyMap<T>(value: ReadonlyMap<string, T> | Readonly<Record<string, T>>): value is ReadonlyMap<string, T> {
	return value instanceof Map;
}

function lookupMapOrRecord<T>(source: ReadonlyMap<string, T> | Readonly<Record<string, T>> | undefined, key: string): T | undefined {
	if (!source) {
		return undefined;
	}
	if (isReadonlyMap(source)) {
		return source.get(key);
	}
	if (Object.prototype.hasOwnProperty.call(source, key)) {
		return source[key];
	}
	return undefined;
}

function normLookupKey(value: string): string {
	return value.normalize('NFC').toLowerCase();
}

function lookupPublishedUrl(publishedSlugMap: StringLookup, noteTarget: string): string | undefined {
	if (hasBidiOrInvisibleChar(noteTarget)) {
		return undefined;
	}
	const direct = lookupMapOrRecord(publishedSlugMap, noteTarget);
	if (direct !== undefined) {
		return direct;
	}
	// Only append ".md" for path-qualified targets; bare stems must never bypass root-note stem-ambiguity suppression.
	const allowMdFallback = noteTarget.includes('/') && !noteTarget.toLowerCase().endsWith('.md');
	if (allowMdFallback) {
		const withExt = lookupMapOrRecord(publishedSlugMap, `${noteTarget}.md`);
		if (withExt !== undefined) {
			return withExt;
		}
	}
	const targetNorm = normLookupKey(noteTarget);
	const targetWithMdNorm = allowMdFallback ? `${targetNorm}.md` : null;
	const exactMatches = new Set<string>();
	const withMdMatches = new Set<string>();
	const matchedUrls = new Set<string>();
	const entries: Iterable<[string, string]> = isReadonlyMap(publishedSlugMap)
		? publishedSlugMap.entries()
		: Object.entries<string>(publishedSlugMap);
	for (const [key, value] of entries) {
		const keyNorm = normLookupKey(key);
		if (keyNorm === targetNorm) {
			exactMatches.add(key);
			matchedUrls.add(value);
		} else if (targetWithMdNorm !== null && keyNorm === targetWithMdNorm) {
			withMdMatches.add(key);
			matchedUrls.add(value);
		}
	}
	if (exactMatches.size > 1 || withMdMatches.size > 1 || matchedUrls.size !== 1) {
		return undefined;
	}
	for (const url of matchedUrls) {
		return url;
	}
	return undefined;
}

function isRemoteOrAbsoluteUrl(value: string): boolean {
	const trimmed = value.trim();
	return (
		trimmed.startsWith('/')
		|| /^https?:\/\//i.test(trimmed)
		|| /^data:/i.test(trimmed)
	);
}

function safeDecodeLocalUrl(url: string): string {
	if (/%(?:2e%2e|2f|5c)/i.test(url)) {
		return url;
	}
	try {
		return decodeURIComponent(url);
	} catch {
		return url;
	}
}

function slugifyHeadingAnchor(heading: string): string {
	return heading
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9\s-]+/g, '')
		.replace(/\s+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
}

function lineAtOffset(startLine: number | undefined, text: string, offset: number): number | undefined {
	if (startLine === undefined) {
		return undefined;
	}
	let line = startLine;
	for (let index = 0; index < offset && index < text.length; index += 1) {
		if (text[index] === '\n') {
			line += 1;
		}
	}
	return line;
}

interface CommentStripState {
	inComment: boolean;
	openLine: number | undefined;
	strippedCount: number;
}

function stripCommentsFromTextValue(
	value: string,
	startLine: number | undefined,
	state: CommentStripState,
): string {
	let result = '';
	let cursor = 0;

	while (cursor < value.length) {
		const markerIndex = value.indexOf('%%', cursor);
		if (markerIndex === -1) {
			if (!state.inComment) {
				result += value.slice(cursor);
			}
			break;
		}

		if (!state.inComment) {
			result += value.slice(cursor, markerIndex);
			state.inComment = true;
			state.openLine = lineAtOffset(startLine, value, markerIndex);
		} else {
			state.inComment = false;
			state.strippedCount += 1;
		}
		cursor = markerIndex + 2;
	}

	return result;
}

function stripCommentsInPhrasingList(
	nodes: readonly PhrasingContent[],
	state: CommentStripState,
): PhrasingContent[] {
	const out: PhrasingContent[] = [];

	for (const node of nodes) {
		if (node.type === 'text') {
			const cleaned = stripCommentsFromTextValue(node.value, node.position?.start.line, state);
			if (cleaned.length > 0) {
				out.push({
					type: 'text',
					value: cleaned,
					...(node.position ? { position: node.position } : {}),
				});
			}
			continue;
		}

		if (node.type === 'inlineCode') {
			if (!state.inComment) {
				out.push(node);
			}
			continue;
		}

		if (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete' || node.type === 'link') {
			const children = stripCommentsInPhrasingList(node.children, state);
			if (children.length > 0) {
				out.push({ ...node, children });
			}
			continue;
		}

		if (!state.inComment) {
			out.push(node);
		}
	}

	return out;
}

function stripCommentsInBlockList<T extends RootContent>(
	nodes: readonly T[],
	state: CommentStripState,
): T[] {
	const out: T[] = [];

	for (const node of nodes) {
		if (node.type === 'yaml' || node.type === 'code') {
			if (!state.inComment) {
				out.push(node);
			}
			continue;
		}

		if (node.type === 'paragraph') {
			const children = stripCommentsInPhrasingList(node.children, state);
			const nonWhitespace = children.some((child) => child.type !== 'text' || child.value.trim().length > 0);
			if (nonWhitespace) {
				out.push({ ...node, children });
			}
			continue;
		}

		if (node.type === 'heading') {
			const children = stripCommentsInPhrasingList(node.children, state);
			if (children.length > 0) {
				out.push({ ...node, children });
			}
			continue;
		}

		if (node.type === 'blockquote') {
			const children = stripCommentsInBlockList<BlockContent | DefinitionContent>(node.children, state);
			if (children.length > 0) {
				out.push({ ...node, children });
			}
			continue;
		}

		if (node.type === 'list') {
			const items: ListItem[] = [];
			for (const item of node.children) {
				const children = stripCommentsInBlockList<BlockContent | DefinitionContent>(item.children, state);
				if (children.length > 0) {
					items.push({ ...item, children });
				}
			}
			if (items.length > 0) {
				out.push({ ...node, children: items });
			}
			continue;
		}

		if (node.type === 'table') {
			const rows: TableRow[] = [];
			for (const row of node.children) {
				const cells: TableCell[] = [];
				for (const cell of row.children) {
					const children = stripCommentsInPhrasingList(cell.children, state);
					cells.push({ ...cell, children });
				}
				rows.push({ ...row, children: cells });
			}
			if (!state.inComment) {
				out.push({ ...node, children: rows });
			}
			continue;
		}

		if (node.type === 'footnoteDefinition') {
			const children = stripCommentsInBlockList<BlockContent | DefinitionContent>(node.children, state);
			if (children.length > 0) {
				out.push({ ...node, children });
			}
			continue;
		}

		if (!state.inComment) {
			out.push(node);
		}
	}

	return out;
}

function stripObsidianComments(root: Root): {
	readonly root: Root;
	readonly strippedCount: number;
	readonly unclosedLine: number | undefined;
	readonly hasUnclosedComment: boolean;
} {
	const state: CommentStripState = {
		inComment: false,
		openLine: undefined,
		strippedCount: 0,
	};
	const children = stripCommentsInBlockList<RootContent>(root.children, state);
	return {
		root: { ...root, children },
		strippedCount: state.strippedCount,
		unclosedLine: state.inComment ? state.openLine : undefined,
		hasUnclosedComment: state.inComment,
	};
}

interface ParsedWikilinkOrEmbed {
	readonly kind: 'embed' | 'wikilink';
	readonly start: number;
	readonly end: number;
	readonly inner: string;
}

function findNextObsidianToken(text: string, fromIndex: number): ParsedWikilinkOrEmbed | null {
	let cursor = fromIndex;
	while (cursor < text.length) {
		const openIdx = text.indexOf('[[', cursor);
		if (openIdx === -1) {
			return null;
		}
		const isEmbed = openIdx > 0 && text[openIdx - 1] === '!';
		const start = isEmbed ? openIdx - 1 : openIdx;
		const closeIdx = text.indexOf(']]', openIdx + 2);
		if (closeIdx === -1) {
			return null;
		}
		const inner = text.slice(openIdx + 2, closeIdx);
		if (inner.includes('\n')) {
			cursor = openIdx + 2;
			continue;
		}
		return {
			kind: isEmbed ? 'embed' : 'wikilink',
			start,
			end: closeIdx + 2,
			inner,
		};
	}
	return null;
}

function extractFrontmatterImageLinkTarget(rawValue: string): { readonly target: string; readonly hasModifier: boolean } | null {
	const trimmed = rawValue.trim();
	if (trimmed.length === 0 || isRemoteOrAbsoluteUrl(trimmed)) {
		return null;
	}
	if (trimmed.startsWith('[[') && trimmed.endsWith(']]')) {
		const inner = trimmed.slice(2, -2);
		const pipeIdx = inner.indexOf('|');
		const targetPart = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim();
		const target = (targetPart.split('#')[0] ?? '').trim();
		return target.length > 0 ? { target, hasModifier: pipeIdx !== -1 } : null;
	}
	if (trimmed.startsWith('![[') && trimmed.endsWith(']]')) {
		const inner = trimmed.slice(3, -2);
		const pipeIdx = inner.indexOf('|');
		const targetPart = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim();
		const target = (targetPart.split('#')[0] ?? '').trim();
		return target.length > 0 ? { target, hasModifier: pipeIdx !== -1 } : null;
	}
	return { target: trimmed, hasModifier: false };
}

function isCalloutHeadingParagraph(node: Blockquote['children'][number] | undefined): {
	readonly calloutType: string;
	readonly foldMarker: string | undefined;
	readonly inlineTitle: string;
	readonly bodyRemainder: string | undefined;
	readonly remainingChildren: readonly PhrasingContent[];
	readonly line: number | undefined;
} | null {
	if (!node || node.type !== 'paragraph') {
		return null;
	}
	const first = node.children[0];
	if (!first || first.type !== 'text') {
		return null;
	}
	const match = /^\[!([A-Za-z0-9_-]+)\]([+-])?(?:[ \t]+([^\n]*))?(?:\n([\s\S]*))?$/.exec(first.value);
	if (!match) {
		return null;
	}
	return {
		calloutType: match[1] ?? 'note',
		foldMarker: match[2],
		inlineTitle: (match[3] ?? '').trim(),
		bodyRemainder: match[4],
		remainingChildren: node.children.slice(1),
		line: node.position?.start.line,
	};
}

export class ContentPipeline {
	public constructor(
		private readonly vault: VaultSourcePort,
		private readonly yaml: YamlCodecPort,
		private readonly clock: ClockPort,
	) {}

	public async findUnsavedViews(sourcePath: PosixRelativePath): Promise<readonly string[]> {
		return this.vault.findUnsavedViews(sourcePath);
	}

	public discoverReferencedAssets(
		rawMarkdown: string,
		profile: AstroSiteProfileV1,
		sourcePath: PosixRelativePath,
		resolveAssetPath: (linkTarget: string, fromSourcePath: PosixRelativePath) => PosixRelativePath | null,
	): readonly PosixRelativePath[] {
		const parsedTree = markdownParser.parse(normalizeLfText(rawMarkdown));
		const stripped = stripObsidianComments(parsedTree);
		const discovered: PosixRelativePath[] = [];
		const seen = new Set<string>();

		const recordTarget = (rawTarget: string): void => {
			const cleanTarget = safeDecodeLocalUrl(rawTarget.trim());
			const ext = posixExtname(cleanTarget);
			if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
				return;
			}
			const resolved = resolveAssetPath(cleanTarget, sourcePath);
			if (resolved !== null && !seen.has(resolved)) {
				seen.add(resolved);
				discovered.push(resolved);
			}
		};

		const firstNode = stripped.root.children[0];
		if (firstNode && firstNode.type === 'yaml' && firstNode.value.trim().length > 0) {
			try {
				const parsedYaml: unknown = this.yaml.parse(firstNode.value);
				if (isPlainRecord(parsedYaml) && !hasUnsafeKeysDeep(parsedYaml, { allowValidDate: true })) {
					const imageKeySet = new Set(profile.frontmatterImageKeys);
					for (const [key, value] of Object.entries(parsedYaml)) {
						const mappedKey = Object.prototype.hasOwnProperty.call(profile.frontmatterFieldMap, key)
							? (profile.frontmatterFieldMap[key] ?? key)
							: key;
						if (!imageKeySet.has(key) && !imageKeySet.has(mappedKey)) {
							continue;
						}
						if (typeof value === 'string') {
							const extracted = extractFrontmatterImageLinkTarget(value);
							if (extracted) {
								recordTarget(extracted.target);
							}
						}
					}
				}
			} catch {
				// Malformed YAML is surfaced deterministically by process().
			}
		}

		const visitPhrasing = (nodes: readonly PhrasingContent[]): void => {
			for (const node of nodes) {
				if (node.type === 'inlineCode') {
					continue;
				}
				if (node.type === 'image') {
					if (!isRemoteOrAbsoluteUrl(node.url)) {
						recordTarget(node.url);
					}
					continue;
				}
				if (node.type === 'text') {
					let cursor = 0;
					while (cursor < node.value.length) {
						const token = findNextObsidianToken(node.value, cursor);
						if (!token) {
							break;
						}
						if (token.kind === 'embed') {
							const pipeIdx = token.inner.indexOf('|');
							const targetPart = (pipeIdx === -1 ? token.inner : token.inner.slice(0, pipeIdx)).trim();
							const target = (targetPart.split('#')[0] ?? '').trim();
							if (target.length > 0) {
								recordTarget(target);
							}
						}
						cursor = token.end;
					}
					continue;
				}
				if (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete' || node.type === 'link') {
					visitPhrasing(node.children);
				}
			}
		};

		const visitBlocks = (nodes: readonly RootContent[]): void => {
			for (const node of nodes) {
				if (node.type === 'yaml' || node.type === 'code') {
					continue;
				}
				if (node.type === 'paragraph' || node.type === 'heading') {
					visitPhrasing(node.children);
					continue;
				}
				if (node.type === 'blockquote' || node.type === 'footnoteDefinition') {
					visitBlocks(node.children);
					continue;
				}
				if (node.type === 'list') {
					for (const item of node.children) {
						visitBlocks(item.children);
					}
					continue;
				}
				if (node.type === 'table') {
					for (const row of node.children) {
						for (const cell of row.children) {
							visitPhrasing(cell.children);
						}
					}
				}
			}
		};

		visitBlocks(stripped.root.children);
		return discovered;
	}

	public async captureNoteSnapshotManifest(
		sourcePath: PosixRelativePath,
		profile: AstroSiteProfileV1,
	): Promise<NoteSnapshotManifest> {
		const configDir = this.vault.getConfigDir();
		if (!safeVaultContentPath(sourcePath, configDir)) {
			throw new TypeError('Source note path points to an invalid or protected vault location.');
		}

		const unsavedViews = await this.findUnsavedViews(sourcePath);
		if (unsavedViews.length > 0) {
			throw new Error(`UNSAVED_EDITOR_BUFFER: Save open editor changes before capturing "${sourcePath}".`);
		}

		const rawMarkdown = await this.vault.readNote(sourcePath);
		if (rawMarkdown === null) {
			throw new Error(`Source note "${sourcePath}" could not be read from the vault.`);
		}

		const sourceSha256 = await sha256Text(rawMarkdown);
		const assetPaths = this.discoverReferencedAssets(
			rawMarkdown,
			profile,
			sourcePath,
			(linkTarget, fromSourcePath) => this.vault.resolveLinkTarget(linkTarget, fromSourcePath),
		);

		for (const assetPath of assetPaths) {
			const assetPathText: string = assetPath;
			if (!safeVaultContentPath(assetPath, configDir)) {
				throw new TypeError(`Referenced asset "${assetPathText}" points to an invalid or protected vault location.`);
			}
		}

		return Object.freeze({
			sourcePath,
			rawMarkdown,
			sourceSha256,
			capturedAt: this.clock.nowIso(),
			assetPaths: Object.freeze([...assetPaths]),
		});
	}

	public finalizeSnapshotWithAssetPins(
		manifest: NoteSnapshotManifest,
		assetPins: readonly SnapshotAssetPin[],
	): PublishSnapshot {
		return Object.freeze({
			sourcePath: manifest.sourcePath,
			rawMarkdown: manifest.rawMarkdown,
			sourceSha256: manifest.sourceSha256,
			capturedAt: manifest.capturedAt,
			assets: Object.freeze([...assetPins]),
		});
	}

	public async captureSnapshot(
		sourcePath: PosixRelativePath,
		profile: AstroSiteProfileV1,
	): Promise<PublishSnapshot & { readonly assets: readonly CapturedAssetBytes[] }> {
		const manifest = await this.captureNoteSnapshotManifest(sourcePath, profile);
		const capturedAssets: CapturedAssetBytes[] = [];
		for (const assetPath of manifest.assetPaths) {
			const rawBytes = await this.vault.readAssetBytes(assetPath);
			if (rawBytes === null) {
				continue;
			}
			const copy = new Uint8Array(rawBytes.byteLength);
			copy.set(rawBytes);
			const assetSha256 = await sha256Bytes(copy);
			capturedAssets.push(Object.freeze({
				vaultPath: assetPath,
				bytes: copy,
				assetSha256,
			}));
		}

		return Object.freeze({
			sourcePath: manifest.sourcePath,
			rawMarkdown: manifest.rawMarkdown,
			sourceSha256: manifest.sourceSha256,
			capturedAt: manifest.capturedAt,
			assets: Object.freeze(capturedAssets),
		});
	}

	public async verifySnapshotFreshness(snapshot: PublishSnapshot): Promise<SnapshotFreshnessResult> {
		const driftedPaths: PosixRelativePath[] = [];
		const unsavedViews = await this.findUnsavedViews(snapshot.sourcePath);

		if (unsavedViews.length > 0) {
			driftedPaths.push(snapshot.sourcePath);
		} else {
			const currentMarkdown = await this.vault.readNote(snapshot.sourcePath);
			if (currentMarkdown === null || await sha256Text(currentMarkdown) !== snapshot.sourceSha256) {
				driftedPaths.push(snapshot.sourcePath);
			}
		}

		for (const asset of snapshot.assets) {
			const currentBytes = await this.vault.readAssetBytes(asset.vaultPath);
			if (currentBytes === null || await sha256Bytes(currentBytes) !== asset.assetSha256) {
				driftedPaths.push(asset.vaultPath);
			}
		}

		return {
			fresh: driftedPaths.length === 0,
			driftedPaths,
		};
	}

	public resolveTargetNotePath(
		snapshot: { readonly sourcePath: PosixRelativePath; readonly rawMarkdown: string },
		profile: AstroSiteProfileV1,
		existingRecord: PublicationIndexRecordV1 | null,
	):
		| {
			readonly ok: true;
			readonly slug: string;
			readonly targetPath: PosixRelativePath;
			readonly migration: RemotePathMigrationInfo | null;
		}
		| { readonly ok: false } {
		const normalizedSource = normalizeLfText(snapshot.rawMarkdown);
		const parsedRoot = markdownParser.parse(normalizedSource);
		const stripped = stripObsidianComments(parsedRoot);
		const frontmatterRes = this.extractMappedFrontmatter(stripped.root, profile);
		if (!frontmatterRes.ok) {
			return { ok: false };
		}
		const derived = deriveTargetNoteSlugAndPath(
			snapshot.sourcePath,
			frontmatterRes.mappedFrontmatter,
			profile,
			existingRecord,
		);
		return {
			ok: true,
			slug: derived.slug,
			targetPath: derived.targetPath,
			migration: derived.migration,
		};
	}

	private extractMappedFrontmatter(
		workingTree: Root,
		profile: AstroSiteProfileV1,
	):
		| {
			readonly ok: true;
			readonly topYaml: Yaml | null;
			readonly mappedFrontmatter: Record<string, unknown>;
			readonly rawFrontmatterPrivacyFlags: readonly OutboundPrivacyFlag[];
			readonly imageKeyAliases: ReadonlySet<string>;
		}
		| {
			readonly ok: false;
			readonly diagnostic: ContentDiagnostic;
		} {
		const firstWorkingNode = workingTree.children[0];
		const topYaml = firstWorkingNode?.type === 'yaml' ? firstWorkingNode : null;
		const rawFrontmatter: Record<string, unknown> = {};

		if (topYaml && topYaml.value.trim().length > 0) {
			let parsedYaml: unknown;
			try {
				parsedYaml = this.yaml.parse(topYaml.value);
			} catch (error: unknown) {
				return {
					ok: false,
					diagnostic: {
						code: 'MALFORMED_YAML',
						severity: 'blocking',
						message: `Malformed YAML frontmatter: ${sanitizeErrorSummary(error)}`,
						...(topYaml.position?.start.line !== undefined ? { line: topYaml.position.start.line } : {}),
					},
				};
			}

			if (parsedYaml !== undefined) {
				if (hasUnsafeKeysDeep(parsedYaml, { allowValidDate: true }) || !isPlainRecord(parsedYaml)) {
					return {
						ok: false,
						diagnostic: {
							code: 'MALFORMED_YAML',
							severity: 'blocking',
							message: 'YAML frontmatter root must be a safe key-value mapping.',
							...(topYaml.position?.start.line !== undefined ? { line: topYaml.position.start.line } : {}),
						},
					};
				}

				for (const [key, value] of Object.entries(parsedYaml)) {
					rawFrontmatter[key] = value;
				}
			}
		}

		const mappedFrontmatter: Record<string, unknown> = {};
		const imageKeySet = new Set(profile.frontmatterImageKeys);
		const imageKeyAliases = new Set<string>(profile.frontmatterImageKeys);

		for (const [sourceKey, value] of Object.entries(rawFrontmatter)) {
			const hasCustomMapping = Object.prototype.hasOwnProperty.call(profile.frontmatterFieldMap, sourceKey);
			const targetKey = hasCustomMapping ? (profile.frontmatterFieldMap[sourceKey] ?? sourceKey) : sourceKey;

			if (targetKey === '__proto__' || targetKey === 'constructor' || targetKey === 'prototype') {
				return {
					ok: false,
					diagnostic: {
						code: 'UNSAFE_FRONTMATTER_KEYS',
						severity: 'blocking',
						message: `Frontmatter field mapping target "${targetKey}" is unsafe.`,
					},
				};
			}

			if (imageKeySet.has(sourceKey) || imageKeySet.has(targetKey)) {
				imageKeyAliases.add(targetKey);
			}
			mappedFrontmatter[targetKey] = value;
		}

		return {
			ok: true,
			topYaml,
			mappedFrontmatter,
			rawFrontmatterPrivacyFlags: extractRawFrontmatterPrivacyFlags(rawFrontmatter),
			imageKeyAliases,
		};
	}

	public async process(
		snapshot: PublishSnapshot,
		profile: AstroSiteProfileV1,
		options: ContentProcessOptions,
	): Promise<ProcessedContentResult> {
		const diagnostics: ContentDiagnostic[] = [];
		const normalizedSource = normalizeLfText(snapshot.rawMarkdown);
		const parsedRoot = markdownParser.parse(normalizedSource);
		const stripped = stripObsidianComments(parsedRoot);

		if (stripped.hasUnclosedComment) {
			diagnostics.push({
				code: 'UNCLOSED_COMMENT',
				severity: 'blocking',
				message: 'Unclosed Obsidian %% comment block detected; close or remove the comment before publishing.',
				...(stripped.unclosedLine !== undefined ? { line: stripped.unclosedLine } : {}),
			});
		}

		const workingTree = stripped.root;
		const frontmatterRes = this.extractMappedFrontmatter(workingTree, profile);
		if (!frontmatterRes.ok) {
			diagnostics.push(frontmatterRes.diagnostic);
			return this.buildFailedResult(snapshot, profile, options.existingRecord, stripped.strippedCount, diagnostics);
		}
		const { topYaml, mappedFrontmatter, rawFrontmatterPrivacyFlags, imageKeyAliases } = frontmatterRes;

		const derivedPathResult = deriveTargetNoteSlugAndPath(
			snapshot.sourcePath,
			mappedFrontmatter,
			profile,
			options.existingRecord,
		);
		if (derivedPathResult.diagnostic !== null) {
			diagnostics.push({
				code: derivedPathResult.diagnostic.code,
				severity: 'blocking',
				message: derivedPathResult.diagnostic.message,
			});
		}

		const targetNotePath = derivedPathResult.targetPath;
		const slug = derivedPathResult.slug;
		const isTargetPathSafe = safeRepoTargetPath(targetNotePath);
		if (!isTargetPathSafe) {
			diagnostics.push({
				code: 'MALFORMED_YAML',
				severity: 'blocking',
				message: `Derived target note path "${targetNotePath}" violates repository safety constraints.`,
			});
		}

		const migration = derivedPathResult.diagnostic === null && isTargetPathSafe
			? derivedPathResult.migration
			: null;
		if (migration !== null) {
			const oldLower = migration.oldRemotePath.normalize('NFC').toLowerCase();
			const newLower = migration.newRemotePath.normalize('NFC').toLowerCase();
			const safeOld = stripBidiAndControlChars(migration.oldRemotePath);
			const safeNew = stripBidiAndControlChars(migration.newRemotePath);
			if (oldLower === newLower) {
				diagnostics.push({
					code: 'MIGRATION_CASE_ONLY_COLLISION',
					severity: 'blocking',
					message: `Case-only renames are blocked for cross-OS safety (${safeOld} -> ${safeNew}). Migrate through a distinct intermediate slug or resolve casing on GitHub and relink.`,
				});
			} else {
				diagnostics.push({
					code: 'REMOTE_PATH_MIGRATION',
					severity: 'advisory',
					message: `Remote path migration detected: ${safeOld} -> ${safeNew}`,
				});
			}
		}

		const targetAssetDir = posixJoin(profile.assetsDir, slug);
		const assetJobs: AssetJob[] = [];
		const seenAssetJobs = new Set<string>();

		const configDir = this.vault.getConfigDir();
		const resolveAndRewriteAssetUrl = (
			rawTarget: string,
			line: number | undefined,
		): string | null => {
			const cleanTarget = safeDecodeLocalUrl(rawTarget.trim());
			const resolvedVaultPath = options.resolveVaultAssetPath(cleanTarget, snapshot.sourcePath);
			if (resolvedVaultPath === null || !safeVaultContentPath(resolvedVaultPath, configDir)) {
				diagnostics.push({
					code: 'MISSING_ASSET',
					severity: 'blocking',
					message: `Referenced asset "${rawTarget}" could not be resolved safely in the vault.`,
					...(line !== undefined ? { line } : {}),
				});
				return null;
			}

			if (!seenAssetJobs.has(resolvedVaultPath)) {
				seenAssetJobs.add(resolvedVaultPath);
				assetJobs.push({
					vaultPath: resolvedVaultPath,
					targetAssetDir,
				});
			}

			const targetRepoPath = lookupMapOrRecord(options.processedAssetPathsBySource, resolvedVaultPath);
			if (!targetRepoPath) {
				diagnostics.push({
					code: 'MISSING_ASSET',
					severity: 'blocking',
					message: `Referenced asset "${resolvedVaultPath}" was not produced by the media pipeline.`,
					vaultPath: resolvedVaultPath,
					...(line !== undefined ? { line } : {}),
				});
				return null;
			}

			if (profile.assetMode === 'public') {
				return computePublicAssetUrl(targetRepoPath, profile.siteBase);
			}
			return computeAstroRelativeAssetPath(targetNotePath, targetRepoPath);
		};

		for (const imageKey of imageKeyAliases) {
			if (!Object.prototype.hasOwnProperty.call(mappedFrontmatter, imageKey)) {
				continue;
			}
			const rawValue = mappedFrontmatter[imageKey];
			if (typeof rawValue !== 'string') {
				continue;
			}
			const extracted = extractFrontmatterImageLinkTarget(rawValue);
			if (!extracted) {
				continue;
			}
			if (!SUPPORTED_IMAGE_EXTENSIONS.has(posixExtname(safeDecodeLocalUrl(extracted.target)))) {
				diagnostics.push({
					code: 'UNSUPPORTED_EMBED',
					severity: 'blocking',
					message: `Unsupported image format in frontmatter "${imageKey}": "${extracted.target}". Only JPEG and PNG are supported in M1.`,
					...(topYaml?.position?.start.line !== undefined ? { line: topYaml.position.start.line } : {}),
				});
				continue;
			}
			if (extracted.hasModifier) {
				diagnostics.push({
					code: 'SIZE_IGNORED',
					severity: 'advisory',
					message: `Size/alias modifier on frontmatter image "${imageKey}" was ignored for Astro output.`,
					...(topYaml?.position?.start.line !== undefined ? { line: topYaml.position.start.line } : {}),
				});
			}
			const rewritten = resolveAndRewriteAssetUrl(extracted.target, topYaml?.position?.start.line);
			if (rewritten !== null) {
				mappedFrontmatter[imageKey] = rewritten;
			}
		}

		const scanPlainTextAdvisories = (plain: string, baseLine: number | undefined): void => {
			const highlightPattern = /==[^=\n]+==/g;
			let highlightMatch = highlightPattern.exec(plain);
			while (highlightMatch !== null) {
				diagnostics.push({
					code: 'UNSUPPORTED_SYNTAX',
					severity: 'advisory',
					message: 'Obsidian ==highlight== syntax is preserved verbatim as plain text in Astro output.',
					...(lineAtOffset(baseLine, plain, highlightMatch.index) !== undefined
						? { line: lineAtOffset(baseLine, plain, highlightMatch.index) }
						: {}),
				});
				highlightMatch = highlightPattern.exec(plain);
			}

			const blockIdPattern = /(?:^|\s)\^[A-Za-z0-9-]+$/gm;
			let blockMatch = blockIdPattern.exec(plain);
			while (blockMatch !== null) {
				diagnostics.push({
					code: 'UNSUPPORTED_SYNTAX',
					severity: 'advisory',
					message: 'Obsidian ^block-id marker is preserved verbatim as plain text in Astro output.',
					...(lineAtOffset(baseLine, plain, blockMatch.index) !== undefined
						? { line: lineAtOffset(baseLine, plain, blockMatch.index) }
						: {}),
				});
				blockMatch = blockIdPattern.exec(plain);
			}
		};

		const transformTextNode = (node: Text, insideLink: boolean): PhrasingContent[] => {
			const value = node.value;
			const baseLine = node.position?.start.line;
			const output: PhrasingContent[] = [];
			let cursor = 0;

			while (cursor < value.length) {
				const token = findNextObsidianToken(value, cursor);
				if (!token) {
					const trailing = value.slice(cursor);
					if (trailing.length > 0) {
						scanPlainTextAdvisories(trailing, lineAtOffset(baseLine, value, cursor));
						output.push({ type: 'text', value: trailing });
					}
					break;
				}

				if (token.start > cursor) {
					const prefix = value.slice(cursor, token.start);
					scanPlainTextAdvisories(prefix, lineAtOffset(baseLine, value, cursor));
					output.push({ type: 'text', value: prefix });
				}

				const tokenLine = lineAtOffset(baseLine, value, token.start);

				if (token.kind === 'embed') {
					const pipeIdx = token.inner.indexOf('|');
					const targetPart = (pipeIdx === -1 ? token.inner : token.inner.slice(0, pipeIdx)).trim();
					const modifier = pipeIdx === -1 ? null : token.inner.slice(pipeIdx + 1).trim();
					const target = (targetPart.split('#')[0] ?? '').trim();
					const ext = posixExtname(target);

					if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
						diagnostics.push({
							code: 'UNSUPPORTED_EMBED',
							severity: 'blocking',
							refId: `embed:${token.inner}`,
							message: `Unsupported embed "![[${token.inner}]]"; only local JPEG and PNG image embeds are supported in M1.`,
							...(tokenLine !== undefined ? { line: tokenLine } : {}),
						});
						output.push({ type: 'text', value: `![[${token.inner}]]` });
					} else {
						if (modifier !== null && modifier.length > 0) {
							diagnostics.push({
								code: 'SIZE_IGNORED',
								severity: 'advisory',
								message: `Embed size/caption modifier "|${modifier}" on "${target}" was ignored for Astro output.`,
								...(tokenLine !== undefined ? { line: tokenLine } : {}),
							});
						}
						const rewrittenUrl = resolveAndRewriteAssetUrl(target, tokenLine);
						if (rewrittenUrl !== null) {
							const imageNode: Image = {
								type: 'image',
								url: rewrittenUrl,
								alt: '',
							};
							output.push(imageNode);
						} else {
							output.push({ type: 'text', value: `![[${token.inner}]]` });
						}
					}
				} else {
					const pipeIdx = token.inner.indexOf('|');
					const targetPart = (pipeIdx === -1 ? token.inner : token.inner.slice(0, pipeIdx)).trim();
					const aliasPart = pipeIdx === -1 ? null : token.inner.slice(pipeIdx + 1).trim();
					const hashIdx = targetPart.indexOf('#');
					const noteTarget = (hashIdx === -1 ? targetPart : targetPart.slice(0, hashIdx)).trim();
					const subTarget = hashIdx === -1 ? null : targetPart.slice(hashIdx + 1).trim();
					const label = aliasPart && aliasPart.length > 0
						? aliasPart
						: noteTarget.length > 0
							? noteTarget
							: token.inner;
					const publishedUrl = noteTarget.length > 0
						? lookupPublishedUrl(options.publishedSlugMap, noteTarget)
						: undefined;

					if (subTarget !== null && subTarget.startsWith('^') && (noteTarget.length === 0 || publishedUrl !== undefined)) {
						diagnostics.push({
							code: 'UNSUPPORTED_SYNTAX',
							severity: 'advisory',
							refId: `wikilink:${token.inner}`,
							message: `Block-reference wikilink "[[${token.inner}]]" is unsupported and preserved verbatim.`,
							...(tokenLine !== undefined ? { line: tokenLine } : {}),
						});
						output.push({ type: 'text', value: `[[${token.inner}]]` });
					} else if (publishedUrl !== undefined) {
						let headingAnchor = '';
						if (subTarget !== null && subTarget.length > 0) {
							const sluggedHeading = slugifyHeadingAnchor(subTarget);
							if (sluggedHeading.length > 0) {
								headingAnchor = `#${sluggedHeading}`;
							}
						}
						if (insideLink) {
							output.push({ type: 'text', value: label });
						} else {
							options.onResolvedPublishedLink?.(noteTarget, publishedUrl);
							const linkNode: Link = {
								type: 'link',
								url: `${publishedUrl}${headingAnchor}`,
								children: [{ type: 'text', value: label }],
							};
							output.push(linkNode);
						}
					} else {
						const refId = `wikilink:${token.inner}`;
						const resolution = lookupMapOrRecord(options.resolutions, refId);
						if (resolution === 'redact') {
							// Explicitly redacted: omit node from public output.
						} else if (resolution === 'plain-text-confirmed') {
							output.push({ type: 'text', value: label });
						} else {
							diagnostics.push({
								code: 'PRIVATE_WIKILINK',
								severity: 'blocking',
								refId,
								message: `Unpublished wikilink "[[${stripBidiAndControlChars(token.inner)}]]" cannot be published without an explicit resolution ("redact" or "plain-text-confirmed").`,
								...(tokenLine !== undefined ? { line: tokenLine } : {}),
							});
							output.push({ type: 'text', value: `[[${token.inner}]]` });
						}
					}
				}

				cursor = token.end;
			}

			return output;
		};

		const guardMath = (value: string, line: number | undefined): void => {
			if (value.includes('%%') || value.includes('[[')) {
				diagnostics.push({
					code: 'UNSUPPORTED_SYNTAX',
					severity: 'blocking',
					message: 'Ambiguous Obsidian comment or reference inside a formula; resolve it before publication.',
					...(line !== undefined ? { line } : {}),
				});
			}
		};

		const transformPhrasingList = (nodes: readonly PhrasingContent[], insideLink: boolean): PhrasingContent[] => {
			const out: PhrasingContent[] = [];
			for (const node of nodes) {
				if (node.type === 'inlineMath') {
					guardMath(node.value, node.position?.start.line);
					out.push(node);
					continue;
				}
				if (node.type === 'inlineCode') {
					out.push(node);
					continue;
				}
				if (node.type === 'text') {
					out.push(...transformTextNode(node, insideLink));
					continue;
				}
				if (node.type === 'image') {
					if (!isRemoteOrAbsoluteUrl(node.url)) {
						const ext = posixExtname(safeDecodeLocalUrl(node.url));
						if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
							diagnostics.push({
								code: 'UNSUPPORTED_EMBED',
								severity: 'blocking',
								message: `Unsupported local image "${node.url}"; only JPEG and PNG images are supported in M1.`,
								...(node.position?.start.line !== undefined ? { line: node.position.start.line } : {}),
							});
							out.push(node);
						} else {
							const rewrittenUrl = resolveAndRewriteAssetUrl(node.url, node.position?.start.line);
							out.push(rewrittenUrl !== null ? { ...node, url: rewrittenUrl } : node);
						}
					} else {
						out.push(node);
					}
					continue;
				}
				if (node.type === 'link') {
					out.push({ ...node, children: transformPhrasingList(node.children, true) });
					continue;
				}
				if (node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete') {
					out.push({ ...node, children: transformPhrasingList(node.children, insideLink) });
					continue;
				}
				out.push(node);
			}
			return out;
		};

		const transformBlockquote = (blockquote: Blockquote): Blockquote => {
			let workingChildren: Array<BlockContent | DefinitionContent> = [...blockquote.children];

			if (profile.calloutMode === 'downgrade') {
				const calloutHeader = isCalloutHeadingParagraph(workingChildren[0]);
				if (calloutHeader) {
					if (calloutHeader.foldMarker === '+' || calloutHeader.foldMarker === '-') {
						diagnostics.push({
							code: 'CALLOUT_FOLD_STRIPPED',
							severity: 'advisory',
							message: `Callout fold marker "${calloutHeader.foldMarker}" on [!${calloutHeader.calloutType}] was stripped during callout downgrade.`,
							...(calloutHeader.line !== undefined ? { line: calloutHeader.line } : {}),
						});
					}

					const labelType = calloutHeader.calloutType.charAt(0).toUpperCase()
						+ calloutHeader.calloutType.slice(1).toLowerCase();
					const headingText = calloutHeader.inlineTitle.length > 0
						? `${labelType}: ${calloutHeader.inlineTitle}`
						: labelType;
					const strongNode: Strong = {
						type: 'strong',
						children: [{ type: 'text', value: headingText }],
					};

					const restOfBlockquote = workingChildren.slice(1);
					if (calloutHeader.bodyRemainder !== undefined) {
						const headerParagraph: Paragraph = {
							type: 'paragraph',
							children: [strongNode],
						};
						const bodyParagraphChildren: PhrasingContent[] = [];
						if (calloutHeader.bodyRemainder.length > 0) {
							bodyParagraphChildren.push({ type: 'text', value: calloutHeader.bodyRemainder });
						}
						bodyParagraphChildren.push(...calloutHeader.remainingChildren);
						if (bodyParagraphChildren.length > 0) {
							const bodyParagraph: Paragraph = {
								type: 'paragraph',
								children: bodyParagraphChildren,
							};
							workingChildren = [headerParagraph, bodyParagraph, ...restOfBlockquote];
						} else {
							workingChildren = [headerParagraph, ...restOfBlockquote];
						}
					} else {
						const headerChildren: PhrasingContent[] = calloutHeader.remainingChildren.length > 0
							? [strongNode, { type: 'text', value: ' ' }, ...calloutHeader.remainingChildren]
							: [strongNode];
						const headerParagraph: Paragraph = {
							type: 'paragraph',
							children: headerChildren,
						};
						workingChildren = [headerParagraph, ...restOfBlockquote];
					}
				}
			}

			return {
				...blockquote,
				children: transformBlockList<BlockContent | DefinitionContent>(workingChildren),
			};
		};

		const transformBlockList = <T extends RootContent>(nodes: readonly T[]): T[] => {
			const out: T[] = [];
			for (const node of nodes) {
				if (node.type === 'math') {
					guardMath(node.value, node.position?.start.line);
					if (node.meta) guardMath(node.meta, node.position?.start.line);
					out.push(node);
					continue;
				}
				if (node.type === 'yaml') {
					out.push(node);
					continue;
				}
				if (node.type === 'code') {
					const codeNode: Code = node;
					const normalizedLang = codeNode.lang?.trim().toLowerCase();
					if (normalizedLang && DYNAMIC_QUERY_CODE_LANGUAGES.has(normalizedLang)) {
						diagnostics.push({
							code: 'UNSUPPORTED_SYNTAX',
							severity: 'advisory',
							message: `Dynamic "${normalizedLang}" code block is preserved verbatim as a static code fence and will not execute in Astro.`,
							...(codeNode.position?.start.line !== undefined ? { line: codeNode.position.start.line } : {}),
						});
					}
					out.push(node);
					continue;
				}
				if (node.type === 'paragraph') {
					const paragraph: Paragraph = node;
					out.push({ ...paragraph, children: transformPhrasingList(paragraph.children, false) } as T);
					continue;
				}
				if (node.type === 'heading') {
					const heading: Heading = node;
					out.push({ ...heading, children: transformPhrasingList(heading.children, false) } as T);
					continue;
				}
				if (node.type === 'blockquote') {
					out.push(transformBlockquote(node) as T);
					continue;
				}
				if (node.type === 'list') {
					const list: List = node;
					const items: ListItem[] = list.children.map((item) => ({
						...item,
						children: transformBlockList<BlockContent | DefinitionContent>(item.children),
					}));
					out.push({ ...list, children: items } as T);
					continue;
				}
				if (node.type === 'table') {
					const table: Table = node;
					const rows: TableRow[] = table.children.map((row) => ({
						...row,
						children: row.children.map((cell) => ({
							...cell,
							children: transformPhrasingList(cell.children, false),
						})),
					}));
					out.push({ ...table, children: rows } as T);
					continue;
				}
				if (node.type === 'footnoteDefinition') {
					out.push({
						...node,
						children: transformBlockList<BlockContent | DefinitionContent>(node.children),
					});
					continue;
				}
				out.push(node);
			}
			return out;
		};

		const transformedChildren = transformBlockList<RootContent>(workingTree.children);
		const firstTransformedNode = transformedChildren[0];

		if (topYaml && firstTransformedNode?.type === 'yaml') {
			const yamlKeys = Object.keys(mappedFrontmatter);
			const serializedYaml = yamlKeys.length === 0
				? ''
				: this.yaml.stringify(mappedFrontmatter).replace(/\r?\n$/, '');
			const updatedYaml: Yaml = {
				...firstTransformedNode,
				value: serializedYaml,
			};
			transformedChildren[0] = updatedYaml;
		}

		const finalTree: Root = {
			...workingTree,
			children: transformedChildren,
		};

		const derivedMarkdown = normalizeLfText(serializeMarkdown(finalTree, normalizedSource));
		const noteSha256 = await sha256Text(derivedMarkdown);
		const noteGitBlobSha1 = await gitBlobSha1Text(derivedMarkdown);

		return {
			ok: diagnostics.every((diagnostic) => diagnostic.severity !== 'blocking'),
			sourcePath: snapshot.sourcePath,
			targetNotePath,
			slug,
			derivedMarkdown,
			noteSha256,
			noteGitBlobSha1,
			frontmatter: mappedFrontmatter,
			...(rawFrontmatterPrivacyFlags.length > 0 ? { rawFrontmatterPrivacyFlags } : {}),
			assetJobs,
			strippedCommentCount: stripped.strippedCount,
			diagnostics,
			migration,
		};
	}

	private async buildFailedResult(
		snapshot: PublishSnapshot,
		profile: AstroSiteProfileV1,
		existingRecord: PublicationIndexRecordV1 | null,
		strippedCommentCount: number,
		diagnostics: readonly ContentDiagnostic[],
	): Promise<ProcessedContentResult> {
		const fallbackPath = existingRecord?.remotePath ?? posixJoin(profile.contentDir, 'invalid.md');
		const emptySha = await sha256Text('');
		const emptyBlob = await gitBlobSha1Text('');
		return {
			ok: false,
			sourcePath: snapshot.sourcePath,
			targetNotePath: fallbackPath,
			slug: 'invalid',
			derivedMarkdown: '',
			noteSha256: emptySha,
			noteGitBlobSha1: emptyBlob,
			frontmatter: {},
			assetJobs: [],
			strippedCommentCount,
			diagnostics,
			migration: null,
		};
	}
}
