# TwinKit（TK）代码审查与项目分析

**审查对象**：`twinkit` @ `c962d15`（main）
**审查日期**：2026-12-08
**方法**：全仓静态阅读 + 实测验证（构建、类型检查、测试套件、针对性探针脚本、依赖/部署配置核对）
**范围**：`packages/*`（protocol / core / runtime / authoring / registry / mcp / viewport）、`apps/*`（registry / twin / studio / viewer）、`scripts/*`、`deploy/*`、CI 与文档

---

## 0. 基线实测结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | 11 个包逐个 `tsc -p tsconfig.json --noEmit` | ✅ 全部通过，0 错误 |
| 串行构建 | `pnpm -r --workspace-concurrency=1 build` | ✅ exit 0 |
| 并行构建 | `pnpm -r build`（CI 用的就是这个） | ⚠️ 首次 EBUSY 失败，重跑通过（见 M-1） |
| 测试套件 | `node --test --test-concurrency=1 …` | ⚠️ 549 tests / 546 pass / **3 fail**（见 H-1） |
| LLMS 文档同步 | `pnpm llms:check` | ✅ up to date（12 tools, 14 documents） |
| 打包体积闸门 | `pnpm bundle:check` | ✅ viewer entry 763 kB < 900 kB 预算 |

> 根 `package.json` 的 `typecheck` / `test` / `build` 脚本内部调用 `pnpm`，因此当 `pnpm` 不在 PATH 上（只装了 corepack）时，整条脚本链会先失败。这属于环境可复现性问题，见 M-2。

---

## 1. 总体判断

这是一份**明显高于平均水平的开源工程**。几个判断依据：

- **契约先行做得实**。`protocol` 是明确的叶子包，`authoring` 刻意 DOM-free，`apps → runtime → core → protocol` 的依赖方向在代码里没有被绕过。类型检查零错误不是偶然，是分层守住的结果。
- **文档不是装饰**。`ARCHITECTURE.md` 315 行写的是*设计取舍的理由*（为什么撤销用快照栈而不是逆操作、为什么拾取用射线而不是 GPU readback、为什么 `active_version` 可空），这种"记录为什么"的密度在开源项目里少见。`LESSONS.md` 40 KB 的踩坑记录同样是资产。
- **纪律性好**。全仓 `packages/ apps/ scripts/` 中 **TODO / FIXME / HACK / XXX 零命中**；无 `eval` / `new Function`；`postgres.ts` 全部 `$1` 参数化，无一处 SQL 拼接；子进程一律 `execFile(node, [...])` 数组传参，无 `shell: true`。
- **安全姿态是写进结构里的，不是写在文档里的**。Twin 的 `timingSafeEqual` 用 SHA-256 摘要做常数时间比较；`/telemetry`、`/reload`、`/present` 三个写 token 在启动时互相排斥校验；MCP 包内确实没有任何 PLC / OPC-UA / MQTT / 出站网络代码。
- **关键路径有真测试**。重载原子性、SSE 背压、WS 拒绝路径都有对应测试；遥测求解器"从授权变换重新求解而非累积"这一取舍，测试能验证其抗乱序能力。

**主要风险集中在三处**：声明的最低运行版本与测试套件的实际依赖不符（H-1）；有几个写入面绕过了项目自己制定的"写操作必须鉴权"规则（H-2、H-3、H-4）；以及"内存 store 是参考实现"这条承诺在 Postgres 上并不成立（M-3）。

---

## 2. 问题清单

严重性定义：**High** = 可导致数据损坏、安全边界失效或声明契约被破坏；**Medium** = 特定路径下行为错误或资源泄漏；**Low** = 质量问题、性能隐患、文档漂移。

### High

#### H-1 `engines.node: ">=22"` 是错误的下限，测试套件在 22.0–22.17 上必然失败

**位置**：`package.json:10`；`packages/core/test/assets.test.mjs:4`、`joint-controller.test.mjs:13`、`scripts/test/viewer-scene.test.mjs:3`

这三个测试文件直接 `import` 了 `.ts` 源文件：

```js
import { boundsCenter, boundsRadius, findAssetNode, resolveAssets } from '../src/assets.ts';
```

它们依赖 Node 内置的 TypeScript 类型剥离。该能力在 Node 22.18 / 23.6 才默认开启；在声明支持的 22.0–22.17 上会抛 `ERR_UNKNOWN_FILE_EXTENSION`。

**实测**（Node v22.15.0）：

```
$ node --test packages/core/test/joint-controller.test.mjs
# fail 1   TypeError: Unknown file extension ".ts"

$ node --experimental-strip-types --test packages/core/test/joint-controller.test.mjs
# pass 7   fail 0
```

CI 的 `actions/setup-node` 写 `node-version: 22`，会解析到最新的 22.x，所以 `pnpm test` 在 CI 上是绿的——**这恰恰是问题**：CI 绿灯掩盖了声明下限的失效。任何在 22.0–22.17 上 `git clone && pnpm test` 的贡献者或下游用户，会直接看到 3 个失败，且错误信息完全指不到根因。CI 里已有一句注释"type-stripping Node test runner used in packages/protocol"，说明团队知道这个依赖存在，只是没有把它落到版本约束上。

**影响**：`engines` 声明不可信；新人首次跑测试即失败；`pnpm test` 的绿色不代表声明的兼容范围。

**修复（二选一，推荐第一种）**：

```diff
- "engines": { "node": ">=22" }
+ "engines": { "node": ">=22.18" }
```

或让脚本不依赖默认行为：

