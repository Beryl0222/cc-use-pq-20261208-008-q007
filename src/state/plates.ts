import { demand, type Chart, type Coords } from '../protocol/events.js';

export interface PlateNode {
  chart: string;
  version: number;
}

export interface PlateRecord {
  event: Chart;
  // 图版登记时固定下来的父图版节点；迟到的坐标登记不会改写这条边。
  parent: PlateNode | null;
  // 同一图版编号出现更新版本后，旧版本即过期。
  superseded: boolean;
  order: number;
}

export interface PlateView {
  chart: string;
  version: number;
  origin: number;
  scale: number;
  parent: PlateNode | null;
  superseded: boolean;
  codes: { code: string; from: number; to: number }[];
}

type CodeMap = Map<string, { from: number; to: number }>;

/**
 * 图版与带版本坐标登记的全局登记表。
 * 坐标引用可以先于坐标登记到达，因此这里只负责登记与按需解析，
 * 不在样本进入时固化解析结果。
 */
export class PlateRegistry {
  private plates = new Map<string, Map<number, PlateRecord>>();
  private codes = new Map<string, Map<number, CodeMap>>();
  private sequence = 0;

  private plateKey(node: PlateNode): string {
    return node.chart + '@' + node.version;
  }

  private findPlate(node: PlateNode): PlateRecord | undefined {
    return this.plates.get(node.chart)?.get(node.version);
  }

  registerChart(event: Chart, at: number): void {
    let family = this.plates.get(event.chart);
    if (!family) {
      family = new Map();
      this.plates.set(event.chart, family);
    }
    const existing = family.get(event.version);
    if (existing) {
      demand(existing.event.origin === event.origin && existing.event.scale === event.scale &&
        JSON.stringify(existing.event.parent) === JSON.stringify(event.parent),
        'plate-conflict', at, '同一图版版本重复登记但参数不一致');
      return;
    }

    let parentNode: PlateNode | null = null;
    if (event.parent !== null) {
      const parentFamily = this.plates.get(event.parent);
      demand(parentFamily && parentFamily.size > 0, 'unknown-parent', at, '父图版尚未登记');
      const parentVersion = Math.max(...parentFamily.keys());
      parentNode = { chart: event.parent, version: parentVersion };
    }

    const node: PlateNode = { chart: event.chart, version: event.version };
    // 先把新版本放入家族并成为最新版本（旧版本标记过期），父边固定为登记时刻的父图版版本。
    const priorSuperseded = [...family.values()].map(record => record.superseded);
    for (const record of family.values()) record.superseded = true;
    const order = this.sequence++;
    const created: PlateRecord = { event, parent: parentNode, superseded: false, order };
    family.set(event.version, created);

    // 再沿“当前最新父图版”关系回溯：新版本已是本家族最新版本，
    // 因此任何经由父链回到该节点的路径都是循环依赖。
    const guard = new Set<string>();
    let probe: PlateNode | null = parentNode;
    try {
      while (probe) {
        const key = this.plateKey(probe);
        demand(!guard.has(key) && key !== this.plateKey(node), 'chart-cycle', at, '图版继承链存在循环依赖');
        guard.add(key);
        const parentRecord = this.findPlate(probe);
        demand(parentRecord, 'unknown-parent', at, '父图版链中途缺失');
        probe = parentRecord.event.parent === null
          ? null
          : this.latestNode(parentRecord.event.parent);
      }
    } catch (error) {
      // 校验失败时回滚插入，避免半登记图版污染登记表。
      family.delete(event.version);
      let i = 0;
      for (const record of family.values()) record.superseded = priorSuperseded[i++];
      this.sequence = order;
      throw error;
    }

    let codeFamily = this.codes.get(event.chart);
    if (!codeFamily) {
      codeFamily = new Map();
      this.codes.set(event.chart, codeFamily);
    }
    if (!codeFamily.has(event.version)) codeFamily.set(event.version, new Map());
  }

  private latestNode(chartId: string): PlateNode | null {
    const family = this.plates.get(chartId);
    if (!family || family.size === 0) return null;
    return { chart: chartId, version: Math.max(...family.keys()) };
  }

  registerCoords(event: Coords, at: number): void {
    const plate = this.plates.get(event.chart)?.get(event.version);
    demand(plate, 'unknown-plate', at, '坐标登记指向尚未登记的图版版本');
    let family = this.codes.get(event.chart);
    if (!family) {
      family = new Map();
      this.codes.set(event.chart, family);
    }
    let table = family.get(event.version);
    if (!table) {
      table = new Map();
      family.set(event.version, table);
    }
    const previous = table.get(event.code);
    if (previous) {
      demand(previous.from === event.from && previous.to === event.to,
        'coordinate-conflict', at, '同一码字重复登记但范围不一致');
      return;
    }
    table.set(event.code, { from: event.from, to: event.to });
  }

  isKnown(node: PlateNode): boolean {
    return this.findPlate(node) !== undefined;
  }

  params(node: PlateNode): { origin: number; scale: number } | undefined {
    const record = this.findPlate(node);
    return record ? { origin: record.event.origin, scale: record.event.scale } : undefined;
  }

  isLatest(node: PlateNode): boolean {
    const family = this.plates.get(node.chart);
    if (!family) return false;
    const latest = Math.max(...family.keys());
    return latest === node.version;
  }

  /** 按图版继承链解析码字；任何一层未登记都视为尚待解释。 */
  resolve(node: PlateNode, code: string): { from: number; to: number } | undefined {
    const guard = new Set<string>();
    let cursor: PlateNode | null = node;
    while (cursor) {
      const key = this.plateKey(cursor);
      if (guard.has(key)) return undefined;
      guard.add(key);
      const hit = this.codes.get(cursor.chart)?.get(cursor.version)?.get(code);
      if (hit) return hit;
      cursor = this.findPlate(cursor)?.parent ?? null;
    }
    return undefined;
  }

  list(): PlateView[] {
    const views: PlateView[] = [];
    for (const [chartId, family] of this.plates) {
      for (const [version, record] of family) {
        const table = this.codes.get(chartId)?.get(version);
        views.push({
          chart: chartId, version, origin: record.event.origin, scale: record.event.scale,
          parent: record.parent, superseded: record.superseded,
          codes: table ? [...table.entries()]
            .map(([code, range]) => ({ code, from: range.from, to: range.to }))
            .sort((a, b) => a.code < b.code ? -1 : Number(a.code > b.code)) : [],
        });
      }
    }
    return views.sort((a, b) =>
      (a.chart < b.chart ? -1 : Number(a.chart > b.chart)) || a.version - b.version);
  }
}
