# 教训

这些不是风格指南，是构建 TwinKit 过程中**真实踩过**的坑。每条都记三件事：症状、原因、现在的做法。
下次遇到相似现象，先在这里找一遍。

---

## 一、验证脚本会骗人

**1. `addInitScript` 每次导航都执行**
症状：无头测试报"刷新后草稿丢失"，查了两轮代码都不是。
原因：`page.addInitScript(() => localStorage.clear())` 在**每次**导航（包括 `reload`）前都跑，刷新当然为空。
做法：需要一次性初始化时，用 `sessionStorage` 标记；或者干脆依赖新 context 本来就是空存储。

**2. 测试跑在旧构建上**
症状：改了代码，浏览器里就是没变化；或某个功能"修了还是坏"。
原因：`vite preview` 进程占着端口服务旧 `dist`，或者 `TaskStop` 没杀掉子进程，新的没起来。
做法：改完 → 停服务 → `netstat -ano | grep :<port>` 确认端口空 → 重建 → 再跑。脚本一律 `--strictPort`。

**3. 点到的是覆盖层，不是画布**
症状："点空白处取消选择"永远失败。
原因：`canvas.x + 12, canvas.y + 12` 落在 `stage-toolbar` 的按钮上，`elementFromPoint` 一查就露馅。
做法：点击前先确认目标元素；用 `page.evaluate(elementFromPoint)` 排查。

**4. 用截图字节数判断"有没有渲染"**
症状：中心区域 PNG 比角落还小，判定"没渲染"。
原因：平整着色面压缩率高，文字/边缘反而更"贵"。字节数不是亮度。
做法：自己解 PNG（zlib inflate + 反滤波），统计亮度 > 阈值的像素占比。10% 受光像素才算真渲染。

**5. 断言太紧**
症状：`4, -1.000004, 0.5` 被判失败。
原因：草稿坐标按 1e-6 取整，经过父链四元数两次变换后累积到几微米。
做法：几何往返断言给 1e-5；"完全相等"只在同一表达式内使用。

**6. 正则漏了引号**
症状：明明抛了 `Asset "lib_x" has no GLB`，`/lib_x has no GLB/` 不匹配。
做法：断言错误信息时把标点带上，或只匹配关键片段。

---

## 二、Windows 后台进程是四层

**症状**：同一服务在 5180 和 5183 各有一个；5181 被早就"停掉"的 preview 占着。
**原因**：后台任务是 `sh → corepack/pnpm → cmd.exe → node vite` 四层。`TaskStop` 只杀被跟踪的外层，
孙进程继续活着并占着端口。`vite` 不带 `--strictPort` 时端口被占会**静默顺延**到下一个端口。

**做法**：

- 停服务后必须 `netstat -ano | grep :<port>` 验证端口真空了。
- `dev` / `preview` 脚本一律 `--port <n> --strictPort`，第二个实例直接失败。
- 一次只起一个；重启前先确认旧的死了。

---

## 三、图形与坐标

**1. `Matrix4.lookAt` 会覆盖自身**
症状：射线拾取永远返回空，画面却正常。
原因：`new Matrix4().perspective(...).lookAt(...)` —— `lookAt` 把投影矩阵整个覆盖成视图矩阵，
求逆得到的东西根本不含投影。
做法：`perspective(...).multiplyRight(new Matrix4().lookAt(...))`，永远别把 `lookAt` 串在投影后面。

**2. `GroupNode` 类型上没有 `worldMatrix`**
`matrix` 才是局部矩阵；世界矩阵要沿父链自己乘，或用 `traverse` 回调里的 `{ worldMatrix }`。
拾取时宁可从草稿父链重算，也不要用上一帧的渲染结果。

**3. 锚点在零件自己的局部坐标里**
症状：吸附把手轮放到了 0.54，而不是阀杆顶的 0.9。
原因：视口挂载时会把 GLB 源节点的矩阵**清零**再挂到草稿包裹组下，零件活在自身局部坐标；
第一版按 GLB 世界坐标派生锚点，坐标系错了一层。
做法：`computeNodeBounds` 只取本节点 mesh 的 accessor min/max，不乘节点矩阵、不含子节点。

**4. 包围盒能选、不能量**
拾取是射线 × 世界包围盒：回答"操作员指的是哪个零件"够用，回答"这个面在哪"不够。
GPU readback 能到三角形精度，但要额外 framebuffer 和一次管线停顿——不值得为选择付这个价。

---

- **包围盒要按零件取，不是按资产。** manifest 的 `bounds` 是整份 GLB 的；拿它做拾取，
  四个零件的盒子完全重合，等于"点哪都选同一个"。`ModelNode.getBounds()` 才是逐零件的，
  再沿父链组合成世界盒。这个缺陷被"点选能选中一个零件"的断言掩盖了很久——**断言太弱等于没断言**。
- **能用 DOM 表达的反馈，别为它写 shader。** 选择框想做世界空间线框，但 luma.gl 9 没有
  便宜的 per-frame uniform 通道（`setProps` 可能重建管线），于是改成把包围盒投影成屏幕矩形、
  用 CSS 画括号：几行数学、遮挡时也可见、零渲染风险。