```diff
- "test": "pnpm -r build && node --test …"
+ "test": "pnpm -r build && node --experimental-strip-types --test …"
```

建议同时在 CI 的 matrix 里加一个 `22.0` 的下限 job，让 `engines` 真正被测到。

#### H-2 `POST /motion` 无鉴权，可未授权改写场景姿态并启停 30 Hz 定时器

**位置**：`apps/twin/src/server.ts:671-673`（路由）、`:788-838`（处理器）

```ts
if (method === 'POST' && url.pathname === '/motion') {
  await this.motionControl(req, res);   // 没有任何 authorizeWrite
  return;
}
```

紧邻的 `/present`（`:687`）和 `/reload`（`:712`）都调用了 `authorizeWrite`。`motionControl` 内部会执行 `this.snapshot.runtime.poseNode(nodeId, value)`（`:813`）——直接写运行时场景图，并 `this.motionPlaying = true; this.startMotionTimer()`（`:829-830`）启动 30 Hz 广播定时器，随后 `this.broadcast()`（`:836`）把所有 SSE 订阅者带偏。

**影响**：在 `--host 0.0.0.0` 的部署下，任何能访问该端口的人都能改写孪生体的显示姿态，并反复启停定时器造成 CPU 抖动。它不触达设备（姿态是纯视觉态），但**破坏了项目自己声明的安全不变量**——`ARCHITECTURE.md` §11 与 `apps/twin/src/main.ts:15-24` 的注释都明确"写操作需要 token"。更值得注意的是：`README.md` 的 twin 端点列表里**根本没有 `/motion`**，所以这条无鉴权写路径既不在文档里，也不在鉴权矩阵里。

**修复**：

```diff
  if (method === 'POST' && url.pathname === '/motion') {
+   if (!authorizeWrite(req, res, this.writeAccess.present)) return;
    await this.motionControl(req, res);
```

（复用 `present` token 语义最贴近——组态预览，不触及业务状态。）同时补进 README 的端点表与 `.env.example` 的 token 说明。

#### H-3 MCP `resolveOutputDirectory` 先建目录后校验，符号链接可越界创建目录

**位置**：`packages/mcp/src/workspace.ts:444-459`

```ts
if (escapesRoot(path.relative(this.root, absolute))) throw ...;   // 只做字符串判断
await fs.mkdir(absolute, { recursive: true });                    // 已跟随链接创建
const real = await fs.realpath(absolute);
if (escapesRoot(path.relative(this.realRoot, real))) throw ...;   // 太晚了
```

字符串层面过不了 `../` 检查，但 `mkdir -p` 会跟随 workspace 内已存在的符号链接/junction。子审查已用 junction 实测复现：workspace 内放 `escape -> %TEMP%\tkverify`，调用 `resolveOutputDirectory('escape/nested')` 返回拒绝值，但外部 `tkverify\nested` **已经在磁盘上被创建**。

**影响**：沙箱边界被穿透，产生越界目录创建副作用。函数随后抛错，调用方拿不到路径，所以不是"任意文件写入"，但已足以让"文件访问被限制在 workspace 内（含符号链接）"这条 `ARCHITECTURE.md` §9 的安全声明不成立；且这条路径服务于处理不可信 STEP 文件的子进程。

**修复**：自顶向下逐级解析，每级都 `realpath` 后再 `mkdir`；最简版本是先 `realpath` 最近的存在祖先，确认仍在根内，再 `mkdir`，最后再 `realpath` 复核一次并在越界时清理已建目录。

#### H-4 CAD 转换服务无鉴权，且被 nginx 以 64 MB / 900 s 直接暴露到公网

**位置**：`scripts/convert-http.mjs:287-360, 401`；`deploy/nginx/twinkit-api.conf:27-38`

转服务默认只绑 `127.0.0.1`（这是对的），但参考部署把整个路径代理出去了：

```nginx
location /twinkit/api/convert/ {
    client_max_body_size 64m;
    proxy_pass http://127.0.0.1:8793/;
    proxy_read_timeout 900s;
}
```

而 `convert-http` 侧没有任何 bearer 校验，CORS 为 `*`。任何人可提交 64 MB 文件触发单并发、CPU 密集的 `step2glb`（OpenCASCADE WASM 三角化）。

**影响**：参考部署下这是一个零成本的资源耗尽入口，同时会向 `assets/` 写入内容。注释写的是"Only the service listens on loopback; nginx is the sole public ingress"——即暴露是**有意为之**，但配套鉴权缺失。

**修复**：加与 registry 一致的 bearer token（同样用摘要 + `timingSafeEqual`）；CORS 显式白名单；对 `/convert` 加每 IP 限流与队列长度上限，并在队列满时返回 429 而非静默排队。

#### H-5 `isStale()` 会被"未绑定信号"的帧刷新，且 `stop()` 后仍可写入场景

**位置**：`packages/runtime/src/telemetry.ts:185`（早于 `:187` 的 unmatched 分支）、`:226`（`stop()` 无状态检查）、`:206`（`connect` 后旧 source 回调仍可达）

```ts
this.counters.lastFrameAt = this.now();   // :185 —— 在判断"这一帧有没有动到任何节点"之前
if (moved.length === 0) {
  this.counters.unmatched += 1;           // :187
  return undefined;
}
```

子审查实测：一个无人绑定的信号（`applied=0`）就能让 `isStale()` 从 `true` 翻成 `false`。这正好发生在最需要报警的场景——网关还在发数据，但没有一个信号对得上，看板却显示"数据新鲜"。

