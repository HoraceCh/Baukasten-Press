import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);

export const LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB = 150;
export const SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB = 180;
export const FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB = 180;
export const REPEATED_FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB = 200;
export const MINIMUM_RUN_COUNT = 3;

const POSITIVE_METRIC_KEYS = Object.freeze([
	'baselineMiB',
	'singleRotationSettledMiB',
	'fiveRotationSettledMiB',
	'repeatedSingleRotationSettledMiB',
	'repeatedFiveRotationSettledMiB',
]);

const NON_NEGATIVE_METRIC_KEYS = Object.freeze([
	'singleLosslessPeakDeltaMiB',
	'fiveLosslessPeakDeltaMiB',
	'singleRotationPeakDeltaMiB',
	'fiveRotationPeakDeltaMiB',
	'repeatedSingleRotationPeakDeltaMiB',
	'repeatedFiveRotationPeakDeltaMiB',
]);

const ALL_METRIC_KEYS = Object.freeze([
	...POSITIVE_METRIC_KEYS,
	...NON_NEGATIVE_METRIC_KEYS,
]);

const isPlainObject = (value) => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

const isFinitePositive = (value) =>
	typeof value === 'number' && Number.isFinite(value) && value > 0;

const isFiniteNonNegative = (value) =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0;

function isValidMetricSet(metrics) {
	if (!isPlainObject(metrics)) {
		return false;
	}
	for (const key of POSITIVE_METRIC_KEYS) {
		if (!Object.prototype.hasOwnProperty.call(metrics, key) || !isFinitePositive(metrics[key])) {
			return false;
		}
	}
	for (const key of NON_NEGATIVE_METRIC_KEYS) {
		if (!Object.prototype.hasOwnProperty.call(metrics, key) || !isFiniteNonNegative(metrics[key])) {
			return false;
		}
	}
	return true;
}

function extractRunMetrics(entry) {
	if (
		isPlainObject(entry)
		&& Object.prototype.hasOwnProperty.call(entry, 'metrics')
		&& entry.metrics !== undefined
	) {
		return entry.metrics;
	}
	return entry;
}

function computeMedian(values) {
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) {
		return sorted[middle];
	}
	return (sorted[middle - 1] + sorted[middle]) / 2;
}

function computeMedianMetrics(runs) {
	const medianMetrics = {};
	for (const key of ALL_METRIC_KEYS) {
		medianMetrics[key] = computeMedian(runs.map((run) => run[key]));
	}
	return medianMetrics;
}

function evaluateMetricSet(metrics) {
	const violations = [];

	if (metrics.singleLosslessPeakDeltaMiB > LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB) {
		violations.push('SINGLE_LOSSLESS_BUDGET_EXCEEDED');
	}
	if (metrics.fiveLosslessPeakDeltaMiB > LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB) {
		violations.push('FIVE_LOSSLESS_BUDGET_EXCEEDED');
	}
	if (
		metrics.singleRotationPeakDeltaMiB > SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| metrics.repeatedSingleRotationPeakDeltaMiB > SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
	) {
		violations.push('SINGLE_ROTATION_BUDGET_EXCEEDED');
	}
	if (
		metrics.fiveRotationPeakDeltaMiB > FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| metrics.repeatedFiveRotationPeakDeltaMiB > REPEATED_FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB
	) {
		violations.push('FIVE_ROTATION_BUDGET_EXCEEDED');
	}
	if (
		metrics.singleRotationSettledMiB > metrics.baselineMiB + SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| metrics.fiveRotationSettledMiB > metrics.baselineMiB + FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| metrics.repeatedSingleRotationSettledMiB > metrics.baselineMiB + SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| metrics.repeatedFiveRotationSettledMiB > metrics.baselineMiB + FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB
	) {
		violations.push('POST_ROTATION_RECOVERY_EXCEEDED');
	}

	return violations;
}

