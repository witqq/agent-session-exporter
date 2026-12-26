import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';

function stopped(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function cleanup(dir) {
  // Keep the marker discoverable until the last heavy file is gone.
  const options = { recursive: true, force: true, maxRetries: 3 };
  rmSync(join(dir, 'work'), options);
  rmSync(dir, options);
}

// npm and tar can outlive the check. Only reap a marked directory when the
// local process and its POSIX group are both gone. Keep uncertain owners.
function reap(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\.checking-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const dir = join(root, entry.name);
    const marker = join(dir, '.package-check.json');
    let owner;
    try {
      if (!lstatSync(marker).isFile()) continue;
      owner = JSON.parse(readFileSync(marker, 'utf8'));
    } catch {
      continue;
    }
    if (
      owner?.dir !== dir ||
      owner.host !== hostname() ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid < 1 ||
      !Number.isSafeInteger(owner.group) ||
      owner.group <= 1 ||
      !stopped(owner.pid) ||
      !stopped(-owner.group)
    )
      continue;
    cleanup(dir);
  }
}

function processGroup() {
  if (process.platform === 'win32') return null;
  try {
    return Number(
      execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }),
    );
  } catch {
    return null;
  }
}

export async function checkPackage(root, verify) {
  mkdirSync(root, { recursive: true });
  if (realpathSync(root) !== resolve(root)) throw new Error('Expected a local package directory');
  reap(root);
  const dir = mkdtempSync(join(root, '.checking-'));
  const record = 'candidate-evidence.json';
  let result;
  let bytes;
  try {
    writeFileSync(
      join(dir, '.package-check.json'),
      JSON.stringify({
        dir,
        host: hostname(),
        pid: process.pid,
        group: processGroup(),
      }),
      { flag: 'wx' },
    );
    const work = join(dir, 'work');
    mkdirSync(work);
    result = await verify(work);
    const { filename, sha256 } = result.tarball;
    if (
      basename(filename) !== filename ||
      !filename.endsWith('.tgz') ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      !/^[a-f0-9]{40,64}$/.test(result.sourceRevision)
    ) {
      throw new Error('Invalid package identity');
    }
    // Publish only the archive and the record. An identical check on the
    // same source can reuse its immutable result, even if both finish together.
    // Include the verification environment (such as peer versions), but
    // never the random path of this invocation.
    result.tarball.path = filename;
    const identity = createHash('sha256').update(JSON.stringify(result)).digest('hex');
    const target = join(root, 'candidate-' + identity);
    const output = join(work, 'accepted');
    mkdirSync(output);
    const archive = join(output, filename);
    renameSync(join(work, filename), archive);
    result.tarball.path = join(target, filename);
    bytes = JSON.stringify(result, null, 2) + '\n';
    writeFileSync(join(output, record), bytes);
    try {
      renameSync(output, target);
    } catch (error) {
      if (
        !['ENOTEMPTY', 'EEXIST'].includes(error.code) ||
        !lstatSync(target).isDirectory() ||
        !lstatSync(result.tarball.path).isFile() ||
        !lstatSync(join(target, record)).isFile() ||
        !readFileSync(archive).equals(readFileSync(result.tarball.path)) ||
        readFileSync(join(target, record), 'utf8') !== bytes
      )
        throw error;
    }
  } finally {
    cleanup(dir);
  }
  // A cleanup failure must leave the previous successful handoff in place.
  const pending = dir + '.json';
  writeFileSync(pending, bytes, { flag: 'wx' });
  try {
    renameSync(pending, join(root, record));
  } catch (error) {
    rmSync(pending, { force: true });
    throw error;
  }
  return result;
}
