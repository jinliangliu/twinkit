# 机器人仿真训练与策略验证沙盒 开发计划

状态：**计划稿，未实现**。2026-12-07 由需求稿转化。原始需求逐字见文末附录。

一句话定位：TwinKit 做的是**单实例、交互式、离线的策略推演沙盒**与 Sim-to-Real 对比前端；训练仍在 Isaac / MuJoCo 原生环境里做。这份计划把需求拆成两段交付：**P0 运动学沙盒（现在能做完）**和 **P2 刚体动力学（需要新契约）**，不把两者绑在一个里程碑上。

## 0. 需求稿的前提核对

| 原稿 | 实情 | 计划怎么处理 |
| --- | --- | --- |
| "在现有 runtime 旁新增物理模块，推荐集成 MuJoCo WASM" | 方向可行，但 `Assembly_Definition.json` 里**没有质量、惯量、碰撞体、摩擦**任何一个字段；glTF 视觉网格直接当碰撞体既慢又不稳 | 先做运动学（复用已有约束 + 关节数学），物理要独立契约 + 碰撞代理网格。见 §2、§3。 |
| "扩展 JSON Schema 增加运动学链/交互实体/虚拟传感器" | schema 封闭（`additionalProperties: false`，根/node/transform/constraint 四处）；改一次要同步 schema/types/validate/docs，且会牵动 Registry 版本与 Twin 兼容 | 推荐**独立 overlay**（`Sandbox_Definition.json`），装配契约零改动。见 §3。 |
| "固定物理步长，渲染插值" | 完全正确，但仓库里没有游戏循环式时钟：twin 是 30 Hz `setInterval` 采样，viewer 是 `AnimationLoop` | 需要一个可测的固定步长累加器（纯函数），物理在 Worker 里跑，渲染只读插值后的关节值。见 §4。 |
| "支持外部训练好的 ONNX 策略模型在浏览器内运行" | 可行（onnxruntime-web），但体积 + 首帧延迟 + 确定性都要管；viewer 入口预算 900 kB，现在 733 kB | 独立 chunk + 懒加载 + 加入 `bundle:check` 守卫；推理超预算就降到 30 Hz 决策。见 §5。 |
| "MCP：sim_step / sim_reset / sim_inject_disturbance / policy_evaluate" | 这些是**沙盒内**状态变更，与 MCP 现有"只改内存仿真状态"的姿态一致；但要防它被拿去驱动真实 twin | 独立 sandbox session + 硬编码目标集合 + 步数/墙钟预算 + 审计 + 断言不含 `control.request`。见 §6。 |
| "轨迹对比：真机遥测 vs 策略预测，并排或叠加" | 遥测侧已具备（`TelemetryPayload`、`/events`），但没有轨迹缓冲，也没有线渲染层 | 新增 `trajectory.ts`（环形缓冲 + 降采样）与 `trajectory-layer.ts`（GPU line strip）。见 §7。 |

需要先问清的产品边界（写在最前面，避免做错方向）：

1. **策略的观测是什么？** 关节位置/速度 + 目标位（本体感觉）→ P0 可做。**视觉输入（像素）→ 现在做不了**：仓库没有离屏相机/深度相机渲染，`Stage` 只有一个前向 pass。这类策略要单独评估，别默默承诺。
2. **动作空间是什么？** 位置增量（关节目标）→ P0。力矩/阻抗 → 需要动力学（P2）。
3. **规模**：单实例、单策略、单次 rollout（几十秒到几分钟）。批量 rollout、域随机化训练、并行环境（`num_envs > 1`）明确不做。

## 1. 目标与非目标

**目标**

- 在浏览器里对一个装配做**确定性**的关节级推演：固定步长、可重放、可注入扰动。
- 用外部训练好的 ONNX 策略驱动同一套关节，产出可评分的 episode（奖励、成功率、能量、超时）。
- 把仿真轨迹与真实遥测轨迹放在同一视图里对比，量化差异。

**非目标（写清楚，防止范围蔓延）**

