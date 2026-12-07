import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
	computeSnapshotManifest,
	main,
	verifySnapshotManifest,
	writeSnapshotManifest,
} from '../scripts/r3-snapshot-hash.mjs';

function createCaptureStream() {
	let output = '';
	return {
		stream: {
			write(chunk) {
				output += String(chunk);
			},
		},
		read() {
			return output;
		},
	};
}

async function withDisposableRoots(run) {
	const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'bap-104-r3-repo-'));
	const rawOut = await mkdtemp(path.join(os.tmpdir(), 'bap-104-r3-out-'));
	const rootDir = await realpath(rawRoot);
	const outDir = await realpath(rawOut);
	try {
		await run({ rootDir, outDir });
	} finally {
		await rm(rootDir, { recursive: true, force: true });
		await rm(outDir, { recursive: true, force: true });
	}
}

test('records and verifies snapshot manifest in external directory with zero mutations', async () => {
	await withDisposableRoots(async ({ rootDir, outDir }) => {
		await writeFile(path.join(rootDir, 'a.txt'), 'alpha-content\n', 'utf8');
		await mkdir(path.join(rootDir, 'nested'), { recursive: true });
		await writeFile(path.join(rootDir, 'nested', 'b.txt'), 'beta-content\n', 'utf8');

		const manifestPath = path.join(outDir, 'nested-out', 'r3-manifest.json');
		const recordOut = createCaptureStream();
		const recordErr = createCaptureStream();

		const recordExit = await main(
			['record', '--out', manifestPath, 'nested/b.txt', 'a.txt', 'a.txt'],
			{ rootDir, stdout: recordOut.stream, stderr: recordErr.stream },
		);
		assert.equal(recordExit, 0);
		assert.equal(recordOut.read(), 'R3 snapshot recorded: 2 files.\n');
		assert.equal(recordErr.read(), '');

		const parsedManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
		assert.equal(parsedManifest.schemaVersion, 1);
		assert.equal(parsedManifest.fileCount, 2);
		assert.deepEqual(
			parsedManifest.files.map((entry) => entry.path),
			['a.txt', 'nested/b.txt'],
		);

		const verifyOut = createCaptureStream();
		const verifyErr = createCaptureStream();
		const verifyExit = await main(
			['verify', '--manifest', manifestPath],
			{ rootDir, stdout: verifyOut.stream, stderr: verifyErr.stream },
		);
		assert.equal(verifyExit, 0);
		assert.equal(verifyOut.read(), 'R3 snapshot verified: 2 files unchanged.\n');
		assert.equal(verifyErr.read(), '');
	});
});

test('detects single-byte file mutation and deleted file during verification', async () => {
	await withDisposableRoots(async ({ rootDir, outDir }) => {
		const aPath = path.join(rootDir, 'a.txt');
		const bPath = path.join(rootDir, 'nested', 'b.txt');
		await writeFile(aPath, 'alpha-content\n', 'utf8');
		await mkdir(path.join(rootDir, 'nested'), { recursive: true });
		await writeFile(bPath, 'beta-content\n', 'utf8');

		const manifestPath = path.join(outDir, 'r3-manifest.json');
		const recordOut = createCaptureStream();
		const recordErr = createCaptureStream();
		const recordExit = await main(
			['record', '--out', manifestPath, 'a.txt', 'nested/b.txt'],
			{ rootDir, stdout: recordOut.stream, stderr: recordErr.stream },
		);
		assert.equal(recordExit, 0);

		// Single-byte same-length mutation to a.txt
		await writeFile(aPath, 'Alpha-content\n', 'utf8');
		const mutatedOut = createCaptureStream();
		const mutatedErr = createCaptureStream();
		const mutatedExit = await main(
			['verify', '--manifest', manifestPath],
			{ rootDir, stdout: mutatedOut.stream, stderr: mutatedErr.stream },
		);
		assert.equal(mutatedExit, 1);
		assert.equal(mutatedOut.read(), '');
		assert.match(mutatedErr.read(), /a\.txt/);

		// Restore a.txt, delete nested/b.txt
		await writeFile(aPath, 'alpha-content\n', 'utf8');
		await unlink(bPath);
		const deletedOut = createCaptureStream();
		const deletedErr = createCaptureStream();
		const deletedExit = await main(
			['verify', '--manifest', manifestPath],
			{ rootDir, stdout: deletedOut.stream, stderr: deletedErr.stream },
		);
		assert.equal(deletedExit, 1);
		assert.equal(deletedOut.read(), '');
		assert.match(deletedErr.read(), /nested\/b\.txt/);

		const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
		const directResult = await verifySnapshotManifest({ rootDir, manifest });
		assert.equal(directResult.ok, false);
		assert.equal(directResult.mismatches.length, 1);
		assert.match(directResult.mismatches[0], /nested\/b\.txt/);
	});
});

