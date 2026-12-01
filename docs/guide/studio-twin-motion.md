# TK Studio 使用教程：数字孪生动作编排与互动

这篇教程面向要把装配模型变成“会动、能看、可讨论”的数字孪生的人。重点不是把界面按钮念一遍，而是把 **Studio 编排 → 文档发布 → Twin 服务 → Viewer 互动** 这条链路说清楚，并明确哪些动作真的连到设备、哪些只是本地预览。

## 一句话结论

- **Studio 只写文档**：动作序列是 `Assembly_Definition.json` 里的 `motion` 数据，不是设备指令。
- **Viewer 只读孪生**：默认渲染 Twin 服务下发的姿态；本机可以临时接管关节或播放动作，但不会回写文档、不会控制设备。
- **控制闭环已经打通到模拟业务后端**：`TelemetryPayload` 驱动模型；Viewer 的 **Send** 发出 `control.request`，经 Twin 转发给业务后端，回执和遥测再回到 Viewer。真实设备仍需把模拟后端换成业务系统。

## 1. 角色分工

| 角色 | 拥有什么 | 不做什么 |
| --- | --- | --- |
| Studio | 草稿、场景树、检查器、时间轴、发布预检 | 不连 PLC、不订阅遥测、不下发控制 |
| `Assembly_Definition.json` | `nodes`、`constraints[].dataBinding`、可选的 `motion` | 不保存播放进度、不保存本机预览值 |
| Twin 服务 | 当前文档版本、遥测帧、按节点姿态、SSE 状态流 | 不渲染、不解释动作、不代替业务系统授权 |
| Viewer | 装配树、剖切/爆炸/聚焦、本机关节预览、动作回放 | 不改文档、不回写 Twin、不访问设备 |

数据流：

```text
Studio 编排 ──发布──▶ Assembly_Definition.json ──▶ Twin 服务 ──SSE──▶ Viewer
                                                  ▲
                         PLC / 网关遥测 ──POST /telemetry──┘
```

Viewer 的本机预览是一条**旁支**：滑块和播放按钮调用 `@twinkit/core` 的关节数学直接在浏览器里算姿态，绕过 Twin，不产生网络请求。只有点 **Send** 才会发出 `control.request`；那是一次显式控制意图，不再算本机预览。

## 1.1 当前本地服务速查

本地演示同时跑着几个进程，记住四个词就不会乱：**编辑、运行、观察、业务模拟**。

```text
Studio(5188) ──发布──▶ Registry(8790，未启动) ──定义──▶ Twin(8791) ──SSE──▶ Viewer(5182)
                                                         ▲        │
                                                         │        ▼
                                                    遥测 + 回执  控制意图
                                                         │        │
                                                         └─ 模拟业务后端(8792) ─┘
```

| 端口 | 服务 | 作用 |
| --- | --- | --- |
| **5188** | TK Studio | 编辑装配、编排动作、发布 JSON |
| **8790** | Registry | 装配定义的版本仓库；当前未启动 |
| **8791** | Twin 服务 | 持有当前文档，收遥测，向 Viewer 推姿态，转发控制意图 |
| **5182** | Viewer | 看模型、选零件、本机预览、点 Send 下发意图 |
| **8792** | 模拟业务后端 | 假装是业务系统：收控制意图、回执、推回遥测 |

### Registry 到底是什么

Registry 是 TwinKit 的**装配定义版本仓库**。Studio 把写好的 JSON 发布到它；Twin 再从中取“当前生效版本”运行。它按 `assemblyId + version` 存不可变版本，记录哪个版本是 active，并支持把 active 指针移回旧版本来回滚。

它**不存 GLB 模型文件**，不渲染，不收遥测，也不控制设备。可以把它理解成 **npm registry + 一个“当前用哪版”的开关**。

当前 Twin 是用本地文件启动的（`--definition ./Assembly_Definition.json`），Studio 也用浏览器本地草稿编辑，所以 Registry 没开不影响 Assembly 窗口。只有正式发布、版本切换或回滚时才需要它：

```bash
pnpm registry -- --port 8790 --store memory
```

生产环境用 Postgres 而不是 memory；Twin 启动时改成 `--registry http://127.0.0.1:8790` 才会从仓库读 active 版本。

### 三条数据流

**设计流：** Studio 编辑 → 发布 JSON → Registry / 本地文件 → Twin 加载 → Viewer 显示。

**运行流：** 遥测（或模拟后端）→ Twin 算出姿态 → SSE → Viewer 更新模型。