- **动画的断言要在曲线陡处采样。** "点了 Front 之后 60 ms，yaw 应该已经明显偏转"是错的——
  ease-in 的前 20% 只走了 0.5°。改成 150 ms 采样（约 40% 行程），或断言"两次采样单调变化"。
  否则你会以为动画没生效，去改一段本来正确的代码。

- **斜投影替换近裁剪面时，法线必须背对相机。** WebGL 没有 `glClipPlane`，用 Lengyel 的
  oblique frustum 是标准替代；但把法线朝相机喂进去，Y 方向看着"正常"，X/Z 却会把深度压成一条缝，
  模型只剩贴着平面的一片。先用 Node 单独跑矩阵（取几个 z 值看 ndcZ 与 `z+w` 的符号）比在浏览器里
  猜快得多。
- **"看起来对"也会骗人。** Y 切的结果正确纯属巧合（法线方向错了但几何刚好对称），
  只有换轴才暴露。验证一个数学改动，至少要在两个不平行的方向上各测一次。

- **`hidden` 属性打不过作者样式里的 `display`。** 面板写了 `display:flex`，再给它加 `hidden`
  就什么也不做——面板一直在，只是我以为它被藏起来了（测试也因此假通过）。要显式写
  `[hidden] { display: none }`。
- **树状结构的位移要用"自己减父级"。** 爆炸视图里若每个节点都按自己的世界偏移平移，
  子节点会叠加父节点的位移，手轮直接被甩出画面。正确做法是 `own - parent` 再转到父空间。
- **同名类名会让测试选择器在多个实例之间打架**（两个 `.section-offset`），Playwright 的
  strict mode 直接报错；UI 里不同控件用不同的类，测试才写得准。

## 四、数据与契约

**1. 静默取第二个就是 bug**
重复 `assetId`、重复文档名、重复版本、被占用的端口——全部改成**报错并说明怎么改**，不要"后来者覆盖"或"自动加后缀"了事。
唯一例外：节点 id 与装配 id 的重名后缀（`_2`）是刻意规则，且界面上能看到结果。

**2. "空值"和"未知"必须分开**
清单里的 `baseline`：**省略** = 刚创建、算干净；**显式 `''`** = 恢复来的、不知道何时导出过、算脏。
两者混用会让旧数据假装自己已经保存过。

**3. 派生值优先于手写标志**
`dirty` 曾经是手动置位，撤销回初始状态也熄不掉——等于撒谎。
现在拿当前定义与"最后一次 load/export 的规范化定义"比对。任何"可以算出来"的状态都不要手写。

**4. 快照历史优于命令日志**
逆操作每个 action 都要写一遍，`DraftNode` 下次加字段时**静默算错**。
快照是拷贝，不可能和模型对不上；代价是内存，而草稿只是几百个数字。

**5. 版本不可变，发布 ≠ 生效，回滚是移动指针**
三条一起才让"回滚"有意义：字节不变、新版本默认待命、激活只是一行 UPDATE。
`active_version` 允许为 NULL，"第一个版本生效"在读时解析——publish 因此只需一次 INSERT，
不会出现"两表事务中间崩溃、留下没人指向的版本"。

---

## 五、构建与依赖

- **pnpm v9 不跑 pre/post**：`build-studio-library` 这种前置必须显式写进 `dev`/`build`。
- **脚本里别嵌套 `pnpm`**：corepack 环境下子进程 PATH 里没有 `pnpm`，会出现 `exit 127`。
  用 `vite`/`node` 的直连路径。
- **`vite preview` 占着 `dist` 时 `vite build` 会失败**（清目录被占用），先停预览。
- **VitePress 的 `.vitepress/.temp` 在 Windows 上会被 safe-delete 拦住**：构建前用 `Remove-Item` 清掉。
- **Windows 盘符大小写影响 VitePress 页面 chunk 查找**：Git Bash 的 `process.cwd()` 可能返回 `c:\\...`，依赖解析返回 `C:\\...`，构建到 rendering pages 报 `pageChunk.imports` undefined。用规范化大写盘符的绝对 docs 根路径执行构建；本次无需删缓存即可通过。
- **pg-mem 覆盖不到的是服务器行为**（锁、时区、`bigserial` 并发）：它跑通语法与语义，
  真库留给 `pnpm registry:smoke`，文档里要写清楚这条边界。
- **Vite 默认 target 不支持 top-level await**：入口包进 `async function main()`。
- **YAML 列表项里的 `: ` 会把字符串变成映射**：`compose.yml` 的 healthcheck 写成
  `- fetch(...).then(r => process.exit(r.ok ? 0 : 1))`，因为三元表达式里有 ` : `，YAML 把这一项
  解析成 `{key: value}`，Compose 报 `test.3 must be a string`，整个文件被拒。**加引号即可**，
  不要为了绕开它去改写表达式——表达式本身没错。这类错误在本地无从复现（没有 docker daemon），
  所以 CI 里要在构建镜像**之前**先跑 `docker compose config --quiet`：几秒内失败，而不是等两个
  镜像构建完。