第二处：`stop()` 只 `disconnect()` + 置状态 `closed`，而 `ingest()` 入口没有状态检查，实测 `stop()` 之后仍会 `applied+1`；`connect()` 切换 source 时，旧 source 的在途回调同样能挤进新链路。

**影响**：新鲜度语义被污染（`ARCHITECTURE.md` §10 第 4 条明确要求"'没有数据'与'数据停止'要区别于 0°"）；关闭后的写入会污染审计与回放。

**修复**：

```diff
- this.counters.lastFrameAt = this.now();
+ if (this.statusValue === 'closed') return undefined;   // ingest 入口
  ...
+ if (moved.length > 0) this.counters.lastFrameAt = this.now();
```

并让 `isStale()` 同时考虑 `status !== 'open'`。

---

### Medium

#### M-1 并行 `pnpm -r build` 存在 draco 拷贝竞态（Windows 实测命中）

**位置**：`scripts/copy-draco-decoder.js:23, 34-43`

`TARGETS = ['apps/studio/public/draco', 'apps/viewer/public/draco']`，而 studio 和 viewer 两个包的 `build` 脚本都调用同一个脚本。`pnpm -r build` 默认并行，于是两个进程同时向 `apps/studio/public/draco/draco_wasm_wrapper.js` 写入。

**实测**：本机并行构建第一次失败（`EBUSY: resource busy or locked`，源与目标同一文件），重跑通过；串行 `--workspace-concurrency=1` 稳定 exit 0。CI 跑的正是 `pnpm build`（并行），Windows job 存在同类风险。

**影响**：概率性构建失败，表现为与本次改动无关的红灯。

**修复**：让拷贝只由各自 app 负责自己那份（脚本接受 `--target` 参数），或把 draco 拷贝收敛成一个独立的 workspace 包 `@twinkit/draco-assets`，让两个 app 声明 `<` 依赖它。

#### M-2 根脚本硬依赖 PATH 中的 `pnpm`，corepack 环境不可复现

**位置**：`package.json:13-15` 等所有 `pnpm -r …` / `pnpm --filter …` 脚本

本机只装了 corepack、`pnpm` 不在 PATH 时，`corepack pnpm typecheck` 会进到脚本内部再报 `'pnpm' is not recognized`。CI 与文档都假设 `pnpm` 已全局可用。`packageManager: "pnpm@9.15.0"` 已经声明了版本，却仍要求手工安装。

**修复**：文档明确要求 `corepack enable`，或在 README 的快速开始里加上这一步。

#### M-3 Postgres store 的 `list()` 排序与内存 store（"参考实现"）不一致

**位置**：`packages/registry/src/postgres.ts:58, 89`；`packages/registry/src/memory.ts:71, 74`；`sql/schema.sql:15`

```ts
// postgres.ts:89
'SELECT assembly_id, active_version, updated_at FROM assemblies ORDER BY updated_at DESC'
// :58 —— publish 只 INSERT assemblies，ON CONFLICT DO NOTHING
'INSERT INTO assemblies (assembly_id) VALUES ($1) ON CONFLICT (assembly_id) DO NOTHING'
```

`updated_at` 有 `DEFAULT now()`，只在装配**首次**出现时赋值；`publish` 之后不更新，只有 `activate` 会 `SET updated_at = now()`（`:159`）。

内存 store 则不同：`updatedAt: record.publishedAt`（`:71`）取的是**最新版本的发布时间**，并按它排序（`:74`）。

**影响**：给一个已存在的装配发布 v2 后，内存 store 把它顶到列表首位，Postgres 让它留在原位。`ARCHITECTURE.md` §7 写明"内存 store 是参考实现，两者不一致时它对"。这就是一处不一致，且发生在最常用的"发布新版本"路径上。子审查还补充：多实例并发下 `bigserial` 的 `seq` 也保证不了与内存 `++sequence` 相同的全局单调可见性。

**修复**：发布成功后同一条语句或 CTE 里 `UPDATE assemblies SET updated_at = now()`，让两边都以"最新版本发布时间"为排序键；并把这个不变量写进 `schema.sql` 注释。

#### M-4 Studio 卸载只摘 DOM，从不销毁 Stage，回调随挂载次数累积

**位置**：`apps/studio/src/views/assembly-workspace.ts:4487-4496`；`apps/studio/src/main.ts:158, 178`；`packages/viewport/src/stage.ts:1821`

```ts
return () => {
  document.removeEventListener('keydown', onKey);
  unsubscribe();
  if (motionUi.frame !== 0) cancelAnimationFrame(motionUi.frame);
  motionUi.frame = 0;
  motionUi.playing = false;
  viewport?.element.remove();   // 只摘元素
};
```

视口单例在 `main.ts` 被跨路由复用，而 `Stage.destroy()`（`packages/viewport/src/stage.ts:1821`，负责 `loop.stop()` 与 GPU 资源释放）在整个 Studio 生命周期内**没有调用点**（`grep` 仅命中 `viewport.ts:445` 的 override 定义本身）。`onCardsChange` / `onSelect` / `onNodePlace*` 等回调（`assembly-workspace.ts:708-750`）是闭包在视图实例上的，每切一次 Assembly ↔ Assets 就叠加一层。

**影响**：多次路由往返后，单次交互会触发 N 份渲染/检查器刷新；渲染循环在路由离开后仍在跑。属于慢性性能退化 + 资源泄漏。

**修复**：卸载时 `loop.stop()` 并把视口放回隐藏容器（不要 `remove`），重新挂载时重绑回调；或让 `main.ts` 的视口生命周期与路由一致，路由离开即 `Stage.destroy()`。

