// Runs next to Codex in the job "fix" and offers it one tool over MCP: run a command in the closed box, as the tests in "check".
//
// The agent's own sandbox is no place for tests: no Docker, no sockets in files, and every command has a network of its own.
// And it may not get at the Docker of this machine, which is as good as root. So this process starts the box, and all that
// it takes from the agent is a command. It has to run as root, because openai/codex-action takes Docker away from the
// runner. Commands in the agent's sandbox cannot reach it, only Codex itself can. And after that pack.mjs, for the patch.
//
//   env -0 | sudo node tool.mjs    so that the variables of the job only reach the box, and not this process

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { inBox } from './box.mjs';
import { isThere } from './docker.mjs';
import { patchSince } from './pack.mjs';
import { canTest, readScripts } from './try.mjs';

const PORT = 4815; // also in codex.toml
const BOX = 'sentry-to-pr-tool';
const [START, END] = [4_000, 20_000]; // characters of the output that the agent gets to see, about 6,000 tokens

// This runs as root, so only root may be able to write to these folders. On GitHub's machines, everybody can write to
// /usr/local/bin
process.env.PATH = '/usr/sbin:/usr/bin:/sbin:/bin';
const env = Object.fromEntries(readFileSync(0, 'utf8').split('\0').filter(Boolean).map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
const test = canTest(env.TESTS) ? readScripts(env.SCRIPTS).test : '';

const TOOL = {
  name: 'run_tests',
  description: `Runs a command with bash in a fresh copy of the repository as it is now, and returns its output. It ends at the first part that fails, as with bash -eo pipefail, and after 15 minutes at the latest. ${test ? 'Without a command, it runs all tests.' : ''}
There is no network, but programs can talk to each other on localhost${isThere() ? ', and Docker works, with the images that are there already' : ''}. What the command writes is gone afterwards, and so are the programs that it has started.`,
  inputSchema: { type: 'object', properties: { command: { type: 'string', description: 'For example the command for a single test file' } }, required: test ? [] : ['command'], additionalProperties: false },
};

let over = false; // whether Codex has ended
const cancelled = new Set(); // the numbers of the calls that it does not wait for any more
let last = Promise.resolve();
/** One after the other, because there is only one Docker for the tests. */
const next = (work) => (last = last.catch(() => {}).then(work));

async function runInBox(id, command) {
  const isOver = () => over || cancelled.has(id);
  if (isOver()) throw new Error('Nobody waits for it any more.');
  // It would go on for nothing, and the next one would have to wait. The container may only be about to start, so this looks again
  const watch = setInterval(() => isOver() && spawnSync('docker', ['rm', '--force', BOX], { stdio: 'ignore' }), 500);
  let [start, end, length] = ['', '', 0];
  const decoder = new StringDecoder(); // a letter can come in two parts
  const onOutput = (chunk) => {
    const part = decoder.write(chunk);
    length += part.length;
    const room = START - start.length;
    start += part.slice(0, room);
    end = (end + part.slice(room)).slice(-END);
  };
  const code = await inBox(command, { env, name: BOX, onOutput, isOver }).catch((error) => { throw new Error(`${error.message}\n\n${start}${end}`); }).finally(() => clearInterval(watch));
  const missing = length - start.length - end.length;
  const result = { 0: 'It ended with 0.', 124: 'It took too long and was stopped.', 137: 'It took too long and was stopped.' }[code] ?? `It ended with ${code}.`;
  const text = `${result}\n\n${start}${missing > 0 ? `\n[... ${missing} characters are left out here ...]\n` : ''}${end}`;
  return text.toWellFormed(); // the cut can go through an emoji, and Codex refuses a half one
}

/** The patch, or the reason why there is none. A later job refuses more than 400 lines. */
async function makePatch(before) {
  let patch = Buffer.alloc(0);
  const onOutput = (part) => { if (patch.length < 1 << 26) patch = Buffer.concat([patch, part]); };
  const code = await inBox(patchSince(before), { env: { ...env, PATH: process.env.PATH }, docker: false, name: BOX, onOutput }).catch((error) => { throw new Error(`${error.message}\n\n${patch}`); });
  return patch.length < 1 << 26 ? [code === 0 ? 200 : 500, patch] : [500, 'The patch is larger than 64 MB.'];
}

const answers = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'sentry-to-pr', version: '1' } }),
  'tools/list': () => ({ tools: [TOOL] }),
  'tools/call': async ({ arguments: given }, id) => ({ content: [{ type: 'text', text: await next(() => runInBox(id, String(given?.command || test))).catch((error) => `It could not be started: ${error.message}`) }] }), // for example because the command is too long
};

http.createServer(async (request, response) => {
  const answer = (status, body) => response.writeHead(status, body && { 'content-type': 'application/json' }).end(body && JSON.stringify(body));
  const [, last, before] = request.url.match(/^\/(last-)?patch\/([0-9a-f]{40,64})$/) ?? [];
  if (last) over = true; // and if it has run out of time, its last command still runs
  if (before) {
    const [status, patch] = await next(() => makePatch(before)).catch((error) => [500, error.message]);
    return response.writeHead(status).end(patch);
  }
  if (request.method !== 'POST') return answer(405);
  let text = '';
  for await (const part of request) text += part;
  let message;
  try { message = JSON.parse(text); } catch { return answer(400); }
  const { id, method, params } = message;
  if (method === 'notifications/cancelled') cancelled.add(params?.requestId);
  if (id === undefined) return answer(202);
  if (!Object.hasOwn(answers, method)) return answer(200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'There is no such method.' } });
  answer(200, { jsonrpc: '2.0', id, result: await answers[method](params ?? {}, id) });
}).listen(PORT, '127.0.0.1');