- **镜像里那份依赖，可能不是测试跑过的那份**：`pg` 是 CJS，Node 的 ESM 加载器只暴露
  cjs-module-lexer 能静态识别的命名导出。`pg@8.13.1` 只有 `default`，`8.23` 才有
  `Client`/`Pool`——所以 `const { Client } = await import('pg')` 在 8.13 上是 `undefined`，
  `new Client()` 报 "Client is not a constructor"。工作区解析到 8.23 所以本地全绿，
  Dockerfile 里手写 `npm install pg@8.13.1` 所以容器一启动就崩。
  两处一起修：源码从 `default` 取（CJS 的 `module.exports` 恒在，与版本无关）；
  Dockerfile 用 `node -p "require('…/node_modules/pg/package.json').version"` 读刚装好的
  工作区版本，不再第二次 pin。**镜像装什么版本，不该由 Dockerfile 里的一行字符串决定。**
  验证手段：按 Dockerfile 的命令打出真 bundle，放进装着目标版本的临时目录里跑——不需要
  docker daemon 也能复现和确认这类启动崩溃。
- **`ubuntu-latest` 滚到新 LTS 时，先查 Playwright 平台表，再决定 pin 不 pin runner**：
  `playwright-core@1.52` 的平台表只到 `ubuntu24.04`，26.04 是 1.61 才加的，于是"和浏览器
  无关的构建"挂在一个下载步骤上。当时的处置是给浏览器 job 钉 `runs-on: ubuntu-24.04`——
  那是止血，不是修复：钉住 runner 只是把下一次滚动的失败推迟，而且会让一个过期的依赖
  以"环境问题"的样子活下去。
  正解是**升依赖 + 解除 pin**：安装命令的版本用
  `node -p "require('./node_modules/playwright-core/package.json').version"` 从已装包读，
  工作流里不再抄版本号；runner 回到 `ubuntu-latest`，让下一次滚动画面上就红。
  判断依据可以直接 grep 包：`grep -rho "ubuntu[0-9]*\.[0-9]*" <pkg>/lib | sort -u`。
- **升 Playwright 之前，先量一下它能被本地验证到什么程度**：`chromium.launch` 的
  `executablePath` / `channel` / `headless` / `args` 十年没变，API 兼容性通常不是风险；
  风险在**内置 Chromium 的大版本跳变**（1.52→1.65 是 136→159）。本地能覆盖启动、强制
  WebGL2、错误态；覆盖不到的是 Linux + SwiftShader 的 WebGPU 计算路径，只能交给 CI。
  做 A/B 时用 junction 临时替换 `node_modules/playwright-core` 跑两遍，**不要为了评估去改
  lockfile**——Windows 上不允许创建符号链接，但 `New-Item -ItemType Junction` 可以。

---

## 六、文档纪律

- 写"尚未实现"的地方**必须写原因**（例如"锚点吸附需要 CAD 内核抽 socket"），
  否则下一个人只会以为你忘了。
- 改了行为就同步改契约与文档：manifest 加了 `derived` 标记，Studio 才敢显示 `≈`；
  如果只在代码里派生、不标记来源，用户会把猜测当配合面。
- 验证记录要写**具体数字**（`0, 0.44, 0`、10.5% 受光像素、168 个测试），
  不写"已验证可用"。
- **VitePress 解析不了 `docs/` 之外的相对链接**：`../../deploy/logging/vector.toml`
  不是"点进去看源码"的链接，是构建期的死链，`vitepress build` 直接 exit 1。要么把文件
  搬进 `docs/`，要么写成指向仓库的绝对 URL（外部链接不参与死链检查）。别关
  `ignoreDeadLinks`——那等于让所有链接慢慢烂掉。
- **写仓库外链接时核对 org**：`https://github.com/twinkit/twinkit/...` 这种看起来很像
  官方路径的 URL 是手抄出来的，从来没有生效过。改任何一条绝对链接，顺带核对旁边的。

---

## 七、部署到共用服务器

- **`vite build` 不报类型错误。** 我把 `location.host` 写成了 `host`（解构时没取），
  构建照常成功、产物 1.5 MB，页面一打开就 `host is not defined`，整个检查器不渲染。
  规则：部署前必跑 `typecheck`；"构建通过"只证明能打包，不证明能跑。
- **绝对路径在子路径部署下会指到根。** twin 的清单原来写 `glb.uri = /assets/x.glb`，
  挂到 `/twinkit/api/twin/` 后浏览器去请求 `http://host/assets/x.glb`，404。
  改成相对 URI（`assets/x.glb`），由前端相对清单 URL 解算——这样同一份清单在
  根路径、子路径、反向代理后面都成立。
- **SSE 与 `networkidle` 天然冲突。** 查看端一条 EventSource 常开，`waitUntil:
  'networkidle'` 永远不满足，30 秒超时看起来像页面坏了。用 `domcontentloaded`
  再等具体元素出现。
- **Edge 的 HTTPS-First 会直接拦掉明文 IP。** 报 `ERR_BLOCKED_BY_CLIENT`，不是网络不通、
  也不是证书问题。无头验证要加
  `--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2`；
  真实用户遇到同样拦截时，解决办法是域名 + 证书，不是让他们关安全设置。
- **Git Bash 会重写参数里的 POSIX 路径。** `node sftp-put.mjs ... /opt/twinkit`
  被改写成 `C:/Program Files/.../opt/twinkit`，上传报 "No such file"。给原生程序传
  远端路径加 `MSYS_NO_PATHCONV=1`。
- **跨境的 SSH 会话不能挂着下载。** 从 nodejs.org 拉 30 MB 要六分钟，SSH 超时一断
  远端进程就被回收；换成 `npmmirror.com/mirrors/node` 后 1 秒完成。长下载用
  `nohup` + 轮询日志，不要挂在会话上。
