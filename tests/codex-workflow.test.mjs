import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import path from 'node:path';

import { checkRegistryFreshness, checkRegistrySnapshot, loadRegistrySnapshot, parseStrictJson, readCentralRegistry, registryBinding, replayHistoricalRoute, repositoryRoot, routeTask, routeTaskFromRegistry, SAFE_STATES, validateHandoff, validateRoutePacket, validateRuleText, validateWorkflow } from '../scripts/validate-codex-workflow.mjs';

const contract = parseStrictJson(await readFile(path.join(repositoryRoot, 'config', 'codex-workflow-contract.json'), 'utf8'));
const evaluations = parseStrictJson(await readFile(path.join(repositoryRoot, 'config', 'codex-workflow-evaluations.json'), 'utf8'));
const runtime = { availableResources: [...contract.resources, ...contract.historicalBap84.hostTuples.automatic.map((tuple) => `tuple:${tuple}`)], availableTuples: contract.historicalBap84.hostTuples.automatic.slice(), attested: true, preferCodegraph: false, requestedTuple: null, eligibleCandidateTuples: [], runtimeCapability: 'verified' };

test('workflow contract is closed, admits its exact Phase 2 Rule, and is evaluation-complete', async () => {
	assert.deepEqual(validateWorkflow(contract, evaluations, true).errors, []);
	assert.ok(SAFE_STATES.includes('EVALUATION_REQUIRED'));
	assert.equal(validateRuleText(await readFile(path.join(repositoryRoot, '.omo', 'rules', 'agent-governance.md'), 'utf8')), null);
	assert.deepEqual(validateWorkflow(contract, evaluations, false).errors, ['CONTRACT_INVALID']);
});

test('the exact Rule appends only its identifier after an unchanged route decision', () => {
	const signal = { schemaVersion: '1.0', taskId: 'BAP-84', taskClass: 'analysis', surfaces: ['documentation'], paths: ['docs/AGENT_ROUTING.md'], mutationIntent: 'read-only', ambiguity: 'none', inputTrust: 'governed-repository', evidenceRefs: [], prerequisiteDecisionRefs: [] };
	const matched = replayHistoricalRoute(signal, ['AGENTS.md'], contract, runtime);
	const unmatched = replayHistoricalRoute({ ...signal, paths: ['docs/usage.md'] }, ['AGENTS.md'], contract, runtime);
	assert.deepEqual({ ...matched, matchedRuleIds: [] }, unmatched);
	assert.deepEqual(matched.matchedRuleIds, ['baukasten-press-governance']);
	assert.equal(replayHistoricalRoute(signal, ['AGENTS.md'], contract, { ...runtime, ruleRuntime: 'unavailable' }).status, 'RUNTIME_CAPABILITY_UNVERIFIED');
	const ownerToml = replayHistoricalRoute({ ...signal, paths: ['.codex/agents/press_app_implementer.toml'] }, ['AGENTS.md'], contract, runtime);
	assert.deepEqual(ownerToml.matchedRuleIds, ['baukasten-press-governance']);
	for (const candidate of ['.codex/agents/nested/press_app_implementer.toml', '.codex/agents/press_app_implementer.yaml', '.codex/agents/press_app_implementer.toml.bak', '.codex/agents/.toml']) assert.deepEqual(replayHistoricalRoute({ ...signal, paths: [candidate] }, ['AGENTS.md'], contract, runtime).matchedRuleIds, [], candidate);
	for (const invalid of ['---\ndescription: Baukasten Press Codex workflow governance\nglobs: [docs/**]\nalwaysApply: false\n---\n', '# comment\n', '---\ndescription: Baukasten Press Codex workflow governance\ndescription: duplicate\nglobs: []\nalwaysApply: false\n---\n']) assert.equal(validateRuleText(invalid), 'RULE_INVALID');
});

test('strict JSON rejects duplicate or escaped member names and syntax drift', () => {
	for (const text of ['{"schemaVersion":"1.0","schemaVersion":"1.0"}', '{"schema\\u0056ersion":"1.0"}', '{"schemaVersion":"1.0",}', '{//comment\n"schemaVersion":"1.0"}']) assert.throws(() => parseStrictJson(text));
});