#### M-5 撤销栈不持久化，但删除确认文案承诺了 Ctrl+Z 可恢复

**位置**：`packages/authoring/src/workspace.ts:414-428`（`toJSON` 不含 `history`）、`:119`（`fromJSON` 新开空 `DraftHistory`）；承诺文案在 `apps/studio/src/views/assembly-workspace.ts:456-457`

`toJSON()` 持久化 `schemaVersion / activeId / parts / documents[{id, baseline, draft, bindings}]`——没有 `history`。刷新页面后 `canUndo` 恒为 `false`。

**影响**：一个几百节点的工程，误删零件后刷新页面，删除对话框里承诺的撤销路径就永久消失了。文档 §8 说"历史属于文档"，但只覆盖了*同一会话内切换文档*，没覆盖"页面重载"。这是文档承诺与实现之间的一处真空。

**修复**：持久化最近 N 步历史快照（体积可控），或至少在卸载/误删路径上提供"从 baseline 恢复"的出口，并把删除确认文案改成不越界的表述。

#### M-6 "权威 Schema" 从未被执行，校验器是第二份独立实现且已漂移

**位置**：`packages/protocol/schemas/assembly-definition.schema.json:4`（`additionalProperties: false`）、`packages/protocol/src/validate.ts:389-397`、`packages/protocol/test/assembly-definition.test.mjs`

实测（基线 `{assemblyId, version, nodes:[{id, assetId, transform}]}`，`ok = true`）：

```
unknown root field         -> true      ← schema 说 false
unknown node field         -> true      ← schema 未声明 additionalProperties
two non-fixed constraints  -> true      ← 语义歧义（见 M-7）
revolute without limits    -> true      ← 与 schema 一致（limits 本就可选）
duplicate node ids         -> false     ← 正确
```

`validate.ts:9` 的注释声称"规则只实现一次"，实际上 Schema 是另一份规则，二者在根级封闭性上已经相反。`docs/guide/viewer-plan.md:13` 还专门引用 `additionalProperties: false` 作为"不能读一个不存在的字段"的论据——按代码实际行为，运行时是允许未知字段通过的。

而 `protocol` 的测试只断言了 Schema 的几个字面值（`required`、`enum`、`pattern`），从未用 Schema 去校验任何文档，也没有 ajv 依赖。

**影响**：`ARCHITECTURE.md` §6 与 README 都说这份 Schema 是权威契约，但它既不被执行也不被验证。手写文档与代码行为分叉是迟早的。

**修复**：引入 `ajv`（或 `@hyperjump/json-schema`）在测试里做**双向一致性测试**：Schema 接受的文档校验器必须接受，反之亦然；未知字段策略二选一并两边对齐。这比再加一条人工断言值钱得多。

#### M-7 一个节点可声明多个活动约束，`findJointConstraint` 静默取第一个

**位置**：`packages/protocol/src/validate.ts:389-397`；消费方 `findJointConstraint`

实测 `two non-fixed constraints -> true`：校验器允许一个节点同时挂 `revolute` 和 `prismatic`，而求解器只取第一个，另一个永久被忽略且无任何告警。

**影响**：作者在 Studio 里加了第二个关节，导出成功、发布成功、运行时只动一个方向，且没有诊断信息。这正是 `preflight` 声称要拦截的"静默错误"类别。

**修复**：校验器拒绝"每个节点最多一个非 `fixed` 约束"，并在 `preflight` 里给出带 JSON path 的 warning（沿用既有 `path` + stable `code` 的约定）。

#### M-8 遥测时间戳相等时后到者被无条件接受，且无时钟回拨恢复

**位置**：`packages/runtime/src/telemetry.ts:165`

```ts
if (previous !== undefined && payload.ts < previous) { /* stale */ }
```

`<` 而非 `<=`，实测 `ts` 相等的两帧（10 和 20 两个值）都会被 apply，结果取决于到达顺序，且回调收不到任何淘汰信号。另外，生产者时钟回拨后所有帧会永久落进 stale 分支，没有基线重置。

**修复**：改 `<=`；并在 `ts` 相比上次倒退超过阈值时重置基线并上报一次事件，而不是静默丢弃到天荒地老。

#### M-9 Twin CORS 恒为 `*`，`allowOrigin` 从未接线

**位置**：`apps/twin/src/server.ts:372, 525`；`apps/twin/src/main.ts`（无 `allowOrigin` 传参）

`this.origin = options.allowOrigin ?? '*'`，而 `main.ts` 从头到尾没有传 `allowOrigin`，也没有读 `TWIN_ALLOW_ORIGIN`。于是任意网页都能从浏览器向 twin 发起 `/control`。

**影响**：`ARCHITECTURE.md` §11 的"零信任控制链"在浏览器侧被 CORS 这一层削弱；token 校验仍在，但跨站发起的请求面不必要地变宽。

**修复**：接入 `TWIN_ALLOW_ORIGIN`，默认只允许同源；启动时非 loopback 监听 + `*` 的组合直接拒绝。

#### M-10 `/metrics` 与 `/health` 在鉴权之前返回；registry token 用 `!==` 明文比较

**位置**：`packages/registry/src/http.ts:144-173`（早于 `:175` 的 token 检查）、`:177`；`apps/twin/src/server.ts:565`

registry 的 README 写"除 `/health` 外全部需要 token"，实际 `/metrics` 也在豁免之列，与文档相反。`/metrics` 泄露节点/请求/错误计数，`/health` 泄露 store 名。另外 `header !== \`Bearer ${options.token}\`` 是全串明文比较（时序侧信道，token 熵高时实际风险很低，但与 twin 侧 `timingSafeEqual` 的做法自相矛盾）。

