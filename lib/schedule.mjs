// 调度、接续与重测。
//
// 纪律：
// - 已开始的确证光路受保护，其采样窗口占用的纤芯区间不再分配给他人。
// - 无依赖的独立支路（splittable）在其它资源上继续，不被阻塞。
// - 连续窗口不满足时，验收人员最多选择一次重测，且必须交代已发区间。
// - 接续到备纤芯前，要求一次反向测通（由 evidence.evaluateContinuation 判定）。

import { evaluatePath, evaluateContinuation } from './evidence.mjs';

// 受保护区间：已封存证据包与已签收观测的采样窗口。
export function protectedIntervals(ledger) {
  const intervals = [];
  for (const entry of ledger.view()) {
    if (entry.type === 'bundle') {
      intervals.push({ strand: entry.bundle.strand, window: entry.bundle.window, ref: entry.bundle.id });
    }
    if (entry.type === 'seed-receipt') {
      intervals.push({ strand: entry.receipt.strand, window: entry.receipt.window, ref: entry.receipt.id });
    }
    if (entry.type === 'dispute' && entry.ruling === 'overturned') {
      // 被否定的窗口不再占用资源，但原交付留痕由台账保留。
      const mark = intervals.find(item => item.ref === entry.supersede.supersedes);
      if (mark) mark.overturned = true;
    }
  }
  return intervals.filter(item => !item.overturned);
}

function overlaps([aFrom, aTo], [bFrom, bTo]) {
  return aFrom < bTo && bFrom < aTo;
}

// 某纤芯上与给定窗口冲突的受保护区间。
export function conflictsOn(strand, window, ledger) {
  return protectedIntervals(ledger).filter(
    item => item.strand === strand && overlaps(item.window, window),
  );
}

// 评估单个试验在 at 时刻是否可办。
// experiment: { id, tenant, strand, tone, needs[], continuous, length, from, retestOf?, coveredWindow? }
export function evaluateExperiment(experiment, context, at) {
  const { topology, meters, verifies, ledger } = context;
  const report = { id: experiment.id, runnable: false, reasons: [], path: null, freeWindow: null };

  for (const dep of experiment.needs ?? []) {
    const done = ledger.view().some(
      entry =>
        (entry.type === 'bundle' && entry.bundle.id === dep) ||
        (entry.type === 'seed-receipt' && entry.receipt.id === dep),
    );
    if (!done) report.reasons.push(`前置确证 ${dep} 尚未完成`);
  }

  const state = evaluatePath(topology, meters, verifies, experiment.strand, at, experiment.tone ?? null);
  if (state.physical) report.path = state.physical;
  if (!state.confirmed) {
    report.reasons.push(`实用光路未确证：${state.reasons.join('；')}`);
  }

  const window = [experiment.from, experiment.from + experiment.length];
  report.freeWindow = window;
  const conflicts = conflictsOn(experiment.strand, window, ledger);
  if (conflicts.length > 0) {
    report.reasons.push(
      `窗口与受保护确证光路冲突：${conflicts.map(item => `${item.ref}[${item.window.join(',')}]`).join('、')}`,
    );
  }

  // 连续观测的最低时长约束（来自租户 claim / slot）。
  if (experiment.continuous && experiment.length < experiment.continuous) {
    report.reasons.push(
      `连续窗口不足：实得 ${experiment.length}，最少 ${experiment.continuous}，可选择一次重测并交代已发区间`,
    );
  }
  // 接续时限：窗口终点不得超过租户已获得的 stableThrough。
  if (typeof experiment.stableThrough === 'number' && window[1] > experiment.stableThrough) {
    report.reasons.push(`窗口终点 ${window[1]} 超过已获得的接续时限 ${experiment.stableThrough}`);
  }

  report.runnable = report.reasons.length === 0;
  return report;
}

export function listRunnableExperiments(experiments, context, at) {
  return experiments.map(experiment => evaluateExperiment(experiment, context, at));
}

// 安排一次重测：同一试验只允许一次，且必须交代已发区间。
export function scheduleRetest(command, ledger) {
  const { experimentId, coveredWindow, at } = command;
  if (!Array.isArray(coveredWindow) || coveredWindow.length !== 2 || coveredWindow[1] <= coveredWindow[0]) {
    return { ok: false, reason: '重测必须交代已发区间 [from, to)' };
  }
  const already = ledger.view().some(entry => entry.type === 'retest' && entry.experimentId === experimentId);
  if (already) {
    return { ok: false, reason: '该试验已安排过重测，持续窗口不够时只允许一次重测' };
  }
  return {
    ok: true,
    entry: { type: 'retest', experimentId, coveredWindow, at },
  };
}

// 接续到备纤芯：反向测通是硬条件。
export function arrangeContinuation(command, context, at) {
  const { experimentId, backupStrand } = command;
  const verdict = evaluateContinuation(
    context.topology,
    context.meters,
    context.verifies,
    backupStrand,
    at,
  );
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  return {
    ok: true,
    entry: {
      type: 'continuation',
      experimentId,
      backupStrand,
      backupPath: verdict.state.physical.path,
      at,
    },
  };
}