test('rejects path traversal, absolute paths, and --out inside rootDir or .git without touching files', async () => {
	await withDisposableRoots(async ({ rootDir, outDir }) => {
		const aPath = path.join(rootDir, 'a.txt');
		await writeFile(aPath, 'alpha-untouched\n', 'utf8');
		const gitDir = path.join(rootDir, '.git');
		await mkdir(gitDir, { recursive: true });
		const externalOutPath = path.join(outDir, 'manifest.json');

		await assert.rejects(
			computeSnapshotManifest({ rootDir, relativePaths: ['../outside.txt'] }),
		);
		await assert.rejects(
			computeSnapshotManifest({ rootDir, relativePaths: [aPath] }),
		);
		await assert.rejects(
			computeSnapshotManifest({ rootDir, relativePaths: ['/etc/passwd'] }),
		);
		await assert.rejects(
			computeSnapshotManifest({ rootDir, relativePaths: ['C:\\Windows\\win.ini'] }),
		);

		const traversalOut = createCaptureStream();
		const traversalErr = createCaptureStream();
		const traversalExit = await main(
			['record', '--out', externalOutPath, '../outside.txt'],
			{ rootDir, stdout: traversalOut.stream, stderr: traversalErr.stream },
		);
		assert.equal(traversalExit, 1);
		assert.match(traversalErr.read(), /^R3 snapshot error:/);

		const absOut = createCaptureStream();
		const absErr = createCaptureStream();
		const absExit = await main(
			['record', '--out', externalOutPath, aPath],
			{ rootDir, stdout: absOut.stream, stderr: absErr.stream },
		);
		assert.equal(absExit, 1);
		assert.match(absErr.read(), /^R3 snapshot error:/);

		// --out inside rootDir (both overlapping a.txt and a new file inside rootDir) must fail closed
		const overlapOut = createCaptureStream();
		const overlapErr = createCaptureStream();
		const overlapExit = await main(
			['record', '--out', aPath, 'a.txt'],
			{ rootDir, stdout: overlapOut.stream, stderr: overlapErr.stream },
		);
		assert.equal(overlapExit, 1);
		assert.match(overlapErr.read(), /outside the repository root/);
		assert.equal(await readFile(aPath, 'utf8'), 'alpha-untouched\n');

		const insideNewPath = path.join(rootDir, 'sub', 'new-manifest.json');
		const insideOut = createCaptureStream();
		const insideErr = createCaptureStream();
		const insideExit = await main(
			['record', '--out', insideNewPath, 'a.txt'],
			{ rootDir, stdout: insideOut.stream, stderr: insideErr.stream },
		);
		assert.equal(insideExit, 1);
		assert.match(insideErr.read(), /outside the repository root/);
		await assert.rejects(() => lstat(path.join(rootDir, 'sub')), { code: 'ENOENT' });

		// --out inside .git must fail closed
		const gitOut = createCaptureStream();
		const gitErr = createCaptureStream();
		const gitExit = await main(
			['record', '--out', '.git/r3-manifest.json', 'a.txt'],
			{ rootDir, stdout: gitOut.stream, stderr: gitErr.stream },
		);
		assert.equal(gitExit, 1);
		assert.match(gitErr.read(), /^R3 snapshot error:/);
		await assert.rejects(() => lstat(path.join(gitDir, 'r3-manifest.json')), { code: 'ENOENT' });
	});
});

test('refuses to overwrite an existing file outside rootDir and enforces O_EXCL', async () => {
	await withDisposableRoots(async ({ rootDir, outDir }) => {
		await writeFile(path.join(rootDir, 'a.txt'), 'alpha\n', 'utf8');
		const existingExternal = path.join(outDir, 'existing-external.json');
		await writeFile(existingExternal, 'preserve-existing-bytes\n', 'utf8');

		const out = createCaptureStream();
		const err = createCaptureStream();
		const exitCode = await main(
			['record', '--out', existingExternal, 'a.txt'],
			{ rootDir, stdout: out.stream, stderr: err.stream },
		);
		assert.equal(exitCode, 1);
		assert.equal(out.read(), '');
		assert.match(err.read(), /already exists/);
		assert.equal(await readFile(existingExternal, 'utf8'), 'preserve-existing-bytes\n');

		await assert.rejects(
			writeSnapshotManifest(existingExternal, { schemaVersion: 1, files: [] }),
			{ code: 'EEXIST' },
		);
		assert.equal(await readFile(existingExternal, 'utf8'), 'preserve-existing-bytes\n');
	});
});

