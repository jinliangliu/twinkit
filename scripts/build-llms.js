#!/usr/bin/env node
/**
 * Generate the machine-readable docs an agent reads before it reads anything
 * else:
 *
 *   docs/public/llms.txt        a curated index (llmstxt.org shape)
 *   docs/public/llms-full.txt   every guide, in reading order
 *   docs/guide/mcp-tools.md     the MCP tool reference, from the real registry
 *
 * The tool section is not hand-written: `registerTools` is called against a
 * recording stub, so the page shows exactly the tools, titles, descriptions,
 * parameters and annotations an agent would receive. A tool that is renamed or
 * loses its description fails `--check` instead of drifting out of the docs.
 *
 * Run after `pnpm build` (it imports `packages/mcp/dist`). `--check` renders
 * into memory and compares with the committed files; the test suite uses it.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');

/** Guides in the order a reader should meet them. Summaries are curated. */
const DOCS = [
  ['README.md', 'What TwinKit is, the package map and the safety boundary'],
  ['docs/guide/getting-started.md', 'Install, build, and run Studio, viewer and registry'],
  ['docs/guide/studio.md', 'Authoring: tree, viewport, snap, measure, section, publish'],
  ['docs/guide/asset-pipeline.md', 'STEP to Draco GLB plus a validated asset manifest'],
  ['docs/guide/telemetry.md', 'WebSocket telemetry, reconnect, staleness and simulation'],
  ['docs/guide/deployment.md', 'Registry, twin, nginx, WebGPU secure contexts'],
  ['docs/guide/mcp.md', 'What the MCP server does and the loop an agent runs'],
  ['docs/guide/mcp-tools.md', 'Every MCP tool, parameter and annotation'],
  ['docs/guide/architecture.md', 'Package boundaries and rendering model'],
  ['docs/guide/flow-replay-plan.md', 'Review-stage plan for replaying simulated in-pipe flow'],
  ['docs/guide/part-motion-plan.md', 'Design plan for semantic part motion, presets and kinematic links'],
];

/** Extra context an agent benefits from but that is not a guide page. */
const EXTRA = [
  ['ARCHITECTURE.md', 'Long-form architecture: principles, package boundaries, data flow'],
  ['packages/mcp/README.md', 'MCP tools, resources and prompts, with CLI and HTTP usage'],
  ['packages/core/README.md', 'Scene graph, joint and presentation maths'],
  ['packages/authoring/README.md', 'The DOM-free design-time draft model'],
  ['apps/viewer/README.md', 'The read-only viewer and its controls'],
];

const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');
const fail = (message) => {
  console.error(`build-llms: ${message}`);
  process.exit(1);
};

function titleOf(markdown, fallback) {
  const match = markdown.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : fallback;
}

