import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo, Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'ava';
import {execa} from 'execa';
import {
	buildJudgePrompt,
	callJudge,
	getJudgeConfigPath,
	JUDGE_CRITERIA,
	loadJudgeConfig,
	parseJudgeResponse,
	resolveCriteria,
	saveJudgeConfig,
} from './judge.js';
import type {JudgeCriteria} from '../types/index.js';

// resolveCriteria

test('resolveCriteria - resolves built-in criteria by name', t => {
	const criteria = resolveCriteria(['helpful', 'accurate']);
	t.is(criteria.length, 2);
	t.is(criteria[0].name, 'helpful');
	t.is(criteria[0].description, JUDGE_CRITERIA.helpful.description);
	t.is(criteria[1].name, 'accurate');
});

test('resolveCriteria - defaults to helpful, accurate, concise when no names given', t => {
	const criteria = resolveCriteria(undefined);
	t.is(criteria.length, 3);
	t.is(criteria[0].name, 'helpful');
	t.is(criteria[1].name, 'accurate');
	t.is(criteria[2].name, 'concise');
});

test('resolveCriteria - defaults when empty array given', t => {
	const criteria = resolveCriteria([]);
	t.is(criteria.length, 3);
});

test('resolveCriteria - handles unknown criteria names', t => {
	const criteria = resolveCriteria(['custom_criterion']);
	t.is(criteria.length, 1);
	t.is(criteria[0].name, 'custom_criterion');
	t.is(criteria[0].description, 'custom_criterion');
});

test('resolveCriteria - mixes known and unknown criteria', t => {
	const criteria = resolveCriteria(['helpful', 'my_custom']);
	t.is(criteria.length, 2);
	t.is(criteria[0].description, JUDGE_CRITERIA.helpful.description);
	t.is(criteria[1].description, 'my_custom');
});

// buildJudgePrompt

test('buildJudgePrompt - includes criteria in prompt', t => {
	const criteria: JudgeCriteria[] = [
		{name: 'helpful', description: 'Is it helpful'},
	];
	const prompt = buildJudgePrompt('What is 2+2?', 'The answer is 4.', criteria, 7);
	t.true(prompt.includes('helpful'));
	t.true(prompt.includes('Is it helpful'));
	t.true(prompt.includes('What is 2+2?'));
	t.true(prompt.includes('The answer is 4.'));
});

test('buildJudgePrompt - includes pass threshold', t => {
	const criteria: JudgeCriteria[] = [
		{name: 'accurate', description: 'Accuracy'},
	];
	const prompt = buildJudgePrompt('test', 'response', criteria, 8);
	t.true(prompt.includes('overall score >= 8'));
});

test('buildJudgePrompt - includes reference answers when provided', t => {
	const criteria: JudgeCriteria[] = [
		{name: 'accurate', description: 'Accuracy'},
	];
	const prompt = buildJudgePrompt('Capital of France?', 'Paris', criteria, 7, ['Paris', 'paris']);
	t.true(prompt.includes('Reference Answers'));
	t.true(prompt.includes('Paris'));
	t.true(prompt.includes('paris'));
});

test('buildJudgePrompt - omits reference section when no answers provided', t => {
	const criteria: JudgeCriteria[] = [
		{name: 'helpful', description: 'Helpfulness'},
	];
	const prompt = buildJudgePrompt('test', 'response', criteria, 7);
	t.false(prompt.includes('Reference Answers'));
});

// parseJudgeResponse

test('parseJudgeResponse - parses valid JSON response', t => {
	const json = JSON.stringify({
		scores: {helpful: 8, accurate: 9},
		overall: 8.5,
		reasoning: 'Good response',
		pass: true,
	});

	const criteria: JudgeCriteria[] = [
		{name: 'helpful', description: 'Helpfulness'},
		{name: 'accurate', description: 'Accuracy'},
	];

	const result = parseJudgeResponse(json, criteria, 7);
	t.true(result.pass);
	t.is(result.score, 8.5);
	t.is(result.reasoning, 'Good response');
	t.is(result.criteriaScores.helpful, 8);
	t.is(result.criteriaScores.accurate, 9);
});