- 不做 RL 训练、不做梯度回传、不做并行环境、不做课程学习/域随机化。
- 不做 STEP/URDF → MJCF 的通用转换器；只支持受控子集，不支持的几何**显式失败**并给出原因。
- 不做真机控制出口。沙盒的任何输出都不是控制指令（见 §6）。
- 不做多机器人协同、不做柔性体、不做流体。

## 2. 三道硬门槛（先承认，再设计）

1. **物理模型缺失**：MuJoCo 要 MJCF（质量、惯量、碰撞体、接触参数、执行器）。我们的契约里这些一个都没有。从视觉网格反推质量等于编数据，L0 第 3 条明确禁止"以猜测参数建模"。所以 P2 的前提是**作者显式声明**物理块，不是自动推导。
2. **体积**：MuJoCo WASM 与 ONNX Runtime Web 都是 MB 级（以实际构建产物为准，计划按"每个 ≤ 2 MB gzip 前"预留）。viewer 入口现在 733 kB / 上限 900 kB（`scripts/check-bundle.mjs`），静态 import 任何一方都会立刻突破上限，而且不会在构建时报警——这正是 `bundle:check` 存在的理由。因此：**沙盒是独立应用/独立 chunk，不进 viewer 入口**。
3. **线程**：多线程 WASM 需要 `SharedArrayBuffer`，后者要求 COOP/COEP 响应头（`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`）。这会影响整个站点的第三方资源（Cesium、字体、地图瓦片）。P0 按**单线程**设计，多线程作为可选优化，且必须先在部署层验证头部不影响现有页面。

## 3. 契约：为什么用 overlay，而不是扩 `Assembly_Definition.json`

**推荐：`Sandbox_Definition.json`，独立校验，装配契约零改动。**

```jsonc
{
  "schemaVersion": 1,
  "sandboxId": "cell_01_pick_place",
  "assembly": { "assemblyId": "valve_skid", "version": "2.1.0" },   // 锁精确版本
  "dt": 0.0041666667,            // 240 Hz，显式写出来，别让默认值漂
  "gravity": [0, -9.81, 0],
  "bodies": [
    { "nodeId": "arm_base", "kind": "static",
      "collision": { "type": "mesh", "uri": "collision/arm_base.obj", "convex": false } },
    { "nodeId": "link_1", "kind": "dynamic", "mass": 4.2,
      "inertia": [0.08, 0.11, 0.05, 0, 0, 0],   // ixx iyy izz ixy ixz iyz，body frame
      "collision": { "type": "capsule", "radius": 0.06, "halfLength": 0.22 } }
  ],
  "joints": [
    { "nodeId": "joint_1", "type": "revolute", "axis": [0, 0, 1],
      "range": [-170, 170], "unit": "degree",
      "damping": 0.4, "frictionLoss": 0.2,
      "actuator": { "kind": "position", "kp": 120, "maxTorque": 60 } }
  ],
  "interactions": [
    { "nodeId": "gripper_pad_l", "friction": [1.2, 0.02, 0.001], "graspable": true }
  ],
  "sensors": [
    { "id": "q", "kind": "jointPosition", "nodeIds": ["joint_1", "joint_2", "joint_3"] },
    { "id": "dq", "kind": "jointVelocity", "nodeIds": ["joint_1", "joint_2", "joint_3"] },
    { "id": "ee", "kind": "framePosition", "nodeId": "tcp", "frame": "world" }
  ],
  "policy": { "observation": ["q", "dq", "target"], "action": "jointTargetDelta", "actionScale": 0.05 }
}
```

**为什么不是扩装配契约**（三条，按重要性排）：

1. **验证面**：`AssemblyDefinition` 是发布件，被 Registry 版本、Twin 加载、MCP 校验、Viewer 四端消费。往里加 `mass` 意味着四处都要能处理"没有质量"的旧文档和"有质量"的新文档，而其中三端根本用不到质量。
2. **变更成本**：schema 封闭，改一处要同步 `schemas/`、`packages/protocol/src/index.ts`、`validate.ts`、`docs/guide/mcp-tools.md`（脚本生成）+ golden 兼容测试。overlay 只动新包，装配契约字节不变。
3. **语义边界**：质量/摩擦是**仿真假设**，不是装配事实。写进装配契约后，客户会以为它是 CAD 真值。overlay 文件头可以直接写"这些是仿真参数，不是设计数据"。

