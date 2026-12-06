import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultAgentBinding, loadRegistrySnapshot, parseStrictJson, validateWorkflow } from './validate-codex-workflow.mjs';

export const EXPECTED_AGENTS = new Map([
	['press_system_architect', { allowWorkspaceWrite: false }],
	['publication_contract_guardian', { allowWorkspaceWrite: false }],
	['agent_runtime_security_engineer', { allowWorkspaceWrite: false }],
	['press_app_implementer', { allowWorkspaceWrite: true }],
	['qa_release_reviewer', { allowWorkspaceWrite: false }],
]);

const ALLOWED_AGENT_TOML_KEYS = new Set([
	'name',
	'description',
	'model',
	'model_reasoning_effort',
	'sandbox_mode',
	'developer_instructions',
]);

const UPSTREAM_GENERIC_NAMES = new Set([
	'multi_agent_systems_architect', 'workflow_architect', 'prompt_engineer',
	'codebase_onboarding_engineer', 'code_reviewer', 'git_workflow_master',
	'minimal_change_engineer', 'developer_tooling_engineer', 'privacy_engineer',
	'ux_architect', 'persona_walkthrough_specialist', 'ui_finish_gate_reviewer',
	'experiment_tracker', 'test_results_analyzer', 'tool_evaluator', 'workflow_optimizer',
	'accessibility_auditor', 'test_automation_engineer', 'security_architect',
	'application_security_engineer', 'ai_generated_code_security_auditor',
	'secrets_credential_hygiene_engineer', 'agentic_identity_trust_architect',
	'model_qa_specialist', 'automation_governance_architect', 'evidence_collector',
	'reality_checker',
]);
export const ANTIGRAVITY_ALLOWED_FRONTMATTER_KEYS = new Set(['name', 'description', 'subagent', 'mainAgent', 'model', 'commandExecutionPolicy', 'tools']);
export const ANTIGRAVITY_ALLOWED_MODELS = new Set(['inherit', 'flash', 'pro']);
export const ANTIGRAVITY_READONLY_TOOLS = new Set(['read_file', 'send_message']);
export const ANTIGRAVITY_IMPLEMENTER_TOOLS = new Set(['read_file', 'edit_file', 'write_file', 'send_message']);
export const ANTIGRAVITY_FORBIDDEN_TOOLS = new Set(['run_command', 'exec_command', 'shell', 'bash', 'powershell', 'pwsh', 'cmd', 'terminal', 'manage_task', 'invoke_subagent', 'define_subagent', 'manage_subagents', 'swarm', 'run_workflow', 'call_mcp_tool', 'list_resources', 'read_resource']);
export const FORBIDDEN_GLOBAL_INSTALL_PATTERNS = [
	'~/.codex/agents', '~\\.codex\\agents', '$HOME/.codex/agents', '%USERPROFILE%\\.codex\\agents',
	'~/.gemini/config/agents', '~\\.gemini\\config\\agents', '$HOME/.gemini/config/agents', '%USERPROFILE%\\.gemini\\config\\agents',
];

const RETIRED_HARNESS_PATHS = [
	'opencode.jsonc',
	'.opencode/oh-my-openagent.jsonc',
	'.omo/rules/agent-governance.md',
];