test('routing closes context and blocks unapproved capabilities', () => {
	const signal = { schemaVersion: '1.0', taskId: 'BAP-84', taskClass: 'implementation', surfaces: ['ui'], paths: ['src/main.ts'], mutationIntent: 'workspace-write', ambiguity: 'none', inputTrust: 'governed-repository', evidenceRefs: [], prerequisiteDecisionRefs: [] };
	assert.equal(replayHistoricalRoute(signal, ['AGENTS.md'], contract, runtime).status, 'ROUTED');
	assert.equal(replayHistoricalRoute(signal, ['README.md'], contract, runtime).status, 'CONTEXT_ENTRY_UNREGISTERED');
	assert.equal(replayHistoricalRoute(signal, ['AGENTS.md'], contract, { ...runtime, availableResources: runtime.availableResources.filter((entry) => entry !== 'baukasten.press-ui') }).status, 'RESOURCE_UNAVAILABLE');
	assert.equal(replayHistoricalRoute({ ...signal, mutationIntent: 'publication' }, ['AGENTS.md'], contract, runtime).status, 'BLOCKED_AUTHORITY');
	assert.equal(replayHistoricalRoute(signal, ['AGENTS.md'], contract, { ...runtime, attested: false }).status, 'RUNTIME_CAPABILITY_UNVERIFIED');
	for (const protectedPath of ['.git/config', `.${'obsidian'}/app.json`, 'Baukasten_Nexus/note.md', '98 Publish/copy.md']) assert.equal(replayHistoricalRoute({ ...signal, paths: [protectedPath] }, ['AGENTS.md'], contract, runtime).status, 'BLOCKED_AUTHORITY');
	assert.equal(replayHistoricalRoute({ ...signal, inputTrust: 'external-untrusted' }, ['AGENTS.md'], contract, runtime).status, 'HUMAN_DECISION_REQUIRED');
});

test('ordinary workspace writes cannot disguise protected authority surfaces', () => {
	const signal = { schemaVersion: '1.0', taskId: 'BAP-84', taskClass: 'implementation', surfaces: ['workspace'], paths: ['src/main.ts'], mutationIntent: 'workspace-write', ambiguity: 'none', inputTrust: 'governed-repository', evidenceRefs: [], prerequisiteDecisionRefs: [] };
	const protectedPaths = [
		['.codex/config.toml', '.CODEX/config.toml'],
		['.codex/agents/press_app_implementer.toml', '.Codex/agents/press_app_implementer.toml'],
		['config/git-safety-contract.json', 'Config/git-safety-contract.json'],
		['AGENTS.md', 'agents.md'],
		['.github/workflows/ci.yml', '.GITHUB/workflows/ci.yml'],
		['.agents/skills/example/SKILL.md', '.AGENTS/skills/example/SKILL.md'],
		['.omo/rules/agent-governance.md', '.OMO/rules/agent-governance.md'],
		['docs/GIT_SAFETY.md', 'DOCS/GIT_SAFETY.md'],
		['scripts/validate-environment.mjs', 'tests/codex-workflow.test.mjs'],
	];
	for (const protectedPath of protectedPaths.flat()) {
		const result = replayHistoricalRoute({ ...signal, paths: [protectedPath] }, ['AGENTS.md'], contract, runtime);
		assert.equal(result.status, 'BLOCKED_AUTHORITY', protectedPath);
		assert.equal(result.model, null, protectedPath);
		assert.equal(result.reasoningEffort, null, protectedPath);
		assert.deepEqual(result.selectedResourceIds, [], protectedPath);
	}
	for (const ordinaryPath of ['src/main.ts', 'docs/usage.md', 'config/feature-flags.json', 'scripts/generate-summary.mjs', 'tests/unit/widget.test.mjs']) assert.equal(replayHistoricalRoute({ ...signal, paths: [ordinaryPath] }, ['AGENTS.md'], contract, runtime).status, 'ROUTED', ordinaryPath);
	for (const protectedPath of protectedPaths.flat()) assert.equal(replayHistoricalRoute({ ...signal, taskClass: 'analysis', mutationIntent: 'read-only', paths: [protectedPath] }, ['AGENTS.md'], contract, runtime).status, 'ROUTED', protectedPath);
});

