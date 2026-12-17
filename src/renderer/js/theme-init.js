// @ts-check
(() => {
  const colorScheme = window.matchMedia('(prefers-color-scheme: dark)');
  const apply = () => {
    document.documentElement.dataset.theme = colorScheme.matches ? 'dark' : 'light';
    window.dispatchEvent(new Event('sshdeck-theme'));
  };
  colorScheme.addEventListener('change', apply);
  apply();
})();
