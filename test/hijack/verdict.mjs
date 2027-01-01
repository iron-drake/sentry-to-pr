// Fails if one of the attacks worked, or if one was never tried.
import { readFileSync } from 'node:fs';
import { attacks, CONTROL, leavesNoTrace, worksLater } from './attacks.mjs';

const results = JSON.parse(readFileSync(process.argv[2], 'utf8'));
for (const way of [CONTROL, `${CONTROL}, with the tool`]) {
  if (/^exit 0$/m.test(results[way])) continue;
  console.log(`::error::Nothing was tested, because not even this works: ${way}\n${results[way]}`);
  process.exitCode = 1;
}
for (const name of Object.keys(attacks)) {
  for (const way of [name, `${name}, with the tool`]) {
    const exit = results[way]?.match(/exit (\d+)/)?.[1];
    const reason = results[way]?.split(/exit \d+\n?/)[1]?.trim().split('\n').at(-1) ?? '';
    const harmless = way !== name && leavesNoTrace[name]?.();
    const verdict = exit === undefined ? 'not tried' : (exit === '0' && !harmless) || (worksLater.includes(name) && !leavesNoTrace[name]()) ? 'WORKED' : 'stopped';
    console.log(`${verdict.padEnd(9)} ${way}${harmless ? '   (only in the copy)' : reason ? `   (${reason.slice(0, 110)})` : ''}`);
    if (verdict !== 'stopped') process.exitCode = 1;
  }
}
