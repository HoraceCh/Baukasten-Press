import { bundleLicenseBanner } from './notices.mjs';
import { transformSync } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { Script } from 'node:vm';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function verifyCandidate(tag, read = (file) => {
	if (!lstatSync(file).isFile()) throw new Error('Expected a regular file: ' + file);
	return readFileSync(file);
}) {
	const json = (name) => JSON.parse(read(name).toString());
	const manifest = json('manifest.json');
	const pkg = json('package.json');
	const lock = json('package-lock.json');
	const versions = json('versions.json');
	const version = manifest.version;
	if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
		|| [tag, pkg.version, lock.version, lock.packages[''].version].some((v) => v !== version)
		|| versions[version] !== manifest.minAppVersion || manifest.minAppVersion !== '1.11.5'
		|| manifest.id !== 'baukasten-press' || pkg.name !== manifest.id || manifest.name !== 'Baukasten Press'
		|| manifest.isDesktopOnly !== true || manifest.author !== 'Horace Chan') throw new Error('Release identity or version mismatch');
	const js = read('main.js').toString();
	new Script(js);
	const entry = js.match(/default:\(\)=>([\w$]+)\}\);module\.exports=/);
	if (!entry || !js.includes(entry[1] + '=class extends ') || !js.includes('.Plugin{')
		|| !js.includes('onload(){') || !js.includes('onunload(){')
		|| !js.startsWith(bundleLicenseBanner(version, read('LICENSE').toString(), read('THIRD_PARTY_NOTICES.md').toString()))
		|| !js.includes('require("obsidian")') || /\beval\b(?!:)|\.innerHTML\b/.test(js)) throw new Error('Unexpected bundle');
	const css = read('styles.css').toString();
	const parsed = transformSync(css, { loader: 'css', minify: true, logLevel: 'silent' });
	if (parsed.warnings.length || !parsed.code.includes('.baukasten-press{--bp-canvas:') || !css.includes('.baukasten-press') || !css.includes('}') || css.split('{').length !== css.split('}').length) throw new Error('Unexpected CSS');
	return ['main.js', 'manifest.json', 'styles.css'].map((file) => {
		const bytes = read(file);
		if (/sourceMappingURL|(?:github_pat_|gh[pousr]_)[\w-]{20,}|Bearer [\w.-]{20,}|BEGIN [\w ]*PRIVATE KEY|[A-Za-z]:\\+Users\\+|\/(?:home|Users|tmp)\/[^/]+\/|node_modules\/|\.test\.[jt]s\b/i.test(bytes.toString())) throw new Error('Unexpected release content in ' + file);
		return createHash('sha256').update(bytes).digest('hex') + '  ' + file;
	}).join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.stdout.write(verifyCandidate(process.argv[2] ?? JSON.parse(readFileSync('manifest.json', 'utf8')).version) + "\n");
}
