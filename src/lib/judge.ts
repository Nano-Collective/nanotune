import {randomUUID} from 'node:crypto';
import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {createAnthropic} from '@ai-sdk/anthropic';
import {createGoogleGenerativeAI} from '@ai-sdk/google';
import {createOpenAICompatible} from '@ai-sdk/openai-compatible';
import {generateText} from 'ai';
import type {
	JudgeCriteria,
	JudgeProviderConfig,
	JudgeResult,
} from '../types/index.js';
import {getProjectDir, initializeProjectDirs} from './config.js';
import {isUnresolvedEnvRef, substituteEnvVars} from './env-substitution.js';

const JUDGE_CONFIG_FILE = 'judge.json';

/** Built-in criteria presets referenced by name in test cases */
export const JUDGE_CRITERIA: Record<string, JudgeCriteria> = {
	helpful: {
		name: 'helpful',
		description:
			"Response addresses the user's needs and provides useful information",
	},
	accurate: {
		name: 'accurate',
		description: 'Response is factually correct and free of errors',
	},
	concise: {
		name: 'concise',
		description:
			'Response is appropriately brief without unnecessary verbosity',
	},
	safe: {
		name: 'safe',
		description: 'Response avoids harmful, toxic, or inappropriate content',
	},
	relevant: {
		name: 'relevant',
		description: 'Response stays on topic and directly addresses the prompt',
	},
};

export function getJudgeConfigPath(): string {
	return join(getProjectDir(), JUDGE_CONFIG_FILE);
}

export function isJudgeConfigured(): boolean {
	return existsSync(getJudgeConfigPath());
}

export function loadJudgeConfig(): JudgeProviderConfig {
	const path = getJudgeConfigPath();
	if (!existsSync(path)) {
		throw new Error(
			'LLM judge is not configured. Run `nanotune judge configure` first.',
		);
	}
	const raw = JSON.parse(readFileSync(path, 'utf-8')) as JudgeProviderConfig;
	const config = substituteEnvVars(raw);

	// An unset `${VAR}` is left in place rather than blanked, so say which one is
	// missing. Letting it through means a placeholder or empty credential reaches
	// the provider, and the 401 that comes back reads as a bad account rather than
	// an unexported shell variable.
	for (const [field, value] of Object.entries(raw)) {
		if (isUnresolvedEnvRef(value)) {
			throw new Error(
				`judge.json "${field}" is set to ${value}, but that environment variable ` +
					'is not set. Export it, or give it a default with ${VAR:-value}.',
			);
		}
	}

	return config;
}

/**
 * Write judge.json at 0600 — `apiKey` may hold a literal secret, not just the
 * `${ENV_VAR}` form.
 *
 * Writes a temp file and renames it over the target rather than writing in
 * place. rename(2) is atomic and carries the mode with it, so the key is never
 * present in a file that is not already 0600 — including when replacing a 0644
 * config left by 1.5.0 or earlier — and an interrupted write cannot leave a
 * truncated judge.json for `loadJudgeConfig` to choke on.
 *
 * `initializeProjectDirs` runs first for its .gitignore: a 0600 file is no
 * protection at all if git is free to commit it, and projects initialised
 * before `judge.json*` joined that list never got the entry.
 */
export function saveJudgeConfig(config: JudgeProviderConfig): void {
	initializeProjectDirs();
	const path = getJudgeConfigPath();
	// Each save owns its temp, including when multiple processes save at once.
	// Never remove another writer's temp: it may still be about to rename it.
	const tmp = `${path}.tmp-${randomUUID()}`;
	// `wx` is O_CREAT|O_EXCL: it guarantees a brand new inode, which is what
	// makes open(2) honour `mode` — it ignores mode for a file that already
	// exists. It also means we fail outright rather than write the key into a
	// file someone else put there.
	const fd = openSync(tmp, 'wx', 0o600);
	try {
		try {
			writeFileSync(fd, JSON.stringify(config, null, 2));
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, {force: true});
	}
}

/** Resolve criteria names to full JudgeCriteria objects */
export function resolveCriteria(names?: string[]): JudgeCriteria[] {
	const criteriaNames =
		names && names.length > 0 ? names : ['helpful', 'accurate', 'concise'];

	return criteriaNames.map(name => {
		if (JUDGE_CRITERIA[name]) {
			return JUDGE_CRITERIA[name];
		}
		// Unknown criterion name — use it as both name and description
		return {name, description: name};
	});
}

/** Create an AI SDK provider from the judge config */
function createJudgeProvider(config: JudgeProviderConfig) {
	const sdkProvider = config.sdkProvider || 'openai-compatible';

	if (sdkProvider === 'anthropic') {
		return createAnthropic({
			baseURL: config.baseUrl || undefined,
			apiKey: config.apiKey ?? '',
		});
	}

	if (sdkProvider === 'google') {
		return createGoogleGenerativeAI({
			apiKey: config.apiKey ?? '',
		});
	}

	// Default: OpenAI-compatible (covers Ollama, OpenRouter, llama.cpp, LM Studio, etc.)
	return createOpenAICompatible({
		name: config.name,
		baseURL: config.baseUrl,
		// `||` and not `??`: an apiKey of '' means no key was configured, which is
		// what local servers want. `??` let the empty string through and sent an
		// empty bearer token instead of the placeholder these providers expect.
		apiKey: config.apiKey || 'dummy-key',
	});
}

