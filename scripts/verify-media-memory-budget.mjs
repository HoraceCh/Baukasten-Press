import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);

export const LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB = 150;
export const SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB = 180;
export const FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB = 180;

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

export function verifyMediaMemoryReportObject(report) {
	const budgetsMiB = {
		losslessDeltaMiB: LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB,
		singleRotationDeltaMiB: SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
		fiveRotationDeltaMiB: FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB,
	};

	if (!isPlainObject(report)) {
		return {
			ok: false,
			budgetsMiB,
			violations: ['INVALID_MEASUREMENT'],
		};
	}

	const hasMetricsProperty = Object.prototype.hasOwnProperty.call(report, 'metrics')
		&& report.metrics !== undefined;
	const metrics = hasMetricsProperty ? report.metrics : report;

	if (
		!isPlainObject(metrics)
		|| !isFinitePositive(metrics.baselineMiB)
		|| !isFiniteNonNegative(metrics.singleRotationPeakDeltaMiB)
		|| !isFinitePositive(metrics.singleRotationSettledMiB)
		|| !isFiniteNonNegative(metrics.fiveRotationPeakDeltaMiB)
		|| !isFinitePositive(metrics.fiveRotationSettledMiB)
		|| (metrics.singleLosslessPeakDeltaMiB !== undefined && !isFiniteNonNegative(metrics.singleLosslessPeakDeltaMiB))
		|| (metrics.fiveLosslessPeakDeltaMiB !== undefined && !isFiniteNonNegative(metrics.fiveLosslessPeakDeltaMiB))
		|| (metrics.repeatedSingleRotationPeakDeltaMiB !== undefined && !isFiniteNonNegative(metrics.repeatedSingleRotationPeakDeltaMiB))
		|| (metrics.repeatedSingleRotationSettledMiB !== undefined && !isFinitePositive(metrics.repeatedSingleRotationSettledMiB))
	) {
		return {
			ok: false,
			budgetsMiB,
			violations: ['INVALID_MEASUREMENT'],
		};
	}

	const violations = [];

	if (
		metrics.singleLosslessPeakDeltaMiB !== undefined
		&& metrics.singleLosslessPeakDeltaMiB > LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB
	) {
		violations.push('SINGLE_LOSSLESS_BUDGET_EXCEEDED');
	}
	if (
		metrics.fiveLosslessPeakDeltaMiB !== undefined
		&& metrics.fiveLosslessPeakDeltaMiB > LOSSLESS_STRIP_RENDERER_DELTA_BUDGET_MIB
	) {
		violations.push('FIVE_LOSSLESS_BUDGET_EXCEEDED');
	}
	if (
		metrics.singleRotationPeakDeltaMiB > SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| (
			metrics.repeatedSingleRotationPeakDeltaMiB !== undefined
			&& metrics.repeatedSingleRotationPeakDeltaMiB > SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		)
	) {
		violations.push('SINGLE_ROTATION_BUDGET_EXCEEDED');
	}
	if (metrics.fiveRotationPeakDeltaMiB > FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB) {
		violations.push('FIVE_ROTATION_BUDGET_EXCEEDED');
	}
	if (
		metrics.singleRotationSettledMiB > metrics.baselineMiB + SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| metrics.fiveRotationSettledMiB > metrics.baselineMiB + FIVE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		|| (
			metrics.repeatedSingleRotationSettledMiB !== undefined
			&& metrics.repeatedSingleRotationSettledMiB > metrics.baselineMiB + SINGLE_ROTATION_RENDERER_DELTA_BUDGET_MIB
		)
	) {
		violations.push('POST_ROTATION_RECOVERY_EXCEEDED');
	}

	return {
		ok: violations.length === 0,
		budgetsMiB,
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
				`Media memory budget check passed (lossless <= ${result.budgetsMiB.losslessDeltaMiB} MiB, singleRotation <= ${result.budgetsMiB.singleRotationDeltaMiB} MiB, fiveRotation <= ${result.budgetsMiB.fiveRotationDeltaMiB} MiB).\n`,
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
