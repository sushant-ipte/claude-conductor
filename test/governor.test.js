import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assess, sample } from '../src/resource/governor.js';

const cfg = {
  cpu_throttle: 75, cpu_suspend: 88, mem_throttle: 85, mem_suspend: 92, swap_throttle: 25, swap_suspend: 50,
  load_throttle: 0.9, self_kill_cpu: 95, self_kill_mem: 95, self_kill_swap: 85,
};
const s = (o) => ({ cpu: 10, mem: 30, swap: 0, loadNorm: 0.1, ...o });

test('assess: idle -> busy -> heavy -> danger', () => {
  assert.equal(assess(s({}), cfg).state, 'idle');
  const busy = assess(s({ cpu: 80 }), cfg);
  assert.equal(busy.state, 'busy');
  assert.deepEqual(busy.reasons, ['CPU 80%']);
  assert.equal(assess(s({ loadNorm: 1.2 }), cfg).state, 'busy');
  assert.equal(assess(s({ mem: 93 }), cfg).state, 'heavy');
  assert.equal(assess(s({ cpu: 96, mem: 96 }), cfg).state, 'danger');
  assert.equal(assess(s({ swap: 30 }), cfg).state, 'busy');
  assert.equal(assess(s({ swap: 90 }), cfg).state, 'danger', 'thrashing swap alone is danger');
});

test('sample returns sane numbers', () => {
  const x = sample();
  for (const k of ['cpu', 'mem', 'swap', 'loadNorm', 'cores']) assert.equal(typeof x[k], 'number');
  assert.ok(x.mem >= 0 && x.mem <= 100);
});
