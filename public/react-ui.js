import { createElement as h, memo } from './react.js';
import { iconPaths } from './icons.js';

// The paths come exclusively from the bundled Lucide dictionary. Names,
// machine labels and API data are never interpreted as markup.
export const Icon = memo(function Icon({ name, size = 18 }) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round',
    strokeLinejoin: 'round', 'aria-hidden': true,
    dangerouslySetInnerHTML: { __html: iconPaths(name) },
  });
});
