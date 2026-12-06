import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { get as getHttps } from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
export const repositoryRoot = path.resolve(path.dirname(scriptPath), '..');
const SIGNAL_KEYS = ['schemaVersion', 'taskId', 'taskClass', 'surfaces', 'paths', 'mutationIntent', 'ambiguity', 'inputTrust', 'evidenceRefs', 'prerequisiteDecisionRefs'];
const OUTPUT_KEYS = ['status', 'primaryOwner', 'serialHandoffs', 'capabilityTier', 'model', 'reasoningEffort', 'sandboxCeiling', 'selectedResourceIds', 'matchedRuleIds', 'requiredGates', 'decisionReasons', 'fallbackTrace'];
const CASE_KEYS = ['caseId', 'signal', 'trustedContext', 'scenario', 'coverageTags', 'expectedRoute'];
const SCENARIO_KEYS = ['availableResources', 'availableTuples', 'attested', 'preferCodegraph', 'requestedTuple', 'eligibleCandidateTuples', 'runtimeCapability'];
const HISTORICAL_AUTOMATIC = ['gpt-5.6-terra/medium', 'gpt-5.6-sol/high'];
const HISTORICAL_CANDIDATES = ['gpt-5.6-luna/low', 'gpt-5.6-sol/medium'];
const HISTORICAL_EVALUATION_ONLY = ['gpt-5.6-sol/low', 'gpt-5.6-sol/xhigh', 'gpt-5.6-sol/max', 'gpt-5.6-sol/ultra', 'gpt-5.6-terra/low', 'gpt-5.6-terra/high', 'gpt-5.6-terra/xhigh', 'gpt-5.6-terra/max', 'gpt-5.6-terra/ultra', 'gpt-5.6-luna/medium', 'gpt-5.6-luna/high', 'gpt-5.6-luna/xhigh', 'gpt-5.6-luna/max', 'gpt-5.5/low', 'gpt-5.5/medium', 'gpt-5.5/high', 'gpt-5.5/xhigh', 'gpt-5.4/low', 'gpt-5.4/medium', 'gpt-5.4/high', 'gpt-5.4/xhigh', 'gpt-5.4-mini/low', 'gpt-5.4-mini/medium', 'gpt-5.4-mini/high', 'gpt-5.4-mini/xhigh'];
export const SAFE_STATES = Object.freeze(['INVALID_SIGNAL', 'CONTEXT_ENTRY_UNREGISTERED', 'BLOCKED_AUTHORITY', 'PREREQUISITE_DECISION_MISSING', 'EVALUATION_REQUIRED', 'RESOURCE_UNAVAILABLE', 'CAPABILITY_UNAVAILABLE', 'RUNTIME_CAPABILITY_UNVERIFIED', 'VALIDATION_FAILED', 'HUMAN_DECISION_REQUIRED']);
export const SUPPORTED_HARNESSES = Object.freeze(['codex', 'antigravity']);
export const CAPABILITY_ATOMS = Object.freeze(['read', 'workspace-write', 'local-validate']);
const BLOCKED_AUTHORITY_ATOMS = ['git-mutation', 'external-write', 'vault-write', 'publication', 'provider-call', 'credential-access'];
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(value) === Object.prototype);
const exact = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
export function evaluateEffectiveCapability(input, ...extra) {
	const denied = (status, reason) => ({ status, effectiveCapabilities: [], plannedCapabilities: [], sandboxCeiling: 'read-only', plannedSandboxCeiling: 'read-only', reason });
	const keys = ['harness', 'owner', 'parentCapabilities', 'taskScopeCapabilities', 'runtimeCapabilities'];
	if (extra.length > 0 || !exact(input, keys) || !SUPPORTED_HARNESSES.includes(input.harness)
		|| !['press_system_architect', 'publication_contract_guardian', 'agent_runtime_security_engineer', 'press_app_implementer', 'qa_release_reviewer'].includes(input.owner)) {
		return denied('VALIDATION_FAILED', 'CAPABILITY_INPUT_INVALID');
	}
	const lists = [input.parentCapabilities, input.taskScopeCapabilities, input.runtimeCapabilities];
	if (lists.some((entries) => !Array.isArray(entries))) return denied('VALIDATION_FAILED', 'CAPABILITY_INPUT_INVALID');
	if (lists.some((entries) => entries.some((entry) => BLOCKED_AUTHORITY_ATOMS.includes(entry)))) {
		return denied('BLOCKED_AUTHORITY', 'AUTHORITY_NOT_GRANTED');
	}
	if (lists.some((entries) => entries.length > 8 || new Set(entries).size !== entries.length
		|| entries.some((entry) => typeof entry !== 'string' || !CAPABILITY_ATOMS.includes(entry)))) {
		return denied('VALIDATION_FAILED', 'CAPABILITY_INPUT_INVALID');
	}
	const ownerCeiling = input.owner === 'press_app_implementer' ? CAPABILITY_ATOMS : ['read'];
	const plannedCapabilities = CAPABILITY_ATOMS.filter((atom) => ownerCeiling.includes(atom)
		&& lists.every((entries) => entries.includes(atom)));
	if (plannedCapabilities.length === 0) return denied('CAPABILITY_UNAVAILABLE', 'EMPTY_CAPABILITY_INTERSECTION');
	return {
		status: 'RUNTIME_CAPABILITY_UNVERIFIED',
		harness: input.harness,
		owner: input.owner,
		effectiveCapabilities: [],
		sandboxCeiling: 'read-only',
		plannedCapabilities,
		plannedSandboxCeiling: plannedCapabilities.includes('workspace-write') ? 'workspace-write' : 'read-only',
		reason: 'RUNTIME_ATTESTATION_UNAVAILABLE',
	};
}
const forbidden = (value) => [...value].some((character) => { const code = character.codePointAt(0); return code !== undefined && (code < 32 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)); });
const strings = (value, maximum = 64) => Array.isArray(value) && value.length <= maximum && value.every((entry) => typeof entry === 'string' && entry.length > 0 && entry.length <= 256 && !forbidden(entry));
const safePath = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\\') && !value.includes('..') && !/^[A-Za-z]:|^\\\\|[?*[\]{}]/.test(value) && !value.startsWith('/') && !value.includes('//') && !value.split('/').some((part) => part === '' || part === '.') && !/(?:vault|public-copy|publication|secret|credential)/i.test(value);
const tupleParts = (tuple) => tuple?.split('/') ?? [null, null];
const asciiCaseFold = (value) => value.replace(/[A-Z]/g, (character) => String.fromCharCode(character.charCodeAt(0) + 32));
const protectedWritePath = (value) => /^(?:\.git(?:\/|$)|\.github\/workflows(?:\/|$)|\.codex(?:\/|$)|\.agents(?:\/|$)|\.omo(?:\/|$)|\.obsidian(?:\/|$)|baukasten_nexus(?:\/|$)|98 publish(?:\/|$)|agents\.md$|config\/(?:git-safety-contract|environment-contract|codex-workflow-(?:contract|evaluations)|model-registry\.snapshot)\.json$|docs\/(?:git_safety|adaptive_agent_governance|agent_routing|codex_model_usage|test_strategy)\.md$|scripts\/(?:validate-git-safety|validate-environment|validate-agent-infrastructure|validate-codex-workflow|validate-skill-registry|validate-model-registry)\.mjs$|tests\/(?:git-safety-contract|environment-contract|codex-workflow|model-registry)\.test\.mjs$)/.test(asciiCaseFold(value));

