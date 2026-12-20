/** @type {import('tailwindcss').Config} */
const tailwindConfig = {
  content: ['./{docs,blog}/**/*.{md,mdx}', './src/**/*.{js,jsx,ts,tsx}'],
  corePlugins: {
    preflight: false,
  },
  darkMode: ['class', '[data-theme="dark"]'],
  plugins: [],
  theme: {
    extend: {
      colors: {
        'frameleaf-dark-primary': '#adcbfa',
        'frameleaf-primary': '#4250af',
      },
    },
  },
};

module.exports = tailwindConfig;
