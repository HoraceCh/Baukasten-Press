import { readFileSync, readdirSync } from 'node:fs';

// Obsidian installs only the three plugin files. Keep both license texts in main.js.
export function bundleLicenseBanner(version, license, notices) {
	if ([license, notices].some((text) => !text.trim() || text.includes('*/'))) {
		throw new Error('Missing or unsafe license text for bundle banner');
	}
	return `/*\nBaukasten Press ${version} | Apache-2.0\n${license}\n${notices.replaceAll('\r\n', '\n')}\n*/\n`;
}

export function thirdPartyNotices({ inputs }) {
	const roots = new Set();
	for (const input of Object.keys(inputs)) {
		const root = input.match(/^(.+?\/)?node_modules\/(?:@[^/]+\/)?[^/]+/);
		if (root) roots.add(root[0]);
	}
	const groups = new Map();
	for (const root of [...roots].sort()) {
		const { name, version } = JSON.parse(readFileSync(root + '/package.json', 'utf8'));
		const file = readdirSync(root).find((entry) => /^license(\.md|\.txt)?$/i.test(entry));
		// format ships its copyright and MIT declaration in the source header.
		const license = name === 'format' && version === '0.2.2'
			? readFileSync('node_modules/fault/license', 'utf8').replace(/^Copyright.*$/m, 'Copyright 2010 - 2013 Sami Samhuri <sami@samhuri.net>')
			: readFileSync(root + '/' + file, 'utf8');
		const text = license.replaceAll('\r\n', '\n').trim().replace(/[ \t]+$/gm, '');
		if (!groups.has(text)) groups.set(text, []);
		groups.get(text).push(name + '@' + version);
	}
	return '# Third-party notices\n\n' + [...groups].map(([license, names]) =>
		names.map((name) => '- ' + name).join('\n') + '\n\n' + license).join('\n\n') + '\n';
}
