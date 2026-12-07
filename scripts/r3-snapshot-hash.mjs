import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
export const repositoryRoot = path.resolve(path.dirname(scriptPath), '..');

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;

const isPlainObject = (value) =>
	value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

function normalizeRelativePath(rawPath) {
	if (typeof rawPath !== 'string' || rawPath.length === 0) {
		throw new Error('Relative path must be a non-empty string');
	}
	if (rawPath.includes('\0')) {
		throw new Error(`Relative path contains null byte: ${rawPath}`);
	}
	if (rawPath.startsWith('-')) {
		throw new Error(`Relative path cannot start with "-": ${rawPath}`);
	}
	if (
		WINDOWS_DRIVE_PATTERN.test(rawPath)
		|| rawPath.startsWith('/')
		|| rawPath.startsWith('\\')
		|| path.posix.isAbsolute(rawPath)
		|| path.win32.isAbsolute(rawPath)
	) {
		throw new Error(`Absolute or drive path is not allowed: ${rawPath}`);
	}

	const posixRaw = rawPath.replaceAll('\\', '/');
	if (posixRaw.endsWith('/') || posixRaw.includes('//')) {
		throw new Error(`Malformed relative file path: ${rawPath}`);
	}

	const rawSegments = posixRaw.split('/');
	if (rawSegments.some((segment) => segment.length === 0 || segment === '..')) {
		throw new Error(`Path traversal or empty segment is not allowed: ${rawPath}`);
	}

	const normalized = path.posix.normalize(posixRaw);
	if (
		normalized.length === 0
		|| normalized === '.'
		|| normalized === '..'
		|| normalized.startsWith('../')
		|| normalized.startsWith('/')
	) {
		throw new Error(`Invalid normalized relative path: ${rawPath}`);
	}

	return normalized;
}

function hasGitSegment(targetPath) {
	return targetPath.split(/[\\/]/).some((segment) => segment.toLowerCase() === '.git');
}

function isInsideRoot(targetPath, canonicalRoot) {
	const normalizedTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
	const normalizedRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
	const rootPrefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
	return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(rootPrefix);
}

async function resolveConfinedRegularFile(canonicalRoot, rootPrefix, posixRelPath) {
	const resolvedPath = path.resolve(canonicalRoot, ...posixRelPath.split('/'));
	const stats = await lstat(resolvedPath);
	if (stats.isSymbolicLink() || !stats.isFile()) {
		throw new Error(`${posixRelPath}: not a regular non-symlink file`);
	}
	const canonicalFile = await realpath(resolvedPath);
	if (!canonicalFile.startsWith(rootPrefix)) {
		throw new Error(`${posixRelPath}: resolves outside root directory`);
	}
	return canonicalFile;
}

export async function computeSnapshotManifest({ rootDir = repositoryRoot, relativePaths }) {
	if (!Array.isArray(relativePaths) || relativePaths.length === 0) {
		throw new Error('relativePaths must be a non-empty array of strings');
	}

	const normalizedSet = new Set();
	for (const entry of relativePaths) {
		normalizedSet.add(normalizeRelativePath(entry));
	}
	const sortedPaths = [...normalizedSet].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

	const canonicalRoot = await realpath(rootDir);
	const rootPrefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;

	const files = [];
	for (const posixRelPath of sortedPaths) {
		const canonicalFile = await resolveConfinedRegularFile(canonicalRoot, rootPrefix, posixRelPath);
		const buffer = await readFile(canonicalFile);
		const digest = createHash('sha256').update(buffer).digest('hex');
		files.push({
			path: posixRelPath,
			bytes: buffer.byteLength,
			sha256: digest,
		});
	}

	return {
		schemaVersion: 1,
		recordedAt: new Date().toISOString(),
		fileCount: files.length,
		files,
	};
}

