# 零部件几何运动方案（Part Motion Plan）

状态：**方案阶段，未实施**。目标是在不破坏现有 `revolute` / `prismatic` 契约与确定性位姿求解的前提下，为常见机械零件提供语义化运动类型、参数校验、预设复用与跨节点联动，并为新增运动类型留出注册式扩展口。

## 0. 一句话结论

现有模型只回答"绕哪根轴转、沿哪根轴滑"，不回答"这是什么零件的什么动作"。优化方向是加一层**运动语义（MotionSpec）+ 联动图（KinematicLink）**，向下编译到现有 `constraints`（`revolute`/`prismatic` + `axis`/`pivot`/`limits`）与 `motion` 关键帧，运行时仍由 `poseJointWithConstraint` 逐节点求位姿，不引入新的渲染路径或帧间状态累积。

## 1. 现状盘点

| 能力 | 现状（代码位置） | 缺口 |
| --- | --- | --- |
| 自由度 | `constraints[]`：`fixed` / `revolute` / `prismatic`，每节点至多一个非 `fixed` 约束（`packages/protocol/src/validate.ts`） | 无阀门、铰链、齿轮、螺杆、连杆、活塞等语义类型；手轮多圈与阀门 90° 都只是 `revolute` |
| 轴心与方向 | `axis`（节点局部）、`pivot`（子节点几何坐标系，缺失时绕原点）由 `poseJointWithConstraint` / `JointController` 消费（`packages/core/src/pose.ts`、`joint-controller.ts`） | 轴心/轴向靠手填或包围盒中心回填；未消费 `asset.manifest.json` 的 anchors 来表达"阀杆轴""销轴""导轨方向" |
| 行程与限位 | `limits: [min, max]`，运行时 clamp；角度单位度、位移单位米 | 没有行程/速度/周期/导程/齿数/杆长等参数；`speed` 只隐含在 clip 关键帧里，无法校验上限 |
| 动画 | `motion`：节点级关键帧轨道，`duration`、`loop`、`easing`（`packages/core/src/motion.ts`） | 无法"给定行程与速度自动生成动作"；多件同步靠各自关键帧硬编码，改一处即失配 |
| 联动 | 无 | 齿轮比/反向/相位、连杆映射、螺杆导程、曲柄滑块均无法表达 |
| 配置复用 | 逐节点手填 | `asset.manifest.json` 无推荐运动预设；无"按零件复用"入口 |
| 校验 | schema 校验 3 个数的 `axis`、2 个数的 `limits`；`core` 运行期才检查零向量；`draft.ts` 检查 `min ≤ max` | `axis` 零向量/非有限在 schema 未拒；`limits` 未约束有序；`pivot` 越界无提示；联动无环检测、无范围传播检查 |

## 2. 目标模型：三层结构

```mermaid
flowchart TB
  P["资产预设 motionPresets[]<br/>asset.manifest.json"]
  M["节点运动规格 node.motion<br/>kind + 语义参数"]
  L["联动图 links[]<br/>gear / linkage / crank"]
  C["节点约束 constraints[]<br/>revolute / prismatic + axis + pivot + limits"]
  K["求值：遥测 / Clip → 联动解算 → poseJointWithConstraint"]
  P --> M --> C
  L --> K --> C
  M --> K
```

四条设计原则：

1. **语义层不替代几何层**。没有 `motion` 的节点与今天字节级一致；有 `motion` 时，`axis` / `pivot` / `limits` 仍只存在 `constraints` 一份，`motion` 只补语义类型与特有参数，避免两份参数漂移。
2. **位姿始终是纯函数**。每个节点的位姿由 authored transform + 当前标量唯一确定；联动是同一帧内的代数映射，不依赖上一帧，丢帧/回退/拖动时间轴结果一致。
3. **速度只作用于时间→标量**，不进入位姿函数；不模拟惯量、摩擦、自锁、冲击等物理。
4. **设计态无设备通道**。`motion` 与 `links` 只读消费遥测或 clip，不产生控制指令。

## 3. 运动类型与适用零件

首发 7 类，所有类型最终都归约到 `revolute` 或 `prismatic` 标量（或两者的代数联动）。