- **共用服务器要按"四件独立"隔离**：独立 `server_name`（精确匹配 IP，别去改别人的
  `default_server`）、独立数据库容器与端口、独立端口段、独立 Node 运行时。
  验收方式是拿两个不同的 `Host` 头各打一次，看是否落到各自的服务上
  （`Host: <ip>` → 200，`Host: example.com` → 原平台的 401）。
- **不可变的语义会让测试不自幂。** 版本不可重复发布、帧计数器单调递增，所以
  "再跑一遍"必然失败：要么每轮生成新版本号，要么等"值变了"而不是等"等于 1"。
  测试脚本本身也要当成有状态系统来设计。
- **`localhost` 不等于"开发环境"。** 我按 `hostname === '127.0.0.1'` 判断该连本机
  8790/8791，结果 SSH 隧道（服务器没显卡，浏览器必须在本机）正好也是 127.0.0.1，
  前端于是去连一个不存在的端口。正确的判据是 `import.meta.env.DEV`（只有 `vite dev`
  为真），其余一律**用相对 URL 从页面自身位置推导**：`new URL('./', location.href)`。
- **相对路径的层级要数清楚。** Studio 在 `/twinkit/`，API 是它的子路径 `api/registry`；
  查看端在 `/twinkit/viewer/`，API 在**上一级**的 `../api/twin`。同一个"同源兄弟"写法，
  少一层就 404，而且只在真浏览器里看得出来。
- **Python 的 `write_text` 在 Windows 会写成 CRLF。** 改完 `install.sh` 上传后报
  `set: pipefail: invalid option name`，看起来像脚本写坏了，其实是行尾。写要交给
  Linux 执行的文件时显式 `newline='\n'`，或改完 `read_bytes().replace(b'\r\n', b'\n')`。
- **安装脚本必须按自身目录定位配置文件。** 我上传了仓库结构（`deploy/nginx/`、
  `deploy/systemd/`），但 `install.sh` 里写的是扁平路径 `/opt/twinkit/deploy/twinkit.conf`，
  于是它安静地装上了上一轮留下的旧文件——配置改了却"没生效"。用
  `HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)`，并删掉旧副本。

---

## 八、第三方"开箱即用"是债

- **默认从 CDN 拉解码器的库，在有网的机器上永远是绿的。** loaders.gl 解 Draco 时去
  `gstatic` 取解码器、去 `unpkg` 取 worker；我在本机测了十几次都没事，因为本机有外网。
  工厂内网会**静默渲染成空**——而这正是数字孪生最常部署的地方。发现方式不是"看文档"，
  是把请求全量记下来并断言**零第三方请求**。现在解码器随包发布（`public/draco/`），
  经 `modules.draco3d` 注入。
- 推论：凡是"网络请求"的断言，写"只允许本 origin"，而不是"页面没报错"。
- **Draco 这条真实路径一直没被验证过**，因为我们所有截图和测试用的都是未压缩的 demo 资产，
  而管线产出的**全部**是 Draco。测试覆盖率不等于路径覆盖：要问"我测的资产和用户拿到的资产
  是同一条管线产出的吗"。
- **nginx reload 没生效时，所有健康检查仍然是绿的。** 配置改了、`nginx -t` 过了、
  `systemctl reload` 返回 0，但旧 worker 还在服务。唯一可靠的验证是**找一条只有新配置
  才成立的行为**去探（缺失资产必须 404），并把它写进安装脚本。
- **SPA 兜底会把缺失的数据文件变成 200 + HTML。** 前端只会报 `Unexpected token '<'`，
  排查方向完全错。静态资源前缀要显式 `try_files $uri =404`。

---

## 九、WebGPU 不是"换个 adapter"

- **裁剪空间的 z 范围不同。** OpenGL 是 `[-1, 1]`，WebGPU 是 `[0, 1]`。Lengyel 斜投影按
  OpenGL 推导，剖切后所有可见点的 `z/w` 落在 -0.7～-1.6，WebGPU 把它们整片裁掉：画面全黑、
  控制台零报错。修法是整个投影矩阵过一次 `z' = 0.5z + 0.5w`（`toZeroToOneClip`），且**每条
  路径都要过**——普通透视只是碰巧深度为正，靠近近平面时同样会消失。验证方式不是猜，是把
  投影后的 `z/w` 打出来看符号。
- **`navigator.gpu` 只在安全上下文存在。** `127.0.0.1` / HTTPS 有，公网明文 IP 没有。所以
  "本机能跑 WebGPU、服务器上回退 WebGL2"不是配置错误，是浏览器规则；SSH 隧道正好提供
  localhost 安全上下文。界面必须显示实际拿到的后端，否则用户以为在测 WebGPU，其实在测回退。
- **`canvas.drawImage()` 不能证明 WebGPU 画布是空的。** WebGPU 画布在 present 后不可这样回读，
  截图里模型明明在，采样却只有一种颜色。判断"画出来没有"用截图或页面状态，不要用 2D canvas
  读回 GPU 画布。
- **luma.gl 9.4 的 glTF 模块已经带 WGSL**（`create-gltf-model.js` 里就是 `/* WGSL */`），
  所以接 WebGPU 不需要重写材质；真正要改的是投影约定、设备创建和回退策略。先读依赖包里的
  着色器，比读博客可靠。
