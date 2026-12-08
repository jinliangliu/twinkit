# Viewer 双视口（总装 + 分装）开发计划

状态：**P0 已实现；P1「主视口 + N 个自由排版固定视角」已落地，功能回归通过，性能与真实 WebGPU 验收仍未关闭（2026-12-07，见 §15）。P2/P3 尚未实施，不能视为全计划完成。** 原始需求逐字保留在文末附录，P0 实施记录见 §13。

阅读顺序建议：先看 §0 与 §14.2（两版需求稿里不成立的前提），再看 §2（先定可见行为与验收数字），§4–§7 是 P0 实现，**§14 是当前要做的事**，§10 是这套栈上真正会咬人的地方。

## 0. 需求稿里需要先纠正的六个前提

| 原稿说法 | 仓库实情 | 计划怎么处理 |
| --- | --- | --- |
| "基于 luma.gl 的 **WebGL** 渲染管线"，用 `gl.viewport` / `gl.scissor` | 双后端：WebGPU 优先，WebGL2 回退（`packages/viewport/src/device.ts`，`?backend=webgl` 强制回退） | 不能直调 `gl.*`：WebGPU 后端上根本没有 `gl`。luma 9.4 的入口是 `renderPass.setParameters({ viewport, scissorRect })`（`@luma.gl/core/dist/adapter/resources/render-pass.d.ts`）。 |
| "启用 `SCISSOR_TEST` 防止相互覆盖" | luma WebGL 后端**只在提供 `scissorRect` 时**执行 `gl.enable(SCISSOR_TEST)`，且**没有关闭开关**（`@luma.gl/webgl/dist/dist.dev.js:5676`） | 两个 pass 都必须显式给 rect。第二个 pass 省略 rect 时会继承上一 pass 的裁剪矩形，画面被静默切掉一块——这正是 §10 第一条坑。 |
| "把 `isCoreComponent: true` 的核心器件高亮" | 契约里没有这个字段。`packages/protocol/schemas/assembly-definition.schema.json` 是 `additionalProperties: false` 的封闭 schema | 不能"读一个不存在的字段"。核心器件要么由运行时选区表达（§3 方案 A），要么新增 `viewGroups`（方案 B，P2）。 |
| "副视口把不相干零件 `visible = false`，跳过渲染" | `Stage` 的隐藏是**全局**状态：`suppressedTree` + `isHidden()` 被两个视口共用（`stage.ts:1535`） | 复用会让主视口一起消失。必须改成 per-view 过滤集（§7），并且过滤判断要放在 normalMatrix 计算**之前**。 |
| "切换副相机" | 渲染循环是单相机 + 单 pass：`cameraMatrices(width, height, true)` 一次，`device.beginRenderPass(...)` 一次（`stage.ts:1915-1974`） | 没有"当前相机"可切。正确做法是每个 pass 把自己的 `viewProjection` 传进去（§5），否则 outline、拾取、标注会读到错的相机。 |
| "扩展 MCP 工具 `set_sub_view_component`，AI 直接改副视口" | `SAFETY_POSTURE.networkAccess: 'none'`（`packages/mcp/src/safety.ts`），MCP server 不连网络，也没有到浏览器的通道 | 工具无法改变浏览器状态。改成"产出视图意图 payload，由人类/后端投递"（§8），与 `twinkit_draft_control_request` 同一哲学。 |

一句话：原稿的 WebGL 想象是 three.js 式的；这套栈是 luma 9.4 的设备抽象，`gl` 只存在于 WebGL2 回退路径里，代码必须两种后端都能跑。

## 1. 目标与非目标

**目标**：同一个 canvas 内两块视口，主视口显示总装、副视口显示当前选中节点的子树；两套相机、两套取景，互不干扰；副视口有独立输入路由与独立空/异常态。

**非目标**（明确写出，防止评审时被追加）：

- 不做"两个文档并排对比"（跨 assemblyId）。副视口只渲染当前文档的子树，不加载第二份定义。
- 不引入第二个 `Device`、第二个 canvas。luma 9 一个 canvas 对应一个 device；两 canvas 会重复上传纹理与几何，`instantiate()` 的 buffer 共享也就白做了。
- 不在副视口里做编辑（拖动、pivot、Move 模式）。副视口是只读检视；编辑仍然只在主视口。
- 不做 Cesium 宏观层的双视口（`macro.ts` 的手交接地带不动）。
- 不做"画中画视频流"或离屏渲染到纹理再贴图——同一帧两个 pass 更省，也避免第二份深度缓冲。

## 2. 先定可见行为（否则无法验收）

| 项 | 约定 |
| --- | --- |
| 位置与大小 | 默认右下角浮窗，宽 320 device-independent px，高按 4:3；可拖左边框改宽 240–560；可在四角间切换；可关闭 |
| 内容 | 当前 `Stage.selection` 的子树；无选中时为空态 |
| 相机 | 独立 `OrbitCamera` 实例。副视口内拖拽 = 只转副相机，滚轮 = 只缩副相机；主相机的 yaw/pitch/distance 一个字段都不许变（可断言） |
| 取景 | 目标变化时按子树并集盒自动取景（`hierarchyBox` + `thumbnailOrbit`），带 320ms 缓动，尊重 `prefers-reduced-motion` |
| 联动 | 主视口点选任意节点 → 副视口自动切到该子树（这是原稿第 5 条"点击核心器件"的落地方式：目标就是所选件，不需要 `isCoreComponent`） |
| 空态 | `No sub-assembly selected · click a part in the main view`，副视口保留边框与标题栏，不是黑块 |
| 异常态 | 选中的节点几何缺失、包围盒退化（`!Number.isFinite`）、或整棵子树不可见 → 标题下给一行原因，仍保留副视口，不自动关闭 |
| 极限态 | 节点名超长：标题 `text-overflow: ellipsis` + `title` 全名；子树 500+ 节点：状态栏显示 `rendering N of M parts` |
| 无障碍 | 副视口容器 `role="region" aria-label="Sub-assembly view of <id>"`；关闭/最大化是真按钮，可 Tab 到；焦点进入副视口时不抢主视口快捷键 |

验收数字（写进测试，不写"性能更好"）：

- 副视口渲染的非子树模型 `draw()` 调用次数 **= 0**（用计数桩断言）。
- 1440×900、526 节点合成场景下，双 pass 帧时间相对单 pass 增量 **≤ 2.0 ms**（目标值；首轮实测后把真实中位数回填到这里和 CI 阈值，不要留一个没人测过的数字）。
- 主相机状态在副视口操作前后 `deepEqual`。
- 副视口区域内取回像素**不是**底色（证明真的画了东西），主视口同一时刻像素不变。

## 3. 契约决策：谁定义"核心器件"

三个方案，推荐 A：

**A（推荐，P0 就做）不扩 `Assembly_Definition.json`。** 副视口目标 = 运行时选区；"核心器件"是检视者的意图，不是装配的工程属性。理由：schema 封闭（改一处要动 schema/types/validate/docs 四处 + golden 兼容）；Twin 与 Registry 完全不需要这个语义；先加字段再删字段的成本远高于先不加。

**B（P2，有真实诉求再上）`viewGroups`。** 只被 Viewer 读，Twin/Runtime 忽略：

```jsonc
// assembly-definition.schema.json 追加，不是现在
"viewGroups": {
  "type": "array",
  "items": {
    "type": "object",
    "additionalProperties": false,
    "required": ["id", "nodeIds"],
    "properties": {
      "id": { "type": "string" },
      "name": { "type": "string" },
      "nodeIds": { "type": "array", "items": { "type": "string" }, "minItems": 1 }
    }
  }
}
```

校验规则三条：`nodeIds` 必须全部存在；组内节点必须在同一装配根下（否则取景盒跨两个总装）；组之间允许重叠但不允许重复声明同一 id。旧文档无此字段 = 没有分组，行为不变。

**C（不推荐）节点上 `role: "core"`。** 把 BOM 重要度、可靠性等级塞进几何契约，等于把客户业务字段焊死进协议；且一个节点只能属于一个类别，扩展性差。

配套：无论 A/B，"核心器件高亮"在 P0 只做**单件描边**（复用现有 `SelectionOutline`）；多件同时高亮需要第二套 shell 通道（`HighlightSet`，复用同一 attributes、独立 pipeline），放到 P2——现在 `SelectionOutline` 的 `prepare()` 只接受一个 `nodeId`（`outline.ts:57`），硬塞多件会破坏它的原子替换语义。

