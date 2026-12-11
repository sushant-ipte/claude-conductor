import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selfReportsBlocked, extractSummary, needsOperator, looksDenied, looksTransient, looksTokenExceeded,
} from '../src/runner/verdict.js';

test('self-reported stop without summary is blocked', () => {
  assert.equal(selfReportsBlocked('git writes denied, I need your approval to continue.'), true);
  assert.equal(selfReportsBlocked('All tests pass.'), false);
});

test('finished run with summary is not blocked by quoted denial wording', () => {
  const t = 'git writes still denied ("requires approval").\n\n## Summary of work done\nFixed bug. Operator: please approve the upgrade.';
  assert.equal(selfReportsBlocked(t), false);
});

test('extractSummary: heading required, bare heading is not a summary', () => {
  assert.equal(extractSummary('no heading here'), null);
  assert.equal(extractSummary('## Summary of work done'), null);
  assert.equal(extractSummary('intro\n### Summary of work done\nDid X.'), '### Summary of work done\nDid X.');
});

test('needsOperator picks out the NEEDS_OPERATOR line', () => {
  assert.equal(needsOperator('## Summary of work done\nNEEDS_OPERATOR: log in to the registry\nrest'), 'log in to the registry');
  assert.equal(needsOperator('## Summary of work done\nAll good'), null);
});

test('denial / transient / limit detectors', () => {
  assert.equal(looksDenied('Permission to use Bash with command rm -rf x has been denied.'), true);
  assert.equal(looksDenied('file not found'), false);
  assert.equal(looksTransient('API Error: 529 overloaded'), true);
  assert.equal(looksTransient('all 500 tests passed'), false);
  assert.equal(looksTokenExceeded('Claude usage limit reached'), true);
  assert.equal(looksTokenExceeded('counted tokens in the parser'), false);
});