**修复**：`/metrics` 移进 token 之后（或改用独立 metrics token）；token 比较统一走摘要 + `timingSafeEqual`；顺带把 README 的措辞改成与实现一致。

#### M-11 `REGISTRY_TOKEN` 未设时服务以完全开放姿态启动

**位置**：`apps/registry/src/main.ts:118, 143`

```ts
...(process.env.REGISTRY_TOKEN ? { token: process.env.REGISTRY_TOKEN } : {}),
if (process.env.REGISTRY_TOKEN) process.stdout.write('bearer token required (except /health)\n');
```

未设 token 时只打印一行日志，然后全站开放。容器部署有 `${REGISTRY_TOKEN:?}` 兜底，但裸机 `systemd` 路径没有。

**修复**：非 loopback 监听且未设 token 时直接拒绝启动（fail-closed），与 twin 对写 token 的态度保持一致。

#### M-12 README（中英双份）把 MCP 工具数写成 11，源码实际注册 12

**位置**：`README.md:113`、`README.zh-CN.md:140`；`packages/mcp/src/tools.ts`（12 处 `server.registerTool`）；`pnpm llms:check` 输出 `12 tools`

这是文档漂移的实证——`build-llms.js` 已经能算出 12，但两份 README 都是手写 11。

**修复**：README 的工具数改由 `build-llms.js --check` 校验，或干脆不在 README 里写死数字。

---

### Low

- **L-1 WS 服务器忽略分片**（`scripts/lib/ws-server.js:64, 91, 194-205`）。`fin` 解析后未使用，`client.send()` 也没有分片路径。真正的 RFC 6455 客户端（浏览器 `send` 大消息）会触发分片，当前实现把每片当独立消息，ping 夹在分片中间会打乱顺序。对 mock 网关影响有限，但它是"零依赖 RFC 6455 服务器"这一声明的实际缺口。
- **L-2 Postgres `list()` 是 N+1**（`postgres.ts:88-113`）。每个装配 2 条查询，可用单条 `LATERAL` 合并。
- **L-3 每帧分配与 O(n) 查找**。`packages/core/src/pose.ts:128-129`、`runtime/src/index.ts:179`（每条遥测全量 `filter` 场景反查信号）、`core/src/index.ts:57`。建议在构建期建立 `signal → node` 索引，并把每帧矩阵的临时数组改为可复用缓冲。
- **L-4 `backoffDelay` 依赖 `Math.min` 兜住指数溢出**（`telemetry.ts:299`）。行为正确但靠巧合，建议显式 `Math.min(cap, min * 2 ** Math.min(index, 30))`。
- **L-5 `classifyView` / `handoffBlend` 静默吞掉非法半径**（`handoff.ts:108, 128`）。`Math.max(radius, 1e-6)` 会把 `radius <= 0` 或 NaN 变成微米级阈值；实测 `classify(1e9, NaN, 'micro')` 返回 `'micro'`。应抛错而非猜测。
- **L-6 中文文案硬编码进英文 UI**（`apps/studio/src/render/viewport.ts:352, 354`：`"至少需要一个样本"`、`"当前视口没有可见零件"`）。其余界面全英文，缺乏 i18n 收口层。
- **L-7 MCP `workspace.reload()` 是死代码**。`twinkit_convert_step` 转换后写入共享 workspace，但从不 `reload()`，HTTP 模式下转换完的资产在 `open_assembly` 里仍报 `missing-asset`，需重启进程。
- **L-8 损坏 `localStorage` 被静默丢弃并新建空文档**（`apps/studio/src/store.ts:84-91` 的 `readJson` 吞掉 `JSON.parse` 异常 → `:107-112` 回落为全新文档）。用户不会知道原文档已经丢了，控制台也没有一行记录。与"损坏数据应被报告而不是静默处理"的整体姿态不一致。
- **L-9 每步撤销克隆两份完整草稿**（`workspace.ts:323` 先 `structuredClone`，`history.ts:90` 再 `clone` 一次）。节点上千、带运动关键帧时，100 步撤销栈可达数十 MB。
- **L-10 空 `nodes` 数组通过校验**。运行时渲染出空场景，正是 `open_assembly` 用 `ready:false` 想避免的观感。
- **L-11 manifest 问题的可见性依赖库是否为空**。`catalogIssues` 只在"库完全为空"的空态里被逐条渲染（`apps/studio/src/views/asset-library.ts:605-617`）；当库非空、只是某一个 manifest 坏掉时，只有启动时一条 toast 显示**第一条** issue（`apps/studio/src/main.ts:343-344`），其余问题再没有入口。
- **L-12 `/jobID` 错误信息回显内部路径**（`scripts/convert-http.mjs:357-359`）。

---

## 3. 值得保留的做法

不是客套，这几处是**结构性的正确**，改动时应当保护：

