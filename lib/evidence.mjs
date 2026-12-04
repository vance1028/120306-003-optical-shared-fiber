// 证据确证：把仪表读数、激励标记、现场回环见证与物理拓扑对齐。
//
// 关键纪律：
// 1. 监听端会看到从邻侧绕回的同强度信号，光功率只能说明「读到数」，不能说明链路接通。
// 2. 手持回环只证明它测通的那一端、那一时刻的配置；见证必须落在该物理段的存活区间内。
// 3. 旧仪表只给本机端口与收光功率，没有激励标记，不能单独确证，只能作功率附注。
// 4. 旧端离线再连接后的波形，只有原物理路径（strand/端口/台位）可认领，逻辑通道编号无效。
// 5. 备纤芯承诺后半段可比试验前，必须已有反向（back）测通见证。

import { segmentAt, segmentsWithin } from './topology.mjs';

function inWindow(at, [from, to]) {
  return at >= from && at < to; // 半开区间，终点不计
}

// 落在指定物理段上的仪表读数：端口一致，且读数当时生效的物理段就是它。
function readingsOnPath(topology, strand, segment, meters, at = Infinity) {
  return meters.filter(
    meter =>
      meter.port === segment.from &&
      meter.at <= at &&
      segmentAt(topology, strand, meter.at)?.key === segment.key,
  );
}

// 评估某根纤芯在 at 时刻的实用光路状态。
// expectedTone 为该租户试验的激励标记；不传则只看是否存在任意激励。
export function evaluatePath(topology, meters, verifies, strand, at, expectedTone = null) {
  const segment = segmentAt(topology, strand, at);
  const base = {
    strand,
    at,
    expectedTone,
    physical: null,
    lit: false,
    excitation: false,
    observedTone: null,
    toneMatch: expectedTone === null,
    witnesses: [],
    witnessDirections: [],
    confirmed: false,
    reasons: [],
  };
  if (!segment) {
    base.reasons.push('该时刻纤芯上没有生效的实际跳纤');
    return base;
  }
  base.physical = {
    path: segment.key,
    strand: segment.strand,
    port: segment.from,
    bench: segment.to,
    wireId: segment.wireId,
    start: segment.start,
    end: segment.end === Infinity ? null : segment.end,
  };

  const readings = readingsOnPath(topology, strand, segment, meters, at);
  const latest = readings.reduce((acc, meter) => (acc === null || meter.at > acc.at ? meter : acc), null);
  base.lit = readings.length > 0;
  const toneReadings = readings.filter(meter => typeof meter.tone === 'string');
  base.excitation = toneReadings.length > 0;
  base.observedTone = toneReadings.reduce(
    (acc, meter) => (acc === null || meter.at > acc.at ? meter.tone : acc),
    null,
  );
  if (expectedTone !== null) {
    base.toneMatch = toneReadings.some(meter => meter.tone === expectedTone);
  }

  // 见证只在同一物理段存活区间内有效——换插后的回环不能给旧配置作证。
  base.witnesses = verifies.filter(
    verify =>
      verify.strand === strand &&
      verify.at >= segment.start &&
      verify.at < segment.end &&
      verify.at <= at,
  );
  base.witnessDirections = [...new Set(base.witnesses.map(verify => verify.loop))];

  if (!base.lit) base.reasons.push('端口尚无收光读数');
  if (!base.excitation) base.reasons.push('只有收光功率、缺少激励标记（旧仪表不能单独确证）');
  if (expectedTone !== null && !base.toneMatch) {
    base.reasons.push(`激励标记不匹配：期望 ${expectedTone}，实测 ${base.observedTone ?? '无'}`);
  }
  if (!base.witnessDirections.includes('out')) base.reasons.push('缺正向（out）现场回环见证');
  if (!base.witnessDirections.includes('back')) base.reasons.push('缺反向（back）现场回环见证');
  base.confirmed =
    base.lit &&
    base.excitation &&
    base.toneMatch &&
    base.witnessDirections.includes('out') &&
    base.witnessDirections.includes('back');
  return base;
}

