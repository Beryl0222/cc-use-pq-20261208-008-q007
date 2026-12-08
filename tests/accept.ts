import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { batch, day, desk, intake, material, scratch, sha, wire } from './fixtures.js';

const program = fileURLToPath(new URL('../src/cli.js',import.meta.url));

function cli(...args: string[]) {
  return JSON.parse(execFileSync(process.execPath,[program,...args],{encoding:'utf8'}));
}

await scratch(async directory=>{
  assert.ok(cli().commands.includes('handoff'));
  const initial = intake();
  const encoded = join(directory,'observations.ice');
  const events = await material(directory,'events.json',JSON.stringify(initial));
  const through = wire(initial).length;
  assert.equal(cli('encode','--events',events,'--output',encoded).written,through);

  const report = join(directory,'shift.json');
  const config = await material(directory,'desk.json',JSON.stringify(desk(2)));
  const shift = cli('handoff','--file',encoded,'--desk',config,'--save',report,'--chunk','1');
  assert.equal(shift.through,through);
  assert.equal(JSON.parse(await readFile(report,'utf8')).desk,'night');
  assert.equal(shift.work[0].action,'recheck-overlap');
  assert.equal(shift.sources[0].strip,'band1');
  const proof = join(directory,'proof.json');
  const certificate = cli('certify','--file',encoded,'--district','north','--sector','east',
    '--from','6','--to','18','--save',proof);
  const cursor = join(directory,'cursor.json');
  assert.equal(cli('inspect','--file',encoded,'--save',cursor).cursor.offset,through);

  const later = batch('recheck',day(9));
  const suffix = wire(later);
  await appendFile(encoded,suffix.subarray(0,-2));
  const broken = cli('inspect','--file',encoded,'--cursor',cursor,'--salvage','yes');
  assert.equal(broken.failure.issue,'truncated');
  assert.equal(broken.cursor.offset,through);
  assert.equal(broken.newlySeen.length,0);
  assert.equal(cli('verify','--file',encoded,'--proof',proof).digest,certificate.digest);
  await appendFile(encoded,suffix.subarray(-2));
  const reopened = cli('inspect','--file',encoded,'--cursor',cursor,'--chunk','3');
  assert.deepEqual(reopened.newlySeen.map((item: {batch:string})=>item.batch),['recheck']);
  assert.equal(reopened.summaries[0].batch,'recheck');
  const evidence = cli('evidence','--file',encoded,'--batch','intake','--strip','band2');
  assert.equal(JSON.parse(evidence.raw).state,'drift');

  const bytes = await readFile(encoded);
  const slabs = [bytes.subarray(0,75),bytes.subarray(75,250),bytes.subarray(250)];
  const records = [];
  for (const [i,slab] of slabs.entries()) {
    const name = 'piece'+i;
    await material(directory,name,slab);
    records.push({name,bytes:slab.length,hash:sha(slab)});
  }
  const manifest = await material(directory,'parts.json',JSON.stringify({version:1,name:'import',parts:records}));
  const apr = cli('parts','--file',manifest,'--from','70','--to','257','--chunk','2');
  assert.equal(apr.receipts.length,2);
  assert.deepEqual(apr.parts.map((item: {part:string})=>item.part),['piece0','piece1','piece2']);
  assert.equal(cli('diagnose','--file',encoded,'--chunks','1,127,65536').identical,true);

  const invalid = spawnSync(process.execPath,[program,'locate','--file',encoded,'--from','9','--to','8'],{encoding:'utf8'});
  assert.equal(invalid.status,2);
  assert.equal(JSON.parse(invalid.stderr).issue,'to');
  process.stdout.write('冻结覆盖、收据恢复、交接反馈和原文分片出处均通过实际命令验证\n');
});