1. **重载真原子**。`apps/twin/src/server.ts:963-1009` 先把新定义构建成候选并校验，失败走 422 且旧 scene 继续服务；`sceneId` 未变时连位姿都不重置。测试覆盖了缺 GLB 与哈希不符两条失败路径。这是"坏发布不能弄瞎运行中的孪生体"的完整落地。
2. **SSE 背压是跳帧而不是排队**。`frame-fanout.ts:76-117` 在拥塞时只在 `drain` 补当前帧，心跳也跳过，`skipped` 计数可观测。这是正确的取舍——排队在实时画面里只会让延迟单调增长。
3. **求解器从授权变换重解，而非累积**。`poseJointWithConstraint` 让乱序帧和重放都不产生漂移，因此同一函数既能服务实时流也能服务 agent 的 `set_joint`。这个统一是设计能力，不是巧合。
4. **写 token 的启动期互斥校验**。`main.ts:80-113` 强制 telemetry / reload / present / control / registry 各 token 互不相同，把配置错误挡在启动而不是攻击面。
5. **校验报告带 JSON path 与稳定 code**（`ValidationIssue`）。`nodes[1].transform.rotation` + `invalid-quaternion` 这种组合，是"模型/人才能修"的前提。
6. **`limits` 反向会被拒绝**。实测 `[90, 0]` → `valid = false`，这类边界没被放过。
7. **零 TODO 债务 + 类型全绿**。这说明团队在合并前是有纪律的。

---

## 4. 建议的整改顺序

**第一梯队（半天内，先做）**

1. H-1：修 `engines`，加一个 22.0 的 CI 下限 job。这是唯一"CI 绿但用户红"的项。
2. H-2：`/motion` 加鉴权 + 补文档 + 补 `.env.example`。
3. M-1：draco 拷贝去竞态，消掉概率性构建红。

**第二梯队（1–2 天，安全边界收口）**

4. H-3：`resolveOutputDirectory` 改成逐级 `realpath` 校验。
5. H-4：convert 服务加 bearer + 限流，CORS 白名单。
6. H-5 + M-8：遥测状态机（`closed` 守卫、`lastFrameAt` 只在 `applied>0` 时更新、`<=` 比较、时钟回拨重置）。
7. M-9 / M-10 / M-11：CORS 接线、`/metrics` 进鉴权、token 比较统一常数时间、裸机 fail-closed。

**第三梯队（契约与一致性）**

8. M-6 + M-7：引入 ajv 做双向一致性测试，消灭"权威 Schema 从不执行"；校验器拒绝多活动约束。
9. M-3：Postgres 发布时刷新 `updated_at`，恢复"内存 store 是参考实现"的承诺。
10. M-12：README 工具数改由脚本校验。

**第四梯队（体验与性能）**

11. M-4 / M-5：Studio 视口生命周期与撤销持久化。
12. L-1…L-12：按触及频率排。

---

## 5. 一句话结论

TK 的**设计判断**（契约单一、设计/运行时隔离、只读传输、快照式撤销、原子重载）比它的**执行细节**更成熟；当前的距离主要不在架构，而在"声明的边界没有被逐条验证"——`engines` 声明没被测、Schema 声明没被执行、"写操作需鉴权"没被穷举、"内存 store 是参考"没被对照测试。把这些声明补上对应的自动化校验，这个项目的可信度会从"读起来很扎实"变成"验证过很扎实"。

---

## 6. 修复记录（`fix/review-findings`）

第一至第三梯队已实施，第四梯队（Studio 生命周期 / 撤销持久化 / i18n）留待单独一轮——那部分需要浏览器验证，不适合和协议、服务端改动混在一次审查里。

| 编号 | 状态 | 落地内容 | 验证 |
| --- | --- | --- | --- |
| H-1 | ✅ | `engines.node` → `>=22.18`；新增 `node-floor` CI job 在声明下限上跑三个类型剥离测试；CI 注释改为解释为什么是这个版本 | 本机 22.15 上加 `--experimental-strip-types` 后 580/580 通过 |
| H-2 | ✅ | `POST /motion` 接入 `TWIN_MOTION_TOKEN`（未设则保持开放，因为只读 viewer 要靠它播放动作剪辑；设了则强制）；补进 README / twin README / `/` 路由表 / 部署指南 | `twin-motion-broadcast.test.mjs` 新增 401/200 两条断言 |
| H-3 | ✅ | `resolveOutputDirectory` 改为从 `realRoot` 逐段 `lstat`，遇到符号链接直接拒绝，只创建已证明在根内的目录 | `workspace.test.mjs` 新增 junction 逃逸测试（Windows 用 junction，其他平台用 dir symlink），并断言外部目录**没有**被创建 |
| H-4 | ✅ | `convert-http` 支持 `CONVERT_TOKEN`（摘要 + `timingSafeEqual`，构造期校验 32–256 字符）；`/health` 之外全部鉴权；`CONVERT_MAX_QUEUE` 队列上限在读 body 前返回 429；CORS 补 `authorization`；Studio 侧读 `VITE_CONVERT_TOKEN` 并附带 Authorization；nginx 与部署指南说明该路径必须配 token | `convert-http.test.mjs` 新增 token 门禁、弱 token 拒绝、满队列 429 三组断言 |
| H-5 / M-8 | ✅ | 遥测链路：`closed` 后 `ingest` 直接丢弃；`lastFrameAt` 只在 `applied > 0` 时更新（与 `apps/twin` README 已声明的规则对齐）；`ts` 相等计为 `duplicate` 并丢弃；超过 `staleAfterMs` 的回退视为时钟重置并重建基线，新增 `clockResets` 计数 | `telemetry.test.mjs` 新增 4 个测试，覆盖未绑定信号、等值时间戳、关闭后写入、时钟重置 |
| M-1 | ✅ | `copy-draco-decoder.js` 接受 `--target`，Studio 与 Viewer 各自只写自己的 `public/draco`；无参数时仍顺序拷两份（手动/测试路径） | 并行 `pnpm -r build` 连跑 3 次，0 次 EBUSY（修复前首次即失败） |
| M-2 | — | 未改代码：README 已说明 `pnpm` 前置，`corepack enable` 建议保留为文档事项 | — |
| M-3 | ✅ | Postgres `updated_at` 改为始终等于**当前生效版本**的 `published_at`（与内存 store 的 `updatedAt` 定义一致）：发布只在首个版本（`active_version IS NULL`）时写入；`activate` 写被激活版本的 `published_at` 而非 `now()` | 新增 `packages/registry/test/parity.test.mjs`：同一场景跑两个 store 并比对观测结果 |
| M-6 | ✅ | 校验器在 root / node / transform / constraint / motion / track / keyframe 七个层级改为封闭（`unknown-field`）；Schema 补上缺失的整个 `motion` 分支；导出四组 key 常量，新增 `schema-parity.test.mjs` 断言"校验器接受的字段集 == Schema 声明的字段集" | `schema-parity.test.mjs` 4 个测试 |
| M-7 | ✅ | 一个节点声明多个非 `fixed` 约束时拒绝，报 `multiple-active-constraints`（`fixed` + 一个活动约束仍合法） | 同上，含正反例 |
| M-9 | ✅ | Twin 接线 `TWIN_ALLOW_ORIGIN`；启用 `/control` 且监听非 loopback 却仍用 `*` 时，启动打印一次告警 | 手工检查启动输出 |
| M-10 | ✅ | Registry bearer 改为摘要 + `timingSafeEqual`；`/health` 与 `/metrics` 明确作为豁免并写进 README、部署指南与启动日志（代码注释说明为什么扫描端点不能要求 token） | `registry/test/http.test.mjs` 全绿 |
| M-11 | ✅ | `apps/registry` 在未设 `REGISTRY_TOKEN` 且绑定非 loopback 时拒绝启动（fail-closed） | 构造式检查（`main.ts` 无单测入口） |
| M-12 | ✅ | 两份 README 的工具数改为 12，中文版补上遗漏的 `draft_view_intent`；`llms:check` 通过 | `pnpm llms:check` |

