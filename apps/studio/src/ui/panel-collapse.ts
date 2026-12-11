/**
 * Collapse/expand for the left panels (scene tree, asset library).
 *
 * Both left views are the surface an operator spends the day in, and on a
 * narrow window — or a large assembly — the panel is the first thing that has
 * to give. The seam already lets the tree be resized; this lets it disappear,
 * and come back exactly as it was.
 *
 * The collapsed state is a *rail*: a 36 px column showing the panel's title
 * rotated, with one control that brings it back. A rail, not `display: none`,
 * because a vanished panel reads as a broken layout — the operator cannot tell
 * "collapsed" from "crashed", and nothing on screen says how to get it back.
 *
 * The preference is per view and persists in `localStorage`; the restored
 * *width* is the resizer's own business (it clamps against the window on every
 * layout), so collapsing never writes to `--tree-w` and expanding does not
 * have to guess a width.
 */

export const COLLAPSE_KEY = {
  tree: 'twinkit.studio.treeCollapsed.v1',
  library: 'twinkit.studio.libraryCollapsed.v1',
} as const;

export type PanelCollapseKey = (typeof COLLAPSE_KEY)[keyof typeof COLLAPSE_KEY];

/** Read the persisted state. Storage disabled reads as "expanded". */
export function readCollapsed(key: PanelCollapseKey): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

export function writeCollapsed(key: PanelCollapseKey, collapsed: boolean): void {
  try {
    localStorage.setItem(key, collapsed ? '1' : '0');
  } catch {
    // Storage full or disabled: the toggle still works, it just forgets.
  }
}

/** The title shown on the rail, vertical so a 36 px column can carry it. */
function railLabel(title: string): HTMLElement {
  const span = document.createElement('span');
  span.className = 'panel-collapse-rail-label';
  span.textContent = title;
  return span;
}

/**
 * Build the rail for one panel and wire the toggle.
 *
 * `apply` receives the new state and is responsible for everything else:
 * hiding the panel body, moving the splitter, redrawing the viewport. The
 * module owns persistence and the rail's own DOM only.
 *
 * Returns the rail element. The caller appends it inside the panel container
 * (a grid child) and the toggle button wherever it belongs — the scene tree
 * puts its toggle in the panel header, next to the other controls.
 */
export function panelCollapseRail(
  title: string,
  key: PanelCollapseKey,
  apply: (collapsed: boolean) => void,
): HTMLElement {
  const rail = document.createElement('div');
  rail.className = 'panel-collapse-rail';
  rail.hidden = true;
  // The rail is the panel's whole identity while collapsed: it says what is
  // behind it and offers the one control that matters.
  const label = railLabel(title);
  const expandButton = document.createElement('button');
  expandButton.type = 'button';
  expandButton.className = 'icon-btn panel-collapse-expand';
  expandButton.title = `Expand the ${title.toLowerCase()}`;
  expandButton.setAttribute('aria-label', `Expand the ${title.toLowerCase()}`);
  expandButton.append(collapseIcon(false));
  expandButton.addEventListener('click', () => {
    writeCollapsed(key, false);
    apply(false);
  });
  rail.append(label, expandButton);
  return rail;
}

/**
 * The chevron language the tree already uses: a right-pointing chevron means
 * "open me", a left-pointing one "close me". Reused here so the two controls
 * read as one system.
 */
export function collapseIcon(collapsed: boolean): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'panel-collapse-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  // Chevron pointing left (collapse) or right (expand).
  path.setAttribute('d', collapsed ? 'M6 3.5 L10.5 8 L6 12.5' : 'M10 3.5 L5.5 8 L10 12.5');
  svg.append(path);
  return svg;
}