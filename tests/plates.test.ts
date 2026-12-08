import assert from 'node:assert/strict';
import test from 'node:test';
import { scan } from '../src/run/scan.js';
import { encodeEvents } from '../src/run/encode.js';
import { summarize } from '../src/view/coverage.js';
import { trace } from '../src/view/audit.js';
import { maxPendingRefs } from '../src/protocol/events.js';
import { atEvery, chart, coded, coords, day, end, plateBegin, wire } from './fixtures.js';
import type { Event } from '../src/protocol/events.js';

async function run(events: Event[], salvage = false) {
  return scan(atEvery(wire(events), 7), salvage);
}

// 图版：origin=100, scale=10。码字 a -> [0,2) 换算为 [100,120)，b -> [2,4) -> [120,140)。
function plateV1(version = 1, origin = 100) {
  return [
    chart('ice', version, origin, 10),
    coords('ice', version, 'a', 0, 2),
    coords('ice', version, 'b', 2, 4),
  ];
}

test('带版本坐标登记与引用，引用先于登记到达，提交前归到合法坐标', async () => {
  const events: Event[] = [
    chart('ice', 1, 100, 10),
    plateBegin('b1', 'ice', 1, 1),
    coded('b1', 1, 'a'),
    coords('ice', 1, 'a', 0, 2),
    end('b1', 1),
  ];
  const { ledger, failure } = await run(events);
  assert.equal(failure, null);
  const edition = ledger.editions[0];
  assert.deepEqual(edition.resolved[0].from, 100);
  assert.deepEqual(edition.resolved[0].to, 120);
  assert.equal(edition.resolved[0].code, 'a');
  assert.deepEqual(edition.resolved[0].plate, { chart: 'ice', version: 1 });
  const spans = summarize(edition, { sector: 'east', from: 90, to: 130 }).sectors[0].spans;
  assert.deepEqual(spans.map(s => [s.from, s.to, s.state]), [
    [90, 100, 'empty'], [100, 120, 'clear'], [120, 130, 'empty'],
  ]);
});

test('提交时仍有未解释引用则整批拒绝', async () => {
  const events: Event[] = [
    chart('ice', 1, 100, 10),
    plateBegin('b1', 'ice', 1, 1),
    coded('b1', 1, 'missing'),
    end('b1', 1),
  ];
  const { failure, ledger } = await run(events, true);
  assert.equal(failure?.issue, 'unresolved-reference');
  assert.equal(ledger.receipts.length, 0);
});

test('绑定未登记或已过期图版版本分别诊断', async () => {
  const unknown = [
    plateBegin('b1', 'ice', 9, 0),
    end('b1', 0),
  ];
  assert.equal((await run(unknown, true)).failure?.issue, 'unknown-plate');

  const expired: Event[] = [
    ...plateV1(1),
    chart('ice', 2, 200, 10),
    plateBegin('b1', 'ice', 1, 0),
    end('b1', 0),
  ];
  assert.equal((await run(expired, true)).failure?.issue, 'plate-expired');
});

test('图版在批次接收期间过期可诊断，迟到坐标不能救活已交接批次', async () => {
  const events: Event[] = [
    ...plateV1(1),
    plateBegin('b1', 'ice', 1, 1),
    coded('b1', 1, 'a'),
    chart('ice', 2, 200, 10),
    coords('ice', 2, 'a', 0, 2),
    end('b1', 1),
  ];
  const { failure } = await run(events, true);
  assert.equal(failure?.issue, 'plate-expired');
});

test('新版图调整原点，两个批次复用相同码字得到不同绝对覆盖', async () => {
  const events: Event[] = [
    ...plateV1(1, 100),
    plateBegin('old', 'ice', 1, 1),
    coded('old', 1, 'a'),
    end('old', 1),
    chart('ice', 2, 200, 10),
    coords('ice', 2, 'a', 0, 2),
    plateBegin('new', 'ice', 2, 1, day(9)),
    coded('new', 1, 'a'),
    end('new', 1),
  ];
  const { ledger, failure } = await run(events);
  assert.equal(failure, null);
  const oldEdition = ledger.editions.find(e => e.begin.batch === 'old')!;
  const newEdition = ledger.editions.find(e => e.begin.batch === 'new')!;
  assert.deepEqual([oldEdition.resolved[0].from, oldEdition.resolved[0].to], [100, 120]);
  assert.deepEqual([newEdition.resolved[0].from, newEdition.resolved[0].to], [200, 220]);
  assert.equal(newEdition.resolved[0].code, 'a');
  assert.deepEqual(newEdition.resolved[0].plate, { chart: 'ice', version: 2 });
  // 旧批次绑定信息保持不变。
  assert.deepEqual(oldEdition.resolved[0].plate, { chart: 'ice', version: 1 });
});