**回退方案**：若客户坚持单一文件，把同一份数据挂成 `AssemblyDefinition.sandbox?`（字段名与结构不变），schema 与校验复用同一套代码，只多一处引用。这条回退不需要改 P0 的任何逻辑。

**不适用**：需要与 CAD 的 B-Rep/PMI 对齐的场合。overlay 只服务可视化推演，不承担工程精度。

## 4. 模块结构

```
packages/sim/
  src/contract.ts        // Sandbox_Definition 校验、版本锁定、单位/坐标系规范化
  src/clock.ts           // FixedStepClock：纯函数累加器（Node 可测，不依赖 performance）
  src/kinematic.ts       // P0：约束等价推进（无接触、无质量），复用 core 的关节数学
  src/mujoco.ts          // P2：wasm 实例生命周期、qpos 读写、step
  src/worker.ts          // sim worker：step 循环、姿态映射、背压
  src/policy.ts          // ONNX 会话（懒加载）、观测组装、动作解码
  src/reward.ts          // episode 评分（跟踪误差 / 能耗 / 时间 / 成功率）
  src/trajectory.ts      // 双轨环形缓冲、降采样、指标（RMSE / max / 滞后）
apps/sandbox/            // 独立前端（不入 viewer 入口）
  src/main.ts            // 场景 + 控制条 + 状态栏
  src/trajectory-layer.ts// GPU line strip（真/仿双色）
```

依赖方向：`sim` 依赖 `protocol` + `core`（关节数学）+ `runtime`（`poseNode` 合成），**不依赖** `viewport`（除轨迹层的着色器可放 `core`）。这样 `sim` 可以在 Node 里测时钟与契约，渲染留在 app。

## 5. 时钟解耦（这是全篇最该写对的一段）

```ts
// packages/sim/src/clock.ts —— 纯函数，测试里给假时间
export interface StepBudget { dt: number; maxSubSteps: number }

export function advance(acc: number, frameDt: number, { dt, maxSubSteps }: StepBudget) {
  // 长帧（切后台回来、GC 停顿）不能一次性补 300 步：那会让物理"瞬移"，
  // 也会把主线程卡死。丢掉超出预算的时间，并如实上报丢了多久。
  const clamped = Math.min(frameDt, dt * maxSubSteps);
  const total = acc + clamped;
  const steps = Math.floor(total / dt);
  const dropped = Math.max(0, frameDt - clamped);
  return { steps, acc: total - steps * dt, alpha: (total - steps * dt) / dt, dropped };
}
```

约定：

- `dt = 1/240 s`，`maxSubSteps = 4`（60 fps 下每帧 4 步，正好 240 Hz；30 fps 下会丢时间并上报 `dropped`）。
- `alpha` 只用于**渲染插值**：`q_render = lerp(q_prev, q_curr, alpha)`。角度插值必须走最短弧（`shortestAngleDelta` 已有），否则 ±180° 处会甩一圈。
- **渲染循环里绝不 step**。`AnimationLoop` 的 `onRender` 只读 worker 推来的 `q_prev/q_curr`。
- 物理在 Worker 里。主线程与 worker 之间传**关节值数组 + 固定节点顺序**（`Float32Array`，transfer 语义），不传矩阵、不传场景图。主线程用 `TwinRuntime.poseNode()` 合成矩阵——这条路径已经存在（`packages/runtime/src/index.ts`），所以 P0 **不需要任何新的渲染代码**，只需要一个数据源。
- 顺序由 `Sandbox_Definition.joints[].nodeId` 的声明顺序固定，**不依赖对象键序**（V8 的整数键会重排，JSON 解析后 `Object.keys` 顺序不可依赖）。
- 暂停/单步：worker 收 `pause` / `stepOnce`，主线程不累加时间。切后台用 `visibilitychange` 清空累加器（不是清零 `acc` 之后继续补）。

