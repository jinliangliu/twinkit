# 管内介质流动回放方案（Flow Replay）

状态：**P0 契约、P1 管壁着色/时间轴/读数牌、P2 L1 沿轴箭头、P3 L2 粒子相位已实施；误差门槛未冻结**。数据源限定为**离线仿真结果回放**——不接实时遥测、不经浏览器网关、不做 CFD、不下发任何控制。须注意：P3 的粒子相位为单位置偏移的分段线性积分，**不是** GPU 实例化或 CFD 仿真；误差门槛仍需真实仿真样例冻结。

## 0. 一句话结论

管道、计量、调压件内的介质流动，是**过程工程的产物**，不是装配几何。TwinKit 只做它的**只读可视化代理**：离散测点 × 时间片 → 沿流路的 1D 插值 → 管壁着色 / 沿轴箭头 / 粒子相位。求解仍由外部仿真器完成，结果作为独立叠加层按 `assemblyId` 关联，不写入 `Assembly_Definition.json`。

## 1. 真源与代理边界（L0 红线）

| 层 | 谁拥有 | 形态 | TwinKit 的角色 |
|---|---|---|---|
| 真源 | 过程/仿真工程师 | CFD 或 1D 水力求解结果（含网格与工况假设） | 不生成、不改写、不逆向 |
| 交接物 | 仿真导出工具 | `flow-network.json` + `flow-series.bin`（时间片序列） | 只读加载，校验后消费 |
| 可视化代理 | TwinKit viewer / studio | 管壁颜色、沿轴箭头、粒子相位 | 明确标注"回放预览，非 CFD、非实测" |

三条不可越界：

1. 不得从 Draco/GLB 网格反推流场。管壁是几何，内部是空的；流动数据只能来自仿真或实测导出。
2. 不得把回放结果当工程依据。UI 必须常驻 `Replay of simulation · not CFD, not measured` 文案；图例给出数据来源字段。
3. 不得把回放接到控制链路。`POST /control` 的默认关闭策略不变；回放层无 `send`、无写接口。

## 2. 四段数据链路

```mermaid
flowchart LR
  subgraph DESIGN["设计态"]
    A["仿真求解器<br/>外部"] --> B["flow-network.json<br/>flow-series.bin"]
    S["Studio 设计态"] -->|"按 assemblyId 关联、预览"| B
  end
  subgraph RUNTIME["运行态"]
    B -->|"只读加载"| T["Twin / Viewer<br/>回放渲染层"]
    T --> R["管壁着色 + 沿轴箭头 + 粒子相位"]
  end
  subgraph GW["网关"]
    G["业务后端 + 工业网关<br/>鉴权 · 节流 · 审计"]
  end
  subgraph DEV["设备侧"]
    P["PLC / SCADA"]
  end
  T -.->|"禁止直连：回放层无写入通道"| X["✕ 设备侧"]
  P -->|"实时遥测：本方案不涉及"| G
  G -.->|"本方案不接"| T
```

要点：离线回放路径完全位于"设计态产物 → 运行态只读渲染"之内，**不经过网关、不触达设备侧**。图中网关与设备侧保留仅为划清边界，本方案不与其发生数据流。

## 3. 契约：`flow-network.json`（流路拓扑）

这是**独立叠加层**，按 `assemblyId` 关联，不进 `Assembly_Definition.json`（后者 `additionalProperties: false`，且是几何与装配的唯一契约）。存储位置与版本策略另定；首期与定义同目录分发。

