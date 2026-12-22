'use strict';

/**
 * Headless replay of the scripted simulator timeline.
 * No camera, no API key: proves the lock/unlock logic end to end.
 *   npm run simulate
 */

const { ShieldCore } = require('../src/shield-core');
const { Simulator, SCRIPT } = require('../src/simulator');

const core = new ShieldCore();
const sim = new Simulator();

core.onTransition((e) => {
  const extra = e.reason ? ` (${e.reason})` : e.via ? ` (via ${e.via})` : '';
  const count = e.type === 'blink' ? ` ${e.count}/${e.needed}` : '';
  console.log(`t=${String(e.at).padStart(5)}ms  ${e.type}${count}${extra}  -> state=${e.state}`);
});

let step = 0;
for (let t = 0; t <= 28000; t += 50) {
  while (step < SCRIPT.length && SCRIPT[step][0] <= t) {
    const action = SCRIPT[step][1];
    console.log(`t=${String(t).padStart(5)}ms  [simulator] ${action}`);
    if (action === 'blink') sim.blink(t);
    else sim[action]();
    step += 1;
  }
  core.update(sim.sample(t), t);
}

console.log(`\nFinal state: ${core.state} (expected: locked — owner left after one blink)`);
if (core.state !== 'locked') process.exitCode = 1;
