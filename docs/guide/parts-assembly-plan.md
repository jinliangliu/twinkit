# Parts / Assembly 实施路线图

状态：2026-12-04 用户确认方向，开始实施。本文是路线图，不是已上线功能说明。

## 目标与边界

Parts 独立定义可复用零件的内部结构、运动和安装接口；Assembly 放置模板实例、建立安装关系并配置实例参数。几何资产、零件模板、装配实例分离。Part 可表示刚性零件或含内部运动的组件，不新增“模块”几何协议类别。

- 固有运动属于模板，例如阀芯相对阀体转动；安装运动属于连接关系，例如整个气缸相对机架摆动。同一自由度只能有一个归属。
- 模板及其资产依赖锁定精确版本。实例只保存允许的覆盖差量，删除覆盖即恢复继承。新模板不得自动改变旧装配。
- 内部结构、轴、枢轴和物理限位不允许实例任意改写；允许的工作范围只能收窄。设备绑定属于实例配置。
- 运动/接口作者元数据独立于 CAD 转换产出的 manifest，避免重转换覆盖。
- 规则放在 DOM-free authoring，由 Studio 和智能体复用。Runtime 只消费已解析固化的运行定义，不追踪 latest。
- 首期只做树形运动链，不承诺闭环机构、碰撞、动力学或自动配合求解。接口半径仅显示，不代表干涉检查。

## 产品工作流

Parts：导入几何 → 选节点/节点组 → 配置内部关节和安装接口 → 运动预览 → 发布模板版本。

Assembly：添加/复制实例 → 自由摆放 → 选接口并预览对齐 → 显式确认连接 → 配置安装关节 → 测试并发布。

对齐不等于连接；锚点吸附不能静默修改父子关系。确认连接时保持世界位姿。实例检查器展示继承来源、覆盖状态及恢复继承。组件内部节点默认折叠；后续可把选中的组装模块发布为可复用组件。

## 分期与验收

| 阶段 | 范围 | 验收 |
| --- | --- | --- |
| P0 | 模板契约、继承解析、实例命名空间、渲染身份及资源生命周期 | 同模板两份的变换、运动、拾取、隐藏、高亮、删除互不干扰 |
| P1 | Parts 编辑、独立运动预览、草稿持久化、版本发布 | 阀门模板可独立配置、保存并重复使用 |
| P2 | Assembly 添加实例、接口连接、参数覆盖/恢复、撤销与发布 | 两只阀门安装到同一管路并独立运动，导出后结果一致 |
| P3 | 子装配复用、依赖锁定、升级差异及重新映射 | 旧装配不变，升级可审查、可撤销 |

首个垂直闭环：同一阀门模板放两份，继承内部运动，分别安装和绑定。UI 实施必须包含固定视角、异常/极限/交互状态截图及独立盲测复测。

## 当前实施记录

### 已完成：P0 authoring 起步

`packages/authoring/src/parts.ts` 新增 `PartTemplate`、`PartInstance`、`ResolvedPart`、`resolvePart`、`instantiatePart`。

- 复用现有 DraftNode、MotionClip、AnchorTarget；模板及资产均验证精确版本。
- P0 开放白名单 limits/dataBinding 覆盖；limits 不可扩宽。尚未新增初始关节值配置。
- 展开使用稳定实例命名空间，映射内部 parent、接口和运动轨道引用。返回值与模板/其他实例不共享可变数组。
- 实例姿态组合到模板根节点；失败不部分修改目标 draft。
- 专项测试 14 项，覆盖重复实例隔离、引用映射、版本、覆盖校验、恢复继承、运动范围和原子失败。

### 已完成：P0 多实例渲染底座

`packages/viewport/src/assets.ts` 的 `LoadedAsset.instantiate()` 为同源零件创建独立场景子树、Model、材质与 uniform，借用模板的只读 vertex/index buffer。GLB 只下载解码一次；实例销毁不释放共享几何。`stage.ts` 按装配祖先关系计算裁剪集，节点顺序无关；每个装配节点有独立 wrapper、包围盒、ownerOf 与法线缓存。