## 6. MCP 工具与安全

工具（命名与 `registerTools` 现有风格一致，全部 `openWorldHint: false`）：

| 工具 | 行为 | 约束 |
| --- | --- | --- |
| `twinkit_sandbox_open` | 打开一个 sandbox session（载入 overlay + 装配引用） | 校验 `assembly` 精确版本；版本不一致拒绝 |
| `twinkit_sandbox_step` | 推进 N 步（默认 1，上限 480 = 2 s） | 步数预算；返回 `q`、`t`、`dropped` |
| `twinkit_sandbox_reset` | 回到 episode 起点 | 复用 wasm 实例，不重建 |
| `twinkit_sandbox_disturbance` | 注入扰动（冲量 / 关节偏置 / 传感器噪声），带 seed | 必须显式给 seed；同一 seed 必须同结果 |
| `twinkit_policy_evaluate` | 跑完一个 episode，返回奖励与指标 | 有墙钟预算（默认 60 s）、最大步数；超时返回部分结果而非报错 |

安全校验（写进 `safety.ts` 的 `SAFETY_POSTURE.rules`，并补测试）：

1. **目标集合硬编码**：所有 sim 工具只操作 `SandboxSession`（进程内、内存），路径不指向任何真机网关；没有 `/control` 调用，没有网络请求。
2. **拒绝在"活场景"上跑**：若 MCP 工作区同时挂着真实 twin 定义（`docs/guide/telemetry.md` 里的运行态），`sandbox_open` 必须要求显式 `--sandbox` 与 overlay 文件，且日志写明"与线上 twin 无关联"。
3. **输出形态断言**：任何 sim 工具返回值里出现 `type: 'control.request'` 即测试失败（防止有人"顺手"把 `twinkit_draft_control_request` 的逻辑复用进来）。
4. **审计**：每次 `step` / `disturbance` / `evaluate` 记 `nonce`、参数摘要、步数、耗时；不落盘用户资产，只进内存 ring buffer（与 twin 的 metrics 同风格）。
5. **资源上限**：单会话 wasm 堆上限、单 episode 步数上限、并发会话数上限（默认 1）。超限返回结构化错误，不 OOM 崩进程。

与 `twinkit_draft_control_request` 的区别必须写在文档里：后者产出**待人工批准的控制意图**，前者只改沙盒内存状态；两者永不共享代码路径。

## 7. Sim-to-Real 轨迹对比

数据形状（`packages/sim/src/trajectory.ts`）：

```ts
interface TrackSample { t: number; nodeId: string; value: number }
interface TrajectoryPair {
  real: TrackSample[];       // 来自 /events 的遥测，或离线导入
  predicted: TrackSample[];  // 来自 sandbox episode
  metrics: { rmse: number; maxDeviation: number; lagMs: number; samples: number };
}
```

渲染：

- 一条 GPU line strip 图层，两组顶点缓冲（真实 / 预测），顶点色区分（青 / 暖橙，不跟红色故障语义冲突）；`depthWriteEnabled:false`、`depthCompare:'less-equal'`，避免与零件 z-fight。
- 时间轴对齐：以**第一次接触/第一次运动**为共同 t0，而不是绝对时间戳（真机与仿真不可能同起点）。
- 降采样：> 20 000 点时按 min/max 分桶或 LTTB，保留极值；否则 60 fps 保不住，而且看不出更多信息。
- 指标面板：RMSE、最大偏差（含发生时刻与节点 id）、相位滞后（互相关峰值）。滞后比对"策略跟随"的判读比 RMSE 更直观。
- 视口：3D 叠加 + 下方 2D 误差曲线（HTML canvas，不进 WebGPU——这是曲线，不是场景）。

## 8. 分期与验收