**控制流：** Viewer 点 Send → Twin 的 `/control` 转发 → 模拟后端决定接受/拒绝 → 回执返回 Viewer；若接受，后端再把设定值作为遥测推回 Twin，模型才真正按数据更新。

### 每个服务停掉会怎样

- 停 **5188**：只是 Studio 编辑器打不开；其他三个不受影响。
- 停 **5182**：Viewer 打不开；Studio 和 Twin 仍在。
- 停 **8791**：Viewer 无法加载场景；Studio 还能编辑。控制转发也失去入口。
- 停 **8792**：Viewer 还能看、还能播放动作；但点 Send 会失败，因为业务后端没了。
- 启 **8790**：只有做正式发布/版本管理时才需要。

### 常用地址

- Studio 编辑：`http://127.0.0.1:5188/#/assembly`
- Studio 资产库：`http://127.0.0.1:5188/#/assets`
- Viewer：`http://127.0.0.1:5182/?twin=http://127.0.0.1:8791`
- Twin 健康：`http://127.0.0.1:8791/health`
- 模拟后端健康：`http://127.0.0.1:8792/health`

一句话：**Studio 是写文档的，Twin 是跑文档和收数据的，Viewer 是看和控制预览的，模拟后端是假装现场设备/业务系统的。**

## 1.2 一键启动测试服务

不用逐个端口手动启动。`scripts/dev-stack.mjs` 会按依赖顺序拉起 **模拟后端 → Twin → Viewer → Studio**，等所有健康检查通过后再打印地址；按 `Ctrl+C` 会同时停掉全部子进程。

```bash
pnpm dev:stack              # 5188 + 5182 + 8791 + 8792
pnpm dev:stack:registry     # 额外启动 8790（memory store）
```

也可以直接调用脚本并按需要裁剪：

```bash
node scripts/dev-stack.mjs --no-viewer
node scripts/dev-stack.mjs --with-registry
node scripts/dev-stack.mjs --help
```

可用环境变量：`STUDIO_PORT`、`VIEWER_PORT`、`TWIN_PORT`、`BACKEND_PORT`、`REGISTRY_PORT`、`TWIN_TELEMETRY_TOKEN`、`TWIN_CONTROL_TOKEN`、`MOCK_REJECT_NODES`、`STUDIO_PUBLIC_DIR`、`TWIN_LIBRARY`。脚本检测到端口已被占用会直接退出，避免悄悄连到旧服务上。

已验证：启动后四个端口都返回 200；运行 `.workbuddy/viewer-qa/twin-control-check.mjs` 的控制闭环仍然通过；停止脚本后四个端口全部释放。

Studio 在 5188 上服务的是 `apps/studio/public/library`，和 `pnpm studio` 是同一份：`pnpm asset` / `pnpm cad` 转完、刷新页面就能在 **ASSET LIBRARY** 里看到新资产。Twin 读的也是同一份 catalog，因此「Studio 里看得见」与「Twin 能加载」不会各说各话。要冻结一份不随仓库变化的资产库（例如给 Viewer 截图固定素材），先生成再指过去：

```bash
node scripts/build-studio-library.js --out .workbuddy/viewer-qa/cascade-studio-public
STUDIO_PUBLIC_DIR=.workbuddy/viewer-qa/cascade-studio-public node scripts/dev-stack.mjs
```

`STUDIO_PUBLIC_DIR` 指向的目录只读不重建；`TWIN_LIBRARY=<catalog.json>` 可单独指定 Twin 的资产集。

> 历史坑：早期 `dev-stack` 的 Studio 服务的是 `.workbuddy/viewer-qa/cascade-studio-public` 这份手工快照，而 `pnpm asset` 写的是 `apps/studio/public/library`。两边一旦不同步，新转的零件在 5188 的资产库里就是不出现，重启也没用——因为重启只会再打开那份旧快照。现在默认指向真库，快照只能显式指定。

## 2. 在 Studio 里编排一个动作

### 2.1 先有一个可动关节