- 实例身份 = 资产 + 模板源节点 + 裁剪集，与位姿无关。`setNodes` 对身份不变的节点复用整个 Model/pipeline，位姿编辑不再重建全部零件。
- 场景替换是原子的：`build()` 和 `outline.prepare()` 都在离屏完成，任何分配失败都不会销毁当前可见场景。
- 发布预检不再把同源多实例当成错误；缺失零件与未指定零件的提醒保留。
- `scripts/test/part-instances.browser.mjs` 用真实 GLB 在 1440×900 固定相机下覆盖两实例的挂载、拾取、GPU 高亮、隐藏、移动、父子传播、截面裁剪、异常引用、长名称与清空重建；另以 526 个同源合成实例验证几何 buffer 身份恒定并测量 `setNodes` 耗时。
- `packages/viewport/test/instances.test.mjs` 覆盖 buffer 共享与身份隔离、位姿复用、克隆失败原子性、裁剪顺序无关、replacement 事务。

**性能数据**：WebGL2（SwiftShader）下 526→526 的 `setNodes` 中位数从 3109.9/4131.4 ms 降到 10.2/9.9 ms（第二轮 8.4 ms），约 300 倍；复用前每次重建 526 个 Model/pipeline。数据见 `.workbuddy/viewer-qa/part-instances-round{1,2}/results.json`。该 526 场景是单个真实 GLB 的同源合成副本，不是一个真实 526 节点装配样本；几何身份是硬门禁，耗时只作同环境基线。

### 已完成：P0 模板持久化与继承解析

- `packages/authoring/src/part-library.ts`：版本化零件模板仓库。`publish()` 拒绝同 `partId@version` 覆盖，发布与取回都做边界克隆；JSON 往返保留全部模板。
- `packages/authoring/src/part-bindings.ts`：草稿内的实例绑定（模板版本、实例摆放、覆盖、展开节点 id）。`previewRebind()` 非破坏性地列出节点/轨道差异与被裁剪的覆盖；`rebindInstance()` 原子升级，`setBindingPose()` 由编辑器记录实例移动后的摆放。重新解析必须显式调用，重新打开文档不会自动升级模板。
- `packages/authoring/src/workspace.ts`：`WorkspaceJSON` 增加可选 `parts` 与每文档 `bindings`；旧工作区 JSON 仍可加载，损坏的绑定不会丢弃文档。绑定与模板不进入 `Assembly_Definition.json`。
- 新增测试：`part-library` 7 项、`part-bindings` 8 项、`workspace-parts` 4 项。

### 限制与待办

- 当前仅单根、非嵌套模板；同一 draft 的动作只合并相同时长和循环模式，不自动重定时。
- 现有 Catalog 按 assetId 唯一，尚不支持同一资产多版本并存；需要存储与发布依赖设计，不能仅添加版本字段假装支持。
- 复用按 node id 与身份签名匹配；改变零件、裁剪集或资产仍会重建该实例。484+ 实例的逐帧位姿更新应走 `setNodeMatrix`，不要整表 `setNodes`。
- 复用依赖 luma 9.4 私有 `Model.props` / `_gpuGeometry.attributes` 的集中兼容访问；luma 升级时先核对 `assets.ts` 的读取点。
- 浏览器验收在当前环境实际后端为 WebGL2（含强制与正常路径），未验证到 WebGPU；需在具备适配器的环境复跑。
- 组装台的模板升级用原生 `<dialog>` 展示差异并确认；差异数据来自 `previewRebind()`，界面不呈现节点级手工修改的逐项对比。批量升级见下文「跨模块批量升级审查」。

### 已完成：P1 Parts 编辑界面与模板升级交互

- `#/parts` 路由与 `views/parts-library.ts`：从资产选择零件生成模板草稿，编辑关节类型、pivot、限位与信号绑定；发布版本；同源零件可重复放入组装台。发布后版本号自动递增，重复版本被拒绝并给出一键修正。
- `store.ts` 增加模板发布、实例展开、摆放同步与显式升级方法；实例绑定随工作区持久化，不进入发布契约。
- 组装台检查器增加 `Part template` 段：显示锁定版本、最新版本与 `Review upgrade`；原生 modal 列出替换节点、运动轨道、丢弃的覆盖与可撤销说明，安全动作默认获焦点。
- `scripts/test/parts-ui.browser.mjs`：固定 1440×900、6 张关键状态截图（空态、发布、重复错误、两实例、升级确认、升级完成），7 项断言。18 轮迭代，最后一轮 7/7 通过。
- 视觉/UX 盲测闭环共 10 轮：从 2 Blocker/4 Major 收敛到无 Blocker，修复了空态引导、发布入口、错误定位与禁用、实例 id 可辨性、原生对话框可访问性与升级反馈。剩余反馈集中在既有 Studio 的紧凑布局与小字，以及本阶段不提供的多节点子装配界面。

