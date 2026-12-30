import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { build } from 'esbuild';

const executeFile = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
export const repositoryRoot = path.resolve(path.dirname(scriptPath), '..');
export const outputDirectory = path.join(repositoryRoot, '.npm-cache', 'contract-tests');
export const canonicalTypeScriptTests = Object.freeze([
	'tests/publication-domain-contract.test.ts',
	'tests/publication-state-machine.test.ts',
	'tests/integration-contracts.test.ts',
	'tests/publication-queue.test.ts',
	'tests/processing-orchestrator.test.ts',
	'tests/m1-contracts-and-security.test.ts',
	'tests/m1-content-and-media.test.ts',
	'tests/m1-github-and-index.test.ts',
	'tests/m1-publish-workflow-and-ui.test.ts',
	'tests/m2-deployment-verification.test.ts',
	'tests/m2-history-and-recovery.test.ts',
	'tests/m3-multi-site-profiles.test.ts',
	'tests/m3-batch-publish.test.ts',
	'tests/m3-path-migration.test.ts',
	'tests/m3-batch-wikilinks.test.ts',
	'tests/bap115-pre-publish-safety.test.ts',
]);
export const environmentTest = 'tests/environment-contract.test.mjs';

const safeFailure = (stage) => `Contract tests failed: ${stage}.\n`;
const outputRelativePath = (testPath) => path.join('.npm-cache', 'contract-tests', `${path.basename(testPath, '.ts')}.mjs`);
export const canonicalChildPlan = Object.freeze([
	Object.freeze({ testPath: environmentTest, failureCode: 'ENVIRONMENT_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[0]), failureCode: 'PUBLICATION_DOMAIN_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[1]), failureCode: 'PUBLICATION_STATE_MACHINE_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[2]), failureCode: 'INTEGRATION_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[3]), failureCode: 'PUBLICATION_QUEUE_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[4]), failureCode: 'PROCESSING_ORCHESTRATOR_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[5]), failureCode: 'M1_CONTRACTS_SECURITY_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[6]), failureCode: 'M1_CONTENT_MEDIA_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[7]), failureCode: 'M1_GITHUB_INDEX_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[8]), failureCode: 'M1_WORKFLOW_UI_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[9]), failureCode: 'M2_DEPLOYMENT_VERIFICATION_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[10]), failureCode: 'M2_HISTORY_AND_RECOVERY_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[11]), failureCode: 'M3_MULTI_SITE_PROFILES_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[12]), failureCode: 'M3_BATCH_PUBLISH_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[13]), failureCode: 'M3_PATH_MIGRATION_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[14]), failureCode: 'M3_BATCH_WIKILINKS_TESTS_INVALID' }),
	Object.freeze({ testPath: outputRelativePath(canonicalTypeScriptTests[15]), failureCode: 'BAP115_PRE_PUBLISH_SAFETY_TESTS_INVALID' }),
]);
const childFailures = Object.freeze(Object.fromEntries(
	canonicalChildPlan.map(({ failureCode }) => [failureCode, Object.freeze({ failureCode })]),
));

export function childArguments(testPath) {
	return [
		'--permission',
		`--allow-fs-read=${repositoryRoot}`,
		'--test-isolation=none',
		'--test',
		testPath,
	];
}

async function bundleCanonicalTests() {
	await mkdir(outputDirectory, { recursive: true });
	await build({
		entryPoints: canonicalTypeScriptTests.map((testPath) => path.join(repositoryRoot, testPath)),
		outdir: outputDirectory,
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node24',
		outExtension: { '.js': '.mjs' },
		logLevel: 'silent',
	});
}

export async function executeCanonicalTests({ execute = executeFile } = {}) {
	for (const { testPath, failureCode } of canonicalChildPlan) {
		try {
			await execute(process.execPath, childArguments(testPath), {
				cwd: repositoryRoot,
				env: {},
				shell: false,
			});
		} catch {
			return childFailures[failureCode];
		}
	}
	return null;
}

function failureCodeFor(result) {
	for (const [failureCode, failure] of Object.entries(childFailures)) {
		if (result === failure) return failureCode;
	}
	return null;
}

export async function main(argumentsList = process.argv.slice(2), dependencies = { bundle: bundleCanonicalTests, execute: executeCanonicalTests }) {
	if (argumentsList.length !== 0) {
		process.stderr.write(safeFailure('ARGUMENTS_INVALID'));
		return 1;
	}
	try {
		await dependencies.bundle();
	} catch {
		process.stderr.write(safeFailure('BUNDLE_INVALID'));
		return 1;
	}
	try {
		const result = await dependencies.execute();
		if (result !== null && result !== undefined) {
			process.stderr.write(safeFailure(failureCodeFor(result) ?? 'TESTS_INVALID'));
			return 1;
		}
	} catch {
		process.stderr.write(safeFailure('TESTS_INVALID'));
		return 1;
	}
	process.stdout.write('Contract tests passed.\n');
	return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) process.exitCode = await main();