1. 打开 `http://127.0.0.1:5188/#/assets`，从资产库选择零件；可以多选后 **Create document (N)**。
2. 进入 Assembly 视图，在 SCENE TREE 里选中要动的零件。
3. 检查器 **Joint** 区设置：
   - **Type**：`revolute`（按角度转）或 `prismatic`（按米滑）。`fixed` 零件没有关节，不能打关键帧。
   - **Axis**：旋转轴或滑移方向。
   - **Pivot**：旋转中心，在零件自己的坐标系里。默认取该零件几何中心（转换管线写进 manifest）；没记录时输入框留空并标 `unset · origin`，含义是绕机器原点转——对烘焙过的 STEP 零件，那等于让阀门绕过整机的支点甩出去。选中件上会画一个橙色 `pivot` 十字，转到哪儿它就在哪儿；改 pivot 时它会跟着走，这就是"原地转"的证据。**Use part centre** 一键回到资产记录的几何中心。
   - **Travel**：行程上下限。关键帧值会被夹到这个区间，预检会提示越界。
   - **Telemetry signal**：如果实际设备会推这个关节，填信号名；这是遥测联动用的，和动作序列是两套来源。

### 2.2 创建序列并打第一个关键帧

在 **Joint** 区点 **Animate this joint**。现在这一步会自动在 `0.00 s` 记下 Preview 滑块当前的姿态，所以序列一创建就是可播放的，不会得到“空 clip”。

如果之前已经创建过序列，**Action sequence** 区会出现在检查器下方；主操作则在视口底部的时间轴上：

- `⟲`：播放头回到起点。
- `▶ / ⏸`：播放或暂停，空格同效。
- 时间滑块：拖到任意时刻；播放头是一条竖线，范围从关键帧行贯穿到滑块。
- `+ Key at X.XX s`：把 **Preview** 滑块当前值写到该时刻。这是主要的加键入口，不需要滚动检查器。
- `Mode`：`once` / `loop` / `pingpong`。
- 右侧 `1t · 2k` 是轨道数与关键帧数的缩写，悬停看完整说明。

典型节奏是“拖播放头 → 调 Preview → 点 + Key”，重复几次。关键帧在时间轴上是**上方的菱形**，播放头是**下方滑块的圆点**；单击菱形跳到该时刻，双击删除。每条 track 占一条独立泳道，选中零件的泳道会高亮，多关节时不会再把所有菱形挤成一行。

检查器的关键帧列表每行有一个缓动下拉框，可设置 `linear / ease in / ease out / ease in-out / hold(step)`。缓动描述的是**从该关键帧到下一帧**的插值方式。每条 track 占一条独立泳道，选中零件的泳道会高亮，多关节时不会再把所有菱形挤成一行。

检查器的关键帧列表每行有一个缓动下拉框，可设置 `linear / ease in / ease out / ease in-out / hold(step)`。缓动描述的是**从该关键帧到下一帧**的插值方式。

### 2.3 多零件同时动

每个关节一条 track，共用同一条时间轴。选中哪个零件，它的关键帧是实心青色，其余是描边。检查器的 **Action sequence** 区给出当前关节的关键帧列表（时间、值、删除），以及 `Stop animating this part`（删除该 track）和 `Remove sequence`（删除整段）。

`value` 的单位永远是关节自己的单位：回转是度，直线是米（检查器里行程用米，动作列表和预览读数按关节类型显示度或毫米）。不要在 JSON 里手工混用单位。

### 2.4 发布前检查

顶部 **Publish** 会跑预检。和动作相关的警告：

| 警告 | 含义 |
| --- | --- |
| `empty-motion` | 序列里已经没有关键帧；这段不会写进发布文档 |
| `motion-unknown-node` | track 指向不存在的零件 |
| `motion-fixed-joint` | track 驱动的是没有关节的固定件，播放时不会动 |
| `motion-out-of-limits` | 关键帧值超出声明行程，采样时会被夹住 |

删除零件时对应 track 会一起删除，不会留下发布不出去的半成品。发布得到的 JSON 形如：

```json
{
  "assemblyId": "valve_station",
  "version": "1.2.0",
  "nodes": [ ... ],
  "motion": {
    "id": "motion_1",
    "name": "Action 1",
    "duration": 4,
    "loop": "loop",
    "tracks": [
      {
        "nodeId": "valve_handwheel_01",
        "keys": [
          { "time": 0, "value": 0 },
          { "time": 2, "value": 90 }
        ]
      }
    ]
  }
}
```

## 3. 参数怎么变成姿态

采样是纯函数 `sampleMotionClip(clip, elapsed)`（`packages/core/src/motion.ts`）：同一时刻永远得到同一组值，跳帧和回看不累积误差；`pingpong` 回程单独换算相位，不会被折回逻辑吃掉。

每个值再交给 `poseJointWithConstraint`：