| 类型 `kind` | 适用零件 | 底层运动 | 必填参数 | 可选参数 | 典型取值 / 约束 |
| --- | --- | --- | --- | --- | --- |
| `valve-handle` | 球阀、蝶阀、闸阀、截止阀手柄/手轮/旋钮 | `revolute`（绕阀杆轴） | `mode: 'lever' \| 'wheel'`、`pivot`、`axis`、`stroke` 或 `turns`、`limits` | `startAngle`、`rate`（°/s 或 rpm）、`dataBinding` | 四分之一转阀 `stroke=90`；摆动拨杆 `stroke∈(0,180]` 且默认以 0 居中；手轮 `turns∈(0,100]`，总角 = `turns×360` |
| `hinge` | 柜门、防护罩、翻盖、铰链座 | `revolute`（绕销轴） | `pivot`、`axis`、`openAngle`、`closedAngle`、`limits` | `openAngleRate`（°/s）、`holdOpen`（仅 UI 记忆，不物理） | `closedAngle` 常为 0；`\|open−closed\|∈(0,180]` |
| `slide-rail` | 直线导轨、滑块、抽屉、气缸伸缩杆 | `prismatic` | `axis`、`stroke`、`startOffset`（默认 0）、`limits` | `speed`（m/s）、`ease`、`dataBinding` | `limits ⊇ [startOffset, startOffset+stroke]`；行程 > 0 |
| `lead-screw` | 丝杠升降台、螺旋千斤顶、阀杆升降 | `revolute` 驱动 + `prismatic` 从动（可单件升降则只声明 `prismatic`） | `screwAxis`、`lead`（m/rev）、`handedness: 'right' \| 'left'`、`turns` 或 `lift`、`limits` | `rate`（rpm 或 m/s）、`selfLocking`（只标注） | 位移 `x = turns × lead × dir`，`handedness` 决定 `dir`；不接受负导程，避免符号歧义 |
| `gear-mesh` | 圆柱直齿/斜齿轮、齿条（齿条按扩展见 §7） | 每个齿轮为 `revolute`，成组由联动约束 | `pair: [driverId, followerId]`、`teeth` 或 `pitchRadius`（二选一）、`direction: 'external' \| 'internal'` | `ratio`（缺省由齿数/半径导出）、`phase`（度）、`backlash`（度，仅展示） | 外啮合 `ω₂ = −ω₁·z₁/z₂`；内啮合同向；传动组闭环必须闭合 |
| `linkage` | 平面四连杆、曲柄摇杆、摇块 | 驱动杆 `revolute` → 从动杆 `revolute`（闭式几何解） | `links: [ground d, crank a, coupler b, rocker c]`（m）、`driverId`、`followerId`、`branch: +1 \| -1` | `initialAngle`、`limits` | 四杆闭链存在；`branch` 为装配分支，运行中不可切换；无解/死点位置夹紧并警告 |
| `crank-piston` | 单缸活塞、柱塞泵、压缩机简化机构 | 曲柄 `revolute` → 活塞 `prismatic`（同平面） | `crankRadius r`、`rodLength l`、`driverId`、`pistonId`、`crankAxis`、`slideAxis` | `offset e`（偏置，默认 0）、`phase`、`rpm` | `l ≥ r`、`l ≥ \|r − \|e\|\|`；`slideAxis ⟂ crankAxis`；位移 `x(θ)= r cosθ + √(l² − (r sinθ − e)²)` |

### 3.1 单位与符号约定

- 角度：度（与现有 `revolute` 一致）；角速度：°/s（UI 可换算 rpm）；长度与行程：米；导程：m/rev（UI 可显示 mm/rev）；速度：m/s；时间：秒。
- 方向：`axis` 按右手定则；联动相对方向只用 `direction` / `handedness` 表达，不同时把符号编码进 `axis`，避免双负号。
- 限位：语义层的 `startAngle/endAngle`、`stroke`、`lift`、导出行程必须落在 `limits` 内；`limits` 是运行时唯一 clamp 依据。
- 速度/周期三选一：`duration`（单程秒）、`rate`（按类型单位）、`cycle`（周期秒）；若由 `dataBinding` 实时驱动，则 `rate` 退化为软上限提示，不参与驱动。

### 3.2 典型零件映射示例

| 实物 | 配置 |
| --- | --- |
| DN80 球阀 | `valve-handle`，`mode:'lever'`，`stroke:90`，`limits:[0,90]`，`pivot` 取阀杆中心，`axis` 取阀杆轴 |
| 手动闸阀手轮 | `valve-handle`，`mode:'wheel'`，`turns:8`，`limits:[0,2880]`，角度单位与现有一致 |
| 控制柜门 | `hinge`，`closedAngle:0`，`openAngle:110`，`limits:[0,110]` |
| 导轨滑块 | `slide-rail`，`stroke:0.4`，`startOffset:0`，`speed:0.15`，`limits:[0,0.4]` |
| 丝杠升降台 | 螺杆节点 `valve-handle/rotary` 或普通 `revolute` + 升降节点 `lead-screw` 从动，`lead:0.005`（5 mm/rev），`turns:10` |
| 一对直齿轮 | 两节点各自 `revolute`，`gear-mesh`：`z:40/20`，`direction:'external'`，`phase:0` |
| 四杆料斗门 | `linkage`，`links:[0.5,0.12,0.45,0.3]`，`branch:+1`，`limits:[0,75]` |
| 柱塞泵 | `crank-piston`，`r:0.03`，`l:0.12`，`offset:0`，`phase:0` |