```ts
// packages/protocol/src/flow.ts（拟新增，DOM-free）
export type Vec3 = readonly [number, number, number];

/** 一条流路：从管段节点序列派生的有向中心轴线。 */
export interface FlowPath {
  id: string;                 // 稳定 id，供时间片引用
  /** 节点 id 序列，顺序即流向（从上游到下游）。 */
  nodeIds: readonly string[];
  /** 轴线采样点，世界坐标、米、右手系。至少 2 点。 */
  axis: readonly Vec3[];
  /**
   * 管内半径，米，有限且 > 0。几何约束与 v=Q/A 换算都依赖它。
   * 缺失或非法 → 整层拒绝加载：宁可不画，不可让箭头穿壁。
   */
  innerRadius: number;
  /** 该流路的介质标签，仅展示，不参与计算。 */
  medium?: string;
}

/** 点状设备：计量或调压件，读数按通道索引绑定。 */
export interface FlowDevice {
  id: string;
  nodeId: string;
  kind: 'meter' | 'regulator';
  /**
   * `FlowNetwork.channels` 中的通道名。设备读数取该通道在设备节点
   * 对应轴线样本处的标量值，不另建信号表——通道目录见下。
   */
  channel: string;
  /** 展示单位；回放层只做单位换算后的显示，不改数值语义。 */
  unit?: string;
}

/** 二进制中的一列。每列占一个 float；向量由三列组成。 */
export interface FlowChannel {
  /** 列名，全网络唯一。 */
  name: string;
  /** 诊断量或工程量，用于图例、着色语义与向量分组。 */
  kind: 'pressure' | 'flowRate' | 'temperature' | 'velocity';
  unit: string;
  /**
   * `kind==='velocity'` 时必填：向量组 id 与分量标识。
   * 同一 `group` 的 x/y/z 三列必须在 `channels` 中**连续且按此顺序**出现，
   * 加载期校验；标量通道不得带此字段。
   */
  vector?: { group: string; component: 'x' | 'y' | 'z' };
}

export interface FlowNetwork {
  schema: 'twinkit.flow-network.v1';
  assemblyId: string;
  /** 关联的定义版本；版本不匹配时拒绝加载，不静默套用。 */
  definitionVersion: string;
  /** 全部路径轴线的采样点按 paths 顺序拼接后的全局序号，即二进制样本下标。 */
  sampleOffsets: readonly number[];
  /** 二进制中的全部列（标量通道 + 向量分量列），顺序即列顺序。 */
  channels: readonly FlowChannel[];
  paths: readonly FlowPath[];
  devices: readonly FlowDevice[];
}
```

约束：

- `axis` 至少 2 点，有限坐标；`innerRadius` 有限且 > 0。加载期逐点校验，拒绝对非有限值建场。
- `sampleOffsets.length === paths.length + 1`，单调递增，末值等于二进制 `sampleCount`；第 i 条路径占用 `[sampleOffsets[i], sampleOffsets[i+1])` 段。这让样本可归因到路径，也定义了"第 j 个样本在哪条轴线上"。
- `nodeIds` 必须都能在目标定义的 draft 里解析；任一缺失则**整层拒绝加载**，不部分显示——与 `resolveAssets` 的"加载期失败而非渲染空场景"同一原则。
- `channels` 非空、名字唯一；`devices[].channel` 必须命中其中一项**标量**通道（kind ≠ velocity），否则拒绝加载——表计读数是标量。
- 每个 `velocity` 向量组必须恰好有 x/y/z 三列且连续按序出现；缺失、重复或乱序都拒绝加载。L1/L2 从这三列构造 `(vx, vy, vz)`，它是速度向量，不是旋转四元数。一份网络若含多个 velocity 组，加载期拒绝——首期只支持单一流场；多工况/多介质分组留待后续契约版本。
- `definitionVersion` 与当前文档版本不符时报错并要求重新导出，因为节点 id 会随草稿编辑变化（id 由资产内容决定，但拓扑是导出时快照）。

## 4. 契约：`flow-series.bin`（时间片序列）

文本 JSON 在大量测点 × 时间片下体积和无用解析开销都不可接受；首期采用**固定 stride 的二进制**，通道目录与样本归因由 `flow-network.json` 描述。

布局（小端，float32；`channelCount` 来自 `FlowNetwork.channels.length`）：

```
header:  magic 'TKF1'(4B) | u32 frameCount | u32 sampleCount | u32 channelCount
frames:  frameCount × [
           f32 tSeconds,
           f32[sampleCount][channelCount]   // 按 channels 顺序的列值
         ]
```