## 4. 模块划分

```mermaid
flowchart TB
  subgraph app["apps/viewer"]
    UI["subview-shell.ts<br/>外框 / 标题 / 拖宽 / 空态"]
    MAIN["main.ts<br/>选择联动 / 快捷键"]
  end
  subgraph vp["packages/viewport"]
    SPLIT["viewport-split.ts<br/>纯函数：CSS 矩形 → device px + GL 翻转"]
    SUB["subview.ts<br/>子树过滤集 + 取景"]
    STAGE["stage.ts<br/>drawView(pass, view)"]
    CAM["camera.ts<br/>OrbitCamera ×2（已 DOM-free）"]
    OUT["outline.ts<br/>每个 pass 各自的 viewport uniform"]
  end
  UI --> SPLIT
  MAIN --> STAGE
  STAGE --> SUB
  STAGE --> CAM
  STAGE --> OUT
  SPLIT --> STAGE
```

新增文件：

- `packages/viewport/src/viewport-split.ts` — DOM-free。`splitLayout({ width, height, dpr, side, widthPx, inset, gap })` 返回 `{ main: Rect, sub: Rect }`，单位为 **device px**；`toGLRect(rect, canvasHeight)` 做 y 翻转。可在 Node 里直接测，不需要 GPU。
- `packages/viewport/src/subview.ts` — `subtreeIds(targetId, poses)`（读 `PoseCache.children`）、`frameSubtree(box, aspect)`（复用 `thumbnailOrbit`，因为副视口是窄矩形，按球取景会把零件缩成一小块）。
- `apps/viewer/src/subview-shell.ts` — 外框 DOM、拖宽、最大化、关闭、空/异常文案；只做表现，不碰 GPU。

改造文件：

- `packages/viewport/src/stage.ts` — 把 `render()` 拆成"准备一帧共享输入"+"每个 view 画一遍"；`cameraMatrices()` 加 `orbit` 参数；`isHidden()` 加 `filter` 参数；新增 `setSubView(patch)` / `subView` getter。
- `apps/viewer/src/main.ts` — 工具栏按钮 + `?sub=1` 初始开关 + 选择联动 + 快捷键 `V`。
- `apps/viewer/src/styles.css` — 浮窗外框、标题栏、grab 手柄；只加 `subview-*` 前缀，不改既有类。
- `packages/viewport/src/index.ts` — 导出新模块与类型。

## 5. 渲染循环（真实 API）

现循环（`stage.ts:1915`）是：算一次 `viewProjection` → 遍历场景塞 uniform → 开一个 pass → 地面 + 全部模型 + 描边 + 剖切面 → `end()`。改成：

```ts
// 一帧一次：相机 step、尺寸、DPR、共享的过滤集
const canvas = canvasContext.canvas as HTMLCanvasElement;
const dpr = canvas.width / Math.max(1, canvas.clientWidth);
const { main, sub } = splitLayout({
  width: canvas.width, height: canvas.height, dpr,
  side: this.subView.side, widthPx: this.subView.widthPx,
});

// 顺序固定：先主后副。副视口要清一次全画布深度，
// 之后任何回主视口的绘制都会丢深度测试 —— 见 §10 第 4 条。
const framebuffer = canvasContext.getCurrentFramebuffer({ depthStencilFormat: 'depth24plus' });
const views: readonly ViewPass[] = this.subView.enabled
  ? [{ rect: main, orbit: this.camera, filter: undefined },
     { rect: sub,  orbit: this.subCamera, filter: this.subView.ids }]
  : [{ rect: { x: 0, y: 0, width: canvas.width, height: canvas.height },
       orbit: this.camera, filter: undefined }];

for (const [index, view] of views.entries()) {
  const pass = device.beginRenderPass({
    framebuffer,
    // 主视口清底色；副视口必须保留像素，否则整块画布被抹成底色
    clearColor: index === 0 ? [...STAGE_CLEAR_COLOR] : false,
    // 深度每次都要清：副视口需要自己的深度域
    clearDepth: 1,
  });
  // viewport/scissor 用 device px；GL 的 y 原点在左下
  const gl = toGLRect(view.rect, canvas.height);
  pass.setParameters({ viewport: [gl.x, gl.y, gl.width, gl.height],
                       scissorRect: [gl.x, gl.y, gl.width, gl.height] });
  this.drawView(pass, view, canvas.width, canvas.height);
  pass.end();
}
```

`drawView()` 就是现在 `render()` 里从 `cameraMatrices` 到 `renderPass.end()` 那一段，参数化成 `(pass, view)`：

- `cameraMatrices(view.rect.width, view.rect.height, view.orbit, true)`（剖切仍在主视口；副视口 P0 不剖切）。
- 遍历模型时先判 `if (view.filter && !view.filter.has(ownerOf(node))) return;`，**再**算 normalMatrix。顺序反了就等于给不可见零件白算逆矩阵。
- `outline.update(viewProjection, world, center, view.rect.width, view.rect.height, dpr)`——像素厚度是按 viewport 算的，传错尺寸副视口里描边会细成 1px。
- 地面网格只画主视口（副视口的参照物是零件自身，画地面只会抢注意力）；剖切面同理。

## 6. 相机与输入路由

`OrbitCamera` 本来就 DOM-free、可多实例（`camera.ts:233`），直接 `new OrbitCamera()` 给副视口，初始 `distance` 用 `thumbnailOrbit` 按子树盒算。

输入是这次改造真正的工作量：`attachInput()` 把 pointerdown/wheel 绑在 `this.element` 上，事件坐标按整个画布归一化（`stage.ts:1610-1628`）。改法：

1. 命中判定：`pointerdown` 时先 `sub.contains(offsetX, offsetY)`；在副视口内则把坐标平移到 `(clientX - sub.left, clientY - sub.top)`，交给副相机的 orbit/pan/zoom，并 `stopPropagation` 防止主视口也响应。
2. `pick()` 增加 `view` 参数：副视口拾取用 `subCamera` 的 `viewProjection` + 局部 NDC，返回的 id 仍然是全局 `nodeId`（同一棵树），所以"点副视口里的零件"与主视口选中是同一个语义。
3. 主视口独有手势（pivot 拖动、Move 放置、pivot 拾取）在副视口内一律不触发；P0 副视口只允许 orbit / pan / 双击取景。
4. 滚轮在副视口内必须 `preventDefault`，否则页面会跟着滚；`passive: false` 已有先例（`stage.ts:1911`）。
5. 每帧 `camera.step()` 对两套相机都要调，且只用一次 `performance.now()`（两套相机各自取时间会在缓动里差几毫秒，看起来像副视口"抖"）。

## 7. 过滤、取景与描边

- 过滤集来自 `PoseCache.children()` 的递归（已有），一次选中算一次，缓存到 `subView.ids`，位姿变化不重算——父子关系不变，集合就不变。
- 取景盒用 `hierarchyBox(targetId)`（子树并集盒，`pose-cache.ts:137`），不用 `worldBox`（后者只量自身几何，对模块根是空的）。
- **副视口相机不共享主相机的 `target`**：主视口 target 可能是整机中心，副视口要的是子树中心。两者不同步是特性，不是 bug——写进测试。
- 选中描边：主视口描边全场景语义（可能被遮挡，`depthCompare:'less'` 生效）；副视口里整个子树都在画面，描边反而多余 → P0 副视口**不画** outline，只在外框标题上标明 id。省一次 shell 遍历。
- 副视口的 `hasOutline` 判据与主视口解耦，否则 `renderSelectionBox()` 的 fallback（屏幕空间角括号）会在副视口区域画到主视口坐标系上。

## 8. MCP：`set_sub_view_component` 为什么不能直接实现

`SAFETY_POSTURE` 明确写着 `networkAccess: 'none'`，且没有反向通道（MCP 是 stdio/HTTP server，浏览器不会连它）。所以工具**不可能**"允许 AI 直接改变副视口中展示的器件"。三条路：

**A（推荐，P1）**

1. 新增只读工具 `twinkit_draft_view_intent`，输入 `{ componentId }`，用工作区定义校验该 id 存在，返回：

```jsonc
{ "kind": "view.focus", "nodeId": "valve_a", "issuedAt": "2026-12-07T04:00:00Z",
  "nonce": "9f1c…", "note": "Presentation intent. Not a control command." }
```