- 从**设计态**的位置和旋转重新计算，不从上一帧累加；
- 按约束类型决定转动还是平移；
- 夹到 `limits`，返回渲染就绪的 `localMatrix`。

Studio 播放时只更新被驱动的节点，不重建场景图——重建会丢 GPU 选区轮廓，也扛不住 60 fps。缓动协议支持 `linear / ease-in / ease-out / ease-in-out / step`，Studio 界面目前一律写 `linear`。

## 4. 发布后怎么看、怎么互动

把发布后的文档交给 Twin 服务，然后打开 Viewer：

```bash
pnpm twin --definition ./Assembly_Definition.json --port 8791
pnpm viewer        # http://127.0.0.1:5182/?twin=http://127.0.0.1:8791
```

Viewer 从 `/scene` 读到定义与初始姿态，从 `/events` 收到后续姿态。头部状态：

- `live` / `fresh`：遥测新鲜；
- `idle`：还没有任何绑定到节点的遥测帧；
- `telemetry stale`：流还在，但样本停了；画面保留最后一帧，不会假装归零；
- `reconnecting`：SSE 断开。

### 4.1 本机接管关节

视口左下角的 **Twin controls** 列出所有可动关节，单位与行程跟 Studio 一致。拖动滑块：

- 该关节立即按参数摆姿态；
- 面板边框变青，状态显示 `Local preview · not sent to equipment`；
- 遥测帧继续更新 HUD 计数，但**不再移动模型**，避免两个真源打架。

点 **Follow live** 才把模型交还给 Twin 的最新姿态。这是明确的“我在看本机预览”与“我在看现场”的切换开关。

### 4.2 回放已发布的动作

如果文档里有 `motion`，同一面板会出现播放条：`⟲`、`▶/⏸`、时间读数、播放头、`/ 4.00 s`。它读取的是**发布文档里的 clip**，因此 Studio 里编排的动作在 Viewer 里原样重放。

播放属于本机接管：暂停时停在那一帧，**Follow live** 回到现场。它不会改变文档，也不会向 Twin 或设备写任何东西。

### 4.3 真实闭环：模拟业务后端

仓库里带了一个可运行的模拟业务后端，用来演示“下发 → 回执 → 遥测 → 模型”的完整闭环。它**不连设备**；真实部署时把它换成业务系统即可。

```bash
# 1. 启动模拟后端（它把接受的设定值作为遥测推回 Twin）
MOCK_CONTROL_TOKEN=e2e_control_credential_32_chars_ok node scripts/mock-control-backend.js \
  --port 8792 \
  --twin-url http://127.0.0.1:8791 \
  --telemetry-token e2e_telemetry_credential_32_chars \
  --signal PLC.valve_01_status \
  --reject valve_stem_01

# 2. 启动 Twin，把控制意图转发给它；密钥只留在服务端
PORT=8791 \
TWIN_LIBRARY=./apps/studio/public/library/catalog.json \
TWIN_TELEMETRY_TOKEN=e2e_telemetry_credential_32_chars \
TWIN_TELEMETRY_SIGNALS=PLC.valve_01_status \
TWIN_CONTROL_BACKEND_URL=http://127.0.0.1:8792/control \
TWIN_CONTROL_TOKEN=e2e_control_credential_32_chars_ok \
TWIN_CONTROL_NODES=valve_stem_01,valve_handwheel_01 \
node apps/twin/dist/main.js --definition ./Assembly_Definition.json

# 3. 打开 Viewer
pnpm viewer   # http://127.0.0.1:5182/?twin=http://127.0.0.1:8791
```

面板里每个允许控制的关节出现 **Send**：拖动滑块只是本机预览，点 Send 才发出 `control.request`。回执会显示 `sending / accepted / refused` 和目标值；被拒时给出原因（例如 `node not authorized`）。后端接受后把设定值写成遥测帧推回 Twin，Viewer 通过 SSE 收到新姿态；点 **Return to live telemetry** 回到现场值。

参考后端还支持生产形状的几件事：`--allow` / `--reject` / `--deny-commands` 定义权限策略，`--store` 把 nonce 幂等记录和审计日志持久化到 JSON，`GET /policy` 与 `GET /audit` 可查看策略和全部决策。它仍然不连设备，但换成真实业务系统时这些边界应该保留。

参考后端还支持生产形状的几件事：`--allow` / `--reject` / `--deny-commands` 定义权限策略，`--store` 把 nonce 幂等记录和审计日志持久化到 JSON，`GET /policy` 与 `GET /audit` 可查看策略和全部决策。它仍然不连设备，但换成真实业务系统时这些边界应该保留。

