# TwinKit

**在浏览器中组装、绑定并控制工业资产。由 WebGPU 驱动。**

> 当前处于 **Phase 0**：已落地架构、数据契约、Monorepo 骨架与参考装配示例。渲染引擎、Studio 界面和 GIS 融合尚未实现，不可用于生产控制链路。

TwinKit 是一套 Apache-2.0 开源工业数字孪生套件。它把 CAD 衍生的资产变成可语义化组装、可被实时信号驱动的三维场景，并通过同一份版本化定义文件打通宏观 GIS 视图与微观设备视图。

[架构说明（英文）](./ARCHITECTURE.md) · [装配示例](./examples/valve-assembly/Assembly_Definition.json)

## 解决的问题

- CAD 模型沉重、封闭，难以跨项目复用。
- 多数孪生系统只是只读大屏，模型组装和信号绑定必须改代码。
- GIS 视图与设备级视图割裂，缺少统一身份与镜头连续性。

TwinKit 将**设计态**与**运行态**彻底隔离：Studio 产出轻量的 `Assembly_Definition.json`，Runtime 读取该定义、引用资产并消费实时遥测。发布环节不生成新的二进制模型。

## 业务闭环

1. **资产管线**：解析 STEP，提取装配树与连接锚点，三角化后用 Draco/KTX2 压缩。
2. **组装操作间**：浏览器内拖拽零件、锚点磁吸，配置关节约束与信号绑定。
3. **发布管线**：仅生成并版本化装配定义，二进制资产只被引用。
4. **运行态**：加载定义与资产，用遥测驱动关节；用户操作经后端鉴权后下发。

## 仓库结构

```text
twinkit/
├── packages/
│   ├── core/          # 渲染引擎：场景图、约束、动画（luma.gl / WebGPU）
│   ├── runtime/       # 生产运行态：CesiumJS 与微观场景切换
│   └── protocol/      # 共享类型、JSON Schema、WebSocket 载荷契约
├── apps/studio/       # 可视化组装操作间（规划中）
├── examples/          # 参考装配示例
├── docs/              # VitePress 文档站
├── docker-compose.yml # 本地 PostgreSQL + Redis
└── README.md
```

## 核心契约

`Assembly_Definition.json` 是 Studio 与 Runtime 之间的唯一契约。节点引用已有资产、声明位姿，并可携带绑定到信号路径的约束。完整字段与校验规则见 [JSON Schema](./packages/protocol/schemas/assembly-definition.schema.json) 与 [示例](./examples/valve-assembly/Assembly_Definition.json)。

## 安全红线

1. 浏览器**禁止**直连 PLC。所有控制指令必须经业务后端校验 Token、权限和业务状态，再经 OPC UA 等工业网关下发。
2. 前端对连续拖拽节流，后端对指令做幂等过滤，避免乱序报文。
3. 开源仓库只提供通用测试模型；企业真实 CAD 资产放入私有对象存储并使用签名访问。

## 路线图

- **P0 核心闭环**：STEP → glTF 轻量化；luma.gl 场景树与旋转动画；WebSocket 模拟数据驱动阀门。
- **P1 平台落地**：Studio 锚点吸附与资产库；PostgreSQL 装配版本管理；生产运行态。
- **P2 GIS 与计算增强**：CesiumJS 宏微观穿透；WebGPU Compute Shader 处理压力云图与流场渲染。

## 协议

[Apache License 2.0](./LICENSE)。