## 4. 配置方式：预设复用与零件自定义

### 4.1 资产预设（随零件走）

`asset.manifest.json` 新增可选 `motionPresets[]`（不改 GLB、不改现有必需字段）：

```json
{
  "id": "ball-valve-90",
  "name": { "en": "Quarter-turn lever", "zh": "四分之一转手柄" },
  "kind": "valve-handle",
  "appliesTo": ["occ_valve_handle_01"],
  "params": { "mode": "lever", "stroke": 90, "limits": [0, 90], "rate": 90 },
  "axis": { "anchor": "valve_stem_axis" },
  "pivot": { "anchor": "valve_stem_center" }
}
```

- 预设由 `pnpm cad` / `pnpm pivots` 或作者编辑生成，随资产版本发布；建议在资产清单中标注来源（CAD 标注/人工声明）。
- Studio 检查器「运动」段选择预设后写入节点 `motion.presetRef`（仅草稿溯源，**发布时展开、不写引用**，与 `partBindings` 一致），并把 `axis/pivot/limits` 写入 `constraints`。
- 批量应用：同资产同类节点可一次套用同一预设，`pivot` 保持各自几何坐标不变。

### 4.2 零件自定义

- 层级：检查器「运动」段 → 类型下拉（无 / 7 类 / 预设）→ 动态参数表单 → 轴心拾取（点选、锚点、包围盒中心）与轴向选择（X/Y/Z、自定义、锚点轴向）。
- 联动配置：选中驱动件 →「添加联动」→ 选择类型与从动件 → 填参数；视口高亮该联动组；同一节点被重复驱动时立即提示。
- 草稿模型（DOM-free，可单测、可供 MCP 复用）：
  - `DraftNode.motion?: MotionSpec`
  - `AssemblyDraft.links?: KinematicLink[]`
  - 新模块 `packages/authoring/src/motion-rules.ts`：`applyPreset`、`validateMotion`、`resolveMotionDefaults`。
- 发布：`publish.ts` 将 `motion` 归一化进 `constraints`（轴归一化、`limits` 合并派生），`links` 写入定义级新字段；不重写 GLB，不生成新资产。

## 5. 契约草案（示意，非最终 JSON Schema）

```ts
interface MotionSpec {
  kind: string;                    // 'valve-handle' | 'hinge' | 'slide-rail' | ...
  presetRef?: string;              // 草稿溯源，发布剥离
  params: Record<string, number | string | boolean | number[]>;
  input?: { min: number; max: number }; // 遥测/0..1 到参数域的线性映射
}

interface KinematicLink {
  id: string;
  type: 'gear-mesh' | 'lead-screw' | 'linkage' | 'crank-piston';
  driverId: string;
  followerIds: string[];
  params: Record<string, number | string | boolean | number[]>;
}
```

- 放置位置：`Assembly_Definition.json` 顶层新增可选 `links`（沿用 `additionalProperties: false`），节点新增可选 `motion`。`schemaVersion` 由 1 升至 2；v1 文档继续按 v1 校验且行为不变；v2 文档对 v1 读取器给出明确的版本拒绝信息，并提供 `compat: 'v1'` 降级导出（只写 `constraints`，丢弃 `motion`/`links`）。
- 求解顺序固定为：`遥测/Clip → solveKinematics(links, driverValues) → poseJointWithConstraint(每个节点)`；未参与联动的节点沿用现有路径。

## 6. 参数校验规则

校验归属：`packages/protocol` 负责结构、枚举与数值有限性（发布门卫）；`packages/authoring` 负责编辑期业务规则并给字段级提示（DOM-free）；`packages/core` 只做求解期防御（除零、根号负值、非有限），不重复业务规则。错误阻止发布/加载，警告只提示。

### 6.1 通用规则

