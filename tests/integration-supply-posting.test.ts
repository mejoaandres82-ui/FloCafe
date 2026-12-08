/**
 * Disposable SQLite acceptance test for the Koffein atomic supply-posting
 * extension. Copied into FloCafe's tests/ folder by the upstream installer.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-koffein-supply-posting-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return {
      app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value: string) => Buffer.from('sealed:' + value, 'utf8'),
        decryptString: (value: Buffer) => value.toString('utf8').slice('sealed:'.length),
      },
    };
  }
  return originalLoad.apply(this, arguments as any);
};

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'koffein-supply-posting-test-secret';
process.env.FLO_E2E_DB_PATH = path.join(testDir, 'flo.db');
process.env.PORT = String(20_000 + Math.floor(Math.random() * 20_000));

const { initTestDb, seedOwnerUser, now } = require('./helpers/test-setup');
const dbModule = require('../main/db');
const { postSupplyMovement } = require('../main/services/integrations/supply-postings');
const { IntegrationError } = require('../main/services/integrations/errors');
const { startServer, stopServer } = require('../main/server');
const { getServerPort } = require('../main/server-state');

let db: any;
let owner: any;

function context(key: string, body: Record<string, unknown>, apiKeyId = 'api-key-original') {
  return {
    req: {
      method: 'POST',
      path: '/supplies/supply-koffein-test/movements',
      body,
    },
    key: { id: apiKeyId, externalSystem: 'koffein' },
    userId: owner.userId,
    idempotencyKey: key,
  };
}

function call(key: string, body: Record<string, unknown>, apiKeyId?: string) {
  return postSupplyMovement(context(key, body, apiKeyId), 'supply-koffein-test', body);
}

function expectIntegrationError(fn: () => unknown, statusCode: number, code: string) {
  let caught: any = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'expected IntegrationError ' + code);
  assert.ok(caught instanceof IntegrationError, 'error must use FloCafe IntegrationError');
  assert.equal(caught.statusCode, statusCode);
  assert.equal(caught.code, code);
}

async function main() {
  let serverStarted = false;
  try {
    db = initTestDb();
    owner = seedOwnerUser(db);
    dbModule.upsertSettings({
      country: 'MX',
      currency: 'MXN',
      currency_symbol: '$',
      timezone: 'America/Mexico_City',
      business_name: 'Koffein Atomic Supply Test',
      onboarding_completed: 'true',
    });

    db.prepare(`
      INSERT INTO supplies (id, name, base_unit, stock_quantity, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `).run('supply-koffein-test', 'Koffein Test Coffee', 'g', 0, now(), now());

    const receipt = {
      movement_type: 'receive',
      quantity: 250,
      unit: 'g',
      currency: 'MXN',
      total_cost_minor: 12345,
    };

    // First request writes exactly one movement and its durable response.
    const first = call('receipt-001', receipt);
    assert.equal(first.status, 201);
    assert.equal(first.replayed, false);
    assert.equal(first.body.movement.quantity_delta, 250);
    assert.equal(first.body.movement.unit, 'g');
    assert.equal(first.body.movement.reference_type, 'integration_supply_posting');
    assert.equal(first.body.movement.reference_id, 'koffein:receipt-001');
    assert.equal(
      db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get('supply-koffein-test')
        .stock_quantity,
      250,
    );
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get('supply-koffein-test').n,
      1,
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM integration_supply_postings').get().n, 1);

    // Exact replay survives API-key rotation and mutable tenant/supply metadata.
    db.prepare('UPDATE supplies SET base_unit = ? WHERE id = ?').run('kg', 'supply-koffein-test');
    dbModule.upsertSettings({ currency: 'USD' });
    const replay = call('receipt-001', receipt, 'api-key-after-rotation');
    assert.equal(replay.status, first.status);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.body, first.body);
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get('supply-koffein-test').n,
      1,
    );
    assert.equal(
      db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get('supply-koffein-test')
        .stock_quantity,
      250,
    );

    // Same key + different payload is a hard conflict, never a second movement.
    expectIntegrationError(
      () => call('receipt-001', { ...receipt, quantity: 251 }),
      409,
      'idempotency_conflict',
    );
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get('supply-koffein-test').n,
      1,
    );

    // A missing/deleted supply is a clear 404 and leaves no durable claim.
    dbModule.upsertSettings({ currency: 'MXN' });
    expectIntegrationError(
      () =>
        postSupplyMovement(context('missing-supply-001', receipt), 'missing-supply-id', receipt),
      404,
      'supply_not_found',
    );
    assert.equal(
      db
        .prepare(`SELECT COUNT(*) AS n FROM integration_supply_postings
      WHERE external_system = 'koffein' AND idempotency_key = 'missing-supply-001'`)
        .get().n,
      0,
    );
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get('supply-koffein-test').n,
      1,
    );

    // A failed unit validation rolls back the durable claim and stock operation.
    dbModule.upsertSettings({ currency: 'MXN' });
    const wrongUnit = { ...receipt, quantity: 10, total_cost_minor: 500 };
    expectIntegrationError(() => call('wrong-unit-001', wrongUnit), 422, 'supply_unit_mismatch');
    assert.equal(
      db
        .prepare(`SELECT COUNT(*) AS n FROM integration_supply_postings
      WHERE external_system = 'koffein' AND idempotency_key = 'wrong-unit-001'`)
        .get().n,
      0,
    );
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get('supply-koffein-test').n,
      1,
    );

    // Currency mismatch is a definite pre-write refusal and also rolls back claim.
    db.prepare('UPDATE supplies SET base_unit = ? WHERE id = ?').run('g', 'supply-koffein-test');
    dbModule.upsertSettings({ currency: 'USD' });
    expectIntegrationError(
      () => call('wrong-currency-001', { ...receipt, currency: 'MXN', quantity: 5 }),
      422,
      'currency_mismatch',
    );
    assert.equal(
      db
        .prepare(`SELECT COUNT(*) AS n FROM integration_supply_postings
      WHERE external_system = 'koffein' AND idempotency_key = 'wrong-currency-001'`)
        .get().n,
      0,
    );
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get('supply-koffein-test').n,
      1,
    );

    // Supplier return is a negative adjustment; its credit is audit evidence only.
    dbModule.upsertSettings({ currency: 'MXN' });
    const supplierReturn = {
      movement_type: 'adjustment',
      quantity: -25,
      unit: 'g',
      currency: 'MXN',
      credit_total_minor: 2500,
    };
    const returned = call('return-001', supplierReturn);
    assert.equal(returned.status, 201);
    assert.equal(returned.body.movement.movement_type, 'adjustment');
    assert.equal(returned.body.movement.quantity_delta, -25);
    assert.equal(returned.body.movement.total_cost, null);
    assert.equal(returned.body.movement.reference_id, 'koffein:return-001');
    assert.equal(
      db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get('supply-koffein-test')
        .stock_quantity,
      225,
    );
    assert.equal(
      db
        .prepare(`SELECT COUNT(*) AS n FROM audit_log
      WHERE action = 'supply.integration_movement_posted'`)
        .get().n,
      2,
    );

    // Inject an audit failure after stock movement creation. The outer
    // transaction must roll back the movement, stock delta and idempotency claim.
    db.exec(`
      CREATE TRIGGER fail_koffein_supply_audit
      BEFORE INSERT ON audit_log
      WHEN NEW.action = 'supply.integration_movement_posted'
      BEGIN
        SELECT RAISE(ABORT, 'forced Koffein audit failure');
      END;
    `);
    let auditFailure: any = null;
    try {
      call('audit-failure-001', { ...receipt, quantity: 10, total_cost_minor: 1000 });
    } catch (error) {
      auditFailure = error;
    }
    assert.ok(auditFailure, 'the injected audit failure must escape the service');
    db.exec('DROP TRIGGER fail_koffein_supply_audit');
    assert.equal(
      db
        .prepare(`SELECT COUNT(*) AS n FROM integration_supply_postings
      WHERE external_system = 'koffein' AND idempotency_key = 'audit-failure-001'`)
        .get().n,
      0,
    );
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get('supply-koffein-test').n,
      2,
    );
    assert.equal(
      db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get('supply-koffein-test')
        .stock_quantity,
      225,
    );

    // Unique references are an independent defense against double application.
    assert.equal(
      db
        .prepare(`SELECT COUNT(*) AS n FROM supply_movements
      WHERE reference_type = 'integration_supply_posting'`)
        .get().n,
      2,
    );

    // Exercise the real Express route, its least-privilege scope, the OpenAPI
    // capability handshake and same-key requests arriving concurrently.
    db.prepare(`
      INSERT INTO supplies (id, name, base_unit, stock_quantity, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `).run('supply-http-test', 'Koffein HTTP Test Milk', 'ml', 0, now(), now());

    await startServer();
    serverStarted = true;
    const base = `http://127.0.0.1:${getServerPort()}`;

    async function staff(method: string, url: string, body?: unknown) {
      const response = await fetch(base + '/api/integrations' + url, {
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

    async function createApiKey(label: string, scopes: string[]) {
      const result = await staff('POST', '/keys', {
        label,
        external_system: 'koffein',
        scopes,
      });
      assert.equal(result.status, 201, 'API key creation: ' + JSON.stringify(result.body));
      return result.body.secret as string;
    }

    async function integration(
      method: string,
      url: string,
      secret: string,
      body?: unknown,
      key?: string,
    ) {
      const response = await fetch(base + '/api/integrations/v1' + url, {
        method,
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
          ...(key ? { 'Idempotency-Key': key } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
        replayed: response.headers.get('Idempotent-Replayed') === 'true',
      };
    }

    const enable = await staff('PUT', '/settings', { api_enabled: true });
    assert.equal(enable.status, 200, 'enable integration API');

    const readOnlySecret = await createApiKey('Koffein read-only test', ['inventory:read']);
    const writerSecret = await createApiKey('Koffein supply writer test', ['supplies:write']);

    const openApi = await integration('GET', '/openapi.json', writerSecret);
    assert.equal(openApi.status, 200);
    const operation = openApi.body.paths['/supplies/{id}/movements'].post;
    assert.equal(operation['x-required-scope'], 'supplies:write');
    assert.equal(operation['x-idempotency-mode'], 'transactional-ledger-v1');
    assert.equal(operation['x-durable-ledger-reference'], 'integration_supply_posting');

    const httpReceipt = {
      movement_type: 'receive',
      quantity: 100,
      unit: 'ml',
      currency: 'MXN',
      total_cost_minor: 2000,
    };
    const denied = await integration(
      'POST',
      '/supplies/supply-http-test/movements',
      readOnlySecret,
      httpReceipt,
      'http-supply-001',
    );
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'missing_scope');
    assert.equal(
      db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get('supply-http-test')
        .stock_quantity,
      0,
    );

    const concurrent = await Promise.all([
      integration(
        'POST',
        '/supplies/supply-http-test/movements',
        writerSecret,
        httpReceipt,
        'http-supply-001',
      ),
      integration(
        'POST',
        '/supplies/supply-http-test/movements',
        writerSecret,
        httpReceipt,
        'http-supply-001',
      ),
    ]);
    assert.equal(concurrent[0].status, 201);
    assert.equal(concurrent[1].status, 201);
    assert.equal(concurrent.filter((item) => item.replayed).length, 1);
    assert.deepEqual(concurrent[0].body, concurrent[1].body);
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get('supply-http-test').n,
      1,
    );
    assert.equal(
      db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get('supply-http-test')
        .stock_quantity,
      100,
    );

    const httpMissingSupply = await integration(
      'POST',
      '/supplies/no-such-supply/movements',
      writerSecret,
      httpReceipt,
      'http-missing-supply-001',
    );
    assert.equal(httpMissingSupply.status, 404);
    assert.equal(httpMissingSupply.body.error.code, 'supply_not_found');

    const httpConflict = await integration(
      'POST',
      '/supplies/supply-http-test/movements',
      writerSecret,
      { ...httpReceipt, quantity: 101 },
      'http-supply-001',
    );
    assert.equal(httpConflict.status, 409);
    assert.equal(httpConflict.body.error.code, 'idempotency_conflict');
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
        .get('supply-http-test').n,
      1,
    );
    assert.equal(
      db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get('supply-http-test')
        .stock_quantity,
      100,
    );

    // Repeat the idempotency race from two independent Electron processes.
    const processSupplyId = 'supply-process-test';
    db.prepare(`
      INSERT INTO supplies (
        id, name, base_unit, stock_quantity, is_active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?)
    `).run(processSupplyId, 'Koffein Cross-process Test', 'ml', 0, now(), now());

    const processBody = {
      movement_type: 'receive',
      quantity: 25,
      unit: 'ml',
      currency: 'MXN',
      total_cost_minor: 500,
    };
    const barrierDir = path.join(testDir, 'cross-process-barrier');
    fs.mkdirSync(barrierDir, { recursive: true });
    const workerPath = path.join(
      __dirname,
      'fixtures',
      'integration-supply-posting-worker.ts',
    );
    const tsxLoader = pathToFileURL(require.resolve('tsx')).href;
    const registerTsx = path.resolve(__dirname, 'register-tsx.cjs');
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
          processSupplyId,
          owner.userId,
          JSON.stringify(processBody),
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

    const processWorkers = [
      launchWorker('process-a'),
      launchWorker('process-b'),
    ];
    try {
      const readyPaths = ['process-a', 'process-b'].map((workerId) =>
        path.join(barrierDir, workerId + '.ready'),
      );
      waitUntil(
        () =>
          readyPaths.every((readyPath) => fs.existsSync(readyPath)) ||
          processWorkers.some((worker) => worker.hasClosed()),
        'both independent SQLite workers to initialize',
      );
      assert.ok(
        readyPaths.every((readyPath) => fs.existsSync(readyPath)),
        'both worker processes initialized before the race: ' +
          processWorkers.map((worker) => worker.hasClosed()).join(', '),
      );
      fs.writeFileSync(path.join(barrierDir, 'go'), 'start');
      const processResults = await Promise.all(
        processWorkers.map((worker) => worker.completed),
      );
      for (const result of processResults) {
        assert.equal(
          result.code,
          0,
          'worker exited cleanly; stderr: ' + result.stderr,
        );
        const marker = result.stdout
          .split(/\r?\n/)
          .find((line) => line.startsWith('KOFFEIN_WORKER_RESULT='));
        assert.ok(
          marker,
          'worker returned a result marker; stdout: ' + result.stdout,
        );
      }
      const parsedResults = processResults.map((result) => {
        const marker = result.stdout
          .split(/\r?\n/)
          .find((line) => line.startsWith('KOFFEIN_WORKER_RESULT='))!;
        return JSON.parse(marker.slice('KOFFEIN_WORKER_RESULT='.length));
      });
      assert.deepEqual(
        parsedResults.map((result) => result.status),
        [201, 201],
      );
      assert.equal(
        parsedResults.filter((result) => result.replayed).length,
        1,
      );
      assert.deepEqual(parsedResults[0].body, parsedResults[1].body);
      assert.equal(
        db
          .prepare('SELECT COUNT(*) AS n FROM supply_movements WHERE supply_id = ?')
          .get(processSupplyId).n,
        1,
      );
      assert.equal(
        db
          .prepare('SELECT stock_quantity FROM supplies WHERE id = ?')
          .get(processSupplyId).stock_quantity,
        25,
      );
    } finally {
      for (const worker of processWorkers) {
        if (
          worker.child.exitCode === null &&
          worker.child.signalCode === null
        ) {
          worker.child.kill();
        }
      }
    }
    console.log(
      'Koffein supply posting acceptance passed (SQLite, HTTP, idempotency, rollback).',
    );
  } finally {
    if (serverStarted) {
      try {
        await stopServer();
      } catch {}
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
  .catch((error: any) => {
    console.error(error);
    process.exit(1);
  });