- 这是**交换格式**，不是任何着色器的 storage 布局。`channelCount` = `channels.length`，其中 velocity 组占三列。加载层把它重打包：压力通道 → `packPressureField` 的 `[x,y,z,Pa]` stride 16；速度向量组的 x/y/z 三列 → `packFlowField` 的 `[pos.xyz,0,vel.xyz,0]` stride 32，位置取自轴线样本。**不得**把本布局直接当 storage 绑定——两者都不兼容。
- 样本位置不存于二进制，来自 `FlowNetwork.paths[].axis` 的拼接序列（见 `sampleOffsets`）；二进制只存时间片上的标量列。这消除了位置冗余，也让几何约束有唯一真源。
- `tSeconds` 单调递增且严格有限；非单调文件在加载期拒绝——回放不允许时间倒流造成游标错乱。
- 每个 `(frame, sample)` 的各通道值必须全为有限数；`NaN`/`Inf` 视为导出失败，不让无效值进入着色器（参照 `fieldScalar` 的有限性检查与次正规归零）。
- 体量口径：`16 + frameCount × (4 + sampleCount × channelCount × 4) B`。例如 `channelCount=4`、600 帧 × 4096 样本 ≈ 39.3 MB——导出工具须给出上限告警，超出时提示降采样，而不是静默截断。
- `channelCount` 与 `FlowNetwork.channels.length` 不符时拒绝加载；不靠"约定恰好是 4"运行。

## 5. 采样与呈现管线（复用现有 IDW 底座）

现状：`packages/core/src/flow-field.ts` 与 `pressure-field.ts` 已提供 `FlowSample`/`PressureSample` 的 IDW 插值、`packFlowField` 的 f32 布局、`FLOW_IDW_WGSL` 计算着色器；`packages/viewport/src/flow-executor.ts` 已有 WebGPU → Worker → 主线程三级回退，并有 4096×65536 的基准（Worker 1182 ms、主线程最长间隔 6.3 ms）。

**关键判断：不要把这套全场 3D 网格直接套到管道。** `flowGrid()` 在世界包围盒上铺 16³ 查询点，会渗出管壁并污染相邻零件。管内呈现必须把查询点约束在流路轴线上。

分三级，按需启用：

| 级别 | 呈现 | 数据源 | 实现要点 |
|---|---|---|---|
| L0 | 管壁标量着色 | `pressure` 通道 | 取路径轴线上采样点的插值压力，映射到蓝→红标尺；只着流路关联节点。GPU 后端需把 HSL 映射实现为着色器内的 RGB 转换，并与 canvas 2D 路径共用同一色标函数口径 |
| L1 | 沿轴流向箭头 | 三分量速度通道 | `instanced arrows`：箭头位置=轴线采样点，方向=速度矢量，颜色=速度模长；复用 `FlowExecutor` 的回退链 |
| L2 | 粒子相位动画 | 三分量速度通道 | 相位沿轴线按 `v(t)` 积分推进，纯 GPU 逐帧更新实例矩阵；**不重算全场** |

"三分量速度"指 `(vx, vy, vz)` 三个 float，**不是**旋转四元数 `[x,y,z,w]`——后者是 `Transform.rotation` 的约定，两者不得混用。

L2 的时间基准独立于渲染帧：`tSeconds` 由回放游标给出，粒子相位是**绝对时间的纯函数**（从 `t0` 起按 `v(t)` 累积弧长，可缓存但不能依赖上一帧的增量状态），因此时间往返回到同一 `t` 必得同一相位；时间片之间线性插值，不跨帧外推。

## 6. 时间轴与交互契约