await scratch(async directory=>{
  const source = join(directory,'plate-events.json');
  await material(directory,'plate-events.json',
    JSON.stringify([
      {kind:'chart',chart:'ice',version:1,origin:100,scale:10,parent:null},
      {kind:'coords',chart:'ice',version:1,code:'a',from:0,to:2},
      {kind:'begin',batch:'p1',district:'north',observed:day(8),count:1,chart:'ice',plateVersion:1},
      {kind:'sample',batch:'p1',seq:1,strip:'band1',sector:'east',ref:'a',state:'clear',note:'码字'},
      {kind:'commit',batch:'p1',count:1},
      {kind:'chart',chart:'ice',version:2,origin:200,scale:10,parent:null},
      {kind:'coords',chart:'ice',version:2,code:'a',from:0,to:2},
      {kind:'begin',batch:'p2',district:'north',observed:day(9),count:1,chart:'ice',plateVersion:2},
      {kind:'sample',batch:'p2',seq:1,strip:'band1',sector:'east',ref:'a',state:'clear',note:'同码字新原点'},
      {kind:'commit',batch:'p2',count:1},
    ]));
  const file = join(directory,'plate.ice');
  assert.equal(cli('encode','--events',source,'--output',file).written > 0,true);

  // 旧批次锁定 v1 原点 100，新批次用 v2 原点 200，相同码字得到不同绝对覆盖。
  const first = cli('trace','--file',file,'--batch','p1','--strip','band1');
  const second = cli('trace','--file',file,'--batch','p2','--strip','band1');
  assert.deepEqual(first.range,{from:100,to:120});
  assert.deepEqual(first.plate,{chart:'ice',version:1});
  assert.deepEqual(second.range,{from:200,to:220});
  assert.deepEqual(second.plate,{chart:'ice',version:2});
  assert.equal(first.code,'a');

  // 图版登记表标出过期版本，且不同分块宽度复算结果一致。
  const plates = cli('plates','--file',file,'--chart','ice');
  assert.deepEqual(plates.plates.map((p:{version:number;superseded:boolean})=>[p.version,p.superseded]),
    [[1,true],[2,false]]);
  assert.equal(cli('diagnose','--file',file,'--chunks','1,127,65536').identical,true);

  // 引用先于坐标登记到达、提交前才补齐的批次可正常接收。
  const late = join(directory,'late-events.json');
  await material(directory,'late-events.json',
    JSON.stringify([
      {kind:'chart',chart:'ice',version:1,origin:100,scale:10,parent:null},
      {kind:'begin',batch:'late',district:'south',observed:day(8),count:1,chart:'ice',plateVersion:1},
      {kind:'sample',batch:'late',seq:1,strip:'band1',sector:'east',ref:'z',state:'clear',note:'先引用'},
      {kind:'coords',chart:'ice',version:1,code:'z',from:5,to:6},
      {kind:'commit',batch:'late',count:1},
    ]));
  const lateFile = join(directory,'late.ice');
  cli('encode','--events',late,'--output',lateFile);
  const resolved = cli('trace','--file',lateFile,'--batch','late','--strip','band1');
  assert.deepEqual(resolved.range,{from:150,to:160});

  // 提交时仍未解释的引用必须整批退回（退出码 2）。
  const bad = join(directory,'bad-events.json');
  await material(directory,'bad-events.json',
    JSON.stringify([
      {kind:'chart',chart:'ice',version:1,origin:100,scale:10,parent:null},
      {kind:'begin',batch:'bad',district:'south',observed:day(8),count:1,chart:'ice',plateVersion:1},
      {kind:'sample',batch:'bad',seq:1,strip:'band1',sector:'east',ref:'nope',state:'clear',note:'缺登记'},
      {kind:'commit',batch:'bad',count:1},
    ]));
  const badFile = join(directory,'bad.ice');
  const rejected = spawnSync(process.execPath,[program,'encode','--events',bad,'--output',badFile],{encoding:'utf8'});
  assert.equal(rejected.status,2);
  assert.equal(JSON.parse(rejected.stderr).issue,'unresolved-reference');
  process.stdout.write('带版本图版、码字换算、出处追溯和整批退回均通过实际命令验证\n');
});