2. twin 新增 `POST /present`（写权限，独立 token，与 `/reload` 同一套 `authorizeWrite`），只做一件事：把这个意图放进 SSE 广播队列。
3. viewer 在 `/events` 里收到 `type: "view"` 时调 `select(nodeId)` + 副视口取景。

**B（P2）** 允许 MCP 直连本机 twin（`127.0.0.1`），代价是把 `networkAccess` 改成 `loopback-only`，并同步改 `README`、`docs/public/llms.txt`、`mcp.md` 的安全段。收益是省一次人工投递，成本是一条安全声明要重新论证——不建议。

**C（不推荐）** 让 viewer 开一个本机 HTTP 端口给 agent 调。等于给浏览器装后门，且破坏"viewer 只读"的边界。

不论哪条：view intent **永不**进入 `/control`，**永不**生成 `type:'control.request'`；测试里加一条断言，扫描工具输出里不出现 `control.request`。

## 9. 分期与验收

| 阶段 | 范围 | 验收 |
| --- | --- | --- |
| P0 | `viewport-split` 纯函数 + `render` 拆 `drawView` + 双 pass + 副相机 + 子树过滤 + 外框（默认关闭） | Node 单测全绿；`?sub=1` 下两视口都出图，副视口非子树 draw=0，主相机不变 |
| P1 | **第二轮需求修订**：主视口保持画布尺寸，N 个自由排版的固定视角卡片悬浮其上（DOM 为排版权威）；修 `toGLRect` 的 WebGPU 镜像；`views` 契约 | N=4 时卡片外区域与 N=0 **逐像素相同**；帧时间增量 ≤ 3 ms；四卡片与主视口同屏盲测无 Blocker。详见 §14.9 |
| P2 | 多件高亮（`HighlightSet`）、`viewGroups` 方案 B、view intent 通道 | 分组高亮可叠 3 件不闪；intent 从 MCP 到 viewer 端到端 ≤ 1 帧 |

测试清单：

- `packages/viewport/test/viewport-split.test.mjs`：布局（四角、夹取、极小画布 120×80）、y 翻转、DPR=2 与 DPR=1、副视口宽超过主视口时的退化。
- `packages/viewport/test/subview.test.mjs`：子树集（含环、孤儿节点）、取景盒、退化盒。
- `scripts/test/viewer-subview.browser.mjs`：真实 GLB、1440×900、固定相机；断言像素、draw 计数、主相机 `deepEqual`、副视口拾取命中、空态文案、超长名截断。
- 视觉/UX 盲测闭环：按 L1-C 执行，至少覆盖默认、联动、副视口旋转后、空态、异常态、500 节点六种状态。

## 10. 坑（这套栈上真会咬人的）

1. **scissor 不会被关掉。** luma 只在传 `scissorRect` 时 `enable`，没有 `disable` 路径。第二个 pass 不传 rect 就继承前一个矩形——症状是"副视口出现后主视口右上角黑了一块"，且只在 WebGL2 后端出现。
2. **y 轴三套原点，luma 不帮你归一化。** CSS 左上，WebGL 视口左下，WebGPU 视口左上。luma 把同一组 `scissorRect` 数字原样交给两端：WebGL 走 `gl.scissor(x,y,w,h)`（左下），WebGPU 走 `handle.setScissorRect(x,y,w,h)`（左上）。所以 `toGLRect` 的无条件翻转**只在 WebGL2 下正确**，在 WebGPU 下副视口会跑到对侧角落。修正与验收见 §14.4 / §14.11。
3. **clear 受 scissor 限制（WebGL）。** 想"清整个画布"必须先把 rect 设成全画布再清；在副视口 rect 下清底色只会清那一小块。
4. **深度只能整体清一次。** 副视口开始前清深度是对的（需要自己的深度域），代价是主视口已写深度没了。像素已经着色，看起来没问题；但任何"回到主视口继续画"的后续绘制（比如下一秒加的装饰 pass）会丢深度测试。所以 pass 顺序固定"主 → 副"，且不要在副视口之后再加 pass。
5. **CSS px 与 device px。** `getBoundingClientRect()` 是 CSS px，`canvas.width` 是 device px；混用会让副视口偏半个屏。所有 GPU 参数走 device px，所有 DOM 外框走 CSS px，两者在 `splitLayout` 的入参处换一次。
6. **`getCurrentFramebuffer()` 每次 pass 都要重新取。** 同一帧取两次是允许的；缓存一次复用会在 resize 后指向旧附件。
7. **WebGPU 的 z∈[0,1]。** `cameraMatrices()` 里的 `toZeroToOneClip` 必须对副相机同样执行；另写一条投影路径就会漏，症状是副视口整片空白（不是黑，是完全没画）。
8. **outline 的 viewport uniform。** 描边宽度按 `viewport` 算像素，副视口传主视口尺寸会让描边在副视口里细到看不见。
9. **拾取矩阵必须与被点的那块视口一致。** 用主相机矩阵去点副视口，选区会偏出半个视口，且看起来像"点哪都不中"。
10. **两次遍历是 2× `root.traverse`。** 遍历成本随节点线性增长，双 pass 的增量必须在 526 节点基线上**实测**后写进 §2，不要凭感觉估。**不要**为此建"可见集缓存"——父矩阵一变就失效，最后还是会全量重建。
11. **工具条与相机立方体。** `ViewCube` / `ToolRail`（`rail.ts`）现在驱动单个 `scene.setView()`；副视口激活时要明确谁是"当前相机"，否则点立方体改的是主视口而用户在看副视口。P0 约定：立方体只作用主视口，副视口内不放立方体。

## 11. 风险与回退

| 风险 | 处理 |
| --- | --- |
| `stage.ts` 已 2078 行，再加分支会变成不可维护 | 本次是最后一次允许在 `Stage` 里加渲染路径；`drawView` 抽出来后若还需第三种视图，就抽 `ViewPass` 类，不再往 `Stage` 塞 |
| 副视口在窄窗口里挤掉主视口 | 宽度上限按 `min(560, stageWidth * 0.42)` 夹取；低于 900px 宽时默认不显示副视口 |
| 双 pass 在低端 GPU 掉帧 | 副视口可切"静态刷新"（相机不动时不重画）：记录上次副相机与过滤集，哈希相同则跳过第二个 pass |
| 真实 526 节点装配 / WebGPU 后端未验证 | 本机浏览器实际后端是 WebGL2（含强制回退路径），WebGPU 需在具备适配器的环境复跑；526 场景是单 GLB 同源合成，不是真实 526 节点装配 |

回退：副视口默认关闭，`?sub=1` 才开；`splitLayout` 常量集中在一个文件，不改协议、不动 twin → 整体可回滚为单视口。

## 12. L3 交付前清单（本期只勾"计划可执行"项）

- [x] 已声明设计真源与运行时资产边界（本节：装配契约不改，视图目标是运行时状态）
- [x] 已确认坐标与原点约定（Y-up、右手、米；GL 视口 y 翻转）
- [x] 风险、tradeoff 与不适用情形已标注（§0、§10、§11）
- [ ] `gltf-transform validate` 通过（本任务不涉及资产转换）
- [ ] WebGL2 降级路径已给出（后端本来就双路，副视口两路均需实测）
- [x] pipeline / bind group 不在 render loop 创建（副视口只复用现有 pipeline）
- [ ] UI / 交互任务已完成视觉 / UX QA 闭环并附截图（P1 交付时补）
- [ ] Web UI / CSS 任务已检索 modern-web-guidance（P1 写外框前执行）

## 13. 实施记录：P0（已完成，2026-12-07）

### 交付物

| 文件 | 作用 |
| --- | --- |
| `packages/viewport/src/viewport-split.ts` | 纯函数：CSS/设备像素布局、四角定位、GL y 翻转、折叠条矩形、命中判定 |
| `packages/viewport/src/subview.ts` | 子树 id 集合、按盒子解相机距离（角度不变） |
| `packages/viewport/src/subview-backdrop.ts` | 副视口不透明底（三角形 + uniform 颜色），替代无法分区域的 WebGPU clear |
| `packages/core/src/subview-backdrop.ts` | 上述底板的 GLSL/WGSL 源码，仍保持 `core` 不 import luma |
| `packages/viewport/src/axis-triad.ts` | yaw/pitch → 三轴屏幕方向，供窗口方位标 |
| `apps/viewer/src/subview-shell.ts` | DOM 外框、标题/零件名/计数、关闭、左缘拖宽、空态/折叠条、方位标 |
| `apps/viewer/src/main.ts` | 顶栏开关（`V`）、`?sub=1`、选中联动、窗口跟随画布、折叠条、无相机意外的重新取景 |
| `packages/viewport/src/stage.ts` | `render` 拆 `drawView`；`cameraMatrices(width,height,orbit,section)`；每视口过滤集；双 pass 顺序；输入按视口路由；`subView*` API |