**最终验证**：全量构建 exit 0（并行 3/3 无竞态）→ 11 个包 `tsc --noEmit` 全绿 → 580 个测试全绿 → `llms:check`、`bundle:check` 通过。

### 修复过程中发现的一处认知修正

M-3 的第一版修复是错的，值得记下来：我按"`updatedAt` = 最新发布时间"去改 Postgres，结果测试立刻失败——因为**内存 store（文档指定的参考实现）用的是当前生效版本的发布时间**。这正好演示了 `ARCHITECTURE.md` §7 那条规则的价值：当两个 store 不一致时，不该猜哪个语义"更合理"，而应回到参考实现。最终改动是把 Postgres 对齐到内存语义（发布一个等待激活的版本**不**改变排序键），并让 `activate` 写入被激活版本自己的时间戳，而不是 `now()`。

顺带发现 `pg-mem` 的两个限制，已写进测试注释：`now()` 只有秒级精度；不支持 `UPDATE ... FROM` 与 `UPDATE` 表别名。前者决定了测试里必须有 1.1 s 间隔，后者决定了实现用标量子查询而不是 join。

### 第四梯队修复记录（2026-12-11）

动手前逐条核实了报告里的论断；两处描述与实际代码不符，因此按事实修正，而不是照描述改代码：

- **M-4 的「回调随挂载次数累积」不成立**。`assembly-workspace.ts` 对 `onSelect` / `onNodePlace*` 等一律是赋值，不是 `addEventListener`；重新挂载会覆盖旧闭包。真实问题是 `viewport.element.remove()` 只摘 DOM，`AnimationLoop` 仍以 60 fps 遍历场景并提交绘制。修复：`Stage.suspend()` / `resume()` 启停循环（幂等，不销毁设备与 GLB），Assembly 卸载时 suspend、`ensureViewport` 重挂时 resume。
- **L-7 的「转换后资产在 `open_assembly` 里报 missing-asset」不成立**。`twinkit_convert_step` 调用 `workspace.registerAssetFile()`，后者经 `registerAssetDocument()` 立即写入 `this.assets`；`openAssembly` 用 `this.listAssets()` 构建 runtime，因此无需 `reload()`。`reload()` 仍是死代码，但**不应**在转换后调用：它会重建索引并清空 `warnings` / 保留 sessions 的旧快照，反而可能让刚注册的资产与已打开会话不一致。

本轮落地：

| 编号 | 状态 | 落地内容 | 验证 |
| --- | --- | --- | --- |
| M-4 | ✅（修正后） | `Stage.suspend()/resume()`；Studio 卸载暂停、重挂恢复；不销毁共享视口 | 11 包 typecheck 全绿 |
| M-5 | ✅（限定承诺） | `WorkspaceRecovery`：破坏性编辑（remove/removeMany/clearNodes）把被替换的 draft 作为 `recovery` 写入 mirror；`fromJSON` 把它 `seed` 成唯一 past 步骤，使用一次即消费。后续非破坏性编辑会清掉它，避免跨会话多撤销一步 | `workspace.test.mjs` 三个新测试 + `history.test.mjs` 的 seed 测试 |
| L-4 | ✅ | `backoffDelay` 在求幂前封顶指数，不再靠 `Math.min` 吞掉 `Infinity` | `telemetry.test.mjs` 新增大 attempt 断言 |
| L-5 | ✅ | `classifyView` / `handoffBlend` 拒绝非有限或 `<= 0` 的半径；viewer 的 `sceneRadius()` 对退化包围盒回退 1 m | `handoff.test.mjs` 改断言 |
| L-6 | ✅ | Studio 视口两个中文错误改为英文；接口错误分类正则去掉 `版本` | 全仓 `apps/studio/src` 仅余一处中文代码注释 |
| L-10 | ✅（运行时侧） | 协议层**不能**拒绝空 `nodes`（Studio 每个新文档都是空的，`fromJSON` 要用同一校验器读回）；改由 `open_assembly` 对空装配返回 `ready: false` 并给 warning | `server.test.mjs` 新测试 |
| L-12 | ✅ | `friendlyError` 对 `repoRoot`、Windows 绝对路径与 Unix home 路径脱敏，保留文件名 | `convert-http.test.mjs` 新测试 |

