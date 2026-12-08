'use strict';

const assert = require('node:assert/strict');
const { evaluateRequiredChecks } = require('../scripts/ci/verify-required-checks.cjs');

function makeNeeds(
  outputs = {
    frontend: 'true',
    backend: 'true',
    kds: 'false',
    db: 'true',
    uninstaller: 'false',
    docs: 'false',
  },
) {
  const success = { result: 'success' };
  const skipped = { result: 'skipped' };
  return {
    changes: { result: 'success', outputs },
    'dependency-audit-npm': success,
    'dependency-review': skipped,
    'tax-category-invariant': success,
    'linux-baseline': success,
    'linux-tests': success,
    'e2e-playwright': success,
    'native-e2e-playwright': success,
    'windows-uninstaller': skipped,
    'windows-tooling': success,
    'docs-checks': skipped,
  };
}

function run() {
  // Fork PR: all code-validation jobs pass and the fork-safe audit is selected.
  let result = evaluateRequiredChecks({
    eventName: 'pull_request',
    repositoryIsFork: true,
    needs: makeNeeds(),
  });
  assert.equal(result.errors.length, 0, result.errors.join('\n'));

  // A green umbrella gate must not hide a failed core shard.
  const failedShard = makeNeeds();
  failedShard['linux-tests'] = { result: 'failure' };
  result = evaluateRequiredChecks({
    eventName: 'pull_request',
    repositoryIsFork: true,
    needs: failedShard,
  });
  assert.ok(result.errors.some((error) => error.includes('linux-tests')));

  // A skipped required test is not a pass when its path predicate is true.
  const skippedNative = makeNeeds();
  skippedNative['native-e2e-playwright'] = { result: 'skipped' };
  result = evaluateRequiredChecks({
    eventName: 'pull_request',
    repositoryIsFork: true,
    needs: skippedNative,
  });
  assert.ok(result.errors.some((error) => error.includes('native-e2e-playwright')));

  // Fork PRs may not silently skip both dependency-audit alternatives.
  const missingAudit = makeNeeds();
  missingAudit['dependency-audit-npm'] = { result: 'skipped' };
  result = evaluateRequiredChecks({
    eventName: 'pull_request',
    repositoryIsFork: true,
    needs: missingAudit,
  });
  assert.ok(result.errors.some((error) => error.includes('dependency-audit-npm')));

  // Non-fork PRs must use Dependency Review, not the fork-safe fallback.
  const normalPr = makeNeeds();
  normalPr['dependency-audit-npm'] = { result: 'skipped' };
  normalPr['dependency-review'] = { result: 'success' };
  result = evaluateRequiredChecks({
    eventName: 'pull_request',
    repositoryIsFork: false,
    needs: normalPr,
  });
  assert.equal(result.errors.length, 0, result.errors.join('\n'));

  // Path-filtered skips are accepted only when the corresponding output is false.
  const docsOnly = makeNeeds({
    frontend: 'false',
    backend: 'false',
    kds: 'false',
    db: 'false',
    uninstaller: 'false',
    docs: 'true',
  });
  docsOnly['dependency-audit-npm'] = { result: 'skipped' };
  docsOnly['dependency-review'] = { result: 'skipped' };
  docsOnly['linux-baseline'] = { result: 'skipped' };
  docsOnly['linux-tests'] = { result: 'skipped' };
  docsOnly['e2e-playwright'] = { result: 'success' };
  docsOnly['native-e2e-playwright'] = { result: 'skipped' };
  docsOnly['windows-tooling'] = { result: 'skipped' };
  docsOnly['docs-checks'] = { result: 'success' };
  result = evaluateRequiredChecks({
    eventName: 'push',
    repositoryIsFork: true,
    needs: docsOnly,
  });
  assert.equal(result.errors.length, 0, result.errors.join('\n'));

  // The always-running Playwright umbrella gate succeeds after validating that
  // workers were skipped intentionally for a docs-only push.

  // A cancelled check is not equivalent to an intentionally skipped check.
  const cancelled = makeNeeds();
  cancelled['linux-baseline'] = { result: 'cancelled' };
  result = evaluateRequiredChecks({
    eventName: 'pull_request',
    repositoryIsFork: true,
    needs: cancelled,
  });
  assert.ok(result.errors.some((error) => error.includes('linux-baseline')));

  // Missing outputs or a failed path-filter job fail closed.
  const noChanges = makeNeeds();
  noChanges.changes = { result: 'failure', outputs: {} };
  result = evaluateRequiredChecks({
    eventName: 'pull_request',
    repositoryIsFork: true,
    needs: noChanges,
  });
  assert.ok(result.errors.some((error) => error.includes('changes')));

  // A changed uninstaller path requires its Windows suite.
  const changedUninstaller = makeNeeds({
    frontend: 'false',
    backend: 'false',
    kds: 'false',
    db: 'false',
    uninstaller: 'true',
    docs: 'false',
  });
  changedUninstaller['dependency-audit-npm'] = { result: 'skipped' };
  changedUninstaller['dependency-review'] = { result: 'skipped' };
  changedUninstaller['windows-uninstaller'] = { result: 'skipped' };
  changedUninstaller['linux-baseline'] = { result: 'skipped' };
  changedUninstaller['linux-tests'] = { result: 'skipped' };
  changedUninstaller['e2e-playwright'] = { result: 'success' };
  changedUninstaller['native-e2e-playwright'] = { result: 'skipped' };
  changedUninstaller['windows-tooling'] = { result: 'skipped' };
  changedUninstaller['docs-checks'] = { result: 'skipped' };
  result = evaluateRequiredChecks({
    eventName: 'push',
    repositoryIsFork: true,
    needs: changedUninstaller,
  });
  assert.ok(result.errors.some((error) => error.includes('windows-uninstaller')));

  console.log('Required Checks Gate unit tests passed (9 scenarios).');
}

run();