| 项 | 约定 |
|---|---|
| 游标 | `t ∈ [t0, tN]`，可拖拽、可播放/暂停、可设倍速 0.25×–2× |
| 定位 | 按 `tSeconds` 二分定位相邻两帧并线性插值；O(log n)，不做全表扫描 |
| 空态 | 无 `flow-network.json` 时 Field 工具不出现流路项，状态显示 `No flow data` |
| 异常态 | 版本不符 / 节点缺失 / 非有限值 / 非单调时间 → 就近报错并给出导出工具修复命令，不显示半幅流场 |
| 极限态 | 4096 样本以上给降级提示；长介质名省略号 + `title` 全名 |
| 无障碍 | 时间轴是带 `aria-label` 的 range，读数区 `aria-live="polite"`；每个箭头以**长度 + 颜色**双通道编码速度，色标附数值，颜色不是唯一信息 |

## 7. 验收口径（可量化、可测，非"效果更好"）

所有门槛在 P0 冻结前必须用真实仿真导出样例复核；无真实数据时本节是**待校准目标**，不是已达标声明。

| 项 | 门槛与判定方法 |
|---|---|
| 几何约束 | 箭头完整几何（中心距 + 箭头半长，按速度方向投影）必须落在管内：`dist(中心,轴线) + halfLength × sinθ ≤ innerRadius`。样本点取轴线本身，测试逐实例计算并断言，不只查中心 |
| 数值一致性 | 卡帧（相邻 `tSeconds` 精确命中）读出值与 `flow-series.bin` 对应 `Float32Array` 逐值比对，绝对误差 ≤ 1e-5；插值帧按线性公式独立复算比对。CPU 双精度累加与 WGSL `vec3<f32>` 累加精度模型不同，回退一致性暂定**相对误差 1e-4**，P0 用真实样例实测后冻结 |
| 稳定性 | 同帧重复渲染结果按 `Float32Array` 哈希比对（非像素——像素受抗锯齿影响）；时间往返回到同一 `t`，因相位是绝对时间纯函数，哈希必须相同 |
| 渲染开销 | 原假设 GPU instancing（每 pass ≤2 draw call）；**实际 L1/L2 与 L0 共用同一 2D canvas 叠加层**，单 canvas 每帧一次重绘、无逐箭头/逐粒子 DOM/GPU 资源。WebGPU 与 WebGL2 两后端一致（不依赖 GPU 计算）。逐帧预算按中位数判定：15 次重绘 median <2 ms（headless 实测 ~1.4–1.9 ms；单次偶发 >2 ms 由 GC/首帧摊分解释，不作口径） |
| 主线程 | 单次时间片切换的主线程阻塞 ≤ 8 ms 为**软预算**：`forEachFieldChunk` 的 `yieldEveryMs=8` 是块间阈值，单块仍可能超时；本实现不走该分块（数据已在序列轴线采样点，无需 IDW 查询）。硬指标只约束"主线程连续占用"，用 PerformanceObserver longtask 统计，超 8 ms 记录为违反，不声称硬上限 |
| 回退 | **不适用**：L1 箭头数据直接来自 `flow-series` 的轴线采样点（非 IDW 查询），不调用 `FlowExecutor`；两渲染后端共用同一叠加层，无 GPU/Worker 结果分歧可测 |
| 安全 | 回放层无任何 socket send、无控制接口；`bundle:check` 不因新代码引入控制入口 |

基准出处：4096×65536 的 Worker 1182 ms / 主线程最长间隔 6.3 ms 来自 `README.md` Roadmap 的实测记录，非本方案新测。

## 8. 分期

| 阶段 | 范围 | 验收 |
|---|---|---|
| P0 | 契约 + 加载校验 + DOM-free 规则测试（**已实施**）；用真实导出样例冻结误差门槛（**未完成，缺真实样例**） | 六类拒绝已由 `packages/protocol/test/flow.test.mjs` 覆盖（10/10）；**误差门槛仍未冻结**，见 §7 与 §9 |
| P1 | L0 管壁着色 + 时间轴 + 读数牌（**已实施**） | DOM-free 回放规则 6/6；浏览器 7/7；固定截图 + 三轮独立盲测收敛 |
| P2 | L1 沿轴箭头（**已实施**；实现为 2D canvas 叠加层，见实施记录） | DOM-free 箭头几何 7/7（`halfLength × sinθ ≤ innerRadius` 成立）；浏览器 8/8（箭头数、速度图例、双通道编码） |
| P3 | L2 粒子相位 + 全链路性能（**已实施**；2D canvas 叠加层） | DOM-free 粒子 8/8（相位为绝对时间纯函数、往返一致、零速/无 velocity 为空）；浏览器 8/8（粒子数、逐帧 15 次中位数 <2 ms）；盲测仅剩 Minor |

