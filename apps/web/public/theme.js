// SPDX-License-Identifier: Apache-2.0
// Theme choice: system, light, or dark. Loaded in <head> so the page never flashes the wrong theme.
// Any button with data-theme-choice inside a .theme-switch sets it.
(() => {
  const KEY = 'mirrorTheme';
  const CHOICES = ['system', 'light', 'dark'];

  function read() {
    try {
      const value = localStorage.getItem(KEY);
      return CHOICES.includes(value) ? value : 'system';
    } catch {
      return 'system';
    }
  }

  let current = read();

  function apply(choice) {
    current = choice;
    const root = document.documentElement;
    if (choice === 'system') delete root.dataset.theme;
    else root.dataset.theme = choice;
    for (const button of document.querySelectorAll('[data-theme-choice]')) {
      button.setAttribute('aria-pressed', String(button.dataset.themeChoice === choice));
    }
  }

  apply(current);
  document.addEventListener('DOMContentLoaded', () => apply(current));
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-theme-choice]');
    if (!button) return;
    try {
      localStorage.setItem(KEY, button.dataset.themeChoice);
    } catch {
      /* private mode: the choice lasts for this page only */
    }
    apply(button.dataset.themeChoice);
  });
})();