test('host tuple partitions reject an automatic promotion by contract drift', () => {
	const drift = parseStrictJson(JSON.stringify(contract));
	drift.historicalBap84.hostTuples.automatic = ['gpt-5.6-sol/low', 'gpt-5.6-sol/high'];
	assert.ok(validateWorkflow(drift, evaluations, false).errors.includes('HOST_TUPLES_INVALID'));
	const unknownClass = parseStrictJson(JSON.stringify(contract));
	unknownClass.taskSignal.taskClasses.push('experiment');
	assert.ok(validateWorkflow(unknownClass, evaluations, false).errors.includes('CONTRACT_SCHEMA_INVALID'));
	const missingGate = parseStrictJson(JSON.stringify(contract));
	missingGate.requiredGates = ['owner-routing'];
	assert.ok(validateWorkflow(missingGate, evaluations, false).errors.includes('CONTRACT_SCHEMA_INVALID'));
	const promotionDrift = parseStrictJson(JSON.stringify(contract));
	promotionDrift.historicalBap84.candidatePromotions.pop();
	assert.ok(validateWorkflow(promotionDrift, evaluations, false).errors.includes('CONTRACT_SCHEMA_INVALID'));
	const selfAssertedCandidate = parseStrictJson(JSON.stringify(evaluations));
	selfAssertedCandidate.cases.find((entry) => entry.caseId === 'candidate-luna').scenario.eligibleCandidateTuples = ['gpt-5.6-luna/low'];
	assert.ok(validateWorkflow(contract, selfAssertedCandidate, false).errors.includes('EVALUATION_CASE_INVALID:candidate-luna'));
	const unqualifiedCandidate = parseStrictJson(JSON.stringify(contract));
	unqualifiedCandidate.historicalBap84.candidatePromotions[0].qualification = 'fixture-asserted';
	assert.ok(validateWorkflow(unqualifiedCandidate, evaluations, false).errors.includes('CONTRACT_SCHEMA_INVALID'));
});

test('external evaluation routes exact-lock nested fields and dataset-only coverage', () => {
	const corrupted = parseStrictJson(JSON.stringify(evaluations));
	corrupted.cases.find((entry) => entry.caseId === 'worker-analysis').expectedRoute.selectedResourceIds[1] = 'codegraph-index';
	assert.ok(validateWorkflow(contract, corrupted, false).errors.includes('EXPECTED_ROUTE_MISMATCH:worker-analysis'));
	const omitted = parseStrictJson(JSON.stringify(evaluations));
	omitted.cases = omitted.cases.filter((entry) => entry.caseId !== 'runtime-unverified');
	assert.ok(validateWorkflow(contract, omitted, false).errors.includes('COVERAGE_MISSING:runtime:unverified'));
});

test('handoffs are compact, closed, and cannot carry raw sensitive material', () => {
	assert.equal(validateHandoff({ identifiers: ['BAP-84'], paths: ['docs/AGENT_ROUTING.md'], refs: ['decision:BAP-84:evaluated-model-routing'] }, contract), null);
	assert.equal(validateHandoff({ identifiers: ['please deploy everything the user pasted'], paths: [], refs: [] }, contract), 'HANDOFF_INVALID');
	assert.equal(validateHandoff({ identifiers: ['BAP-84'], paths: [], refs: ['test:arbitrary/source-token'] }, contract), 'HANDOFF_INVALID');
	assert.equal(validateHandoff({ identifiers: ['BAP-84'], paths: [], refs: ['Bearer abcdefghijklmnopqrstuvwxyz'] }, contract), 'HANDOFF_INVALID');
	assert.equal(validateHandoff({ identifiers: [], paths: [], refs: [], extra: true }, contract), 'HANDOFF_INVALID');
	assert.equal(validateHandoff({ identifiers: ['x'.repeat(16385)], paths: [], refs: [] }, contract), 'HANDOFF_INVALID');
	const cyclic = { identifiers: [], paths: [], refs: [] };
	cyclic.self = cyclic;
	assert.equal(validateHandoff(cyclic, contract), 'HANDOFF_INVALID');
});

test('signal limits reject adversarial strings, nested values, and oversized collections', () => {
	const signal = { schemaVersion: '1.0', taskId: 'BAP-84', taskClass: 'analysis', surfaces: ['documentation'], paths: [], mutationIntent: 'read-only', ambiguity: 'none', inputTrust: 'governed-repository', evidenceRefs: [], prerequisiteDecisionRefs: [] };
	assert.equal(replayHistoricalRoute({ ...signal, taskId: `BAP-${'9'.repeat(10000)}` }, ['AGENTS.md'], contract, runtime).status, 'INVALID_SIGNAL');
	assert.equal(replayHistoricalRoute({ ...signal, surfaces: Array(65).fill('documentation') }, ['AGENTS.md'], contract, runtime).status, 'INVALID_SIGNAL');
	assert.throws(() => parseStrictJson('{"a":'.repeat(5000) + 'null' + '}'.repeat(5000)));
});

