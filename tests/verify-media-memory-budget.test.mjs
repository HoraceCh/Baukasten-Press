import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
	FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
	LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB,
	REPEATED_FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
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

function makeRun(overrides = {}) {
	return {
		baselineMiB: 280,
		singleLosslessPeakDeltaMiB: 120,
		fiveLosslessPeakDeltaMiB: 130,
		singleRotationPeakDeltaMiB: 145,
		singleRotationSettledMiB: 300,
		fiveRotationPeakDeltaMiB: 150,
		fiveRotationSettledMiB: 310,
		repeatedSingleRotationPeakDeltaMiB: 155,
		repeatedSingleRotationSettledMiB: 305,
		repeatedFiveRotationPeakDeltaMiB: 165,
		repeatedFiveRotationSettledMiB: 315,
		...overrides,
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

test('verifyMediaMemoryReportObject passes 3-run median within budget, tolerates one repeatedFive outlier, and computes even-count medians', () => {
	assert.equal(LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB, 150);
	assert.equal(SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB, 180);
	assert.equal(FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB, 180);
	assert.equal(REPEATED_FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB, 200);

	const threeRunPass = verifyMediaMemoryReportObject({
		runs: [
			{ metrics: makeRun({ repeatedFiveRotationPeakDeltaMiB: 185 }) },
			{ metrics: makeRun({ repeatedFiveRotationPeakDeltaMiB: 188.22 }) },
			{ metrics: makeRun({ repeatedFiveRotationPeakDeltaMiB: 199.5 }) },
		],
	});
	assert.equal(threeRunPass.ok, true);
	assert.equal(threeRunPass.runCount, 3);
	assert.deepEqual(threeRunPass.violations, []);
	assert.equal(threeRunPass.medianMetrics?.repeatedFiveRotationPeakDeltaMiB, 188.22);
	assert.deepEqual(threeRunPass.budgetsMiB, {
		losslessDeltaMiB: 150,
		singleRotationDeltaMiB: 180,
		fiveRotationDeltaMiB: 180,
		repeatedFiveRotationDeltaMiB: 200,
	});

	// One run exceeds repeatedFive=200.74 while median <= 200 -> PASS.
	const outlierPass = verifyMediaMemoryReportObject({
		runs: [
			makeRun({ repeatedFiveRotationPeakDeltaMiB: 179 }),
			makeRun({ repeatedFiveRotationPeakDeltaMiB: 188.22 }),
			makeRun({ repeatedFiveRotationPeakDeltaMiB: 200.74 }),
		],
	});
	assert.equal(outlierPass.ok, true);
	assert.equal(outlierPass.runCount, 3);
	assert.deepEqual(outlierPass.violations, []);
	assert.equal(outlierPass.medianMetrics?.repeatedFiveRotationPeakDeltaMiB, 188.22);

	// Even-count (4 runs): median is mean of the two middle values.
	const evenPass = verifyMediaMemoryReportObject({
		runs: [
			makeRun({ singleRotationPeakDeltaMiB: 120, repeatedFiveRotationPeakDeltaMiB: 180 }),
			makeRun({ singleRotationPeakDeltaMiB: 140, repeatedFiveRotationPeakDeltaMiB: 195 }),
			makeRun({ singleRotationPeakDeltaMiB: 160, repeatedFiveRotationPeakDeltaMiB: 205 }),
			makeRun({ singleRotationPeakDeltaMiB: 178, repeatedFiveRotationPeakDeltaMiB: 210 }),
		],
	});
	assert.equal(evenPass.ok, true);
	assert.equal(evenPass.runCount, 4);
	assert.equal(evenPass.medianMetrics?.singleRotationPeakDeltaMiB, 150);
	assert.equal(evenPass.medianMetrics?.repeatedFiveRotationPeakDeltaMiB, 200);
});

test('verifyMediaMemoryReportObject fails closed on majority overruns, single/2-run reports, missing repeatedFive, historical BAP-103, and invalid shapes', () => {
	// Two of three runs exceed repeatedFive (> 200 MiB) -> median exceeds -> FAIL.
	const twoExceedFail = verifyMediaMemoryReportObject({
		runs: [
			makeRun({ repeatedFiveRotationPeakDeltaMiB: 188.22 }),
			makeRun({ repeatedFiveRotationPeakDeltaMiB: 200.74 }),
			makeRun({ repeatedFiveRotationPeakDeltaMiB: 201.5 }),
		],
	});
	assert.equal(twoExceedFail.ok, false);
	assert.equal(twoExceedFail.runCount, 3);
	assert.equal(twoExceedFail.medianMetrics?.repeatedFiveRotationPeakDeltaMiB, 200.74);
	assert.deepEqual(twoExceedFail.violations, ['FIVE_ROTATION_BUDGET_EXCEEDED']);

	// Non-repeated fiveRotation still enforces <= 180 MiB.
	const fiveOver180Fail = verifyMediaMemoryReportObject({
		runs: [
			makeRun({ fiveRotationPeakDeltaMiB: 179 }),
			makeRun({ fiveRotationPeakDeltaMiB: 181.5 }),
			makeRun({ fiveRotationPeakDeltaMiB: 182 }),
		],
	});
	assert.equal(fiveOver180Fail.ok, false);
	assert.equal(fiveOver180Fail.runCount, 3);
	assert.equal(fiveOver180Fail.medianMetrics?.fiveRotationPeakDeltaMiB, 181.5);
	assert.deepEqual(fiveOver180Fail.violations, ['FIVE_ROTATION_BUDGET_EXCEEDED']);

	// Historical BAP-103 singleRotation 198.48 fails even in 3 runs.
	const historicalThreeRunFail = verifyMediaMemoryReportObject({
		runs: [
			makeRun({ singleRotationPeakDeltaMiB: 198.48 }),
			makeRun({ singleRotationPeakDeltaMiB: 198.48 }),
			makeRun({ singleRotationPeakDeltaMiB: 198.48 }),
		],
	});
	assert.equal(historicalThreeRunFail.ok, false);
	assert.deepEqual(historicalThreeRunFail.violations, ['SINGLE_ROTATION_BUDGET_EXCEEDED']);

	// Complete single-run reports (within budget) still fail with INSUFFICIENT_RUNS.
	for (const singleReport of [makeRun(), { metrics: makeRun() }]) {
		const singleRes = verifyMediaMemoryReportObject(singleReport);
		assert.equal(singleRes.ok, false);
		assert.equal(singleRes.runCount, 1);
		assert.equal(singleRes.medianMetrics, null);
		assert.deepEqual(singleRes.violations, ['INSUFFICIENT_RUNS']);
	}

	// Single-run historical BAP-103 Wave 5C shape (missing repeated + lossless fields) fails with INVALID_MEASUREMENT and INSUFFICIENT_RUNS.
	const historicalSingleMissing = verifyMediaMemoryReportObject({
		baselineMiB: 280,
		singleRotationPeakDeltaMiB: 198.48,
		singleRotationSettledMiB: 317.90,
		fiveRotationPeakDeltaMiB: 126.48,
		fiveRotationSettledMiB: 291.03,
	});
	assert.equal(historicalSingleMissing.ok, false);
	assert.equal(historicalSingleMissing.runCount, 1);
	assert.equal(historicalSingleMissing.medianMetrics, null);
	assert.deepEqual(historicalSingleMissing.violations, ['INVALID_MEASUREMENT', 'INSUFFICIENT_RUNS']);

	// Single-run complete metrics with singleRotation=198.48 reports both budget overrun and INSUFFICIENT_RUNS.
	const historicalSingleFull = verifyMediaMemoryReportObject(makeRun({ singleRotationPeakDeltaMiB: 198.48 }));
	assert.equal(historicalSingleFull.ok, false);
	assert.deepEqual(historicalSingleFull.violations, ['SINGLE_ROTATION_BUDGET_EXCEEDED', 'INSUFFICIENT_RUNS']);

	// 2 valid runs -> INSUFFICIENT_RUNS.
	const twoRunRes = verifyMediaMemoryReportObject({ runs: [makeRun(), makeRun()] });
	assert.equal(twoRunRes.ok, false);
	assert.equal(twoRunRes.runCount, 2);
	assert.equal(twoRunRes.medianMetrics, null);
	assert.deepEqual(twoRunRes.violations, ['INSUFFICIENT_RUNS']);

	// 3-run lossless, repeatedSingle, and recovery failures.
	const multiFail = verifyMediaMemoryReportObject({
		runs: [
			makeRun({
				singleLosslessPeakDeltaMiB: 151,
				fiveLosslessPeakDeltaMiB: 152,
				repeatedSingleRotationPeakDeltaMiB: 181,
				repeatedFiveRotationSettledMiB: 461,
			}),
			makeRun({
				singleLosslessPeakDeltaMiB: 151,
				fiveLosslessPeakDeltaMiB: 152,
				repeatedSingleRotationPeakDeltaMiB: 181,
				repeatedFiveRotationSettledMiB: 461,
			}),
			makeRun({
				singleLosslessPeakDeltaMiB: 151,
				fiveLosslessPeakDeltaMiB: 152,
				repeatedSingleRotationPeakDeltaMiB: 181,
				repeatedFiveRotationSettledMiB: 461,
			}),
		],
	});
	assert.equal(multiFail.ok, false);
	assert.deepEqual(multiFail.violations, [
		'SINGLE_LOSSLESS_BUDGET_EXCEEDED',
		'FIVE_LOSSLESS_BUDGET_EXCEEDED',
		'SINGLE_ROTATION_BUDGET_EXCEEDED',
		'POST_ROTATION_RECOVERY_EXCEEDED',
	]);

	// Invalid shapes and missing/bad metrics in runs.
	for (const invalid of [
		null,
		{ runs: 'not-an-array' },
		{ runs: [] },
		{ runs: [makeRun(), { ...makeRun(), repeatedFiveRotationPeakDeltaMiB: Number.NaN }, makeRun()] },
		{ runs: [makeRun(), { metrics: null }, makeRun()] },
		{ runs: [makeRun(), { ...makeRun(), baselineMiB: 0 }, makeRun()] },
		{ runs: [makeRun(), { ...makeRun(), fiveLosslessPeakDeltaMiB: -0.1 }, makeRun()] },
		{ runs: [makeRun(), { ...makeRun(), repeatedFiveRotationSettledMiB: 0 }, makeRun()] },
	]) {
		const res = verifyMediaMemoryReportObject(invalid);
		assert.equal(res.ok, false);
		assert.equal(res.medianMetrics, null);
		assert.deepEqual(res.violations, ['INVALID_MEASUREMENT']);
	}
});

test('main CLI evaluates multi-run JSON report files and exits 0 on 3-run median pass or 1 on failure', async () => {
	await withTempDir(async (dir) => {
		const passingPath = path.join(dir, 'pass.json');
		const failingSinglePath = path.join(dir, 'fail-single.json');
		const failingMedianPath = path.join(dir, 'fail-median.json');
		await writeFile(
			passingPath,
			JSON.stringify({
				runs: [
					{ metrics: makeRun({ repeatedFiveRotationPeakDeltaMiB: 185 }) },
					{ metrics: makeRun({ repeatedFiveRotationPeakDeltaMiB: 188.22 }) },
					{ metrics: makeRun({ repeatedFiveRotationPeakDeltaMiB: 200.74 }) },
				],
			}),
			'utf8',
		);
		await writeFile(failingSinglePath, JSON.stringify({ metrics: makeRun() }), 'utf8');
		await writeFile(
			failingMedianPath,
			JSON.stringify({
				runs: [
					makeRun({ repeatedFiveRotationPeakDeltaMiB: 188.22 }),
					makeRun({ repeatedFiveRotationPeakDeltaMiB: 200.74 }),
					makeRun({ repeatedFiveRotationPeakDeltaMiB: 201.5 }),
				],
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
		assert.match(passOut.read(), /3 runs/i);
		assert.match(passOut.read(), /median/i);
		assert.match(passOut.read(), /repeatedFiveRotation <= 200 MiB/);
		assert.equal(passErr.read(), '');

		const singleOut = createCaptureStream();
		const singleErr = createCaptureStream();
		const singleExit = await main(['--report', failingSinglePath], {
			cwd: dir,
			stdout: singleOut.stream,
			stderr: singleErr.stream,
		});
		assert.equal(singleExit, 1);
		assert.equal(singleOut.read(), '');
		assert.match(singleErr.read(), /INSUFFICIENT_RUNS/);

		const failOut = createCaptureStream();
		const failErr = createCaptureStream();
		const failExit = await main(['--report', failingMedianPath], {
			cwd: dir,
			stdout: failOut.stream,
			stderr: failErr.stream,
		});
		assert.equal(failExit, 1);
		assert.equal(failOut.read(), '');
		assert.match(failErr.read(), /FIVE_ROTATION_BUDGET_EXCEEDED/);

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