test('换算后相同范围的重发判为同次观测，原始码字和图版仍可查', async () => {
  const first: Event[] = [
    ...plateV1(1, 100),
    plateBegin('same', 'ice', 1, 1),
    coded('same', 1, 'a'),
    end('same', 1),
  ];
  // 重发改用新版本图版（原点不同但码字登记同步调整），换算后仍是 [100,120)。
  const replay: Event[] = [
    chart('ice', 2, 50, 5),
    coords('ice', 2, 'a', 10, 14),
    plateBegin('same', 'ice', 2, 1, day(9)),
    coded('same', 1, 'a'),
    end('same', 1),
  ];
  const { ledger, failure } = await run([...first, ...replay]);
  assert.equal(failure, null);
  assert.deepEqual(ledger.receipts.map(r => [r.batch, r.outcome]), [
    ['same', 'published'], ['same', 'replay'],
  ]);
  assert.equal(ledger.editions.length, 1);
  const edition = ledger.editions[0];
  assert.deepEqual([edition.resolved[0].from, edition.resolved[0].to], [100, 120]);
  // 首次接受的原文仍保持原位，记录的是首版图版。
  assert.deepEqual(edition.resolved[0].plate, { chart: 'ice', version: 1 });
  assert.equal(trace(ledger, 'same', 'band1').code, 'a');
  assert.deepEqual(trace(ledger, 'same', 'band1').plate, { chart: 'ice', version: 1 });
});

test('循环依赖与图版参数冲突被诊断', async () => {
  // a 为根，b 继承 a，c 继承 b；再登记新版本 a@2 继承 c。
  // 沿当前最新父链回溯：a@2 -> c@1 -> b@1 -> a@2，构成循环。
  const cyclic: Event[] = [
    chart('a', 1, 0, 1),
    chart('b', 1, 0, 1, 'a'),
    chart('c', 1, 0, 1, 'b'),
    chart('a', 2, 0, 1, 'c'),
  ];
  assert.equal((await run(cyclic, true)).failure?.issue, 'chart-cycle');

  // 直接以自身为父在登记时即找不到父图版。
  const selfCycle: Event[] = [
    chart('solo', 1, 0, 1, 'solo'),
  ];
  assert.equal((await run(selfCycle, true)).failure?.issue, 'unknown-parent');

  const conflict: Event[] = [
    chart('ice', 1, 100, 10),
    chart('ice', 1, 101, 10),
  ];
  assert.equal((await run(conflict, true)).failure?.issue, 'plate-conflict');

  const badParent: Event[] = [
    chart('child', 1, 0, 1, 'ghost'),
  ];
  assert.equal((await run(badParent, true)).failure?.issue, 'unknown-parent');
});

test('码字沿父图版继承链解析，父链缺失坐标时回退到父版', async () => {
  const events: Event[] = [
    chart('base', 1, 0, 1),
    coords('base', 1, 'shared', 5, 7),
    chart('child', 1, 1000, 1, 'base'),
    plateBegin('b1', 'child', 1, 2),
    coded('b1', 1, 'shared'),
    coded('b1', 2, 'local'),
    coords('child', 1, 'local', 0, 1),
    end('b1', 2),
  ];
  const { ledger, failure } = await run(events);
  assert.equal(failure, null);
  const resolved = ledger.editions[0].resolved;
  assert.deepEqual([resolved[0].from, resolved[0].to], [1005, 1007]);
  assert.deepEqual([resolved[1].from, resolved[1].to], [1000, 1001]);
});

