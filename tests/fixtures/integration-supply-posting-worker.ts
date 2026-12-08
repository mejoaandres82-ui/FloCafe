/**
 * Child process for the cross-process supply idempotency acceptance test.
 * This is a fixture, not a standalone test: the parent owns assertions/cleanup.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('node:fs');
const path = require('node:path');

const dataDir = process.env.FLO_KOFFEIN_TEST_DATA_DIR;
if (!dataDir || !process.env.FLO_E2E_DB_PATH) {
  throw new Error('Shared test database paths are required');
}

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: true,
        getPath: () => dataDir,
        getVersion: () => 'test',
      },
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'koffein-supply-posting-test-secret';

const [workerId, barrierDir, supplyId, actorUserId, bodyJson, idempotencyKey] =
  process.argv.slice(2);
const dbModule = require('../../main/db');
const { postSupplyMovement } = require('../../main/services/integrations/supply-postings');

function waitForGoFile() {
  const started = Date.now();
  while (!fs.existsSync(path.join(barrierDir, 'go')) && Date.now() - started < 20_000) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  if (!fs.existsSync(path.join(barrierDir, 'go'))) {
    throw new Error('Timed out waiting for the parent process barrier');
  }
}

try {
  dbModule.initDatabase();
  fs.writeFileSync(path.join(barrierDir, workerId + '.ready'), 'ready');
  waitForGoFile();

  const body = JSON.parse(bodyJson);
  const reply = postSupplyMovement(
    {
      req: {
        method: 'POST',
        path: '/supplies/' + supplyId + '/movements',
        body,
      },
      key: {
        id: 'api-key-' + workerId,
        externalSystem: 'koffein',
      },
      userId: actorUserId,
      idempotencyKey,
    },
    supplyId,
    body,
  );

  process.stdout.write(
    'KOFFEIN_WORKER_RESULT=' +
      JSON.stringify({ workerId, status: reply.status, replayed: reply.replayed, body: reply.body }) +
      '\n',
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  try {
    dbModule.closeDatabase();
  } catch {}
}
