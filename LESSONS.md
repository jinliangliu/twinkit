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
- **pg-mem 覆盖不到的是服务器行为**（锁、时区、`bigserial` 并发）：它跑通语法与语义，
  真库留给 `pnpm registry:smoke`，文档里要写清楚这条边界。
- **Vite 默认 target 不支持 top-level await**：入口包进 `async function main()`。

---

## 六、文档纪律

- 写"尚未实现"的地方**必须写原因**（例如"锚点吸附需要 CAD 内核抽 socket"），
  否则下一个人只会以为你忘了。
- 改了行为就同步改契约与文档：manifest 加了 `derived` 标记，Studio 才敢显示 `≈`；
  如果只在代码里派生、不标记来源，用户会把猜测当配合面。
- 验证记录要写**具体数字**（`0, 0.44, 0`、10.5% 受光像素、168 个测试），
  不写"已验证可用"。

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

## 十二、地理坐标是一次转置就能全错的活

**1. 列主序矩阵的索引是 `m[col * 4 + row]`，写反了不会报错**
症状：`sceneToEnuMatrix(0)` 的"上"取出来是 `-1`，法线方向整块反了。
原因：手写 `const sceneUp = [m[1], m[5], m[9]]`——这是**第三行**，不是第二列。`m[1]` 是 (row 1,
col 0)。
做法：取第 `c` 列就是 `m[c * 4 + i]`，取平移是 `m[12..14]`。测试里把这一条写进注释，因为它是
唯一能自证的线索。

**2. `ecefToGeodetic` 的高度不能除以 `cos(lat)`**
症状：纬度 -89.9° 处高度差 0.87 mm，测地往返测试红。
原因：`h = p / cos(lat) - N` 在近极点处 `cos` 是 0.0017，把 `p` 的舍入误差放大一千倍。
做法：用点积形式 `h = p·cos(lat) + z·sin(lat) - a·√(1 - e²sin²lat)`。它在极点也稳定，且不需要
单独处理。纬度迭代用 `atan2(z + e²N sin(lat), p)`，四次就到 1e-12。

**3. ENU 必须是测地框架，不是地心框架**
"上"取椭球面法线、"北"取子午线切线，两者与地心方向最多差 0.19°。一公里上就是 3 米——正好是把
阀门放到旁边那根管子上的距离。用 ECEF 归一化当 up 的实现，在小模型上看不出问题。

**4. 假对象 fixture 会在下一次加字段时炸**
症状：`TypeError: Cannot read properties of undefined (reading 'set')`，5 个测试一起红。
原因：`Object.assign(Object.create(Stage.prototype), {...})` 只补了它当时需要的字段；新加的
`northMarker` 没有。
做法：给 fixture 补一个记录参数的假件（`set(bounds, north) { this.bounds = ...; }`），不要在产品代码
里写 `this.northMarker?.set(...)` 来迁就测试——那会让真正的初始化遗漏变成静默的空操作。

**5. 屏幕方向的测量基准不能是画布中心**
症状：heading 0→90 测得转了 -160°，看起来像旋转公式错了。
原因：相机 target 在模型包围盒中心，而模型在视口里并不居中（fit 有 margin，地面还偏下），针的起点
与画布中心差了上百像素，角度被这个偏移污染。
做法：用四个采样点自己拟合圆心——`heading 0` 与 `180` 的中点就是圆心，再验证 `90`/`270` 到它的距离
相等、且与 0–180 那条直径垂直。纯几何自洽，不需要知道相机参数。修完实测 0°/270°/180°/90°、半径
423 px，一次到位。

**6. WebGPU 的 line-list 是 1 个设备像素，加不宽**
症状：用 line-list 画的指北针，箭头在一像素细线上像一坨墨点。
原因：WebGPU 没有 `lineWidth`（WebGL 的也不可靠）。
做法：针画成三角形（轴用四边形两三角，箭头一个三角）。多三个顶点，宽度随便定。

**7. 贴地的东西要抬一点点**
症状：针和地面网格 z-fighting，画出来是虚线。
原因：网格在 `depthWriteEnabled: true` 下正好写在地面平面上。
做法：抬高 `extent * 0.002` 量级，同时把 `depthCompare` 从 `'always'` 改成 `'less-equal'`——否则针会
穿过模型（第一版就是这样，一根线横穿整台设备）。压在模型后面才是对的：它在地上。

**8. 没有提交按钮的表单，文案必须和真实写入时机一致**
症状：盲测说"填完三个字段，不知道存没存"；我自己顺稿子才发现提示条写的是 "each field saves
when you leave it"，而代码是"四个都合法才整体写入"。
原因：`commit()` 先判 missing、再判范围，任一不过就 `return`，一次都没写。文案描述的是"逐字段
保存"这个更顺手的设计，但实现选了整批。**文案比实现好听，就是在骗人**。
做法：把提示改成 "All four are needed before any of them is saved"，并且把这条语义**同时**写进
`docs/guide/studio.md`。表单没有按钮时，那一行小字就是回执，它不能说谎。

**9. 俯视图不指北，这是 CAD 惯例，不是 bug**
症状：heading 从 0 改到 90，俯视相机不动，地面指针从"上"转到"左"；盲测两轮都报"90° 应该朝右，
这是镜像"。
原因：`setView('top')` 的屏幕 up 是场景的 -Z（模型前方），不是北。这是 CAD 的俯视，不是地图。
heading 90 时模型前方朝东，所以屏幕上是东、北在左——指针说得对。
做法：**不改数学**（`northInScene` 有单元测试，实测 0/90/180/270 四点在圆上且互相垂直），在
`docs/guide/studio.md` 里写明"俯视图的屏幕上方是场景的 -Z，北在指针指的那边"。要真正的"北朝上"
就得上一个屏幕空间的罗盘 HUD，那是另一个东西，别混进地面标注里。

**10. 复用一块面板时，先数一数同一件事被印了几遍**
症状：Site 段一开始在字段下面又印了一遍 `137.5°`，紧挨着字段里的 `137.5`。
原因：先写了"结果行"，后来加了字段，没人回头删。
做法：结果行只说**字段说不了的话**（`Front (−Z) faces SE` 解释了 heading 作用于哪根轴），数值留给
字段。和检查器里 NAME/NODE 重复那次是同一个病。

---

## 改完一个功能的检查单

1. `pnpm -r build`（含 apps；docs 被 safe-delete 拦住时先清 `.vitepress/.temp`）
2. `pnpm -r typecheck`
3. `node --test packages/*/test/*.test.mjs apps/*/test/*.test.mjs scripts/test/*.test.mjs`
4. 无头浏览器跑一遍真实交互，不只断言 DOM 存在
5. 停服务、确认端口空、再重启
6. 文档与契约同步，`git commit` 里写清楚验证到了什么
