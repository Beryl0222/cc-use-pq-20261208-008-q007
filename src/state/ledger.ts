import { createHash } from 'node:crypto';
import { coordinateLimit, demand, maxPendingRefs, type Begin, type Chart, type Coords,
  type Located, type Sample } from '../protocol/events.js';
import type { Bytes } from '../wire/frames.js';
import { PlateRegistry, type PlateNode } from './plates.js';

export type SampleEvidence = { sample: Sample; frame: Bytes; payload: Bytes; checksum: string };

// 提交时换算得到的绝对坐标样本，附加可追溯的原始码字和使用图版。
export interface ResolvedSample {
  sample: Sample;
  from: number;
  to: number;
  code: string | null;
  plate: PlateNode | null;
}

interface OpenBatch {
  opener: Begin;
  from: number;
  bound: PlateNode | null;
  samples: SampleEvidence[];
  strips: Set<string>;
  // 尚待解释的码字引用（序号），用于执行每批 128 条上限。
  pending: Set<number>;
}

export interface Edition {
  begin: Begin;
  samples: SampleEvidence[];
  resolved: ResolvedSample[];
  byteRange: Bytes;
  digest: string;
}

export interface Receipt {
  batch: string;
  district: string;
  observed: string;
  outcome: 'published' | 'replay' | 'cancelled';
  received: number;
  byteRange: Bytes;
  digest: string | null;
}

export const maxBatches = 6000;

