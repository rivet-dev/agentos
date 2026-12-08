import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import { startDockerFixture, type DockerFixture } from '@rivet-dev/agentos-test-harness';
import { payload, quote, withVm } from './fixtures/protocol-harness';

// Real OpenSSH runs in a pinned Docker image (fixtures/docker/sshd), never raw
// on the host. The host directory is mounted at REMOTE_DIRECTORY and served as
// user `agentos`, which carries this process's uid/gid.
const REMOTE_DIRECTORY = '/srv/fixture';

describe('curl real libssh2 SFTP/SCP parity', () => {
  let directory: string, port: number, fingerprint: string;
  let server: DockerFixture | undefined;
  let files: Record<string, Uint8Array>;
  const username = 'agentos';
  const url = (scheme: string, file: string) => `${scheme}://127.0.0.1:${port}${REMOTE_DIRECTORY}/${file}`;
  const auth = () => `--user ${quote(username + ':')} --key /tmp/client_key --pubkey /tmp/client_key.pub --hostpubsha256 ${quote(fingerprint)}`;
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'agentos-curl-ssh-'));
    writeFileSync(join(directory, 'payload'), payload);
    server = await startDockerFixture({
      context: resolve(import.meta.dirname, 'fixtures/docker/sshd'),
      label: 'sshd',
      command: ['fixture-sshd'],
      env: { FIXTURE_UID: String(process.getuid!()), FIXTURE_GID: String(process.getgid!()) },
      mounts: [{ source: directory, target: REMOTE_DIRECTORY }],
      publish: [{ port: 22 }],
      // Readiness only needs the server's SSH banner; every guest test below
      // verifies the pinned host key itself.
      ready: fixture => sshBanner(fixture.hostPort(22)),
    });
    port = server.hostPort(22);
    const publicKey = readFileSync(join(directory, 'host_key.pub'), 'utf8').trim().split(/\s+/)[1];
    fingerprint = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('base64');
    files = {'payload': payload, 'client_key': readFileSync(join(directory, 'client_key')), 'client_key.pub': readFileSync(join(directory, 'client_key.pub'))};
  }, 10 * 60_000);
  afterAll(async () => { try { await server?.stop(); } finally { if (directory) rmSync(directory, {recursive: true, force: true}); } });
  for (const scheme of ['sftp', 'scp']) {
    it(`${scheme} downloads and uploads exact bytes with verified host key`, async () => withVm([port], files, false, async kernel => {
      const download = await kernel.exec(`curl -sS --max-time 5 ${auth()} -o /tmp/download ${quote(url(scheme, 'payload'))}`);
      expect(download.exitCode).toBe(0); expect(Buffer.from(await kernel.readFile('/tmp/download'))).toEqual(payload);
      const upload = await kernel.exec(`curl -sS --max-time 5 ${auth()} -T /tmp/payload ${quote(url(scheme, `upload-${scheme}`))}`);
      expect(upload.exitCode).toBe(0); expect(readFileSync(join(directory, `upload-${scheme}`))).toEqual(payload);
    }), 30000);
    it(`${scheme} rejects a mismatched host key before transferring bytes`, async () => withVm([port], files, false, async kernel => {
      const wrong = Buffer.alloc(32, 1).toString('base64');
      const result = await kernel.exec(`curl -sS --max-time 5 ${auth().replace(quote(fingerprint), quote(wrong))} ${quote(url(scheme, 'payload'))}`);
      expect(result.exitCode).toBe(60); expect(result.stdout).toBe('');
    }), 30000);
    it(`${scheme} rejects incorrect authentication`, async () => withVm([port], files, false, async kernel => {
      const result = await kernel.exec(`curl -sS --max-time 5 --user ${quote(username + ':invalid-test-password')} --hostpubsha256 ${quote(fingerprint)} ${quote(url(scheme, 'payload'))}`);
      expect(result.exitCode).toBe(67); expect(result.stdout).toBe('');
    }), 30000);
    it(`${scheme} cancels a rate-limited real transfer`, async () => withVm([port], files, false, async kernel => {
      const result = await kernel.exec(`curl -sS --max-time 1 --limit-rate 1024 ${auth()} -o /tmp/partial ${quote(url(scheme, 'payload'))}`);
      expect(result.exitCode).toBe(28);
      expect((await kernel.readFile('/tmp/partial')).length).toBeLessThan(payload.length);
    }), 30000);
    it(`${scheme} obeys network deny`, async () => withVm([port], files, true, async kernel => {
      const result = await kernel.exec(`curl -sS --max-time 2 ${auth()} ${quote(url(scheme, 'payload'))}`);
      expect(result.exitCode).not.toBe(0); expect(result.stdout).toBe('');
    }), 30000);
  }
});

function sshBanner(port: number): Promise<void> {
  return new Promise((resolveBanner, rejectBanner) => {
    const socket = connect(port, '127.0.0.1');
    socket.setTimeout(1000, () => socket.destroy(new Error('SSH banner timed out')));
    socket.once('error', rejectBanner);
    // Docker's port proxy accepts before sshd listens, then closes.
    socket.once('close', () => rejectBanner(new Error('SSH fixture closed before its banner')));
    socket.once('data', (chunk) => {
      socket.destroy();
      if (chunk.toString('latin1').startsWith('SSH-')) resolveBanner();
      else rejectBanner(new Error('fixture answered without an SSH banner'));
    });
  });
}
