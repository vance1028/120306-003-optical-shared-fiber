// 联调枢纽：对接现场接线员、旧仪表、新仪表三类本机设备。
//
// 纪律落地：
// - 任何命令先发设备 /inbox（只返收讫），业务是否生效以随后同步到的 feed 来件为准。
// - 所有业务结果只追加进台账，原交付永不无痕改写。
// - 查询基于「拓扑 + 仪表 + 见证 + 台账」实时推导。

import { buildTopology } from './topology.mjs';
import {
  evaluatePath,
  buildBundle,
  attachOldReading,
  disputeReceipt,
} from './evidence.mjs';
import {
  listRunnableExperiments,
  scheduleRetest,
  arrangeContinuation,
  protectedIntervals,
} from './schedule.mjs';
import { Ledger } from './ledger.mjs';
import { FeedClient } from './feed.mjs';

const STREAMS = {
  field: ['wires', 'verify', 'slots', 'claims', 'bookings', 'receipt'],
  old: ['meter'],
  newer: ['meter'],
};

export class Hub {
  constructor(devices, ledger) {
    this.devices = devices; // { field: FeedClient, old: FeedClient, newer: FeedClient }
    this.ledger = ledger;
    this.seen = new Set();
    this.experiments = [];
    this.syncErrors = [];
    this.inboxLog = [];
  }

  // 全量同步三个设备的资料流，按记录 id 去重；重复分页不产生重复业务事实。
  async sync() {
    const collected = [];
    for (const [role, client] of Object.entries(this.devices)) {
      for (const stream of STREAMS[role]) {
        try {
          const fresh = await client.drain(stream, this.seen);
          collected.push(...fresh);
        } catch (error) {
          this.syncErrors.push({ role, stream, error: error.message });
        }
      }
    }
    this.indexRecords(collected);
    for (const item of collected) {
      this.ingest(item);
    }
    await this.ledger.persist();
    return collected.length;
  }

  ingest({ device, stream, record }) {
    // 现场资料里的 receipt 是已签收的交付，镜像进台账（标注来源，后续不可改写）。
    if (device === 'field' && stream === 'receipt') {
      if (!this.ledger.find(entry => entry.type === 'seed-receipt' && entry.receipt.id === record.id)) {
        this.ledger.append({ type: 'seed-receipt', receipt: record, source: 'feed:field/receipt' });
      }
    }
  }

  // —— 资料视图 ——
  #records = new Map();

  viewStream(role, stream) {
    return this.#records.get(`${role}:${stream}`) ?? [];
  }