- **反向壳轮廓必须只画背面，且用 `depthCompare: 'less'`。** 同时画正面会与零件表面等深，
  浮点插值让部分像素"赢"了深度测试，结果整个底座被涂成青色，而不是一圈边。背面在表面之后，
  壳只在伸出轮廓的地方存活；`less`（不是 `less-equal`）再消掉边缘的等深像素。
- **GLSL 的 uniform block 名字有约定**：模块名 `outline` 对应块名 `outlineUniforms`，
  实例名可以叫 `outline`。名字不一致时 luma 静默不绑定，矩阵保持全零，什么也不画、也不报错；
  WebGPU 的 WGSL 路径反而正常，所以只在回退路径上看到"少了一整块"。
- **直接给 `Model` 传 `vs` 时要自己写 `#version 300 es`**，否则报"only supports GLSL 3.00
  shader sources"；走 shader module 注入的片段不需要。
- **借用 glTF 的交错顶点缓冲**：`bufferAttributes` 是空的，真正的 buffer 在 `_gpuGeometry`；
  保留 `byteStride`、只留下 `positions` 属性，并把 `attributes` 按 layout 名传回去。这样
  `Model.destroy()` 只释放自己的 pipeline/uniform，不会误删网格。

---

## 十、布局与拖拽

**1. 可拖的分栏要把 grid 的 `gap` 算进上限**
症状：断言"视口不低于 380px"，实测 378，差 2px。
原因：`clientWidth - inspector - 380` 少算了三列之间两个 1px 的缝。
做法：上限用"右侧列 + 缝"的实测值（`getBoundingClientRect().width + 2`），别拿 CSS 里的数字凑。

**2. 9px 的分隔条必须 `setPointerCapture`**
症状：拖快一点，光标一离开分隔条，画面开始旋转——拖拽变成了相机操作。
原因：`pointermove` 只绑在分隔条上，指针移出后就收不到了。
做法：`pointerdown` 里 `setPointerCapture`，`pointermove` 先查 `hasPointerCapture` 再处理。

**3. 首次 `apply` 时 `clientWidth` 还是 0**
症状：新开的窗口树栏只有最小宽度。
原因：分隔条在视图挂进文档之前就设了宽度，`clientWidth - reserve - min` 算出负数，被 `Math.max(min, …)` 夹到最小。
做法：`clientWidth === 0` 时不夹、只记愿望值，交给 `ResizeObserver` 在布局后补一次。反过来也要紧：窗口变窄时**夹应用值，不改愿望值**，否则缩一次窗口就把用户选的宽度永久写小了。

**4. "名字被截断"要看 `scrollWidth > clientWidth`，不要看 `nameBox` 小**
症状：量到某层名字只有 27px，判定"只剩 4 个字"；另一层 `nameBox` 44px 却并没被截。
原因：`flex: 0 1 auto` 的名字只占内容宽度，短的 `unnamed` 本来就 44px。真正的饥饿是"需要 183px、拿到 115px"。
做法：统计 `scrollWidth - clientWidth` 的分布，按深度分组看谁被截了多少。

---

## 十一、多选是一组不变量，不是一堆布尔

**1. `active` 必须是 `selection` 的成员**
症状：ctrl 点掉一个非当前行，整批选择塌成单选，面板变空。
原因：`toggleSelected` 在"取消勾选"分支里把 active 设成了刚被移除的 id；下一次 `syncSelection` 发现
active 不在集合里，按"从外部改了选择"的规则重置成 `{active}`。
做法：只有"取消的正是 active"时才换 active（换成集合里最后一个），否则保持原 active 不动。

**2. 批量编辑必须是一次 `workspace.edit`**
症状：删 40 个零件要按 40 次 Ctrl+Z，而且每按一次回来一个。
原因：`store.remove` 一次一个 edit 步。
做法：`store.removeMany(ids)` 在一次 mutator 里循环 `removeNode`，undo 标签写 `Remove 40 nodes`。

**3. shift 的锚点会被 ctrl 移动**
症状：先点 A、ctrl 加 B、再 shift 点 E，期望 A..E，实测 B..E。
原因：这是对的——资源管理器/VS Code 的锚点就是"最后点的那一个"。要写测试断言这个语义，而不是
按"锚点不动"想当然。
做法：shift 只改范围不改锚点；ctrl 改锚点（它把焦点挪到了新行）。

**4. 首次 `apply` 之后才有宽度，同理"选择"也只在渲染时才对得上**
症状：点完行没有高亮。
原因：`store.select` 对同一个 id 是 no-op，no-op 不触发 subscribe，树和检查器都不会重绘。
做法：`commitSelection` 里判断 active 是否真的变了，没变就自己调 `renderTree()`/`renderInspector()`。

**5. 改名会重绘一次，而那次重绘会把旧 id 从视图状态里剪掉**
症状：批量改名后整批塌成一行；单独改一个被隐藏的零件，它自己跑回场景里。
原因：`store.rename*` 内部 `sync()` → `renderAll` → `syncSelection`（不在文档里的 id 删掉）与
`renderTree`（`hidden` 里死 id 删掉）在**改名之后、视图重映射之前**跑了一次，旧 id 那时已经是死的。
做法：在调用 store 之前 `captureIds()` 拍快照（selection / hidden / isolated），改完用
`renameMany` 返回的 `[old, new]` 对**快照**做映射再重绘。`store.renameMany` 还必须像 `rename`
一样把 `workspace.active.selectedId` 指到新 id，否则 `edit` 会把选择清空。