| 阶段 | 范围 | 验收（可量化） |
| --- | --- | --- |
| P0 运动学沙盒 | overlay 契约 + 固定步长时钟 + 关节等价推进（无接触）+ 扰动 + 位置策略 + 复位 | 同一 seed 两次运行 `q` 序列逐位相等；240 Hz 下主线程帧时间增量 < 1 ms（物理在 worker）；单步开销先测后写阈值（运动学推进是纯数学，预期远低于 1 ms，但不用未测的数字当验收线） |
| P1 对比与评分 | 轨迹双轨渲染、指标面板、`policy_evaluate`、MCP 全套、审计 | 10 万点降采样后 ≥ 50 fps；episode 评分可复现；MCP 输出无 `control.request`（自动断言） |
| P2 刚体动力学 | MuJoCo wasm 接入、碰撞代理网格、接触/摩擦/抓取 | 夹爪抓取方块不穿透（穿透 ≤ 2 mm）；`|q|` 有界不发散；1366×768 下 ≥ 30 fps；wasm 堆在 5 次 reset 后不增长 |
| P3（可选） | 力矩控制、视觉观测（需离屏相机）、多策略对比 | 单独立项，不并入本期 |

P0 的"无接触"要说清：它能验证策略的**时序与轨迹**，不能验证抓取是否成功。把这条写在 UI 上（状态栏 `kinematic · no contacts`），比在评审时才解释好。

## 9. 坑

1. **MJCF 是 Z-up、弧度**，我们是 Y-up、度。转换只写一处（`contract.ts` 的 `toMujoco` / `fromMujoco`），并写对拍测试；散落在两处必然有一处漏，症状是"机器人躺在地上"。
2. **四元数顺序**：MJCF 是 `w x y z`，glTF/我们的契约是 `x y z w`。这个错不会报错，只会让旋转差 90°。
3. **wasm 堆不回收**：MuJoCo 的 `mj_deleteModel` 必须调；每次 reset 复用实例，不要重建（重建 5 次就能看到堆翻倍）。
4. **Worker 与 wasm 不能跨线程共享实例**：每个 worker 自己 `instantiate`，不要 postMessage 传模块实例。
5. **`SharedArrayBuffer` 需要 COOP/COEP**：加了会连带影响 Cesium、瓦片、字体（`deploy/nginx` 与两套部署都要验证）。P0 单线程，先不碰。
6. **ONNX 输入顺序**：观测拼接顺序必须由 overlay 固定并写进测试；`Object.keys` 的顺序在数字键场景下会变。
7. **`Math.random`**：策略与扰动都不许用；用显式 PRNG（seed 进 overlay 或参数），否则"可复现"是假的。
8. **切后台**：`requestAnimationFrame` 暂停但 `setInterval` 不一定；累加器不 clamp 的话回来时补几百步，物理瞬移。
9. **ONNX 线程数**：`ort.env.wasm.numThreads` 默认取核数，在单线程环境会抛错；显式设 1 或 2，并 try/catch 回退。
10. **轨迹的 t0 对齐**：用绝对时间戳对比会得到"策略总是慢 47 秒"这种无意义结论。
11. **`bundle:check` 的守卫要加 token**：`mujoco` / `ort-wasm` 出现在 viewer 入口即失败。不加就等于没有约束——现有守卫只拦 Cesium 与两个 compute shader。

## 10. 测试

- Node（无 GPU、无 wasm）：
  - `clock.test.mjs`：正常帧、长帧 clamp、`dropped` 上报、`alpha ∈ [0,1)`、极端 dt=0/NaN
  - `contract.test.mjs`：缺 mass、惯性非正定、range 反序、joint 引用不存在、单位错（mm vs m）、版本不匹配
  - `reward.test.mjs`：超时、越界、成功、能耗计算
  - `trajectory.test.mjs`：降采样保极值、t0 对齐、指标正确性（用解析解造数据）
- Browser：`scripts/test/sandbox.browser.mjs`，固定 1440×900：
  - 截图：空态（未载入 overlay）、载入中、运行中、扰动后、episode 结束（评分）、轨迹对比、失败（overlay 校验错）
  - 断言：确定性重放（两次 episode 的 `q` 哈希相同）、MCP 输出不含 `control.request`、worker 崩溃时给可读错误而非白屏