  indexRecords(collected) {
    for (const { device, stream, record } of collected) {
      const key = `${device}:${stream}`;
      if (!this.#records.has(key)) this.#records.set(key, []);
      this.#records.get(key).push(record);
    }
  }

  get wires() {
    return this.viewStream('field', 'wires');
  }
  get verifies() {
    return this.viewStream('field', 'verify');
  }
  get slots() {
    return this.viewStream('field', 'slots');
  }
  get claims() {
    return this.viewStream('field', 'claims');
  }
  get bookings() {
    return this.viewStream('field', 'bookings');
  }
  get oldMeters() {
    return this.viewStream('old', 'meter');
  }
  get newMeters() {
    return this.viewStream('newer', 'meter');
  }
  get allMeters() {
    return [...this.oldMeters, ...this.newMeters];
  }
  get topology() {
    return buildTopology(this.wires);
  }
  get context() {
    return {
      topology: this.topology,
      meters: this.allMeters,
      verifies: this.verifies,
      ledger: this.ledger,
    };
  }

  // 命令统一入口：先投递设备 inbox（收讫），再做业务裁决。
  async handle(command) {
    const target = this.devices[command.device ?? 'field'];
    let inbox = null;
    if (target) {
      inbox = await target.postInbox(command.id, command.payload ?? command);
      this.inboxLog.push({ id: command.id, device: command.device ?? 'field', receipt: inbox });
    }
    const result = this.dispatch(command);
    await this.ledger.persist();
    return { inbox, result };
  }

  dispatch(command) {
    const payload = command.payload ?? command;
    switch (payload.kind) {
      case 'submit':
        return this.submit(payload, command.at);
      case 'patch-order':
        // 实办以 feed 的 wires/verify 来件确认；这里只登记待办与收讫。
        return {
          ok: true,
          note: '跳纤指令已入现场接线员收件箱，实际改接待 wires/verify 来件确认',
          order: { id: command.id, strand: payload.strand, from: payload.from, to: payload.to, at: command.at },
        };
      case 'excite':
        return {
          ok: true,
          note: '激励指令已入新仪表收件箱，激励标记以 meter 来件为准',
          order: { id: command.id, tone: payload.tone, port: payload.port, at: command.at },
        };
      case 'sample':
        return this.sample(payload, command.at);
      case 'retest':
        return this.retest(payload, command.at);
      case 'continue':
        return this.continuation(payload, command.at);
      case 'dispute':
        return this.dispute(payload, command.at);
      case 'attach-old':
        return this.attachOld(payload.bundleId, payload.reading);
      default:
        return { ok: false, reason: `未知命令类型 ${payload.kind}` };
    }
  }

  submit(payload, at) {
    const experiment = {
      id: payload.experimentId,
      tenant: payload.tenant,
      strand: payload.strand,
      tone: payload.tone ?? null,
      needs: payload.needs ?? [],
      continuous: payload.continuous ?? 0,
      length: payload.length,
      from: payload.from,
      stableThrough: payload.stableThrough ?? null,
      submittedAt: at,
    };
    if (this.experiments.some(item => item.id === experiment.id)) {
      return { ok: false, reason: '试验编号已存在' };
    }
    this.experiments.push(experiment);
    this.ledger.append({ type: 'submission', experiment, at });
    return { ok: true, experiment };
  }

  sample(payload, at) {
    const request = {
      id: payload.bundleId,
      tenant: payload.tenant,
      strand: payload.strand,
      window: payload.window,
      tone: payload.tone ?? null,
      sealedAt: at,
    };
    const verdict = buildBundle(request, this.topology, this.allMeters, this.verifies);
    if (!verdict.ok) return { ok: false, reasons: verdict.reasons };
    if (this.ledger.find(entry => entry.type === 'bundle' && entry.bundle.id === request.id)) {
      return { ok: false, reason: '证据包编号已存在' };
    }
    const entry = this.ledger.append({ type: 'bundle', bundle: verdict.bundle, at });
    return { ok: true, bundle: entry.bundle };
  }

  retest(payload, at) {
    const verdict = scheduleRetest(
      { experimentId: payload.experimentId, coveredWindow: payload.coveredWindow, at },
      this.ledger,
    );
    if (!verdict.ok) return verdict;
    const entry = this.ledger.append(verdict.entry);
    return { ok: true, retest: entry };
  }

  continuation(payload, at) {
    const verdict = arrangeContinuation(
      { experimentId: payload.experimentId, backupStrand: payload.backupStrand },
      this.context,
      at,
    );
    if (!verdict.ok) return verdict;
    const entry = this.ledger.append(verdict.entry);
    return { ok: true, continuation: entry };
  }

  dispute(payload, at) {
    const receipt = this.ledger.find(
      entry =>
        (entry.type === 'seed-receipt' && entry.receipt.id === payload.receiptId) ||
        (entry.type === 'bundle' && entry.bundle.id === payload.receiptId),
    );
    if (!receipt) return { ok: false, reason: '原交付不存在，无法追查' };
    const original = receipt.type === 'seed-receipt' ? receipt.receipt : receipt.bundle;
    const verdict = disputeReceipt(
      original,
      payload.loopback,
      this.topology,
      this.allMeters,
      this.verifies,
    );
    const entry = this.ledger.append({
      type: 'dispute',
      receiptId: payload.receiptId,
      loopback: payload.loopback,
      ruling: verdict.ruling,
      reason: verdict.reason,
      trail: verdict.trail,
      ...(verdict.supersede ? { supersede: verdict.supersede } : {}),
      at,
    });
    return { ok: verdict.ok, ruling: verdict.ruling, reason: verdict.reason, dispute: entry };
  }

  // 旧仪表读数附注（命令指定证据包）。
  attachOld(bundleId, reading) {
    const holder = this.ledger.find(entry => entry.type === 'bundle' && entry.bundle.id === bundleId);
    if (!holder) return { ok: false, reason: '证据包不存在' };
    const verdict = attachOldReading(holder.bundle, reading, this.topology, holder.bundle.strand);
    if (!verdict.ok) return verdict;
    holder.bundle.powerOnly.push(verdict.attached); // 附注进入封存包，不改变确证依据
    return verdict;
  }

  // —— 查询 ——
  queryPaths(at) {
    const strands = [...this.topology.strands.keys()].sort();
    return strands.map(strand => {
      const state = evaluatePath(this.topology, this.allMeters, this.verifies, strand, at);
      const claim = this.claims.find(item => item.strand === strand) ?? null;
      return {
        strand,
        physical: state.physical,
        lit: state.lit,
        excitation: state.excitation,
        observedTone: state.observedTone,
        witnesses: state.witnessDirections,
        practical: state.confirmed,
        reasons: state.reasons,
        claim: claim && {
          tenant: claim.tenant,
          stableThrough: claim.stableThrough,
          mode: claim.mode ?? null,
          minContinuous: claim.minContinuous ?? null,
        },
      };
    });
  }

  queryExperiments(at) {
    const reports = listRunnableExperiments(this.experiments, this.context, at);
    const retests = new Set(
      this.ledger.filter(entry => entry.type === 'retest').map(entry => entry.experimentId),
    );
    return reports.map(report => ({ ...report, retestUsed: retests.has(report.id) }));
  }

  queryCoverage() {
    const bundles = this.ledger
      .filter(entry => entry.type === 'bundle')
      .map(entry => entry.bundle);
    const seed = this.ledger
      .filter(entry => entry.type === 'seed-receipt')
      .map(entry => ({
        id: entry.receipt.id,
        tenant: entry.receipt.tenant,
        strand: entry.receipt.strand,
        path: entry.receipt.path ?? null,
        window: entry.receipt.window,
        source: 'feed:field/receipt',
      }));
    const disputes = this.ledger
      .filter(entry => entry.type === 'dispute')
      .map(entry => ({
        receiptId: entry.receiptId,
        ruling: entry.ruling,
        reason: entry.reason,
        at: entry.at,
      }));
    return {
      protected: protectedIntervals(this.ledger),
      delivered: [...seed, ...bundles.map(bundle => ({ ...bundle, source: 'hub:bundle' }))],
      disputes,
    };
  }

  queryBookings() {
    return this.bookings.map(booking => {
      const pending = booking.kind === 'request';
      const resolves = pending
        ? null
        : this.ledger.find(
            entry =>
              (entry.type === 'seed-receipt' && entry.receipt.id === booking.ref) ||
              (entry.type === 'bundle' && entry.bundle.id === booking.ref),
          ) !== null;
      return { ...booking, pending, resolves };
    });
  }
}