// 为租户的一个采样窗口封存不可变证据包。窗口内物理路径必须唯一且全程确证。
export function buildBundle(request, topology, meters, verifies) {
  const { id, tenant, strand, window, tone = null, sealedAt } = request;
  const [from, to] = window;
  const fail = reasons => ({ ok: false, reasons });

  const covered = segmentsWithin(topology, strand, from, to);
  if (covered.length === 0) return fail(['采样窗口内没有任何实际跳纤记录']);
  const keys = new Set(covered.map(segment => segment.key));
  if (keys.size > 1) {
    return fail(['采样窗口内发生实际改接，存在多条物理路径，须分段确证或先安排接续']);
  }
  const segment = covered[0];
  if (from < segment.start || to > segment.end) {
    return fail(['采样窗口超出该物理段的存活区间']);
  }

  const windowReadings = meters.filter(
    meter =>
      typeof meter.tone === 'string' &&
      meter.port === segment.from &&
      inWindow(meter.at, window) &&
      segmentAt(topology, strand, meter.at)?.key === segment.key,
  );
  const toneOk =
    tone === null ? windowReadings.length > 0 : windowReadings.some(meter => meter.tone === tone);
  if (!toneOk) {
    return fail([tone === null ? '窗口内没有新仪表激励读数' : `窗口内没有匹配激励标记 ${tone} 的新仪表读数`]);
  }

  const witnesses = verifies.filter(
    verify =>
      verify.strand === strand &&
      inWindow(verify.at, window) &&
      (verify.loop === 'out' || verify.loop === 'back'),
  );
  const directions = new Set(witnesses.map(verify => verify.loop));
  const missing = [];
  if (!directions.has('out')) missing.push('窗口内缺正向（out）回环见证');
  if (!directions.has('back')) missing.push('窗口内缺反向（back）回环见证');
  if (missing.length > 0) return fail(missing);

  // 旧仪表同物理路径、同窗口的读数只作功率附注，不参与确证。
  const powerOnly = meters
    .filter(
      meter =>
        !('tone' in meter) &&
        meter.port === segment.from &&
        inWindow(meter.at, window) &&
        segmentAt(topology, strand, meter.at)?.key === segment.key,
    )
    .map(meter => ({ meterId: meter.id, power: meter.power, at: meter.at, boot: meter.boot }));

  return {
    ok: true,
    bundle: {
      id,
      tenant,
      strand,
      path: segment.key,
      window,
      tone,
      meterIds: [...new Set(windowReadings.map(meter => meter.id))],
      verifyIds: witnesses.map(verify => verify.id).sort(),
      powerOnly,
      sealedAt,
    },
  };
}

// 旧仪表读数附注：只有原物理路径、且时刻落在已封存窗口内才可认领。
export function attachOldReading(bundle, reading, topology, strand) {
  if ('tone' in reading) {
    return { ok: false, reason: '新仪表读数不走旧端附注通道' };
  }
  if (!inWindow(reading.at, bundle.window)) {
    return { ok: false, reason: '读数时刻不在证据包采样窗口内' };
  }
  const segment = segmentAt(topology, strand, reading.at);
  if (segment?.key !== bundle.path || segment.from !== reading.port) {
    return { ok: false, reason: '读数当时的物理路径与证据包不一致（端口或跳纤段不符），新光路编号不能代领旧波形' };
  }
  return {
    ok: true,
    attached: { meterId: reading.id, power: reading.power, at: reading.at, boot: reading.boot },
  };
}

// 接续到备纤芯的可承诺性判断：当前段已正向可用，且反向测通已完成。
export function evaluateContinuation(topology, meters, verifies, backupStrand, at) {
  const state = evaluatePath(topology, meters, verifies, backupStrand, at);
  if (!state.physical) return { ok: false, reason: '备纤芯上尚无实际跳纤', state };
  if (!state.witnessDirections.includes('back')) {
    return { ok: false, reason: '备纤芯尚缺一次反向（back）测通，不能承诺后半段为可比较试验', state };
  }
  if (!state.confirmed) {
    return { ok: false, reason: `备纤芯未达确证：${state.reasons.join('；')}`, state };
  }
  return { ok: true, reason: '备纤芯双向测通且激励匹配，可实办移接', state };
}

// 迟到回环对已签收观测的追查。原签收永不被无痕改写：
// 无关来件拒收；相关来件只开争议，依窗口内实际作用裁决，并留可追溯链路。
export function disputeReceipt(receipt, loopback, topology, meters, verifies) {
  const { strand, window, path } = receipt;
  const trail = [];
  if (!inWindow(loopback.at, window)) {
    return {
      ok: false,
      ruling: 'rejected',
      reason: '回环时刻不在原交付窗口内，手持来件只证明它测通的那一端与当时配置',
      trail,
    };
  }
  const thenSegment = segmentAt(topology, strand, loopback.at);
  if (thenSegment?.key !== path) {
    return {
      ok: false,
      ruling: 'rejected',
      reason: '回环当时的物理路径与原交付不一致，不能据新光路编号否定旁侧工作',
      trail,
    };
  }
  trail.push({ note: '迟到回环与原交付同窗口、同物理路径，登记为争议但不改写原签收', loopback });

  // 追查窗口内的实际作用：激励读数与双向见证是否真的成立。
  const segment = thenSegment;
  const effectiveTones = meters.filter(
    meter =>
      typeof meter.tone === 'string' &&
      meter.port === segment.from &&
      inWindow(meter.at, window) &&
      segmentAt(topology, strand, meter.at)?.key === segment.key,
  );
  const effectiveWitnesses = verifies.filter(
    verify => verify.strand === strand && inWindow(verify.at, window),
  );
  const directions = new Set(effectiveWitnesses.map(verify => verify.loop));
  const actuallyWorked =
    effectiveTones.length > 0 && directions.has('out') && directions.has('back');

  if (actuallyWorked) {
    trail.push({ note: '窗口内激励标记与双向见证齐备，原交付的实际作用成立', meterIds: effectiveTones.map(m => m.id), verifyIds: effectiveWitnesses.map(v => v.id) });
    return { ok: true, ruling: 'upheld', reason: '维持原签收，迟到回环不足以否定已确证观测', trail };
  }
  trail.push({ note: '窗口内实际作用不成立，签发否定记录；原交付保留留痕', meterIds: effectiveTones.map(m => m.id), verifyIds: effectiveWitnesses.map(v => v.id) });
  return {
    ok: true,
    ruling: 'overturned',
    reason: '原观测被否定，否定记录引用原交付编号以便追查',
    supersede: { supersedes: receipt.id, at: loopback.at },
    trail,
  };
}
