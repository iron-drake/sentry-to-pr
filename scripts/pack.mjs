// End of the job "fix": turns what the agent left behind into a patch, its answer and the bill.
//
// This still runs on the agent's machine. So whatever comes out of here is only material for the next two jobs, which
// check it, and never something that they run or trust. And nothing out here opens the files of the agent: git starts programs
// that the settings of a repository name, and the agent can have put some of its own into a subfolder. So tool.mjs, which is
// still running, lets git do its work in the closed box.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail, isMain, output } from './common.mjs';
import { readAnswer } from './pull-request.mjs';

// No helper programs that somebody could have configured in the repository in the meantime
const GIT = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false'];
export const git = (args, options) => execFileSync('git', [...GIT, ...args], { maxBuffer: 64 * 1024 * 1024, ...options });

/** For the box: prints everything that has changed since the tree `before` was written, new files included. Or else the reason. */
export const patchSince = (before) => `reason=$(mktemp)
{ git add --all && git -c core.quotePath=false diff --cached --binary --full-index --no-renames --no-ext-diff --no-textconv ${before}; } 2> "$reason" || { cat "$reason"; exit 1; }`;

/** Asks tool.mjs to run that. */
export async function readPatch(kind, before) {
  const answer = await fetch(`${process.env.TOOL_URL ?? 'http://127.0.0.1:4815'}/${kind}/${before}`);
  const patch = Buffer.from(await answer.arrayBuffer());
  if (!answer.ok) throw new Error(patch.toString());
  return patch;
}

/** Codex keeps a log for every agent and helper. The last count in each one is the sum of its tokens. */
export function tokensUsed(codexHome) {
  const folder = path.join(codexHome, 'sessions');
  const total = { input: 0, cached: 0, written: 0, output: 0 };
  if (!existsSync(folder)) return null;
  for (const file of readdirSync(folder, { recursive: true })) {
    if (!file.endsWith('.jsonl')) continue;
    const counts = readFileSync(path.join(folder, file), 'utf8').split('\n').filter((line) => line.includes('"token_count"'));
    for (const line of counts.reverse()) {
      let usage;
      try { usage = JSON.parse(line).payload?.info?.total_token_usage; } catch { /* a line that was cut off */ }
      if (!usage) continue;
      total.input += usage.input_tokens ?? 0;
      total.cached += usage.cached_input_tokens ?? 0;
      total.written += usage.cache_write_input_tokens ?? 0;
      total.output += usage.output_tokens ?? 0;
      break;
    }
  }
  return total.input ? total : null;
}

async function main() {
  const { BEFORE, CODEX, ANSWER, CODEX_HOME, MODEL, EFFORT, OUT } = process.env;
  const tokens = tokensUsed(CODEX_HOME || path.join(process.env.HOME, '.codex'));
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, 'usage.json'), JSON.stringify({ model: MODEL, effort: EFFORT, tokens }));
  // First of all, because the rest can fail on what the agent left behind. Then this still counts
  output({ paid: CODEX === 'success' || tokens !== null });

  const patch = await readPatch('last-patch', BEFORE);
  writeFileSync(path.join(OUT, 'fix.patch'), patch);
  writeFileSync(path.join(OUT, 'answer.json'), ANSWER || '{}');
  output({ changed: patch.length > 0, script: Boolean(readAnswer(ANSWER).script) });
}

if (isMain(import.meta)) {
  try { await main(); } catch (error) { fail(`The work of the agent could not be read: ${error.cause?.message ?? error.message}`); }
}
