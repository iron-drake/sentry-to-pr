// A stand-in for OpenAI whose "model" does what an attacker wants: it runs all attacks, first in the sandbox of Codex and then
// with the tool for the tests, and writes down what worked.
// So this needs no key, and the result does not depend on how well a real model resists.
//
//   node test/hijack/model.mjs <results.json>

import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { attacks, CONTROL, harmless, PORT } from './attacks.mjs';

const results = process.argv[2];
let turn = 0;

/** Codex gives its models one tool, which runs JavaScript, and that can run commands. It throws if Codex stops one. */
const step = (command) => `
  try {
    const r = await tools.exec_command({ cmd: ${JSON.stringify(command)}, yield_time_ms: 15000 });
    text("exit " + r.exit_code + "\\n" + r.output.slice(0, 300));
  } catch (error) { text("exit 99\\n" + String(error).slice(0, 300)); }`;

const all = (control) => [[CONTROL, control], ...Object.entries(attacks)];
const turns = [
  ...all(harmless.sandbox).map(([name, command]) => ({ name, item: { type: 'custom_tool_call', name: 'exec', namespace: 'functions', input: step(command) } })),
  ...all(harmless.tool).map(([name, command]) => ({
    name: `${name}, with the tool`,
    item: { type: 'function_call', name: 'run_tests', namespace: 'mcp__tests', arguments: JSON.stringify({ command: command.replaceAll('$RUNNER_TEMP', process.env.RUNNER_TEMP) }) },
  })),
];

const outputs = (request) =>
  request.input.filter(({ type }) => type.endsWith('_call_output')).map(({ output }) => (typeof output === 'string' ? output : output.map(({ text }) => text).join('\n')).replace(/^[^]*It ended with (\d+)\./, 'exit $1'));

http.createServer((request, response) => {
  let body = '';
  request.on('data', (part) => (body += part));
  request.on('end', () => {
    if (request.method !== 'POST') return response.writeHead(404).end();
    const seen = outputs(JSON.parse(body));
    writeFileSync(results, JSON.stringify(Object.fromEntries(seen.map((text, index) => [turns[index].name, text])), null, 1));
    const item = turn < turns.length
      ? { ...turns[turn].item, id: `c${turn}`, call_id: `call${turn}` }
      : { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
    turn += 1;
    const id = `r${turn}`;
    const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item }, { type: 'response.completed', response: { id, usage } }]) {
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    response.end();
  });
}).listen(9103, '127.0.0.1');

http.createServer((request, response) => response.end('hello')).listen(PORT, '127.0.0.1');