export async function verifySnapshotManifest({ rootDir = repositoryRoot, manifest }) {
	if (
		!isPlainObject(manifest)
		|| manifest.schemaVersion !== 1
		|| !Array.isArray(manifest.files)
		|| manifest.files.length === 0
	) {
		throw new Error('Manifest must be a plain object with schemaVersion 1 and a non-empty files array');
	}

	const canonicalRoot = await realpath(rootDir);
	const rootPrefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
	const mismatches = [];
	const seenPaths = new Set();

	for (const entry of manifest.files) {
		if (!isPlainObject(entry)) {
			throw new Error('Manifest entry must be a plain object');
		}
		const normalizedPath = normalizeRelativePath(entry.path);
		if (entry.path !== normalizedPath || seenPaths.has(normalizedPath)) {
			throw new Error(`Invalid or duplicate manifest path: ${String(entry.path)}`);
		}
		seenPaths.add(normalizedPath);

		if (typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
			throw new Error(`Invalid bytes count for manifest entry: ${normalizedPath}`);
		}
		if (typeof entry.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(entry.sha256)) {
			throw new Error(`Invalid sha256 digest for manifest entry: ${normalizedPath}`);
		}

		const resolvedPath = path.resolve(canonicalRoot, ...normalizedPath.split('/'));
		let stats;
		try {
			stats = await lstat(resolvedPath);
		} catch {
			mismatches.push(`${normalizedPath}: missing or unreadable`);
			continue;
		}
		if (stats.isSymbolicLink() || !stats.isFile()) {
			mismatches.push(`${normalizedPath}: invalid file type or symlink`);
			continue;
		}

		let canonicalFile;
		try {
			canonicalFile = await realpath(resolvedPath);
		} catch {
			mismatches.push(`${normalizedPath}: missing or unreadable`);
			continue;
		}
		if (!canonicalFile.startsWith(rootPrefix)) {
			mismatches.push(`${normalizedPath}: invalid path outside root`);
			continue;
		}

		let buffer;
		try {
			buffer = await readFile(canonicalFile);
		} catch {
			mismatches.push(`${normalizedPath}: missing or unreadable`);
			continue;
		}

		if (buffer.byteLength !== entry.bytes) {
			mismatches.push(`${normalizedPath}: changed size (expected ${entry.bytes}, got ${buffer.byteLength})`);
			continue;
		}

		const digest = createHash('sha256').update(buffer).digest('hex');
		if (digest !== entry.sha256) {
			mismatches.push(`${normalizedPath}: changed sha256`);
		}
	}

	return {
		ok: mismatches.length === 0,
		fileCount: manifest.files.length,
		mismatches,
	};
}

function parseRecordArgs(args) {
	let outPath = null;
	const relPaths = [];
	for (let index = 0; index < args.length; index += 1) {
		const token = args[index];
		if (token === '--out') {
			if (outPath !== null) {
				throw new Error('Duplicate --out option');
			}
			const nextToken = args[index + 1];
			if (typeof nextToken !== 'string' || nextToken.length === 0 || nextToken.startsWith('--')) {
				throw new Error('--out requires a file path');
			}
			outPath = nextToken;
			index += 1;
		} else if (typeof token === 'string' && token.startsWith('--')) {
			throw new Error(`Unknown option: ${token}`);
		} else {
			relPaths.push(token);
		}
	}
	if (outPath === null || relPaths.length === 0) {
		throw new Error('record requires --out <manifestPath> and at least one relative path');
	}
	return { outPath, relPaths };
}

function parseVerifyArgs(args) {
	if (args.length !== 2 || args[0] !== '--manifest' || typeof args[1] !== 'string' || args[1].length === 0 || args[1].startsWith('--')) {
		throw new Error('verify requires --manifest <manifestPath>');
	}
	return { manifestPath: args[1] };
}