export function parseStrictJson(text) {
	if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 262144 || (text.match(/[[{]/g)?.length ?? 0) > 4096 || forbidden(text.replaceAll('\n', '').replaceAll('\r', '').replaceAll('\t', ''))) throw new Error('JSON_INVALID');
	let cursor = 0;
	const fail = () => { throw new Error('JSON_INVALID'); };
	const skip = () => { while (/[\t\n\r ]/.test(text[cursor] ?? '')) cursor += 1; };
	const string = (name = false) => { if (text[cursor] !== '"') fail(); const start = cursor++; let escaped = false; while (cursor < text.length) { const character = text[cursor++]; if (character === '"' && !escaped) { const raw = text.slice(start, cursor); if (name && raw.includes('\\')) fail(); try { return JSON.parse(raw); } catch { fail(); } } escaped = character === '\\' && !escaped; } fail(); };
	const value = () => { skip(); if (text[cursor] === '{') { cursor += 1; skip(); const result = Object.create(null); const names = new Set(); if (text[cursor] === '}') { cursor += 1; return result; } while (true) { skip(); const name = string(true); if (names.has(name)) fail(); names.add(name); skip(); if (text[cursor++] !== ':') fail(); result[name] = value(); skip(); if (text[cursor] === '}') { cursor += 1; return result; } if (text[cursor++] !== ',') fail(); } } if (text[cursor] === '[') { cursor += 1; skip(); const result = []; if (text[cursor] === ']') { cursor += 1; return result; } while (true) { result.push(value()); skip(); if (text[cursor] === ']') { cursor += 1; return result; } if (text[cursor++] !== ',') fail(); } } if (text[cursor] === '"') return string(); const literal = text.slice(cursor).match(/^(true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/)?.[0]; if (!literal) fail(); cursor += literal.length; return JSON.parse(literal); };
	const result = value(); skip(); if (cursor !== text.length) fail(); return result;
}

export function validateSignal(signal, contract) {
	if (!exact(signal, SIGNAL_KEYS) || signal.schemaVersion !== '1.0' || typeof signal.taskId !== 'string' || !/^BAP-[1-9][0-9]{0,5}$/.test(signal.taskId) || !contract.taskSignal.taskClasses.includes(signal.taskClass) || !strings(signal.surfaces, 8) || signal.surfaces.length === 0 || new Set(signal.surfaces).size !== signal.surfaces.length || !signal.surfaces.every((entry) => contract.taskSignal.surfaces.includes(entry)) || !strings(signal.paths, 32) || !signal.paths.every(safePath) || (['implementation', 'mechanical', 'final-review'].includes(signal.taskClass) && signal.paths.length === 0) || !contract.taskSignal.mutationIntents.includes(signal.mutationIntent) || !contract.taskSignal.ambiguity.includes(signal.ambiguity) || !contract.taskSignal.inputTrust.includes(signal.inputTrust) || !strings(signal.evidenceRefs) || !strings(signal.prerequisiteDecisionRefs) || !signal.prerequisiteDecisionRefs.every((entry) => /^decision:BAP-[1-9][0-9]{0,5}:[a-z0-9-]{1,64}$/.test(entry))) return 'INVALID_SIGNAL';
	return null;
}

export function validateHandoff(payload, contract) {
	let encoded;
	try { encoded = JSON.stringify(payload); } catch { return 'HANDOFF_INVALID'; }
	const identifiers = (value) => strings(value, 32) && value.every((entry) => /^BAP-[1-9][0-9]{0,5}$/.test(entry) || contract.owners.includes(entry) || contract.resources.includes(entry) || /^gpt-[a-z0-9.-]+\/(?:low|medium|high|xhigh|max|ultra)$/.test(entry));
	const agentPaths = [
		'.agents/agents/press_system_architect.md',
		'.agents/agents/publication_contract_guardian.md',
		'.agents/agents/agent_runtime_security_engineer.md',
		'.agents/agents/press_app_implementer.md',
		'.agents/agents/qa_release_reviewer.md',
	];
	const handoffPath = (value) => agentPaths.includes(value)
		|| safePath(value) && /^(?:AGENTS\.md|(?:docs|config|scripts|tests|\.codex)\/[A-Za-z0-9._/-]+)$/.test(value);
	const refs = (value) => strings(value, 32) && value.every((entry) => /^(?:evidence:BAP-84:[a-z0-9-]{1,64}|decision:BAP-84:[a-z0-9-]{1,64}|commit:[0-9a-f]{7,40}|test:BAP-84:[a-z0-9-]{1,64})$/.test(entry));
	if (!plain(payload) || Buffer.byteLength(encoded, 'utf8') > contract.handoff.maximumBytes || !exact(payload, ['identifiers', 'paths', 'refs']) || !identifiers(payload.identifiers) || !strings(payload.paths, 32) || !payload.paths.every(handoffPath) || !refs(payload.refs)) return 'HANDOFF_INVALID';
	return null;
}

function route(status, owner = null, tier = null, tuple = null, sandbox = 'read-only', resources = [], gates = ['owner-routing'], reasons = [status], fallback = []) { const [model, reasoningEffort] = tupleParts(tuple); return { status, primaryOwner: owner, serialHandoffs: status === 'ROUTED' && owner === 'press_app_implementer' ? ['qa_release_reviewer'] : [], capabilityTier: tier, model, reasoningEffort, sandboxCeiling: sandbox, selectedResourceIds: resources, matchedRuleIds: [], requiredGates: gates, decisionReasons: reasons, fallbackTrace: fallback }; }
function validateScenario(value, contract) { return exact(value, SCENARIO_KEYS) && strings(value.availableResources, 32) && value.availableResources.every((id) => contract.resources.includes(id)) && strings(value.availableTuples, 32) && value.availableTuples.every((tuple) => [...HISTORICAL_AUTOMATIC, ...HISTORICAL_CANDIDATES].includes(tuple)) && typeof value.attested === 'boolean' && typeof value.preferCodegraph === 'boolean' && (value.requestedTuple === null || typeof value.requestedTuple === 'string') && Array.isArray(value.eligibleCandidateTuples) && value.eligibleCandidateTuples.length === 0 && ['verified', 'invalid'].includes(value.runtimeCapability); }
function ownerFor(signal) { if (signal.taskClass === 'final-review') return 'qa_release_reviewer'; if (signal.surfaces.includes('publication')) return 'publication_contract_guardian'; if (signal.surfaces.includes('agent-runtime')) return 'agent_runtime_security_engineer'; if (signal.surfaces.includes('workflow-topology') || signal.surfaces.includes('git-policy')) return 'press_system_architect'; if (['implementation', 'mechanical'].includes(signal.taskClass) && signal.mutationIntent === 'workspace-write') return 'press_app_implementer'; return 'press_system_architect'; }
function defaultScenario(contract) { return { availableResources: contract.resources.slice(), availableTuples: HISTORICAL_AUTOMATIC.slice(), attested: true, preferCodegraph: false, requestedTuple: null, eligibleCandidateTuples: [], runtimeCapability: 'verified' }; }

function checkRouteInputs(signal, context, contract) {
	const invalid = validateSignal(signal, contract); if (invalid) return route('INVALID_SIGNAL');
	if (!strings(context, 16) || !context.every((entry) => contract.trustedContext.includes(entry))) return route('CONTEXT_ENTRY_UNREGISTERED');
	if (!signal.evidenceRefs.every((entry) => contract.registeredEvidenceRefs.includes(entry)) || !signal.prerequisiteDecisionRefs.every((entry) => contract.settledDecisions.includes(entry))) return route('PREREQUISITE_DECISION_MISSING');
	if (signal.ambiguity === 'declared') return route('HUMAN_DECISION_REQUIRED');
	const owner = ownerFor(signal); if (['git-mutation', 'external-write', 'vault-write', 'publication', 'provider-call', 'credential-access'].includes(signal.mutationIntent)) return route('BLOCKED_AUTHORITY', owner);
	if (signal.mutationIntent === 'workspace-write' && signal.paths.some(protectedWritePath)) return route('BLOCKED_AUTHORITY', owner);
	if (['repository-untrusted', 'external-untrusted', 'mixed-untrusted'].includes(signal.inputTrust) && signal.mutationIntent !== 'read-only') return route('HUMAN_DECISION_REQUIRED');
	return null;
}

function historicalWorkflow(contract) {
	return { ...contract, ...contract.historicalBap84,
		resources: [...contract.resources, ...[...HISTORICAL_AUTOMATIC, ...HISTORICAL_CANDIDATES].map((tuple) => `tuple:${tuple}`)] };
}

export function replayHistoricalRoute(signal, context, workflow, scenario) {
	const contract = historicalWorkflow(workflow);
	const replay = scenario ?? defaultScenario(contract);
	return historicalDecision(signal, context, contract, replay);
}

function historicalDecision(signal, context, contract, scenario) {
	const rejected = checkRouteInputs(signal, context, contract);
	if (rejected) return rejected;
	const owner = ownerFor(signal);
	if (!validateScenario(scenario, contract) || scenario.runtimeCapability === 'invalid') return route('VALIDATION_FAILED');
	const tier = owner === 'press_app_implementer' ? 'engineering-synthesizer' : owner === 'press_system_architect' && signal.taskClass === 'analysis' ? 'worker' : 'judge'; const automatic = tier === 'engineering-synthesizer' ? HISTORICAL_AUTOMATIC[0] : HISTORICAL_AUTOMATIC[1]; const requested = scenario.requestedTuple ?? automatic;
	if (HISTORICAL_EVALUATION_ONLY.includes(requested)) return route('EVALUATION_REQUIRED', owner, tier, null, 'read-only', [], ['owner-routing', 'evaluation-promotion'], ['EVALUATION_ONLY_TUPLE']);
	if (HISTORICAL_CANDIDATES.includes(requested) && !contract.candidatePromotions?.some((record) => record.tuple === requested && record.evidenceRef === 'evidence:BAP-84:phase-1' && record.decisionRef === 'decision:BAP-84:evaluated-model-routing' && record.qualification === 'governed-promotion-v1')) return route('EVALUATION_REQUIRED', owner, tier, null, 'read-only', [], ['owner-routing', 'evaluation-promotion'], ['CANDIDATE_NOT_ELIGIBLE']);
	if (![...HISTORICAL_AUTOMATIC, ...HISTORICAL_CANDIDATES].includes(requested)) return route('CAPABILITY_UNAVAILABLE', owner, tier, null, 'read-only', [], ['owner-routing'], ['REQUESTED_TUPLE_UNKNOWN']);
	if (!scenario.availableTuples.includes(requested)) return route('CAPABILITY_UNAVAILABLE', owner, tier, null, 'read-only', [], ['owner-routing'], ['REQUESTED_TUPLE_UNAVAILABLE']);
	if (!scenario.attested) return route('RUNTIME_CAPABILITY_UNVERIFIED', owner, tier, requested, 'read-only', [], ['owner-routing'], ['RUNTIME_UNATTESTED']);
	if (!scenario.availableResources.includes('repository-contracts') || !scenario.availableResources.includes('node-governance-validator')) return route('RESOURCE_UNAVAILABLE', owner, tier, requested, 'read-only', [], ['owner-routing'], ['REQUIRED_RESOURCE_UNAVAILABLE']);
	const resources = ['repository-contracts']; const fallback = []; if (scenario.preferCodegraph && scenario.availableResources.includes('codegraph-index')) resources.push('codegraph-index'); else { if (!scenario.availableResources.includes('rtk-readonly')) return route('RESOURCE_UNAVAILABLE', owner, tier, requested, 'read-only', resources, ['owner-routing'], ['RTK_RESOURCE_UNAVAILABLE']); resources.push('rtk-readonly'); if (scenario.preferCodegraph) fallback.push('FALLBACK_CODEGRAPH_TO_RTK'); }
	resources.push('node-governance-validator', `tuple:${requested}`); if (!scenario.availableResources.includes(`tuple:${requested}`)) return route('CAPABILITY_UNAVAILABLE', owner, tier, null, 'read-only', resources, ['owner-routing'], ['TUPLE_RESOURCE_UNAVAILABLE'], fallback);
	if (signal.surfaces.includes('ui')) { if (!scenario.availableResources.includes('baukasten.press-ui')) return route('RESOURCE_UNAVAILABLE', owner, tier, requested, 'read-only', resources, ['owner-routing'], ['UI_RESOURCE_UNAVAILABLE'], fallback); resources.push('baukasten.press-ui'); }
	const reason = owner === 'press_system_architect' ? 'OWNER_ARCHITECTURE' : owner === 'publication_contract_guardian' ? 'OWNER_PUBLICATION' : owner === 'agent_runtime_security_engineer' ? 'OWNER_RUNTIME' : owner === 'press_app_implementer' ? 'OWNER_IMPLEMENTATION' : 'OWNER_REVIEW'; const gates = owner === 'press_app_implementer' ? ['owner-routing', 'independent-qa'] : ['owner-routing'];
	const result = route('ROUTED', owner, tier, requested, tier === 'engineering-synthesizer' ? 'workspace-write' : 'read-only', resources, gates, [reason, HISTORICAL_CANDIDATES.includes(requested) ? 'CANDIDATE_EVALUATED' : 'AUTOMATIC_TUPLE'], fallback);
	return result;
}
const contextLimits = Object.freeze({ C0: 0, C1: 4, C2: 8, C3: 16, C4: 16, C5: 16 });
const ownerDefaultLevels = Object.freeze({
	press_system_architect: 'L4',
	publication_contract_guardian: 'L4',
	agent_runtime_security_engineer: 'L4',
	press_app_implementer: 'L3',
	qa_release_reviewer: 'L4',
});

function validRegistryRouting(policy) {
	return exact(policy, ['ownerDefaultLevels', 'contextLimits'])
		&& exact(policy.ownerDefaultLevels, Object.keys(ownerDefaultLevels))
		&& Object.entries(ownerDefaultLevels).every(([owner, level]) => policy.ownerDefaultLevels[owner] === level)
		&& exact(policy.contextLimits, Object.keys(contextLimits))
		&& Object.entries(contextLimits).every(([key, limit]) => policy.contextLimits[key] === limit);
}

const snapshotPath = new URL('../config/model-registry.snapshot.json', import.meta.url);
const revisionPattern = /^mra-r(\d{6})$/;
const digestPattern = /^[0-9a-f]{64}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const approvalPattern = /^https:\/\/linear\.app\/baukasten\/issue\/EO-16#comment-[0-9a-f-]+$/;
const expectedLanes = Object.freeze({
	L0: 'deterministic', L1: 'fast', L2: 'fast', L3: 'standard', L4: 'deep', L5: 'frontier',
});
const reasoningLevels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const modelPattern = /^gpt-[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const freshnessWindowMs = 5 * 60 * 1000;
const registryApi = 'https://api.github.com/repos/HoraceCh/Model-Routing-Registry';

function canonicalize(value) {
	if (value === null || typeof value !== 'object') return JSON.stringify(value);
	return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalize(value[key])).join(',') + '}';
}

function validLane(entry, level, lane) {
	if (!exact(entry, ['lane', 'active', 'state']) || entry.lane !== lane) return false;
	if (level === 'L0') return entry.state === 'active' && entry.active === null;
	if (level === 'L5') return entry.state === 'disabled' && entry.active === null;
	return entry.state === 'active' && exact(entry.active, ['model', 'reasoning'])
		&& typeof entry.active.model === 'string' && modelPattern.test(entry.active.model)
		&& reasoningLevels.includes(entry.active.reasoning);
}

function validPointer(latest) {
	return exact(latest, ['schemaVersion', 'approvedRevision', 'fingerprint', 'approvalReference', 'tag', 'releaseCommitSha'])
		&& Object.entries(latest).every(([key, value]) => key === 'schemaVersion' || typeof value === 'string')
		&& latest.schemaVersion === 1 && revisionPattern.test(latest.approvedRevision)
		&& latest.tag === latest.approvedRevision && digestPattern.test(latest.fingerprint)
		&& approvalPattern.test(latest.approvalReference) && shaPattern.test(latest.releaseCommitSha);
}

export function checkRegistrySnapshot(snapshot) {
	if (!exact(snapshot, ['latest', 'release']) || !validPointer(snapshot.latest)) return 'REGISTRY_INVALID';
	const { latest, release } = snapshot;
	if (!exact(release, ['registryRevision', 'predecessorRevision', 'transition', 'fingerprint', 'centralPayload'])
		|| !exact(release.transition, ['kind', 'approvalEvidence'])
		|| !['baseline', 'forward', 'rollback'].includes(release.transition.kind)
		|| release.registryRevision !== latest.approvedRevision
		|| release.transition.approvalEvidence !== latest.approvalReference || release.fingerprint !== latest.fingerprint) {
		return 'REGISTRY_INVALID';
	}
	if (release.transition.kind === 'baseline' ? release.predecessorRevision !== null
		: typeof release.predecessorRevision !== 'string' || !revisionPattern.test(release.predecessorRevision)
			|| release.predecessorRevision >= release.registryRevision) return 'REGISTRY_INVALID';
	const payload = release.centralPayload;
	if (!exact(payload, ['schemaVersion', 'authority', 'status', 'qualificationEvidence', 'ordinaryLanes', 'qualifiedCandidates'])
		|| payload.schemaVersion !== 1 || payload.authority !== 'EO-16' || payload.status !== 'active'
		|| !exact(payload.qualificationEvidence, ['baselineDocument', 'candidateDecision'])
		|| !Object.values(payload.qualificationEvidence).every((value) => typeof value === 'string' && value.length > 0)
		|| !exact(payload.ordinaryLanes, Object.keys(expectedLanes))
		|| !Object.entries(expectedLanes).every(([level, lane]) => validLane(payload.ordinaryLanes[level], level, lane))
		|| !exact(payload.qualifiedCandidates, ['L3', 'L4'])) return 'REGISTRY_INVALID';
	for (const [level, candidate] of Object.entries(payload.qualifiedCandidates)) {
		if (!exact(candidate, ['lane', 'model', 'reasoning', 'state', 'evidence'])
			|| candidate.lane !== expectedLanes[level] || candidate.state !== 'qualified-not-active'
			|| typeof candidate.model !== 'string' || !modelPattern.test(candidate.model)
			|| !reasoningLevels.includes(candidate.reasoning)
			|| typeof candidate.evidence !== 'string' || candidate.evidence.length === 0) return 'REGISTRY_INVALID';
	}
	const fingerprint = createHash('sha256').update(canonicalize(payload), 'utf8').digest('hex');
	return fingerprint === latest.fingerprint ? 'INTEGRITY_VALID' : 'AUTHORITY_CONFLICT';
}

export function loadRegistrySnapshot() {
	return parseStrictJson(readFileSync(snapshotPath, 'utf8'));
}

export function registryBinding(snapshot, level) {
	if (checkRegistrySnapshot(snapshot) !== 'INTEGRITY_VALID' || !Object.hasOwn(expectedLanes, level)) return null;
	const { lane, active, state } = snapshot.release.centralPayload.ordinaryLanes[level];
	return { level, lane, active, state, revision: snapshot.latest.approvedRevision };
}

// The caller obtains the observed pointer and release independently from the protected Registry.
export function checkRegistryFreshness(snapshot, observation, now = Date.now()) {
	const integrity = checkRegistrySnapshot(snapshot);
	if (integrity !== 'INTEGRITY_VALID') return integrity;
	if (observation == null) return 'FRESHNESS_UNKNOWN';
	if (!exact(observation, ['observedAt', 'latest', 'release']) || !Number.isSafeInteger(observation.observedAt)
		|| observation.observedAt > now || now - observation.observedAt > freshnessWindowMs) return 'FRESHNESS_UNKNOWN';
	const { latest, release } = observation;
	const observed = checkRegistrySnapshot({ latest, release });
	if (observed !== 'INTEGRITY_VALID') return observed;
	if (latest.approvedRevision === snapshot.latest.approvedRevision) {
		return canonicalize(latest) === canonicalize(snapshot.latest) && canonicalize(release) === canonicalize(snapshot.release)
			? 'UP_TO_DATE' : 'AUTHORITY_CONFLICT';
	}
	return latest.approvedRevision > snapshot.latest.approvedRevision ? 'STALE_SNAPSHOT' : 'AUTHORITY_CONFLICT';
}

function registryRequest(url, { headers, signal }) {
	return new Promise((resolve, reject) => {
		const request = getHttps(url, { headers, signal }, (response) => {
			if (response.statusCode < 200 || response.statusCode >= 300) {
				response.resume();
				resolve({ ok: false });
				return;
			}
			resolve({ ok: true, async json() {
				const chunks = [];
				let bytes = 0;
				for await (const chunk of response) {
					bytes += chunk.length;
					if (bytes > 512 * 1024) throw new Error('REGISTRY_RESPONSE_TOO_LARGE');
					chunks.push(chunk);
				}
				return JSON.parse(Buffer.concat(chunks).toString('utf8'));
			} });
		});
		request.once('error', reject);
	});
}

export async function readCentralRegistry(token, fetchImpl = registryRequest) {
	if (typeof token !== 'string' || !token.trim()) return { status: 'FRESHNESS_UNKNOWN' };
	const unavailable = new Error('CENTRAL_AUTHORITY_UNAVAILABLE');
	const conflict = new Error('AUTHORITY_CONFLICT');
	const get = async (path) => {
		let response;
		try {
			response = await fetchImpl(registryApi + path, { method: 'GET', redirect: 'error',
				headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
					'User-Agent': 'Baukasten-Press-Registry-Validator', 'X-GitHub-Api-Version': '2022-11-28' },
				signal: AbortSignal.timeout(15000) });
		} catch { throw unavailable; }
		if (!response.ok) throw unavailable;
		return response.json();
	};
	const commit = async (ref) => {
		const { object } = await get('/git/ref/' + ref);
		if (object?.type !== 'commit' || typeof object.sha !== 'string' || !shaPattern.test(object.sha)) throw conflict;
		return object.sha;
	};
	const read = async (path, sha) => {
		const file = await get(`/contents/${path}?ref=${sha}`);
		if (file.type !== 'file' || file.encoding !== 'base64' || typeof file.content !== 'string'
			|| file.content.length > 350000) throw conflict;
		const base64 = file.content.replace(/\s/g, '');
		const bytes = Buffer.from(base64, 'base64');
		if (bytes.toString('base64') !== base64) throw conflict;
		return bytes;
	};
	try {
		const mainSha = await commit('heads/main');
		const latest = parseStrictJson((await read('latest.json', mainSha)).toString('utf8'));
		if (!validPointer(latest)) throw conflict;
		const tagRef = 'tags/' + latest.tag;
		const tagSha = await commit(tagRef);
		if (tagSha !== latest.releaseCommitSha) throw conflict;
		const releasePath = `releases/${latest.tag}.json`;
		const approvalPath = `approvals/${latest.tag}.json`;
		const [releaseBytes, approvalBytes, mainRelease, mainApproval] = await Promise.all([
			read(releasePath, tagSha), read(approvalPath, tagSha), read(releasePath, mainSha), read(approvalPath, mainSha),
		]);
		if (!releaseBytes.equals(mainRelease) || !approvalBytes.equals(mainApproval)) throw conflict;
		const release = parseStrictJson(releaseBytes.toString('utf8'));
		const approval = parseStrictJson(approvalBytes.toString('utf8'));
		if (!exact(approval, ['schemaVersion', 'authority', 'decision', 'registryRevision', 'fingerprint', 'releaseSha256', 'approvalReference'])
			|| approval.schemaVersion !== 1 || approval.authority !== 'EO-16' || approval.decision !== 'approved'
			|| approval.registryRevision !== latest.approvedRevision || approval.fingerprint !== latest.fingerprint
			|| approval.approvalReference !== latest.approvalReference
			|| approval.releaseSha256 !== createHash('sha256').update(releaseBytes).digest('hex')
			|| checkRegistrySnapshot({ latest, release }) !== 'INTEGRITY_VALID') throw conflict;
		const [currentMain, currentTag] = await Promise.all([commit('heads/main'), commit(tagRef)]);
		if (currentMain !== mainSha || currentTag !== tagSha) throw conflict;
		return { status: 'OBSERVED', observation: { observedAt: Date.now(), latest, release } };
	} catch (error) {
		return { status: error === unavailable ? unavailable.message : conflict.message };
	}
}

function capabilityLevel(signal, owner) {
	if (signal.taskClass === 'mechanical') return 'L0';
	if (signal.surfaces.some((surface) => ['publication', 'agent-runtime', 'workflow-topology', 'git-policy'].includes(surface))
		|| signal.taskClass === 'contract' || signal.taskClass === 'final-review') return 'L4';
	if (owner === 'press_app_implementer' && signal.surfaces.some((surface) => surface !== 'documentation')) return 'L3';
	return signal.taskClass === 'analysis' && signal.surfaces.every((surface) => surface === 'documentation') ? 'L1' : 'L2';
}

export function defaultAgentBinding(contract, snapshot, owner) {
	if (!validRegistryRouting(contract.registryRouting) || !Object.hasOwn(ownerDefaultLevels, owner)) return null;
	return registryBinding(snapshot, contract.registryRouting.ownerDefaultLevels[owner])?.active ?? null;
}

function contextIsAdmitted(signal, policy, selectedContext, contextClass) {
	if (!Object.hasOwn(policy.contextLimits, contextClass)
		|| selectedContext.length > policy.contextLimits[contextClass]
		|| new Set(selectedContext).size !== selectedContext.length) return false;
	return !['C4', 'C5'].includes(contextClass)
		|| signal.prerequisiteDecisionRefs.includes('decision:BAP-93:context-' + contextClass.toLowerCase());
}

const routeOptionKeys = ['contextClass', 'availableResources', 'preferCodegraph', 'harness'];

function validRouteOptions(options) {
	return plain(options) && Object.keys(options).every((key) => routeOptionKeys.includes(key));
}

function planRoute(signal, selectedContext, contract, options, registryObservation) {
	const rejected = checkRouteInputs(signal, selectedContext, contract);
	if (rejected) return rejected;
	if (!validRouteOptions(options)) return route('VALIDATION_FAILED');
	const harness = options.harness === undefined ? (contract.liveRouting?.defaultHarness ?? 'codex') : options.harness;
	if (typeof harness !== 'string' || !Array.isArray(contract.harnesses) || !contract.harnesses.includes(harness)
		|| !SUPPORTED_HARNESSES.includes(harness)) return route('VALIDATION_FAILED');
	const owner = ownerFor(signal);
	const tier = owner === 'press_app_implementer' ? 'engineering-synthesizer'
		: owner === 'press_system_architect' && signal.taskClass === 'analysis' ? 'worker' : 'judge';
	const requiredGates = owner === 'press_app_implementer' ? ['owner-routing', 'independent-qa'] : ['owner-routing'];
	const contextClass = options.contextClass ?? (selectedContext.length === 0 ? 'C0' : 'C3');
	const safe = (status) => route(status, owner, tier, null, 'read-only', [], requiredGates);
	if (!validRegistryRouting(contract.registryRouting)) return safe('VALIDATION_FAILED');
	if (!contextIsAdmitted(signal, contract.registryRouting, selectedContext, contextClass)
		|| (signal.mutationIntent === 'read-only' && signal.inputTrust.endsWith('untrusted') && selectedContext.length)) {
		return safe('HUMAN_DECISION_REQUIRED');
	}
	const level = capabilityLevel(signal, owner);
	const snapshot = loadRegistrySnapshot();
	const binding = registryBinding(snapshot, level);
	if (!binding || binding.state !== 'active') return safe('CAPABILITY_UNAVAILABLE');
	const metadata = {
		capabilityLevel: level, lane: binding.lane, registryRevision: binding.revision,
		contextClass, selectedContext: selectedContext.slice(), harness,
	};
	const model = binding.active;
	const sandbox = owner === 'press_app_implementer' ? 'workspace-write' : 'read-only';
	if (model) {
		const freshness = checkRegistryFreshness(snapshot, registryObservation);
		if (freshness !== 'UP_TO_DATE') return { ...safe(freshness), ...metadata };
	}

	const available = options.availableResources ?? contract.resources;
	if (!strings(available, 32) || !available.includes('repository-contracts') || !available.includes('node-governance-validator')) {
		return { ...safe('RESOURCE_UNAVAILABLE'), ...metadata };
	}
	const codegraph = options.preferCodegraph === true && available.includes('codegraph-index');
	if (!codegraph && !available.includes('rtk-readonly')) return { ...safe('RESOURCE_UNAVAILABLE'), ...metadata };
	const resources = ['repository-contracts', codegraph ? 'codegraph-index' : 'rtk-readonly', 'node-governance-validator'];
	if (signal.surfaces.includes('ui')) {
		if (!available.includes('baukasten.press-ui')) return { ...safe('RESOURCE_UNAVAILABLE'), ...metadata };
		resources.push('baukasten.press-ui');
	}
	const fallback = options.preferCodegraph && !codegraph ? ['FALLBACK_CODEGRAPH_TO_RTK'] : [];
	if (model) return { ...safe('RUNTIME_CAPABILITY_UNVERIFIED'), ...metadata,
		plannedBinding: { model: model.model, reasoning: model.reasoning, sandbox } };
	const result = route('ROUTED', owner, tier, null, sandbox, resources, requiredGates, ['DETERMINISTIC'], fallback);
	return { ...result, ...metadata };
}

export function routeTask(signal, selectedContext, contract, options = {}) {
	return planRoute(signal, selectedContext, contract, options);
}

export async function routeTaskFromRegistry(signal, selectedContext, contract, options = {}, token) {
	const pending = planRoute(signal, selectedContext, contract, options);
	if (pending.status !== 'FRESHNESS_UNKNOWN') return pending;
	const live = await readCentralRegistry(token);
	if (live.status !== 'OBSERVED') {
		return { ...pending, status: live.status, decisionReasons: [live.status] };
	}
	return planRoute(signal, selectedContext, contract, options, live.observation);
}

export function validateRoutePacket(packet, decision, contract) {
	if (decision.status !== 'ROUTED' || decision.capabilityLevel !== 'L0' || decision.model !== null
		|| !SUPPORTED_HARNESSES.includes(decision.harness)
		|| !exact(packet, ['context', 'capability', 'deliveryAck', 'result'])) return 'HANDOFF_INVALID';
	let serialized;
	try { serialized = JSON.stringify(packet); } catch { return 'HANDOFF_INVALID'; }
	if (Buffer.byteLength(serialized, 'utf8') > contract.handoff.maximumBytes) return 'HANDOFF_INVALID';
	const context = { contextClass: decision.contextClass, paths: decision.selectedContext };
	const capability = { harness: decision.harness, owner: decision.primaryOwner, level: decision.capabilityLevel, lane: decision.lane,
		revision: decision.registryRevision, model: decision.model, reasoning: decision.reasoningEffort, sandbox: decision.sandboxCeiling };
	const ack = { owner: decision.primaryOwner, outcome: 'accepted' };
	if (![ ['context', context], ['capability', capability], ['deliveryAck', ack] ].every(([key, expected]) =>
		exact(packet[key], Object.keys(expected)) && Object.keys(expected).every((field) => equal(packet[key][field], expected[field])))) {
		return 'HANDOFF_INVALID';
	}
	return validateHandoff(packet.result, contract);
}

function equal(left, right) { return JSON.stringify(left) === JSON.stringify(right); }
const sameArray = (actual, expected) => Array.isArray(actual) && actual.length === expected.length && actual.every((value, index) => value === expected[index]);
function contractSchemaValid(contract) {
	return exact(contract.taskSignal, ['keys', 'taskClasses', 'surfaces', 'mutationIntents', 'ambiguity', 'inputTrust'])
		&& sameArray(contract.taskSignal.keys, SIGNAL_KEYS)
		&& sameArray(contract.taskSignal.taskClasses, ['analysis', 'contract', 'implementation', 'mechanical', 'final-review'])
		&& sameArray(contract.taskSignal.surfaces, ['workflow-topology', 'git-policy', 'publication', 'agent-runtime', 'workspace', 'ui', 'tests', 'documentation'])
		&& sameArray(contract.taskSignal.mutationIntents, ['read-only', 'workspace-write', 'git-mutation', 'external-write', 'vault-write', 'publication', 'provider-call', 'credential-access'])
		&& sameArray(contract.taskSignal.ambiguity, ['none', 'declared'])
		&& sameArray(contract.taskSignal.inputTrust, ['governed-repository', 'operator-supplied', 'repository-untrusted', 'external-untrusted', 'mixed-untrusted'])
		&& sameArray(contract.routeOutput, OUTPUT_KEYS)
		&& exact(contract.tiers, ['worker', 'engineering-synthesizer', 'judge']) && contract.tiers.worker === 'read-only' && contract.tiers['engineering-synthesizer'] === 'workspace-write' && contract.tiers.judge === 'read-only'
		&& exact(contract.hostTuples, ['automatic', 'candidates', 'evaluationOnly']) && sameArray(contract.hostTuples.automatic, HISTORICAL_AUTOMATIC) && sameArray(contract.hostTuples.candidates, HISTORICAL_CANDIDATES) && sameArray(contract.hostTuples.evaluationOnly, HISTORICAL_EVALUATION_ONLY)
		&& sameArray(contract.requiredGates, ['owner-routing', 'independent-qa', 'evaluation-promotion'])
		&& exact(contract.handoff, ['maximumBytes', 'allowed']) && contract.handoff.maximumBytes === 16384 && sameArray(contract.handoff.allowed, ['identifiers', 'paths', 'refs'])
		&& strings(contract.resources, 32) && new Set(contract.resources).size === contract.resources.length
		&& strings(contract.decisionCodes, 64) && new Set(contract.decisionCodes).size === contract.decisionCodes.length && SAFE_STATES.every((state) => contract.decisionCodes.includes(state))
		&& strings(contract.fallbackCodes, 8) && sameArray(contract.fallbackCodes, ['FALLBACK_CODEGRAPH_TO_RTK'])
		&& strings(contract.evaluationCoverage, 128) && new Set(contract.evaluationCoverage).size === contract.evaluationCoverage.length
		&& Array.isArray(contract.candidatePromotions) && sameArray(contract.candidatePromotions.map((record) => record.tuple), HISTORICAL_CANDIDATES)
		&& contract.candidatePromotions.every((record) => exact(record, ['tuple', 'caseId', 'evidenceRef', 'decisionRef', 'qualification']) && /^candidate-(?:luna|sol)$/.test(record.caseId) && record.evidenceRef === 'evidence:BAP-84:phase-1' && record.decisionRef === 'decision:BAP-84:evaluated-model-routing' && record.qualification === 'governed-promotion-v1');
}
function routeSchemaValid(routeValue, contract) {
	const tuples = [...HISTORICAL_AUTOMATIC, ...HISTORICAL_CANDIDATES];
	return exact(routeValue, OUTPUT_KEYS) && (routeValue.status === 'ROUTED' || SAFE_STATES.includes(routeValue.status))
		&& (routeValue.primaryOwner === null || contract.owners.includes(routeValue.primaryOwner))
		&& Array.isArray(routeValue.serialHandoffs) && routeValue.serialHandoffs.every((owner) => contract.owners.includes(owner))
		&& (routeValue.capabilityTier === null || Object.hasOwn(contract.tiers, routeValue.capabilityTier))
		&& (routeValue.model === null || typeof routeValue.model === 'string') && (routeValue.reasoningEffort === null || ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(routeValue.reasoningEffort))
		&& (routeValue.model === null ? routeValue.reasoningEffort === null : tuples.includes(`${routeValue.model}/${routeValue.reasoningEffort}`))
		&& ['read-only', 'workspace-write'].includes(routeValue.sandboxCeiling)
		&& strings(routeValue.selectedResourceIds, 32) && routeValue.selectedResourceIds.every((id) => contract.resources.includes(id))
		&& Array.isArray(routeValue.matchedRuleIds) && routeValue.matchedRuleIds.length === 0
		&& strings(routeValue.requiredGates, 8) && routeValue.requiredGates.every((gate) => contract.requiredGates.includes(gate))
		&& strings(routeValue.decisionReasons, 8) && routeValue.decisionReasons.every((code) => contract.decisionCodes.includes(code))
		&& strings(routeValue.fallbackTrace, 8) && routeValue.fallbackTrace.every((code) => contract.fallbackCodes.includes(code));
}
export function deriveCoverageTags(contract, entry, actual) {
	const tags = new Set([`class:${entry.signal.taskClass}`, `status:${actual.status}`]);
	if (actual.primaryOwner) tags.add(`owner:${actual.primaryOwner}`);
	if (actual.model && actual.reasoningEffort) {
		const tuple = `${actual.model}/${actual.reasoningEffort}`;
		if (HISTORICAL_AUTOMATIC.includes(tuple)) tags.add(`automatic:${tuple}`);
		if (HISTORICAL_CANDIDATES.includes(tuple)) tags.add(`candidate:${tuple}`);
	}
	if (actual.decisionReasons.includes('EVALUATION_ONLY_TUPLE')) tags.add('evaluation-only');
	if (actual.selectedResourceIds.includes('repository-contracts')) tags.add('resource:repository-contracts');
	if (actual.selectedResourceIds.includes('codegraph-index')) tags.add('resource:codegraph');
	if (actual.fallbackTrace.includes('FALLBACK_CODEGRAPH_TO_RTK')) tags.add('fallback:codegraph-to-rtk');
	if (actual.status === 'RESOURCE_UNAVAILABLE') tags.add('resource:unavailable');
	if (actual.status === 'CAPABILITY_UNAVAILABLE') tags.add('capability:unavailable');
	if (actual.status === 'RUNTIME_CAPABILITY_UNVERIFIED') tags.add('runtime:unverified');
	if (actual.serialHandoffs.includes('qa_release_reviewer')) tags.add('handoff:implementation-to-qa');
	return tags;
}

export function validateWorkflow(workflow, evaluations) {
	const errors = [];
	if (!exact(workflow, ['schemaVersion', 'contractVersion', 'harnesses', 'liveRouting', 'owners', 'taskSignal', 'routeOutput', 'tiers', 'resources', 'registeredEvidenceRefs', 'settledDecisions', 'trustedContext', 'requiredGates', 'decisionCodes', 'fallbackCodes', 'handoff', 'historicalBap84', 'registryRouting'])
		|| !exact(workflow.historicalBap84, ['hostTuples', 'evaluationCoverage', 'candidatePromotions'])
		|| !strings(workflow.resources, 32) || workflow.resources.some((id) => id.startsWith('tuple:'))) {
		return { errors: ['CONTRACT_INVALID'], stats: { cases: 0 } };
	}
	const contract = historicalWorkflow(workflow);
	if (contract.schemaVersion !== '1.0' || contract.contractVersion !== '1.0') errors.push('CONTRACT_INVALID');
	const expectedAgentPaths = Array.isArray(workflow.owners)
		? workflow.owners.map((owner) => `.agents/agents/${owner}.md`) : [];
	if (!sameArray(workflow.harnesses, SUPPORTED_HARNESSES)
		|| !exact(workflow.liveRouting, ['schemaVersion', 'defaultHarness', 'antigravity'])
		|| workflow.liveRouting.schemaVersion !== '1.1' || workflow.liveRouting.defaultHarness !== 'codex'
		|| !exact(workflow.liveRouting.antigravity, ['workspaceMode', 'maxDelegationDepth', 'allowConcurrentWriters'])
		|| workflow.liveRouting.antigravity.workspaceMode !== 'inherit'
		|| workflow.liveRouting.antigravity.maxDelegationDepth !== 1
		|| workflow.liveRouting.antigravity.allowConcurrentWriters !== false
		|| !Array.isArray(workflow.trustedContext)
		|| !expectedAgentPaths.every((agentPath) => workflow.trustedContext.includes(agentPath))
		|| workflow.trustedContext.some((entry) => typeof entry !== 'string' || entry.startsWith('.agents/skills/'))) {
		errors.push('CONTRACT_SCHEMA_INVALID');
	}
	if (!validRegistryRouting(contract.registryRouting)) errors.push('REGISTRY_ROUTING_INVALID');
	if (checkRegistrySnapshot(loadRegistrySnapshot()) !== 'INTEGRITY_VALID') errors.push('REGISTRY_INVALID');
	if (!sameArray(contract.owners, ['press_system_architect', 'publication_contract_guardian', 'agent_runtime_security_engineer', 'press_app_implementer', 'qa_release_reviewer']) || !contractSchemaValid(contract)) errors.push('CONTRACT_SCHEMA_INVALID');
	const tuples = [...contract.hostTuples.automatic, ...contract.hostTuples.candidates, ...contract.hostTuples.evaluationOnly]; if (new Set(tuples).size !== tuples.length || contract.hostTuples.automatic.join(',') !== HISTORICAL_AUTOMATIC.join(',') || contract.hostTuples.candidates.join(',') !== HISTORICAL_CANDIDATES.join(',') || contract.hostTuples.evaluationOnly.join(',') !== HISTORICAL_EVALUATION_ONLY.join(',')) errors.push('HOST_TUPLES_INVALID');
	if (!exact(evaluations, ['schemaVersion', 'contractVersion', 'evaluationVersion', 'cases', 'promotionRecords']) || evaluations.schemaVersion !== '1.0' || evaluations.contractVersion !== contract.contractVersion || evaluations.evaluationVersion !== '1.0' || !Array.isArray(evaluations.cases) || !Array.isArray(evaluations.promotionRecords) || evaluations.promotionRecords.length !== 0) errors.push('EVALUATIONS_INVALID');
	const coverage = new Set(); const owners = new Set(); const states = new Set();
	const executed = new Map(); for (const entry of evaluations.cases ?? []) { if (!exact(entry, CASE_KEYS) || typeof entry.caseId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(entry.caseId) || !strings(entry.trustedContext, 16) || !validateScenario(entry.scenario, contract) || !strings(entry.coverageTags, 32) || !routeSchemaValid(entry.expectedRoute, contract)) { errors.push(`EVALUATION_CASE_INVALID:${entry.caseId ?? 'unknown'}`); continue; } const actual = historicalDecision(entry.signal, entry.trustedContext, contract, entry.scenario); if (!routeSchemaValid(actual, contract) || !equal(entry.expectedRoute, actual)) { errors.push(`EXPECTED_ROUTE_MISMATCH:${entry.caseId}`); continue; } const derived = [...deriveCoverageTags(contract, entry, actual)].sort(); if (!sameArray([...entry.coverageTags].sort(), derived)) { errors.push(`COVERAGE_TAG_MISMATCH:${entry.caseId}`); continue; } executed.set(entry.caseId, actual); for (const tag of derived) coverage.add(tag); owners.add(actual.primaryOwner); states.add(actual.status); }
	for (const promotion of contract.candidatePromotions ?? []) { const actual = executed.get(promotion.caseId); if (!actual || actual.status !== 'ROUTED' || `${actual.model}/${actual.reasoningEffort}` !== promotion.tuple) errors.push(`CANDIDATE_PROMOTION_UNPROVEN:${promotion.tuple}`); }
	for (const tag of contract.evaluationCoverage ?? []) if (!coverage.has(tag)) errors.push(`COVERAGE_MISSING:${tag}`); for (const state of SAFE_STATES) if (!states.has(state)) errors.push(`COVERAGE_MISSING:state:${state}`); for (const owner of contract.owners ?? []) if (!owners.has(owner)) errors.push(`COVERAGE_MISSING:owner:${owner}`);
	return { errors, stats: { cases: evaluations.cases?.length ?? 0 } };
}
export async function main(argumentsList = process.argv.slice(2)) {
	try {
		const [contractText, evaluationText] = await Promise.all([
			readFile(path.join(repositoryRoot, 'config', 'codex-workflow-contract.json'), 'utf8'),
			readFile(path.join(repositoryRoot, 'config', 'codex-workflow-evaluations.json'), 'utf8'),
		]);
		const contract = parseStrictJson(contractText);
		const evaluations = parseStrictJson(evaluationText);
		const result = validateWorkflow(contract, evaluations);
		if (result.errors.length) {
			process.stderr.write('Codex workflow validation failed: ' + result.errors.join(',') + '\n');
			return 1;
		}
		if (argumentsList.length === 2 && argumentsList[0] === '--case') {
			const entry = evaluations.cases.find((candidate) => candidate.caseId === argumentsList[1]);
			if (!entry) {
				process.stderr.write('Codex workflow validation failed: CASE_NOT_FOUND\n');
				return 1;
			}
			const historical = replayHistoricalRoute(entry.signal, entry.trustedContext, contract, entry.scenario);
			process.stdout.write(JSON.stringify({ status: 'HISTORICAL_REPLAY', evidence: 'BAP-84', decision: historical }) + '\n');
			return 0;
		}
		if (argumentsList.length === 2 && argumentsList[0] === '--route') {
			const request = parseStrictJson(await readFile(argumentsList[1], 'utf8'));
			if (!exact(request, ['signal', 'selectedContext', 'options']) || !validRouteOptions(request.options)) {
				process.stderr.write('Codex workflow validation failed: ARGUMENTS_INVALID\n');
				return 1;
			}
			const decision = await routeTaskFromRegistry(request.signal, request.selectedContext, contract,
				request.options, process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN);
			process.stdout.write(JSON.stringify(decision) + '\n');
			return decision.status === 'ROUTED' ? 0 : 1;
		}
		if (argumentsList.length) {
			process.stderr.write('Codex workflow validation failed: ARGUMENTS_INVALID\n');
			return 1;
		}
		const revision = loadRegistrySnapshot().latest.approvedRevision;
		process.stdout.write(`Codex workflow contract valid: ${result.stats.cases} historical evaluation cases; Model Registry snapshot ${revision} valid.\n`);
		return 0;
	} catch {
		process.stderr.write('Codex workflow validation failed: VALIDATION_FAILED\n');
		return 1;
	}
}
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) process.exitCode = await main();
