import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import yaml from 'js-yaml';
import exifr from 'exifr';
import { transformExif } from '@uwx/exif-be-gone-web';

import {
	computeAstroRelativeAssetPath,
	computeDeterministicAssetName,
	computePublicAssetUrl,
	deriveTargetNoteSlugAndPath,
	posixDirname,
	posixJoin,
	posixRelative,
} from '../src/domain/astro-paths';
import {
	MAX_ASSET_BYTES,
	computeCrc32,
	detectImageFormat,
	findJpegStartOfScanOffset,
	hasMalformedJpegExifHeader,
	hasStrippableJpegMetadataMarker,
	parsePngExifOrientationStrict,
	readJpegDimensions,
	readPngDimensions,
	scanPngChunks,
	stripPngPrivacyChunks,
} from '../src/domain/png-chunks';
import {
	asContentSha256,
	asGitBlobSha1,
	asGitCommitSha1,
	asIsoUtcTimestamp,
	asPosixRelativePath,
	gitBlobSha1Bytes,
	sha256Bytes,
} from '../src/domain/v422-types';
import {
	DEFAULT_ASTRO_SITE_PROFILE,
	parseAstroSiteProfileV1,
	type AstroSiteProfileV1,
} from '../src/contracts/site-profile';
import type { PublicationIndexRecordV1 } from '../src/contracts/publication-index';
import type { ClockPort, ImageRotatorPort, VaultSourcePort, YamlCodecPort } from '../src/application/ports';
import {
	MediaPipeline,
	type CapturedAssetBytes,
} from '../src/application/media-pipeline';
import { ContentPipeline } from '../src/application/content-pipeline';

const T0 = asIsoUtcTimestamp('2026-12-15T09:00:00.000Z');
const SHA_A = asContentSha256('a'.repeat(64));
const SHA_B = asContentSha256('b'.repeat(64));

const yamlCodec: YamlCodecPort = {
	parse: (yamlText: string) => yaml.load(yamlText),
	stringify: (value: unknown) => yaml.dump(value, { lineWidth: -1, noRefs: true }),
};

const fixedClock: ClockPort = {
	nowIso: () => T0,
	nowMs: () => Date.parse(T0),
};

function makeProfile(overrides: Partial<AstroSiteProfileV1> = {}): AstroSiteProfileV1 {
	const parsed = parseAstroSiteProfileV1({
		...DEFAULT_ASTRO_SITE_PROFILE,
		targetRepo: 'horace/astro-blog',
		...overrides,
	});
	if (!parsed.ok) {
		throw new Error(`Invalid test profile: ${parsed.error}`);
	}
	return parsed.value;
}