注意两点：浏览器**永远拿不到业务后端密钥**，它只和 Twin 的 `/control` 通信；`Twin` 自身不连 PLC。nonce 在后端做幂等，重复下发同一意图不会重复产生遥测；同一 nonce 换个值会被拒绝。

### 4.4 所有 Viewer 同步播放一段动作

Viewer 本机播放只影响当前浏览器。若要让多个 Viewer 看同一个playhead，用 Twin 的共享回放：

```bash
curl -X POST http://127.0.0.1:8791/motion -H 'content-type: application/json' -d '{"action":"play"}'
curl -X POST http://127.0.0.1:8791/motion -H 'content-type: application/json' -d '{"action":"pause"}'
curl -X POST http://127.0.0.1:8791/motion -H 'content-type: application/json' -d '{"action":"seek","time":2}'
```

Viewer 的时间轴会出现 **Play for all / Pause all** 按钮，点它会先回到现场模式，再让 Twin 开始或暂停共享回放。Twin 每 30 Hz 采样 clip，通过 SSE 广播同一个姿态；遥测新鲜时回放暂时让位，状态显示 `telemetry hold`，遥测 stale 后从当前时间继续。这个通道只改本地预览姿态，不下发设备命令。

### 4.4 所有 Viewer 同步播放一段动作

Viewer 本机播放只影响当前浏览器。若要让多个 Viewer 看同一个playhead，用 Twin 的共享回放：

```bash
curl -X POST http://127.0.0.1:8791/motion -H 'content-type: application/json' -d '{"action":"play"}'
curl -X POST http://127.0.0.1:8791/motion -H 'content-type: application/json' -d '{"action":"pause"}'
curl -X POST http://127.0.0.1:8791/motion -H 'content-type: application/json' -d '{"action":"seek","time":2}'
```

Viewer 的时间轴会出现 **Play for all / Pause all** 按钮，点它会先回到现场模式，再让 Twin 开始或暂停共享回放。Twin 每 30 Hz 采样 clip，通过 SSE 广播同一个姿态；遥测新鲜时回放暂时让位，状态显示 `telemetry hold`，遥测 stale 后从当前时间继续。这个通道只改本地预览姿态，不下发设备命令。

### 4.4 观察工具

选中、隐藏、隔离、聚焦、剖切、爆炸等纯展示操作在 Viewer 中保持不变（`H / Shift+H / I / F / S / E`、`1`–`7`、`Home`）。它们与关节预览互不冲突：例如隔离手轮后拖滑块，更容易看清它是否按预期转动。

## 5. 参考实现审查：莱洛三角 FOC 的 Web BLE 控制台

参考目录：`C:\Users\pc\Documents\github_repo\reuleaux-triangle-foc\trunk\tools\web_ble\static`（`index.html` / `app.js` / `scene.js` / `scope.js`）。它是一套 Web Bluetooth 上位机，**值得参考的是交互结构，不是通信协议**。

### 5.1 可以直接借鉴的设计

| 做法 | 在 TwinKit 里怎么用 |
| --- | --- |
| 一个页面四个视图（自检 / 整定 / 实时控制 / 维护）共用一条连接，分类写在 `location.hash` | Viewer 的“观察 / 本机控制 / 诊断”可以按任务分视图，切换不应断开 SSE |
| 目标值与遥测值并列显示（`目标角` / `测量角`） | 本地滑块显示“设定值”，HUD 显示“现场值”，两者不同色、不同标签 |
| 目标值的单位和量程跟随当前运动模式 | 关节滑块的单位、上下限从 `constraints[].limits` 推导，不写死 `0–90` |
| 固化参数与会话状态分开：增益/上限只在整定页，使能/模式/急停只在实时控制页 | Studio 管设计参数（行程、轴、动作），Viewer 管当前预览和观察；两边不共享第二套滑块 |
| 按钮的可用状态来自遥测里的真实设备状态，不来自本地乐观猜测 | Viewer 的 `live / idle / stale` 决定“Follow live”的含义，本地接管时明确标注来源 |
| 编排动作 = 命令 + 等待秒数；停止只停在两步之间，已发出的命令不撤回 | 动作编排要显式表达“等物理动作完成”；不能假设上一步结束就能发下一步 |
| 命令写后轮询控制特征拿回执（`err: ...` 写明原因），日志区分发送/设备/错误 | 未来接业务后端时，`control.request` 需要 nonce、回执和拒绝原因，而不是 void |
| 示波器直接消费遥测帧、不额外轮询；断连时曲线断开而不是连直线 | 不要为了动画再开一条查询通道；断流时保留最后一帧并标注 stale |

