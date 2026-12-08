const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

/**
 * Exercise the durable posting ledger from two independent Electron processes.
 * The caller owns the disposable SQLite database and removes its temp directory.
 */
async function runCrossProcessSupplyPostingAcceptance({
  db,
  testDir,
  ownerUserId,
  now,
}: {
  db: any;
  testDir: string;
  ownerUserId: string;
  now: () => string;
}) {
  const supplyId = 'supply-process-test';
  db.prepare(`
    INSERT INTO supplies (
      id, name, base_unit, stock_quantity, is_active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, ?, ?)
  `).run(supplyId, 'Koffein Cross-process Test', 'ml', 0, now(), now());

  const body = {
    movement_type: 'receive',
    quantity: 25,
    unit: 'ml',
    currency: 'MXN',
    total_cost_minor: 500,
  };
  const barrierDir = path.join(testDir, 'cross-process-barrier');
  fs.mkdirSync(barrierDir, { recursive: true });
  const workerPath = path.join(__dirname, 'integration-supply-posting-worker.ts');
  const tsxLoader = pathToFileURL(require.resolve('tsx')).href;
  const registerTsx = path.resolve(__dirname, '..', 'register-tsx.cjs');
  const workerEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'test',
    FLO_E2E_DB_PATH: path.join(testDir, 'flo.db'),
    FLO_KOFFEIN_TEST_DATA_DIR: testDir,
  };

  function launchWorker(workerId: string) {
    const child = spawn(
      process.execPath,
      [
        '--import',
        tsxLoader,
        '-r',
        registerTsx,
        workerPath,
        workerId,
        barrierDir,
        supplyId,
        ownerUserId,
        JSON.stringify(body),
        'process-supply-001',
      ],
      { env: workerEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    let closed = false;
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const completed = new Promise<{
      code: number | null;
      signal: string | null;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        closed = true;
        resolve({ code, signal, stdout, stderr });
      });
    });
    return {
      child,
      completed,
      hasClosed: () => closed,
    };
  }

  function waitUntil(predicate: () => boolean, description: string) {
    const started = Date.now();
    while (!predicate() && Date.now() - started < 20_000) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    assert.ok(predicate(), 'timed out waiting for ' + description);
  }

  const workers = [launchWorker('process-a'), launchWorker('process-b')];
  try {
    const readyPaths = ['process-a', 'process-b'].map((workerId) =>
      path.join(barrierDir, workerId + '.ready'),
    );
    waitUntil(
      () =>
        readyPaths.every((readyPath) => fs.existsSync(readyPath)) ||
        workers.some((worker) => worker.hasClosed()),
      'both independent SQLite workers to initialize',
    );
    if (!readyPaths.every((readyPath) => fs.existsSync(readyPath))) {
      const outcomes = await Promise.all(workers.map((worker) => worker.completed));
      assert.fail(
        'worker failed before the race: ' +
          outcomes.map((result) => result.stderr || result.stdout).join('\n'),
      );
    }

    fs.writeFileSync(path.join(barrierDir, 'go'), 'start');
    const outcomes = await Promise.all(workers.map((worker) => worker.completed));
    const results = outcomes.map((outcome) => {
      assert.equal(outcome.code, 0, 'worker exited cleanly; stderr: ' + outcome.stderr);
      const marker = outcome.stdout
        .split(/\r?\n/)
        .find((line) => line.startsWith('KOFFEIN_WORKER_RESULT='));
      assert.ok(marker, 'worker returned a result marker; stdout: ' + outcome.stdout);
      return JSON.parse(marker.slice('KOFFEIN_WORKER_RESULT='.length));
    });

    assert.deepEqual(results.map((result) => result.status), [201, 201]);
    assert.equal(results.filter((result) => result.replayed).length, 1);
    assert.deepEqual(results[0].body, results[1].body);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get(supplyId).n,
      1,
    );
    assert.equal(
      db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get(supplyId)
        .stock_quantity,
      25,
    );
  } finally {
    for (const worker of workers) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        worker.child.kill();
      }
    }
  }
}

module.exports = { runCrossProcessSupplyPostingAcceptance };
