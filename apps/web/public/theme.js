// SPDX-License-Identifier: Apache-2.0
// Theme choice: system, light, or dark. Loaded in <head> so the page never flashes the wrong theme.
(() => {
  const KEY = 'mirrorTheme';
  const ORDER = ['system', 'light', 'dark'];

  function read() {
    try {
      const value = localStorage.getItem(KEY);
      return ORDER.includes(value) ? value : 'system';
    } catch {
      return 'system';
    }
  }

  function apply(choice) {
    const root = document.documentElement;
    if (choice === 'system') delete root.dataset.theme;
    else root.dataset.theme = choice;
    for (const button of document.querySelectorAll('.theme-toggle')) {
      button.dataset.choice = choice;
      const label = `Theme: ${choice}`;
      button.setAttribute('aria-label', label);
      button.title = label;
    }
  }

  let current = read();
  apply(current);
  document.addEventListener('DOMContentLoaded', () => {
    apply(current);
    for (const button of document.querySelectorAll('.theme-toggle')) {
      button.addEventListener('click', () => {
        const next = ORDER[(ORDER.indexOf(current) + 1) % ORDER.length];
        current = next;
        try {
          localStorage.setItem(KEY, next);
        } catch {
          /* private mode: the choice lasts for this page only */
        }
        apply(next);
      });
    }
  });
})();