function createFakeVault(initial: {
	notes?: Record<string, string>;
	assets?: Record<string, Uint8Array>;
	unsaved?: Record<string, readonly string[]>;
}): {
	vault: VaultSourcePort;
	notes: Map<string, string>;
	assets: Map<string, Uint8Array>;
	unsaved: Map<string, readonly string[]>;
} {
	const notes = new Map(Object.entries(initial.notes ?? {}));
	const assets = new Map(Object.entries(initial.assets ?? {}));
	const unsaved = new Map(Object.entries(initial.unsaved ?? {}));

	const vault: VaultSourcePort = {
		getConfigDir: () => `.${'obsidian'}`,
		findUnsavedViews: (sourcePath) => unsaved.get(sourcePath) ?? [],
		readNote: async (sourcePath) => notes.get(sourcePath) ?? null,
		readAssetBytes: async (vaultPath) => assets.get(vaultPath) ?? null,
		exists: async (vaultPath) => notes.has(vaultPath) || assets.has(vaultPath),
		resolveLinkTarget: (linkTarget, fromSourcePath) => {
			const normalizedTarget = linkTarget.replace(/\\/g, '/').trim();
			if (assets.has(normalizedTarget)) {
				return asPosixRelativePath(normalizedTarget);
			}
			const dir = posixDirname(fromSourcePath);
			if (dir !== '') {
				const sibling = posixJoin(dir, normalizedTarget);
				if (assets.has(sibling)) {
					return sibling;
				}
			}
			for (const candidate of assets.keys()) {
				if (candidate === normalizedTarget || candidate.endsWith(`/${normalizedTarget}`)) {
					return asPosixRelativePath(candidate);
				}
			}
			return null;
		},
	};

	return { vault, notes, assets, unsaved };
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
	const total = chunks.reduce((sum, item) => sum + item.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function u16BE(value: number): Uint8Array {
	return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

function u32BE(value: number): Uint8Array {
	return new Uint8Array([
		(value >>> 24) & 0xff,
		(value >>> 16) & 0xff,
		(value >>> 8) & 0xff,
		value & 0xff,
	]);
}

function u16LE(value: number): Uint8Array {
	return new Uint8Array([value & 0xff, (value >>> 8) & 0xff]);
}

function u32LE(value: number): Uint8Array {
	return new Uint8Array([
		value & 0xff,
		(value >>> 8) & 0xff,
		(value >>> 16) & 0xff,
		(value >>> 24) & 0xff,
	]);
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
	const typeBytes = new TextEncoder().encode(type);
	const crcInput = concatBytes([typeBytes, data]);
	const crc = computeCrc32(crcInput);
	return concatBytes([u32BE(data.byteLength), typeBytes, data, u32BE(crc)]);
}

function buildTiffPayload(options: {
	orientation: number;
	includeMake?: boolean;
	includeGps?: boolean;
}): Uint8Array {
	const entries: Array<{ tag: number; type: number; count: number; valueOrOffset: number; extra?: Uint8Array }> = [];
	if (options.includeMake) {
		entries.push({
			tag: 0x010f,
			type: 2,
			count: 6,
			valueOrOffset: 0,
			extra: new TextEncoder().encode('Canon\0'),
		});
	}
	entries.push({
		tag: 0x0112,
		type: 3,
		count: 1,
		valueOrOffset: options.orientation,
	});
	if (options.includeGps) {
		const gpsIfd = concatBytes([
			u16LE(1),
			u16LE(0x0001),
			u16LE(2),
			u32LE(2),
			new Uint8Array([0x4e, 0x00, 0x00, 0x00]),
			u32LE(0),
		]);
		entries.push({
			tag: 0x8825,
			type: 4,
			count: 1,
			valueOrOffset: 0,
			extra: gpsIfd,
		});
	}
	entries.sort((a, b) => a.tag - b.tag);

	const ifd0Offset = 8;
	const ifdSize = 2 + entries.length * 12 + 4;
	let nextDataOffset = ifd0Offset + ifdSize;
	const extraBlocks: Uint8Array[] = [];
	const entryBuffers: Uint8Array[] = [];

	for (const entry of entries) {
		if (entry.extra) {
			const dataOffset = nextDataOffset;
			nextDataOffset += entry.extra.byteLength;
			extraBlocks.push(entry.extra);
			entryBuffers.push(concatBytes([
				u16LE(entry.tag),
				u16LE(entry.type),
				u32LE(entry.count),
				u32LE(dataOffset),
			]));
		} else {
			entryBuffers.push(concatBytes([
				u16LE(entry.tag),
				u16LE(entry.type),
				u32LE(entry.count),
				u16LE(entry.valueOrOffset),
				u16LE(0),
			]));
		}
	}

	return concatBytes([
		new Uint8Array([0x49, 0x49, 0x2a, 0x00]),
		u32LE(ifd0Offset),
		u16LE(entries.length),
		...entryBuffers,
		u32LE(0),
		...extraBlocks,
	]);
}

function buildPngFixture(options: {
	width?: number;
	height?: number;
	includeIccp?: boolean;
	includeText?: boolean;
	exifTiff?: Uint8Array;
	trailingBytes?: Uint8Array;
} = {}): Uint8Array {
	const width = options.width ?? 2;
	const height = options.height ?? 2;
	const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = makePngChunk('IHDR', concatBytes([
		u32BE(width),
		u32BE(height),
		new Uint8Array([8, 2, 0, 0, 0]),
	]));

	const parts: Uint8Array[] = [signature, ihdr];

	if (options.includeIccp) {
		const compressedProfile = new Uint8Array(deflateSync(new Uint8Array([0, 1, 2, 3, 4])));
		parts.push(makePngChunk('iCCP', concatBytes([
			new TextEncoder().encode('sRGB\0'),
			new Uint8Array([0]),
			compressedProfile,
		])));
	}

	if (options.includeText) {
		parts.push(makePngChunk('tEXt', new TextEncoder().encode('Author\0Horace Secret')));
		parts.push(makePngChunk('tIME', new Uint8Array([7, 234, 12, 15, 8, 30, 0])));
	}

	if (options.exifTiff) {
		parts.push(makePngChunk('eXIf', options.exifTiff));
	}

	const idatPayload = new Uint8Array(deflateSync(new Uint8Array([0, 255, 0, 0, 255, 0, 0])));
	parts.push(makePngChunk('IDAT', idatPayload));
	parts.push(makePngChunk('IEND', new Uint8Array(0)));
	if (options.trailingBytes) {
		parts.push(options.trailingBytes);
	}
	return concatBytes(parts);
}

function buildJpegFixture(options: {
	width?: number;
	height?: number;
	app1ExifTiff?: Uint8Array;
	rawApp1Payload?: Uint8Array;
	includeIcc?: boolean;
} = {}): Uint8Array {
	const width = options.width ?? 16;
	const height = options.height ?? 12;
	const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];

	const jfifPayload = concatBytes([
		new TextEncoder().encode('JFIF\0'),
		new Uint8Array([1, 1, 0, 0, 1, 0, 1, 0, 0]),
	]);
	parts.push(concatBytes([new Uint8Array([0xff, 0xe0]), u16BE(jfifPayload.byteLength + 2), jfifPayload]));

	if (options.app1ExifTiff) {
		const app1 = concatBytes([new TextEncoder().encode('Exif\0\0'), options.app1ExifTiff]);
		parts.push(concatBytes([new Uint8Array([0xff, 0xe1]), u16BE(app1.byteLength + 2), app1]));
	} else if (options.rawApp1Payload) {
		parts.push(concatBytes([new Uint8Array([0xff, 0xe1]), u16BE(options.rawApp1Payload.byteLength + 2), options.rawApp1Payload]));
	}

	if (options.includeIcc) {
		const iccPayload = concatBytes([
			new TextEncoder().encode('ICC_PROFILE\0'),
			new Uint8Array([1, 1, 1, 2, 3, 4]),
		]);
		parts.push(concatBytes([new Uint8Array([0xff, 0xe2]), u16BE(iccPayload.byteLength + 2), iccPayload]));
	}

	const sof0Payload = concatBytes([
		new Uint8Array([8]),
		u16BE(height),
		u16BE(width),
		new Uint8Array([3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]),
	]);
	parts.push(concatBytes([new Uint8Array([0xff, 0xc0]), u16BE(sof0Payload.byteLength + 2), sof0Payload]));
	parts.push(new Uint8Array([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34, 0xff, 0xd9]));
	return concatBytes(parts);
}

test('P2-01 & P2-09: astro-paths handles nested relative links, public URLs, deterministic names, and slug locks', () => {
	assert.equal(
		computeAstroRelativeAssetPath(
			asPosixRelativePath('src/content/blog/2026/12/post.md'),
			asPosixRelativePath('src/assets/blog/post/img.jpg'),
		),
		'../../../../assets/blog/post/img.jpg',
	);
	assert.equal(
		computeAstroRelativeAssetPath(
			asPosixRelativePath('src/content/blog/post/index.md'),
			asPosixRelativePath('src/content/blog/post/a.jpg'),
		),
		'./a.jpg',
	);
	assert.equal(
		computeAstroRelativeAssetPath(
			asPosixRelativePath('src/content/blog/post/index.md'),
			asPosixRelativePath('src/content/blog/post/.hidden/a.jpg'),
		),
		'./.hidden/a.jpg',
	);
	assert.equal(posixRelative('', 'a.jpg'), 'a.jpg');

	assert.equal(
		computePublicAssetUrl(asPosixRelativePath('public/images/hero-12345678.jpg'), '/'),
		'/images/hero-12345678.jpg',
	);
	assert.equal(
		computePublicAssetUrl(asPosixRelativePath('public/images/hero-12345678.jpg'), '/notes/'),
		'/notes/images/hero-12345678.jpg',
	);

	assert.equal(computeDeterministicAssetName('图片.png', SHA_A, 8), `asset-${SHA_A.slice(0, 8)}.png`);
	assert.equal(computeDeterministicAssetName('my image.png', SHA_A, 8), `my-image-${SHA_A.slice(0, 8)}.png`);
	assert.equal(computeDeterministicAssetName('my-image.png', SHA_B, 8), `my-image-${SHA_B.slice(0, 8)}.png`);

	const profile = makeProfile();
	const existing: PublicationIndexRecordV1 = {
		localPath: asPosixRelativePath('Notes/Post.md'),
		profileId: profile.profileId,
		targetRepo: profile.targetRepo,
		targetBranch: profile.targetBranch,
		remotePath: asPosixRelativePath('src/content/blog/post.md'),
		lastMergedBlobSha: asGitBlobSha1('1'.repeat(40)),
		lastSubmittedBlobSha: null,
		lastCommitSha: asGitCommitSha1('2'.repeat(40)),
		lastPrNumber: null,
		prBranch: null,
		prHeadSha: null,
		updatedAt: T0,
	};

	const unchanged = deriveTargetNoteSlugAndPath(
		asPosixRelativePath('Notes/Post.md'),
		{ title: 'Post' },
		profile,
		existing,
	);
	assert.equal(unchanged.diagnostic, null);
	assert.equal(unchanged.targetPath, 'src/content/blog/post.md');

	const changedSlug = deriveTargetNoteSlugAndPath(
		asPosixRelativePath('Notes/Post.md'),
		{ slug: 'renamed-post' },
		profile,
		existing,
	);
	assert.equal(changedSlug.targetPath, 'src/content/blog/post.md');
	assert.equal(changedSlug.diagnostic?.code, 'SLUG_CHANGE_UNSUPPORTED_IN_M1');
});

test('P2-02 & P2-04: frontmatter rewriting, field mapping, custom key preservation, and ERRATA-04 YAML validation', async () => {
	const profile = makeProfile({
		frontmatterFieldMap: { author_name: 'author' },
	});
	const heroBytes = buildJpegFixture();
	const coverBytes = buildPngFixture();
	const inlineBytes = buildPngFixture({ width: 4, height: 4 });
	const { vault } = createFakeVault({
		notes: {
			'Notes/2026/My Post.md': [
				'---',
				'title: My Post',
				'author_name: Horace',
				'customTag: astro-m1',
				'cover: "[[cover.png]]"',
				'heroImage: hero.jpg',
				'image: https://cdn.example/remote.png',
				'---',
				'',
				'Body with ![[inline.png]].',
				'',
			].join('\n'),
		},
		assets: {
			'Assets/cover.png': coverBytes,
			'Assets/hero.jpg': heroBytes,
			'Assets/inline.png': inlineBytes,
		},
	});

	const pipeline = new ContentPipeline(vault, yamlCodec, fixedClock);
	const snapshot = await pipeline.captureSnapshot(asPosixRelativePath('Notes/2026/My Post.md'), profile);
	assert.equal(snapshot.assets.length, 3);

	const mediaPipeline = new MediaPipeline({
		rotateUpright: async () => { throw new Error('unexpected rotate'); },
	});
	const media = await mediaPipeline.processAssets(snapshot.assets, asPosixRelativePath('src/assets/blog/my-post'));
	assert.equal(media.ok, true);

	const result = await pipeline.process(snapshot, profile, {
		publishedSlugMap: {},
		existingRecord: null,
		processedAssetPathsBySource: media.targetPathBySourceVaultPath,
		resolveVaultAssetPath: (target, from) => vault.resolveLinkTarget(target, from),
	});
	assert.equal(result.ok, true);
	assert.equal(result.frontmatter.author, 'Horace');
	assert.equal(result.frontmatter.author_name, undefined);
	assert.equal(result.frontmatter.customTag, 'astro-m1');
	assert.equal(result.frontmatter.image, 'https://cdn.example/remote.png');
	assert.match(String(result.frontmatter.cover), /^\.\.\/\.\.\/assets\/blog\/my-post\/cover-[a-f0-9]{8}\.png$/);
	assert.match(String(result.frontmatter.heroImage), /^\.\.\/\.\.\/assets\/blog\/my-post\/hero-[a-f0-9]{8}\.jpg$/);

	// Empty frontmatter `---\n---` is valid, while malformed/non-mapping/__proto__ YAML blocks as MALFORMED_YAML.
	for (const [yamlBlock, expectedOk] of [
		['---\n---\n\nHello.\n', true],
		['---\n: invalid: [\n---\n\nHello.\n', false],
		['---\n- list\n- root\n---\n\nHello.\n', false],
		['---\njust a scalar\n---\n\nHello.\n', false],
		['---\n__proto__:\n  polluted: true\n---\n\nHello.\n', false],
	] as const) {
		const caseResult = await pipeline.process(
			{
				sourcePath: asPosixRelativePath('Notes/Check.md'),
				rawMarkdown: yamlBlock,
				sourceSha256: SHA_A,
				capturedAt: T0,
				assets: [],
			},
			profile,
			{
				publishedSlugMap: {},
				existingRecord: null,
				processedAssetPathsBySource: {},
				resolveVaultAssetPath: () => null,
			},
		);
		assert.equal(caseResult.ok, expectedOk, yamlBlock);
		if (!expectedOk) {
			assert.equal(caseResult.diagnostics[0]?.code, 'MALFORMED_YAML');
		}
	}
});

test('P2-03 (C-03): dirty editor detection and snapshot freshness detect 1-byte drift', async () => {
	const profile = makeProfile();
	const assetBytes = buildPngFixture();
	const notePath = asPosixRelativePath('Notes/Fresh.md');
	const assetPath = asPosixRelativePath('Assets/fresh.png');
	const { vault, notes, assets, unsaved } = createFakeVault({
		notes: { [notePath]: 'Body with ![[fresh.png]].\n' },
		assets: { [assetPath]: assetBytes },
	});
	const pipeline = new ContentPipeline(vault, yamlCodec, fixedClock);

	unsaved.set(notePath, ['leaf-1']);
	await assert.rejects(() => pipeline.captureSnapshot(notePath, profile), /UNSAVED_EDITOR_BUFFER/);
	unsaved.delete(notePath);

	const snapshot = await pipeline.captureSnapshot(notePath, profile);
	assert.deepEqual(await pipeline.verifySnapshotFreshness(snapshot), { fresh: true, driftedPaths: [] });

	notes.set(notePath, 'Body with ![[fresh.png]] edited.\n');
	assert.deepEqual(await pipeline.verifySnapshotFreshness(snapshot), { fresh: false, driftedPaths: [notePath] });

	notes.set(notePath, 'Body with ![[fresh.png]].\n');
	const driftedBytes = new Uint8Array(assetBytes);
	driftedBytes[driftedBytes.byteLength - 1] = (driftedBytes[driftedBytes.byteLength - 1] ?? 0) ^ 0x01;
	assets.set(assetPath, driftedBytes);
	assert.deepEqual(await pipeline.verifySnapshotFreshness(snapshot), { fresh: false, driftedPaths: [assetPath] });
});

test('P2-05..P2-08 (C-04 & ERRATA-06): wikilinks, comments, embeds, callouts, advisories, and verbatim code', async () => {
	const imgBytes = buildPngFixture();
	const notePath = asPosixRelativePath('Notes/Rich.md');
	const imgPath = asPosixRelativePath('Assets/photo.png');
	const { vault } = createFakeVault({
		notes: {
			[notePath]: [
				'See [[PublishedNote#My Heading|Alias]] and [[PrivateNote]].',
				'',
				'Hidden %%secret [[HiddenLink]] ![[hidden.png]]%% end.',
				'',
				'Image ![[photo.png|600]].',
				'',
				'> [!warning]+ Important Note',
				'> Callout body.',
				'',
				'Highlighted ==mark== and block ref [[PublishedNote#^b1]] ^local-id',
				'',
				'```dataview',
				'LIST FROM [[Private]] %%secret%% $100',
				'```',
				'',
				'Inline `[[Private]] %%secret%% $100` verbatim.',
				'',
			].join('\n'),
		},
		assets: { [imgPath]: imgBytes },
	});

	const pipeline = new ContentPipeline(vault, yamlCodec, fixedClock);
	const profileDowngrade = makeProfile({
		assetMode: 'public',
		assetsDir: asPosixRelativePath('public/images'),
		siteBase: '/notes/',
		calloutMode: 'downgrade',
	});

	const snapshot = await pipeline.captureSnapshot(notePath, profileDowngrade);
	assert.equal(snapshot.assets.length, 1);

	const media = await new MediaPipeline({
		rotateUpright: async () => { throw new Error('unexpected'); },
	}).processAssets(snapshot.assets, asPosixRelativePath('public/images/rich'));
	assert.equal(media.ok, true);

	const blocked = await pipeline.process(snapshot, profileDowngrade, {
		publishedSlugMap: { PublishedNote: '/blog/slug/' },
		existingRecord: null,
		processedAssetPathsBySource: media.targetPathBySourceVaultPath,
		resolveVaultAssetPath: (t, f) => vault.resolveLinkTarget(t, f),
	});
	assert.equal(blocked.ok, false);
	assert.ok(blocked.diagnostics.some((d) => d.code === 'PRIVATE_WIKILINK' && d.refId === 'wikilink:PrivateNote' && d.line === 1));

	const redacted = await pipeline.process(snapshot, profileDowngrade, {
		publishedSlugMap: { PublishedNote: '/blog/slug/' },
		existingRecord: null,
		resolutions: { 'wikilink:PrivateNote': 'redact' },
		processedAssetPathsBySource: media.targetPathBySourceVaultPath,
		resolveVaultAssetPath: (t, f) => vault.resolveLinkTarget(t, f),
	});
	assert.equal(redacted.ok, true);
	assert.equal(redacted.strippedCommentCount, 1);
	assert.equal(redacted.derivedMarkdown.includes('[Alias](/blog/slug/#my-heading)'), true);
	assert.equal(redacted.derivedMarkdown.includes('PrivateNote'), false);
	assert.equal(redacted.derivedMarkdown.includes('HiddenLink'), false);
	assert.equal(redacted.derivedMarkdown.includes('/notes/images/rich/photo-'), true);
	assert.equal(redacted.derivedMarkdown.includes('**Warning: Important Note**'), true);
	assert.equal(redacted.derivedMarkdown.includes('==mark=='), true);
	assert.equal(redacted.derivedMarkdown.includes('^local-id'), true);
	assert.equal(redacted.derivedMarkdown.includes('LIST FROM [[Private]] %%secret%% $100'), true);
	assert.equal(redacted.derivedMarkdown.includes('`[[Private]] %%secret%% $100`'), true);
	assert.ok(redacted.diagnostics.some((d) => d.code === 'SIZE_IGNORED' && d.severity === 'advisory'));
	assert.ok(redacted.diagnostics.some((d) => d.code === 'CALLOUT_FOLD_STRIPPED' && d.severity === 'advisory'));
	assert.ok(redacted.diagnostics.filter((d) => d.code === 'UNSUPPORTED_SYNTAX' && d.severity === 'advisory').length >= 3);

	const plainTextRes = await pipeline.process(snapshot, makeProfile({ calloutMode: 'preserve' }), {
		publishedSlugMap: { PublishedNote: '/blog/slug/' },
		existingRecord: null,
		resolutions: { 'wikilink:PrivateNote': 'plain-text-confirmed' },
		processedAssetPathsBySource: media.targetPathBySourceVaultPath,
		resolveVaultAssetPath: (t, f) => vault.resolveLinkTarget(t, f),
	});
	assert.equal(plainTextRes.ok, true);
	assert.equal(plainTextRes.derivedMarkdown.includes('PrivateNote'), true);
	assert.equal(plainTextRes.derivedMarkdown.includes('**Warning:'), false);
	assert.equal(plainTextRes.diagnostics.some((d) => d.code === 'CALLOUT_FOLD_STRIPPED'), false);

	// Unclosed %% comment and unsupported embeds block fail-closed.
	const unclosedRes = await pipeline.process(
		{
			sourcePath: notePath,
			rawMarkdown: 'Text %%unclosed comment\n',
			sourceSha256: SHA_A,
			capturedAt: T0,
			assets: [],
		},
		profileDowngrade,
		{
			publishedSlugMap: {},
			existingRecord: null,
			processedAssetPathsBySource: {},
			resolveVaultAssetPath: () => null,
		},
	);
	assert.equal(unclosedRes.ok, false);
	assert.ok(unclosedRes.diagnostics.some((d) => d.code === 'UNCLOSED_COMMENT'));

	for (const unsupported of ['![[OtherNote]]', '![[diagram.webp]]', '![[doc.pdf]]']) {
		const badEmbedRes = await pipeline.process(
			{
				sourcePath: notePath,
				rawMarkdown: `${unsupported}\n`,
				sourceSha256: SHA_A,
				capturedAt: T0,
				assets: [],
			},
			profileDowngrade,
			{
				publishedSlugMap: {},
				existingRecord: null,
				processedAssetPathsBySource: {},
				resolveVaultAssetPath: () => null,
			},
		);
		assert.equal(badEmbedRes.ok, false);
		assert.ok(badEmbedRes.diagnostics.some((d) => d.code === 'UNSUPPORTED_EMBED'));
	}

	// Block-reference wikilinks to unpublished notes must fail closed as PRIVATE_WIKILINK and honor resolutions,
	// while same-note and published-note block references remain UNSUPPORTED_SYNTAX advisories preserved verbatim.
	const blockRefSnapshot = {
		sourcePath: notePath,
		rawMarkdown: 'Private [[PrivateNote#^b1]], published [[PublishedNote#^b1]], local [[#^b1]].\n',
		sourceSha256: SHA_A,
		capturedAt: T0,
		assets: [],
	};
	const blockRefBlocked = await pipeline.process(blockRefSnapshot, profileDowngrade, {
		publishedSlugMap: { PublishedNote: '/blog/slug/' },
		existingRecord: null,
		processedAssetPathsBySource: {},
		resolveVaultAssetPath: () => null,
	});
	assert.equal(blockRefBlocked.ok, false);
	assert.ok(blockRefBlocked.diagnostics.some((d) => d.code === 'PRIVATE_WIKILINK' && d.severity === 'blocking' && d.refId === 'wikilink:PrivateNote#^b1'));
	assert.equal(blockRefBlocked.diagnostics.some((d) => d.code === 'UNSUPPORTED_SYNTAX' && d.refId === 'wikilink:PrivateNote#^b1'), false);
	assert.ok(blockRefBlocked.diagnostics.some((d) => d.code === 'UNSUPPORTED_SYNTAX' && d.severity === 'advisory' && d.refId === 'wikilink:PublishedNote#^b1'));
	assert.ok(blockRefBlocked.diagnostics.some((d) => d.code === 'UNSUPPORTED_SYNTAX' && d.severity === 'advisory' && d.refId === 'wikilink:#^b1'));

	const blockRefRedacted = await pipeline.process(blockRefSnapshot, profileDowngrade, {
		publishedSlugMap: { PublishedNote: '/blog/slug/' },
		existingRecord: null,
		resolutions: { 'wikilink:PrivateNote#^b1': 'redact' },
		processedAssetPathsBySource: {},
		resolveVaultAssetPath: () => null,
	});
	assert.equal(blockRefRedacted.ok, true);
	assert.equal(blockRefRedacted.derivedMarkdown.includes('PrivateNote'), false);
	assert.equal(blockRefRedacted.derivedMarkdown.replace(/\\\[/g, '[').includes('[[PublishedNote#^b1]]'), true);
	assert.equal(blockRefRedacted.derivedMarkdown.replace(/\\\[/g, '[').includes('[[#^b1]]'), true);
	assert.ok(blockRefRedacted.diagnostics.some((d) => d.code === 'UNSUPPORTED_SYNTAX' && d.severity === 'advisory' && d.refId === 'wikilink:PublishedNote#^b1'));
	assert.ok(blockRefRedacted.diagnostics.some((d) => d.code === 'UNSUPPORTED_SYNTAX' && d.severity === 'advisory' && d.refId === 'wikilink:#^b1'));

	const blockRefPlainText = await pipeline.process(blockRefSnapshot, profileDowngrade, {
		publishedSlugMap: { PublishedNote: '/blog/slug/' },
		existingRecord: null,
		resolutions: { 'wikilink:PrivateNote#^b1': 'plain-text-confirmed' },
		processedAssetPathsBySource: {},
		resolveVaultAssetPath: () => null,
	});
	assert.equal(blockRefPlainText.ok, true);
	assert.equal(blockRefPlainText.derivedMarkdown.includes('Private PrivateNote,'), true);
	assert.equal(blockRefPlainText.derivedMarkdown.includes('PrivateNote#^b1'), false);
	assert.equal(blockRefPlainText.derivedMarkdown.replace(/\\\[/g, '[').includes('[[PrivateNote'), false);
	assert.equal(blockRefPlainText.derivedMarkdown.replace(/\\\[/g, '[').includes('[[PublishedNote#^b1]]'), true);
	assert.equal(blockRefPlainText.derivedMarkdown.replace(/\\\[/g, '[').includes('[[#^b1]]'), true);
	assert.ok(blockRefPlainText.diagnostics.some((d) => d.code === 'UNSUPPORTED_SYNTAX' && d.severity === 'advisory' && d.refId === 'wikilink:PublishedNote#^b1'));
	assert.ok(blockRefPlainText.diagnostics.some((d) => d.code === 'UNSUPPORTED_SYNTAX' && d.severity === 'advisory' && d.refId === 'wikilink:#^b1'));
});

test('P2-10, png-chunks, and MediaPipeline enforce size, magic bytes, CRC, EXIF stripping, rotation, and serial execution', async () => {
	const dir = asPosixRelativePath('src/assets/blog/test');

	// Oversized (> 10 MiB) and unsupported format.
	const oversized = new Uint8Array(MAX_ASSET_BYTES + 1);
	const unsupported = new TextEncoder().encode('RIFF....WEBP');
	const idleRotator: ImageRotatorPort = {
		rotateUpright: async () => { throw new Error('should not rotate'); },
	};
	const mediaPipeline = new MediaPipeline(idleRotator);

	const sizeAndFormatRes = await mediaPipeline.processAssets(
		[
			{ vaultPath: asPosixRelativePath('Assets/big.jpg'), bytes: oversized, assetSha256: SHA_A },
			{ vaultPath: asPosixRelativePath('Assets/bad.webp'), bytes: unsupported, assetSha256: SHA_B },
		],
		dir,
	);
	assert.equal(sizeAndFormatRes.ok, false);
	assert.equal(sizeAndFormatRes.diagnostics[0]?.code, 'FILE_TOO_LARGE');
	assert.equal(sizeAndFormatRes.diagnostics[1]?.code, 'UNSUPPORTED_FORMAT');

	// png-chunks structural checks: valid, bad CRC, truncated, missing IDAT, trailing bytes, bad chunk type, malformed eXIf.
	const validPng = buildPngFixture({
		width: 10,
		height: 20,
		includeIccp: true,
		includeText: true,
		exifTiff: buildTiffPayload({ orientation: 1, includeMake: true }),
	});
	const scanOk = scanPngChunks(validPng);
	assert.equal(scanOk.valid, true);
	assert.equal(scanOk.hasIccpChunk, true);
	assert.equal(scanOk.hasExifChunk, true);
	assert.equal(scanOk.privacyChunks.length, 3);
	assert.deepEqual(readPngDimensions(validPng), { width: 10, height: 20 });

	const badCrcPng = new Uint8Array(validPng);
	badCrcPng[badCrcPng.byteLength - 1] = (badCrcPng[badCrcPng.byteLength - 1] ?? 0) ^ 0xff;
	assert.equal(scanPngChunks(badCrcPng).valid, false);

	assert.equal(scanPngChunks(validPng.subarray(0, validPng.byteLength - 6)).valid, false);
	assert.equal(scanPngChunks(buildPngFixture({ trailingBytes: new Uint8Array([1, 2, 3]) })).valid, false);

	const noIdatPng = concatBytes([
		new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		makePngChunk('IHDR', concatBytes([u32BE(2), u32BE(2), new Uint8Array([8, 2, 0, 0, 0])])),
		makePngChunk('IEND', new Uint8Array(0)),
	]);
	assert.equal(scanPngChunks(noIdatPng).valid, false);

	const badChunkTypePng = concatBytes([
		new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		makePngChunk('IHDR', concatBytes([u32BE(2), u32BE(2), new Uint8Array([8, 2, 0, 0, 0])])),
		makePngChunk('1bad', new Uint8Array([1])),
		makePngChunk('IDAT', new Uint8Array(deflateSync(new Uint8Array([0, 1])))),
		makePngChunk('IEND', new Uint8Array(0)),
	]);
	assert.equal(scanPngChunks(badChunkTypePng).valid, false);

	const malformedPngExif = buildPngFixture({
		exifTiff: new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0xff, 0xff, 0x00, 0x00]),
	});
	assert.equal(parsePngExifOrientationStrict(malformedPngExif).ok, false);

	const malformedJpegExif = buildJpegFixture({
		rawApp1Payload: concatBytes([
			new TextEncoder().encode('Exif\0\0'),
			new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x99, 0x00, 0x00, 0x00]),
		]),
	});
	assert.equal(hasMalformedJpegExifHeader(malformedJpegExif), true);

	// Lossless strip Orientation=1 JPEG and PNG with ICC preservation + post-strip verification.
	const jpegWithMeta = buildJpegFixture({
		width: 32,
		height: 24,
		app1ExifTiff: buildTiffPayload({ orientation: 1, includeMake: true, includeGps: true }),
		includeIcc: true,
	});
	assert.equal(detectImageFormat(jpegWithMeta), 'jpeg');
	assert.deepEqual(readJpegDimensions(jpegWithMeta), { width: 32, height: 24 });
	assert.equal(hasMalformedJpegExifHeader(jpegWithMeta), false);
	const preExif: unknown = await exifr.parse(jpegWithMeta, { exif: true, tiff: true, gps: true });
	assert.ok(preExif !== undefined && preExif !== null);

	const losslessResult = await mediaPipeline.processAssets(
		[
			{
				vaultPath: asPosixRelativePath('Assets/my image.png'),
				bytes: validPng,
				assetSha256: await sha256Bytes(validPng),
			},
			{
				vaultPath: asPosixRelativePath('Assets/my-image.png'),
				bytes: validPng,
				assetSha256: await sha256Bytes(validPng),
			},
			{
				vaultPath: asPosixRelativePath('Assets/photo.jpg'),
				bytes: jpegWithMeta,
				assetSha256: await sha256Bytes(jpegWithMeta),
			},
		],
		dir,
	);
	assert.equal(losslessResult.ok, true);
	// Same-hash PNG deduplicated to 1 entry + 1 JPEG = 2 output assets.
	assert.equal(losslessResult.assets.length, 2);
	assert.equal(
		losslessResult.targetPathBySourceVaultPath['Assets/my image.png'],
		losslessResult.targetPathBySourceVaultPath['Assets/my-image.png'],
	);

	const strippedPngEntry = losslessResult.assets[0];
	const strippedJpgEntry = losslessResult.assets[1];
	assert.ok(strippedPngEntry && strippedJpgEntry);
	assert.equal(strippedPngEntry.transformKind, 'lossless-strip');
	assert.equal(strippedPngEntry.iccRetained, true);
	const postPngScan = scanPngChunks(strippedPngEntry.outputBytes);
	assert.equal(postPngScan.valid, true);
	assert.equal(postPngScan.privacyChunks.length, 0);
	assert.equal(postPngScan.hasIccpChunk, true);

	assert.equal(strippedJpgEntry.transformKind, 'lossless-strip');
	assert.equal(strippedJpgEntry.iccRetained, true);
	const postJpgExif: unknown = await exifr.parse(strippedJpgEntry.outputBytes, {
		exif: true,
		tiff: true,
		gps: true,
		xmp: true,
		iptc: true,
		icc: false,
		jfif: false,
	});
	assert.equal(postJpgExif, undefined);
	assert.equal(new TextDecoder('latin1').decode(strippedJpgEntry.outputBytes).includes('ICC_PROFILE'), true);

	// Different-hash collision blocks as ASSET_COLLISION.
	const cleanPng2 = buildPngFixture({ width: 8, height: 8 });
	const collisionResult = await mediaPipeline.processAssets(
		[
			{
				vaultPath: asPosixRelativePath('Assets/a.png'),
				bytes: validPng,
				assetSha256: await sha256Bytes(validPng),
			},
			{
				vaultPath: asPosixRelativePath('Assets/b.png'),
				bytes: cleanPng2,
				assetSha256: await sha256Bytes(cleanPng2),
			},
		],
		dir,
		{ formatAssetFileName: () => 'forced-collision.png' },
	);
	assert.equal(collisionResult.ok, false);
	assert.ok(collisionResult.diagnostics.some((d) => d.code === 'ASSET_COLLISION'));

	// Malformed EXIF blocks in MediaPipeline.
	const malformedMedia = await mediaPipeline.processAssets(
		[
			{
				vaultPath: asPosixRelativePath('Assets/bad-png-exif.png'),
				bytes: malformedPngExif,
				assetSha256: await sha256Bytes(malformedPngExif),
			},
			{
				vaultPath: asPosixRelativePath('Assets/bad-jpg-exif.jpg'),
				bytes: malformedJpegExif,
				assetSha256: await sha256Bytes(malformedJpegExif),
			},
		],
		dir,
	);
	assert.equal(malformedMedia.ok, false);
	assert.equal(malformedMedia.diagnostics[0]?.code, 'MALFORMED_EXIF');
	assert.equal(malformedMedia.diagnostics[1]?.code, 'MALFORMED_EXIF');

	// Orientation=6 <= 4096 triggers serial ImageRotatorPort + SRGB_ICC_NOT_RETAINED; > 4096 blocks.
	let activeRotations = 0;
	let maxConcurrentRotations = 0;
	const rotationOrder: string[] = [];
	const cleanRotatedJpeg = buildJpegFixture({ width: 12, height: 16 });
	const cleanRotatedPng = buildPngFixture({ width: 12, height: 16 });

	const serialRotator: ImageRotatorPort = {
		async rotateUpright(_bytes, mimeType): Promise<Uint8Array> {
			activeRotations += 1;
			maxConcurrentRotations = Math.max(maxConcurrentRotations, activeRotations);
			rotationOrder.push(mimeType);
			await new Promise((resolve) => setTimeout(resolve, 5));
			activeRotations -= 1;
			return mimeType === 'image/jpeg' ? cleanRotatedJpeg : cleanRotatedPng;
		},
	};

	const rotatingPipeline = new MediaPipeline(serialRotator);
	const orientedJpg1 = buildJpegFixture({
		width: 16,
		height: 12,
		app1ExifTiff: buildTiffPayload({ orientation: 6 }),
		includeIcc: true,
	});
	const orientedPng = buildPngFixture({
		width: 16,
		height: 12,
		exifTiff: buildTiffPayload({ orientation: 6 }),
		includeIccp: true,
	});
	const oversizedDimJpg = buildJpegFixture({
		width: 4097,
		height: 100,
		app1ExifTiff: buildTiffPayload({ orientation: 6 }),
	});

	const rotatedBatch: readonly CapturedAssetBytes[] = [
		{
			vaultPath: asPosixRelativePath('Assets/rot-1.jpg'),
			bytes: orientedJpg1,
			assetSha256: await sha256Bytes(orientedJpg1),
		},
		{
			vaultPath: asPosixRelativePath('Assets/rot-2.png'),
			bytes: orientedPng,
			assetSha256: await sha256Bytes(orientedPng),
		},
		{
			vaultPath: asPosixRelativePath('Assets/too-wide.jpg'),
			bytes: oversizedDimJpg,
			assetSha256: await sha256Bytes(oversizedDimJpg),
		},
	];

	const rotationRes = await rotatingPipeline.processAssets(rotatedBatch, dir);
	assert.equal(maxConcurrentRotations, 1);
	assert.deepEqual(rotationOrder, ['image/jpeg', 'image/png']);
	assert.equal(rotationRes.assets.length, 2);
	assert.equal(rotationRes.assets[0]?.transformKind, 'oriented-srgb-reencode');
	assert.equal(rotationRes.assets[0]?.iccRetained, false);
	assert.equal(rotationRes.assets[1]?.transformKind, 'oriented-srgb-reencode');
	assert.equal(rotationRes.assets[1]?.iccRetained, false);
	assert.equal(rotationRes.ok, false);
	assert.ok(rotationRes.diagnostics.some((d) => d.code === 'SRGB_ICC_NOT_RETAINED' && d.severity === 'advisory'));
	assert.ok(rotationRes.diagnostics.some((d) => d.code === 'DIMENSION_EXCEEDS_ROTATION_LIMIT' && d.severity === 'blocking'));
});

test('Wave 5C: captureNoteSnapshotManifest + processAssetsSeriallyFromVault reads assets serially, produces pin-only snapshots, and preserves freshness checks', async () => {
	const heroPath = asPosixRelativePath('Assets/my image.png');
	const dupPath = asPosixRelativePath('Assets/my-image.png');
	const photoPath = asPosixRelativePath('Assets/photo.jpg');
	const heroBytes = buildPngFixture({ width: 4, height: 4, includeText: true });
	const photoBytes = buildJpegFixture({ width: 8, height: 8, app1ExifTiff: buildTiffPayload({ orientation: 1, includeMake: true }) });
	const notePath = asPosixRelativePath('Notes/Serial Post.md');

	const fake = createFakeVault({
		notes: {
			[notePath]: '---\ntitle: Serial Post\n---\n\n![[Assets/my image.png]]\n\n![[Assets/my-image.png]]\n\n![[Assets/photo.jpg]]\n',
		},
		assets: {
			[heroPath]: heroBytes,
			[dupPath]: new Uint8Array(heroBytes),
			[photoPath]: photoBytes,
		},
	});

	let activeReads = 0;
	let maxConcurrentReads = 0;
	let totalAssetReads = 0;
	const trackedVault: VaultSourcePort = {
		...fake.vault,
		readAssetBytes: async (vaultPath) => {
			totalAssetReads += 1;
			activeReads += 1;
			maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
			await new Promise((resolve) => setTimeout(resolve, 5));
			try {
				return await fake.vault.readAssetBytes(vaultPath);
			} finally {
				activeReads -= 1;
			}
		},
	};

	const profile = makeProfile();
	const contentPipeline = new ContentPipeline(trackedVault, yamlCodec, fixedClock);
	const mediaPipeline = new MediaPipeline({ rotateUpright: async (bytes) => bytes });

	const manifest = await contentPipeline.captureNoteSnapshotManifest(notePath, profile);
	assert.equal(totalAssetReads, 0);
	assert.deepEqual(manifest.assetPaths, [heroPath, dupPath, photoPath]);

	const targetRes = contentPipeline.resolveTargetNotePath(manifest, profile, null);
	assert.equal(targetRes.ok, true);
	if (!targetRes.ok) {
		throw new Error('Expected targetRes to be ok');
	}

	const targetAssetDir = posixJoin(profile.assetsDir, targetRes.slug);
	const serialRes = await mediaPipeline.processAssetsSeriallyFromVault(
		manifest.assetPaths,
		(assetPath) => trackedVault.readAssetBytes(assetPath),
		targetAssetDir,
	);
	assert.equal(maxConcurrentReads, 1);
	assert.equal(totalAssetReads, 3);
	assert.equal(serialRes.ok, true);
	assert.equal(serialRes.assets.length, 2);
	assert.equal(serialRes.assetPins.length, 3);
	assert.equal(serialRes.targetPathBySourceVaultPath[heroPath], serialRes.targetPathBySourceVaultPath[dupPath]);

	for (const pin of serialRes.assetPins) {
		assert.equal('bytes' in pin, false);
		assert.equal(pin.bytes, undefined);
	}
	assert.equal(serialRes.assetPins[0]?.assetSha256, await sha256Bytes(heroBytes));
	assert.equal(serialRes.assetPins[2]?.assetSha256, await sha256Bytes(photoBytes));

	const snapshot = contentPipeline.finalizeSnapshotWithAssetPins(manifest, serialRes.assetPins);
	assert.equal(snapshot.assets.length, 3);
	assert.equal(snapshot.assets[0]?.bytes, undefined);
	assert.deepEqual(await contentPipeline.verifySnapshotFreshness(snapshot), {
		fresh: true,
		driftedPaths: [],
	});

	// Mutating an asset post-pin must fail C-03 freshness verification.
	fake.assets.set(photoPath, buildJpegFixture({ width: 10, height: 10 }));
	assert.deepEqual(await contentPipeline.verifySnapshotFreshness(snapshot), {
		fresh: false,
		driftedPaths: [photoPath],
	});
});

test('Wave 5C: zero-copy sha256Bytes and gitBlobSha1Bytes match Node crypto across block boundaries, 1 MiB payload, and non-zero byteOffset subarrays', async () => {
	const sizes = [0, 1, 54, 55, 56, 57, 63, 64, 65, 127, 128, 129, 4096, 1024 * 1024];
	for (const size of sizes) {
		const bytes = new Uint8Array(size);
		for (let i = 0; i < size; i += 1) {
			bytes[i] = (i * 31 + 17) & 0xff;
		}
		const expectedSha1 = crypto
			.createHash('sha1')
			.update(`blob ${size}\0`)
			.update(bytes)
			.digest('hex');
		const actualSha1 = await gitBlobSha1Bytes(bytes);
		assert.equal(actualSha1, expectedSha1, `gitBlobSha1Bytes mismatch for size=${size}`);

		const expectedSha256 = crypto
			.createHash('sha256')
			.update(bytes)
			.digest('hex');
		const actualSha256 = await sha256Bytes(bytes);
		assert.equal(actualSha256, expectedSha256, `sha256Bytes mismatch for size=${size}`);
	}

	// Non-zero byteOffset subarray views must hash only their slice, not the backing buffer.
	const backing = new Uint8Array(256);
	for (let i = 0; i < backing.byteLength; i += 1) {
		backing[i] = (i * 19 + 5) & 0xff;
	}
	const slice = backing.subarray(13, 13 + 129);
	assert.equal(
		await sha256Bytes(slice),
		crypto.createHash('sha256').update(slice).digest('hex'),
	);
	assert.equal(
		await gitBlobSha1Bytes(slice),
		crypto.createHash('sha1').update(`blob ${slice.byteLength}\0`).update(slice).digest('hex'),
	);
});

test('Wave 5C: linear-memory stripPngPrivacyChunks matches transformExif byte-for-byte across all privacy chunk types and multi-IDAT PNGs', async () => {
	const makeRawPngChunk = (type: string, data: Uint8Array): Uint8Array => {
		const typeBytes = new TextEncoder().encode(type);
		const body = concatBytes([typeBytes, data]);
		const crc = computeCrc32(body);
		return concatBytes([u32BE(data.byteLength), body, u32BE(crc)]);
	};
	const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = makeRawPngChunk('IHDR', concatBytes([u32BE(2), u32BE(2), new Uint8Array([8, 2, 0, 0, 0])]));
	const iccp = makeRawPngChunk('iCCP', new Uint8Array([0x73, 0x52, 0x47, 0x42, 0x00, 0x00, 0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]));
	const tEXt = makeRawPngChunk('tEXt', new TextEncoder().encode('Author\0PrivateAuthor'));
	const iTXt = makeRawPngChunk('iTXt', new TextEncoder().encode('Comment\0\0\0\0\0SecretNote'));
	const zTXt = makeRawPngChunk('zTXt', concatBytes([new TextEncoder().encode('Desc\0\0'), new Uint8Array(deflateSync(new Uint8Array([1, 2, 3])))]));
	const tIME = makeRawPngChunk('tIME', new Uint8Array([7, 234, 12, 20, 1, 2, 3]));
	const eXIf = makeRawPngChunk('eXIf', buildTiffPayload({ orientation: 1, includeMake: true }));
	const dSIG = makeRawPngChunk('dSIG', new Uint8Array([1, 2, 3, 4]));
	const rawScanline = new Uint8Array(deflateSync(new Uint8Array([0, 10, 20, 30, 40, 50, 60, 0, 70, 80, 90, 100, 110, 120])));
	const idat1 = makeRawPngChunk('IDAT', rawScanline.subarray(0, 6));
	const idat2 = makeRawPngChunk('IDAT', rawScanline.subarray(6));
	const iend = makeRawPngChunk('IEND', new Uint8Array(0));

	const multiChunkPng = concatBytes([sig, ihdr, iccp, tEXt, iTXt, zTXt, tIME, eXIf, dSIG, idat1, idat2, iend]);
	const strippedFast = stripPngPrivacyChunks(multiChunkPng);
	assert.ok(strippedFast !== null);
	const strippedRef = await transformExif(multiChunkPng);
	assert.deepEqual(strippedFast, strippedRef);

	const scan = scanPngChunks(strippedFast);
	assert.equal(scan.valid, true);
	assert.equal(scan.privacyChunks.length, 0);
	assert.equal(scan.hasIccpChunk, true);
	assert.equal(scan.chunks.filter((c) => c.type === 'IDAT').length, 2);

	// Invalid / truncated PNG returns null so callers can fall back or fail closed.
	assert.equal(stripPngPrivacyChunks(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), null);
	assert.equal(stripPngPrivacyChunks(multiChunkPng.subarray(0, 20)), null);
});

test('Wave 5C: JPEG header-only lossless strip matches transformExif byte-for-byte and falls back when a strippable marker appears after SOS', async () => {
	const dir = asPosixRelativePath('src/assets/blog/jpeg-fastpath');
	const mediaPipeline = new MediaPipeline({ rotateUpright: async (bytes) => bytes });

	// 1. Standard JPEG with EXIF + ICC_PROFILE: SOS offset found, no post-SOS strippable markers.
	const stdJpg = buildJpegFixture({
		width: 32,
		height: 24,
		app1ExifTiff: buildTiffPayload({ orientation: 1, includeMake: true }),
		includeIcc: true,
	});
	const sosOffset = findJpegStartOfScanOffset(stdJpg);
	assert.ok(sosOffset !== null && sosOffset > 2);
	assert.equal(hasStrippableJpegMetadataMarker(stdJpg, sosOffset), false);

	const expectedStd = await transformExif(stdJpg);
	const stdRes = await mediaPipeline.processAssets(
		[
			{
				vaultPath: asPosixRelativePath('Assets/std.jpg'),
				bytes: stdJpg,
				assetSha256: await sha256Bytes(stdJpg),
			},
		],
		dir,
	);
	assert.equal(stdRes.ok, true);
	assert.equal(stdRes.assets.length, 1);
	assert.deepEqual(stdRes.assets[0]?.outputBytes, expectedStd);

	// 2. JPEG with a COM marker (0xFF 0xFE) injected after SOS before EOI: must detect and fall back to full transformExif.
	const comPayload = new TextEncoder().encode('PostSosComment');
	const comSegment = concatBytes([
		new Uint8Array([0xff, 0xfe]),
		u16BE(comPayload.byteLength + 2),
		comPayload,
	]);
	const postSosJpg = concatBytes([
		stdJpg.subarray(0, stdJpg.byteLength - 2),
		comSegment,
		new Uint8Array([0xff, 0xd9]),
	]);
	const postSosOffset = findJpegStartOfScanOffset(postSosJpg);
	assert.equal(postSosOffset, sosOffset);
	assert.equal(hasStrippableJpegMetadataMarker(postSosJpg, postSosOffset ?? 0), true);

	const expectedPostSos = await transformExif(postSosJpg);
	const postSosRes = await mediaPipeline.processAssets(
		[
			{
				vaultPath: asPosixRelativePath('Assets/post-sos.jpg'),
				bytes: postSosJpg,
				assetSha256: await sha256Bytes(postSosJpg),
			},
		],
		dir,
	);
	assert.equal(postSosRes.ok, true);
	assert.equal(postSosRes.assets.length, 1);
	assert.deepEqual(postSosRes.assets[0]?.outputBytes, expectedPostSos);
	assert.equal(new TextDecoder('latin1').decode(postSosRes.assets[0]?.outputBytes).includes('PostSosComment'), false);

	// 3. Truncated / non-JPEG inputs return null from findJpegStartOfScanOffset.
	assert.equal(findJpegStartOfScanOffset(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), null);
	assert.equal(findJpegStartOfScanOffset(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), null);
});