### 已完成：P2 接口连接、安装关节与实例参数覆盖

- `packages/authoring/src/assembly-connect.ts`：`connectPart()` 吸附 → 按吸附后的世界位姿重父级 → 设置安装关节，三步一个事务；先做完所有可失败校验，失败按快照回滚。`canConnect()` 供界面预判环。固定连接会清除行程与 pivot，避免固定关节仍显示限位。
- `packages/authoring/src/part-bindings.ts`：`overrideSlots()` 列出模板开放的字段、继承值与当前覆盖；`setOverride()` / `clearOverride()` 直接改展开节点与绑定元数据，不重新展开，因此不丢失插入后的摆放。
- 组装台 Snap 段改为两个明确动作：`Connect`（含关节选择，主操作）与 `Align only`（仅平移/对齐，不建父子）；连接后展开新父级，使子节点在树中可见。
- 检查器新增 `Instance parameters` 段：每个可覆盖字段显示 `INHERITED` / `OVERRIDDEN` 与 `Restore`；固定关节不提供行程。
- 节点区新增 `Detach from parent`：解除父子并保留世界位姿，不必删除零件。
- 修复：检查器整体重绘时与输入框 blur 竞争导致的 `removeChild` 异常（重绘前先 blur，`clear()` 改用 `replaceChildren`）；检查器切换选中时回到顶部；滚动条颜色从不可见提升为可辨。
- 测试：`assembly-connect` 6 项（事务、回滚、环、固定清行程、覆盖窄化与恢复）；`parts-ui.browser.mjs` 扩到 9 项断言、8 张关键截图，30 轮迭代最后一轮 9/9。

### 已完成：P3 子装配复用与依赖锁定

- `PartTemplate` 新增 `components`：子装配以 `PartInstance` 形式内嵌，每个都带精确模板版本。发布时版本已存在的子模板才允许复用，因此**锁是真实版本而不是引用意图**——子模板发布新版不会改变已发布的父模板。
- `resolvePart(template, instance, catalog, source)` 递归展开：子装配的实例 id 取父级命名空间下的作用域 id，节点 id 因此逐层嵌套且与插入顺序无关；子模板的运动一并合并（要求 duration/loop 一致），接口可透传（`{ componentId, interface }`）。
- `PartLibrary` 发布前校验子依赖存在且无环；`fromJSON` 先安装后整体校验，因此恢复不依赖文件顺序，损坏的环状库整体拒绝。`dependencyLock()` 给出传递依赖，供界面与导出审计。
- `packages/authoring/src/component.ts` 的 `templateFromDraft()`：把装配草稿的子树发布为模板。模块根重新基准到原点，子实例转为组件且姿态按 `inverse(rootPose) ∘ pose` 换算，跨边界的实例与"根本身就是实例"两种情况直接拒绝，草稿不被修改。往返性有测试保证：用模块根的原始世界位姿实例化，子零件回到原位置。
- 升级差异新增 `dependencyChanges`：父模板版本变化之外，子模板版本变动单独列出；检查器 `Part template` 段显示 `Includes valve@1.0.0`，升级对话框增加 `Pinned sub-assemblies` 行。
- 组装台节点区新增 `Module` 段：给子树起 partId/版本即可发布为可复用模块，发布后出现在零件库并可再次放入组装台。发布后的按钮文案带目标版本、版本字段改名 `Next version`、状态行常驻「已发布版本 · next」。零件实例节点不提供该入口（实例根本来就不能当模块根），改为在父级普通节点上发布。
- 依赖版本冲突时禁用发布并给 `Set version to x.y.z` 一键修正，浏览后再启用；失败会清掉上一次的成功提示，避免「显示成功又显示报错」。
- 模板新增 `kind: 'module'` 仅记来源，不进入协议；零件库因此能区分「装配子树发布的模块」与「单独创作的零件」，并在有子模板时显示 `N component`。
- 由 Parent 下拉改父级会自动展开新父级，并提示 `Moved … under …`，否则节点会消失在折叠的树里。
- 测试：`part-components` 8 项（命名空间嵌套与接口透传、版本锁不回溯、依赖差异、缺依赖拒绝、环状库拒绝、同零件旧版本有限链、模块发布往返、根为实例被拒）；`parts-ui.browser.mjs` 扩到 14 项断言、14 张关键截图（含模块边界、发布成功、重复版本、一键修正、零件库徽标），最后一轮 14/14。界面盲测 6 轮，最后两轮无 Blocker。

