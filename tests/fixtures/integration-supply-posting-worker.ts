/**
 * Independent HTTP server process for the cross-process supply posting test.
 * The parent owns the database fixture and all assertions.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('node:fs');
const path = require('node:path');

const dataDir = process.env.FLO_KOFFEIN_TEST_DATA_DIR;
if (!dataDir || !process.env.FLO_E2E_DB_PATH) {
  throw new Error('Shared test database paths are required');
}

Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: true,
        getPath: () => dataDir,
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'koffein-cross-process-test-secret';

const [workerId, barrierDir, supplyId, bodyJson, idempotencyKey, apiKey] =
  process.argv.slice(2);
const dbModule = require('../../main/db');
const { startServer, stopServer } = require('../../main/server');
const { getServerPort } = require('../../main/server-state');

function waitForGoFile() {
  const started = Date.now();
  while (!fs.existsSync(path.join(barrierDir, 'go')) && Date.now() - started < 30_000) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  if (!fs.existsSync(path.join(barrierDir, 'go'))) {
    throw new Error('Timed out waiting for the parent process barrier');
  }
}

async function main() {
  let serverStarted = false;
  try {
    dbModule.initDatabase();
    await startServer();
    serverStarted = true;
    const port = getServerPort();
    fs.writeFileSync(
      path.join(barrierDir, workerId + '.ready'),
      JSON.stringify({ workerId, port }),
    );
    waitForGoFile();

    const body = JSON.parse(bodyJson);
    const response = await fetch(
      `http://127.0.0.1:${port}/api/integrations/v1/supplies/${encodeURIComponent(supplyId)}/movements`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(body),
      },
    );
    const text = await response.text();
    const result = {
      workerId,
      port,
      status: response.status,
      replayed: response.headers.get('Idempotent-Replayed') === 'true',
      body: text ? JSON.parse(text) : null,
    };
    process.stdout.write('KOFFEIN_WORKER_RESULT=' + JSON.stringify(result) + '\n');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    if (serverStarted) {
      try {
        await stopServer();
      } catch (error) {
        console.error(error);
        process.exitCode = 1;
      }
    }
    try {
      dbModule.closeDatabase();
    } catch {}
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