test('单批最多保留 128 条待解释引用，超出退回，下一批完整材料仍可接收', async () => {
  const make = (count: number, batchId: string): Event[] => [
    plateBegin(batchId, 'ice', 1, count),
    ...Array.from({ length: count }, (_, i) => coded(batchId, i + 1, 'w' + i)),
    end(batchId, count),
  ];
  const oversized: Event[] = [
    ...plateV1(1),
    ...make(maxPendingRefs + 1, 'too-big'),
  ];
  const rejected = await run(oversized, true);
  assert.equal(rejected.failure?.issue, 'pending-limit');
  assert.equal(rejected.ledger.receipts.length, 0);

  // 恰好 128 条且随后登记全部坐标，仍可提交。
  const exact = maxPendingRefs;
  const good: Event[] = [
    ...plateV1(1),
    plateBegin('full', 'ice', 1, exact),
    ...Array.from({ length: exact }, (_, i) => coded('full', i + 1, 'w' + i)),
    ...Array.from({ length: exact }, (_, i) => coords('ice', 1, 'w' + i, i, i + 1)),
    end('full', exact),
  ];
  const accepted = await run(good);
  assert.equal(accepted.failure, null);
  assert.equal(accepted.ledger.receipts[0].outcome, 'published');

  // 被退回的批次之后，下一批带完整图版坐标的观测仍可接收。
  const next: Event[] = [
    ...plateV1(1),
    plateBegin('next', 'ice', 1, 1, day(10)),
    coded('next', 1, 'a'),
    end('next', 1),
  ];
  const clean = await run([...plateV1(1), ...next]);
  assert.equal(clean.failure, null);
  assert.equal(clean.ledger.receipts[0].batch, 'next');
});

test('迟到的图版坐标不会改变已经交接的观测', async () => {
  const first: Event[] = [
    ...plateV1(1, 100),
    plateBegin('sealed', 'ice', 1, 1),
    coded('sealed', 1, 'a'),
    end('sealed', 1),
  ];
  const before = await run(first);
  const sealedRange = [before.ledger.editions[0].resolved[0].from,
    before.ledger.editions[0].resolved[0].to];
  const sealedDigest = before.ledger.editions[0].digest;

  // 交接之后才出现的新坐标和新版图版，不能反向影响已提交批次。
  // 这里只登记不冲突的新码字和新版本，旧批次仍锁定首版图版与首次换算结果。
  const after: Event[] = [
    coords('ice', 1, 'lateword', 90, 95),
    chart('ice', 2, 500, 10),
    coords('ice', 2, 'a', 0, 9),
    coords('ice', 2, 'lateword', 0, 1),
  ];
  const merged = await run([...first, ...after]);
  const edition = merged.ledger.editions.find(e => e.begin.batch === 'sealed')!;
  assert.equal(edition.digest, sealedDigest);
  assert.deepEqual([edition.resolved[0].from, edition.resolved[0].to], sealedRange);
  assert.deepEqual(edition.resolved[0].plate, { chart: 'ice', version: 1 });

  // 已交接后若尝试用不同范围重登记同一码字，协议直接拒绝而不是悄悄改写。
  const tampered = await run([...first, coords('ice', 1, 'a', 90, 95)], true);
  assert.equal(tampered.failure?.issue, 'coordinate-conflict');
});

test('换算结果落到合法坐标范围之外时整批拒绝', async () => {
  const events: Event[] = [
    chart('ice', 1, -1000, 10),
    coords('ice', 1, 'a', 0, 2),
    plateBegin('b1', 'ice', 1, 1),
    coded('b1', 1, 'a'),
    end('b1', 1),
  ];
  assert.equal((await run(events, true)).failure?.issue, 'coordinate-out-of-range');
});

test('绝对坐标批次与图版批次互斥，编码路径同样校验', async () => {
  const mixedRef: Event[] = [
    ...plateV1(1),
    plateBegin('b1', 'ice', 1, 1),
    { kind: 'sample', batch: 'b1', seq: 1, strip: 'band1', sector: 'east',
      from: 1, to: 2, state: 'clear', note: 'n' },
    end('b1', 1),
  ];
  assert.equal((await run(mixedRef, true)).failure?.issue, 'absolute-coordinate');

  const strayRef: Event[] = [
    { kind: 'begin', batch: 'b2', district: 'north', observed: day(8), count: 1,
      chart: null, plateVersion: null },
    coded('b2', 1, 'a'),
    end('b2', 1),
  ];
  assert.equal((await run(strayRef, true)).failure?.issue, 'plate-required');

  // encodeEvents 复用同一套账本语义。
  assert.throws(() => encodeEvents(strayRef), /图版/);
});
