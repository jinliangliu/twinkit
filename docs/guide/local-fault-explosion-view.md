# 局部故障爆炸视图（Local Fault Explosion）开发计划

状态：**计划稿，未实现**。2026-12-07 由需求稿转化。原始需求逐字见文末附录。

一句话定位：把"整机爆炸滑块"变成"某一件故障引发的局部拆解动画"。难点不在爆炸本身（`explodeOffsets()` 已存在），而在**目标集的语义、动画期间每一帧的失效成本、以及透明带来的 pipeline 抖动**。

## 0. 需求稿的前提核对（六条，其中两条会直接做错）

| 原稿 | 实情 | 计划怎么处理 |
| --- | --- | --- |
| "从 `faultyPartId` 出发遍历其**子节点**作为爆炸目标集" | 装配树里父子是"零件属于哪个装配"，不是"和谁装在一起"。一个阀门是**叶子**，它的子节点是空的；目标集会退化成一件，爆炸等于没炸 | 目标集 = `faultyPartId` 所在的**最近模块根**（有子节点的祖先，含自身）的子树；显式 `explosionGroup` 时以声明为准。见 §2。 |
| "计算目标集 AABB 并集中心，各件中心到中心归一化，乘尺寸系数 k" | 这正是 `packages/core/src/presentation.ts:194` 的 `explodeOffsets()` 已经在做的事，只是它以**全模型**中心为原点、统一 `spread=0.35` | 复用该函数，但传"局部根 + 局部盒 + 含祖先的参考集"。缺祖先会让 `world.get(parentId)` 落空，位移方向算错。见 §3.2。 |
| "扩展 Schema 增加 `explosionGroup`" | schema 封闭：`additionalProperties: false`（根、node、transform、constraint 四处都是） | P0 不扩契约（用模块根推导）；P1 再上字段，且四处同改 + 兼容测试。见 §5。 |
| "故障件改红色 / 自发光；目标件爆炸后半透明；环境件 0.1 透明" | luma 9.4 的 pbr **支持** `emissiveFactor` / `emissiveStrength` / `baseColorFactor.a`（片元 `alpha = clamp(baseColor.a, 0, 1)`），可以纯 uniform 做 | 自发光与 alpha 都可以不改 shader；但**透明必须换 pipeline**（`blend:true, depthWriteEnabled:false`），首次切换会即时编译卡一帧。见 §4、§10。 |
| "复位平滑还原所有矩阵和材质" | `Stage.place()` 在 `explodeAmount === 0` 时写回原矩阵、不做浮点加法，所以"逐位还原"是可实现的 | 但必须在动画末尾把 amount 精确置 0（不是 1e-6），并把材质 uniform 自己存一份快照。见 §3.4。 |
| 原稿没提与"全局爆炸 / 剖切 / 隔离 / 选中描边"的关系 | 这四者都已存在且都会改同一批矩阵或同一批 alpha | 必须显式定优先级，否则两份位移叠加会把零件甩出画面。见 §6。 |

另外一处需要指出的空白：**今天没有故障告警通道**。`TelemetryPayload` 只有 `signal/value/ts`，没有 alarm 语义；twin 的 `/events` 也没有告警事件类型。所以 `faultyPartId` 从哪来必须先定（§7），不能假装"接收到告警"是现成能力。

## 1. 目标与非目标

**目标**：给定一个节点 id，420 ms 内把"它所在的局部装配"拆开，故障件醒目、目标件可辨、环境件退到背景；一键复位，矩阵与材质回到触发前；支持连续触发另一件而不卡死。

**非目标**：

- 不做故障诊断/推理（谁坏了不是这个视图的职责，只负责"给我看"）。
- 不做跨装配联动（父文档 + 子文档同时爆）。
- 不做真实热力图、应力云图（那是 pressure/flow field 的领域，已有独立管线）。
- 不做"爆炸后仍然可以旋转关节"的物理仿真——爆炸期间关节输入锁住（§6）。

## 2. 数据与状态

```ts
type FaultPhase = 'idle' | 'expanding' | 'settled' | 'collapsing';

interface FaultState {
  readonly faultyPartId: string;
  readonly targetIds: ReadonlySet<string>;      // 参与爆炸的节点
  readonly referenceIds: ReadonlySet<string>;   // 祖先（零位移参考，必须参与计算）
  readonly offsets: ReadonlyMap<string, Vec3>;  // 父空间位移，触发时算一次
  readonly startedAt: number;
  amount: number;                                // 0..1，缓动后的值
  phase: FaultPhase;
}
```

