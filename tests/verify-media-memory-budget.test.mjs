import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
	FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
	LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB,
	SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
	main,
	verifyMediaMemoryReportObject,
} from '../scripts/verify-media-memory-budget.mjs';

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

async function withTempDir(run) {
	const rawDir = await mkdtemp(path.join(os.tmpdir(), 'bap-105-mem-budget-'));
	const dir = await realpath(rawDir);
	try {
		await run(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test('verifyMediaMemoryReportObject rejects historical BAP-103 Wave 5C singleRotation overrun and accepts within-budget metrics', () => {
	assert.equal(LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB, 150);
	assert.equal(SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB, 180);
	assert.equal(FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB, 180);

	const historicalWave5C = {
		baselineMiB: 280,
		singleRotationPeakDeltaMiB: 198.48,
		singleRotationSettledMiB: 317.90,
		fiveRotationPeakDeltaMiB: 126.48,
		fiveRotationSettledMiB: 291.03,
	};
	const failedHistorical = verifyMediaMemoryReportObject(historicalWave5C);
	assert.equal(failedHistorical.ok, false);
	assert.deepEqual(failedHistorical.violations, ['SINGLE_ROTATION_BUDGET_EXCEEDED']);

	const validMetrics = {
		baselineMiB: 280,
		singleLosslessPeakDeltaMiB: 150,
		fiveLosslessPeakDeltaMiB: 120,
		singleRotationPeakDeltaMiB: 180,
		singleRotationSettledMiB: 310,
		fiveRotationPeakDeltaMiB: 175.5,
		fiveRotationSettledMiB: 320,
		repeatedSingleRotationPeakDeltaMiB: 160,
		repeatedSingleRotationSettledMiB: 305,
	};
	const passedRoot = verifyMediaMemoryReportObject(validMetrics);
	assert.equal(passedRoot.ok, true);
	assert.deepEqual(passedRoot.violations, []);
	assert.deepEqual(passedRoot.budgetsMiB, {
		losslessDeltaMiB: 150,
		singleRotationDeltaMiB: 180,
		fiveRotationDeltaMiB: 180,
	});

	const passedWrapped = verifyMediaMemoryReportObject({ metrics: validMetrics });
	assert.equal(passedWrapped.ok, true);
	assert.deepEqual(passedWrapped.violations, []);
});

test('verifyMediaMemoryReportObject fails closed on repeated, five-rotation, lossless, recovery, and invalid measurements', () => {
	const base = {
		baselineMiB: 280,
		singleRotationPeakDeltaMiB: 120,
		singleRotationSettledMiB: 300,
		fiveRotationPeakDeltaMiB: 120,
		fiveRotationSettledMiB: 300,
	};

	const repeatedFail = verifyMediaMemoryReportObject({
		...base,
		repeatedSingleRotationPeakDeltaMiB: 180.01,
	});
	assert.equal(repeatedFail.ok, false);
	assert.deepEqual(repeatedFail.violations, ['SINGLE_ROTATION_BUDGET_EXCEEDED']);

	const fiveFail = verifyMediaMemoryReportObject({
		...base,
		fiveRotationPeakDeltaMiB: 181,
	});
	assert.equal(fiveFail.ok, false);
	assert.deepEqual(fiveFail.violations, ['FIVE_ROTATION_BUDGET_EXCEEDED']);

	const losslessFail = verifyMediaMemoryReportObject({
		...base,
		singleLosslessPeakDeltaMiB: 150.5,
		fiveLosslessPeakDeltaMiB: 160,
	});
	assert.equal(losslessFail.ok, false);
	assert.deepEqual(losslessFail.violations, [
		'SINGLE_LOSSLESS_BUDGET_EXCEEDED',
		'FIVE_LOSSLESS_BUDGET_EXCEEDED',
	]);

	const recoveryFail = verifyMediaMemoryReportObject({
		...base,
		singleRotationSettledMiB: 460.01,
	});
	assert.equal(recoveryFail.ok, false);
	assert.deepEqual(recoveryFail.violations, ['POST_ROTATION_RECOVERY_EXCEEDED']);

	const repeatedRecoveryFail = verifyMediaMemoryReportObject({
		...base,
		repeatedSingleRotationSettledMiB: 461,
	});
	assert.equal(repeatedRecoveryFail.ok, false);
	assert.deepEqual(repeatedRecoveryFail.violations, ['POST_ROTATION_RECOVERY_EXCEEDED']);

	for (const invalid of [
		null,
		{ metrics: null },
		{ ...base, baselineMiB: 0 },
		{ ...base, singleRotationPeakDeltaMiB: Number.NaN },
		{ ...base, fiveRotationPeakDeltaMiB: -1 },
		{ ...base, singleLosslessPeakDeltaMiB: -0.1 },
		{ ...base, repeatedSingleRotationSettledMiB: 0 },
		{ baselineMiB: 280 },
	]) {
		const res = verifyMediaMemoryReportObject(invalid);
		assert.equal(res.ok, false);
		assert.deepEqual(res.violations, ['INVALID_MEASUREMENT']);
	}
});

test('main CLI evaluates JSON report files and exits 0 on pass or 1 on failure', async () => {
	await withTempDir(async (dir) => {
		const passingPath = path.join(dir, 'pass.json');
		const failingPath = path.join(dir, 'fail.json');
		await writeFile(
			passingPath,
			JSON.stringify({
				metrics: {
					baselineMiB: 280,
					singleRotationPeakDeltaMiB: 145,
					singleRotationSettledMiB: 300,
					fiveRotationPeakDeltaMiB: 160,
					fiveRotationSettledMiB: 310,
				},
			}),
			'utf8',
		);
		await writeFile(
			failingPath,
			JSON.stringify({
				baselineMiB: 280,
				singleRotationPeakDeltaMiB: 198.48,
				singleRotationSettledMiB: 317.90,
				fiveRotationPeakDeltaMiB: 126.48,
				fiveRotationSettledMiB: 291.03,
			}),
			'utf8',
		);

		const passOut = createCaptureStream();
		const passErr = createCaptureStream();
		const passExit = await main(['--report', passingPath], {
			cwd: dir,
			stdout: passOut.stream,
			stderr: passErr.stream,
		});
		assert.equal(passExit, 0);
		assert.match(passOut.read(), /passed/i);
		assert.equal(passErr.read(), '');

		const failOut = createCaptureStream();
		const failErr = createCaptureStream();
		const failExit = await main(['--report', failingPath], {
			cwd: dir,
			stdout: failOut.stream,
			stderr: failErr.stream,
		});
		assert.equal(failExit, 1);
		assert.equal(failOut.read(), '');
		assert.match(failErr.read(), /SINGLE_ROTATION_BUDGET_EXCEEDED/);

		const badArgsOut = createCaptureStream();
		const badArgsErr = createCaptureStream();
		const badArgsExit = await main([], {
			cwd: dir,
			stdout: badArgsOut.stream,
			stderr: badArgsErr.stream,
		});
		assert.equal(badArgsExit, 1);
		assert.match(badArgsErr.read(), /Usage:/);
	});
});