function firstParagraph(markdown) {
  const body = markdown.replace(/^---[\s\S]*?---\s*/, '');
  for (const block of body.split(/\n\s*\n/)) {
    const text = block.replace(/^#+\s.*$/gm, '').trim();
    if (!text || text.startsWith('>') || text.startsWith('```')) continue;
    return text.replace(/\s+/g, ' ').slice(0, 220);
  }
  return '';
}

function firstSentence(text) {
  const match = text.match(/^(.+?[.!?])(\s|$)/);
  return (match ? match[1] : text).trim();
}

/** Angle brackets in prose are HTML to Vue; escape them outside code spans. */
function escapeAngles(text) {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Load the MCP tool records by running the real registration function. */
async function loadTools() {
  const dist = path.join(ROOT, 'packages/mcp/dist');
  if (!existsSync(path.join(dist, 'tools.js'))) {
    fail('packages/mcp/dist is missing; run `pnpm build` first.');
  }
  const { registerTools } = await import(new URL('../packages/mcp/dist/tools.js', import.meta.url));
  const { TwinWorkspace } = await import(new URL('../packages/mcp/dist/workspace.js', import.meta.url));

  const workspace = await TwinWorkspace.open(ROOT);
  const tools = [];
  const recorder = {
    registerTool(name, config) {
      tools.push({ name, ...config });
    },
  };
  // Register every tool, including the gated converter, so the reference is complete.
  registerTools(recorder, workspace, { allowConvert: true });

  for (const tool of tools) {
    if (!tool.title) fail(`${tool.name} has no title`);
    if (!tool.description) fail(`${tool.name} has no description`);
    if (!/[.!?]$/.test(firstSentence(tool.description))) {
      fail(`${tool.name} description must start with a sentence that ends in . ! or ?`);
    }
  }
  return tools;
}

function schemaType(schema) {
  let current = schema;
  let optional = false;
  let fallback;
  for (let depth = 0; depth < 4 && current?._def; depth += 1) {
    const kind = current._def.typeName;
    if (kind === 'ZodOptional') {
      optional = true;
      current = current._def.innerType;
    } else if (kind === 'ZodDefault') {
      try {
        fallback = current._def.defaultValue();
      } catch {
        fallback = undefined;
      }
      optional = true;
      current = current._def.innerType;
    } else {
      break;
    }
  }
  const name = (current?._def?.typeName ?? 'ZodUnknown').replace(/^Zod/, '').toLowerCase();
  return { name, optional, fallback };
}

function renderParameters(shape) {
  const entries = Object.entries(shape ?? {});
  if (entries.length === 0) return '_No parameters._\n';

  const rows = entries.map(([name, schema]) => {
    const { name: type, optional, fallback } = schemaType(schema);
    const description = escapeAngles(schema?.description ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ');
    const def = fallback === undefined ? '' : ` (default: \`${JSON.stringify(fallback)}\`)`;
    return `| \`${name}\` | ${type} | ${optional ? 'no' : 'yes'} | ${description}${def} |`;
  });
  return ['| Parameter | Type | Required | Description |', '| --- | --- | --- | --- |', ...rows].join('\n') + '\n';
}

function renderTool(tool) {
  const annotations = tool.annotations ?? {};
  const flags = [
    annotations.readOnlyHint ? 'read-only' : 'writes session state',
    annotations.idempotentHint ? 'idempotent' : undefined,
    annotations.destructiveHint === false ? 'non-destructive' : undefined,
  ].filter(Boolean);

  return [
    `## \`${tool.name}\``,
    '',
    `**${tool.title}** · ${flags.join(' · ')}`,
    '',
    escapeAngles(tool.description),
    '',
    renderParameters(tool.inputSchema),
  ].join('\n');
}

function renderToolPage(tools) {
  return [
    '# MCP tool reference',
    '',
    '<!-- Generated by scripts/build-llms.js from the registered tools. Do not edit. -->',
    '',
    'This is the tool surface an agent sees: names, titles, descriptions, parameters and',
    'annotations, taken from the same registration call the server uses. A tool disabled with',
    '`--no-convert` is listed here too, marked in its description.',
    '',
    `**${tools.length} tools.** Read [Agent access (MCP)](./mcp.html) for the workflow.`,
    '',
    ...tools.map((tool) => renderTool(tool) + '\n---\n'),
  ].join('\n');
}

function renderIndex(tools, docs) {
  const primary = docs.filter((doc) => !doc.extra);
  const extras = docs.filter((doc) => doc.extra);
  const lines = [
    '# TwinKit',
    '',
    '> WebGPU-powered open source toolkit for industrial digital twins: STEP to Draco GLB,',
    '> versioned assembly definitions, a twin service, and Studio/viewer frontends.',
    '',
    'TwinKit is an Apache-2.0 TypeScript monorepo. The protocol package is the contract;',
    '`core` owns scene, joint and presentation maths; `authoring` owns the design-time draft;',
    '`runtime`, `registry` and the twin service run published definitions. The MCP server exposes',
    'the same operations to agents. Nothing in this project commands equipment.',
    '',
    '## Docs',
    '',
    ...primary.map((doc) => `- [${doc.title}](${doc.url}): ${doc.summary}`),
    '',
    '## Also useful',
    '',
    ...extras.map((doc) => `- [${doc.title}](${doc.url}): ${doc.summary}`),
    '',
    '## MCP tools',
    '',
    'Start with `twinkit_workspace_summary`, then `twinkit_open_assembly`. Descriptions and',
    'parameters are in [the tool reference](./guide/mcp-tools.html).',
    '',
    ...tools.map((tool) => `- \`${tool.name}\` — ${firstSentence(tool.description)}`),
    '',
    '## Full text',
    '',
    '- [llms-full.txt](./llms-full.txt): every guide above in one file, ready to paste into a context.',
    '',
    '## Source',
    '',
    '- [GitHub repository](https://github.com/jinliangliu/twinkit)',
    '',
  ];
  return lines.join('\n');
}

function renderFull(docs, tools) {
  const sections = [
    '# TwinKit — full documentation',
    '',
    '<!-- Generated by scripts/build-llms.js. Do not edit. -->',
    '',
    'Every guide in reading order, followed by the generated MCP tool reference.',
    '',
  ];
  for (const doc of docs) {
    // Relative links inside an embedded README resolve against the docs URL
    // (/twinkit/docs/llms-full.txt), not the repository root. Point them at
    // GitHub so they keep working from either location.
    const body = doc.body
      .replace(/\]\((\.\/[^)]+)\)/g, (_, rel) => `](https://github.com/jinliangliu/twinkit/blob/main/${rel.slice(2)})`)
      .replace(/\]\(\/guide\/([^)#]+)\)/g, '](./guide/$1.html)');
    sections.push(`\n---\n\n<!-- Source: ${doc.file} -->\n\n${body.trim()}\n`);
  }
  return sections.join('\n');
}

const tools = await loadTools();
const toolPage = renderToolPage(tools);

const docs = [];
for (const [file, summary] of DOCS) {
  if (file === 'docs/guide/mcp-tools.md') {
    docs.push({
      file,
      url: './guide/mcp-tools.html',
      title: 'MCP tool reference',
      summary,
      body: toolPage,
    });
    continue;
  }
  if (!existsSync(path.join(ROOT, file))) fail(`missing doc: ${file}`);
  const body = read(file);
  docs.push({ file, url: urlOf(file), title: titleOf(body, file), summary: summary || firstParagraph(body), body });
}
for (const [file, summary] of EXTRA) {
  if (!existsSync(path.join(ROOT, file))) continue;
  const body = read(file);
  docs.push({ file, url: urlOf(file), title: titleOf(body, file), summary, body, extra: true });
}

function urlOf(file) {
  // Relative so the same files work under the VitePress base (/twinkit/docs/).
  if (file === 'README.md' || file === 'docs/index.md') return './';
  if (file === 'ARCHITECTURE.md') {
    return 'https://github.com/jinliangliu/twinkit/blob/main/ARCHITECTURE.md';
  }
  if (file.startsWith('docs/')) return './' + file.replace(/^docs\//, '').replace(/\.md$/, '.html');
  return `https://github.com/jinliangliu/twinkit/blob/main/${file}`;
}

const index = renderIndex(tools, docs);
const full = renderFull(docs, tools);

const outputs = new Map([
  ['docs/public/llms.txt', index],
  ['docs/public/llms-full.txt', full],
  ['docs/guide/mcp-tools.md', toolPage],
]);

if (CHECK) {
  const stale = [];
  for (const [file, content] of outputs) {
    const absolute = path.join(ROOT, file);
    if (!existsSync(absolute) || readFileSync(absolute, 'utf8') !== content) stale.push(file);
  }
  if (stale.length > 0) {
    fail(`generated docs are stale: ${stale.join(', ')}. Run \`node scripts/build-llms.js\`.`);
  }
  console.log(`build-llms: up to date (${tools.length} tools, ${docs.length} documents)`);
  process.exit(0);
}

for (const [file, content] of outputs) {
  const absolute = path.join(ROOT, file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, 'utf8');
  console.log(`build-llms: wrote ${file} (${content.length} bytes)`);
}

// Touch the checkout index only when the caller wants a commit-sized diff.
if (process.env.TWINKIT_LLMS_GIT_ADD === '1') {
  execFileSync('git', ['add', ...outputs.keys()], { cwd: ROOT, stdio: 'inherit' });
}