### 已完成：安装接口作者界面与组装台消费（2026-12-08）

- `packages/authoring/src/part-interfaces.ts`：DOM-free 接口规则层。`interfaceCandidates()` 只列资产清单声明的锚点并保留 socket/derived 语义；`setInterface()` / `removeInterface()` / `renameInterface()` 返回新模板、不修改入参；校验区分「无 manifest 的离线创作」与「有 manifest 时资产/锚点必须存在」，并映射模板节点 id 到 manifest 节点 id。
- 同文件 `instanceInterfaces()`：按展开节点反查所属实例的声明接口，返回已映射到展开节点 id 的 `AnchorTarget`，供界面直接传给 `snapAnchor` / `connectPart`。单测 10 项，覆盖候选过滤、命名校验、克隆/替换、节点与锚点校验、子装配透传、删除/重命名、离线创作、实例映射。
- `apps/studio/src/views/parts-library.ts`：Parts 编辑表单加入 `Installation interfaces` 段，命名后绑定锚点、可改绑与删除；接口错误就地显示且禁用 Publish，不会被其它字段输入意外清除；同名 partId 新版本预填上一版接口，避免升级静默丢失装配契约。
- `apps/studio/src/views/assembly-workspace.ts`：`Snap` 段的源/目标下拉优先展示模板声明接口（`src:` / `dst:` 值），选择后按映射后的节点与锚点执行 Align / Connect；保留裸 anchor 选项作为非实例零件的回退。
- `scripts/test/parts-ui.browser.mjs`：扩到 16 项断言，覆盖接口声明、非法名就地拒绝与 Publish 禁用、Snap 段展示声明接口；固定 1440×900，round4 16/16 通过，截图在 `.workbuddy/viewer-qa/parts-ui-round4/`。
- 视觉盲测两轮：第一轮 1 Blocker（接口区输入误清发布错误态，允许提交非法版本）已修并加断言；第二轮无 Blocker。剩余 Major 均为既有 Studio 问题（截图采样断层、升级入口可见性、pivot 文案破碎、版本错误与字段错位、树折叠结果不可见、模块默认版本即报错），不属于本次接口功能，仍是路线图未关闭项。

### 已完成：跨模块批量升级审查（2026-12-08）

- `packages/authoring/src/batch-upgrade.ts`：DOM-free 批量升级规则。`upgradableTargets()` 列出所有存在新版本的绑定；`previewBatchUpgrade()` 从同一份原始 draft 计算全部差异，检查外部父级引用与新增节点冲突，任一目标失败则整批拒绝；`rebindMany()` 全部预检通过后才一次提交节点、运动轨道与绑定。单测 6 项，覆盖升级目标筛选、汇总不改 draft、多实例原子应用、重复/未知目标、失败整体拒绝与外部父级保护。
- `part-bindings.ts` 导出 `effectiveOverrides()` 供批量路径复用，避免两套覆盖过滤规则。
- `apps/studio/src/store.ts` 新增 `upgradeParts()`，多个升级写入一个 undo 步骤，标签带实例数。
- 组装台树面板头新增 `Review upgrades (N)` 入口；原生 `<dialog>` 审查表用语义 `<table>`、`<th scope>` 与 `<label for>` 复选框。确认按钮、Scope 汇总与副标题随勾选实时变化；全部取消时禁用确认；表格显示展开节点 id 以便与场景树对照。
- `scripts/test/parts-ui.browser.mjs` 扩到 17 项断言，新增批量入口计数、审查表行数、安全动作默认焦点、勾选联动、应用与一次撤销；固定 1440×900，round9 17/17 通过，截图在 `.workbuddy/viewer-qa/parts-ui-round9/`。
- 视觉盲测五轮：从「确认按钮与结果数量不符」「Scope 不随勾选变化」「撤销承诺夸大」收敛到无 Blocker。剩余 Major 是既有 Studio 问题（入口视觉权重、右侧版本显示、toast 短暂、未勾选行对比度）与截图采样局限，不在本期范围。

