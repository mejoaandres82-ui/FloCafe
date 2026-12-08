/**
 * Cross-process SQLite acceptance test for Koffein's durable supply idempotency ledger.
 * This lives in tests/fixtures and is invoked by test:integration-supply-posting.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-koffein-cross-process-'));
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: true,
        getPath: () => testDir,
        getVersion: () => 'test',
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from('sealed:' + value, 'utf8'),
        decryptString: (value) => value.toString('utf8').slice('sealed:'.length),
      },
    };
  }
  return originalLoad.apply(this, arguments);
};

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'koffein-cross-process-test-secret';
process.env.FLO_E2E_DB_PATH = path.join(testDir, 'flo.db');

const { initTestDb, seedOwnerUser, now } = require('../helpers/test-setup');
const dbModule = require('../../main/db');

function launchWorker(workerId, barrierDir, supplyId, ownerUserId, body, idempotencyKey) {
  const workerPath = path.join(__dirname, 'integration-supply-posting-worker.ts');
  const tsxLoader = pathToFileURL(require.resolve('tsx')).href;
  const registerTsx = path.resolve(__dirname, '..', 'register-tsx.cjs');
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'test',
    FLO_E2E_DB_PATH: path.join(testDir, 'flo.db'),
    FLO_KOFFEIN_TEST_DATA_DIR: testDir,
  };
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
      idempotencyKey,
    ],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stdout = '';
  let stderr = '';
  let closed = false;
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      closed = true;
      resolve({ code, signal, stdout, stderr });
    });
  });

  return { child, completed, hasClosed: () => closed };
}

function waitUntil(predicate, description) {
  const started = Date.now();
  while (!predicate() && Date.now() - started < 20_000) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  assert.ok(predicate(), 'timed out waiting for ' + description);
}

async function main() {
  let db;
  const workers = [];
  try {
    db = initTestDb();
    const owner = seedOwnerUser(db);
    dbModule.upsertSettings({
      country: 'MX',
      currency: 'MXN',
      currency_symbol: '$',
      timezone: 'America/Mexico_City',
      business_name: 'Koffein Cross-process Acceptance',
      onboarding_completed: 'true',
    });

    const supplyId = 'supply-process-test';
    db.prepare(
      'INSERT INTO supplies (id, name, base_unit, stock_quantity, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(supplyId, 'Koffein Cross-process Test', 'ml', 0, now(), now());

    const body = {
      movement_type: 'receive',
      quantity: 25,
      unit: 'ml',
      currency: 'MXN',
      total_cost_minor: 500,
    };
    const idempotencyKey = 'process-supply-001';
    const barrierDir = path.join(testDir, 'barrier');
    fs.mkdirSync(barrierDir, { recursive: true });

    workers.push(
      launchWorker('process-a', barrierDir, supplyId, owner.userId, body, idempotencyKey),
      launchWorker('process-b', barrierDir, supplyId, owner.userId, body, idempotencyKey),
    );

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

    console.log('Koffein cross-process SQLite idempotency acceptance passed.');
  } finally {
    for (const worker of workers) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        worker.child.kill();
      }
    }
    try {
      dbModule.closeDatabase();
    } catch {}
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {}
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
