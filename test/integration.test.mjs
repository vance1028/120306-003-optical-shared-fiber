import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHubServer } from '../tools/hub.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const data = name => join(root, 'data', name);

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'optical-it-'));
  const server = await createHubServer(
    { field: data('field.json'), old: data('meter-old.json'), newer: data('meter-new.json') },
    join(dir, 'ledger.json'),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const get = async (origin, path) => (await fetch(origin + path)).json();
const post = async (origin, path, body) => (await fetch(origin + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})).json();
const cmd = (id, device, kind, payload, at) => ({ id, device, at, payload: { kind, ...payload } });

test('端到端：同步、确证、采样、重测、接续、追查全流程', { timeout: 15000 }, async t => {
  const h = await harness();
  t.after(() => h.stop());
  const { origin } = h;

  // 同步：三个设备的全部来件入库；重复同步不产生重复事实
  const first = await post(origin, '/sync', {});
  assert.equal(first.syncErrors.length, 0);
  assert.ok(first.ingested > 0);
  const second = await post(origin, '/sync', {});
  assert.equal(second.ingested, 0);

  // 时刻 5：旧仪表亮灯但非实用光路
  const early = await get(origin, '/paths?at=5');
  const gEarly = early.paths.find(p => p.strand === 'G');
  assert.equal(gEarly.lit, true);
  assert.equal(gEarly.practical, false);

  // 时刻 20：G 的 A 段双向确证；G2 还没有跳纤
  const ready = await get(origin, '/paths?at=20');
  assert.equal(ready.paths.find(p => p.strand === 'G').practical, true);
  assert.equal(ready.paths.find(p => p.strand === 'G2').physical, null);

  // 提交三个试验：
  //  E 甲的独立支路，改接到 B 段后重新确证，窗口避开已签收的 s1
  //  G 乙需连续 7 段窗口，实得 6
  //  K 甲在备纤 G2，前置依赖 s1
  for (const body of [
    cmd('c-E', 'field', 'submit', { experimentId: 'E', tenant: 'jia', strand: 'G', tone: 'exp-E', length: 6, from: 42, stableThrough: 78 }, 41),
    cmd('c-G', 'field', 'submit', { experimentId: 'G', tenant: 'yi', strand: 'G', tone: 'exp-G', continuous: 7, length: 6, from: 36, stableThrough: 60 }, 34),
    cmd('c-K', 'field', 'submit', { experimentId: 'K', tenant: 'jia', strand: 'G2', tone: 'exp-K', needs: ['s1'], length: 20, from: 42, stableThrough: 90 }, 38),
  ]) {
    const out = await post(origin, '/command', body);
    assert.equal(out.result.ok, true);
    assert.equal(out.inbox.kind, 'receipt'); // inbox 只给收讫
  }

  // 时刻 50：E 在 B 段已双向确证且不与 s1 冲突 -> 可办；
  // G 连续窗口不足；K 前置满足但 G2 当时只有单向见证
  const reports50 = (await get(origin, '/experiments?at=50')).experiments;
  assert.equal(reports50.find(r => r.id === 'E').runnable, true);
  assert.equal(reports50.find(r => r.id === 'G').runnable, false);
  assert.equal(reports50.find(r => r.id === 'K').runnable, false);

  // 封存 E 证据包成功（B 段 [42,48)）；跨改接窗口 [28,32) 被拒
  const sealed = await post(origin, '/command',
    cmd('c-seal', 'newer', 'sample', { bundleId: 'b-E', tenant: 'jia', strand: 'G', window: [42, 48], tone: 'exp-E' }, 49));
  assert.equal(sealed.result.ok, true);
  const cross = await post(origin, '/command',
    cmd('c-cross', 'newer', 'sample', { bundleId: 'b-bad', tenant: 'jia', strand: 'G', window: [28, 32], tone: 'exp-E' }, 33));
  assert.equal(cross.result.ok, false);

  // 旧仪表波形：om2@35 在证据包窗口外被拒；om4@45 同路径同窗口可附注
  const attachBad = await post(origin, '/command',
    cmd('c-att-bad', 'old', 'attach-old', { bundleId: 'b-E', reading: { id: 'om2', boot: 'a', port: 'p1', power: 9, at: 35 } }, 50));
  assert.equal(attachBad.result.ok, false);
  const attachOk = await post(origin, '/command',
    cmd('c-att-ok', 'old', 'attach-old', { bundleId: 'b-E', reading: { id: 'om4', boot: 'a', port: 'p1', power: 9, at: 45 } }, 51));
  assert.equal(attachOk.result.ok, true);

  // 重测只允许一次，并交代已发区间
  const retest1 = await post(origin, '/command',
    cmd('c-rt1', 'field', 'retest', { experimentId: 'G', coveredWindow: [36, 42] }, 43));
  assert.equal(retest1.result.ok, true);
  const retest2 = await post(origin, '/command',
    cmd('c-rt2', 'field', 'retest', { experimentId: 'G', coveredWindow: [36, 42] }, 44));
  assert.equal(retest2.result.ok, false);

  // 备纤接续：反向未测通前拒绝，测通后承诺
  const contEarly = await post(origin, '/command',
    cmd('c-cont-e', 'field', 'continue', { experimentId: 'K', backupStrand: 'G2' }, 60));
  assert.equal(contEarly.result.ok, false);
  const contOk = await post(origin, '/command',
    cmd('c-cont-ok', 'field', 'continue', { experimentId: 'K', backupStrand: 'G2' }, 79));
  assert.equal(contOk.result.ok, true);

  // 迟到回环：维持原签收；无关来件拒收
  const dispute1 = await post(origin, '/command',
    cmd('c-d1', 'field', 'dispute', { receiptId: 's1', loopback: { id: 'late-1', strand: 'G', loop: 'back', at: 15 } }, 85));
  assert.equal(dispute1.result.ruling, 'upheld');
  const dispute2 = await post(origin, '/command',
    cmd('c-d2', 'field', 'dispute', { receiptId: 's1', loopback: { id: 'late-2', strand: 'G', loop: 'out', at: 35 } }, 86));
  assert.equal(dispute2.result.ruling, 'rejected');

  // 证据覆盖：s1 与 b-E 都在，争议有裁决记录，原交付仍未被删除
  const coverage = await get(origin, '/coverage');
  assert.ok(coverage.delivered.some(item => item.id === 's1'));
  assert.ok(coverage.delivered.some(item => item.id === 'b-E'));
  assert.equal(coverage.disputes.length, 2);
  assert.ok(coverage.protected.some(item => item.ref === 's1'));

  // 备纤申请：yi 的 G2 request 仍挂起；jia 的 received 可解析到 s1
  const bookings = (await get(origin, '/bookings')).bookings;
  assert.equal(bookings.find(b => b.id === 'bk1').pending, true);
  assert.equal(bookings.find(b => b.id === 'bk2').resolves, true);

  // 台账只追加：s1 的 seed-receipt 仍在，争议在后
  const ledger = (await get(origin, '/ledger')).entries;
  const s1Index = ledger.findIndex(e => e.type === 'seed-receipt' && e.receipt.id === 's1');
  assert.notEqual(s1Index, -1);
  assert.ok(ledger.findIndex(e => e.type === 'dispute') > s1Index);
});

test('未知命令与坏报文被拒', { timeout: 15000 }, async t => {
  const h = await harness();
  t.after(() => h.stop());
  const { origin } = h;
  await post(origin, '/sync', {});
  const bad = await fetch(origin + '/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'x' }),
  });
  assert.equal(bad.status, 400);
  const unknown = await post(origin, '/command',
    cmd('c-u', 'field', 'noop', {}, 1));
  assert.equal(unknown.result.ok, false);
});
