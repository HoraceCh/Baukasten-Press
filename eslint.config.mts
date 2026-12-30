import obsidianmd from 'eslint-plugin-obsidianmd';
import globals from 'globals';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
	globalIgnores([
		'node_modules',
		'.npm-cache/',
		'esbuild.config.mjs',
		'version-bump.mjs',
		'versions.json',
		'main.js',
		'package.json',
		'package-lock.json',
		'tsconfig.json',
	]),
	{
		languageOptions: {
			globals: {
				...globals.browser,
				createEl: 'readonly',
			},
			parserOptions: {
				projectService: {
				allowDefaultProject: ['eslint.config.mts', 'manifest.json', 'scripts/validate-agent-infrastructure.mjs', 'scripts/validate-codex-workflow.mjs', 'scripts/validate-environment.mjs', 'scripts/validate-skill-registry.mjs', 'scripts/run-contract-tests.mjs', 'tests/codex-workflow.test.mjs', 'tests/environment-contract.test.mjs', 'tests/run-contract-tests.test.mjs'],
				maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 10,
				},
				tsconfigRootDir: import.meta.dirname,
				extraFileExtensions: ['.json'],
			},
		},
	},
	...obsidianmd.configs.recommended,
	{
		files: ['scripts/validate-agent-infrastructure.mjs', 'scripts/validate-codex-workflow.mjs', 'scripts/validate-environment.mjs', 'scripts/validate-skill-registry.mjs', 'scripts/validate-git-safety.mjs', 'scripts/run-contract-tests.mjs', 'tests/codex-workflow.test.mjs', 'tests/environment-contract.test.mjs', 'tests/git-safety-contract.test.mjs', 'tests/run-contract-tests.test.mjs'],
		languageOptions: {
			globals: globals.node,
		},
		rules: {
			'obsidianmd/no-nodejs-modules': 'off',
		},
	},
	{
		files: ['scripts/validate-agent-infrastructure.mjs'],
		rules: {
			'no-console': 'off',
			'obsidianmd/rule-custom-message': 'off',
		},
	},
	{
		files: ['scripts/release.mjs', 'scripts/notices.mjs', 'tests/release.test.mjs', 'scripts/validate-git-safety.mjs', 'scripts/r3-snapshot-hash.mjs', 'scripts/verify-media-memory-budget.mjs', 'tests/git-safety-contract.test.mjs', 'tests/r3-snapshot-hash.test.mjs', 'tests/verify-media-memory-budget.test.mjs'],
		extends: [tseslint.configs.disableTypeChecked],
		languageOptions: {
			globals: globals.node,
			parserOptions: {
				projectService: false,
			},
		},
		rules: {
			'obsidianmd/no-nodejs-modules': 'off',
		},
	},
	{
		files: ['tests/publication-domain-contract.test.ts', 'tests/publication-state-machine.test.ts', 'tests/integration-contracts.test.ts', 'tests/publication-queue.test.ts', 'tests/processing-orchestrator.test.ts', 'tests/m1-contracts-and-security.test.ts', 'tests/m1-content-and-media.test.ts', 'tests/m1-github-and-index.test.ts', 'tests/m1-publish-workflow-and-ui.test.ts', 'tests/m2-deployment-verification.test.ts', 'tests/m2-history-and-recovery.test.ts', 'tests/m3-multi-site-profiles.test.ts', 'tests/m3-batch-publish.test.ts', 'tests/m3-path-migration.test.ts', 'tests/m3-batch-wikilinks.test.ts', 'tests/bap115-pre-publish-safety.test.ts'],
		extends: [tseslint.configs.disableTypeChecked],
		languageOptions: {
			globals: globals.node,
			parserOptions: {
				projectService: false,
			},
		},
		rules: {
			'obsidianmd/no-nodejs-modules': 'off',
			'obsidianmd/hardcoded-config-path': 'off',
			'obsidianmd/no-plugin-as-component': 'off',
			'obsidianmd/no-view-references-in-plugin': 'off',
			'obsidianmd/no-unsupported-api': 'off',
			'obsidianmd/prefer-create-el': 'off',
			'obsidianmd/prefer-file-manager-trash-file': 'off',
			'obsidianmd/prefer-instanceof': 'off',
			'obsidianmd/prefer-window-timers': 'off',
			'import/no-extraneous-dependencies': 'off',
		},
	},
);
