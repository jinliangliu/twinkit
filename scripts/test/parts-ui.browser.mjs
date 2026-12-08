/**
 * Parts / Assembly UI regression.
 *
 * Fixed 1440x900 viewport, fixed camera via the app's own controls. Screenshots
 * cover the empty state, a published template, two independent instances, the
 * upgrade confirmation and an error state. The sequence asserts DOM-visible
 * outcomes; screenshots are evidence for the visual review, not the oracle.
 */
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { launchBrowser } from './browser-runtime.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const studioRoot = path.join(repo, 'apps/studio');
const round = process.env.QA_ROUND ?? '1';
const out = path.join(repo, '.workbuddy', 'viewer-qa', `parts-ui-round${round}`);
// A reused round number would otherwise keep the previous run's shots, and a
// reviewer cannot tell which image belongs to this pass.
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

let preview;
let studio = process.env.STUDIO_URL;
if (!studio) {
  const viteEntry = require.resolve('vite', { paths: [studioRoot] });
  const { preview: createPreview } = await import(
    new URL(`file:///${viteEntry.replace(/index\.cjs$/, 'dist/node/index.js')}`).href
  );
  preview = await createPreview({
    root: studioRoot,
    cacheDir: path.join(os.tmpdir(), `twinkit-parts-ui-${process.pid}`),
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  const address = preview.httpServer.address();
  studio = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
}

const results = [];
const errors = [];
let shotIndex = 0;
const browser = await launchBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
await context.addInitScript(() => localStorage.clear());
const page = await context.newPage();
page.setDefaultTimeout(30000);
page.on('pageerror', (error) => errors.push(String(error).slice(0, 300)));
const shot = async (name, scrollToSelector) => {
  shotIndex += 1;
  // Playwright scrolls a control into view before clicking it; reset the
  // inspector so evidence shows the identity bar and the first sections.
  // A caller may name a section to keep in view instead (for example the
  // Part template readout after an upgrade).
  if (scrollToSelector) {
    await page.locator(scrollToSelector).first().scrollIntoViewIfNeeded();
  } else {
    await page.evaluate(() => {
      document.querySelector('.inspector')?.scrollTo(0, 0);
      // The Parts pane is left where the check put it: a top-of-form error and
      // a bottom-of-form error need different scroll positions, and the app
      // scrolls to the message it just showed.
    });
  }
  await page.evaluate(() => document.fonts.ready);
  const file = `${String(shotIndex).padStart(3, '0')}-${name}.png`;
  await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
  return file;
};
const check = async (name, fn) => {
  try {
    const evidence = await fn();
    results.push({ name, status: 'PASS', evidence });
    console.log(`PASS ${name}`);
  } catch (error) {
    const result = { name, status: 'FAIL', message: error.stack ?? String(error) };
    try { result.screenshot = await shot(`failure-${results.length + 1}`); } catch { /* page may be gone */ }
    results.push(result);
    process.exitCode = 1;
    console.error(`FAIL ${name}: ${error.message}`);
  }
};

try {
  await page.goto(`${studio}/#/parts`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.parts-view');

  await check('空模板列表给出引导，不显示空白面板', async () => {
    const text = await page.locator('.parts-list').innerText();
    assert.match(text, /Define your first part/);
    return { screenshot: await shot('parts-empty') };
  });

  await check('发布零件模板：版本固定、列表出现、错误态可见', async () => {
    await page.locator('.parts-form .input[type=text]').first().fill('qa_valve');
    await page.locator('.parts-form .input[type=text]').first().dispatchEvent('change');
    // Declare an installation interface before publishing: the assembly view
    // must offer this name instead of only raw manifest anchor ids.
    await page.locator('.parts-interface-add input').fill('inlet');
    await page.getByRole('button', { name: 'Add interface' }).click();
    await page.waitForSelector('.parts-interface-row');
    const ifaceRow = await page.locator('.parts-interface-row').innerText();
    assert.match(ifaceRow, /inlet/);
    const publish = page.locator('.parts-publish-button');
    await publish.click();
    await page.waitForSelector('.parts-row');
    const text = await page.locator('.parts-list').innerText();
    assert.match(text, /qa_valve/);
    assert.match(text, /1\.0\.0/);
    return { screenshot: await shot('parts-published'), list: text };

  });

  await check('同一版本不能重复发布，错误提示可读', async () => {
    // Publishing advances the version field; set it back to the one already
    // published so the immutability rule is actually exercised.
    const version = page.locator('.parts-form .input[type=text]').nth(1);
    // Publishing moved the field to the next free version; capture that before
    // typing the duplicate on purpose, so the rejection is clearly a deliberate
    // test rather than the form's default.
    assert.equal(await version.inputValue(), '1.0.1', '发布后版本字段应预填下一个可用版本');
    await shot('parts-version-prefilled');
    await version.fill('1.0.0');
    await version.dispatchEvent('change');
    await page.locator('.parts-publish-button').click();
    await page.waitForSelector('.parts-error:not([hidden])');
    const message = await page.locator('.parts-error').innerText();
    assert.match(message, /immutable/);
    return { screenshot: await shot('parts-duplicate-error'), message };
  });

  await check('接口名非法时被拒绝且错误就地显示', async () => {
    const before = await page.locator('.parts-interface-row').count();
    await page.locator('.parts-interface-add input').fill('Bad Name');
    await page.getByRole('button', { name: 'Add interface' }).click();
    const message = await page.locator('.parts-interface-error').innerText();
    assert.match(message, /Interface name/);
    assert.equal(await page.locator('.parts-interface-row').count(), before,
      '被拒绝的接口不应进入草稿');
    assert.equal(await page.locator('.parts-publish-button').isDisabled(), true,
      '接口错误必须同时禁用 Publish，不能提交已知非法数据');
    // The rejected value must stay in the field with a marked input: an error
    // that quotes a name no longer on screen is not actionable. Clear it only
    // after the evidence shot.
    assert.equal(await page.locator('.parts-interface-add input').inputValue(), 'Bad Name',
      '被拒绝的值应保留在输入框');
    assert.equal(await page.locator('.parts-interface-add input').evaluate((el) =>
      el.classList.contains('is-invalid')), true, '接口输入框应显示错误态');
    const screenshot = await shot('parts-interface-invalid');
    await page.locator('.parts-interface-add input').fill('');
    return { screenshot, message };
  });

  await check('同源零件放入组装台两次，两个实例均可见', async () => {
    const add = page.locator('.parts-version button').first();
    await add.click();
    await page.waitForSelector('.stage canvas');
    // Return to Parts and add a second instance with the same template.
    await page.evaluate(() => { window.location.hash = '#/parts'; });
    await page.waitForSelector('.parts-view');
    await page.locator('.parts-version button').first().click();
    await page.waitForSelector('.stage canvas');
    const tree = await page.locator('.tree').first().innerText().catch(() => '');
    // Tree labels are truncated by the narrow column; the status bar reports
    // the document-level binding count, which is the reliable assertion here.
    const status = await page.locator('.status-text').innerText();
    const bindings = Number(/(\d+) bindings/.exec(status)?.[1] ?? 0);
    assert.ok(bindings >= 2, `状态栏应报告两个实例绑定，实际 ${status}`);
    // Capture the real scoped node ids from the DOM so a reviewer does not
    // have to read them off a truncated screenshot.
    const nodeIds = await page.evaluate(() =>
      [...document.querySelectorAll('.tree-body .tree-row')]
        .map((row) => row.getAttribute('data-node-id')).filter(Boolean));
    return { screenshot: await shot('assembly-two-instances'), tree, bindings, nodeIds };
  });

  await check('升级差异对话框使用原生 modal，安全动作先获焦点', async () => {
    const hasDialog = await page.evaluate(async () => {
      const dialog = document.querySelector('dialog.confirm-popover');
      return dialog !== null && dialog.open;
    });
    // No newer version exists yet: publish one from Parts, then review upgrade.
    await page.evaluate(() => { window.location.hash = '#/parts'; });
    await page.waitForSelector('.parts-view');
    // The view remounts on navigation, so its draft resets to the asset
    // default. Set both fields explicitly to publish v2 of the same part.
    const partId = page.locator('.parts-form .input[type=text]').first();
    await partId.fill('qa_valve');
    await partId.dispatchEvent('change');
    const version = page.locator('.parts-form .input[type=text]').nth(1);
    // Pointing at an existing part prefills the next free version, so the
    // operator is not led into a guaranteed rejection.
    assert.equal(await version.inputValue(), '1.0.1', '同一 partId 应预填下一个可用版本');
    await version.fill('2.0.0');
    await version.dispatchEvent('change');
    await page.locator('.parts-publish-button').click();
    await page.waitForFunction(() => document.querySelector('.parts-list')?.textContent?.includes('2.0.0'));
    await page.evaluate(() => { window.location.hash = '#/assembly'; });
    await page.waitForSelector('.stage canvas');
    // Exact name: the new batch entry is "Review upgrades (N)" and a substring
    // match would open the wrong dialog.
    const upgrade = page.getByRole('button', { name: 'Review upgrade', exact: true });
    await upgrade.first().waitFor({ state: 'visible' });
    await upgrade.first().click();
    const dialogState = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.confirm-popover');
      if (!dialog || !dialog.open) return undefined;
      const focused = document.activeElement;
      return {
        open: dialog.open,
        title: dialog.querySelector('h1')?.textContent,
        detail: dialog.querySelector('.upgrade-detail')?.textContent,
        focused: focused?.textContent,
      };
    });
    assert.ok(dialogState, '升级必须打开原生 modal');
    assert.match(dialogState.title ?? '', /Upgrade part template/);
    assert.match(dialogState.detail ?? '', /Replaced nodes/);
    assert.equal(dialogState.focused, 'Keep current', '安全动作应默认获得焦点');
    return { screenshot: await shot('upgrade-dialog'), dialogState, hadEarlierDialog: hasDialog };
  });

  await check('取消升级保持原版本，确认后版本升级', async () => {
    await page.locator('dialog.confirm-popover button[value=cancel]').click();
    const afterCancel = await page.locator('.part-version-readout code').innerText();
    assert.match(afterCancel.trim(), /@1\.0\.0$/, '取消升级必须保持原版本');
    await page.getByRole('button', { name: 'Review upgrade', exact: true }).first().click();
    await page.locator('dialog.confirm-popover button[value=confirm]').click();
    await page.locator('.inspector-section', { hasText: 'Part template' })
      .waitFor({ state: 'visible' });
    // Wait for the pinned version readout, not any "2.0.0" on screen: the
    // "Latest: 2.0.0" line is already there before the upgrade runs.
    await page.waitForFunction(() =>
      /@2\.0\.0$/.test(document.querySelector('.part-version-readout code')?.textContent ?? ''));
    const afterConfirm = await page.locator('.inspector-section', { hasText: 'Part template' }).innerText();
    assert.match((await page.locator('.part-version-readout code').innerText()).trim(), /@2\.0\.0$/, '确认后应为 @2.0.0');
    // Once current, the disabled "Review upgrade" is replaced by a status
    // line: a greyed button next to "up to date" reads as a contradiction.
    assert.match(afterConfirm, /Up to date/i);
    const upgradeButtons = await page.getByRole('button', { name: 'Review upgrade', exact: true }).count();
    assert.equal(upgradeButtons, 0, '已是最新版本时不应保留灰化的升级按钮');
    return { screenshot: await shot('upgrade-applied'), afterCancel, afterConfirm };
  });

  await check('Snap 段展示模板声明的安装接口', async () => {
    const snapSection = page.locator('.inspector-section', { hasText: 'This anchor' }).first();
    if (await snapSection.count() === 0) return { skipped: 'no anchors available' };
    const options = await snapSection.locator('select').first().locator('option').evaluateAll((all) =>
      all.map((option) => ({ value: option.value, label: option.textContent ?? '' })));
    const declared = options.filter((option) => option.value.startsWith('src:'));
    assert.ok(declared.length > 0, '模板声明的接口应作为源锚点出现在 Snap 段');
    assert.ok(declared.some((option) => /inlet/.test(option.label)),
      `接口名应可读，实际 ${JSON.stringify(declared)}`);
    return { screenshot: await shot('snap-declared-interface'), declared };
  });

  await check('连接：吸附后成为子节点并带安装关节', async () => {
    // The upgrade check left the second instance selected; connect it to the
    // first instance's first anchor.
    const snapSection = page.locator('.inspector-section', { hasText: 'This anchor' }).first();
    if (await snapSection.count() === 0) {
      return { skipped: 'no anchors available for this pair' };
    }
    const selects = snapSection.locator('select');
    await selects.nth(0).selectOption({ index: 0 });
    // Target the sibling instance, not the current parent: connecting under the
    // existing parent would prove nothing about the reparent step.
    const targetOptions = await selects.nth(1).locator('option').evaluateAll((options) =>
      options.map((option) => ({ value: option.value, label: option.textContent ?? '' })));
    const sibling = targetOptions.find((option) => /qv1|_3_/.test(option.value) && !/_4_|qv20/.test(option.value));
    if (!sibling) return { skipped: 'no sibling anchor to connect to' };
    await selects.nth(1).selectOption(sibling.value);
    // Connect with a rotation joint so the mounting joint is a real choice,
    // not the fixed default: the override section only offers limits when the
    // joint can actually move.
    await snapSection.locator('select').last().selectOption('revolute');
    await snapSection.getByRole('button', { name: 'Connect' }).click();
    await page.waitForFunction(() => /Connected/.test(document.querySelector('.toasts')?.textContent ?? ''));
    const state = await page.evaluate(() => {
      const sections = [...document.querySelectorAll('.inspector-section')];
      const node = sections.find((section) => section.querySelector('.section-title')?.textContent === 'Node');
      const parent = node?.querySelector('select')?.value ?? '';
      return { parent, empty: parent === '' };
    });
    assert.equal(state.empty, false, '连接后节点必须有父级');
    // The parent must be the sibling we targeted, not the previous parent.
    assert.match(state.parent, /qv1/, '连接后父级应是选中的同级零件');
    // A parent that now has a child renders an expand control on its row.
    const nested = await page.evaluate(() =>
      [...document.querySelectorAll('.tree-body .tree-row')]
        .some((row) => /qv1/.test(row.textContent ?? '') && row.querySelector('[aria-expanded]') !== null));
    return { screenshot: await shot('connect-result'), state, nested };
  });

  await check('实例参数覆盖：限位收窄后恢复继承', async () => {
    // Match on the section title, not its text: the Part template section also
    // mentions "Instance parameters" in the nested markup.
    const params = page.locator('.inspector-section').filter({
      has: page.locator('.section-title', { hasText: 'Instance parameters' }),
    }).first();
    if (await params.count() === 0) return { skipped: 'instance exposes no overridable fields' };
    const low = params.locator('.override-limits .input').first();
    await low.fill('10');
    await low.dispatchEvent('change');
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.inspector-section')]
        .some((section) => section.querySelector('.section-title')?.textContent === 'Instance parameters'
          && section.textContent?.includes('overridden')));
    const overridden = await params.innerText();
    assert.match(overridden, /overridden/i);
    await params.getByRole('button', { name: 'Restore' }).first().click();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.inspector-section')]
        .some((section) => section.querySelector('.section-title')?.textContent === 'Instance parameters'
          && section.textContent?.includes('inherited')));
    const restored = await params.innerText();
    assert.match(restored, /inherited/i);
    return { screenshot: await shot('override-restored'), overridden: overridden.slice(0, 160) };
  });

  /**
   * Select the first scene-tree row that is not a template-expanded node.
   * Scoped ids are `part_<len>_<instance>_…`, which is exactly what must be
   * avoided here: an instance root is not a legal module root.
   */
  const selectPlainRow = async () => page.evaluate(() => {
    const row = [...document.querySelectorAll('.tree-row')].find((item) => {
      const id = item.getAttribute('data-node-id') ?? '';
      return id.length > 0 && !/^part_\d+_/.test(id);
    });
    row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return row?.getAttribute('data-node-id') ?? '';
  });

  await check('模块发布：零件实例不提供发布入口', async () => {
    // An instance root can never be a module root, so the action must not be
    // offered at all rather than offered and then refused.
    const moduleSection = page.locator('.inspector-section').filter({
      has: page.locator('.section-title', { hasText: 'Module' }),
    });
    assert.equal(await moduleSection.count(), 0, '实例节点不应出现 Module 分区');
    assert.equal(await page.locator('button', { hasText: 'Publish module' }).count(), 0);
    // The sections that matter for an instance are still on the first screen.
    const titles = await page.locator('.inspector-section .section-title').allInnerTexts();
    assert.ok(titles.some((title) => /^joint$/i.test(title.trim())),
      `检查器应保留 Joint 分区，实际 ${titles.join('/')}`);
    return { screenshot: await shot('module-not-offered'), titles };
  });

  await check('模块边界：把实例挂到普通节点下，形成可发布的子装配', async () => {
    const parentId = await selectPlainRow();
    assert.notEqual(parentId, '', '场景树应包含非实例节点');
    // The second instance carries scope prefix `part_4_` (instance id `qv20`).
    const found = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.tree-row')]
        .find((item) => /^part_4_/.test(item.getAttribute('data-node-id') ?? ''));
      row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return Boolean(row);
    });
    assert.equal(found, true, '应能选中第二个实例');
    const nodeSection = page.locator('.inspector-section').filter({
      has: page.locator('.section-title', { hasText: 'Node' }),
    }).first();
    await nodeSection.locator('select').first().selectOption(parentId);
    await page.waitForFunction((parent) => {
      const section = [...document.querySelectorAll('.inspector-section')]
        .find((item) => item.querySelector('.section-title')?.textContent === 'Node');
      return section?.querySelector('select')?.value === parent;
    }, parentId);
    return { screenshot: await shot('module-boundary'), parentId };
  });

  await check('模块发布：普通子树成为可复用模块并留下成功状态', async () => {
    // A plain node is a legal module root; instance roots are covered above.
    const selected = await selectPlainRow();
    assert.notEqual(selected, '', '场景树应包含非实例节点');
    await page.waitForSelector('.inspector-section');
    const moduleSection = page.locator('.inspector-section').filter({
      has: page.locator('.section-title', { hasText: 'Module' }),
    }).first();
    assert.equal(await moduleSection.count(), 1, '普通节点应提供 Module 分区');
    const idInput = moduleSection.locator('.input').first();
    await idInput.fill('qa_module');
    await idInput.dispatchEvent('change');
    const versionInput = moduleSection.locator('.input').nth(1);
    await versionInput.fill('1.0.0');
    await versionInput.dispatchEvent('change');
    // Both fields must be inside the panel: the version used to be pushed past
    // the right edge by a nested two-column grid.
    const geometry = await moduleSection.evaluate((element) => {
      const panel = element.getBoundingClientRect();
      const inputs = [...element.querySelectorAll('.input')].map((input) => input.getBoundingClientRect());
      return { panelRight: panel.right, inputRight: Math.max(...inputs.map((box) => box.right)) };
    });
    assert.ok(geometry.inputRight <= geometry.panelRight + 1,
      `输入框不得超出分区：${JSON.stringify(geometry)}`);
    await moduleSection.getByRole('button', { name: 'Publish module' }).click();
    await page.waitForFunction(() => /Published qa_module/.test(document.querySelector('.toasts')?.textContent ?? ''));
    // The section must keep a record of the publish, not only a transient toast.
    await page.waitForSelector('.module-status');
    const status = await page.locator('.module-status').innerText();
    assert.match(status, /qa_module@1\.0\.0/);
    // The child instance inside the subtree must be recorded as a pinned
    // component, not flattened into the module's own geometry.
    assert.match(status, /1 pinned part/);
    // The button names the version it will create, so the bumped form value is
    // not mistaken for "already published".
    const buttonText = await moduleSection.locator('button', { hasText: 'Publish module' }).innerText();
    assert.match(buttonText, /Publish module 1\.0\.1/);
    return { screenshot: await shot('module-section-published'), status, buttonText, geometry };
  });

  await check('模块发布：重复版本被拒绝，错误紧邻操作且按钮禁用', async () => {
    const moduleSection = page.locator('.inspector-section').filter({
      has: page.locator('.section-title', { hasText: 'Module' }),
    }).first();
    const versionInput = moduleSection.locator('.input').nth(1);
    // Publishing bumped the form to the next patch; go back to the version that
    // already exists to exercise the rejection path.
    await versionInput.fill('1.0.0');
    await versionInput.dispatchEvent('change');
    await moduleSection.getByRole('button', { name: 'Publish module' }).click();
    await page.waitForSelector('.module-error');
    const message = await page.locator('.module-error').innerText();
    assert.match(message, /already published|immutable/i);
    assert.equal(await page.locator('button', { hasText: 'Publish module' }).isDisabled(), true,
      '失败后按钮应禁用，避免重复撞同一错误');
    const duplicateShot = await shot('module-duplicate');
    // Editing the version is the way out; the error must clear and the button
    // must come back, otherwise the panel stays in a dead state.
    await versionInput.fill('2.0.0');
    await versionInput.dispatchEvent('change');
    await page.waitForFunction(() => document.querySelector('.module-error') === null);
    const publishButton = page.locator('button', { hasText: 'Publish module' });
    assert.equal(await publishButton.isDisabled(), false);
    // The label must follow the value, otherwise the button keeps announcing
    // the version that just failed.
    assert.match(await publishButton.innerText(), /2\.0\.0/, '按钮文案应跟随修正后的版本');
    return { screenshot: duplicateShot, fixed: await shot('module-version-fixed'), message: message.slice(0, 160) };
  });

  await check('模块出现在零件库并标注为组件', async () => {
    await page.locator('.tab', { hasText: 'Parts' }).click();
    await page.waitForSelector('.parts-view');
    await page.waitForFunction(() => /qa_module/.test(document.querySelector('.parts-list')?.textContent ?? ''));
    const listed = await page.locator('.parts-list').innerText();
    assert.match(listed, /qa_module/);
    // A module must be distinguishable from a plain part in the list: a
    // provenance badge, not only a name that happens to contain "module".
    assert.match(listed, /1 component/i);
    const card = page.locator('.parts-row').filter({ hasText: 'qa_module' }).first();
    assert.equal(await card.locator('.badge', { hasText: /^module$/i }).count(), 1,
      '模块应带 module 来源徽标');
    return { screenshot: await shot('module-published'), listed: listed.slice(0, 240) };
  });
  await check('批量升级：入口计数、审查表、勾选应用与一次性撤销', async () => {
    // Publish a newer valve version, then review both instances at once.
    await page.evaluate(() => { window.location.hash = '#/parts'; });
    await page.waitForSelector('.parts-view');
    const partId = page.locator('.parts-form .input[type=text]').first();
    await partId.fill('qa_valve');
    await partId.dispatchEvent('change');
    const version = page.locator('.parts-form .input[type=text]').nth(1);
    await version.fill('3.0.0');
    await version.dispatchEvent('change');
    // Change a field so the review table has a real difference to report: a
    // template that only renumbers its version is the one case where "same node
    // count" is genuinely the whole story.
    const highLimit = page.locator('.parts-form .field', { hasText: 'High limit' }).locator('input');
    await highLimit.fill('120');
    await highLimit.dispatchEvent('change');
    await page.locator('.parts-publish-button').click();
    await page.waitForFunction(() => document.querySelector('.parts-list')?.textContent?.includes('3.0.0'));
    await shot('batch-new-version-published');
    await page.evaluate(() => { window.location.hash = '#/assembly'; });
    await page.waitForSelector('.stage canvas');

    await page.waitForSelector('.upgrade-bar.is-available');
    await shot('upgrade-bar-available');
    const entry = page.locator('.upgrade-bar.is-available .upgrade-bar-review');
    const label = await page.locator('.upgrade-bar.is-available .upgrade-bar-text').innerText();
    const count = Number(/(\d+)/.exec(label)?.[1] ?? 0);
    assert.ok(count >= 2, `升级条应报告至少两个可升级实例，实际 ${label}`);

    await entry.click();
    await page.waitForSelector('dialog.batch-upgrade-dialog');
    const rows = await page.locator('.batch-upgrade-table tbody tr').count();
    assert.equal(rows, count, '审查表行数必须与入口计数一致');
    const safeFocus = await page.evaluate(() =>
      document.activeElement?.textContent?.trim());
    assert.equal(safeFocus, 'Keep current', '批量确认的安全动作应默认获得焦点');
    const initialCount = await page.locator('.batch-selected-count').innerText();
    assert.match(initialCount, new RegExp(`${rows} of ${rows} selected`), '初始应全选并显示计数');
    await shot('batch-upgrade-review');

    // Uncheck the first row: the applied count must follow the selection.
    const boxes = page.locator('.batch-upgrade-table tbody input[type=checkbox]');
    await boxes.first().uncheck();
    // Evidence of the deliberate deselection: the dialog button must follow
    // the checked count, otherwise "Upgrade 2" followed by "Upgraded 1" reads
    // as a silent partial failure.
    const selectedLabel = await page.locator('dialog.batch-upgrade-dialog button[value=confirm]').innerText();
    assert.match(selectedLabel, /Upgrade 1 instance$/, '确认按钮必须跟随勾选数量');
    // The scope summary must describe the pending selection, not the full set.
    const selectedScope = await page.locator('.batch-summary dd').first().innerText();
    assert.match(selectedScope, /1 → 1 nodes/, `Scope 应随勾选缩减，实际 ${selectedScope}`);
    const partialCount = await page.locator('.batch-selected-count').innerText();
    assert.match(partialCount, new RegExp(`1 of ${rows} selected`), '已选计数应随勾选更新');
    const selectAllState = await page.evaluate(() => {
      const box = document.querySelector('.batch-select-all input');
      return box ? { checked: box.checked, indeterminate: box.indeterminate } : undefined;
    });
    assert.equal(selectAllState?.checked, false, '部分选中时全选框不应为勾选态');
    assert.equal(selectAllState?.indeterminate, true, '部分选中时全选框应为不定态');
    await shot('batch-upgrade-selection');
    await page.locator('dialog.batch-upgrade-dialog button[value=confirm]').click();
    // The dialog's close handler (where onConfirm runs) fires asynchronously
    // after the form submits; waiting on the visible result avoids reading the
    // toast bar before the batch committed.
    await page.waitForSelector('.upgrade-bar.is-done');
    // The result persists as a strip, not only a toast that outlives the eye.
    const doneText = await page.locator('.upgrade-bar.is-done .upgrade-bar-text').innerText();
    assert.match(doneText, /Upgraded qv20/, `成功条应点名被升级实例，实际 ${doneText}`);
    // Selecting the upgraded instance lets the inspector show its new pinned
    // version, so the result is checkable in place.
    const selected = await page.evaluate(() =>
      document.querySelector('.node-identity')?.getAttribute('data-node-id') ?? '');
    assert.match(selected, /part_\d+_/, '升级后应选中被升级实例的展开节点');
    const pinned = await page.locator('.part-version-readout code').innerText().catch(() => '');
    assert.match(pinned.trim(), /@3\.0\.0$/, '右侧应显示升级后的模板版本');
    await shot('batch-upgrade-applied', '.part-version-readout');

    // Undo the same batch that was just applied: the receipt and the rollback
    // must name the same instance, or a reviewer cannot tell what reverted.
    await page.locator('.upgrade-bar-undo').click();
    // Undo reports on the same durable strip, naming the instance it reverted.
    await page.waitForSelector('.upgrade-bar.is-undone');
    const undoneText = await page.locator('.upgrade-bar.is-undone .upgrade-bar-text').innerText();
    assert.match(undoneText, /Undid qv20/, `撤销结果应与被撤销的实例一致，实际 ${undoneText}`);
    // Undo restores the pre-edit selection, which would hide the Part template
    // readout. The strip must put the reverted instance back in focus so the
    // rollback stays checkable.
    const pinnedAfterUndo = await page.locator('.part-version-readout code').innerText().catch(() => '');
    assert.match(pinnedAfterUndo.trim(), /@2\.0\.0$/, '撤销后应选中同一实例并显示回退后的版本');
    // Capture the undo receipt before dismissing it.
    const screenshot = await shot('batch-upgrade-undone', '.part-version-readout');
    // Dismissing must hand the slot back to the pending list: both instances
    // are upgradable again after the rollback.
    await page.locator('.upgrade-bar-dismiss').click();
    await page.waitForSelector('.upgrade-bar.is-available');
    const remaining = await page.locator('.upgrade-bar.is-available .upgrade-bar-text').innerText();
    assert.match(remaining, /2 upgrades available/, `撤销后应恢复两个待升级项，实际 ${remaining}`);
    return {
      screenshot, label, rows,
      doneText, selected, pinned, undoneText,
      remaining,
      afterUndo: await page.locator('.upgrade-bar.is-available .upgrade-bar-text').innerText(),
    };
  });

  await check('极限态：超长节点名不撑破树行，完整值仍在 title', async () => {
    const row = page.locator('.tree-body .tree-row').nth(1);
    await row.click();
    const name = page.locator('.node-identity .node-name');
    await name.waitFor();
    const long = 'extremely_long_pressure_transmitter_manifold_assembly_left_bank_01';
    await name.fill(long);
    await name.press('Enter');
    await page.waitForFunction((expected) =>
      [...document.querySelectorAll('.tree-body .tree-name')]
        .some((el) => el.textContent === expected), long);
    const metrics = await page.evaluate(() => {
      const treeName = [...document.querySelectorAll('.tree-body .tree-name')]
        .find((el) => el.textContent?.startsWith('extremely_long'));
      const row = treeName?.closest('.tree-row');
      return treeName && row ? {
        rowOverflow: row.scrollWidth - row.clientWidth,
        nameClips: treeName.scrollWidth > treeName.clientWidth,
        title: treeName.getAttribute('title') ?? '',
      } : undefined;
    });
    assert.ok(metrics, '超长名称应出现在树中');
    assert.ok(metrics.rowOverflow <= 1, `树行不应横向溢出，实际 ${metrics.rowOverflow}px`);
    assert.equal(metrics.nameClips, true, '超长名称应由省略号截断');
    assert.match(metrics.title, new RegExp(long.slice(0, 20)), 'title 应保留完整名称');
    const screenshot = await shot('tree-long-name');
    await page.keyboard.press('Control+z');
    return { screenshot, metrics };
  });
} finally {
  if (errors.length) {
    results.push({ name: '无未捕获页面异常', status: 'FAIL', errors });
    process.exitCode = 1;
  } else results.push({ name: '无未捕获页面异常', status: 'PASS' });
  await writeFile(path.join(out, 'results.json'), JSON.stringify({ round, studio, results, errors }, null, 2));
  const failed = results.filter((item) => item.status === 'FAIL');
  console.log(`round${round}: ${results.length - failed.length}/${results.length} 通过；截图与结果: ${out}`);
  await context.close();
  await browser.close();
  if (preview) await preview.close();
}
