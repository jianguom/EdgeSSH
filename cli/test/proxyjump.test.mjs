import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connect, hostByName } from '../lib/operations.mjs';
import { loadConfig } from '../lib/config.mjs';

test('ProxyJump isolates saved IDs and temporary routes, and checks the jump pin before dialing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'edgessh-jump-'));
  process.env.EDGESSH_CONFIG = join(dir, 'config.json');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fingerprint = letter => 'SHA256:' + letter.repeat(43);
  const hosts = ['a', 'b', 'c', 'd'].map(id => ({
    id, name: 'host-' + id, host: '192.168.1.10', username: 'root', port: 22, authMethod: 'password',
    fingerprint: fingerprint(id),
  }));
  hosts[0].jumpHostId = 'c';
  hosts[1].jumpHostId = 'd';
  const frames = [];
  let actual;
  const client = {
    origin: 'https://example.com',
    async request(path, body) {
      if (path === '/api/hosts') return { hosts };
      if (path === '/api/session') return { ticket: 'test', sessionId: 'test' };
      assert.match(path, /^\/api\/hosts\/[ab]\/credentials$/);
      assert.equal(body.jumpHostId, path.includes('/a/') ? 'c' : 'd');
      return { password: 'test-only' };
    },
    async open() {
      return {
        send(frame) { frames.push(frame); },
        async until(event, trust) { await trust({ type: 'host_key', fingerprint: actual, trusted: true }); },
      };
    },
  };
  async function dial(id, letter, jump, accept = false) {
    actual = fingerprint(letter);
    return connect(client, await hostByName(client, id, jump), { timeout: 10, 'accept-new': accept }, 'sftp');
  }
  await dial('a', 'a');
  await dial('b', 'b');
  assert.deepEqual(frames.map(f => [f.jumpHostId, f.jumpFingerprint]), [['c', fingerprint('c')], ['d', fingerprint('d')]]);
  await assert.rejects(dial('a', 'x', 'host-d'), /Unknown host key/);
  await dial('a', 'x', 'host-d', true);
  await assert.rejects(dial('a', 'x', undefined, true), /Host key changed/);
  const config = await loadConfig();
  assert.equal(config.knownHosts[client.origin + '|a'], fingerprint('a'));
  assert.equal(config.knownHosts[client.origin + '|a|via:d'], fingerprint('x'));
  assert.ok(!JSON.stringify(config).includes('test-only'));
  await assert.rejects(dial('a', 'a', 'b'), /direct jump/);
  hosts[2].fingerprint = fingerprint('x');
  await assert.rejects(dial('a', 'a'), /Jump host key changed/);
  hosts.pop();
  await assert.rejects(dial('b', 'b'), /not found/);
});
