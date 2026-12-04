import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTopology, segmentAt, segmentsWithin } from '../lib/topology.mjs';
import {
  evaluatePath,
  buildBundle,
  attachOldReading,
  evaluateContinuation,
  disputeReceipt,
} from '../lib/evidence.mjs';
import field from '../data/field.json' with { type: 'json' };
import oldMeters from '../data/meter-old.json' with { type: 'json' };
import newMeters from '../data/meter-new.json' with { type: 'json' };

const topology = buildTopology(field.wires);
const meters = [...oldMeters.meter, ...newMeters.meter];
const verifies = field.verify;

test('拓扑按实际跳纤重建物理段，半开区间终点不计', () => {
  assert.equal(segmentAt(topology, 'G', 29).key, 'G/p1-A');
  assert.equal(segmentAt(topology, 'G', 30).key, 'G/p1-B'); // w2 在 30 生效
  assert.equal(segmentAt(topology, 'G', 79).key, 'G/p1-B');
  assert.equal(segmentAt(topology, 'G', 80).key, 'G/p1-A'); // w5 跳回
  assert.deepEqual(segmentsWithin(topology, 'G', 10, 32).map(s => s.key), ['G/p1-A', 'G/p1-B']);
});

test('同强度亮灯不等于接通：只有旧仪表功率时不确证', () => {
  const state = evaluatePath(topology, meters, verifies, 'G', 5);
  assert.equal(state.lit, true);
  assert.equal(state.excitation, false);
  assert.equal(state.confirmed, false);
  assert.ok(state.reasons.some(reason => reason.includes('激励标记')));
});

test('激励标记匹配且双向回环见证齐备才是实用光路', () => {
  const ready = evaluatePath(topology, meters, verifies, 'G', 20, 'exp-E');
  assert.equal(ready.confirmed, true);
  assert.deepEqual(ready.witnessDirections.sort(), ['back', 'out']);

  const wrongTone = evaluatePath(topology, meters, verifies, 'G', 20, 'exp-OTHER');
  assert.equal(wrongTone.confirmed, false);
  assert.ok(wrongTone.reasons.some(reason => reason.includes('激励标记不匹配')));

  // 时刻 60：G2 只有正向见证 v5，反向 v6 未到
  const oneWay = evaluatePath(topology, meters, verifies, 'G2', 60, 'exp-K');
  assert.equal(oneWay.confirmed, false);
  assert.ok(oneWay.reasons.some(reason => reason.includes('反向')));
});

test('手持回环只在同一物理段存活区间内有效', () => {
  // v3/v4（G @44/47）属于 w2 的 G/p1-B 段，不能给 w1 的 G/p1-A 段作证
  const stateA = evaluatePath(topology, meters, verifies, 'G', 20);
  assert.equal(stateA.physical.path, 'G/p1-A');
  assert.deepEqual(stateA.witnessDirections.sort(), ['back', 'out']); // 只看到 v1/v2
  // 同段在改接后只能看到 B 段自己的 v3/v4
  const stateB = evaluatePath(topology, meters, verifies, 'G', 50);
  assert.equal(stateB.physical.path, 'G/p1-B');
  assert.deepEqual(stateB.witnessDirections.sort(), ['back', 'out']);
  assert.deepEqual(stateB.witnesses.map(w => w.id).sort(), ['v3', 'v4']);
  // v7（out@92）属于 w5 跳回后的 G/p1-A 段，只有单向，不能给 B 段作证
  const stateBack = evaluatePath(topology, meters, verifies, 'G', 93);
  assert.equal(stateBack.physical.path, 'G/p1-A');
  assert.deepEqual(stateBack.witnessDirections, ['out']);
});