export async function resolveSafeOutputPath(
	rootDir,
	outPath,
	{ lstatFn = lstat, realpathFn = realpath, mkdirFn = mkdir } = {},
) {
	if (typeof outPath !== 'string' || outPath.length === 0 || outPath.includes('\0')) {
		throw new Error('Output path must be a non-empty string without null bytes');
	}
	const canonicalRoot = await realpathFn(rootDir);
	const resolvedOut = path.resolve(canonicalRoot, outPath);
	if (hasGitSegment(resolvedOut) || path.basename(resolvedOut).length === 0) {
		throw new Error('Output manifest path cannot resolve inside .git');
	}
	if (isInsideRoot(resolvedOut, canonicalRoot)) {
		throw new Error('Output manifest path must reside outside the repository root');
	}

	const parentDir = path.dirname(resolvedOut);
	let probe = parentDir;
	let existingProbe = null;
	let probeStats = null;
	while (true) {
		try {
			probeStats = await lstatFn(probe);
			existingProbe = probe;
			break;
		} catch (error) {
			if (error && typeof error === 'object' && error.code === 'ENOENT') {
				const nextProbe = path.dirname(probe);
				if (nextProbe === probe) {
					break;
				}
				probe = nextProbe;
				continue;
			}
			throw error;
		}
	}

	if (existingProbe === null || probeStats === null) {
		throw new Error('No existing ancestor directory found for output manifest path');
	}
	if (!probeStats.isDirectory() && !probeStats.isSymbolicLink()) {
		throw new Error('Output manifest ancestor is not a directory or symlink');
	}

	const canonicalAncestor = await realpathFn(existingProbe);
	if (hasGitSegment(canonicalAncestor)) {
		throw new Error('Output manifest ancestor directory cannot resolve inside .git');
	}
	if (isInsideRoot(canonicalAncestor, canonicalRoot)) {
		throw new Error('Output manifest ancestor directory must reside outside the repository root');
	}

	const prefixes = [];
	let cursor = existingProbe;
	while (true) {
		prefixes.push(cursor);
		const next = path.dirname(cursor);
		if (next === cursor) break;
		cursor = next;
	}
	prefixes.reverse();
	for (const segmentPath of prefixes) {
		const canonicalSegment = await realpathFn(segmentPath);
		if (hasGitSegment(canonicalSegment)) {
			throw new Error('Output manifest ancestor segment cannot resolve inside .git');
		}
		if (isInsideRoot(canonicalSegment, canonicalRoot)) {
			throw new Error('Output manifest ancestor segment must reside outside the repository root');
		}
	}

	await mkdirFn(parentDir, { recursive: true });
	const canonicalParent = await realpathFn(parentDir);
	if (hasGitSegment(canonicalParent)) {
		throw new Error('Output manifest parent directory cannot resolve inside .git');
	}
	if (isInsideRoot(canonicalParent, canonicalRoot)) {
		throw new Error('Output manifest parent directory must reside outside the repository root');
	}

	const finalPath = path.join(canonicalParent, path.basename(resolvedOut));
	let destStats = null;
	try {
		destStats = await lstatFn(finalPath);
	} catch (error) {
		if (!(error && typeof error === 'object' && error.code === 'ENOENT')) {
			throw error;
		}
	}
	if (destStats !== null) {
		throw new Error('Output manifest path already exists; refusing to overwrite');
	}

	return finalPath;
}

export async function writeSnapshotManifest(safeOutPath, manifest, { openFn = open } = {}) {
	const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
	const handle = await openFn(safeOutPath, flags, 0o600);
	try {
		await handle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
	} finally {
		await handle.close();
	}
}

export async function main(
	argumentsList = process.argv.slice(2),
	{ rootDir = repositoryRoot, stdout = process.stdout, stderr = process.stderr, fsHooks = {} } = {},
) {
	try {
		if (!Array.isArray(argumentsList) || argumentsList.length === 0) {
			throw new Error('Missing subcommand (expected record or verify)');
		}

		const [subcommand, ...rest] = argumentsList;
		if (subcommand === 'record') {
			const { outPath, relPaths } = parseRecordArgs(rest);
			const manifest = await computeSnapshotManifest({ rootDir, relativePaths: relPaths });
			const safeOutPath = await resolveSafeOutputPath(rootDir, outPath, {
				lstatFn: fsHooks.lstatFn,
				realpathFn: fsHooks.realpathFn,
				mkdirFn: fsHooks.mkdirFn,
			});
			const realpathFn = fsHooks.realpathFn ?? realpath;
			const canonicalRoot = await realpathFn(rootDir);
			const recheckedParent = await realpathFn(path.dirname(safeOutPath));
			if (hasGitSegment(recheckedParent) || isInsideRoot(recheckedParent, canonicalRoot)) {
				throw new Error('Output manifest parent directory cannot resolve inside .git or repository root');
			}
			await writeSnapshotManifest(safeOutPath, manifest, { openFn: fsHooks.openFn });
			stdout.write(`R3 snapshot recorded: ${manifest.fileCount} files.\n`);
			return 0;
		}

		if (subcommand === 'verify') {
			const { manifestPath } = parseVerifyArgs(rest);
			if (manifestPath.includes('\0')) {
				throw new Error('Manifest path cannot contain null byte');
			}
			const canonicalRoot = await realpath(rootDir);
			const resolvedManifest = path.resolve(canonicalRoot, manifestPath);
			const rawText = await readFile(resolvedManifest, 'utf8');
			const manifest = JSON.parse(rawText);
			const result = await verifySnapshotManifest({ rootDir: canonicalRoot, manifest });
			if (result.ok) {
				stdout.write(`R3 snapshot verified: ${result.fileCount} files unchanged.\n`);
				return 0;
			}
			stderr.write(`R3 snapshot verification failed: ${result.mismatches.join('; ')}\n`);
			return 1;
		}

		throw new Error(`Unknown subcommand: ${String(subcommand)}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		stderr.write(`R3 snapshot error: ${message}\n`);
		return 1;
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) process.exitCode = await main();
