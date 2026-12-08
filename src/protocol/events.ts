import type { Bytes, RawFrame } from '../wire/frames.js';
import { parseJson } from './json.js';
import { ProtocolError } from './errors.js';

export { ProtocolError };

export function demand(value: unknown, field: string, at: number, message: string): asserts value {
  if (!value) throw new ProtocolError(field, at, message);
}

export function object(value: unknown, at: number, field: string): Record<string, unknown> {
  demand(value !== null && typeof value === 'object' && !Array.isArray(value), field, at, '需要 JSON 对象');
  return value as Record<string, unknown>;
}

export function key(value: unknown, field: string, at: number): string {
  demand(typeof value === 'string' && /^[a-z][a-z0-9_-]{0,47}$/i.test(value), field, at, '编号不合法');
  return value;
}

export function integer(value: unknown, field: string, at: number, low: number, high: number): number {
  demand(typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high,
    field, at, '整数超出允许范围');
  return value;
}

export function timestamp(value: unknown, field: string, at: number): string {
  demand(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value),
    field, at, '需要 UTC 秒时刻');
  const epoch = Date.parse(value);
  demand(Number.isFinite(epoch) && new Date(epoch).toISOString() === value.replace('Z', '.000Z'),
    field, at, '无效日期');
  return value;
}

export function exact(row: Record<string, unknown>, fields: string[], at: number): void {
  const keys = Object.keys(row);
  demand(keys.length === fields.length && fields.every(field => Object.hasOwn(row, field)), 'fields', at, '字段与协议不符');
}

export interface Begin {
  kind: 'begin';
  batch: string;
  district: string;
  observed: string;
  count: number;
  // 绑定图版编号；plateVersion 给出该批锁定的图版版本。两者同时出现或同时缺省。
  chart: string | null;
  plateVersion: number | null;
}

export type SampleState = 'clear' | 'drift' | 'unknown';

export interface Sample {
  kind: 'sample';
  batch: string;
  seq: number;
  strip: string;
  sector: string;
  // 绝对坐标样本（无图版）：from/to 直接给出。
  from?: number;
  to?: number;
  // 码字引用样本（绑定图版）：按批次图版换算，提交前必须归到合法坐标。
  ref?: string;
  state: SampleState;
  note: string;
}

export interface Chart {
  kind: 'chart';
  chart: string;
  version: number;
  origin: number;
  scale: number;
  parent: string | null;
}

export interface Coords {
  kind: 'coords';
  chart: string;
  version: number;
  code: string;
  from: number;
  to: number;
}

export interface End {
  kind: 'commit' | 'cancel';
  batch: string;
  count: number;
}

export type Event = Begin | Sample | Chart | Coords | End;

export interface Located {
  event: Event;
  frame: Bytes;
  payload: Bytes;
  checksum: string;
}

export const maxSamples = 2048;
export const maxPendingRefs = 128;

// 图版坐标换算的统一边界，与样本范围上限一致。
export const coordinateLimit = 10_000_000;

export function version(value: unknown, field: string, at: number): number {
  return integer(value, field, at, 1, 1_000_000);
}

export function codeword(value: unknown, field: string, at: number): string {
  demand(typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(value), field, at, '码字不合法');
  return value;
}

function sample(row: Record<string, unknown>, at: number): Sample {
  const hasRef = Object.hasOwn(row, 'ref');
  const hasRange = Object.hasOwn(row, 'from') || Object.hasOwn(row, 'to');
  const expected = hasRef
    ? ['kind', 'batch', 'seq', 'strip', 'sector', 'ref', 'state', 'note']
    : ['kind', 'batch', 'seq', 'strip', 'sector', 'from', 'to', 'state', 'note'];
  exact(row, expected, at);
  const state = row.state;
  const note = row.note;
  demand(state === 'clear' || state === 'drift' || state === 'unknown', 'state', at, '未知观测状态');
  const checked = state as SampleState;
  demand(typeof note === 'string' && Array.from(note).length <= 240 &&
    !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(note), 'note', at, '说明过长或包含不可用字符');
  const base = { kind: 'sample' as const, batch: key(row.batch, 'batch', at),
    seq: integer(row.seq, 'seq', at, 1, maxSamples),
    strip: key(row.strip, 'strip', at), sector: key(row.sector, 'sector', at), state: checked, note };
  if (hasRef) {
    demand(!hasRange, 'ref', at, '码字引用与绝对坐标不能同时出现');
    return { ...base, ref: codeword(row.ref, 'ref', at) };
  }
  const from = integer(row.from, 'from', at, 0, coordinateLimit);
  const to = integer(row.to, 'to', at, from + 1, coordinateLimit);
  return { ...base, from, to };
}

function chart(row: Record<string, unknown>, at: number): Chart {
  exact(row, ['kind', 'chart', 'version', 'origin', 'scale', 'parent'], at);
  return {
    kind: 'chart',
    chart: key(row.chart, 'chart', at),
    version: version(row.version, 'version', at),
    origin: integer(row.origin, 'origin', at, -coordinateLimit, coordinateLimit),
    scale: integer(row.scale, 'scale', at, 1, coordinateLimit),
    parent: row.parent === null ? null : key(row.parent, 'parent', at),
  };
}

function coords(row: Record<string, unknown>, at: number): Coords {
  exact(row, ['kind', 'chart', 'version', 'code', 'from', 'to'], at);
  const from = integer(row.from, 'from', at, -coordinateLimit, coordinateLimit);
  return {
    kind: 'coords',
    chart: key(row.chart, 'chart', at),
    version: version(row.version, 'version', at),
    code: codeword(row.code, 'code', at),
    from,
    to: integer(row.to, 'to', at, from + 1, coordinateLimit),
  };
}

export function parseEvent(frame: RawFrame): Located {
  const at = frame.payload.from;
  const decoded = parseJson(frame.text, at);
  const row = object(decoded, at, 'payload');
  let event: Event;
  if (row.kind === 'sample') {
    event = sample(row, at);
  } else if (row.kind === 'begin') {
    exact(row, ['kind', 'batch', 'district', 'observed', 'count', 'chart', 'plateVersion'], at);
    demand(row.chart === null || typeof row.chart === 'string', 'chart', at, '图版须为编号或 null');
    demand((row.chart === null) === (row.plateVersion === null), 'plateVersion', at,
      '图版编号与图版版本须同时给出或同时缺省');
    const chart = row.chart === null ? null : key(row.chart, 'chart', at);
    event = { kind: 'begin', batch: key(row.batch, 'batch', at), district: key(row.district, 'district', at),
      observed: timestamp(row.observed, 'observed', at), count: integer(row.count, 'count', at, 0, maxSamples),
      chart, plateVersion: chart === null ? null : version(row.plateVersion, 'plateVersion', at) };
  } else if (row.kind === 'chart') {
    event = chart(row, at);
  } else if (row.kind === 'coords') {
    event = coords(row, at);
  } else if (row.kind === 'commit' || row.kind === 'cancel') {
    exact(row, ['kind', 'batch', 'count'], at);
    event = { kind: row.kind, batch: key(row.batch, 'batch', at),
      count: integer(row.count, 'count', at, 0, maxSamples) };
  } else {
    throw new ProtocolError('kind', at, '不支持的事件类型');
  }
  return { event, frame: frame.frame, payload: frame.payload, checksum: frame.checksum };
}