- **只算一次**：`targetIds` / `referenceIds` / `offsets` 在触发时算好并缓存；每帧只做 `matrix[12..14] += offset * amount`。
- **状态机**：

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> expanding: trigger(id)
  expanding --> settled: t ≥ 1
  settled --> collapsing: reset()
  expanding --> collapsing: reset() / trigger(other)
  collapsing --> idle: t ≤ 0
  collapsing --> expanding: trigger(other)  // 复用已算好的新计划
```

- 替换语义：`trigger(other)` 不排队、不叠加。若当前在 `expanding/settled`，先对旧集合做一次 `collapsing`（或直接切到新计划，从当前 amount 起算），旧材质还原、新材质应用在同一次 `edit` 里完成——半套材质的状态不允许存在超过一帧。
- 复位必须幂等：`reset()` 在 `idle` 上调不做事；在 `collapsing` 上调不重启计时。

## 3. 算法

### 3.1 目标集

```ts
// packages/authoring 或 packages/viewport？——放 viewport，因为它是表现，不是文档规则。
export function localExplosionTargets(
  nodes: readonly ExplodeNode[],
  faultyPartId: string,
  groupOf?: (nodeId: string) => string | undefined,
): { targets: Set<string>; reference: Set<string> } {
  // 1) 显式分组优先（P1 契约字段到位之后）
  const declared = groupOf?.(faultyPartId);
  // 2) 否则取最近"有子节点"的祖先（含自身）；到根都没有子节点就退化为自身
  //    这正是 explodeOffsets 的 'modules' 模式对"模块"的定义，复用它就不会出现
  //    "爆炸边界"和"模块边界"两套语义。
  ...
  // 3) reference = targets 的全部祖先（去重、封顶到装配根）
}
```

`reference` 的作用只有一个：`explodeOffsets()` 是**父相对**的增量（`delta = own - parent`），它按数组声明顺序合成世界位姿，**父节点必须排在子节点之前**，且只传目标集会让 `world.get(parentId)` 返回 undefined，位移就变成"绕世界原点"而不是"绕相邻件"。这是本模块最容易写错的一处，单测要专门覆盖"目标集是深层子树"和"数组里缺祖先"两种情况。

### 3.2 位移

```ts
// 复用 core：nodes 必须含 reference（零位移），bounds 用**局部**并集盒，
// spread 用 k（默认 0.55），mode 用 'parts'（局部视图里逐件分离才看得清结构）
const offsets = explodeOffsets(
  [...targets, ...reference].map(toExplodeNode),
  localUnionBox,          // 不是 modelBounds
  k,
  'parts',
);
for (const id of reference) offsets.set(id, [0, 0, 0]);
```

距离公式（相对 `explodeOffsets` 的常数 spread，这里是唯一需要"按零件尺寸"改的地方）：

```
d_i = k * clamp(diag_i / maxDiag_targets, 0.25, 1.0) * radius_local
```

- `k = 0.55`：目标件越多、局部盒越大，位移按半径等比放大，视觉密度稳定。
- 上限：`d_i ≤ 0.6 * radius_local`，防止大件飞出视锥；下限 `0.02 m`，防止小件位移看不出来。
- 方向退化（件正好在局部中心）：沿用 core 的 `[0, 1, 0]` 兜底，**不要**随机方向——同一输入必须同一输出，否则截图对比和确定性测试全部失效。

### 3.3 每帧

```ts
// stage.ts 的 render() 顶部，在 cameraMatrices 之前
if (this.fault) this.fault.advance(performance.now());

