import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { parseConnectMessage } from '../src/types.ts';
import { concat, encodeUint32 } from '../src/ssh/utils.ts';

const bundle = await build({
  stdin: {
    contents: "export * from './src/backend/connection.ts'; export * from './src/ssh/client.ts'; export * from './src/ssh/channel-stream.ts';",
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { verifyRoute, SSHClient, SSHChannelStream } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64')
);
const target = { type: 'connect', host: '1.1.1.1', port: 22, username: 'target', authMethod: 'password', password: 'test' };
const hop = { host: '8.8.8.8', port: 2222, username: 'hop', authMethod: 'password', password: 'hop-test', expectedFingerprint: 'SHA256:' + 'A'.repeat(43) };

test('直连及跳板限公网，内网目标仅交给最后一跳解析，全链禁用 25 端口', async t => {
  const dns = t.mock.method(globalThis, 'fetch', async () => { throw new Error('DNS leak'); });
  const middle = { ...hop, host: '9.9.9.9' };
  const config = parseConnectMessage({ ...target, jumpHosts: [hop, middle] });
  const route = await verifyRoute(config);
  assert.deepEqual(route.addresses, [hop.host]);
  assert.equal(route.first.port, hop.port);
  assert.deepEqual(route.jumps.map((j: any) => j.nextAddress), [middle.host, target.host]);
  for (const invalid of [{ host: '127.0.0.1' }, { host: '::1' }, { port: 25 }]) {
    await assert.rejects(verifyRoute(parseConnectMessage({ ...target, jumpHosts: [hop, { ...middle, ...invalid }] })));
    await assert.rejects(verifyRoute(parseConnectMessage({ ...target, ...invalid })));
  }
  await assert.rejects(verifyRoute(parseConnectMessage({ ...target, port: 25, jumpHosts: [hop] })));
  for (const host of ['10.1.2.3', '192.168.1.10', 'fd00::1', 'db.corp.internal', 'git']) {
    const nested = await verifyRoute(parseConnectMessage({ ...target, host, jumpHosts: [hop] }));
    assert.equal(nested.jumps[0].nextAddress, host);
  }
  assert.equal(dns.mock.callCount(), 0);
  const jumpHostId = crypto.randomUUID();
  await assert.rejects(verifyRoute(parseConnectMessage({ ...target, jumpHostId })), /unavailable/);
  assert.throws(() => parseConnectMessage({ ...target, jumpHostId, jumpHosts: [hop] }));
  assert.throws(() => parseConnectMessage({ ...target, jumpHostId: 'bad' }));
  assert.throws(() => parseConnectMessage({ ...target, jumpFingerprint: hop.expectedFingerprint }));
});

test('跳板必须预设指纹，拒绝嵌套配置、额外工作台选项和超长链', () => {
  for (const extra of [{ expectedFingerprint: undefined }, { expectedFingerprint: 'bad' }, { jumpHosts: [] }, { mode: 'sftp' }, { cols: 80 }]) {
    assert.throws(() => parseConnectMessage({ ...target, jumpHosts: [{ ...hop, ...extra }] }));
  }
  assert.throws(() => parseConnectMessage({ ...target, jumpHosts: Array(4).fill(hop) }));
});

test('SSHClient 无需 WebSocket，认证前不能开通道，认证本身不发送通道请求', async () => {
  const writes: Uint8Array[] = [];
  const config = { ...target };
  const client = new SSHClient({
    readable: new ReadableStream(), writable: new WritableStream({ write(data) { writes.push(data); } }), close() {},
  }, config);
  let done = false;
  const started = client.start().then(() => { done = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
    await assert.rejects(client.openDirectTCPIP(target.host, 22), /not authenticated/);
    assert.throws(() => client.createSessionChannel(async () => {}), /not authenticated/);
    client.phase = 'auth';
    client.authRequestSent = true;
    await client.handlePacket({ payload: Uint8Array.of(52) });
    await started;
    assert.equal(config.password, undefined);
    assert.equal(writes.length, 1);
    assert.match(new TextDecoder().decode(writes[0]), /^SSH-2.0-/);
    assert.equal(client.channels.size, 0);
    assert.equal(client.streams.size, 0);
  } finally { client.close(); }
});

test('握手中远端 EOF 或本地取消都会拒绝 start 并释放凭据', async () => {
  for (const remote of [true, false]) {
    const config = { ...target };
    let closes = 0;
    const client = new SSHClient({
      readable: new ReadableStream({ start(controller) { if (remote) controller.close(); } }),
      writable: new WritableStream(), close() { closes++; },
    }, config);
    const started = client.start();
    if (!remote) client.close();
    await assert.rejects(started, /closed/);
    assert.equal(config.password, undefined);
    assert.equal(closes, 1);
  }
});

function frame(type: number, ...values: number[]) {
  return concat(Uint8Array.of(type), ...values.map(encodeUint32));
}

test('通道字节流按远端窗口分片，半关闭后可继续写，关闭唤醒等待中的写入', async () => {
  const sent: number[] = [];
  const writes: number[] = [];
  const stream = new SSHChannelStream({
    send: async (payload: Uint8Array) => { sent.push(payload[0]); },
    data: async (_: unknown, chunk: { bytesConsumed: number }) => { writes.push(chunk.bytesConsumed); },
    remove() {},
  });
  stream.channel.buildOpenDirectTCPIP(2, target.host, 22);
  await stream.handle(91, frame(91, 2, 7, 3, 2));
  const writer = stream.writable.getWriter();
  const pending = writer.write(Uint8Array.of(1, 2, 3, 4));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [2, 1]);
  await stream.handle(94, concat(frame(94, 2, 1), Uint8Array.of(8)));
  await stream.handle(96, frame(96, 2));
  const reader = stream.readable.getReader();
  assert.deepEqual((await reader.read()).value, Uint8Array.of(8));
  assert.equal((await reader.read()).done, true);
  await stream.handle(93, frame(93, 2, 1));
  await pending;
  assert.deepEqual(writes, [2, 1, 1]);
  const blocked = writer.write(Uint8Array.of(5));
  await new Promise(resolve => setImmediate(resolve));
  await stream.handle(97, frame(97, 2));
  await assert.rejects(blocked, /closed/);
  assert.deepEqual(sent, [97]);
});