### 5.2 不能照搬的部分

- Web Bluetooth 直连设备、GATT 特征订阅、OTA 分包属于 BLE 设备控制台，**TwinKit 的 Viewer 是浏览器只读客户端**，不应直接连 PLC 或网关。
- SimpleFOC Commander 文本命令（`ME1` / `MC2` / `M89.5`）是设备私有协议；TwinKit 的控制意图是结构化 `ControlRequestPayload`，必须经过业务后端授权。
- 参考实现的“空闲时自动演示旋转”容易与真实遥测混淆；TwinKit 宁可显示 `idle`，自动播放也必须由操作者显式按下。

### 5.3 当前联动能力进度

| 环节 | 状态 | 说明 |
| --- | --- | --- |
| 协议 `motion` clip | 已实现 | 校验时间、重复时刻、ease、节点引用 |
| 协议 `control.request` | 已定义 | 带 `nonce`，等待宿主接业务后端 |
| 关节数学与采样 | 已实现 | 纯函数、确定性、支持 clamp |
| Studio 编排与预览 | 已实现 | 时间轴、关键帧、多 track、发布预检 |
| 发布文档携带 clip | 已实现 | 空序列不再写入文档 |
| Twin 遥测 → 模型姿态 | 已实现 | `POST /telemetry` + SSE，按 signal 绑定 |
| Twin 解释/广播 clip 播放 | 未实现 | 目前 clip 是数据；回放发生在 Viewer 本机 |
| Viewer 本机滑块与动作回放 | 已实现 | 数据来自定义，不访问设备 |
| `ControlRequestPayload` 到业务后端 | 已打通（模拟后端） | Twin 的 `/control` 转发，浏览器无密钥；真实设备需替换业务后端 |
| 控制回执 / 拒绝原因 / nonce 幂等 | 已实现（模拟后端） | 回执含 accept/reject 与原因；生产环境仍需业务侧持久化 |
| 急停与会话状态机 | 未实现 | 涉及设备安全，必须由业务系统定义 |

如果目标是“在浏览器里下发真实控制”，下一步应该先定义**业务后端**的 `/control` 接口：接收 `control.request`，校验 nonce 与权限，返回明确回执；TwinRuntime 只负责把意图交给它。Viewer 的滑块可以显示“已发送 / 已拒绝 / 设备未响应”，但不应直接打开设备通道。

## 6. 常见疑问

**点了 Animate 还是看到空序列警告？**
现在创建序列时会写入 `0.00 s` 的当前姿态。只有把最后一个关键帧删掉后才会再次出现 `empty-motion`，且这段不会进入发布文档。

**为什么 Viewer 里拖滑块，现场没有动？**
拖滑块只是本机预览。要点关节行的 **Send** 才发出控制意图；并且只有 Twin 配置了业务后端时 Send 才会出现。仓库的模拟后端可以演示整条闭环，但它不连接真实设备。

**为什么播放动作时遥测不再移动模型？**
本机接管与现场遥测是两个真源。面板显示 `Local preview` 时遥测只更新计数；点 **Return to live telemetry** 交还控制权。

**一个关节在 Studio 能动，发布后不动？**
检查三件事：约束类型不是 `fixed`；track 指向的节点仍存在；值没有越出行程。预检会对后两种情况给出警告。

## 7. 相关文件

| 文件 | 职责 |
| --- | --- |
| `packages/protocol/src/index.ts` | `AssemblyDefinition.motion`、`ControlRequestPayload` |
| `packages/core/src/motion.ts` | clip 采样、相位、缓动 |
| `packages/core/src/pose.ts` | 关节姿态数学 |
| `packages/authoring/src/motion-edit.ts` | 关键帧编辑规则 |
| `packages/authoring/src/publish.ts` | 预检警告 |
| `apps/studio/src/views/assembly-workspace.ts` | 时间轴、关键帧 UI、发布入口 |
| `packages/runtime/src/index.ts` | 遥测应用、`requestControl` 出口 |
| `apps/twin/src/server.ts` | 场景持有、`/telemetry`、SSE |
| `apps/viewer/src/controls.ts` | Viewer 本机关节预览与动作回放 |
| `docs/guide/telemetry.md` | 遥测协议的完整说明 |