- MuJoCo wasm 是否能在 Node 里跑（WASI）需要先验证；**不能就明确标"浏览器专用"**，不要写一个跑不了的单测然后在 CI 里跳过它。
- 视觉/UX 盲测：P1 起每轮截图走 L1-C 闭环（沙盒本身是 UI 交付物，不能只交算法）。

## 11. 风险与不适用

| 风险 | 处理 |
| --- | --- |
| 客户把"沙盒"理解成"训练平台" | 开篇定位写死；`policy_evaluate` 只评估**已训练好的**模型，不做梯度 |
| 物理参数造假 | 强制作者声明（overlay 必填 mass/inertia），缺字段直接拒绝启动，不提供默认值 |
| 视觉策略（像素输入） | 现在无离屏相机，明确"不支持"；要支持需单独立项（离屏 pass + 多相机，与 viewer 双视口计划有部分重叠但目标不同） |
| 体积与首屏 | 独立应用 + 懒加载 + 守卫；`apps/sandbox` 不进 viewer 构建 |
| MuJoCo 许可与版本 | MuJoCo 3.x 采用 Apache-2.0（以仓库 LICENSE 为准）；wasm 构建产物来源与版本必须 pin，不能 `latest` |
| 不适用：需要工程精度/公差/PMI 的场合 | 仿真只做可视化推演，不承担工程数据源职责（L0 第 2 条） |

## 12. L3 清单

- [x] 设计真源与运行时资产边界（仿真参数是假设，overlay 与 CAD 真源分离）
- [x] 单位/坐标（overlay 写 `unit`、`gravity`、Y-up；MJCF 转换集中一处）
- [x] 风险与不适用已标注（§11：无视觉观测、无工程精度）
- [ ] `gltf-transform validate`（P2 碰撞代理网格进入管线时执行）
- [x] WebGL2 降级路径（沙盒复用 `Stage`，双后端已具备）
- [x] pipeline / bind group 不在 render loop 创建（轨迹层一次性建立）
- [ ] UI/交互视觉 QA 闭环（P1 交付时补）
- [x] 控制指令经网关鉴权（本模块**不产生**控制指令；有断言保证）
- [ ] modern-web-guidance 检索（P1 写沙盒界面时执行）

## 附录：原始需求（逐字保留）

> 你现在是 TwinKit (TK) 项目的核心架构师。TK 目前是一个基于 Web 的工业数字孪生引擎，采用"设计时 (JSON定义) -> 运行时 (luma.gl渲染/CesiumGIS)"的架构，并集成了 MCP 协议让 AI 安全参与。
>
> 当前任务：在不破坏现有纯前端和工业数字孪生架构的前提下，为 TK 扩展"机器人仿真训练与策略验证沙盒"场景。请围绕以下核心原则给出具体的架构设计方案和代码模块结构：
>
> 1. 定位与边界：TK 不负责大规模 RL 训练（训练仍在外部 Isaac/MuJoCo 完成）。TK 的定位是"单实例、交互式的策略推演沙盒"与"Sim-to-Real 可视化对比前端"。支持外部训练好的 ONNX 策略模型在浏览器内运行。
> 2. 物理引擎集成：在现有 runtime 旁新增物理模块，推荐集成 MuJoCo WASM 负责刚体动力学计算。必须实现"物理步进"与"渲染循环"的解耦（如固定物理步长，渲染插值），防止渲染卡顿导致物理发散。
> 3. 场景契约升级 (Assembly_Definition.json)：扩展 JSON Schema，增加"运动学链"语义（关节类型、限位、质量、惯量）；增加"交互实体"语义（可抓取/推动的物理属性）；增加"虚拟传感器"定义（供策略模型作为输入）。
> 4. MCP 工具扩展与安全：保持"服务器计算，模型决策，人类批准"的安全哲学。新增 MCP 工具：sim_step、sim_reset、sim_inject_disturbance、policy_evaluate。严守边界：这些 MCP 工具只能作用于仿真沙盒，绝不能直接下发到真实工业网关。
> 5. Sim-to-Real 可视化：在渲染层实现轨迹对比功能：同时加载真实设备遥测轨迹与仿真策略预测轨迹，在同一视图中并排或叠加高亮显示，直观暴露两者差异。
