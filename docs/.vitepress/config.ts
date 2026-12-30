import { defineConfig } from 'vitepress';

const repo = 'https://github.com/jinliangliu/twinkit';
const site = 'https://jinliangliu.github.io/twinkit/';

export default defineConfig({
  // Published at https://jinliangliu.github.io/twinkit/docs/
  base: '/twinkit/docs/',
  title: 'TwinKit',
  description: 'WebGPU-powered open source toolkit for industrial digital twins',
  lang: 'en-US',
  themeConfig: {
    nav: [
      { text: 'Overview', link: site },
      { text: 'Guide', link: '/guide/getting-started' },
      { text: 'Architecture', link: '/guide/architecture' },
      { text: 'GitHub', link: repo },
    ],
    sidebar: [
      {
        text: 'Guide',
        items: [
          { text: 'Getting started', link: '/guide/getting-started' },
          { text: 'Studio', link: '/guide/studio' },
          { text: 'Parts / Assembly roadmap (中文)', link: '/guide/parts-assembly-plan' },
          { text: 'Viewer dual viewport plan (中文)', link: '/guide/viewer-plan' },
          { text: 'Local fault explosion plan (中文)', link: '/guide/local-fault-explosion-view' },
          { text: 'Robot sim sandbox plan (中文)', link: '/guide/robot-sim-sandbox' },
          { text: 'Motion & control (中文)', link: '/guide/studio-twin-motion' },
          { text: 'Part motion plan (中文)', link: '/guide/part-motion-plan' },
          { text: 'Asset pipeline', link: '/guide/asset-pipeline' },
          { text: 'Live telemetry', link: '/guide/telemetry' },
          { text: 'Deployment', link: '/guide/deployment' },
          { text: 'Agent access (MCP)', link: '/guide/mcp' },
          { text: 'MCP tool reference', link: '/guide/mcp-tools' },
          { text: 'Architecture', link: '/guide/architecture' },
        ],
      },
    ],
    socialLinks: [{ icon: 'github', link: repo }],
  },
});