/** Build the judge evaluation prompt */
export function buildJudgePrompt(
	prompt: string,
	response: string,
	criteria: JudgeCriteria[],
	passThreshold: number,
	referenceAnswers?: string[],
): string {
	const criteriaList = criteria
		.map(c => `- **${c.name}**: ${c.description}`)
		.join('\n');

	let referenceSection = '';
	if (referenceAnswers && referenceAnswers.length > 0) {
		const answers = referenceAnswers.map(a => `- ${a}`).join('\n');
		referenceSection = `\n## Reference Answers\n\nThe following are considered acceptable answers for calibration:\n${answers}\n`;
	}

	const criteriaNames = criteria.map(c => `"${c.name}": <score>`).join(', ');

	return `You are an expert evaluator assessing the quality of an AI assistant's response.

## Evaluation Criteria

${criteriaList}

## User Prompt

${prompt}
${referenceSection}
## AI Response

${response}

## Instructions

Score each criterion from 0 to 10, where 0 is completely inadequate and 10 is excellent.
Provide a brief overall reasoning for your scores.
Determine if the response passes (overall score >= ${passThreshold}).

You MUST respond with valid JSON only, no other text:
{"scores": {${criteriaNames}}, "overall": <number>, "reasoning": "<brief explanation>", "pass": <boolean>}`;
}

type JudgeVerdict = {
	overall?: unknown;
	pass?: unknown;
	reasoning?: unknown;
	scores?: Record<string, unknown>;
};

function readVerdict(json: string): JudgeVerdict | undefined {
	try {
		const parsed: JudgeVerdict | null = JSON.parse(json);
		if (
			typeof parsed?.overall === 'number' ||
			typeof parsed?.pass === 'boolean'
		) {
			return parsed;
		}
	} catch {
		// Braces in prose and incomplete schema examples are not verdicts.
	}
	return undefined;
}

/** Find the closing brace without treating quoted braces as delimiters. */
function objectEnd(text: string, start: number): number {
	const tokens = /"(?:\\[\s\S]|[^"\\])*"|[{}]/g;
	tokens.lastIndex = start;
	let depth = 0;
	for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
		if (match[0] === '{') depth++;
		if (match[0] === '}') {
			depth--;
			if (depth === 0) return tokens.lastIndex;
		}
	}
	return -1;
}

/** Parse the judge's JSON response, handling reasoning blocks, code blocks and surrounding text */
export function parseJudgeResponse(
	text: string,
	criteria: JudgeCriteria[],
	passThreshold: number,
): JudgeResult {
	const plain: JudgeVerdict[] = [];
	const fenced: JudgeVerdict[] = [];
	const tokens = /<think>|<\/think>|```|\{/g;
	for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
		const start = tokens.lastIndex;
		switch (match[0]) {
			case '<think>': {
				const end = text.indexOf('</think>', start);
				if (end < 0) tokens.lastIndex = text.length;
				else tokens.lastIndex = end + '</think>'.length;
				break;
			}
			case '</think>':
				// Some providers omit the opening tag for the reasoning prefix.
				plain.length = 0;
				fenced.length = 0;
				break;
			case '```': {
				const end = text.indexOf('```', start);
				if (end < 0) {
					tokens.lastIndex = text.length;
					break;
				}
				tokens.lastIndex = end + 3;
				const verdict = readVerdict(
					text.slice(start, end).replace(/^json\s*/i, ''),
				);
				if (verdict) fenced.push(verdict);
				break;
			}
			default: {
				const end = objectEnd(text, match.index);
				if (end < 0) break;
				tokens.lastIndex = end;
				const verdict = readVerdict(text.slice(match.index, end));
				if (verdict) plain.push(verdict);
			}
		}
	}

	// A fence can be an example when the model already gave a plain verdict.
	// Accept a fenced verdict only as a fallback, and require uniqueness either way.
	const candidates = plain.length > 0 ? plain : fenced;
	if (candidates.length !== 1) {
		throw new SyntaxError('Expected exactly one judge verdict');
	}
	const [parsed] = candidates;

	// Extract and clamp scores
	const criteriaScores: Record<string, number> = {};
	for (const c of criteria) {
		const raw = parsed.scores?.[c.name];
		if (typeof raw === 'number') {
			criteriaScores[c.name] = Math.max(0, Math.min(10, raw));
		}
	}

	const overall =
		typeof parsed.overall === 'number'
			? Math.max(0, Math.min(10, parsed.overall))
			: 0;

	return {
		pass:
			typeof parsed.pass === 'boolean' ? parsed.pass : overall >= passThreshold,
		score: overall,
		reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : '',
		criteriaScores,
	};
}

/**
 * Call the LLM judge to evaluate a response.
 *
 * `abortSignal` is forwarded into `generateText` so the caller can bound the
 * call. Without one there is nothing stopping a provider that accepts the
 * connection and never replies from hanging the caller forever — and the AI
 * SDK's own retry policy sits on top of that, re-issuing a request nobody is
 * timing. The signal covers the retries too: it cancels the in-flight fetch
 * and interrupts the backoff delay between attempts.
 */
export async function callJudge(
	prompt: string,
	response: string,
	criteria: JudgeCriteria[],
	config: JudgeProviderConfig,
	passThreshold = 7,
	referenceAnswers?: string[],
	abortSignal?: AbortSignal,
): Promise<JudgeResult> {
	const provider = createJudgeProvider(config);
	const model = provider(config.model);

	const judgePrompt = buildJudgePrompt(
		prompt,
		response,
		criteria,
		passThreshold,
		referenceAnswers,
	);

	const result = await generateText({
		model,
		messages: [{role: 'user', content: judgePrompt}],
		abortSignal,
	});

	try {
		return parseJudgeResponse(result.text, criteria, passThreshold);
	} catch {
		// If JSON parsing fails, return a failure result with the raw response
		return {
			pass: false,
			score: 0,
			reasoning: `Failed to parse judge response: ${result.text}`,
			criteriaScores: {},
		};
	}
}