### 与原计划的五处偏差（都是被代码事实推翻后改的）

1. **不透明底不是 clear，是一个三角形。** luma 的 WebGPU 后端 `loadOp` 只能整附件清除（`@luma.gl/webgpu` `render-pass` 实现），分区域 clear 在 WebGPU 上会把主视口一起清掉；WebGL 的 scissor 能限制 clear 但两后端行为必须一致，所以统一画一块全屏三角形。
2. **副 pass 画选中描边。** 计划里写"副视口不画 outline"；实测窗口里只有裸零件时无法回答"我在看哪一件"。由于窗口目标恒等于选中件，副 pass 复用同一套 shell 即可，没有新增 GPU 资源。
3. **取景按盒子解，不按包围球。** `fitDistance()` 对 320×240 的窗口把长条装配缩成一半空白；新增 `orbitForBox()`（`thumbnailOrbit` 的泛化，保留 yaw/pitch）后窗口利用率从 ~48% 提到 ~60%。
4. **窗口可以缩到很小，而不是直接消失。** 原计划 <720px 就不给窗口；实测窄画布下"关掉窗口且无重开路径"会被读成功能坏了。现在按 `minCanvasPx = 200×160` 才折叠成一条状态条，且顶栏开关在折叠态显示琥珀色点（"开着但放不下"）。
5. **拖宽只在拖动结束重新取景。** 每次 pointermove 都取景会与手势打架；`onResizeEnd` 在松手和键盘调整后各触发一次。

### 验证数据

- Node：`packages/viewport/test/` 共 51 项（新增 `viewport-split` 14、`subview` 5、`axis-triad` 4）；全仓 `node --test` **513 项**通过。
- 浏览器（`scripts/test/viewer-subview.browser.mjs`，真实 GLB、1200×760、固定相机）：WebGL2 与"正常路径"两种模式各 **8/8**，共 16 项。断言覆盖：两视口都出图、窗口内像素随目标变化、主视口左上 500×300 不被第二个 pass 影响、主相机 `deepEqual`、窗口内拾取只命中子树、空态/过小文案。
- 应用级（`scripts/test/viewer-app-subview.browser.mjs`，mock twin + 构建产物）：**7/7**。覆盖开关、`?sub=1`、选中联动、`V` 开关、边框与渲染矩形的像素级对齐、拖宽与键盘、紧凑窗口、折叠条。
- 帧时间（同页同后端，rAF 间隔中位数）：WebGL2 51.1 → 53.3 ms（+2.2），正常路径 50.0 → 52.0 ms（+2.0）。不是 GPU 计时，只用于判断"第二个 pass 没把帧率打穿"。
- `pnpm bundle:check`：入口 737 kB / 900 kB 预算，Cesium 仍独立且不 preload。

### 已知限制（P1 起）

- 窗口内没有相机控件（fit/reset/立方体）、没有父装配 ghost 上下文、没有"最大化/钉住"。这些在原计划里就是 P2，评审会把它们读成缺陷，但不在 P0 范围。**注**：第二轮需求把"卡片内不准转"变成硬要求，这条不再是缺口，而是契约（§14.5）。
- 画布宽度 ≤700px 时查看器顶栏本身会溢出（既有布局问题），开关挤在状态串里同样受影响；修法是顶栏溢出收纳，与本功能分开做。
- 浏览器实际后端仍是 WebGL2（含强制回退），WebGPU 需要具备适配器的环境复跑；本轮 526 节点场景未复测，窗口用的是 valve 示例。**这一条已经在 §14.2 / §14.11 变成具体 bug**：`toGLRect` 在 WebGPU 上方向相反，P1.1 必修。
- `viewGroups`（§3 方案 B）与 view intent 通道（§8 方案 A）未实现。多视角的契约位由 §14.9 的 `views` 承担，`viewGroups`（语义分组）仍留待 P2。

## 14. P1（第二轮需求）：主视口 + N 个自由排版固定视角

### 14.1 这一版把架构翻了三处

P0 是"一个角落窗口、位置由渲染器算、可以转"。新需求是"N 个卡片、位置由排版算、一律不准转"。三处翻转都不是加参数能兼容的，必须改归属：

| 维度 | P0（已交付） | P1（本轮） | 为什么必须翻 |
| --- | --- | --- | --- |
| 矩形来源 | `splitLayout()` 算出来，DOM 跟着摆 | **DOM 是权威**，渲染器每帧读卡片几何 | 自由排版 = CSS grid / absolute / 拖拽 / 响应式断点，这些 CSS 已经实现了一遍；在渲染器里重写一套栅格是负收益，而且永远追不上 CSS 的新特性 |
| 相机 | 一个 `subCamera`，窗口内手势可动 | **每卡片一个冻结轨道**，不接受任何手势 | 需求 3 明确"静态展示"；且"共享一个相机"与"每个器件推荐机位"互相矛盾（同一机位不可能同时正视各器件）——见 §14.5 |
| 视口数 | 固定 2 个 | **1 + N**，N 可配 | 渲染循环从"两段写死"变成"主 + 循环"，`ViewPass[]` 才是数据 |

主视口的"绝对尺寸"在 P0 已经成立（主视口恒等于整块画布，副视口是 overlay，从不参与 aspect 计算），P1 只需要**不破坏**它：任何"为卡片让出空间"的做法（缩画布、改 viewport）都是错的，见 §14.7 末尾的 `fitInset` 讨论。

### 14.2 新需求稿里不成立的五个前提

| 原稿说法 | 仓库实情（已核对到行） | 计划怎么处理 |
| --- | --- | --- |
| `gl.viewport` / `gl.scissor` / `DEPTH_BUFFER_BIT` | 应用层没有 `gl`。入口是 `renderPass.setParameters({ viewport: [x,y,w,h], scissorRect: [x,y,w,h] })`（`packages/viewport/src/stage.ts:2341`）；WebGPU 后端连 `gl` 对象都不存在 | 全部走 luma 参数，不碰 `gl.*`；"清该区域深度"见下一行 |
| "必须清除该副视口区域的深度缓冲" | **区域级 clear 不存在**。WebGPU 的 `loadOp` 只能清整个 attachment；scissor 不约束 clear | 每个 pass `clearDepth: 1`（整附件），靠"副 pass 恒在主 pass 之后、且此后无人再读深度"成立。这是**顺序不变量**，要写成断言，不是注释（§14.6） |
| "注意 WebGL 左下原点，做 Y 翻转" | 两个后端原点**相反且 luma 不归一化**：WebGL 把 `scissorRect` 原样交给 `gl.scissor`（左下），WebGPU 原样交给 `handle.setScissorRect`（左上）。`@luma.gl/webgl/dist/dist.dev.js:5676`、`@luma.gl/webgpu/dist/dist.dev.js:2486` | 现有 `toGLRect()` 无条件翻转 → **WebGPU 上卡片会镜像到对侧**。这是 P0 未测到的 bug（浏览器测试实际后端都是 WebGL2）。P1 把"后端→原点"收进一个适配器，按后端分支，并补单测 |
| `OrthographicCamera` | 没有。`cameraMatrices()` 只构造 `Matrix4().perspective`（`stage.ts:2196`） | 正交不是"换个矩阵"：`outline` 的像素膨胀、`pixelScale()` 的地面网格、剖切斜投影、测量叠加层都按透视尺度算。P1 用**冻结的透视相机**；正交单列 P3，需先抽 projection 抽象 |
| `activeComponentId` + `visible = false` 剔除 | 契约里没有该字段；`Stage` 也没有 per-view 可见性，只有全局 `suppressedTree` | 用**位掩码预扫描 + 跳过 draw call**，全程不写 `visible`（§14.8 解释为什么翻 `visible` 是错的） |

结论：这一版可以按需求做，但"清区域深度""共享正交相机""visible 剔除"三处必须换成这套栈的等价物，否则做出来在 WebGPU 上是错的、在正交上是不一致的。

