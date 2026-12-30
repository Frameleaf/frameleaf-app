/** The pages follow the browser's light or dark theme, also when it changes while they are open. */
const dark = matchMedia('(prefers-color-scheme: dark)');
const apply = () =>
  document.documentElement.classList.toggle('dark', dark.matches);
dark.addEventListener('change', apply);
apply();