test('证据包要求窗口内唯一物理路径、激励与双向见证', () => {
  // B 段 [30,80) 内 exp-E 双向确证，窗口 [42,48) 全程同物理路径
  const ok = buildBundle(
    { id: 'b1', tenant: 'jia', strand: 'G', window: [42, 48], tone: 'exp-E', sealedAt: 49 },
    topology, meters, verifies,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.bundle.path, 'G/p1-B');
  assert.deepEqual(ok.bundle.verifyIds, ['v3', 'v4']);

  const cross = buildBundle(
    { id: 'b2', tenant: 'jia', strand: 'G', window: [28, 32], tone: 'exp-E', sealedAt: 33 },
    topology, meters, verifies,
  );
  assert.equal(cross.ok, false);
  assert.ok(cross.reasons.some(reason => reason.includes('多条物理路径')));
});

test('旧端离线再连的波形只有原物理路径可认领', () => {
  const bundle = buildBundle(
    { id: 'b3', tenant: 'jia', strand: 'G', window: [42, 48], tone: 'exp-E', sealedAt: 49 },
    topology, meters, verifies,
  ).bundle;
  // 时刻在窗口内但端口/物理路径不一致：新光路编号不能代领旧波形
  const foreign = { id: 'om-x', boot: 'a', port: 'p9', power: 9, at: 45 };
  const rejected = attachOldReading(bundle, foreign, topology, 'G');
  assert.equal(rejected.ok, false);
  assert.ok(rejected.reason.includes('物理路径'));
  // om3@12 在 A 段、时间也在窗口之外，被挡下
  const outside = attachOldReading(bundle, oldMeters.meter.find(m => m.id === 'om3'), topology, 'G');
  assert.equal(outside.ok, false);
  // om2@35 同端口但时刻在窗口 [42,48) 之外，先被窗口检查挡下
  const tooEarly = attachOldReading(bundle, oldMeters.meter.find(m => m.id === 'om2'), topology, 'G');
  assert.equal(tooEarly.ok, false);
  assert.ok(tooEarly.reason.includes('窗口'));
  // om4@45 同端口、同物理路径、同窗口，可附注但不参与确证
  const accepted = attachOldReading(bundle, oldMeters.meter.find(m => m.id === 'om4'), topology, 'G');
  assert.equal(accepted.ok, true);
  assert.equal(accepted.attached.power, 9);
});

test('备纤芯接续前必须反向测通', () => {
  const early = evaluateContinuation(topology, meters, verifies, 'G2', 60);
  assert.equal(early.ok, false);
  assert.ok(early.reason.includes('反向'));
  const ready = evaluateContinuation(topology, meters, verifies, 'G2', 79);
  assert.equal(ready.ok, true);
  assert.equal(ready.state.physical.path, 'G2/p3-B');
});

test('迟到回环不无痕改写已签收观测，按窗口内实际作用裁决', () => {
  const receipt = field.receipt[0]; // s1: G/p1-A [8,20)
  // 同窗口同路径的迟到回环：窗口内 exp-E 与双向见证成立 -> 维持
  const upheld = disputeReceipt(
    receipt, { id: 'late-1', strand: 'G', loop: 'back', at: 15 },
    topology, meters, verifies,
  );
  assert.equal(upheld.ruling, 'upheld');
  assert.ok(upheld.trail.length >= 1);

  // 改接后的回环：物理路径不一致 -> 拒收
  const rejected = disputeReceipt(
    receipt, { id: 'late-2', strand: 'G', loop: 'out', at: 35 },
    topology, meters, verifies,
  );
  assert.equal(rejected.ruling, 'rejected');

  // 构造实际作用不成立的场景：无激励、无见证的窗口
  const empty = disputeReceipt(
    { id: 'x1', tenant: 'z', strand: 'G', path: 'G/p1-B', window: [30, 34] },
    { id: 'late-3', strand: 'G', loop: 'back', at: 31 },
    topology, meters, verifies,
  );
  assert.equal(empty.ruling, 'overturned');
  assert.equal(empty.supersede.supersedes, 'x1');
});