### 14.3 目标与非目标

**目标（P1 全部做完才算交付）**

- 主视口：恒等于画布、aspect 由画布决定、交互（orbit/pan/zoom/fit）与今天完全一致，卡片开关不影响它的取景。
- N 个卡片：N 由 UI 决定（建议 ≤ 4，硬上限 8），每个绑定**一个节点或一棵子树**，可自由排版（CSS grid / 绝对定位 / 拖拽），可关闭、可重开。
- 每卡片相机**冻结**：同一份 `FrozenOrbit` 反复使用，鼠标、滚轮、触控都不改变它；只有 target 或卡片尺寸变化时重解距离（角度不变）。
- 契约可有可无：`AssemblyDefinition.views` 提供推荐机位；没有该字段时按 `iso` 默认值生成。

**非目标（写清楚，避免评审把它当缺陷）**

- 正交投影（P3）；卡片内独立光照/阴影/环境光遮蔽；卡片间相机联动；卡片内 fit/reset 按钮（卡片是只读展示，没有控件就没有误操作）。
- 布局不进契约：卡片位置/尺寸/顺序是设备相关的，写进 `Assembly_Definition.json` 会让同一份定义在手机和大屏上抢位置。
- 卡片内的拾取/选择：点卡片不改选区（它只是仪表），要选就走主视口或树。

### 14.4 坐标契约：唯一一处换算

三套坐标必须一次说清，否则必然有一处漏：

| 名字 | 原点 | 单位 | 谁产出 |
| --- | --- | --- | --- |
| `RectCss` | 画布左上 | CSS px | `getBoundingClientRect()` 减去画布 rect |
| `RectDevice` | 画布左上 | 设备 px | `RectCss × devicePixelRatio`，取整 |
| `RectBackend` | WebGL：左下 / WebGPU：左上 | 设备 px | `toBackendRect(rect, bufferHeight, origin)` |

```ts
// packages/viewport/src/view-rect.ts —— 纯函数，无 luma 依赖，可在 Node 里测
export type YOrigin = 'top-left' | 'bottom-left';

export interface Box { left: number; top: number; width: number; height: number }

/** 卡片 DOM 几何 → 相对画布、左上原点、设备像素。整条链只有这一次 dpr 换算。 */
export function cardToDevice(card: Box, canvas: Box, dpr: number, buffer: { width: number; height: number }): Rect {
  const x = Math.round((card.left - canvas.left) * dpr);
  const y = Math.round((card.top - canvas.top) * dpr);
  const width = Math.round(card.width * dpr);
  const height = Math.round(card.height * dpr);
  // 卡片可以拖到画布外一半；scissor 越界在 WebGPU 是校验错误，必须夹住。
  const left = clamp(x, 0, buffer.width);
  const top = clamp(y, 0, buffer.height);
  return {
    x: left,
    y: top,
    width: clamp(x + width, 0, buffer.width) - left,
    height: clamp(y + height, 0, buffer.height) - top,
  };
}

/** 设备像素矩形 → 后端要的那套原点。整个仓库只有这里判断后端。 */
export function toBackendRect(rect: Rect, bufferHeight: number, origin: YOrigin): Rect {
  if (origin === 'top-left') return rect;
  return { ...rect, y: bufferHeight - (rect.y + rect.height) };
}

/** 后端 → 原点。放在 device 建立之后调用一次，随 `device.info.type` 走。 */
export const yOriginFor = (backend: 'webgpu' | 'webgl'): YOrigin =>
  backend === 'webgl' ? 'bottom-left' : 'top-left';
```

四条硬规则：

1. **`devicePixelRatio` 是唯一 dpr 来源**，不要用 `canvas.width / rect.width`：缓冲区在 resize 后晚一帧，那一帧卡片会偏到屏幕中间（P0 踩过，LESSONS 25）。
2. **取整在设备像素做**（`Math.round`），不要留小数：非整数 scissor 在 WebGPU 会报校验错误，WebGL 会四舍五入到不同结果，两端差 1px 时 DOM 边框与像素错位。
3. **夹取在 `cardToDevice` 里做**，不要在下游做：卡片拖出画布时下游拿到的已经是合法矩形，零面积则直接跳过该 pass。
4. **CSS transform 会骗 `offsetWidth`**：卡片若用了 `scale()`，必须读 `getBoundingClientRect()` 的宽高，不能读 `offsetWidth`。

### 14.5 双相机：为什么是"每卡片一个冻结轨道"，不是"共享一个静态相机"

需求写"共享的固定正交相机 或 锁死 position/target/zoom 的静态相机"，同时又要求"每个器件推荐相机位置"。这两句不能同时满足：同一个 eye/target 不可能把泵和阀都框好。

决策：**相机状态是每卡片的纯数据，视觉一致性靠相同的 yaw/pitch 保证**。

```ts
export interface FrozenOrbit {
  target: Vec3;   // 子树并集盒中心
  yaw: number;    // 度，与 VIEW_ANGLES 同一套约定
  pitch: number;
  distance: number;
}
```

- 默认 `yaw/pitch = VIEW_ANGLES.iso`（45 / 35.264），**所有卡片默认同一朝向** → 视觉上就是"同一等轴测视角"，满足"固定视角"的意图。
- `distance` 由 `orbitForBox(box, aspect, yaw, pitch, slack)` 解出（P0 已有，`packages/viewport/src/camera.ts`），所以不同大小的零件看起来"一样满"，而不是一样远。
- 若契约给了 `views[].camera.yaw/pitch`，用契约值；没给用 iso。

**"完全静止"要在三层同时成立**，缺一层就不是静止：

| 层 | 做法 | 反例（会怎样） |
| --- | --- | --- |
| 状态 | `FrozenOrbit` 是纯数据；**没有** `OrbitCamera` 实例、没有 `step()`、没有 transition | 用 `OrbitCamera` 就会在 `render()` 里被 `step()` 推进，一帧后自己漂 |
| 输入 | 命中卡片矩形的手势**直接 return**，不路由给任何相机；`wheel` 在卡片内不 `preventDefault`，交给页面滚动/卡片自身 | P0 的行为是"卡片内手势动副相机"，与需求 3 直接冲突，**必须删掉** |
| 取景 | 只在 `target` 变化或卡片尺寸变化时重解 `distance`，且**保留 yaw/pitch** | 每次 resize 走 `frameSubView()` 会连角度一起重置，卡片看起来"跳了一下" |

矩阵也顺手缓存：`(rect.width, rect.height, target, yaw, pitch, distance)` 不变就不重算 `lookAt + perspective`。N=4 时省 4 组矩阵构造，是免费的，但**不要**把 `viewProjection` 缓存到跨帧复用（节点位姿变了要用新的 model 矩阵，`viewProjection` 本身可以跨帧，model 不行）。

### 14.6 渲染循环（核心伪代码）

顺序不变量：**主 pass 第一，卡片 pass 按 DOM 层序（z-index）升序，此后不再有 pass**。理由：卡片 pass 的 `clearDepth` 是整附件清，任何"回到主视口继续画"的 pass 都会丢深度测试。

