#!/usr/bin/env node

'use strict';

// node-gyp currently pipes the response body into tar's Writable stream API.
// tar 8 removed that API. This narrowly ports node-gyp's header-download path
// to tar 8's input iterator API until node-gyp publishes its upstream fix.
// Fail closed if an unknown node-gyp source layout is installed.

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const lockPath = path.join(root, 'package-lock.json');
const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
const packages = lock.packages || {};
const nodeGypPaths = Object.keys(packages).filter(
  (entry) => entry === 'node_modules/node-gyp' || entry.endsWith('/node_modules/node-gyp'),
);

if (nodeGypPaths.length === 0) {
  throw new Error('[patch-node-gyp-tar8] No locked node-gyp package was found.');
}

const oldImport = "const { Transform, promises: { pipeline } } = require('stream')";
const newImport = "const { Transform, promises: { finished, pipeline } } = require('stream')";
const oldExtract = [
  '              tar.extract({',
  '                strip: 1,',
  '                cwd: tarExtractDir,',
  '                filter: isValid,',
  '                onwarn',
  '              })',
].join('\n');
const newExtract = [
  '              async (source) => {',
  '                // tar 8 consumes an async iterable instead of a writable stream.',
  '                await tar.extract({',
  '                  input: source.iterator({ destroyOnReturn: false }),',
  '                  strip: 1,',
  '                  cwd: tarExtractDir,',
  '                  filter: isValid,',
  '                  onwarn',
  '                })',
  '                // Drain bytes after the archive trailer so the checksum is complete.',
  '                await finished(source.resume())',
  '              }',
].join('\n');

let patched = 0;
for (const packagePath of nodeGypPaths) {
  const packageDir = path.join(root, packagePath);
  const manifestPath = path.join(packageDir, 'package.json');
  const installPath = path.join(packageDir, 'lib', 'install.js');

  if (!fs.existsSync(manifestPath) || !fs.existsSync(installPath)) {
    throw new Error(`[patch-node-gyp-tar8] Incomplete node-gyp installation at ${packagePath}.`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  let source = fs.readFileSync(installPath, 'utf8');

  if (source.includes('input: source.iterator({ destroyOnReturn: false })') &&
      source.includes('await finished(source.resume())')) {
    console.log(`[patch-node-gyp-tar8] ${manifest.version} already adapted.`);
    continue;
  }

  if (!source.includes(oldImport) || !source.includes(oldExtract)) {
    throw new Error(
      `[patch-node-gyp-tar8] Unsupported node-gyp ${manifest.version}; review its tar download implementation before upgrading.`,
    );
  }

  source = source.replace(oldImport, newImport).replace(oldExtract, newExtract);
  fs.writeFileSync(installPath, source);
  patched++;
  console.log(`[patch-node-gyp-tar8] Adapted node-gyp ${manifest.version} at ${packagePath}.`);
}

console.log(`[patch-node-gyp-tar8] Complete; patched ${patched} package(s).`);