test('parseJudgeResponse - parses JSON wrapped in code blocks', t => {
	const response = '```json\n{"scores": {"helpful": 7}, "overall": 7, "reasoning": "OK", "pass": true}\n```';
	const criteria: JudgeCriteria[] = [{name: 'helpful', description: 'h'}];

	const result = parseJudgeResponse(response, criteria, 7);
	t.true(result.pass);
	t.is(result.score, 7);
});

test('parseJudgeResponse - clamps scores to 0-10 range', t => {
	const json = JSON.stringify({
		scores: {helpful: 15, accurate: -3},
		overall: 12,
		reasoning: 'Out of range',
		pass: true,
	});

	const criteria: JudgeCriteria[] = [
		{name: 'helpful', description: 'h'},
		{name: 'accurate', description: 'a'},
	];

	const result = parseJudgeResponse(json, criteria, 7);
	t.is(result.criteriaScores.helpful, 10);
	t.is(result.criteriaScores.accurate, 0);
	t.is(result.score, 10);
});

test('parseJudgeResponse - determines pass from threshold when pass field missing', t => {
	const json = JSON.stringify({
		scores: {helpful: 8},
		overall: 8,
		reasoning: 'Good',
	});

	const criteria: JudgeCriteria[] = [{name: 'helpful', description: 'h'}];

	const resultPass = parseJudgeResponse(json, criteria, 7);
	t.true(resultPass.pass);

	const jsonLow = JSON.stringify({
		scores: {helpful: 5},
		overall: 5,
		reasoning: 'Below threshold',
	});
	const resultFail = parseJudgeResponse(jsonLow, criteria, 7);
	t.false(resultFail.pass);
});

test('parseJudgeResponse - ignores text around the JSON object', t => {
	const json =
		'{"scores": {"helpful": 9}, "overall": 9, "reasoning": "ok", "pass": true}';
	const wrapped = [
		`Here is my evaluation:\n${json}`,
		`${json}\n\nLet me know if you need anything else.`,
		`<think>\nThe format is {"overall": <number>}.\n</think>\n\n${json}`,
		`<think>\n\`\`\`json\n{"overall": 1}\n\`\`\`\n</think>\n${json}`,
		`Okay, scoring this.\n</think>\n\n${json}`,
		`Let me evaluate.\n<think>The format is {"overall": <number>}.\n</think>\n${json}`,
		`Let me evaluate.\n<think>\n\`\`\`json\n{"overall": 1}\n\`\`\`\n</think>\n${json}`,
		`Scoring {helpful, accurate} below:\n${json}`,
		`${json}\n\`\`\`json\n{"overall": 0}\n\`\`\``,
		`${json}\n\`\`\`text\nScoring notes\n\`\`\``,
	];

	for (const response of wrapped) {
		const result = parseJudgeResponse(response, [{name: 'helpful', description: ''}], 7);
		t.is(result.score, 9, response);
		t.true(result.pass, response);
	}
});

test('parseJudgeResponse - rejects competing verdicts in the same format', t => {
	const first = '{"overall": 9}';
	const second = '{"overall": 1}';
	t.throws(() => parseJudgeResponse(`${first}\n${second}`, [], 7));
	t.throws(() =>
		parseJudgeResponse(
			`\`\`\`json\n${first}\n\`\`\`\n\`\`\`json\n${second}\n\`\`\``,
			[],
			7,
		),
	);
});

test('parseJudgeResponse - treats braces and markup in reasoning as string content', t => {
	const reasoning = 'Used "{x}" as a placeholder and mentioned <think> and ```.';
	const json = JSON.stringify({overall: 9, reasoning});
	t.is(parseJudgeResponse(`Result: ${json}`, [], 7).reasoning, reasoning);
});

test('parseJudgeResponse - throws on invalid JSON', t => {
	const criteria: JudgeCriteria[] = [{name: 'helpful', description: 'h'}];
	t.throws(() => parseJudgeResponse('not json at all', criteria, 7));
});

test('parseJudgeResponse - handles missing scores gracefully', t => {
	const json = JSON.stringify({
		scores: {},
		overall: 6,
		reasoning: 'No criteria scores',
		pass: false,
	});

	const criteria: JudgeCriteria[] = [{name: 'helpful', description: 'h'}];
	const result = parseJudgeResponse(json, criteria, 7);
	t.is(Object.keys(result.criteriaScores).length, 0);
	t.is(result.score, 6);
});