### P0 实施记录

- `packages/protocol/src/flow.ts`：契约类型、`validateFlowNetwork` / `isFlowNetwork` / `parseFlowNetwork`、`readFlowSeriesHeader` / `parseFlowSeries`；`parseFlowNetworkForDocument` 是生产加载入口，强制注入 `definitionVersion` 与 `definitionNodeIds`，避免"结构校验通过但绑定到错误文档"。
- `packages/protocol/schemas/flow-network.schema.json`：封闭 schema（`additionalProperties: false`）；`test/flow.test.mjs` 断言字段集与校验器逐项 parity。
- `packages/protocol/test/flow.test.mjs`：10 项测试覆盖六类拒绝、velocity 组、offsets 前缀和、二进制头、端序无关解码与 schema parity。
- 二进制解码显式按小端 `DataView` 读取并生成主机序数组，不依赖宿主端序。
- **仍未完成**：误差门槛（§7）没有真实仿真导出样例可冻结，数值均为待校准目标。

### P1 实施记录

- `packages/protocol/src/flow-replay.ts`：DOM-free 回放内核——`frameIndexAt` 二分定位、`sampleValue`/`sampleRow` 线性插值、`deviceReading` 标量读数、`channelRange` 色标量程。时间是外部输入，不是墙钟，故时间往返逐值一致。
- `apps/viewer/src/flow-overlay.ts`：`?flow=<url>` 加载两个 sidecar，2D canvas 把压力色带投影到流路轴线；原生 `<input type="range">` 时间轴（`aria-valuetext` + `focus-visible`）、设备读数牌、图例、免责声明；加载失败给人类可读文案 + 折叠技术细节 + Retry/Dismiss。不改 Stage 材质与 part tint。
- `ViewerScene.projectPoint()`：封装 protected 投影给 overlay，屏幕坐标随相机。
- 浏览器回归 `scripts/test/viewer-flow.browser.mjs`：7 项覆盖无 flow 零回归、色带/时间轴/读数、scrub 时间往返、播放、两类错误态、图例量程；固定截图 `.workbuddy/viewer-qa/flow-replay-skid/`，多轮独立盲测。演示资产为真实调压撬 `assets/pressure-regulation-skid-montajassem1`（DN80 管道/法兰/蝶阀），不用 `examples/joint-animation/valve.glb`（抽象盒体，看不出阀门/管道）；轴线从 GLB POSITION accessor min/max 提取 6 个真实零件中心按 Z 排序，设备读数锚定到采样点投影并带引线，图例标注覆盖范围。资产替换与读数锚定后核心 Blocker（悬空色块、读数脱节）关闭；剩余项属既有 viewer 树/加载态与主观构图，不属本叠加层。
- **P1 未覆盖（已由 P2/P3 接续）**：§7 的几何约束（中心距+箭头半长 ≤ 内半径）已由 P2 的方向布局单测覆盖；逐帧 <2 ms 由 P3 的 15 次重绘中位数断言覆盖。

### P2 实施记录

