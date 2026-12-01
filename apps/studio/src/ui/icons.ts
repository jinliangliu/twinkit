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

/**
 * An eye, open or struck through.
 *
 * Visibility is the one tree state an operator reads at rest, so it gets a
 * glyph rather than a dot: a row that is out of the scene must say so without
 * being hovered.
 */
export function eyeIcon(visible: boolean, size = 13): SVGSVGElement {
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
  const paths = visible
    ? ['M1.6 8S4.1 3.6 8 3.6 14.4 8 14.4 8 11.9 12.4 8 12.4 1.6 8 1.6 8Z']
    : ['M1.6 8S4.1 3.6 8 3.6 14.4 8 14.4 8a13 13 0 0 1-2.2 2.6', 'M6.4 6.5a2.3 2.3 0 0 0 3.2 3.2', 'M2.4 13.6 13.6 2.4'];
  for (const d of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  if (visible) {
    const pupil = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    pupil.setAttribute('cx', '8');
    pupil.setAttribute('cy', '8');
    pupil.setAttribute('r', '2.1');
    svg.append(pupil);
  }
  return svg;
}