### 已完成：批量升级的入口权重、就地核对与持久反馈（2026-12-08）

- 升级入口从拥挤的树面板头移到搜索栏下方的 `upgrade-bar`：可升级态显示数量与共同目标版本（`2 upgrades available · to 3.0.0`），并带 primary 的 Review 按钮；不再与三个图标按钮争宽度。
- 树行在实例根节点上加 `↑` 圆标（实心 accent，与隐藏态圆点靠形状区分），`treeLegend` 增加 `N upgradable` 条目，状态栏与图例都读同一份 `latest` 判断。
- 批量升级后自动选中第一个被升级实例的根节点并展开其祖先，右侧 `Part template` 段显示 `pinned @版本`、`Instance <id>`、`Outdated: pinned x, latest y`；撤销后同样保留选中，回退状态可就地核对。
- 结果改为常驻条（两行布局，文字不省略）：成功态 `✓ Upgraded qv20 → 3.0.0 · 1 upgrade left`，撤销态 `↶ Undid qv1 upgrade → back to 1.0.0`，都带 `Review remaining N` 与 `×`。去掉了与条重复的成功 toast。
- 审查表的未勾选行置灰并加 `Skipped` 标签与删除线；Cost 改为增量语义（`same node count` / `+1 node`）并补运动轨道数；确认键从破坏性红改为正向 primary。
- 浏览器回归扩到 17 项断言，round16 17/17；全量 test 564/564。

### 已完成：可读性与反馈收口（2026-12-08）

- 场景树默认宽 320 → 360 px，`min` 仍 300、视口下限 380；行内 occurrence 短码改为可收缩并加省略号（此前 `flex: none` 会把 `valvestem_01` 硬裁成 `valveste`）。短码本身仍是契约约定的 8 字符，完整 `assetNodeId` 在悬停 title。
- pivot 警告改为完整句子（`The pivot is not set, so the joint turns about the machine origin and will throw the part across the skid…`），状态徽标从 `unset · origin` 改为 `not set — at origin`。
- 零件库发布错误从表单底部移到顶部、紧邻 Part id / Version，无效字段同时聚焦并加红框，消除原先约 400 px 的错位。
- 批量审查表增加全选复选框（部分选中时 indeterminate）、`N of M selected` 计数，复选框用 `accent-color` 对齐主色。
- 接口文案英文化：规则层错误与界面提示不再中英混排；命名规则前置到接口区说明，`min-width: 0` 修复 grid 子项溢出导致的文字截断，错误出现时居中滚动到消息处。
- 发布表单：错误移至表单顶部紧邻 Part id / Version；「版本不可变」规则前置为一行提示；同名 partId 预填下一个可用版本；Publish 固定在面板底部，错误与提交同时可见。
- 审查表 `Cost` 改名为 `Changes` 并列出具体前后值（`part_root limits (0, 90) → (0, 120)`），由 `templateFieldChanges()` 逐节点比对 pivot/limits/signal/joint 生成；跳过行连同变更值一起灰化划线。
- 应用后撤销改为 primary、Review remaining 降为 ghost；撤销回执常驻并可再点 Review remaining。
- 浏览器回归扩到 18 项（含超长节点名极限态、版本预填、同批次撤销），round15 18/18；全量 test 565/565（含 `fieldChanges` 与接口英文断言）。
- 并行评审团四组：契约与渲染参数无 Blocker/Major；文档与安全维度 5 项 Major 已修（`studio.md` 树宽 320→360、路线图过期待办、`twinkit-project.md` 压力场/流场表述与 `/control` 描述、deploy README 补 `/control` 与 GET-only 入口）。
- 盲测 7 轮：首轮 1 Blocker（中文文案阻断）→ 逐轮修至无 Blocker；剩余 Major 为产品设计取舍（发布无二次确认、发布与 Add to assembly 主次）与既有全局问题。

下一步：无既定路线图项。剩余已知问题：检查器 NAME 在窄容器内截断、场景树垃圾桶图标无文字标签、发布成功仅 toast、右侧草稿面板底部被裁、发布无二次确认、结果条无 Redo。