test('blocks symlink or junction parent directory resolving into .git before mkdir', async () => {
	await withDisposableRoots(async ({ rootDir, outDir }) => {
		await writeFile(path.join(rootDir, 'a.txt'), 'alpha\n', 'utf8');
		const gitDir = path.join(rootDir, '.git');
		await mkdir(gitDir, { recursive: true });

		// Deterministic fsHooks regression check: mkdirFn call count must remain 0
		const mockedLinkParent = path.join(outDir, 'mocked-link-parent');
		let mkdirCallCount = 0;
		const hookOut = createCaptureStream();
		const hookErr = createCaptureStream();
		const hookExit = await main(
			['record', '--out', path.join(mockedLinkParent, 'nested', 'manifest.json'), 'a.txt'],
			{
				rootDir,
				stdout: hookOut.stream,
				stderr: hookErr.stream,
				fsHooks: {
					async lstatFn(targetPath) {
						if (path.normalize(targetPath) === path.normalize(mockedLinkParent)) {
							return {
								isSymbolicLink: () => true,
								isFile: () => false,
								isDirectory: () => false,
							};
						}
						return lstat(targetPath);
					},
					async realpathFn(targetPath) {
						if (path.normalize(targetPath) === path.normalize(mockedLinkParent)) {
							return gitDir;
						}
						return realpath(targetPath);
					},
					async mkdirFn(dirPath, options) {
						mkdirCallCount += 1;
						return mkdir(dirPath, options);
					},
				},
			},
		);
		assert.equal(hookExit, 1);
		assert.equal(mkdirCallCount, 0);
		assert.equal(hookOut.read(), '');
		assert.match(hookErr.read(), /^R3 snapshot error:/);

		// Real symlink/junction check when OS permits
		const linkParent = path.join(outDir, 'link-parent');
		let realLinkCreated = false;
		try {
			await symlink(gitDir, linkParent, process.platform === 'win32' ? 'junction' : 'dir');
			realLinkCreated = true;
		} catch (error) {
			if (!(error && typeof error === 'object' && error.code === 'EPERM')) {
				throw error;
			}
		}

		if (realLinkCreated) {
			const out = createCaptureStream();
			const err = createCaptureStream();
			const exitCode = await main(
				['record', '--out', path.join(linkParent, 'nested', 'manifest.json'), 'a.txt'],
				{ rootDir, stdout: out.stream, stderr: err.stream },
			);
			assert.equal(exitCode, 1);
			assert.equal(out.read(), '');
			assert.match(err.read(), /^R3 snapshot error:/);
			await assert.rejects(() => lstat(path.join(gitDir, 'nested')), { code: 'ENOENT' });
		}
	});
});

test('blocks existing destination symlink pointing into .git without calling open', async () => {
	await withDisposableRoots(async ({ rootDir, outDir }) => {
		await writeFile(path.join(rootDir, 'a.txt'), 'alpha\n', 'utf8');
		const gitDir = path.join(rootDir, '.git');
		const headPath = path.join(gitDir, 'HEAD');
		await mkdir(gitDir, { recursive: true });
		await writeFile(headPath, 'ref: refs/heads/main\n', 'utf8');

		// Deterministic fsHooks regression check: openFn call count must remain 0
		const mockDest = path.join(outDir, 'mock-dest-link.json');
		let openCallCount = 0;
		const mockOut = createCaptureStream();
		const mockErr = createCaptureStream();
		const mockExit = await main(
			['record', '--out', mockDest, 'a.txt'],
			{
				rootDir,
				stdout: mockOut.stream,
				stderr: mockErr.stream,
				fsHooks: {
					async lstatFn(targetPath) {
						if (path.basename(targetPath) === 'mock-dest-link.json') {
							return {
								isSymbolicLink: () => true,
								isFile: () => false,
								isDirectory: () => false,
							};
						}
						return lstat(targetPath);
					},
					async openFn() {
						openCallCount += 1;
						throw new Error('openFn must not be called for symlink destination');
					},
				},
			},
		);
		assert.equal(mockExit, 1);
		assert.equal(openCallCount, 0);
		assert.equal(mockOut.read(), '');
		assert.match(mockErr.read(), /already exists/);
		assert.equal(await readFile(headPath, 'utf8'), 'ref: refs/heads/main\n');

		// Real symlink check when OS permits
		const symlinkDest = path.join(outDir, 'dest-symlink.json');
		let realSymlinkCreated = false;
		try {
			await symlink(headPath, symlinkDest, 'file');
			realSymlinkCreated = true;
		} catch (error) {
			if (!(error && typeof error === 'object' && error.code === 'EPERM')) {
				throw error;
			}
		}

		if (realSymlinkCreated) {
			const realOut = createCaptureStream();
			const realErr = createCaptureStream();
			const realExit = await main(
				['record', '--out', symlinkDest, 'a.txt'],
				{ rootDir, stdout: realOut.stream, stderr: realErr.stream },
			);
			assert.equal(realExit, 1);
			assert.equal(realOut.read(), '');
			assert.match(realErr.read(), /^R3 snapshot error:/);
			assert.equal(await readFile(headPath, 'utf8'), 'ref: refs/heads/main\n');
		}
	});
});