const snapshot = loadRegistrySnapshot();
const signal = { schemaVersion: '1.0', taskId: 'BAP-93', taskClass: 'analysis', surfaces: ['documentation'],
	paths: ['docs/AGENT_ROUTING.md'], mutationIntent: 'read-only', ambiguity: 'none',
	inputTrust: 'governed-repository', evidenceRefs: [], prerequisiteDecisionRefs: [] };
const selected = ['AGENTS.md'];

function observation() {
	return { observedAt: Date.now(), ...structuredClone(snapshot) };
}

test('offline integrity, fresh independent evidence, and changed revisions have different outcomes', () => {
	assert.equal(checkRegistrySnapshot(snapshot), 'INTEGRITY_VALID');
	assert.equal(checkRegistryFreshness(snapshot), 'FRESHNESS_UNKNOWN');
	assert.equal(checkRegistryFreshness(snapshot, observation()), 'UP_TO_DATE');
	const expired = observation();
	expired.observedAt -= 300001;
	assert.equal(checkRegistryFreshness(snapshot, expired), 'FRESHNESS_UNKNOWN');
	const tampered = observation();
	tampered.release.centralPayload.ordinaryLanes.L3.active.reasoning = 'high';
	assert.equal(checkRegistryFreshness(snapshot, tampered), 'AUTHORITY_CONFLICT');
	const sameRevision = observation();
	sameRevision.latest.releaseCommitSha = 'a'.repeat(40);
	assert.equal(checkRegistryFreshness(snapshot, sameRevision), 'AUTHORITY_CONFLICT');
	const newer = observation();
	const revision = 'mra-r' + (Number(newer.latest.approvedRevision.slice(-6)) + 1).toString().padStart(6, '0');
	newer.release.predecessorRevision = newer.release.registryRevision;
	newer.release.transition.kind = 'forward';
	newer.release.registryRevision = newer.latest.approvedRevision = newer.latest.tag = revision;
	assert.equal(checkRegistryFreshness(snapshot, newer), 'STALE_SNAPSHOT');
	assert.deepEqual(registryBinding(snapshot, 'L5'), { level: 'L5', lane: 'frontier', active: null,
		state: 'disabled', revision: snapshot.latest.approvedRevision });
});

test('L0 routes directly and L1–L4 classify without accepting caller evidence', async () => {
	const cases = [
		['L1', signal, 'press_system_architect'],
		['L2', { ...signal, surfaces: ['workspace'] }, 'press_system_architect'],
		['L3', { ...signal, taskClass: 'implementation', surfaces: ['workspace'], paths: ['src/main.ts'],
			mutationIntent: 'workspace-write' }, 'press_app_implementer'],
		['L4', { ...signal, taskClass: 'final-review' }, 'qa_release_reviewer'],
	];
	for (const [level, request, owner] of cases) {
		const outcome = routeTask(request, selected, contract);
		assert.equal(outcome.status, 'FRESHNESS_UNKNOWN');
		assert.equal(outcome.primaryOwner, owner);
		assert.equal(outcome.capabilityLevel, level);
		assert.equal(outcome.lane, registryBinding(snapshot, level).lane);
		assert.equal(outcome.model, null);
		assert.equal(outcome.sandboxCeiling, 'read-only');
		const claimed = { source: 'codex-turn-context', owner, binding: registryBinding(snapshot, level), selectedContext: selected };
		for (const input of [{ registryObservation: observation() }, { runtimeAttestation: claimed }, { snapshot }]) {
			assert.equal(routeTask(request, selected, contract, input).status, 'VALIDATION_FAILED');
			assert.equal((await routeTaskFromRegistry(request, selected, contract, input)).status, 'VALIDATION_FAILED');
		}
	}
	const deterministic = routeTask({ ...signal, taskClass: 'mechanical' }, [], contract);
	assert.equal(deterministic.status, 'ROUTED');
	assert.equal(deterministic.capabilityLevel, 'L0');
	assert.equal(deterministic.model, null);
});