| 规则码 | 规则 |
| --- | --- |
| `M-AXIS-01` | `axis` 必须为 3 个有限数且模长非零（建议 `∈[1e-6, 1e6]`），不再等到 `core` 抛错 |
| `M-PIVOT-01` | `pivot` 为 3 个有限数；引用锚点时必须存在；解析后明显落在节点几何包围盒外给警告 |
| `M-LIM-01` | `limits=[min,max]` 均为有限数且 `min < max`；零行程用 `fixed` 表示；旋转默认上限 `|limit| ≤ 360×100` 防误填 |
| `M-RANGE-01` | 语义行程（`start..end`、`stroke`、`lift`、导出行程）必须被 `limits` 覆盖，否则报错 |
| `M-UNIT-01` | 单位按类型表；存储单位固定（度/米/秒），UI 换算不得写回非规范单位 |

### 6.2 按类型规则

- `valve-handle`：`lever` 的 `stroke ∈ (0,180]`；`wheel` 的 `turns ∈ (0,100]`；`end−start` 与 `360×turns` 偏差超过 `1e-3°` 报错；`pivot` 缺失时警告（烘焙件会绕整机转）。
- `hinge`：`0 < |open−closed| ≤ 180`；开合方向与 `limits` 单调一致。
- `slide-rail`：`stroke > 0`；`speed > 0`（若给出）；`startOffset + stroke` 在 `limits` 内。
- `lead-screw`：`lead ∈ (0,1]` m/rev；`handedness` 仅 `right/left`；`lift` 与 `turns×lead` 一致性容差 `1e-6 m`；从动节点必须是 `prismatic` 且 `slideAxis ∥ screwAxis`。
- `gear-mesh`：`teeth` 为整数 `≥1` 或 `pitchRadius>0`（二选一，缺失报错）；driver/follower 不同且均为 `revolute`；同一对节点只允许一条 link；显式 `ratio` 与齿数/半径导出值冲突（相对误差 `>1e-6`）报错；齿轮闭环组必须满足闭合（`∏(−dir·z_driver/z_follower) = 1` 且相位闭合），否则报 `motion-gear-loop`；`phase ∈ [0,360)`。
- `linkage`：四杆全为正；最长杆 < 其余三杆之和（否则闭链不存在）；Grashof 条件仅用于判定"曲柄存在/摇杆"并给提示，不阻断；`driverId ≠ followerId` 且均为 `revolute`；`branch ∈ {+1,-1}`；从动角超限位时按 `M-RANGE-01` 报错（编辑期）或夹紧并警告（播放时）。
- `crank-piston`：`r>0`、`l≥r`、`l ≥ |r−|e||`；`l < 1.5r` 给高侧向力警告；`slideAxis` 与 `crankAxis` 点积绝对值 `<1e-3`（垂直）；活塞 `limits` 覆盖公式导出的行程端点（含偏置修正）；`phase` 落在 `[0,360)`。
- 图结构：节点最多一个主动源；同一从动节点不允许被两条联动同时驱动；链接图必须无环（齿轮闭环组按 `gear-mesh` 特例处理）；禁止自引用、缺失节点、`fixed` 节点参与联动；值域传播后从动标量超出其 `limits` 时编辑期报错。

### 6.3 示例错误文案

```text
motion.gear.ratio: 显式 ratio 0.4 与齿数导出值 0.5（外啮合取负）冲突
links[2] (linkage): 四杆闭链不存在：最长杆 d=0.60 ≥ a+b+c=0.57
nodes[4].motion: valve-handle 的 stroke=90° 超出 limits [-45,45]
```

## 7. 与现有零部件模型的绑定关系

- **节点绑定不变**：`motion` / link 只引用节点 `id`；几何来自 `assetId` + `assetNodeId`，位姿仍从 `transform` 推导，GLB 与 `asset.manifest.json` 的几何字段不改写（manifest 仅新增可选 `motionPresets`）。
- **轴心/轴向来源优先级**：
  1. 显式锚点/接口：`axis: { anchor: 'id' }`、`pivot: { anchor: 'id' }`，复用 `asset.manifest.json` 的 anchors/socket，解析到节点几何坐标系，不新增坐标系；
  2. 零件几何建议：包围盒中心/主轴启发式只作为 UI 建议，必须作者确认后写入；
  3. 手动数值：直接写入，保持与现有 `constraints` 一致。