- `packages/protocol/src/flow-arrows.ts`：DOM-free 箭头布局——`velocityChannels` 定位速度通道组、`speedRange` 求全序列速度量程、`layoutFlowArrows` 逐轴线采样点给出单位方向/速度/半长；在布局期夹紧 `halfLength × sinθ ≤ innerRadius`（θ = 速度与管道局部切向夹角）。零速与非有限值跳过；`arrowRadialExtent` 暴露给测试断言。
- `apps/viewer/src/flow-overlay.ts`：同一 2D canvas 叠加层投影绘制箭头（杆 + 箭头），速度用**长度 + 颜色**双通道编码；速度颜色为**单色相琥珀亮度**（慢暗快亮）+ 深色描边，与压力蓝→红彩虹明确区分（避免同一颜色被读成两个量）；网络声明 velocity 组时显示 Speed 图例（m/s）；`panel.dataset.arrows` 暴露箭头数量供浏览器断言。
- `packages/protocol/test/flow-arrows.test.mjs`：7/7 覆盖速度通道、量程、零速跳过、方向单位化、几何夹紧（径向与轴向）、radialFraction、时间插值。
- `scripts/test/viewer-flow.browser.mjs`：新增箭头数量与速度图例断言，8/8；固定截图 `.workbuddy/viewer-qa/flow-replay-skid/`。
- **与早期设计的差异（如实标注）**：未用 GPU instancing / FlowExecutor——速度分量已在 `flow-series` 的轴线采样点上，无需 IDW 查询与 GPU/Worker 回退；「每 pass ≤2 draw call」的 GPU 口径因此不适用，现状为单 canvas 叠加层（两渲染后端一致）。若后续样本规模需要 GPU instancing 再迁移。

### P3 实施记录

- `packages/protocol/src/flow-particles.ts`：DOM-free 粒子相位——`pathArcLengths` / `pointAtArc`、`meanSpeedAt`、`flowPhaseAt`（`∫_{t0}^{t} meanSpeed(u)du`，分段线性精确梯形积分，超出 `[t0, tN]` 夹紧不外推）、`layoutParticles`（沿轴线均匀弧长分布，相位对整间距取模，粒子数量恒定）。
- `packages/protocol/test/flow-particles.test.mjs`：8/8 覆盖弧长、点定位、均速、相位积分与夹紧、粒子均匀且落在轴线、相位平移不增减数量、时间往返逐项一致、无 velocity 组为空、500 次布局耗时上界。
- `apps/viewer/src/flow-overlay.ts`：同 canvas 先绘箭头、后绘白色亮芯粒子（5.8px 深环 + 3.6px 白芯），避免箭头覆盖；`panel.dataset.particles` 暴露数量；`panel.dataset.drawMs` 记录每次重绘耗时；读数标签上移 `anchor.y-40` 避开粒子走廊。速度箭头改为单色相紫色（275°），避开压力色带 240°→0° 色相区间及高压端黄橙色。
- `scripts/test/viewer-flow.browser.mjs`：断言 `data-particles` > 0；15 次重绘中位数 <2 ms；压力夹具改为沿流向递减（下游更低），与箭头方向一致；gates 8/8。
- **与早期设计的差异（如实标注）**：L2 未用 GPU instancing，粒子同在一块 2D canvas 上投影绘制；时间基准仍是 `tSeconds` 的绝对时间纯函数，逐帧重绘，不重算全场、不依赖上一帧增量。若后续粒子规模需要 GPU instancing 再迁移。
- **盲测**：4 轮独立 UI/UX 盲测，末轮仅剩 Minor（既有左栏 occ_ 哈希、顶栏 telemetry 状态、错误弹窗文案等属既有 viewer/UX）；无 Blocker/Major。

首期垂直闭环（P0–P3 已覆盖）：一段带计量表和调压阀的管路，离线仿真导出两帧，viewer 加载后能 scrub 时间轴、看到管壁压力颜色、读到表计数值、看到沿轴箭头与沿轴粒子。误差门槛仍待真实样例。

## 9. 风险与不适用

- **不是 CFD**：IDW 是散点插值；没有守恒方程、没有边界层、没有瞬态求解。不得用于压降校核、流量分配或安全联锁。
- **不是实测**：离线仿真反映工况假设；真实状态需 SCADA 实测另行接入，本方案不覆盖。
- **不接管控制**：阀门开度、流量设定值一律不通过回放层下发。
- **版本脆弱**：流路按节点 id 关联，草稿结构变化会使叠加层失效。这是刻意的硬失败——比静默错连到别的零件安全。
- **未见真实数据**：本方案未拿到真实仿真导出样例；字段与 stride 需在 P0 用实际导出文件复核后再冻结。
