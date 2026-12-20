const { themes } = require('prism-react-renderer');

const createTailwindPlugin = async () => ({
  name: 'frameleaf-tailwindcss',
  configurePostCss(options) {
    options.plugins.push(require('@tailwindcss/postcss'));
    return options;
  },
});

const supportButtonHtml = [
  '<a href="/overview/support-the-project"',
  'class="buy-button inline-block no-underline hover:no-underline bg-frameleaf-primary dark:bg-frameleaf-dark-primary text-white dark:text-black hover:text-white dark:hover:text-black rounded-xl">',
  'Support Frameleaf</a>',
].join(' ');

const navbarConfig = {
  logo: {
    alt: 'Frameleaf Logo',
    className: 'rounded-none',
    src: 'img/frameleaf-logo-inline-light.svg',
    srcDark: 'img/frameleaf-logo-inline-dark.svg',
  },
  items: [
    { href: 'https://github.com/Frameleaf/frameleaf-app', label: 'GitHub', position: 'right' },
    { position: 'right', type: 'html', value: supportButtonHtml },
  ],
};

const footerConfig = {
  style: 'light',
  copyright: 'Frameleaf is open-source software licensed under the GNU AGPL v3.',
  links: [
    {
      title: 'Frameleaf',
      items: [
        { href: 'https://github.com/Frameleaf/frameleaf-app/releases', label: 'Releases' },
        { label: 'Support Frameleaf', to: '/overview/support-the-project' },
      ],
    },
    {
      title: 'Community',
      items: [{ href: 'https://github.com/Frameleaf/frameleaf-app/discussions', label: 'Discussions' }],
    },
    {
      title: 'Source',
      items: [{ href: 'https://github.com/Frameleaf/frameleaf-app', label: 'GitHub' }],
    },
  ],
};

const classicPreset = [
  'classic',
  {
    docs: {
      editUrl: 'https://github.com/Frameleaf/frameleaf-app/tree/main/docs/',
      routeBasePath: '/',
      showLastUpdateAuthor: true,
      showLastUpdateTime: true,
      sidebarPath: require.resolve('./sidebars.js'),
    },
    theme: { customCss: require.resolve('./src/css/custom.css') },
  },
];

const prismConfig = {
  additionalLanguages: ['bash', 'diff', 'nginx', 'powershell', 'sql'],
  darkTheme: themes.dracula,
  theme: themes.github,
};

/** @type {import('@docusaurus/types').Config} */
module.exports = {
  title: 'Frameleaf',
  tagline: 'Private, self-hosted photo and video library platform',
  url: 'https://help.frameleaf.app',
  baseUrl: '/',
  favicon: 'img/favicon.png',
  onBrokenLinks: 'throw',
  organizationName: 'Frameleaf',
  projectName: 'frameleaf-app',
  deploymentBranch: 'gh-pages',
  i18n: { defaultLocale: 'en', locales: ['en'] },
  markdown: { mermaid: true, hooks: { onBrokenMarkdownLinks: 'warn' } },
  themes: ['@docusaurus/theme-mermaid'],
  plugins: [createTailwindPlugin, require.resolve('docusaurus-lunr-search')],
  presets: [classicPreset],
  themeConfig: {
    docs: { sidebar: { autoCollapseCategories: false } },
    footer: footerConfig,
    image: 'img/feature-panel.png',
    navbar: navbarConfig,
    prism: prismConfig,
    tableOfContents: { maxHeadingLevel: 4, minHeadingLevel: 2 },
  },
};
