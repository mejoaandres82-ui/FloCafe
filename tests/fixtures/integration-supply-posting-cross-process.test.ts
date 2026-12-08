/**
 * Cross-process HTTP acceptance test for Koffein's durable supply idempotency ledger.
 * Two independent FloCafe HTTP servers contend over one shared SQLite file.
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
process.env.PORT = String(30_000 + Math.floor(Math.random() * 10_000));

const { initTestDb, seedOwnerUser, now } = require('../helpers/test-setup');
const dbModule = require('../../main/db');
const { startServer, stopServer } = require('../../main/server');
const { getServerPort } = require('../../main/server-state');

function launchWorker(workerId, barrierDir, supplyId, body, idempotencyKey, apiKey) {
  const workerPath = path.join(__dirname, 'integration-supply-posting-worker.ts');
  const tsxLoader = pathToFileURL(require.resolve('tsx')).href;
  const registerTsx = path.resolve(__dirname, '..', 'register-tsx.cjs');
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'test',
    PORT: '0',
    FLO_E2E_DB_PATH: path.join(testDir, 'flo.db'),
    FLO_KOFFEIN_TEST_DATA_DIR: testDir,
    TSX_TSCONFIG_PATH: path.resolve(__dirname, '..', 'tsconfig.json'),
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
      JSON.stringify(body),
      idempotencyKey,
      apiKey,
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
  while (!predicate() && Date.now() - started < 30_000) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  assert.ok(predicate(), 'timed out waiting for ' + description);
}

async function awaitReady(workers, workerIds, barrierDir) {
  const readyPaths = workerIds.map((workerId) =>
    path.join(barrierDir, workerId + '.ready'),
  );
  waitUntil(
    () =>
      readyPaths.every((readyPath) => fs.existsSync(readyPath)) ||
      workers.some((worker) => worker.hasClosed()),
    'independent HTTP workers to become ready',
  );

  if (!readyPaths.every((readyPath) => fs.existsSync(readyPath))) {
    const outcomes = await Promise.all(workers.map((worker) => worker.completed));
    assert.fail(
      'worker failed before HTTP readiness: ' +
        outcomes.map((result) => result.stderr || result.stdout).join('\n'),
    );
  }

  return readyPaths.map((readyPath) => JSON.parse(fs.readFileSync(readyPath, 'utf8')));
}

function readWorkerResult(outcome) {
  assert.equal(outcome.code, 0, 'worker exited cleanly; stderr: ' + outcome.stderr);
  const marker = outcome.stdout
    .split(/\r?\n/)
    .find((line) => line.startsWith('KOFFEIN_WORKER_RESULT='));
  assert.ok(marker, 'worker returned a result marker; stdout: ' + outcome.stdout);
  return JSON.parse(marker.slice('KOFFEIN_WORKER_RESULT='.length));
}

async function main() {
  let db;
  let parentServerStarted = false;
  const workers = [];
  try {
    db = initTestDb();
    const owner = seedOwnerUser(db);
    dbModule.upsertSettings({
      country: 'MX',
      currency: 'MXN',
      currency_symbol: '$',
      timezone: 'America/Mexico_City',
      business_name: 'Koffein Cross-process HTTP Acceptance',
      onboarding_completed: 'true',
    });

    const supplyId = 'supply-process-test';
    db.prepare(
      'INSERT INTO supplies (id, name, base_unit, stock_quantity, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(supplyId, 'Koffein Cross-process Test', 'ml', 0, now(), now());

    // Provision a real least-privilege API key through FloCafe's authenticated staff API.
    await startServer();
    parentServerStarted = true;
    const parentBase = `http://127.0.0.1:${getServerPort()}`;
    async function staff(method, url, body) {
      const response = await fetch(parentBase + '/api/integrations' + url, {
        method,
        headers: {
          Authorization: `Bearer ${owner.token}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    }

    const enabled = await staff('PUT', '/settings', { api_enabled: true });
    assert.equal(enabled.status, 200, 'integration API is enabled');
    const keyResponse = await staff('POST', '/keys', {
      label: 'Koffein cross-process acceptance',
      external_system: 'koffein',
      scopes: ['supplies:write'],
    });
    assert.equal(keyResponse.status, 201, 'least-privilege integration key is created');
    const apiKey = keyResponse.body.secret;
    assert.equal(typeof apiKey, 'string');
    assert.ok(apiKey.length > 20);
    await stopServer();
    parentServerStarted = false;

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

    // Each worker opens its own SQLite connection and starts its own HTTP server.
    workers.push(
      launchWorker('process-a', barrierDir, supplyId, body, idempotencyKey, apiKey),
      launchWorker('process-b', barrierDir, supplyId, body, idempotencyKey, apiKey),
    );
    const ready = await awaitReady(workers, ['process-a', 'process-b'], barrierDir);
    assert.notEqual(ready[0].port, ready[1].port, 'the workers bind independent HTTP ports');

    fs.writeFileSync(path.join(barrierDir, 'go'), 'start');
    const results = (await Promise.all(workers.map((worker) => worker.completed))).map(readWorkerResult);

    assert.deepEqual(results.map((result) => result.status), [201, 201]);
    assert.equal(results.filter((result) => result.replayed).length, 1);
    assert.deepEqual(results[0].body, results[1].body);

    // Reuse the key with a different body through a third independent HTTP process.
    const conflictBarrier = path.join(testDir, 'conflict-barrier');
    fs.mkdirSync(conflictBarrier, { recursive: true });
    const conflictWorker = launchWorker(
      'process-conflict',
      conflictBarrier,
      supplyId,
      { ...body, quantity: 26 },
      idempotencyKey,
      apiKey,
    );
    workers.push(conflictWorker);
    const conflictReady = await awaitReady([conflictWorker], ['process-conflict'], conflictBarrier);
    assert.equal(typeof conflictReady[0].port, 'number');
    fs.writeFileSync(path.join(conflictBarrier, 'go'), 'start');
    const conflict = readWorkerResult(await conflictWorker.completed);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'idempotency_conflict');

    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM integration_supply_postings WHERE external_system = ? AND idempotency_key = ?')
        .get('koffein', idempotencyKey).n,
      1,
      'one durable idempotency ledger row is committed',
    );
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get(supplyId).n,
      1,
      'exactly one stock movement is committed',
    );
    assert.equal(
      db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get(supplyId).stock_quantity,
      25,
      'stock is incremented once',
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'supply.integration_movement_posted'")
        .get().n,
      1,
      'one audit event is committed',
    );
    assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
    assert.deepEqual(db.pragma('foreign_key_check'), []);

    console.log('Koffein cross-process HTTP + SQLite idempotency acceptance passed.');
  } finally {
    if (parentServerStarted) {
      try {
        await stopServer();
      } catch {}
    }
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