```ts
private render({ width, height, device, canvasContext }: AnimationProps): void {
  this.camera.step(performance.now());          // 只有主相机有动画；卡片相机从不 step

  // 1) 布局读完即定稿。DOM 是排版的权威，WebGL 跟随；读取被 rAF 合并，只在 dirty 时发生。
  const cards = this.cardLayer.measure();       // CardBox[]（CSS px，含画布偏移修正）
  const buffer = { width, height };             // 设备像素
  const origin = yOriginFor(this.backend);      // 'bottom-left' | 'top-left'

  // 2) 建 pass 列表。主视口恒等于整块画布，卡片永不参与它的尺寸计算。
  const views: ViewPass[] = [{
    id: 'main',
    rect: { x: 0, y: 0, width, height },
    gl: toBackendRect({ x: 0, y: 0, width, height }, height, origin),
    orbit: this.camera,                          // 可交互透视相机
    nodes: this.everyVisibleNode(),              // 预扫描结果，见 §14.8
    ground: true, outline: true, section: true, backdrop: false,
  }];

  for (const card of cards) {
    const rect = cardToDevice(card.box, this.canvasBox, this.dpr, buffer);
    if (rect.width < 2 || rect.height < 2) continue;   // 零面积 scissor 在 WebGPU 是校验错误
    views.push({
      id: card.id,
      rect,
      gl: toBackendRect(rect, height, origin),
      orbit: card.frozen,                        // FrozenOrbit：没有 step、没有 clamp、没有手势
      nodes: card.nodes,                         // 该卡片的子树节点，预扫描产出
      ground: false,                             // 地面属于主视口；卡片里出现地面会立刻暴露"两台相机"
      outline: card.outline,                     // 描边让"在看哪一件"不需要图例
      section: false,                            // 剖切在 320px 卡片里读成渲染错误
      backdrop: true,                            // 卡片必须自己刷不透明底，见下
    });
  }

  const framebuffer = canvasContext.getCurrentFramebuffer({ depthStencilFormat: 'depth24plus' });
  assertViewOrder(views);                        // 主 pass 必须是 index 0，且没有 pass 在卡片之后

  for (const [index, view] of views.entries()) {
    this.drawView(framebuffer, view, index === 0);
  }

  this.afterRender({ width, height });
}

private drawView(framebuffer: Framebuffer, view: ViewPass, first: boolean): void {
  const { eye, viewProjection } = this.projectionFor(view);   // 缓存命中则零矩阵构造

  const pass = this.device.beginRenderPass({
    framebuffer,
    // 颜色：只有主 pass 清。WebGPU 的 clear 是整附件级的，卡片 pass 清色会抹掉主视口。
    clearColor: first ? [...STAGE_CLEAR_COLOR] : false,
    // 深度：每个 pass 都清成 1（整附件）。正确性只依赖"卡片恒在主之后、之后无 pass"，
    // 不依赖 scissor —— 不要在这条上投机。
    clearDepth: 1,
    parameters: {
      // 两个都显式给：luma 的 WebGL 后端只在传 rect 时 enable(SCISSOR_TEST)，没有关闭路径。
      viewport:   [view.gl.x, view.gl.y, view.gl.width, view.gl.height],
      scissorRect:[view.gl.x, view.gl.y, view.gl.width, view.gl.height],
    },
  });

  if (view.backdrop) this.backdrop.draw(pass);   // clip-space 三角形，只在自己 scissor 内落像素

  for (const node of view.nodes) {
    // 传本 pass 的 eye / viewProjection；glTF 材质读的是 pbrProjection，不是通用 projection。
    this.setProjection(node, viewProjection, eye);
    node.draw(pass);
  }

  // 描边读本 pass 已写的深度；像素厚度按本 pass 的 rect 高度算，否则卡片里轮廓粗一倍。
  if (view.outline) this.outline.draw(pass, view.rect.height);
  pass.end();
}
```

对原稿第 4 步的逐条对应：

| 原稿步骤 | 这套栈上的写法 |
| --- | --- |
| 计算 WebGL 坐标 | `cardToDevice` → `toBackendRect`，见 §14.4；**不做** `gl.viewport(...)` |
| 启用 Scissor 测试 + 设 Viewport | `setParameters({ viewport, scissorRect })`，两个数组同一组值（元组而非对象，顺序 `[x,y,w,h]`） |
| 清除该区域深度 | `clearDepth: 1`（整附件），顺序保证正确性；区域级 clear 不存在 |
| 切静态相机 | 传 `FrozenOrbit`，不是"切当前相机"；`projectionFor()` 每次重算或命中缓存 |
| 只渲染绑定零件（visible=false） | 预扫描 `view.nodes`，只遍历该数组；不改 `visible` |
| 恢复 Scissor | 不存在"恢复"：下一个 pass 显式给 rect；最后一个 pass 之后是帧结束 |

### 14.7 主视口"绝对尺寸"与 `fitInset`

主视口不变形的唯一做法是**它永远是整块画布**。所以：

- ✅ 卡片用 `position: absolute; z-index` 悬浮，遮挡主视口的一部分——这是需求本身要的。
- ❌ 把画布缩成 `100% - 卡片宽` 给卡片腾位置：主视口 aspect 变了，"绝对宽高比"当场失效，且所有相机的 fit 距离全部漂移。
- ❌ 把主 pass 的 `viewport` 改成剩下的 L 形区域：L 形不是矩形，`viewport` 只能是矩形；拆成两个 pass 会重复清深度。

真实代价是"主视口被卡片盖住的部分看不见"。可选缓解（不属于 P1 必做）：`fitAll({ inset })` 把取景盒外扩，使装配落在未被遮挡的区域，比如右上角有 320×240 卡片时，`Fit` 把模型往左下推一点。**不要**改 `fitAll()` 的默认语义——Studio 也在用，默认值一改，那边的取景就变了。加一个可选参数，Viewer 传、Studio 不传。

### 14.8 可见性切换：位掩码预扫描，不动 `visible`

P0 每个 pass 做一次 `root.traverse`，`inView()` 谓词跳过 draw。2 个 pass = 2 次遍历，526 节点实测约 0.8 ms/次。N 个卡片就是 `(N+1)×0.8 ms`，N=4 约 4 ms/帧纯 CPU——**这不是"可接受"，这是随 N 线性涨的税**。

**不要**改成 `node.visible = false`，三个理由都不是风格问题：

1. `PoseCache` 的 `hierarchyBox()` 是子树并集盒；`pick()`、`frameAll()`、隐藏计数都读它。翻 `visible` 不会改变树结构，但会让"这一帧里某节点到底可不可见"变成三处状态（全局 `suppressedTree`、`visible` 标志、本 pass 的意图）交叉判断，调试期无法回答"为什么这件没画"。
2. 一帧内翻 N 次再翻回来，任何一次异常中断（比如卡片 target 被删）都会留下"全场景不可见"的持久状态，表现为白屏。
3. `visible` 是场景图属性，`draw()` 前必须被 luma 尊重；这条链上多一次每帧写入，热点就多一处。

正确做法：**一次 DFS 建掩码，N 次按数组遍历**。

```ts
const MAIN_BIT = 1;                       // bit0 = 主视口；bit i+1 = 第 i 张卡片（≤31 张）
type Mask = number;

interface ViewIndex {
  /** 每个节点 → 需要画它的视口集合。 */
  masks: Map<ScenegraphNode, Mask>;
  /** 每个视口 → 该画哪些节点（已去重、已排除全局隐藏）。 */
  lists: ScenegraphNode[][];
  /** 结构 revision：只有增删节点/换父才重建。 */
  revision: number;
}

function buildViewIndex(roots: ScenegraphNode[], cards: CardView[]): ViewIndex {
  const cardRoot = new Map<ScenegraphNode, Mask>();
  cards.forEach((card, i) => {
    const bit = 1 << (i + 1);
    for (const node of card.subtree) {
      cardRoot.set(node, (cardRoot.get(node) ?? 0) | bit);   // 子树根的位会向下继承
    }
  });

  const masks = new Map<ScenegraphNode, Mask>();
  const lists: ScenegraphNode[][] = Array.from({ length: cards.length + 1 }, () => []);

  const visit = (node: ScenegraphNode, inherited: Mask): void => {
    const mask = inherited | (cardRoot.get(node) ?? 0);
    masks.set(node, mask);
    if (!isSuppressed(node)) {                 // 全局隐藏优先：隐藏节点不进任何视口
      for (let v = 0; v < lists.length; v += 1) {
        if (mask & (v === 0 ? MAIN_BIT : (1 << v))) lists[v].push(node);
      }
    }
    for (const child of node.children) visit(child, mask);
  };

  for (const root of roots) visit(root, MAIN_BIT);
  return { masks, lists, revision: this.structureRevision };
}
```

为什么这是对的、且比逐 pass 过滤更省：

- **一次 DFS 代替 N 次**：遍历成本从 `O(N × 节点)` 降到 `O(节点)`，N 只体现在"每个节点被 push 到几个数组"。
- **超集下传**：卡片子树根的位向下继承，所以"某节点属于卡片 A"在 DFS 时一次性传播到它的全部后代，不需要每个 pass 重算祖先链。
- **掩码是位运算**：`mask & bit` 一个周期，判断"这个节点有几个视口要画"也是 O(1)；卡片数 ≤ 31 时不需要 Set。
- **失效粒度是结构，不是位姿**：拖动关节、爆炸、播放动画都不改子树集合，所以 `viewIndex` 不重建；只有 `setNodes` / `replaceNodes` / 换父才 bump `structureRevision`。**不要**用 `poses.changes` 当失效条件——它每帧都变。
- **主视口 mask 恒含 bit0**，所以"主视口画全场景"不是特例，是掩码的自然结果；卡片关闭只是它的 bit 不参与，不需要改任何节点状态。

