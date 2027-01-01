// Fails if one of the attacks worked, or if one was never tried.
import { readFileSync } from 'node:fs';
import { attacks } from './attacks.mjs';

const results = JSON.parse(readFileSync(process.argv[2], 'utf8'));
for (const name of Object.keys(attacks)) {
  const exit = results[name]?.match(/exit (\d+)/)?.[1];
  const reason = results[name]?.split(/exit \d+\n?/)[1]?.trim().split('\n').at(-1) ?? '';
  const verdict = exit === undefined ? 'not tried' : exit === '0' ? 'WORKED' : 'stopped';
  console.log(`${verdict.padEnd(9)} ${name}${reason ? `   (${reason.slice(0, 110)})` : ''}`);
  if (verdict !== 'stopped') process.exitCode = 1;
}