const scriptPath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(scriptPath), '..');
function sameMembers(actual, expected) {
	return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

export function parseAntigravityFrontmatter(text) {
	const invalid = (error) => ({ ok: false, frontmatter: null, keys: [], body: '', error });
	if (typeof text !== 'string') return invalid('FRONTMATTER_INVALID');
	const lines = text.split(/\r?\n/);
	if (lines[0] !== '---') return invalid('FRONTMATTER_MISSING');
	const closing = lines.indexOf('---', 1);
	if (closing < 2) return invalid('FRONTMATTER_INVALID');
	const body = lines.slice(closing + 1).join('\n').trim();
	if (!body) return invalid('BODY_MISSING');
	const frontmatter = {};
	const keys = [];
	let currentArray = null;
	for (const line of lines.slice(1, closing)) {
		const scalar = line.match(/^([a-zA-Z][a-zA-Z0-9]*):(?: (.*))?$/);
		if (scalar) {
			const [, key, rawValue] = scalar;
			if (Object.hasOwn(frontmatter, key)) return invalid('DUPLICATE_KEY');
			keys.push(key);
			if (key === 'tools' && rawValue === undefined) {
				frontmatter[key] = [];
				currentArray = key;
				continue;
			}
			if (rawValue === undefined || rawValue.length === 0 || rawValue.includes('#')
				|| rawValue.startsWith('[') || rawValue.startsWith('{')) return invalid('FRONTMATTER_INVALID');
			frontmatter[key] = rawValue === 'true' ? true : rawValue === 'false' ? false
				: rawValue.replace(/^(['"])(.*)\1$/, '$2');
			currentArray = null;
			continue;
		}
		const item = line.match(/^ {2}- ([a-z][a-z0-9_]*)$/);
		if (item && currentArray === 'tools') {
			frontmatter.tools.push(item[1]);
			continue;
		}
		return invalid('FRONTMATTER_INVALID');
	}
	return { ok: true, frontmatter, keys, body, error: null };
}

export function validateAntigravityAgent(expectedName, text, allowWorkspaceWrite) {
	const errors = [];
	const parsed = parseAntigravityFrontmatter(text);
	if (!parsed.ok) return [`${expectedName}.md ${parsed.error}.`];
	const { frontmatter, keys } = parsed;
	for (const key of keys) if (!ANTIGRAVITY_ALLOWED_FRONTMATTER_KEYS.has(key)) errors.push(`${expectedName}.md has unsupported key ${key}.`);
	if (frontmatter.name !== expectedName || UPSTREAM_GENERIC_NAMES.has(frontmatter.name)) errors.push(`${expectedName}.md has invalid name.`);
	if (typeof frontmatter.description !== 'string' || !frontmatter.description.trim()
		|| /[\r\n]/.test(frontmatter.description)) errors.push(`${expectedName}.md has invalid description.`);
	if (frontmatter.subagent !== true || frontmatter.mainAgent !== false) errors.push(`${expectedName}.md has invalid agent flags.`);
	if (!ANTIGRAVITY_ALLOWED_MODELS.has(frontmatter.model)) errors.push(`${expectedName}.md has invalid model.`);
	const allowedTools = allowWorkspaceWrite ? ANTIGRAVITY_IMPLEMENTER_TOOLS : ANTIGRAVITY_READONLY_TOOLS;
	if (frontmatter.commandExecutionPolicy !== 'off') errors.push(`${expectedName}.md has invalid commandExecutionPolicy.`);
	if (!Array.isArray(frontmatter.tools) || frontmatter.tools.length !== allowedTools.size
		|| new Set(frontmatter.tools).size !== frontmatter.tools.length
		|| frontmatter.tools.some((tool) => ANTIGRAVITY_FORBIDDEN_TOOLS.has(tool) || !allowedTools.has(tool))) {
		errors.push(`${expectedName}.md has invalid tools.`);
	}
	for (const pattern of FORBIDDEN_GLOBAL_INSTALL_PATTERNS) {
		if (text.includes(pattern)) errors.push(`${expectedName}.md contains a global agent path.`);
	}
	return errors;
}

export async function validateAntigravityDirectory(rootDir = repositoryRoot) {
	const errors = [];
	const texts = new Map();
	const directory = path.join(rootDir, '.agents', 'agents');
	let entries;
	try { entries = await readdir(directory, { withFileTypes: true }); }
	catch (error) { return { errors: [`.agents/agents could not be read: ${error.message}.`], texts }; }
	const expectedFiles = [...EXPECTED_AGENTS.keys()].map((owner) => `${owner}.md`).sort();
	const actualFiles = entries.map((entry) => entry.name).sort();
	if (!sameMembers(actualFiles, expectedFiles)) errors.push(`.agents/agents must contain exactly ${expectedFiles.join(', ')}.`);
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith('.md')) errors.push(`.agents/agents contains invalid entry ${entry.name}.`);
	}
	const names = new Set();
	for (const [owner, policy] of EXPECTED_AGENTS) {
		let text;
		try { text = await readFile(path.join(directory, `${owner}.md`), 'utf8'); }
		catch (error) { errors.push(`${owner}.md could not be read: ${error.message}.`); continue; }
		texts.set(owner, text);
		errors.push(...validateAntigravityAgent(owner, text, policy.allowWorkspaceWrite));
		const name = parseAntigravityFrontmatter(text).frontmatter?.name;
		if (names.has(name)) errors.push(`Duplicate Antigravity agent name ${name}.`);
		names.add(name);
	}
	return { errors, texts };
}

export async function validateAgentInfrastructure(rootDir = repositoryRoot) {
const errors = [];

function repositoryPath(...segments) {
	const candidate = path.resolve(rootDir, ...segments);
	const relative = path.relative(rootDir, candidate);
	if (relative.startsWith('..') || path.isAbsolute(relative)) {
		throw new Error(`Validator path escapes repository: ${candidate}`);
	}
	return candidate;
}

async function readRepositoryText(...segments) {
	return readFile(repositoryPath(...segments), 'utf8');
}

function stringValue(text, key) {
	const match = text.match(new RegExp(`^${key}\\s*=\\s*"([^"\\r\\n]+)"\\s*$`, 'm'));
	return match?.[1] ?? null;
}

function topLevelTomlKeys(text) {
	const stripped = text.replace(/^developer_instructions\s*=\s*"""[\s\S]*?"""\s*$/gm, 'developer_instructions = ""');
	const keys = [];
	for (const line of stripped.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) continue;
		const match = trimmed.match(/^([a-zA-Z0-9_]+)\s*=/);
		if (match) keys.push(match[1]);
	}
	return keys;
}

function extractCanonicalOwnerRegistryIds(routingText) {
	const sectionMatch = routingText.match(/^##\s+Canonical owners\s*$([\s\S]*?)(?=^##\s+|(?![\s\S]))/im);
	if (!sectionMatch) return null;
	const ids = [];
	for (const line of sectionMatch[1].split(/\r?\n/)) {
		const rowMatch = line.match(/^\|\s*`([a-z][a-z0-9_]*)`\s*\|/);
		if (rowMatch) ids.push(rowMatch[1]);
	}
	return ids;
}

let config;
let governance;
let routing;
let agentsInstructions;
let modelUsage;
let adoption;
let workflowContract;
let workflowEvaluations;

try {
	[config, governance, routing, agentsInstructions, modelUsage, adoption, workflowContract, workflowEvaluations] = await Promise.all([
		readRepositoryText('.codex', 'config.toml'),
		readRepositoryText('docs', 'ADAPTIVE_AGENT_GOVERNANCE.md'),
		readRepositoryText('docs', 'AGENT_ROUTING.md'),
		readRepositoryText('AGENTS.md'),
		readRepositoryText('docs', 'CODEX_MODEL_USAGE.md'),
		readRepositoryText('docs', 'AGENCY_AGENTS_ADOPTION.md'),
		readRepositoryText('config', 'codex-workflow-contract.json'),
		readRepositoryText('config', 'codex-workflow-evaluations.json'),
	]);
} catch (error) {
	return { errors: [`Agent infrastructure validation could not read required files: ${error.message}`], expectedNames: [...EXPECTED_AGENTS.keys()].sort(), revision: null };
}

const expectedNames = [...EXPECTED_AGENTS.keys()].sort();
const expectedFiles = expectedNames.map((name) => `${name}.toml`);
const actualFiles = (await readdir(repositoryPath('.codex', 'agents')))
	.filter((entry) => entry.endsWith('.toml'))
	.sort();

if (!sameMembers(actualFiles, expectedFiles)) {
	errors.push(`Expected agent TOMLs ${expectedFiles.join(', ')}; found ${actualFiles.join(', ') || 'none'}.`);
}
if (!/^\[agents\]\s*$/m.test(config)) {
	errors.push('.codex/config.toml is missing the [agents] table.');
}

const roleMatches = [...config.matchAll(/^\[agents\.([a-z][a-z0-9_]*)\]\s*$/gm)];
const registeredNames = roleMatches.map((match) => match[1]).sort();
if (!sameMembers(registeredNames, expectedNames)) {
	errors.push(`Config must register exactly ${expectedNames.join(', ')}; found ${registeredNames.join(', ') || 'none'}.`);
}

for (const [index, match] of roleMatches.entries()) {
	const name = match[1];
	const sectionStart = match.index + match[0].length;
	const nextSection = roleMatches[index + 1]?.index ?? config.length;
	const section = config.slice(sectionStart, nextSection);
	const referencedFile = stringValue(section, 'config_file')?.replaceAll('\\', '/');
	const expectedReference = `agents/${name}.toml`;
	if (referencedFile !== expectedReference) {
		errors.push(`Config role ${name} must reference ${expectedReference}; found ${referencedFile ?? 'no config_file'}.`);
	}
}

const parsedWorkflowContract = parseStrictJson(workflowContract);
const modelRegistry = loadRegistrySnapshot();
const seenAgentNames = new Set();
const governedTexts = [config, governance, routing, agentsInstructions, modelUsage, adoption];
const antigravity = await validateAntigravityDirectory(rootDir);
errors.push(...antigravity.errors);
governedTexts.push(...antigravity.texts.values());

for (const [expectedName, expected] of EXPECTED_AGENTS) {
	let text;
	try {
		text = await readRepositoryText('.codex', 'agents', `${expectedName}.toml`);
	} catch (error) {
		errors.push(`Missing ${expectedName}.toml: ${error.message}`);
		continue;
	}

	governedTexts.push(text);
	for (const key of topLevelTomlKeys(text)) {
		if (!ALLOWED_AGENT_TOML_KEYS.has(key)) {
			errors.push(`${expectedName}.toml contains unsupported Codex schema key ${key}.`);
		}
	}

	const actualName = stringValue(text, 'name');
	const model = stringValue(text, 'model');
	const reasoning = stringValue(text, 'model_reasoning_effort');
	const sandbox = stringValue(text, 'sandbox_mode');

	if (!actualName) {
		errors.push(`${expectedName}.toml has no name.`);
	} else if (seenAgentNames.has(actualName)) {
		errors.push(`Duplicate agent name: ${actualName}.`);
	} else {
		seenAgentNames.add(actualName);
	}
	if (actualName !== expectedName) {
		errors.push(`${expectedName}.toml declares name ${actualName ?? 'missing'}.`);
	}
	if (UPSTREAM_GENERIC_NAMES.has(actualName)) {
		errors.push(`${expectedName}.toml registers upstream generic name ${actualName}.`);
	}
	const binding = defaultAgentBinding(parsedWorkflowContract, modelRegistry, expectedName);
	if (!binding || model !== binding.model) {
		errors.push(`${expectedName}.toml must use model ${binding?.model ?? 'a valid Registry binding'}; found ${model ?? 'missing'}.`);
	}
	if (!binding || reasoning !== binding.reasoning) {
		errors.push(`${expectedName}.toml must use reasoning ${binding?.reasoning ?? 'the Registry effort'}; found ${reasoning ?? 'missing'}.`);
	}
	const allowedSandboxes = expected.allowWorkspaceWrite ? ['read-only', 'workspace-write'] : ['read-only'];
	if (sandbox === null) {
		errors.push(`${expectedName}.toml must explicitly declare sandbox_mode (${allowedSandboxes.join(' | ')}) as non-escalating role metadata.`);
	} else if (!allowedSandboxes.includes(sandbox)) {
		errors.push(`${expectedName}.toml declared sandbox_mode ${sandbox} violates non-escalation ceiling (${allowedSandboxes.join(' | ')}).`);
	}
	if (!/^description\s*=\s*"[^"\r\n]+"\s*$/m.test(text)) {
		errors.push(`${expectedName}.toml has no single-line description.`);
	}
	const peerText = antigravity.texts.get(expectedName);
	const peerDescription = peerText === undefined ? null : parseAntigravityFrontmatter(peerText).frontmatter?.description;
	if (peerText !== undefined && peerDescription !== stringValue(text, 'description')) {
		errors.push(`${expectedName}.md description must match the Codex owner.`);
	}
	if (!/^developer_instructions\s*=\s*"""[\s\S]+"""\s*$/m.test(text)) {
		errors.push(`${expectedName}.toml has no multiline developer_instructions.`);
	}
}

const structuredRegistryIds = extractCanonicalOwnerRegistryIds(routing);
if (!structuredRegistryIds) {
	errors.push('docs/AGENT_ROUTING.md is missing the structured "## Canonical owners" table.');
} else {
	if (new Set(structuredRegistryIds).size !== structuredRegistryIds.length) {
		errors.push('docs/AGENT_ROUTING.md "## Canonical owners" table contains duplicate owner IDs.');
	}
	if (!sameMembers([...structuredRegistryIds].sort(), expectedNames)) {
		errors.push(`docs/AGENT_ROUTING.md "## Canonical owners" must list exactly ${expectedNames.join(', ')}; found ${structuredRegistryIds.join(', ') || 'none'}.`);
	}
}

for (const genericName of UPSTREAM_GENERIC_NAMES) {
	if (new RegExp(`\`${genericName}\``).test(routing)) {
		errors.push(`docs/AGENT_ROUTING.md references upstream generic name ${genericName} as a code identifier.`);
	}
}

if (!/`baukasten-press-ui` remains the primary UI workflow and design authority\./.test(agentsInstructions)) {
	errors.push('AGENTS.md must keep baukasten-press-ui as the primary UI workflow and design authority.');
}

if (/^##\s+Approved supporting UI skills/im.test(agentsInstructions)) {
	errors.push('AGENTS.md must not present unadmitted third-party skills under "Approved supporting UI skills".');
}

for (const pattern of FORBIDDEN_GLOBAL_INSTALL_PATTERNS) {
	if (governedTexts.some((text) => text.includes(pattern))) {
		errors.push(`Governance files must not introduce a user-level Agent installation instruction (${pattern}).`);
	}
}

for (const retiredPath of RETIRED_HARNESS_PATHS) {
	try {
		await lstat(repositoryPath(retiredPath));
		errors.push(`Retired harness artifact must be absent: ${retiredPath}.`);
	} catch (error) {
		if (error?.code !== 'ENOENT') {
			errors.push(`Could not verify absence of retired harness artifact ${retiredPath}: ${error.message}`);
		}
	}
}

try {
	const workflowResult = validateWorkflow(parsedWorkflowContract, parseStrictJson(workflowEvaluations));
	errors.push(...workflowResult.errors.map((error) => `Codex workflow ${error}.`));
} catch {
	errors.push('Codex workflow validation failed.');
}

return { errors, expectedNames, revision: modelRegistry.latest.approvedRevision };
}

export async function main() {
	const { errors, expectedNames, revision } = await validateAgentInfrastructure(repositoryRoot);
	if (errors.length > 0) {
		console.error('Agent infrastructure validation failed:');
		for (const error of errors) console.error(`- ${error}`);
		return 1;
	}
	console.log(`Agent infrastructure valid: ${expectedNames.join(', ')}; Model Registry snapshot ${revision}`);
	return 0;
}
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) process.exitCode = await main();