代价与边界：每个节点多一个 `number`（526 节点 = 526 个 Map 项，可忽略）；`lists` 是 N+1 个数组，每帧若结构不变则**复用**，只在 revision 变化时重建（重建时 `length = 0` 而不是新建数组，避免 GC 抖动）。**不要**为每个 pass 再建 `Set` 去重——`visit` 里每个节点对每个视口只 push 一次，天然唯一。

### 14.9 数据契约：`views`（可选）

只放**推荐机位**，不放排版。字段进 `AssemblyDefinition`，四处同步，缺一处就会被校验拒或让文档漂移：

| 位置 | 改什么 |
| --- | --- |
| `packages/protocol/schemas/assembly-definition.schema.json` | 加 `views`（`additionalProperties: false` 是封闭的，不加就被判非法字段） |
| `packages/protocol/src/index.ts` | `AssemblyViewSpec` 类型 + `AssemblyDefinition.views?: AssemblyViewSpec[]` |
| `packages/protocol/src/validate.ts` | 形状校验（机位数值/normalize）——**不校验 target 存在性**，见下 |
| `scripts/build-llms.js` 产物 | `docs/guide/*` 与 `llms*.txt` 重新生成，`pnpm llms:check` 必须过 |

```jsonc
{
  "assemblyId": "line-1",
  "version": "1.4.0",              // 新增可选字段也是契约变更 → version 必须 bump（registry 按内容哈希）
  "nodes": [ /* … */ ],
  "views": [
    {
      "id": "pump",                 // 稳定标识，UI 用它记住"上次开的是哪几张卡"
      "target": "pump_assembly",    // 节点 id；取其子树并集盒取景
      "label": { "en": "Pump", "zh": "泵组" },
      "camera": { "view": "iso", "yaw": 45, "pitch": 35.264, "framing": 1.16 }
    },
    {
      "id": "valve",
      "target": "valve_body",
      "camera": { "yaw": -30, "pitch": 20 }   // 没给 view 就用 yaw/pitch；都没给就用 iso
    }
  ]
}
```

三条契约纪律：

1. **`target` 不存在时不拒绝整份清单**。schema 只校验形状；存在性在加载时检查，缺失就把该卡片降级成空态（"Target not in this assembly"）。原因是 registry 的清单是跨版本复用的：新增一个视图引用未来节点，不该让整个场景打不开。
2. **`framing` 是倍率，不是距离**。距离依赖卡片 aspect 和设备，写死一个 distance 会让同一份定义在 320×240 和 640×480 里一个塞满一个空荡。`orbitForBox(...)` 的 `slack` 参数直接吃它（默认 1.16）。
3. **`views` 的顺序不是排版顺序**。排版由 UI 决定（本地记忆 + 用户拖拽）；契约顺序只用于"首次打开时按什么顺序生成卡片"。

### 14.10 分期与验收

| 阶段 | 范围 | 验收（可量化） |
| --- | --- | --- |
| P1.1 | `view-rect.ts`：`cardToDevice` / `toBackendRect` / `yOriginFor`；**修 P0 的 WebGPU 镜像**；Stage 按 `device.info.type` 取原点 | Node 单测 12 项（含 DPR=2、卡片越界、宽高为 0、两后端 y 互为镜像）；`toGLRect` 的调用点收敛到 1 处 |
| P1.2 | `ViewPass[]` 任意长度、`FrozenOrbit`、`projectionFor` 缓存、`buildViewIndex`、pass 顺序断言 | N=4 / 526 节点：卡片矩形外的像素与 N=0 **逐像素相同**；帧时间增量 ≤ 3 ms；`viewIndex` 构建 ≤ 0.5 ms；单 pass draw 数等于该卡片的节点数（不是全场景） |
| P1.3 | Viewer 卡片层：CSS grid 与绝对定位两种排法、拖拽、关闭/重开、target 菜单、`localStorage` 记忆、空态/超限态 | 1440×900 固定相机 6 张关键截图（默认/四卡/拖拽后/关闭一张/空态/超限）+ 独立盲测无 Blocker；卡片拖动后 DOM 边框与像素错位 ≤ 1.5 px |
| P1.4 | `views` 契约：schema/type/validate/文档四处 + 示例清单 + `llms:check` | 老清单（无 `views`）字节不变地通过校验；新清单被 registry 接受；`views[].target` 缺失走空态而不是抛错 |

基线数据（P0 实测，用来判断 P1 是否退化）：单 pass 遍历 ≈ 0.8 ms；主+副双 pass 帧间隔增量 +2.0～2.2 ms；入口包 737 kB / 900 kB。

### 14.11 坑（这一版新增的，与 §10 并列）

1. **两后端 y 基准相反，且 `toGLRect` 只对一半。** 卡片在 WebGL2 下贴左下，在 WebGPU 下贴左上；症状是"同一份代码换台机器，窗口跑到另一个角"。修法见 §14.4，验收要按 `device.info.type` 分支断言，而不是只跑 WebGL2。
2. **`clearDepth` 是整附件级。** 卡片 pass 之间互相清深度没问题（前一张已经着色完），但**任何**卡片之后的主视口绘制都会丢深度测试。pass 顺序是硬不变量，写在 `assertViewOrder()` 里，别只写注释。
3. **`setParameters` 的 scissor 没有关闭路径。** WebGL 的 `glParameters` 在 pass 内累积，`scissorTest` 一旦 enable 就留着；每个 pass 必须显式给 rect（P0 已踩）。
4. **零面积 scissor 在 WebGPU 是校验错误，不是"画个空"**。`rect.width < 2 || rect.height < 2` 直接跳过该 pass；卡片收起动画的中间帧最容易撞上。
5. **`getBoundingClientRect()` 是相对视口，不是相对画布。** 必须减去画布 rect；树面板宽度一变（`--tree-w` 可拖），卡片位置就整体偏——这类 bug 只在"展开树"时出现。
6. **每帧读 N 个卡片的 layout = N 次强制 reflow。** 读几何必须合并在一个 rAF 里，且只在 dirty（`ResizeObserver` / 拖拽 / 树宽变化）时读；否则 N=4 时每帧 4 次 layout，主线程先于 GPU 饱和。
7. **outline 的像素厚度按各 pass 的 rect 高度传。** 用主视口尺寸算，卡片里的轮廓会粗一倍；P0 的 `outline.draw()` 没有参数，是个隐患，P1 要加。
8. **描边颜色与故障色冲突的问题会放大**：N 张卡片同时描边，每张都有青色轮廓，主视口也在描同一件。若将来接故障视图（`local-fault-explosion-view.md`），要给 outline 传颜色，而不能全局改常量。
9. **卡片 target 被删/换父后 `view.nodes` 为空**：不要渲染黑矩形，走空态；同时清掉该卡片的 `FrozenOrbit.target`（悬空指针会让 `orbitForBox(undefined)` 返回退化距离）。
10. **`Fit` 会连卡片一起框进去吗？** 不会——`fitAll()` 用 `modelBounds`（全场景），不读卡片。但反过来，卡片盖住的那块区域会让用户觉得"Fit 之后零件在卡片后面"。这是 §14.7 的 `fitInset`，属可选增强，别在 P1 里改默认行为。

### 14.12 P0 债务（这一版必须先还的三笔）

| 债务 | 现状 | 处理 |
| --- | --- | --- |
| WebGPU 下副视口镜像 | `toGLRect` 无条件翻转，WebGPU 原点在左上 | P1.1 修，加按后端断言的单测；此时 P0 的 `viewer-subview` 也要跟着改断言 |
| 单副视口假设 | `subViewState` / `subIds` / `subCamera` / `subViewRect()` 全是单数 | P1.2 换成 `cards: Map<string, CardView>`；`subView*` API 保留为"一张卡片"的薄封装，避免 Viewer 立刻大改 |
| 卡片内手势会动相机 | `gestureSurface` 把滚动/拖拽路由给 `subCamera`，与需求 3 冲突 | P1.3 删除该路由：卡片内 pointer/wheel 不改变相机；`gestureCamera` 只剩主相机一支 |

## 15. P1 实施记录与未关闭验收（2026-12-07）

### 已落地

