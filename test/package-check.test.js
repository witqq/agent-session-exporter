import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { checkPackage } from '../scripts/package-check-workspace.mjs';

test('cleanup preserves concurrent and accepted packages and recovers interrupted checks', async () => {
  const parent = resolve('test-results');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'package-test-'));
  const filename = 'fixture.tgz';
  const verify = async (dir) => {
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, filename), 'accepted');
    return {
      sourceRevision: 'a'.repeat(40),
      sourceDirty: false,
      tarball: { filename, sha256: 'b'.repeat(64) },
    };
  };
  try {
    const unknown = join(root, '.checking-123456');
    mkdirSync(unknown);
    const first = await checkPackage(root, verify);
    await assert.rejects(
      checkPackage(root, async (active) => {
        await verify(active);
        await checkPackage(root, verify);
        assert.ok(existsSync(join(active, 'node_modules')));
        throw new Error('installation failed');
      }),
      /installation failed/,
    );
    if (process.platform !== 'win32') {
      const url = pathToFileURL(resolve('scripts/package-check-workspace.mjs'));
      const crash = `import { checkPackage } from ${JSON.stringify(url.href)};
        await checkPackage(process.argv[1], async (dir) => {
          process.kill(process.pid, 'SIGKILL');
        });`;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', crash, root], {
        detached: true,
      });
      assert.equal(child.signal, 'SIGKILL');
      assert.equal(readdirSync(root).length, 4);
    }
    const next = await checkPackage(root, verify);
    assert.equal(next.tarball.path, first.tarball.path);
    assert.equal(readFileSync(first.tarball.path, 'utf8'), 'accepted');
    assert.ok(existsSync(unknown));
    assert.equal(readdirSync(root).length, 3);
    const record = JSON.parse(readFileSync(join(root, 'candidate-evidence.json'), 'utf8'));
    assert.deepEqual(record, first);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