**验证**：11 包 typecheck 全绿；构建全绿（viewer 因沙箱批量删除保护，用 `--emptyOutDir=false` 构建）；全量 **585/585** 测试通过（比上一轮 +5）。

### 第五梯队修复记录（2026-12-11，续）

| 编号 | 状态 | 落地内容 | 验证 |
| --- | --- | --- | --- |
| L-1 | ✅ | `MessageAssembler` 按 RFC 6455 重组 continuation 帧；控制帧可插入分片中间、不可被分片；拒绝孤立 continuation / 分片被打断 / 保留 opcode / 超长控制帧 | `ws-server.test.mjs` 新增 3 项 |
| L-9 | ✅ | `DraftHistory.recordOwned()` 接收已分离的快照，撤销不再二次克隆；可恢复编辑仍单独克隆一份给 mirror | `history.test.mjs` 新增 1 项；基准 1000 节点 13.54 → 9.02 ms/edit（约 -33%） |
| L-11 | ✅ | 非空库也有常驻 `⚠ N library issues — review` 入口；报告用原生 popover，含 Close、二级折叠详情与「Copy rebuild command」；启动时 Assets 页不再弹冗余 toast | 新 `asset-issues.browser.mjs` 4/4；9 轮固定截图 + 独立盲测，记录见 `.workbuddy/viewer-qa/asset-issues-QA.md` |
| M-2 | ✅ | README 中英双份 Quick start 补 `corepack enable`，说明根脚本内部调用 `pnpm` | `llms:check` 重建通过 |
| L-7 | ✅（澄清） | `TwinWorkspace.reload()` 保留，补 JSDoc 明确「转换路径已即时索引，不要在转换后调用」 | 纯文档 |

L-11 的 UI 盲测共 9 轮：从 1 Blocker 收敛到本轮引入项无 Blocker；持续被指出的卡片 Remove 作用域、名称截断、次级文字对比度属既有 Studio 全局问题，不计入本项。第 1 轮「被拒资产仍可 Add」为误判——被拒的是注入的 `broken_asset`，按设计不进 catalog，右侧可 Add 的是另一件健康资产。

### 第六梯队修复记录（2026-12-12）

用户指定"收口 L-2 查询优化"后单独推进。本机无 `psql`/`docker`、127.0.0.1:5434 连接被拒，因此按"能验证的验证、不能验证的如实标注"执行。

| 编号 | 状态 | 落地内容 | 验证 |
| --- | --- | --- | --- |
| L-2 | ✅（结构）/ ⚠（性能） | `PostgresRegistryStore.list()` 从 1+3N 条查询合并为**单条** `JOIN assembly_versions … GROUP BY`：每装配返回 versions/seqs/node_counts/published_ats 四个数组，active version 解析、脏指针回退、updatedAt 口径与排序全部在 JS 中完成，与 memory 参考实现逐场景对齐。未用 LATERAL/窗口函数（pg-mem 不支持），改用任何支持 `array_agg` 的引擎都能跑的写法 | 新增 3 测试：`postgres.test.mjs` 用记录型 Queryable 断言**任意目录规模下只发 1 条语句**；N=20 规模断言 active 指针与最早版本两条解析路径的 nodeCount；updatedAt 与排序口径。**查询次数 61 → 1（N=20，与引擎无关的结构性收益）**；性能毫秒数需在真实 Postgres 上重测，本轮未验证 |
| L-2 附带 | ✅ | 独立评审核出 latent drift：`assemblies.updated_at` 只在首版发布时写入，而 publish 从不设置指针，导致第二版（等待激活）发布后 active 仍 v1、列值却是 v2 的时间——列表里旧生效文档看起来被更新。`list()` 改为取**生效版本自身的 published_at** 作为 updatedAt（与 memory 一致），并按它排序 | 新测试断言"等待中的 v2 不得让 v1 升到列表顶部"；独立评审两轮（首轮 2 Major + 1 Minor，修复后复审 A–G 全场景一致） |

关键工程判断：不迁就 pg-mem 的类型推断缺陷（`jsonb_array_length` 在 `array_agg(…)[1]` 上被误判为 integer）而扭曲 SQL；把聚合保持在每行上（`array_agg(jsonb_array_length(definition->'nodes'))`），使同一条语句在 pg-mem 与真实 Postgres 都可执行，语义判定交给 JS。

### 仍未处理（明确保留）

- **L-2 性能基准**：查询次数已结构性消除，但 47.79 ms 的真实耗时对比需在**真实 Postgres** 上重测（本机无 psql/docker/5434），本轮未验证；pg-mem 不能作为基准（自定义 `jsonb_array_length` 掩盖差异）。
- **L-3**：`findNodesByBinding` 每次 `scene.filter` + `constraints.some`，`poseJointWithConstraint` 每次分配临时数组。索引化要改 `TwinRuntime` 的公开缓存失效语义（scene 可变），风险高于收益；需要真实高帧遥测基准后再决定。
- 第四梯队遗留的 M-2 / L-7 已在上表关闭；其余 Low 项无残留。