// advance():
const t = clamp01((now - startedAt) / DURATION_MS);           // DURATION = 420
const eased = easeInOutCubic(this.phase === 'collapsing' ? 1 - t : t);  // 复用 camera.ts 的实现
if (eased === this.amount) return;                            // 静止时不重写矩阵
this.amount = this.phase === 'collapsing' && t >= 1 ? 0 : eased;         // 精确置 0，不留 1e-9
this.placeFaultTargets();                                     // 只写 targets 的 group 矩阵
this.poses.invalidate();                                      // 见下方"成本"
this.normalMatrices.clear();                                  // 与 placeAll 保持一致
```

**成本实话说**：`PoseCache.invalidate()` 清三张表且 epoch+1（`pose-cache.ts:96`），而 `render()` 的 normalMatrix 缓存正是按这个 epoch 命中（`stage.ts:1925`）。所以动画期间**每帧**都会给全部模型重算一次逆矩阵转置——这正是当初被优化掉的那件事。526 节点量级先实测：若单帧增量 > 2 ms，再把 `PoseCache` 加一个 `invalidateSubtree(rootId)`（只丢该子树与祖先链的 `union`），normalMatrix 改为按节点自己的矩阵哈希命中，而不是整帧 epoch。**这一步要带测量数据再动，不能凭感觉改**——它是 `setNodes` 9 ms 基线的邻居。

### 3.4 复位

1. `amount` 精确 0 → `place()` 走 `if (this.explodeAmount === 0 || !offset)` 分支，直接写 `baseLocal` 的原矩阵，**逐位相等**（不是近似）。
2. 材质：从触发时保存的 `Map<Material, Snapshot>` 还原（`baseColorFactor`、`emissiveFactor`、`emissiveStrength`、`model.parameters.blend/depthWriteEnabled`）。
3. 状态：`fault = undefined`，解锁关节输入与全局爆炸滑块。
4. 断言：测试里存触发前的 `nodeMatrix(id)` 快照，复位后 `deepEqual`（1e-12 容差即可，实际应完全相等）。

## 4. 材质与视觉

### 4.1 故障件

```ts
material.setProps({ pbrMaterial: {
  emissiveFactor: [0.55, 0.03, 0.03],
  emissiveStrength: 1.6,
} });
```

- luma 的 pbr 片元里 `baseColor` 与 `emissive` 是两条独立通路（`@luma.gl/shadertools` 的 `pbr-material-glsl`），所以仅改自发光不会污染 `assets.ts` 里 `tint()` 存的 `baseColorFactor` 原值——这点很重要，否则"故障视图退出后零件变成红色"是必然 bug。
- 若该材质带 `emissiveMap`（`emissiveMapEnabled: true`），因子会乘纹理，深色纹理下可能看不出高亮 → 同时把 alpha 提到 1 并把 `metallic` 压到 0.1，保证红色可见。这条要写进视觉验收截图（深色金属件 + 浅色塑料件各一张）。

### 4.2 目标件（非故障）

原稿说"爆炸后变为半透明"——不建议。半透明会和"环境件 0.1"混成同一档，用户分不清"拆开的邻居"和"无关背景"。改为：

- 保持不透明；给目标子树加**细描边**（复用 `SelectionOutline` 的 shell 通道，换颜色到中性青），或者
- 轻微提亮（`emissiveFactor` 0.04）＋ 在 HUD 列出 `4 parts in valve_a/module`。

P0 先做 HUD 列表（零渲染成本），P1 再加描边（需要 `HighlightSet` 支持多件，见 viewer 计划 §3）。

### 4.3 环境件（隔离）

0.12 不透明度，走透明管线：

```ts
model.setProps({ parameters: { blend: true, depthWriteEnabled: false } });
material.setProps({ pbrMaterial: { baseColorFactor: [r, g, b, 0.12] } });
```

三个必须一起处理的后果：

1. **pipeline 变体**：`blend` 是 pipeline key 的一部分，第一次切换会编译一次。实测这类小 shader 通常 10–40 ms，出现在触发瞬间就是一次可见的卡顿。P1 在应用启动后的空闲帧**预热**一次（对目标件做一次 alpha=1 的透明绘制，或离屏 1×1），把编译成本挪到用户看不见的时候。
2. **排序**：透明必须后画且 back-to-front。做法：主循环先把不透明模型收集并绘制，再把 ghost 模型按世界中心到 eye 的距离降序排序后绘制。ghost 数量通常是"环境件"，可能几百个，`n log n` 排序一次 500 项可忽略。
3. **深度**：`depthWriteEnabled:false` 只读深度，所以 ghost 不会互相遮挡——对 0.12 的"背景化"是可接受的失真，明确写进文档，不要让评审以为是 bug。

回退方案：若排序后仍有可见穿插，用**抖动透明**（screen-door，4×4 Bayer + `discard`）替代 blend：不需要排序、深度正确，代价是要在 pbr 片元里注入一段（改 shader，风险高于换参数）。推荐顺序：blend+sort（P1）→ 不行再抖动（P2）。

### 4.4 与选中描边打架

故障红 + 选中青色描边同时出现会读成"两个故障"。规则：故障视图激活时，选中描边降为中性灰。注意 `SELECTION_OUTLINE_COLOR` 现在是从 `@twinkit/core` 导入的常量、在 `outline.ts:161` 直接展开进 uniform，不是参数——要按状态换色就得把它改成 `update(..., color)` 的入参（一行改动，但别在 `outline.ts` 里加分支），并在 HUD 里写明当前是 FAULT 模式。

### 4.5 不只是颜色

色觉障碍用户看不出红/灰差异。必须同时给：HUD 一行 `FAULT: <id> · <n> parts isolated`（含部件名）、场景树对应行的红点 + `aria-label`、以及故障件在副视口/取景里的位置指示。颜色只是三重编码里的一重。

## 5. 契约（P1 才动，且要四处同改）

```jsonc
// packages/protocol/schemas/assembly-definition.schema.json —— nodes.items.properties 追加
"explosionGroup": { "type": "string", "minLength": 1 }
```

校验规则（`packages/protocol/src/validate.ts` 的 `validateNodes`）：

1. 同组必须存在于同一装配根下（跨根分组无法算局部盒）。
2. 一个节点最多属于一个组（`explosionGroup` 是单值，不是数组）。
3. 组内至少 2 个节点，否则"局部爆炸"等价于单件平移，无意义。
4. 旧文档无字段 = 按模块根推导，行为不变（兼容性测试：用现有 golden 定义跑一遍校验，字节与 issue 列表都必须与改前一致）。

四处同改：`schemas/*.schema.json`、`src/index.ts` 类型、`src/validate.ts` 规则、`docs/guide/mcp-tools.md`（脚本生成，跑 `pnpm llms` 后 `pnpm llms:check` 必须通过）。少改一处就会留下"TS 认、schema 不认"的裂缝——现在这个仓库就有这种裂缝的土壤（validator 不拒未知字段，schema 却 `additionalProperties:false`）。

## 6. 与既有表现的优先级

| 交互 | 规则 |
| --- | --- |
| 全局爆炸滑块（`E` / rail） | 故障视图激活时**锁住**并置灰，amount 归 0。两份位移叠加会让零件飞到画面外，且 `explodeOffset` 只有一张表。 |
| 剖切 | 故障视图不自动改剖切；但若目标集被切掉一半，HUD 给 `section hides 3 of 7 parts`（读 `survivesSection`），而不是静默。P1 可选：自动把剖切偏移抬到包住目标盒。 |
| 隔离（`isolate`） | 不进 `suppressedTree`。故障视图用独立的 alpha 通道，硬隔离仍走 `setNodeVisible`。两者同时开：硬隔离优先（不可见的零件不参与爆炸，也就没有 ghost）。 |
| 关节输入 / 遥测 | 爆炸期间 `applyPose()` 照常写矩阵——位姿是 `baseLocal` 的输入，`place()` 在它之上加偏移，所以遥测继续动是对的；但 `setNodeMatrix` 会触发 `poses.invalidate()`，与动画的每帧无效化叠加**不会**更贵。 |
| 选中 | 点选仍然可用（用于定位），但选中描边降灰。 |
| 复位按钮与 Esc | Esc 先清故障，再清选中（两级，不要一次全清）。 |

## 7. `faultyPartId` 从哪来（今天没有的通道）

现状：`TelemetryPayload` 没有告警语义，`/events` 没有 alarm 类型，MCP 也没有故障数据源。三个可选入口，按阶段上：

- **P0（本期）**：URL `?fault=<nodeId>` + 工具栏一个"演示故障"下拉（列当前文档节点）。纯前端，不改协议，够做视觉与算法验收。
- **P1**：`twin` 增加只读告警事件 `{ type: 'alert', nodeId, severity, ts }`，viewer 订阅后触发；告警来源仍是业务后端写 `/telemetry`（不是浏览器）。这一层必须只读，不得反向写。
- **P2**：MCP 侧 `twinkit_explain_local_explosion` 只做"解释与计划"，不做触发（见 §8）。

## 8. MCP

原稿的 `trigger_local_explosion` 名字承诺了它做不到的事：MCP server 的 `networkAccess: 'none'`（`packages/mcp/src/safety.ts`），它无法改变任何浏览器的画面。所以拆成两个诚实的工具：

- `twinkit_plan_local_explosion({ faultyPartId, k? })` — 只读。返回目标集、参考集、每件位移、预计动画时长、会被剖切挡住的件数。这是 agent 最有用的部分：它能解释"为什么这几件会分开"。
- `twinkit_draft_explosion_intent({ faultyPartId })` — 返回 `{ kind: 'view.fault', nodeId, nonce, issuedAt }`，由人类/后端投递（与 viewer 计划的 `/present` 复用同一条通道）。

硬约束（写进测试）：输出中不得出现 `type:'control.request'`；`faultyPartId` 必须存在于工作区定义；工具不得写文件、不得联网。`docs/guide/mcp-tools.md` 由 `scripts/build-llms.js` 从真实 `registerTools` 生成，改完跑 `pnpm llms && pnpm llms:check`。

## 9. 分期与验收

| 阶段 | 范围 | 验收 |
| --- | --- | --- |
| P0 | `localExplosionTargets` + 位移计算（纯函数，DOM-free）+ `?fault=` 入口 + 只做不透明位移动画 | Node 单测：叶子件退化、深层子树、退化方向、参考集缺失时报错而非静默；浏览器：420 ms 内完成、复位后矩阵逐位相等 |
| P1 | 材质（自发光 / ghost / 排序 / 预热）+ 剖切与全局爆炸互斥 + HUD + 三重编码 + 盲测 | 8 张关键截图 + 盲测无 Blocker；触发瞬间无 > 1 帧的长任务（PerformanceObserver 记录）；ghost 数量 500 时排序 < 1 ms |
| P2 | `explosionGroup` 契约 + 多故障排队 + 选择性失效优化 + 抖动透明回退 | 契约四改同步、golden 不漂；两件连续触发无中间态泄漏；动画帧增量 < 2 ms |

## 10. 坑

1. **父相对增量缺祖先**：只传目标集，`explodeOffsets` 里 `world` 缺父 → 位移方向绕世界原点。症状是"零件朝整机中心飞"，很像 pivot 丢失。
2. **`worldCenter` 必须是装配态**：`refreshPresentation()` 的注释已经警告过——用爆炸后的盒算下一轮偏移会漂移。故障视图同理：计划必须基于 `baseLocal` 的位姿算，动画过程中不得重算。
3. **每帧全量失效**：见 §3.3。可以先接受，但必须有测量，不能成为下一次"9 ms 变 3000 ms"的伏笔。
4. **透明 pipeline 未预热**：第一次触发卡一帧；`blend` 与 `depthWriteEnabled` 是两个参数键，都要进预热。
5. **`material.setProps` 的浅合并**：`pbrMaterial` 是一个对象，只传 `emissiveFactor` 不会清掉 `baseColorFactor`，但**会重算模块 uniforms**；连续每帧 setProps 是浪费，材质只在触发/复位时改一次。
6. **`originals` WeakMap 不覆盖 emissive**：`assets.ts` 的 `tint()` 只记 `baseColorFactor`。自己存快照，别指望 `tint(undefined)` 能顺手还原自发光。
7. **精确置 0**：`eased` 永远趋近不达到 0/1，终点判断要用 `t >= 1` 后显式赋值，否则复位后矩阵残留 1e-7 的位移，`deepEqual` 测试会红，且热点图上看得见。
8. **排序与描边**：ghost 后画意味着 ghost 会盖住之前画的描边（`depthCompare:'less'` + 不写深度）。描边要在 ghost **之后**再画一遍，或者让 ghost 不做 depth test（后者会让 ghost 浮在一切前面，视觉更糟）。
9. **两套红**：故障红与"危险操作确认"的全站实心红是同一个色相。HUD 文案与图标要区分，别让人以为场景在报警。
10. **`prefers-reduced-motion`**：`camera.ts` 已有 `prefersReducedMotion()`，故障动画必须一起遵守（直接跳到 settled），否则无障碍评审第一条就挂。

## 11. 测试

- Node（无 GPU）：`packages/viewport/test/local-explosion.test.mjs`
  - 叶子件 → 目标集退化为自身，且 HUD 提示"无可分组的局部装配"（不静默炸一件）
  - 深层子树 → `reference` 含祖先链；缺参考集时抛错
  - 方向确定性：同输入两次计算结果 `deepEqual`；退化方向固定 `[0,1,0]`
  - 位移上限：大件不超过 `0.6 * radius_local`
  - 精确复位：`amount` 0 → 写回原矩阵，逐位相等
- Browser：`scripts/test/viewer-fault.browser.mjs`，固定 1440×900 + 固定相机：
  - `before` / `expanding(210ms)` / `settled` / `ghost-on` / `reset` / `section-on` / `no-group` / `unknown-id` 八张截图
  - 断言：420±40 ms 收敛；触发到首帧位移 ≤ 2 帧；复位后 `nodeMatrix` 与快照 `deepEqual`；unknown id 给文案不崩
  - 串行截图：trigger → 动画中 → settled → reset，四张按时序编号，交给盲测判断"状态流转是否连贯"
- 盲测：按 L1-C 闭环，至少两轮；关注"故障件是否一眼可见""环境件是否退得够远但还能看出上下文""复位是否像被撤销而不是闪回"。

## 12. 风险与不适用

| 风险 | 处理 |
| --- | --- |
| 目标集语义与客户心智不一致（客户认为"局部"= 同一管路/同一功能组，不是同一模块树） | 这正是 P1 `explosionGroup` 存在的理由；P0 先在 UI 上写清"按模块边界"，别让用户自己猜 |
| ghost 数量大导致 overdraw 爆炸 | 限制 ghost 上限（默认 200，超出按体量取前 N），HUD 显示 `ghosting 200 of 526` |
| 每帧全量失效在 2000 节点装配上不可接受 | 选择性失效（§3.3）作为 P2 的明确前置，带测量门槛 |
| 不适用：需要真实干涉检查 | 本视图只做**视觉**分离，不做碰撞/间隙计算（无 B-Rep）；位移可能让两件互相穿插，文档必须写明 |

## 13. L3 清单

- [x] 设计真源与运行时资产边界已声明（视图是表现，不改几何、不改契约——P1 字段除外）
- [x] 单位/坐标约定（米、Y-up、右手；位移在父空间，与 `place()` 一致）
- [x] 风险与不适用已标注（§12：不做干涉、ghost 有失真）
- [ ] 资产管线校验（本任务不涉及）
- [x] pipeline 不在 render loop 创建（ghost pipeline 预热一次，之后复用）
- [ ] UI/交互视觉 QA 闭环（P1 交付时补截图与盲测）
- [ ] modern-web-guidance 检索（P1 写 HUD 与下拉前执行）

## 附录：原始需求（逐字保留）

> 你现在是 TwinKit (TK) 数字孪生引擎的核心图形与前端架构师。TK 目前采用基于 luma.gl 的 WebGL 渲染管线，使用 Assembly_Definition.json 描述装配层级。
>
> 当前任务：在运行时 (Runtime) 实现"局部故障爆炸视图 (Local Fault Explosion View)"。当接收到某个零件的故障告警 (faultyPartId) 时，需要将故障件及其相关局部装配体平滑地分离（爆炸），并配合强烈的视觉高亮，引导用户快速定位问题，同时不干扰非相关区域的视觉。
>
> 1. 算法与计算逻辑（触发时一次性计算并缓存）：确定爆炸范围——从 faultyPartId 出发，根据 JSON 契约遍历其子节点（或指定的装配组），将其作为"爆炸目标集"；计算爆炸中心——目标集所有零件 AABB 的并集中心；计算偏移向量——每个目标零件包围盒中心到爆炸中心的归一化向量；计算移动距离——基于目标零件包围盒尺寸和基础系数 k 计算最终位移。
> 2. 渲染与动画 (luma.gl)：维护爆炸状态对象（目标节点、起始矩阵、目标矩阵、当前插值因子 t）；每帧用缓动函数更新 t (0→1)；故障件改为红色或高亮自发光材质；爆炸目标集中的非故障件保持原样但变半透明或更低透明度；非爆炸目标集大幅降低透明度（如 0.1）。
> 3. 架构与 MCP 契约扩展：扩展 Assembly_Definition.json Schema，增加可选 `explosionGroup` 字段；新增 MCP 工具 `trigger_local_explosion(faultyPartId: string)`；提供 `reset_explosion` 复位机制，平滑还原矩阵和材质。
