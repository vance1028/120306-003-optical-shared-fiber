import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTopology } from '../lib/topology.mjs';
import {
  evaluateExperiment,
  scheduleRetest,
  arrangeContinuation,
  protectedIntervals,
  conflictsOn,
} from '../lib/schedule.mjs';
import { Ledger } from '../lib/ledger.mjs';
import field from '../data/field.json' with { type: 'json' };
import oldMeters from '../data/meter-old.json' with { type: 'json' };
import newMeters from '../data/meter-new.json' with { type: 'json' };

const topology = buildTopology(field.wires);
const meters = [...oldMeters.meter, ...newMeters.meter];
const context = ledger => ({
  topology,
  meters,
  verifies: field.verify,
  ledger,
});

function ledgerWith(entries) {
  const ledger = new Ledger(null);
  for (const entry of entries) ledger.append(entry);
  return ledger;
}

const seedLedger = () =>
  ledgerWith([
    { type: 'seed-receipt', receipt: field.receipt[0] }, // s1 保护 G [8,20)
    { type: 'bundle', bundle: { id: 'b-E', tenant: 'jia', strand: 'G', path: 'G/p1-B', window: [42, 48] } },
  ]);

test('已确证光路受保护：重叠窗口被判冲突', () => {
  const ledger = seedLedger();
  const protected_ = protectedIntervals(ledger);
  assert.equal(protected_.length, 2);
  assert.equal(conflictsOn('G', [45, 50], ledger).length, 1); // 只与 b-E 冲突
  assert.equal(conflictsOn('G', [10, 15], ledger).length, 1); // 只与 s1 冲突
  assert.equal(conflictsOn('G2', [45, 50], ledger).length, 0);
});

test('独立无依赖支路在其它纤芯上可继续', () => {
  const ledger = seedLedger();
  // K 在 G2、前置 s1 已签收；时刻 79 时 G2 已双向确证
  const report = evaluateExperiment(
    {
      id: 'K', tenant: 'jia', strand: 'G2', tone: 'exp-K', needs: ['s1'],
      continuous: 0, length: 10, from: 70, stableThrough: 90,
    },
    context(ledger), 79,
  );
  assert.equal(report.runnable, true, report.reasons.join('；'));
});

test('前置未完成的支路不可办', () => {
  const ledger = ledgerWith([]);
  const report = evaluateExperiment(
    {
      id: 'K', tenant: 'jia', strand: 'G2', tone: 'exp-K', needs: ['s1'],
      continuous: 0, length: 10, from: 70,
    },
    context(ledger), 79,
  );
  assert.equal(report.runnable, false);
  assert.ok(report.reasons.some(reason => reason.includes('s1')));
});

test('连续窗口不足时可安排一次重测，第二次被拒且必须交代已发区间', () => {
  const ledger = ledgerWith([]);
  const bad = scheduleRetest({ experimentId: 'G', coveredWindow: null }, ledger);
  assert.equal(bad.ok, false);

  const first = scheduleRetest({ experimentId: 'G', coveredWindow: [36, 42], at: 43 }, ledger);
  assert.equal(first.ok, true);
  ledger.append(first.entry);

  const second = scheduleRetest({ experimentId: 'G', coveredWindow: [36, 42], at: 45 }, ledger);
  assert.equal(second.ok, false);
  assert.ok(second.reason.includes('一次重测'));
});

test('连续时长不达标会在试验评估中标注重测提示', () => {
  const ledger = seedLedger();
  const report = evaluateExperiment(
    {
      id: 'G', tenant: 'yi', strand: 'G', tone: 'exp-G', needs: [],
      continuous: 7, length: 6, from: 36, stableThrough: 60,
    },
    context(ledger), 50,
  );
  assert.equal(report.runnable, false);
  assert.ok(report.reasons.some(reason => reason.includes('连续窗口不足')));
});

test('接续到备纤芯受反向测通约束', () => {
  const ledger = seedLedger();
  const early = arrangeContinuation({ experimentId: 'K', backupStrand: 'G2' }, context(ledger), 60);
  assert.equal(early.ok, false);
  assert.ok(early.reason.includes('反向'));

  const ready = arrangeContinuation({ experimentId: 'K', backupStrand: 'G2' }, context(ledger), 79);
  assert.equal(ready.ok, true);
  assert.equal(ready.entry.backupPath, 'G2/p3-B');
});

test('接续时限 stableThrough 之外不可承诺', () => {
  const ledger = seedLedger();
  const report = evaluateExperiment(
    {
      id: 'late', tenant: 'jia', strand: 'G2', tone: 'exp-K', needs: ['s1'],
      continuous: 0, length: 20, from: 80, stableThrough: 90,
    },
    context(ledger), 79,
  );
  assert.equal(report.runnable, false);
  assert.ok(report.reasons.some(reason => reason.includes('接续时限')));
});