- **与 `constraints`**：同一个 `axis` / `pivot` / `limits` 只存 `constraints` 一份；`motion` 只承载语义类型与特有参数（`turns`、`lead`、`z`、`links` 等）。发布时逐节点校验 `motion` 与 `constraints` 一致（如 `mode:'lever'` 要求 `revolute`，`lead-screw` 从动要求 `prismatic`）。
- **与 `motion` clip**：clip 仍是节点标量关键帧。提供从 `MotionSpec` 生成标准 clip 的工具（"3 秒开 90° 循环" → keys `0→90`）；联动组可以只给 driver 写轨，或烘焙各节点轨以兼容旧 Viewer；运行时新增的 `solveKinematics` 是纯函数，Viewer 与 Twin 共用（与 `presentation.ts` 同址，`packages/core/src/kinematics.ts`）。
- **与遥测 / `dataBinding`**：binding 只挂在主动节点；`motion.input` 将输入范围线性映射到参数域；从动节点不接受独立 binding，避免双重驱动。
- **与 MCP / 智能体**：`twinkit_read_joints`、`twinkit_set_joint`、`twinkit_validate_definition` 扩展返回 `kind`、预设与联动摘要；校验规则复用 `packages/protocol` 与 `packages/authoring`，不复制一份。

## 8. 扩展新运动类型的设计

统一注册表 `MOTION_KINDS`（`packages/core/src/motion-kinds/`，纯数据 + 纯函数），每个类型实现：

```ts
interface MotionKind {
  kind: string;
  version: number;
  /** 单主动自由度，1 表示一个 drive 标量；多驱动类型需显式声明驱动列表。 */
  drives: number;
  /** 结构校验（schema 之外的语义规则，错误码稳定）。 */
  validate(spec: MotionSpec, ctx: MotionContext): MotionIssue[];
  /** 把语义参数编译为该节点的约束（轴/轴心/限位）。 */
  toConstraint(spec: MotionSpec, node: NodeContext): Constraint;
  /** 联动从动标量：给定主动标量与链接参数，返回从动标量。 */
  evaluate?(link: KinematicLink, driverValue: number, ctx: MotionContext): number[];
  /** 默认预设，用于 Studio 新建与资产清单导出。 */
  defaultPreset(): MotionPreset;
}
```

- **扩展分级**：
  - *无新数学*：仅新增参数校验与 `toConstraint`（例如齿条 `rack-pinion` 可声明为 `gear-mesh` + `prismatic` 的组合公式 `x = θ/(2π)·π·m·z`）。
  - *新数学*：实现 `evaluate`（如凸轮从动件、行星轮系、锥齿轮），注册后自动获得校验、Studio 表单与 MCP 校验能力。
- **发现与版本**：`kind` 白名单由注册表导出给 protocol schema 生成/测试；未知 `kind` 在严格模式拒绝并提示最低版本，草稿模式保留原始 JSON 不丢字段（往返不破坏文档）。
- **兼容策略**：旧文档无 `motion`/`links` 行为不变；新增字段只加可选属性；`schemaVersion` 递增，提供 v1 降级导出；注册表新增类型不修改已有类型编号与规则码。

## 9. 分阶段实施

| 阶段 | 范围 | 产出 / 验收 |
| --- | --- | --- |
| P0 契约 | `MotionSpec`、`KinematicLink` schema 与校验；`schemaVersion 2` 与 v1 兼容策略 | protocol/authoring 单测；旧 golden 字节不变；非法样例逐条命中规则码 |
| P1 单节点 | `valve-handle` / `hinge` / `slide-rail` / `lead-screw`（单节点形态） | 检查器表单、预设选择、`toConstraint`、Studio + Viewer 浏览器验收 |
| P2 联动 | `gear-mesh` / `linkage` / `crank-piston`；`solveKinematics` 纯函数；clip 自动生成 | 闭式解黄金用例（含死点、偏置、内/外啮合、齿轮闭环）；Twin 遥测驱动联动验证 |
| P3 预设与扩展 | manifest `motionPresets`、真实调压撬零件预设、注册表外置、`rack-pinion` 示例 | 资产库预设覆盖率、MCP 校验返回、文档与 llms 更新 |

## 10. 非目标与风险

- 不做物理仿真：惯量、摩擦、自锁、冲击、柔顺均不建模；`speed` / `rate` 只是运动学参数。
- 连杆只做平面四杆与曲柄滑块闭式解，不做任意多体动力学或三维空间连杆。
- 齿轮只做理想圆柱齿轮啮合（含内/外啮合与相位），锥齿轮、蜗轮蜗杆、行星排留作注册扩展。
- 维持"每节点至多一个非 `fixed` 约束"，联动只存在于定义级关系，不往节点塞第二个约束。
- `schemaVersion` 升级需要同步更新发布预检、Twin/Viewer 加载错误提示与降级导出，避免旧客户端静默忽略联动。