**6. 撤销不跟着重映射**
症状：批量改名后按 Ctrl+Z，名字回来了但整批选择塌成一行。
原因：`workspace.edit` 恢复的是编辑前的 `selectedId`（旧 id），视图没收到任何 id 映射。
做法：接受这个语义——undo 是文档级操作，视图的选择随之收敛。但要知道这一点，别在 QA 里断言撤销后
选择还在。

---

## 十二、CPU 回退不是"包成 Promise"就不阻塞

**症状**：4096 样本 × 65536 查询的压力场 CPU 回退同步跑约 3.7 秒，页面完全冻结。
**原因**：`async compute()` 直接调用同步插值，Promise 只改变调用形式，不切走主线程；CPU 路径还把已量化的 packed 快照拆回对象数组再重新打包。
**做法**：`packPressureField` 的 f32 快照作为唯一输入，同步区间与异步分块共用同一个 `interpolatePackedRange`；默认每片 256 个查询、累计 8ms 后让出（优先 `scheduler.yield()`，`setTimeout(0)` 兜底）。测试同时断言"逐位一致"和"让出次数"，浏览器基准用独立心跳记录最长主线程间隙。分块后最大规模最长间隙从约 3.7 秒降到 22.7ms（176 次心跳），CPU 总时长中位 2648ms、GPU 35.6ms。

**第二步是 Worker**：分块只切短长任务，总耗时仍在主线程。浏览器环境改为模块 Worker 承接 packed 快照，三个 f32/u32 缓冲用 `transfer` 移交，结果再 transfer 回主线程；Worker 失败或 Node 无全局 `Worker` 时退回分块，FIFO 与 `destroy()` 终止语义不变。实测同规模 CPU 中位 1182ms、最长间隙 6.3ms、心跳 241 次。**Worker 入口必须从构建产物路径解析**（`new URL('./pressure-worker.js', import.meta.url)`），源码路径与生产路径不能混用，否则打包后找不到 Worker。

---

## 十三、叠加层的可见性也是数据契约

**症状**：压力场面板的默认样本只有一个点、色标退化成 `100–100 Pa`；32³ 场把模型盖成绿墙；计算时旧场还在，错误提示被省略号截掉。
**原因**：rail 在 `applyScene()` 之前绑定，模板在还没有场景包围盒时生成；Canvas 把全部查询点都画成 2.4px 亮圆；`compute()` 只改了状态文字，没把旧结果从画面撤掉；错误详情只塞在短状态条里。
**做法**：场景就绪后刷新未被用户编辑过的模板；密集网格按 2/4/8 步长抽样绘制（计算值不丢），并把 alpha 和色标交给用户；计算中隐藏旧场、禁用按钮、显示进度条；错误走独立高亮块并给修复指引；场激活后自动收起面板，常驻 HUD 保留范围/点数/后端和 Hide 入口。验证用 DOM 断言钉住按钮禁用、HUD 文本和像素绘制数，不靠盲测读小字。

---

## 十四、矢量场不能照搬标量的结果布局

**症状**：流场若沿用压力场的 `Float32Array(queryCount)`，GPU 读回后只剩 x 分量；16³ 箭头把装配盖成蓝色实墙。
**原因**：IDW 权重对标量与矢量完全相同，但输出维度不同；WGSL 的 `array<vec3<f32>>` storage stride 是 16 字节，而 CPU 侧自然布局是 12 字节。
**做法**：把量化、位置校验、权重、分块让出抽到 `idw-field.ts`，标量/矢量内核各自只负责累加；两边统一用 `array<vec4<f32>>` / stride 4 输出，避免 v3/v4 布局漂移。流场箭头比色点密得多，默认 8³、上限 16³，HUD 常驻 Reduce density 与 Adjust。验证要同时覆盖 GPU/CPU 数值对照、Worker 探针和固定视角关键状态。

---

## 十五、列主序矩阵要按列断言，不要按直觉索引

**症状**：给地理契约写测试时，断言 `sceneToEnuMatrix(0)` 的 `m[5] === 1` 表示"本地 +Y 朝上"，测试失败而实现正确。
**原因**：列主序下第 n 个轴的分量是 `m[n*4 .. n*4+2]`：`+Y` 在 `m[4..6]`，`+X` 在 `m[0..2]`。按 `(row, col)` 直觉写索引，会把转置和正置混在一份测试里。
**做法**：矩阵测试一律写清"第几列对应哪个轴"，并对整列三个分量同时断言；坐标契约只保留纯函数（WGS84→ECEF→scene），不把编辑器或渲染依赖带进来。

---

## 十六、写文件前先确认基线，Write 会静默删掉已提交的实现

