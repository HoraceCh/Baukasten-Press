import esbuild from 'esbuild';
import { readFileSync } from 'node:fs';
import { bundleLicenseBanner, thirdPartyNotices } from './scripts/notices.mjs';
import process from 'process';
import { builtinModules } from 'node:module';

const banner = bundleLicenseBanner(
	JSON.parse(readFileSync('manifest.json', 'utf8')).version,
	readFileSync('LICENSE', 'utf8'),
	readFileSync('THIRD_PARTY_NOTICES.md', 'utf8'),
);

const production = process.argv[2] === 'production';
const context = await esbuild.context({
	banner: {
		js: banner,
	},
	entryPoints: ['src/main.ts'],
	bundle: true,
	metafile: production,
	// Use the package's static entity table instead of the browser DOM decoder.
	alias: { 'decode-named-character-reference': './node_modules/decode-named-character-reference/index.js' },
	plugins: [{
		name: 'format-global',
		setup(build) {
			build.onLoad({ filter: /[\\/]format[\\/]format\.js$/ }, ({ path }) => ({
				contents: readFileSync(path, 'utf8').replace("(1,eval)('this')", 'globalThis'),
			}));
		},
	}],
	external: [
		'obsidian',
		'electron',
		'@codemirror/autocomplete',
		'@codemirror/collab',
		'@codemirror/commands',
		'@codemirror/language',
		'@codemirror/lint',
		'@codemirror/search',
		'@codemirror/state',
		'@codemirror/view',
		'@lezer/common',
		'@lezer/highlight',
		'@lezer/lr',
		...builtinModules,
	],
	format: 'cjs',
	target: 'es2021',
	logLevel: 'info',
	sourcemap: production ? false : 'inline',
	treeShaking: true,
	outfile: 'main.js',
	minify: production,
});

if (production) {
	const { metafile } = await context.rebuild();
	await context.dispose();
	if (thirdPartyNotices(metafile) !== readFileSync('THIRD_PARTY_NOTICES.md', 'utf8').replaceAll('\r\n', '\n')) {
		throw new Error('Bundled licenses changed. Review THIRD_PARTY_NOTICES.md.');
	}
	process.exit(0);
}

await context.watch();