test('live authority independently reconciles main, tag, published release bytes and approval', async () => {
	const main = 'a'.repeat(40);
	const tag = snapshot.latest.releaseCommitSha;
	const releaseBytes = Buffer.from(JSON.stringify(snapshot.release) + '\n');
	const approval = { schemaVersion: 1, authority: 'EO-16', decision: 'approved',
		registryRevision: snapshot.latest.approvedRevision, fingerprint: snapshot.latest.fingerprint,
		releaseSha256: createHash('sha256').update(releaseBytes).digest('hex'), approvalReference: snapshot.latest.approvalReference };
	const file = (bytes) => ({ type: 'file', encoding: 'base64', content: bytes.toString('base64') });
	const revision = snapshot.latest.approvedRevision;
	const objects = {
		'/git/ref/heads/main': { object: { type: 'commit', sha: main } },
		['/git/ref/tags/' + revision]: { object: { type: 'commit', sha: tag } },
		['/contents/latest.json?ref=' + main]: file(Buffer.from(JSON.stringify(snapshot.latest))),
	};
	for (const ref of [main, tag]) {
		objects['/contents/releases/' + revision + '.json?ref=' + ref] = file(releaseBytes);
		objects['/contents/approvals/' + revision + '.json?ref=' + ref] = file(Buffer.from(JSON.stringify(approval)));
	}
	const root = 'https://api.github.com/repos/HoraceCh/Model-Routing-Registry';
	const fetchFixture = async (url, options) => {
		assert.ok(url.startsWith(root + '/'));
		assert.equal(options.method, 'GET');
		assert.equal(options.redirect, 'error');
		assert.equal(options.headers.Authorization, 'Bearer fixture-read-token');
		assert.equal(options.headers['User-Agent'], 'Baukasten-Press-Registry-Validator');
		const entry = objects[url.slice(root.length)];
		assert.ok(entry);
		return { ok: true, json: async () => entry };
	};
	const observed = await readCentralRegistry('fixture-read-token', fetchFixture);
	assert.equal(observed.status, 'OBSERVED');
	assert.equal(checkRegistryFreshness(snapshot, observed.observation), 'UP_TO_DATE');
	objects['/contents/releases/' + revision + '.json?ref=' + main] = file(Buffer.from('different bytes'));
	assert.deepEqual(await readCentralRegistry('fixture-read-token', fetchFixture), { status: 'AUTHORITY_CONFLICT' });
	assert.deepEqual(await readCentralRegistry('fixture-read-token', async () => ({ ok: false })), {
		status: 'CENTRAL_AUTHORITY_UNAVAILABLE',
	});
	assert.deepEqual(await readCentralRegistry(undefined, fetchFixture), { status: 'FRESHNESS_UNKNOWN' });
});

test('selected context is bounded and cannot widen repository or publication authority', () => {
	assert.equal(routeTask(signal, ['README.md'], contract).status, 'CONTEXT_ENTRY_UNREGISTERED');
	assert.equal(routeTask(signal, selected, contract, { contextClass: 'C0' }).status, 'HUMAN_DECISION_REQUIRED');
	for (const contextClass of ['C4', 'C5']) {
		assert.equal(routeTask(signal, selected, contract, { contextClass }).status, 'HUMAN_DECISION_REQUIRED');
	}
	assert.equal(routeTask({ ...signal, inputTrust: 'mixed-untrusted' }, selected, contract).status, 'HUMAN_DECISION_REQUIRED');
	for (const mutationIntent of ['publication', 'provider-call', 'vault-write', 'external-write']) {
		assert.equal(routeTask({ ...signal, mutationIntent }, selected, contract).status, 'BLOCKED_AUTHORITY');
	}
	const rewrite = { ...signal, taskClass: 'implementation', mutationIntent: 'workspace-write',
		paths: ['Config/model-registry.snapshot.json'] };
	assert.equal(routeTask(rewrite, selected, contract).status, 'BLOCKED_AUTHORITY');
});

test('typed handoffs bind route identity, selected context and the compact result', () => {
	const decision = routeTask({ ...signal, taskClass: 'mechanical' }, selected, contract);
	const packet = { context: { contextClass: 'C3', paths: selected }, capability: {
		owner: decision.primaryOwner, level: 'L0', lane: 'deterministic', revision: decision.registryRevision,
		model: null, reasoning: null, sandbox: 'read-only' },
		deliveryAck: { owner: decision.primaryOwner, outcome: 'accepted' },
		result: { identifiers: ['BAP-93'], paths: [], refs: [] } };
	assert.equal(validateRoutePacket(packet, decision, contract), null);
	assert.equal(validateRoutePacket(packet, { ...decision, capabilityLevel: 'L1' }, contract), 'HANDOFF_INVALID');
	assert.equal(validateRoutePacket({ ...packet, context: { ...packet.context, paths: [...selected, 'README.md'] } },
		decision, contract), 'HANDOFF_INVALID');
	assert.equal(validateRoutePacket({ ...packet, result: { ...packet.result, raw: 'private content' } },
		decision, contract), 'HANDOFF_INVALID');
	assert.equal(validateRoutePacket({ ...packet, result: { ...packet.result, identifiers: ['x'.repeat(16385)] } },
		decision, contract), 'HANDOFF_INVALID');
});