test('parseJudgeResponse - handles non-string reasoning', t => {
	const json = JSON.stringify({
		scores: {helpful: 7},
		overall: 7,
		reasoning: 123,
		pass: true,
	});

	const criteria: JudgeCriteria[] = [{name: 'helpful', description: 'h'}];
	const result = parseJudgeResponse(json, criteria, 7);
	t.is(result.reasoning, '');
});

// JUDGE_CRITERIA presets

test('JUDGE_CRITERIA - contains all expected presets', t => {
	const expected = ['helpful', 'accurate', 'concise', 'safe', 'relevant'];
	for (const name of expected) {
		t.truthy(JUDGE_CRITERIA[name], `Criteria '${name}' should exist`);
		t.truthy(JUDGE_CRITERIA[name].name);
		t.truthy(JUDGE_CRITERIA[name].description);
	}
});

// saveJudgeConfig file permissions

test.serial('saveJudgeConfig - writes judge.json with 0600 permissions', t => {
	const originalCwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
	try {
		process.chdir(dir);
		mkdirSync(join(dir, '.nanotune'), {recursive: true});

		saveJudgeConfig({
			name: 'Test',
			baseUrl: 'https://example.invalid/v1',
			apiKey: 'sk-secret',
			model: 'test-model',
		});

		const path = getJudgeConfigPath();
		// The key may be a literal, so the file must not be group/world readable.
		t.is(statSync(path).mode & 0o777, 0o600);
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('saveJudgeConfig - tightens permissions on a pre-existing file', t => {
	const originalCwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
	try {
		process.chdir(dir);
		mkdirSync(join(dir, '.nanotune'), {recursive: true});

		// Simulate a judge.json written by an earlier version at default mode.
		const path = join(dir, '.nanotune', 'judge.json');
		writeFileSync(path, '{}', {mode: 0o644});
		t.is(statSync(path).mode & 0o777, 0o644);

		saveJudgeConfig({
			name: 'Test',
			baseUrl: 'https://example.invalid/v1',
			model: 'test-model',
		});

		t.is(statSync(path).mode & 0o777, 0o600);
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('saveJudgeConfig - is 0600 even under a permissive umask', t => {
	const originalCwd = process.cwd();
	// umask 0 is the only setting under which a dropped `mode` becomes visible
	// in the finished file: without it the temp is created 0666 and rename
	// carries that straight onto judge.json.
	const originalUmask = process.umask(0o000);
	const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
	try {
		process.chdir(dir);
		mkdirSync(join(dir, '.nanotune'), {recursive: true});

		saveJudgeConfig({
			name: 'Test',
			baseUrl: 'https://example.invalid/v1',
			apiKey: 'sk-secret',
			model: 'test-model',
		});

		t.is(statSync(getJudgeConfigPath()).mode & 0o777, 0o600);
	} finally {
		process.chdir(originalCwd);
		process.umask(originalUmask);
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('saveJudgeConfig - leaves no temp file behind', t => {
	const originalCwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
	try {
		process.chdir(dir);
		mkdirSync(join(dir, '.nanotune'), {recursive: true});

		saveJudgeConfig({
			name: 'Test',
			baseUrl: 'https://example.invalid/v1',
			model: 'test-model',
		});

		t.deepEqual(
			readdirSync(join(dir, '.nanotune')).filter(name =>
				name.startsWith('judge.json'),
			),
			['judge.json'],
		);
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('saveJudgeConfig - leaves an existing legacy temp untouched', t => {
	const originalCwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
	try {
		process.chdir(dir);
		mkdirSync(join(dir, '.nanotune'), {recursive: true});

		// An old version may leave this behind. A new save must neither reuse
		// nor remove it: it could also belong to an active older writer.
		const path = join(dir, '.nanotune', 'judge.json');
		writeFileSync(`${path}.tmp`, '{"stale":true}', {mode: 0o600});

		t.notThrows(() =>
			saveJudgeConfig({
				name: 'Test',
				baseUrl: 'https://example.invalid/v1',
				model: 'test-model',
			}),
		);
		t.is(statSync(path).mode & 0o777, 0o600);
		t.is(JSON.parse(readFileSync(path, 'utf-8')).name, 'Test');
		t.is(readFileSync(`${path}.tmp`, 'utf-8'), '{"stale":true}');
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial(
	'saveJudgeConfig - a serialization failure preserves the previous config',
	t => {
		const originalCwd = process.cwd();
		const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
		try {
			process.chdir(dir);
			saveJudgeConfig({
				name: 'Original',
				baseUrl: 'https://original.invalid/v1',
				apiKey: 'original-secret',
				model: 'original-model',
			});
			const path = getJudgeConfigPath();
			const previous = readFileSync(path, 'utf-8');
			t.throws(
				() =>
					saveJudgeConfig({
						name: 'Replacement',
						baseUrl: 'https://replacement.invalid/v1',
						get model(): string {
							throw new Error('Cannot serialize config');
						},
					}),
				{message: 'Cannot serialize config'},
			);
			t.is(readFileSync(path, 'utf-8'), previous);
			t.is(statSync(path).mode & 0o777, 0o600);
			t.deepEqual(
				readdirSync(join(dir, '.nanotune')).filter(name =>
					name.startsWith('judge.json'),
				),
				['judge.json'],
			);
		} finally {
			process.chdir(originalCwd);
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'saveJudgeConfig - cleans up its temp when publication fails',
	t => {
		const originalCwd = process.cwd();
		const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
		try {
			process.chdir(dir);
			// Renaming a regular file over a directory must fail.
			mkdirSync(getJudgeConfigPath(), {recursive: true});
			t.throws(() =>
				saveJudgeConfig({
					name: 'Test',
					baseUrl: 'https://example.invalid/v1',
					model: 'test-model',
				}),
			);
			t.deepEqual(
				readdirSync(join(dir, '.nanotune')).filter(name =>
					name.startsWith('judge.json'),
				),
				['judge.json'],
			);
			t.true(statSync(getJudgeConfigPath()).isDirectory());
		} finally {
			process.chdir(originalCwd);
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'saveJudgeConfig - concurrent processes publish complete private configs',
	async t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-concurrent-'));
		const release = join(dir, 'release');
		const path = join(dir, '.nanotune', 'judge.json');
		const previous = JSON.stringify({
			name: 'Original',
			baseUrl: 'https://original.invalid/v1',
			apiKey: 'original-secret',
			model: 'original-model',
		});
		mkdirSync(join(dir, '.nanotune'));
		writeFileSync(path, previous, {mode: 0o600});
		const judgeModule = new URL('./judge.ts', import.meta.url).href;
		const tsxLoader = fileURLToPath(import.meta.resolve('tsx'));
		const configs = ['first', 'second'].map(name => ({
			name,
			baseUrl: `https://${name}.invalid/v1`,
			apiKey: `secret-${name}`,
			model: `${name}-model`,
		}));
		// Pause both real writers after writing, immediately before the atomic
		// rename. The old shared temp is overwritten here, then one rename fails.
		const children = configs.map((config, index) =>
			execa(
				process.execPath,
				[
					'--import',
					tsxLoader,
					'--input-type=module',
					'-e',
					`
			import fs from 'node:fs';
			import {syncBuiltinESMExports} from 'node:module';
			const rename = fs.renameSync;
			fs.renameSync = (source, target) => {
				if (target.endsWith('judge.json')) {
					fs.writeFileSync(${JSON.stringify(join(dir, `ready-${index}.tmp`))}, JSON.stringify({
						source,
						mode: fs.statSync(source).mode & 0o777,
						config: JSON.parse(fs.readFileSync(source, 'utf8')),
					}));
					rename(${JSON.stringify(join(dir, `ready-${index}.tmp`))}, ${JSON.stringify(join(dir, `ready-${index}`))});
					const deadline = Date.now() + 10000;
					while (!fs.existsSync(${JSON.stringify(release)})) {
						if (Date.now() > deadline) throw new Error('Timed out awaiting release');
						Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
					}
				}
				return rename(source, target);
			};
			syncBuiltinESMExports();
			const {saveJudgeConfig} = await import(${JSON.stringify(judgeModule)});
			saveJudgeConfig(${JSON.stringify(config)});
		`,
				],
				{cwd: dir},
			),
		);
		const finished = new Set<number>();
		const settled = Promise.allSettled(children.map((child, index) =>
			child.finally(() => finished.add(index)),
		));
		try {
			const deadline = Date.now() + 10000;
			while (
				!configs.every((_, index) => existsSync(join(dir, `ready-${index}`)))
			) {
				const missing = configs.flatMap((_, index) =>
					existsSync(join(dir, `ready-${index}`)) ? [] : [index],
				);
				const exited = missing.find(index => finished.has(index));
				if (exited !== undefined) {
					throw new Error(
						`Writer ${exited + 1} exited before the renameSync hook published ready-${exited}. Check subprocess startup and fs interception.`,
					);
				}
				if (Date.now() > deadline) {
					throw new Error(
						`Timed out waiting for the renameSync hook: missing ${missing.map(index => `ready-${index}`).join(', ')}.`,
					);
				}
				await new Promise(resolve => setTimeout(resolve, 10));
			}
			const ready = configs.map(
				(_, index) =>
					JSON.parse(readFileSync(join(dir, `ready-${index}`), 'utf8')) as {
						source: string;
						mode: number;
						config: (typeof configs)[number];
					},
			);
			// Pending saves must not change what readers see before publication.
			t.is(readFileSync(path, 'utf8'), previous);
			writeFileSync(release, '');
			const results = await settled;
			t.deepEqual(
				results.map(result => result.status),
				['fulfilled', 'fulfilled'],
			);
			t.not(ready[0].source, ready[1].source);
			t.deepEqual(
				ready.map(record => record.config),
				configs,
			);
			t.deepEqual(
				ready.map(record => record.mode),
				[0o600, 0o600],
			);
			const finalConfig = JSON.parse(readFileSync(path, 'utf8'));
			t.true(
				configs.some(
					config => JSON.stringify(config) === JSON.stringify(finalConfig),
				),
			);
			t.is(statSync(path).mode & 0o777, 0o600);
			t.deepEqual(
				readdirSync(join(dir, '.nanotune')).filter(name =>
					name.startsWith('judge.json'),
				),
				['judge.json'],
			);
		} finally {
			writeFileSync(release, '');
			for (const child of children) child.kill('SIGKILL');
			await settled;
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

// loadJudgeConfig

/** Run `body` in a throwaway project directory holding this judge.json. */
function withJudgeConfig(config: unknown, body: () => void): void {
	const originalCwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
	try {
		process.chdir(dir);
		mkdirSync(join(dir, '.nanotune'), {recursive: true});
		writeFileSync(join(dir, '.nanotune', 'judge.json'), JSON.stringify(config));
		body();
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
}

test.serial('loadJudgeConfig - a literal key containing $ survives the load', t => {
	// The whole bug, end to end: judge.json on disk was always right, and the key
	// was truncated between reading it and handing it to the provider.
	process.env.CD = 'LEAKED';
	withJudgeConfig(
		{
			name: 'Anthropic',
			baseUrl: 'https://api.anthropic.com/v1',
			apiKey: 'sk-ant-api03-AB$CD-EF',
			model: 'claude-haiku',
		},
		() => {
			t.is(loadJudgeConfig().apiKey, 'sk-ant-api03-AB$CD-EF');
		},
	);
	delete process.env.CD;
});

test.serial('loadJudgeConfig - resolves the documented ${VAR} form', t => {
	process.env.NANOTUNE_TEST_KEY = 'sk-from-the-environment';
	withJudgeConfig(
		{
			name: 'OpenRouter',
			baseUrl: 'https://openrouter.ai/api/v1',
			apiKey: '${NANOTUNE_TEST_KEY}',
			model: 'anthropic/claude-haiku',
		},
		() => {
			t.is(loadJudgeConfig().apiKey, 'sk-from-the-environment');
		},
	);
	delete process.env.NANOTUNE_TEST_KEY;
});

test.serial('loadJudgeConfig - names the variable when it is unset', t => {
	// Rather than a blank bearer token and a provider 401 that reads as a bad
	// account, which is what sent people to debug the wrong system.
	delete process.env.NANOTUNE_UNSET_KEY;
	withJudgeConfig(
		{
			name: 'OpenRouter',
			baseUrl: 'https://openrouter.ai/api/v1',
			apiKey: '${NANOTUNE_UNSET_KEY}',
			model: 'anthropic/claude-haiku',
		},
		() => {
			const error = t.throws(() => loadJudgeConfig(), {
				instanceOf: Error,
			});
			t.true(error?.message.includes('NANOTUNE_UNSET_KEY'));
			t.true(error?.message.includes('apiKey'));
		},
	);
});

test.serial('loadJudgeConfig - a default keeps an unset variable from throwing', t => {
	delete process.env.NANOTUNE_UNSET_KEY;
	withJudgeConfig(
		{
			name: 'Ollama',
			baseUrl: 'http://localhost:11434/v1',
			apiKey: '${NANOTUNE_UNSET_KEY:-}',
			model: 'llama3',
		},
		() => {
			t.is(loadJudgeConfig().apiKey, '');
		},
	);
});

test.serial('loadJudgeConfig - does not reinterpret an environment value as a reference', t => {
	process.env.NANOTUNE_TEST_KEY = '${NANOTUNE_UNSET_KEY}';
	delete process.env.NANOTUNE_UNSET_KEY;
	try {
		withJudgeConfig(
			{
				name: 'Local',
				baseUrl: 'http://localhost/v1',
				model: 'test-model',
				apiKey: '${NANOTUNE_TEST_KEY}',
			},
			() => t.is(loadJudgeConfig().apiKey, '${NANOTUNE_UNSET_KEY}'),
		);
	} finally {
		delete process.env.NANOTUNE_TEST_KEY;
	}
});

test.serial('loadJudgeConfig - identifies an unset endpoint variable', t => {
	delete process.env.NANOTUNE_UNSET_HOST;
	withJudgeConfig(
		{
			name: 'Local',
			baseUrl: '${NANOTUNE_UNSET_HOST}',
			model: 'test-model',
			apiKey: 'sk-literal',
		},
		() => {
			t.throws(() => loadJudgeConfig(), {
				message: /"baseUrl".*NANOTUNE_UNSET_HOST/,
			});
		},
	);
});

// callJudge

/**
 * Start a local OpenAI-compatible endpoint and hand back its base URL plus a
 * teardown. `respond` is left undefined to model the failure this guards
 * against: a server that accepts the connection and never answers, which is
 * what a hung model server or a slow rate-limit backoff looks like from here.
 */
async function startJudgeEndpoint(
	respond?: (content: string, authorization?: string) => string,
) {
	const sockets: Socket[] = [];
	const server: Server = createServer((req, res) => {
		if (!respond) return;
		res.writeHead(200, {'content-type': 'application/json'});
		res.end(respond('', req.headers.authorization));
	});
	server.on('connection', socket => sockets.push(socket));
	await new Promise<void>(resolve => {
		server.listen(0, '127.0.0.1', resolve);
	});
	const {port} = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		async close() {
			// A never-answered request holds its socket open, so the server would
			// never finish closing and the test worker would never exit.
			for (const socket of sockets) socket.destroy();
			await new Promise<void>(resolve => {
				server.close(() => resolve());
			});
		},
	};
}

test.serial('callJudge - an abort signal cancels a judge that never replies', async t => {
	// Before the fix callJudge took no signal and forwarded none into
	// generateText, so this await never settled and `benchmark --timeout` had
	// nothing to say about it.
	const endpoint = await startJudgeEndpoint();
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), 250);
	const startedAt = Date.now();
	try {
		await t.throwsAsync(
			callJudge(
				'What is 2+2?',
				'4',
				resolveCriteria(['helpful']),
				{
					name: 'Stalled',
					baseUrl: endpoint.baseUrl,
					model: 'test-model',
				},
				7,
				undefined,
				controller.signal,
			),
		);
		// Not just "it threw": it threw on the budget. The AI SDK retries a
		// failed call by default, so an unaborted attempt would still be
		// waiting here rather than having given up.
		t.true(
			Date.now() - startedAt < 3000,
			'judge call outlived the abort budget',
		);
	} finally {
		clearTimeout(timeoutId);
		await endpoint.close();
	}
});

test.serial('callJudge - returns the judge verdict when the provider answers', async t => {
	// The signal is optional and must stay out of the way: a judge that
	// replies inside its budget still scores the response normally.
	const verdict =
		'{"scores": {"helpful": 9}, "overall": 9, "reasoning": "Correct.", "pass": true}';
	const endpoint = await startJudgeEndpoint(() =>
		JSON.stringify({
			id: 'chatcmpl-test',
			object: 'chat.completion',
			created: 0,
			model: 'test-model',
			choices: [
				{
					index: 0,
					message: {role: 'assistant', content: verdict},
					finish_reason: 'stop',
				},
			],
			usage: {prompt_tokens: 1, completion_tokens: 1, total_tokens: 2},
		}),
	);
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), 5000);
	try {
		const result = await callJudge(
			'What is 2+2?',
			'4',
			resolveCriteria(['helpful']),
			{name: 'Local', baseUrl: endpoint.baseUrl, model: 'test-model'},
			7,
			undefined,
			controller.signal,
		);
		t.true(result.pass);
		t.is(result.score, 9);
		t.is(result.criteriaScores.helpful, 9);
	} finally {
		clearTimeout(timeoutId);
		await endpoint.close();
	}
});

for (const apiKey of ['sk-ant-api03-AB$CD-EF', '']) {
	test.serial(`callJudge - sends the expected credential for ${apiKey || 'a local server'}`, async t => {
		let authorization: string | undefined;
		const endpoint = await startJudgeEndpoint((_content, header) => {
			authorization = header;
			return JSON.stringify({
				id: 'chatcmpl-test',
				object: 'chat.completion',
				created: 0,
				model: 'test-model',
				choices: [
					{
						index: 0,
						message: {
							role: 'assistant',
							content:
								'{"scores":{"helpful":9},"overall":9,"reasoning":"Correct.","pass":true}',
						},
						finish_reason: 'stop',
					},
				],
				usage: {prompt_tokens: 1, completion_tokens: 1, total_tokens: 2},
			});
		});
		try {
			let config: ReturnType<typeof loadJudgeConfig> = {
				name: 'Local',
				baseUrl: endpoint.baseUrl,
				model: 'test-model',
				apiKey,
			};
			withJudgeConfig({}, () => {
				saveJudgeConfig(config);
				config = loadJudgeConfig();
				t.is(
					JSON.parse(readFileSync(getJudgeConfigPath(), 'utf-8')).apiKey,
					apiKey,
				);
			});
			const result = await callJudge(
				'What is 2+2?',
				'4',
				resolveCriteria(['helpful']),
				config,
				7,
				undefined,
				AbortSignal.timeout(5000),
			);
			t.true(result.pass);
			t.is(authorization, `Bearer ${apiKey || 'dummy-key'}`);
		} finally {
			await endpoint.close();
		}
	});
}

test.serial('saveJudgeConfig - creates the project directory when it is missing', t => {
	const originalCwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
	try {
		process.chdir(dir);
		// No .nanotune/ at all: the exclusive create used to fail with ENOENT
		// after the key had already been typed and the connection tested, and
		// the key was discarded.
		t.notThrows(() =>
			saveJudgeConfig({
				name: 'Test',
				baseUrl: 'https://example.invalid/v1',
				apiKey: 'sk-secret',
				model: 'test-model',
			}),
		);
		t.is(JSON.parse(readFileSync(getJudgeConfigPath(), 'utf-8')).name, 'Test');
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('saveJudgeConfig - back-fills judge.json* into an existing .gitignore', t => {
	const originalCwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'nanotune-judge-'));
	try {
		process.chdir(dir);
		mkdirSync(join(dir, '.nanotune'), {recursive: true});
		// A project initialised before judge.json joined the list. Writing the
		// key 0600 is no protection while git is free to commit the file.
		const gitignore = join(dir, '.nanotune', '.gitignore');
		writeFileSync(gitignore, '# Nanotune project artifacts\nadapters/\nmodels/\n');

		saveJudgeConfig({
			name: 'Test',
			baseUrl: 'https://example.invalid/v1',
			apiKey: 'sk-secret',
			model: 'test-model',
		});

		t.true(readFileSync(gitignore, 'utf-8').split('\n').includes('judge.json*'));
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
});