**症状**：同一路径的 `handoff.ts` 被整文件重写，`classifyView` / `handoffBlend` / `localCamera` 连同 8 项测试一起消失；全仓测试仍然 382 项全绿，因为测试文件也被同一份新实现换掉了。
**原因**：两次会话之间 `main` 前进了一个提交（`b769db7`，按场景半径切换 + smoothstep），本轮没有先看 `git log` / `git status` 就直接 `Write`。覆盖是静默的，`tsc` 也不会报错——被删的 API 没有任何调用方。
**做法**：每轮动手前先 `git log -1` 与 `git status`；对已存在路径先用 `Read` 或 `git log -- <path>` 确认归属；需要替换时用 `git show <sha>:<path>` 对比，而不是凭记忆重写。**"测试全绿"不能证明没删东西**：若测试与被测代码被同一次覆盖替换，绿灯只说明新代码自洽。删除公开 API 要在提交说明里显式写出。

---

## 十七、原生对话框不是"焦点陷阱"就完事，也不是同步关闭

**症状**：资产移除确认框打开时按 `Ctrl+Z`，背后的装配被撤销、确认框随之消失；改成 `<dialog>` 后，浏览器测试在点击 Remove 后立即断言列表，读到点击前的旧 DOM 而误报失败。
**原因**：`showModal()` 只让页面 inert 并限制 Tab，挂在 `window` 上的全局快捷键仍会收到事件；`dialog.close()` 的 `close` 事件是异步派发的，点击完成不等于业务回调已执行。
**做法**：全局快捷键在处理前检查 `document.querySelector('dialog[open]')`；测试等待业务结果（目标行消失或错误条出现），不要等点击或 `open` 属性。原生模态不写 `role="dialog"`、`aria-modal`、手工 focus trap 或遮罩点击关闭，取消键 `autofocus`。跨路由的 Undo 要在写入后派发同窗口事件（`storage` 只发给其他标签页），否则新挂载的视图看不到写入。

---

## 十八、一次切换要按"会话状态"重置，不能靠空字符串推断

**症状**：从装配 A 切到 B 后，A 上算出的压力场仍画在 B 上；切走再切回资产库，旧 toast 的 Undo 显示"已恢复"但列表没变。
**原因**：文档切换用 `treeView.activeId !== ''` 判断，而该字段只在"检测到切换"时才赋值，首次挂载后仍为空，第一次切换走了导入分支，剖切、爆炸、隐藏和场的重置全被跳过；toast 里的 Undo 捕获的是已卸载视图的闭包，`storage` 事件又不会回到写入方。
**做法**：挂载后把当前文档 id 作为基线写入模块级记忆，再比较后续变化；与文档绑定的视图状态（场、隐藏集、预览位姿）在切换时显式清空，清场不要沿用"手动 Clear"的提示语。跨视图写入用带实例 id 的自定义事件广播，写入方按 id 跳过自身，避免重复渲染。


---

## 十九、Cesium 不是"导入即可用"：样式、容器、基址要一起落地

**症状**：Viewer 的宏观层已创建、canvas 也在 DOM 里，但 canvas 高度只有 586px（舞台 856px），地球只占上方一块；换成离线 Natural Earth 影像后，默认视距下整屏是一块纯色。
**原因**：Cesium 的 ESM 包不注入 `widgets.css`，canvas 退回普通流布局；Viewer 在 host `hidden` 时构造会固化零尺寸；`window.CESIUM_BASE_URL` 必须在模块求值前设置，否则 Worker / Widgets 404。低缩放级别的 Natural Earth II 在几公里视距会被拉成单色瓦片，在洲际视距才有可辨认海岸线。
**做法**：`import 'cesium/Source/Widgets/widgets.css'`；构造时先取消 host 的 `hidden`，构造完再隐藏；用 `new URL(`${import.meta.env.BASE_URL}cesium/`, location.href)` 设置 `CESIUM_BASE_URL`，绝不硬编码绝对部署路径；静态资源由脚本从安装包复制，不批量删除。底图仅作概览时降低 `alpha` 并叠加经纬网/状态标识，不把它包装成详细地形。

---

## 二十、相机交接要回到"用户能看懂的画面"，不是坐标变换正确就够

**症状**：从 globe 返回 assembly 后视口全空；自动返回后模型贴脸放大；手动与自动进入切换在画面上无法区分。
**原因**：把 Cesium ECEF 相机直接经 `cameraEcefToScene` 写回 luma.gl，方向来自远离站点的 globe 相机，微观相机盯住空处；自动进入前相机已被滚轮拉到阈值外，原样恢复等于把远处视角带回微观层；没有状态条，manual/auto 两种路径画面相同。
**做法**：进入宏观层时保存微观相机位姿；手动返回恢复保存的位姿，滚轮自动进入则返回时 `frameAll()`；`followSite` 用 `camera.lookAt(target, HeadingPitchRange)` 并 `lookAtTransform(Matrix4.IDENTITY)` 才能居中；`Camera.setView({destination})` 不传 orientation 时会保持旧方向且看似"没移动"，`setDistance` 必须同时传 `direction`/`up`。状态条明确标注 manual/auto 与离线概览，宏观态隐藏微观控件并显示徽标图例。

---

## 二十一、缓存要在写入点失效，不能在读取点猜