function order(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

// 批次身份按换算后的绝对观测内容计算：同一范围的重发即使换了码字/图版或更晚重传，
// 也算同次观测。时刻、图版等元数据不参与身份。
function shape(open: OpenBatch, resolved: ResolvedSample[]) {
  return {
    batch: open.opener.batch,
    district: open.opener.district,
    samples: resolved.map(row => ({
      strip: row.sample.strip,
      sector: row.sample.sector,
      from: row.from,
      to: row.to,
      state: row.sample.state,
      note: row.sample.note,
    })),
  };
}

function identify(open: OpenBatch, resolved: ResolvedSample[]): string {
  return createHash('sha256').update(JSON.stringify(shape(open, resolved))).digest('hex');
}

export class Ledger {
  private active: OpenBatch | null = null;
  private registered = new Map<string, Edition>();
  private latestByDistrict = new Map<string, Edition>();
  readonly plates = new PlateRegistry();
  private terminalOffset = 0;
  private terminalCount = 0;
  private retainedSamples = 0;
  private chain = '0'.repeat(64);
  readonly receipts: Receipt[] = [];

  get offset(): number { return this.terminalOffset; }
  get sequence(): number { return this.terminalCount; }
  get fingerprint(): string { return this.chain; }

  get editions(): Edition[] {
    return [...this.registered.values()];
  }

  current(district?: string): Edition[] {
    if (district !== undefined) {
      const edition = this.latestByDistrict.get(district);
      return edition ? [edition] : [];
    }
    return [...this.latestByDistrict.values()].sort((a, b) => order(a.begin.district,b.begin.district));
  }

  private record(receipt: Receipt): void {
    this.terminalCount++;
    this.terminalOffset = receipt.byteRange.to;
    this.chain = createHash('sha256').update(this.chain).update(JSON.stringify(receipt)).digest('hex');
    this.receipts.push(receipt);
  }

  private onChart(located: Located, event: Chart): void {
    // 图版可以在批次接收期间更新版本；批次提交时会据此诊断绑定图版是否已过期。
    this.plates.registerChart(event, located.frame.from);
  }

  private onCoords(located: Located, event: Coords): void {
    this.plates.registerCoords(event, located.frame.from);
    // 迟到的坐标登记可能解释开放批次里挂起的引用。
    if (this.active) this.refreshPending(this.active);
  }

  private refreshPending(open: OpenBatch): void {
    if (!open.bound) return;
    for (const item of open.samples) {
      const ref = item.sample.ref;
      if (ref === undefined) continue;
      if (this.plates.resolve(open.bound, ref) !== undefined) open.pending.delete(item.sample.seq);
    }
  }

  private begin(located: Located, event: Begin): void {
    const at = located.frame.from;
    demand(!this.active, 'nested-begin', at, '上一个观测批次仍在接收中');
    demand(this.terminalCount < maxBatches, 'capacity', at, '已达到本次复核上限');
    let bound: PlateNode | null = null;
    if (event.chart !== null && event.plateVersion !== null) {
      const node: PlateNode = { chart: event.chart, version: event.plateVersion };
      demand(this.plates.isKnown(node), 'unknown-plate', at, '批次绑定的图版版本尚未登记');
      demand(this.plates.isLatest(node), 'plate-expired', at,
        '批次绑定的图版已过期，请改用最新版本重发本批');
      bound = node;
    }
    this.active = { opener: event, from: at, bound, samples: [], strips: new Set(), pending: new Set() };
  }

  private append(open: OpenBatch, located: Located, event: Sample): void {
    const at = located.frame.from;
    const seq = open.samples.length + 1;
    demand(event.seq === seq, 'sequence', at, '观测编号不连续');
    demand(seq <= open.opener.count, 'count', at, '超过登记的观测记录数');
    demand(!open.strips.has(event.strip), 'duplicate-strip', at, '一个批次不能重复登记条带');
    if (event.ref !== undefined) {
      demand(open.bound, 'plate-required', at, '码字引用样本要求批次绑定图版');
      if (this.plates.resolve(open.bound, event.ref) === undefined) {
        open.pending.add(seq);
        demand(open.pending.size <= maxPendingRefs, 'pending-limit', at,
          '尚待解释的引用超过 ' + maxPendingRefs + ' 条，本批材料退回');
      }
    } else {
      demand(open.bound === null, 'absolute-coordinate', at, '绑定图版的批次只能使用码字引用');
    }
    open.strips.add(event.strip);
    open.samples.push({ sample: event, frame: located.frame, payload: located.payload, checksum: located.checksum });
  }

  private convert(open: OpenBatch): ResolvedSample[] {
    const at = open.from;
    const resolved: ResolvedSample[] = [];
    for (const item of open.samples) {
      const { sample } = item;
      if (sample.ref !== undefined) {
        demand(open.bound, 'plate-required', at, '码字引用样本要求批次绑定图版');
        demand(this.plates.isLatest(open.bound), 'plate-expired', at, '绑定图版在本批接收期间已过期');
        const range = this.plates.resolve(open.bound, sample.ref);
        demand(range, 'unresolved-reference', at, '提交时仍有引用未归到合法坐标：' + sample.ref);
        const plate = this.plates.params(open.bound);
        demand(plate, 'unknown-plate', at, '绑定图版版本缺失');
        const from = range.from * plate.scale + plate.origin;
        const to = range.to * plate.scale + plate.origin;
        demand(Number.isSafeInteger(from) && Number.isSafeInteger(to) &&
          from >= 0 && to <= coordinateLimit && from < to,
          'coordinate-out-of-range', at, '图版换算后的坐标超出允许范围');
        resolved.push({ sample, from, to, code: sample.ref, plate: { ...open.bound } });
      } else {
        demand(sample.from !== undefined && sample.to !== undefined, 'coordinate', at, '样本缺少坐标');
        resolved.push({ sample, from: sample.from, to: sample.to, code: null, plate: null });
      }
    }
    return resolved;
  }

  private commit(open: OpenBatch, bytes: Bytes): void {
    demand(open.samples.length === open.opener.count, 'count', bytes.to, '已收观测数量与登记不符');
    const resolved = this.convert(open);
    const digest = identify(open, resolved);
    const { batch, district, observed } = open.opener;
    const previous = this.registered.get(batch);
    if (previous) {
      demand(previous.digest === digest, 'identity-conflict', bytes.to, '批次编号已经绑定不同观测');
      this.record({ batch, district, observed, byteRange: bytes, outcome: 'replay', received: open.samples.length, digest });
      return;
    }
    const current = this.latestByDistrict.get(district);
    demand(!current || current.begin.observed < observed, 'observation-order', bytes.to, '同一区域需要更新的观测时刻');
    demand(this.retainedSamples + open.samples.length <= 80_000, 'capacity', bytes.to, '已达到本次观测留存上限');
    const edition = { begin: open.opener, samples: open.samples, resolved, byteRange: bytes, digest };
    this.retainedSamples += open.samples.length;
    this.registered.set(batch, edition);
    this.latestByDistrict.set(district, edition);
    this.record({ batch, district, observed, byteRange: bytes, outcome: 'published', received: open.samples.length, digest });
  }

  apply(located: Located): void {
    const { event, frame } = located;
    if (event.kind === 'chart') { this.onChart(located, event); return; }
    if (event.kind === 'coords') { this.onCoords(located, event); return; }
    if (event.kind === 'begin') { this.begin(located, event); return; }
    const open = this.active;
    demand(open && event.batch === open.opener.batch, 'batch', frame.from, '事件与当前观测批次不符');
    if (event.kind === 'sample') { this.append(open, located, event); return; }
    demand(event.count === open.samples.length, 'count', frame.from, '收尾记录数与暂存记录不一致');
    const byteRange = { from: open.from, to: frame.to };
    if (event.kind === 'commit') {
      this.commit(open, byteRange);
    } else {
      this.record({ batch: open.opener.batch, district: open.opener.district, observed: open.opener.observed,
        byteRange, received: open.samples.length, outcome: 'cancelled', digest: null });
    }
    this.active = null;
  }

  finish(at: number): void {
    demand(!this.active, 'open-batch', at, '观测流结束时仍有未提交批次');
  }
}