export function verifyMediaMemoryReportObject(report) {
	const budgetsMiB = {
		losslessDeltaMiB: LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB,
		singleRotationDeltaMiB: SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
		fiveRotationDeltaMiB: FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
		repeatedFiveRotationDeltaMiB: REPEATED_FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
	};

	if (!isPlainObject(report)) {
		return {
			ok: false,
			runCount: 0,
			budgetsMiB,
			medianMetrics: null,
			violations: ['INVALID_MEASUREMENT'],
		};
	}

	const hasRunsProperty = Object.prototype.hasOwnProperty.call(report, 'runs')
		&& report.runs !== undefined;

	if (hasRunsProperty) {
		if (!Array.isArray(report.runs) || report.runs.length === 0) {
			return {
				ok: false,
				runCount: 0,
				budgetsMiB,
				medianMetrics: null,
				violations: ['INVALID_MEASUREMENT'],
			};
		}

		const runCount = report.runs.length;
		const parsedRuns = [];
		for (const entry of report.runs) {
			const metrics = extractRunMetrics(entry);
			if (!isValidMetricSet(metrics)) {
				return {
					ok: false,
					runCount,
					budgetsMiB,
					medianMetrics: null,
					violations: runCount < MINIMUM_RUN_COUNT
						? ['INVALID_MEASUREMENT', 'INSUFFICIENT_RUNS']
						: ['INVALID_MEASUREMENT'],
				};
			}
			parsedRuns.push(metrics);
		}

		if (runCount < MINIMUM_RUN_COUNT) {
			const violations = evaluateMetricSet(computeMedianMetrics(parsedRuns));
			violations.push('INSUFFICIENT_RUNS');
			return {
				ok: false,
				runCount,
				budgetsMiB,
				medianMetrics: null,
				violations,
			};
		}

		const medianMetrics = computeMedianMetrics(parsedRuns);
		const violations = evaluateMetricSet(medianMetrics);
		return {
			ok: violations.length === 0,
			runCount,
			budgetsMiB,
			medianMetrics,
			violations,
		};
	}

	const singleMetrics = extractRunMetrics(report);
	if (!isValidMetricSet(singleMetrics)) {
		return {
			ok: false,
			runCount: 1,
			budgetsMiB,
			medianMetrics: null,
			violations: ['INVALID_MEASUREMENT', 'INSUFFICIENT_RUNS'],
		};
	}

	const violations = evaluateMetricSet(singleMetrics);
	violations.push('INSUFFICIENT_RUNS');
	return {
		ok: false,
		runCount: 1,
		budgetsMiB,
		medianMetrics: null,
		violations,
	};
}

function parseArgs(argumentsList) {
	if (
		!Array.isArray(argumentsList)
		|| argumentsList.length !== 2
		|| argumentsList[0] !== '--report'
		|| typeof argumentsList[1] !== 'string'
		|| argumentsList[1].length === 0
		|| argumentsList[1].startsWith('--')
		|| argumentsList[1].includes('\0')
	) {
		throw new Error('Usage: verify-media-memory-budget.mjs --report <path-to-json>');
	}
	return { reportPath: argumentsList[1] };
}

export async function main(
	argumentsList = process.argv.slice(2),
	{ cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {},
) {
	try {
		const { reportPath } = parseArgs(argumentsList);
		const resolvedReport = path.resolve(cwd, reportPath);
		const rawText = await readFile(resolvedReport, 'utf8');
		const report = JSON.parse(rawText);
		const result = verifyMediaMemoryReportObject(report);
		if (result.ok) {
			stdout.write(
				`Media memory budget check passed across ${result.runCount} runs (median per metric; lossless <= ${result.budgetsMiB.losslessDeltaMiB} MiB, singleRotation <= ${result.budgetsMiB.singleRotationDeltaMiB} MiB, fiveRotation <= ${result.budgetsMiB.fiveRotationDeltaMiB} MiB, repeatedFiveRotation <= ${result.budgetsMiB.repeatedFiveRotationDeltaMiB} MiB).\n`,
			);
			return 0;
		}
		stderr.write(`Media memory budget check failed: ${result.violations.join(', ')}\n`);
		return 1;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		stderr.write(`Media memory budget error: ${message}\n`);
		return 1;
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) process.exitCode = await main();