**症状**：把 `Stage` 的世界包围盒按 pose epoch 缓存后，`Parts/Modules` 切换开始漂移；`refreshPresentation`
算出的模块中心比预期偏了约 0.44 m，而单零件模式完全正常。
**原因**：`refreshPresentation()` 先把 group 矩阵复位到装配位姿，再读 `worldBox()` 算偏移。矩阵已经变了，
缓存却仍是上一次爆炸后的盒子，于是新偏移是从旧分离状态推出来的——正是这个方法本来要避免的漂移。
**做法**：`refreshPresentation` 复位矩阵后立刻 `poses.invalidate()`；`setNodeMatrix`、`placeAll`、
`reset` 同理。规则：**任何写矩阵的地方，都要在同一处让派生值失效**，不能指望读者判断"这次算不算变了"。
draft 是原地修改的，对象身份也帮不上忙——`Workspace` 因此有单调 `revision`，`StudioStore` 的
`preflight` 缓存按它取键。
**验证**：`pose-cache.test.mjs`（并集盒包含性、失效重算、环与孤儿父节点）+ `viewport-presentation.test.mjs`
（模式切换无漂移），后者正是这次抓出 bug 的用例。

## 二十二、状态流是快照，慢消费者要"跳帧"不是"排队"

**症状**：`broadcast()` 每帧都 `stream.write()`，本地很快、远端观看者一卡，Node 缓冲区里就堆起一串已经过时的位姿。
**原因**：把 SSE 当成事件流。快照流的语义是"最新的就是对的那个"，写不进去时继续写只会让队列更长、延迟更大。
**做法**：`write()` 返回 false 的流标记 congested，之后只在 `drain` 时补发**当前**那一帧；心跳也跳过 congested。
抽成 `FrameFanout` 才能用假 sink 确定性测试背压——真实 socket 的时序在测试里不可复现。
`twinkit_twin_sse_frames_skipped_total` 让"这个观看者只是慢"变成可观测事实。

---

## 二十三、`node script | tail` 会吞掉失败，改名后测试也未必还测着你以为的东西

**症状**：`QA_ROUND=6 node scripts/test/studio-interactions.browser.mjs 2>&1 | tail -3` 之后链式命令继续执行，`results.json` 里只有 7 条，脚本却"看起来跑完了"。
**原因**：管道的退出码是 `tail` 的，不是 `node` 的。加上脚本在 `check()` 之外还有裸的 `await locator.click()`，超时抛出后直接进 `finally`，只留下已跑完的那几条。
**做法**：验证脚本一律 `> log 2>&1; echo exit=$?`，或 `set -o pipefail`；`results.json` 的条目数要跟 `grep -c "await check("` 对得上。
同一轮还暴露了一个更贵的错：P2 把 `Snap` 按钮拆成 `Connect` / `Align only`，而这条老测试仍在找 `name: 'Snap'`，之后几轮都没人复跑它——**改了可见文案就要 grep 一遍测试里的字符串选择器**，否则那条"全绿"只是没跑。

---

## 二十四、WebGPU 的 clear 是整个附件，画不出一块视口

**症状**：同一 canvas 做双视口，WebGL2 下正常；按"第二次 clear 只清子视口"写，WebGPU 会把主视口整块抹掉。
**原因**：WebGL 的 `gl.clear` 受 scissor 限制，luma 也确实把 `parameters.scissorRect` 映射成 `gl.enable(SCISSOR_TEST)+gl.scissor`；但 WebGPU 的 `loadOp: 'clear'` 只能作用于**整个** attachment（`@luma.gl/webgpu` 的 render-pass 实现里就是无条件 `loadOp`）。两套后端的清除语义根本不同，不能靠同一行 props 兼得。
**做法**：主 pass 清底色与深度；副 pass `clearColor: false`（WebGPU 走 load，WebGL 也保留像素），再用一个覆盖整个 clip 的三角形把子视口底色刷不透明。**并且 scissor 在 luma 里没有关闭路径**——两个 pass 都必须显式给 rect，第二个不给会继承上一个的裁剪矩形。
**代价**：多一个 draw call、一套 12 行 shader（`packages/core/src/subview-backdrop.ts`），换来两后端同一张图。

## 二十五、给 WebGL 画好的东西套 DOM 边框，别把边框涂成不透明

**症状**：副视口的 DOM 外框加了 `background: #070b10`，像素测试"窗口内与关窗差异 > 400 px"通过，截图里窗口却是全黑——GL 画的零件被自己的框挡住了。
**原因**：边框和渲染区域是同一块像素上的两层。DOM 在上，不透明就赢；而差异断言只证明"这里和没窗口时不一样"，框本身就能满足它，是个假阳性。
**做法**：框底色透明，只在**空态**覆盖不透明底；像素断言要么先把框 `display:none`，要么比较"两个不同目标"的窗口像素——**能区分内容的差异才叫渲染证据**，否则只是证明有块地方变了。
同样的坑还有第二个面：`getBoundingClientRect()` 与 `canvas.width` 混用。DOM 尺寸要用 `devicePixelRatio` 算 CSS→设备像素，不能用绘图缓冲反推——resize 后缓冲会晚一帧，那一帧里边框会跑到屏幕中间。

## 改完一个功能的检查单

1. `pnpm -r build`（含 apps；docs 被 safe-delete 拦住时先清 `.vitepress/.temp`）
2. `pnpm -r typecheck`
3. `node --test packages/*/test/*.test.mjs apps/*/test/*.test.mjs scripts/test/*.test.mjs`
4. 无头浏览器跑一遍真实交互，不只断言 DOM 存在
5. 停服务、确认端口空、再重启
6. 文档与契约同步，`git commit` 里写清楚验证到了什么
