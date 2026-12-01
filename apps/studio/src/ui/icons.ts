/**
 * Small line icons, shared by the header and the assembly workspace.
 *
 * Inline SVG rather than a font or a sprite: there are a handful of them, they
 * inherit `currentColor` so a hover state is a CSS change, and nothing here
 * needs to be fetched.
 */

/** The bin, for every action that deletes something. */
export function trashIcon(size = 14): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ['M2.5 4h11', 'M6 4V2.6h4V4', 'M4 4l.7 9.1h6.6L12 4', 'M6.6 6.6v4.2M9.4 6.6v4.2']) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/**
 * A page with a minus, for removing a document from a list.
 *
 * Deliberately not the bin: the scene tree's bin clears its nodes, and two
 * identical glyphs one panel apart, with two different consequences, is the
 * kind of ambiguity that costs a mis-click on a 500-part assembly.
 */
export function documentMinusIcon(size = 14): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ['M4 2.2h5.3l3.3 3.3v8.3H4z', 'M9.3 2.2v3.3h3.3', 'M6.4 9.7h3.4']) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
