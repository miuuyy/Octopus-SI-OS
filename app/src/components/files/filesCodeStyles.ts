export const filesCodeSurfaceCss = `
[data-file] {
    
  --octopus-diffs-surface: var(--color-surface);
  --octopus-diffs-context-surface: color-mix(
  in srgb,
  var(--octopus-diffs-surface) 94%,
  var(--color-surface)
);
  --octopus-diffs-separator-surface: color-mix(
  in srgb,
  var(--octopus-diffs-surface) 94%,
  var(--color-text-info)
);
  --octopus-diffs-hover-surface: color-mix(
  in srgb,
  var(--octopus-diffs-surface) 92%,
  var(--color-surface)
);
  
  --diffs-dark: var(--color-text);
  --diffs-light: var(--color-text);
  --diffs-bg-context-override: var(--octopus-diffs-context-surface);
  --diffs-bg-separator-override: var(--octopus-diffs-separator-surface);
  --diffs-bg-hover-override: var(--octopus-diffs-hover-surface);

    --diffs-bg: var(--color-surface) !important;
    background-color: var(--color-surface) !important;
  }

  [data-file] [data-language-symbol-highlight] {
    background-color: var(--color-background-primary-ghost-hover) !important;
  }

  [data-file] [data-utility-button] {
    background-color: var(--color-text);
    color: var(--color-surface-secondary);
    border: none;
    border-radius: 4px;
    margin-right: 0;
  }

  [data-file] [data-utility-button]:hover {
    background-color: color-mix(
      in srgb,
      var(--color-text) 88%,
      var(--color-surface-secondary)
    );
  }

  [data-file] [data-selected-line][data-line-annotation] {
    background-color: var(--diffs-bg);
  }

  [data-file] [data-code] {
    scrollbar-gutter: auto;
  }
`;