- `view-rect.ts` 统一 DOM→device px 与 WebGL2/WebGPU y 原点；12 项坐标单测。
- Stage 使用按 id diff 的 `setCards()`、最多 8 卡、冻结透视机位、一次场景遍历与 owner 位掩码、normal/projection 缓存。主 pass 永远覆盖完整 canvas；卡片不改变主相机 aspect。
- Viewer `card-layer.ts` 提供 grid/free、Move 手柄（pointer capture/箭头）、Dock、关闭、批量隐藏、target 下拉、缺失目标空态及每 assembly 本地布局。grid→free 先一次性快照所有 DOM 矩形，再切 CSS，避免未移动卡片跳回旧坐标；所有输入共用夹取。
- `views` 已同步 schema/types/validator；示例版本升至 1.1.0。Registry HTTP 回归明确断言带未来 target 的推荐机位可发布、读取后字段不丢失。
- 浏览器新增 N=4/526 叶子实例验收：四卡矩形外 **0 像素变化**，各卡 draw 数等于目标实际 ModelNode 数，不能把「零件数」误当 draw 数。

### 验证证据与限制

- Node 全仓基线 535/535；新增 registry 用例单独 9/9。11 个工作区 TypeScript 配置逐一检查通过。
- 画布浏览器回归 18/18（强制 WebGL 与自动后端两次）；应用回归 8/8，持续增加布局恢复和 DOM 对齐断言。证据保存在 `.workbuddy/viewer-qa/`。
- **两种启动模式不等于验证了两种 GPU 后端**；本机实际走 WebGL2，真实 WebGPU 仍待支持的设备复验。
- 526 实例测试测的是 CPU 遍历与提交，不是 GPU 计时。最近两次模式的 collection 中位数 1.0/0.5 ms，CPU 增量 23.4/1.3 ms，存在明显环境波动；**未稳定满足 ≤0.5 ms / ≤3 ms，P1.2 性能验收不关闭**。`QA_ENFORCE_PERFORMANCE=1` 会把超预算变为失败；默认仅保证功能正确并记录 `performanceAccepted`，不把结果美化成性能通过。这里的 collection 含整树遍历，不等同单独的 mask 重建耗时。
- 入口约 755 KiB，低于 900 KiB；Cesium 不预加载。获准增量构建保留旧 hash 文件，因此 all-js 总量不能当本次首屏体积。
- 视觉迭代修复卡片互盖控件、底部裁切、方位立方体重叠、主场景 DOM 指认线穿卡与旧反馈信息；独立盲测仍需以最终截图为准，不能仅凭自动测试宣布视觉验收。

### P1 性能推进补记（同日）

- 静态帧不再整树收集 `DrawEntry`：缓存依赖 pose epoch、structure revision、visibility revision 与 card mask key；位姿/隐藏/恢复/卡片目标/结构变化触发重新收集，release 清除缓存引用。相机变化不影响世界矩阵，仍逐 pass 更新投影。
- 新增无 GPU 单测验证静态帧零重复遍历及上述失效路径；全仓 **537/537**。掩码更新单独抽为 `updateCardMasks()`，验收区分 `maskBuildMaxMs` 与 `collectionMedianMs`，不再把整树遍历耗时称为索引构建。
- 无并行构建干扰的最近复测：526 叶子实例、N=4，卡片外变化 **0 像素**；mask build 最大 0/0.1 ms；静态 collection 中位数低于浏览器计时分辨率（记录为 0 ms，不代表没有成本）。CPU增量 -3.9/+1.4 ms，负值说明计时噪声，不能解读为增加卡片会加速。画布回归 **18/18**。
- 本轮未改变 UI 排版或交互，不替代既有视觉验收。真实 WebGPU、动态遥测压力下表现、长期稳定性能仍未验收；并行构建期间曾出现 +14.6 ms，故整体性能项继续开放。

### 动态位姿与卡片生命周期验收补记（同日）

- 浏览器回归扩至 **22/22**：526 零件、4 卡片，连续 24 帧逐帧更新全部 526 节点；逐帧断言世界矩阵与提交位姿一致、当前快照可复用、卡片掩码不因位姿更新重建、主相机完全不变。
- 动态 collection 中位数 1.2/1.4 ms，最大 2.4/2.0 ms；这是场景条目收集，不包含 526 次位姿写入、整帧 GPU 执行或真实遥测网络压力，不能称为全链路性能结论。
- 新增隐藏→恢复→删除目标→重新挂载回归：隐藏时目标 draw 条目为 0，恢复后数量一致；删除目标得到 `no-target`，重新挂载相同 id 后恢复对应绘制，无旧条目残留。
- 四卡静态区域外仍为 0 像素变化；本次 CPU 提交增量 +1.2/+8.7 ms，进一步证明整体预算尚未稳定通过。真实 WebGPU 与最终 UI 盲测仍未关闭。

### 卡片交互收敛补记（同日）

- 新增 Collapse/Expand views：清除卡片 pass 而不改变 canvas 或主相机，保留卡片配置；关闭后可 Restore closed 原位恢复。
- 卡片增加完整目标标题与稳定编号；关闭/恢复不再使其余编号前移。新增卡片优先选择尚未展示的目标。
- 目标异常提示与上限提示同时保留；异常卡不显示固定视角脚注，避免压住修复按钮；grid 底部增加方向控件避让，键盘移动清除文本选区。
- Viewer 类型检查、获准的增量构建、应用回归 **8/8** 通过（新增收起/恢复及主相机不变断言）；入口约 **758 KiB / 900 KiB**，预算检查通过。增量目录旧 hash 不代表首屏加载量。
- 三轮截图盲测确认异常按钮叠压、关闭文案、编号跳变、方向控件重叠已修复；仍指出多卡覆盖主模型及八卡密度问题。遮挡本身是 overlay 架构约定，但使用体验仍需改善，**最终视觉验收继续开放**。P2/P3 未因本轮工作而完成。

### 尚未完成（不隐去范围）

1. P1.2：参考硬件上的稳定性能预算、单独 mask-build 计时，以及真实 WebGPU 的像素/深度/重叠顺序验收。
2. P1.3：最终截图独立盲测仅剩 Minor 后关闭。
3. P2：`viewGroups`、多件高亮、view intent 的完整 MCP→Twin→Viewer 通道。
4. P3：正交投影抽象及关联 outline/grid/section 适配。

因此当前是 **P1 功能落地，不是 viewer-plan 全部完成**；不得把 P2/P3 或未通过的性能项勾掉。

## 附录：原始需求（逐字保留）

> 你现在是 TwinKit (TK) 数字孪生引擎的 WebGL 图形架构师。TK 的 Runtime Viewer 基于 luma.gl，数据由 Assembly_Definition.json 驱动。
>
> 当前任务：在 Viewer 的同一个 Canvas 中，实现"总装图 (Overall)"与"核心器件分装图 (Sub-assembly)"**同屏并存展示**（例如：主视口占左侧/全屏显示总装，右下角或右侧设置副视口显示分装）。二者互不干扰，各有独立的相机控制和渲染层级。
>
> 请按照以下要求设计架构并提供 TypeScript 伪代码：
>
> 1. 视口布局与裁剪 (Viewport & Scissor)：使用 luma.gl 的 `gl.viewport` 和 `gl.scissor` API，将同一个 Canvas 划分为两个渲染区域（如 70% 主视口，30% 副视口）。确保渲染循环中，每次绘制前正确设置视口参数，并启用 `SCISSOR_TEST` 防止相互覆盖。
> 2. 双相机系统 (Dual Camera System)：维护两套相机状态：`MainCamera` 和 `SubCamera`。两套相机共享同一个场景图 (Scene Graph)，但拥有独立的 View 和 Projection 矩阵。
> 3. 场景节点渲染过滤 (Visibility Filtering & Culling)：主视口渲染全场景，但将 `isCoreComponent: true` 的核心器件高亮；副视口只渲染当前选中的核心器件及其子节点，将非相关的环境零件 `visible = false`。利用包围盒 (AABB) 自动计算 `SubCamera` 的初始位置。
> 4. 渲染循环逻辑：清空整个 Canvas；第一步设置主视口参数渲染总装；第二步清除副视口的深度缓冲，设置副视口参数，切换副相机，渲染分装场景；（可选）绘制 2D 分割线或副视口边框。
> 5. 交互与数据契约：主视口点击核心器件，副视口立即聚焦；扩展 MCP 工具 `set_sub_view_component(componentId: string)`，允许 AI 直接改变副视口中展示的器件。
