# 海冰观测流核对台

岸站把合成的观测条带和批次收尾记录交给值班员。工具在本地读取文件，标出缺测、状态冲突及需要查回的原始证据。样例坐标是虚构的整数，不能用于实际航行。

已安装 Node.js 22 或更高版本时，可从锁定的工具包构建。运行编译结果只需要 Node.js 的内置模块。

```sh
npm ci
npm run build
npm start -- --help
npm test
npm run acceptance
```

## 从样例开始

```sh
npm start -- encode --events samples/events.json --output /tmp/observation.ice
npm start -- inspect --file /tmp/observation.ice --chunk 7 --save /tmp/observation.cursor
npm start -- handoff --file /tmp/observation.ice --desk samples/desk.json
npm start -- evidence --file /tmp/observation.ice --batch first --strip band2
npm start -- certify --file /tmp/observation.ice --district north --sector east --from 2 --to 20 --save /tmp/observation.proof
npm start -- verify --file /tmp/observation.ice --proof /tmp/observation.proof
npm start -- plates --file /tmp/observation.ice
npm start -- trace --file /tmp/observation.ice --batch plate-batch --strip band1
```

带版本图版的样例见 `samples/plate-events.json`：

```sh
npm start -- encode --events samples/plate-events.json --output /tmp/plate.ice
npm start -- plates --file /tmp/plate.ice
npm start -- trace --file /tmp/plate.ice --batch plate-batch --strip band1
```

输出为 JSON。写报告、写游标和编码文件要求新路径。已存在时返回错误。命令返回码 2 表示输入或执行失败，错误从标准错误输出；使用 `--salvage yes` 则可以在成功返回的检查结果里看到已确认前缀和停止原因。

## 观测协议

一帧由 ASCII 标记 `@`、无前导零的正文 UTF-8 字节数、冒号、8 位小写 CRC32C、冒号、所声明长度的 JSON 正文和一个 LF 组成。载荷最多 65,536 字节，校验值用来发现数据损坏。所有范围用 [起点, 终点)，帧和载荷的原始字节偏移从 0 开始。读取边界与记录边界无关。

批次始于 `begin`，包含批次编号、区域编号、UTC 观测时刻和预计样本数量。每条 `sample` 有从 1 起的序号、唯一条带编号、扇区、范围、观测状态和简短说明。收尾是 `commit` 或 `cancel`，写出已收到的样本数，只有样本收齐时才能提交。当前协议每次接收一个开放批次。相同批次的等价重传有自己的收据，首次接受的原文仍保持原位。每区域的后续新结果需采用更晚的观测时刻。

覆盖状态有缺测（empty）、未知（unknown）、无浮冰（clear）、有浮冰（drift）和证据冲突（disputed）。未知表明有条带但观测无法判断；缺测表明该范围没有可用条带。重叠的有浮冰和无浮冰条带会标出冲突区域。交接单按区间分派复核或补测，引用固定大小的证据表并注明哪些引用因上限未列。

## 带版本的图版与码字坐标

站点常用少量码字反复表达坐标，但同一条带编号不能在切换观测图后被当成同一位置。协议在全局维护带版本的图版和坐标登记：

- `chart` 登记图版 `{chart, version, origin, scale, parent}`。同一图版编号出现更新版本后，旧版本标记为过期（`superseded`）。`parent` 指向另一图版编号，登记时固定到当时的最新版本，用于码字继承和原点/比例换算；父图版缺失报 `unknown-parent`，继承链出现回环报 `chart-cycle`，同版本参数不一致报 `plate-conflict`。
- `coords` 登记某图版版本下的码字 `{chart, version, code, from, to}`。坐标引用可以先于登记到达，但提交前每个码字都必须沿图版继承链解析到合法范围，否则整批以 `unresolved-reference` 退回；同码字范围冲突报 `coordinate-conflict`。
- `begin` 增加 `chart` 与 `plateVersion`（两者同时给出或同时为 `null`）。绑定图版的批次锁定该版本，批次内只能发送带 `ref` 码字的样本；不绑图版的批次只能发送带绝对 `from/to` 的样本。绑定未登记图版报 `unknown-plate`，绑定过期版本报 `plate-expired`。
- 换算按批次锁定的图版进行：`绝对坐标 = 码字坐标 × scale + origin`。提交时若锁定图版已在接收期间更新，同样诊断为 `plate-expired`，避免把旧观测挂到新图上。
- 批次身份按换算后的绝对观测内容计算，不包含时刻、码字或图版。因此调整原点后，两个批次复用相同码字会得到不同绝对覆盖；而换算后范围一致的重发仍判为同次观测（`replay`），首次接受的原文与首版图版保持原位。`trace` 可查每条观测的原始码字、使用图版和换算范围。
- 单批最多保留 128 条尚待解释的引用，超出即在第 129 条以 `pending-limit` 明确退回这批材料；该批不产生收据，后续带完整图版坐标的批次仍可正常接收。

`plates` 列出全部图版版本、原点比例、父图版、过期标记和已登记码字；`trace` 按批次和条带返回换算范围、原始码字与图版出处。

## 复核和恢复

`timeline` 按区域查询历史观测；`changes` 对比同一区域两个时刻的范围变化；`coverage` 查询指定批次和扇区；`locate` 从源字节反查；`areas` 用责任区域登记表统计不可判读的长度。`diagnose` 可在多种读入宽度下复算收据、覆盖、出处及错误位置，输出分项摘要。

可以用旧的 `--cursor` 再次检查已追加的同一文件。工具复算游标之前的完整前缀并核对摘要和收据链。截断或中途改写时返回原因。证明则固定到原先生成证明的位置，即使文件后来追加也可复核当时的覆盖。

`parts` 读取同目录下的分片清单。清单结构为 `{"version":1,"name":"incoming","parts":[{"name":"piece1","bytes":12,"hash":"小写 SHA-256"}]}`。索引内的范围用拼接后的逻辑字节坐标，返回命中的文件及文件内坐标。分片内容无法核实时整份清单退回。

`receipts` 按源收尾顺序查收据。`--after` 指定上一条已检查的序号，`--limit` 限制当前页数量，也可按 `--district` 或 `--outcome` 筛选。将返回的 `next` 作为下一页参数，空值表示已到结尾。
