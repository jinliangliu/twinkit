# TwinKit

**在浏览器中组装、绑定并控制工业资产。由 WebGPU 驱动。**

> 当前处于 **Phase 1 alpha**：P0 闭环已打通，并已由 Studio 接管创作侧——STEP 可转出 Draco GLB 与受校验的资产清单，Studio 把这些零件组装成带版本的 `Assembly_Definition.json`，示例用 luma.gl 渲染，关节既能由 `JointController` 驱动，也能跟随 WebSocket 实时遥测（含断线重连与陈旧检测）。装配可发布进版本库、由运行态服务加载、在只读查看端查看（装配树、点选、隔离、聚焦、剖切、爆炸）；零件可点选、按清单锚点吸附（锚点默认由包围盒派生，导出可提供真实配合面），也可在锚点之间测距。两个前端在浏览器支持时走 WebGPU，否则回退 WebGL2；只读查看端已能把带站点配置的 twin 放到离线 CesiumJS 地球上并把相机交回装配视图。不可用于生产控制链路。

TwinKit 是一套 Apache-2.0 开源工业数字孪生套件。它把 CAD 衍生的资产变成可语义化组装、可被实时信号驱动的三维场景，并通过同一份版本化定义文件打通宏观 GIS 视图与微观设备视图。

[在线介绍页](https://jinliangliu.github.io/twinkit/) · [在线文档](https://jinliangliu.github.io/twinkit/docs/) · [架构说明（英文）](./ARCHITECTURE.md) · [Studio](./apps/studio/README.md) · [实时遥测](./docs/guide/telemetry.md) · [部署](./docs/guide/deployment.md) · [装配示例](./examples/valve-assembly/Assembly_Definition.json) · [教训](./LESSONS.md)

## 解决的问题

- CAD 模型沉重、封闭，难以跨项目复用。
- 多数孪生系统只是只读大屏，模型组装和信号绑定必须改代码。
- GIS 视图与设备级视图割裂，缺少统一身份与镜头连续性。

TwinKit 将**设计态**与**运行态**彻底隔离：Studio 产出轻量的 `Assembly_Definition.json`，Runtime 读取该定义、引用资产并消费实时遥测。发布环节不生成新的二进制模型。

## 业务闭环

1. **资产管线**：解析 STEP，提取装配树与连接锚点，三角化后用 Draco/KTX2 压缩。配合面（socket）可在清单中手工或由导出侧写入，自动抽取需要 CAD 内核。
2. **组装操作间**：浏览器内摆放零件、配置关节约束与信号绑定。摆放可数值输入，也可在水平面上直接拖拽；吸附到 socket 对时还会把插头轴对齐到插座轴。
3. **发布管线**：仅生成并版本化装配定义，二进制资产只被引用。
4. **运行态**：加载定义与资产，用遥测驱动关节；用户操作经后端鉴权后下发。

## 仓库结构

```text
twinkit/
├── packages/
│   ├── core/          # 渲染引擎：场景图、约束、动画（luma.gl / WebGPU）
│   ├── runtime/       # 定义加载、数据绑定、遥测链路
│   ├── registry/      # 版本库：内存 + PostgreSQL 两种存储、HTTP API
│   ├── authoring/     # 设计态模型：草稿节点、资产目录、撤销历史、发布预检
│   ├── mcp/           # 面向智能体的 Model Context Protocol 服务
│   └── protocol/      # 共享类型、JSON Schema、WebSocket 载荷契约
├── apps/
│   ├── studio/        # 可视化组装操作间（Vite + luma.gl）
│   ├── registry/      # 版本库服务（发布 / 激活 / 回滚）
│   ├── twin/          # 运行态服务：提供版本、接收遥测、推送状态
│   └── viewer/        # 只读查看端：装配树、隔离/聚焦、跟随 SSE 位姿
├── scripts/           # STEP 转换管线、模拟遥测网关
├── examples/          # 参考装配示例
├── docs/              # VitePress 文档站
├── deploy/            # 参考部署：systemd 单元、nginx 配置、install.sh
├── docker-compose.yml # 版本库用的本地开发 PostgreSQL
└── README.md
```

## 核心契约

`Assembly_Definition.json` 是 Studio 与 Runtime 之间的唯一契约。节点引用已有资产、声明位姿，并可携带绑定到信号路径的约束。完整字段与校验规则见 [JSON Schema](./packages/protocol/schemas/assembly-definition.schema.json) 与 [示例](./examples/valve-assembly/Assembly_Definition.json)。

每个 GLB 伴随一份 `asset.manifest.json`（[Schema](./packages/protocol/schemas/asset-manifest.schema.json)）：记录源文件哈希、单位（米）、三角形数、STEP 装配树（稳定 ID + 原始名称）和实测包围盒。装配节点通过 `assetId` 引用资产，再用 `assetNodeId` 指定资产内部的具体节点；`TwinRuntime` 在加载 GLB 之前完成全部绑定解析，零件在 CAD 中被改名会直接报错，而不是渲染出一个空场景。

## 快速开始

需要 Node >= 22.18。仓库通过 `packageManager` 固定 pnpm 9.15；先启用一次 shim，
让带版本的 `pnpm` 进入 `PATH`（也可使用 `corepack pnpm`，但根脚本内部调用的是 `pnpm`）：

```bash
corepack enable
```

```bash
pnpm install
pnpm build
pnpm test    # 契约、资产解析、关节数学、GLB 包围盒与 runtime

# 1. STEP 转 Web 资产（Draco GLB + 清单）
pnpm convert -- -i path/to/valve.stp -o assets/valve --asset-id lib_valve_v1

# 2. 组装一台设备
pnpm studio                       # http://127.0.0.1:5180

# 3. 跑浏览器冒烟测试
pnpm --filter @twinkit/example-joint-animation dev

# 4. 以 MCP 方式把工作区暴露给智能体（stdio）
pnpm mcp

# 5. 发布模拟遥测，让示例跟随实时数据
pnpm gateway                       # ws://127.0.0.1:8787，10 Hz
pnpm --filter @twinkit/example-joint-animation dev
# http://127.0.0.1:5173/?ws=ws://127.0.0.1:8787
```

真实 AP214 零件实测：`sg1-c5-214.stp` 23,354 B → `model.glb` 4,128 B（1,952 三角形，体积 −82.3%），装配树完整保留。详见 [资产管线](./docs/guide/asset-pipeline.md)。

无头 Chromium 实测（生产构建）：真实 WebSocket 数据流在 1.6 秒内把手轮从 16.1° 转到 85.7°（29/29 帧全部应用，0 次拒绝）；杀掉网关后链路切到 `retrying`，重启后自动重连并继续跟随至 41.1°。详见 [实时遥测](./docs/guide/telemetry.md)。

## Studio

`apps/studio` 是产出上面这份契约的编辑器：资产库、由草稿驱动且可点选的三维视口、约束与绑定检查器，以及一个跑运行时同款校验的发布面板。

```bash
pnpm studio        # http://127.0.0.1:5180
```

三条规则让它不只是"能点"，而是可信：

- **草稿是唯一事实来源。** 每个草稿节点配一个包裹组，资产自带的变换被提升到该组上，因此在树里换父节点只会改变树，不会让零件在场景里乱飞。
- **树操作保持世界位姿。** 换父与删除都按设计态旋转重写局部变换（`局部 = 父⁻¹ ∘ 世界`），旋转父节点下的子节点仍落在原处。
- **发布是一道闸门。** 预检跑 `validateAssemblyDefinition` 与 `resolveAssets`：失败会拦住，仅编辑器能发现的问题（关节没绑信号、同一零件被引用两次）只警告。预览角度永不进入文档；导出的文档也能再导入回来继续编辑。

每一次编辑都可撤销（`Ctrl+Z` / `Ctrl+Shift+Z`），一个标签页里也能同时装多个装配：每个文档有自己的撤销栈与未保存标记，撤销永远作用在眼前这一份上。视口里可以直接点选零件，并按锚点吸附：管线从每个零件自身的包围盒派生七个锚点并标 `≈`，真正知道配合面的导出可以用 `--anchors` 覆盖。历史是 `@twinkit/authoring` 里的快照栈而不是命令日志，因此不可能和模型对不上；它不跨会话保存，跨会话保存的是文档本身。

资产库是数据：`pnpm asset part.stp` 把 STEP 转成 `assets/<name>/` 下的产物，`scripts/build-studio-library.js` 再把每个已转换的清单装进 `apps/studio/public/library/` 并生成 `catalog.json`——新增零件是一条命令，不是改代码。Studio 只读这些文件并下载一份 JSON；若配置了注册表，它还会把文档 POST 过去。没有遥测 socket，也没有控制通道。详见 [apps/studio](./apps/studio/README.md) 与 [指南](./docs/guide/studio.md)。

## 部署

两个服务把"发布出来的文档"变成"跑得起来的东西"：

```bash
pnpm build
pnpm registry -- --port 8790 --store memory        # 或：DATABASE_URL=… pnpm registry -- --migrate
pnpm twin -- --port 8791 --registry http://127.0.0.1:8790 \
  --library apps/studio/public/library/catalog.json
pnpm viewer        # http://127.0.0.1:5182
```

Studio 的 **Registry** 面板把当前文档发布过去、列出它的版本、也能把旧版本重新激活。让它安全的规则只有三条：

- **版本不可变。** 重复发布 `assemblyId@version` 返回 `409`；要改就升版本号。
- **发布不等于生效。** 一个装配的第一个版本自动生效，之后的版本默认待命，只有显式激活才切换——半成品不会变成现场正在跑的东西。
- **回滚只是移动指针。** `assemblies.active_version` 改一行，不重建、不重发。

运行态服务加载生效版本，接收遥测（`POST /telemetry`）、给出推导后的位姿（`GET /state`），并通过 SSE（`GET /events`）推送；`POST /reload` 跟随新的激活，且是原子的——校验失败的文档不会动到正在跑的那份。它不渲染，也没有控制通道：遥测进，位姿出。加上 `--library` 后它还会把清单与 GLB 一起发出来，`pnpm viewer` 就能只连它一个源，看到现场正在跑的东西。详见 [部署指南](./docs/guide/deployment.md)。

无头 Edge 实测（生产构建）：预置的参考装配可渲染，2 个关节与 2 条绑定在往返中保持；导出得到 4 节点文档并再次通过校验，重新导入后得到同一棵树；把手轮从阀杆换父到阀体后世界坐标仍为 `0.000, 0.900, 0.000`；预览滑块把零件转到 45° 再回到单位旋转；把关节改成移动副后，零件按米沿轴平移而不再旋转。

## 智能体接入（MCP）

`@twinkit/mcp` 让任意支持 MCP 的智能体直接操作同一套确定性能力：**服务端负责计算，模型负责决策，人负责批准**。

```json
{
  "mcpServers": {
    "twinkit": {
      "command": "node",
      "args": ["packages/mcp/dist/cli.js", "--workspace", "."]
    }
  }
}
```

提供 12 个工具（工作区摘要、资产列表、资产检视、定义校验、打开装配、读关节、写关节、遥测模拟、视图意图草案、控制草案、四元数计算、STEP 转换）、6 个资源（工作区摘要、安全模型、两份 Schema、装配与资产原文）和 2 个提示词（按真实资产清单撰写定义、按未解析绑定诊断装配）。

关键设计：

- **错误可定位**：校验返回带 JSON 路径的问题（`nodes[1].transform.rotation`），而不是布尔值或空场景。
- **姿态幂等**：`twinkit_set_joint` 从设计态旋转推导姿态，重复调用不会累积旋转。
- **绝不执行控制**：包内没有任何 PLC / OPC UA / 网关客户端；`twinkit_draft_control_request` 只产出 `transmitted: false` 的载荷，交由后端或人工批准。安全姿态同时以 `twinkit://safety` 资源对外声明。
- **文件沙箱**：读写限定在工作区根目录内，`..` 与指向外部的符号链接都会被拒绝；HTTP 模式强制 Bearer Token。

详见 [packages/mcp/README.md](./packages/mcp/README.md) 与 [接入指南](./docs/guide/mcp.md)。

## 安全红线

1. 浏览器**禁止**直连 PLC。所有控制指令必须经业务后端校验 Token、权限和业务状态，再经 OPC UA 等工业网关下发。
2. 前端对连续拖拽节流，后端对指令做幂等过滤，避免乱序报文。
3. 开源仓库只提供通用测试模型；企业真实 CAD 资产放入私有对象存储并使用签名访问。

## 路线图

- **P0 核心闭环（已完成）**：STEP → glTF 轻量化；资产清单与绑定解析；luma.gl 场景树与旋转动画；受保护的控制回调。
- **P1 智能体接入（已完成）**：MCP 服务暴露校验、绑定解析、关节与遥测模拟、控制草案。
- **P1 数据驱动（已完成）**：WebSocket 遥测驱动阀门，含帧校验、乱序丢弃、断线重连与陈旧判定。
- **P1 Studio alpha（已完成）**：资产库、草稿驱动视口、约束与绑定检查器、发布预检、定义导入导出，旋转与平移关节均可预览，撤销/重做与多文档。
- **P1 版本管理与运行态（已完成）**：`@twinkit/registry` 的版本库（内存 / PostgreSQL 两种存储）、`apps/twin` 的运行态服务、Studio 内发布与激活，以及只读的 `apps/viewer`。
- **P1 选择与摆放（已完成）**：视口点选，以及基于清单锚点的吸附（锚点可由包围盒派生，也可用 `--anchors` 提供）。从 STEP 抽取真实配合面仍需要 CAD 内核。
- **P2 GIS 与计算增强**：压力云图与流场已完成；CesiumJS 宏微观交接已落在只读 Viewer（默认离线示意图地球，可选天地图底图，按场景半径阈值双向切换），3D Tiles 与倾斜摄影仍不在范围内。

## 协议

[Apache License 2.0](./LICENSE)。
