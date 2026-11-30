import { defineConfig } from 'vitepress';

const repo = 'https://github.com/jinliangliu/twinkit';

export default defineConfig({
  title: 'TwinKit',
  description: 'WebGPU-powered open source toolkit for industrial digital twins',
  lang: 'en-US',
  themeConfig: {
    nav: [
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
          { text: 'Motion & control (中文)', link: '/guide/studio-twin-motion' },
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
