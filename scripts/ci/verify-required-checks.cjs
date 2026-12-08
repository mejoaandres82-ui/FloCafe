#!/usr/bin/env node
'use strict';

/**
 * Validates the complete CI graph before the single required GitHub status is
 * allowed to succeed. A skipped job is accepted only when its own path/event
 * predicate says it should have been skipped.
 */

function evaluateRequiredChecks(context) {
  const needs = context && context.needs && typeof context.needs === 'object' ? context.needs : {};
  const errors = [];
  const checked = [];

  function result(jobId) {
    const job = needs[jobId];
    return job && typeof job.result === 'string' ? job.result : 'missing';
  }

  function requireResult(jobId, expected, reason) {
    const actual = result(jobId);
    checked.push({ jobId, actual, expected, reason });
    if (actual !== expected) {
      errors.push(
        jobId + ': expected "' + expected + '" (' + reason + '), received "' + actual + '"',
      );
    }
  }

  const changes = needs.changes;
  requireResult('changes', 'success', 'path filters must be trustworthy');

  const outputs = changes && changes.outputs ? changes.outputs : {};
  const isTrue = (key) => outputs[key] === 'true';
  const coreChanged = isTrue('frontend') || isTrue('backend') || isTrue('kds') || isTrue('db');

  // The two dependency jobs are alternatives, never substitutes that may both
  // be skipped on a pull request.
  if (context.eventName === 'pull_request' && context.repositoryIsFork === true) {
    requireResult('dependency-audit-npm', 'success', 'fork-safe backend and frontend audits');
    requireResult('dependency-review', 'skipped', 'fork PRs use the fork-safe npm audit');
  } else if (context.eventName === 'pull_request') {
    requireResult('dependency-review', 'success', 'pull request dependency diff review');
    requireResult('dependency-audit-npm', 'skipped', 'non-fork PRs use Dependency Review');
  } else {
    requireResult('dependency-review', 'skipped', 'Dependency Review only runs on pull requests');
    requireResult(
      'dependency-audit-npm',
      'skipped',
      'npm fallback audit only runs on fork pull requests',
    );
  }

  requireResult(
    'tax-category-invariant',
    'success',
    'tax invariant runs independently on every CI event',
  );

  for (const jobId of ['linux-baseline', 'linux-tests', 'native-e2e-playwright']) {
    requireResult(
      jobId,
      coreChanged ? 'success' : 'skipped',
      coreChanged
        ? 'frontend/backend/database changes require this validation'
        : 'no relevant path changed',
    );
  }

  // This is an always-running umbrella gate, not a Playwright worker. It must
  // succeed both when every shard passes and when it validates an intentional
  // path-filtered skip; its own script fails on cancelled or failed workers.
  requireResult(
    'e2e-playwright',
    'success',
    'the Playwright umbrella gate verifies passing shards or an intentional path-filter skip',
  );

  requireResult(
    'windows-uninstaller',
    isTrue('uninstaller') ? 'success' : 'skipped',
    isTrue('uninstaller') ? 'uninstaller files changed' : 'no uninstaller path changed',
  );
  requireResult(
    'windows-tooling',
    isTrue('backend') ? 'success' : 'skipped',
    isTrue('backend')
      ? 'backend changes require Windows contributor checks'
      : 'no backend path changed',
  );
  requireResult(
    'docs-checks',
    isTrue('docs') ? 'success' : 'skipped',
    isTrue('docs') ? 'documentation files changed' : 'no documentation path changed',
  );

  return { errors, checked };
}

function main() {
  let needs;
  try {
    needs = JSON.parse(process.env.REQUIRED_CHECKS_CONTEXT || '{}');
  } catch (error) {
    console.error('Required Checks Gate received invalid needs JSON:', error.message);
    process.exit(1);
  }

  const result = evaluateRequiredChecks({
    eventName: process.env.GITHUB_EVENT_NAME,
    repositoryIsFork: process.env.GITHUB_EVENT_REPOSITORY_FORK === 'true',
    needs,
  });

  for (const item of result.checked) {
    const marker = item.actual === item.expected ? 'PASS' : 'BLOCK';
    console.log(
      '[' +
        marker +
        '] ' +
        item.jobId +
        ': ' +
        item.actual +
        ' (expected ' +
        item.expected +
        ') — ' +
        item.reason,
    );
  }

  if (result.errors.length) {
    console.error('Required Checks Gate failed:');
    for (const error of result.errors) console.error(' - ' + error);
    process.exit(1);
  }

  console.log(
    'Required Checks Gate passed: every mandatory job succeeded and every skipped job was conditionally justified.',
  );
}

if (require.main === module) main();

module.exports = { evaluateRequiredChecks };
