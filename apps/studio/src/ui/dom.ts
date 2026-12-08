export type Child = Node | string | number | null | undefined | false;

type AttrValue = string | number | boolean | null | undefined;

/**
 * Minimal element factory. Studio is a dense, panel-driven tool; a framework
 * would add a build step and a state model without removing any of the DOM
 * work, so the views build nodes directly.
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, AttrValue> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') element.className = String(value);
    else if (key === 'text') element.textContent = String(value);
    else if (key === 'value' && element instanceof HTMLInputElement) element.value = String(value);
    else element.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    element.append(child instanceof Node ? child : String(child));
  }
  return element;
}

export function clear(node: HTMLElement): void {
  // `replaceChildren()` detaches the old subtree in one operation. Removing
  // children one at a time can throw "the node to be removed is not a child"
  // when a focused input's blur handler re-renders the same container mid-loop.
  // The fallback keeps the DOM-free tests, whose stub only implements
  // `firstChild`/`removeChild`, working unchanged.
  if (typeof node.replaceChildren === 'function') node.replaceChildren();
  else while (node.firstChild) node.removeChild(node.firstChild);
}

/** A labelled form row: label on the left, control on the right. */
export function field(label: string, control: HTMLElement): HTMLLabelElement {
  return el('label', { class: 'field' }, el('span', { class: 'field-label', text: label }), control);
}

export function button(
  label: string,
  onClick: () => void,
  variant: 'primary' | 'ghost' | 'danger' = 'ghost',
  title?: string,
): HTMLButtonElement {
  const element = el('button', { class: `btn btn-${variant}`, type: 'button', text: label });
  if (title) element.title = title;
  element.addEventListener('click', onClick);
  return element;
}

/** Number input that reports only finite values, so a cleared field cannot
 * write `NaN` into the draft. */
export function numberInput(value: number, onChange: (next: number) => void, step = 0.01): HTMLInputElement {
  const input = el('input', { class: 'input', type: 'number', step, value: String(value) });
  input.addEventListener('change', () => {
    const parsed = Number(input.value);
    if (Number.isFinite(parsed)) onChange(parsed);
    else input.value = String(value);
  });
  return input;
}

export function selectInput<T extends string>(
  options: readonly { value: T; label: string }[],
  value: T,
  onChange: (next: T) => void,
): HTMLSelectElement {
  const element = el('select', { class: 'input' });
  for (const option of options) {
    const node = el('option', { value: option.value, text: option.label });
    if (option.value === value) node.selected = true;
    element.append(node);
  }
  element.addEventListener('change', () => onChange(element.value as T));
  return element;
}

export function badge(text: string, tone: 'neutral' | 'accent' | 'warn' | 'ok' | 'error' = 'neutral'): HTMLSpanElement {
  return el('span', { class: `badge badge-${tone}`, text });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * A part's bounding size, in millimetres.
 *
 * Millimetres because that is what the drawing and the standard are in: a
 * DN80 flange is "200 mm", not "0.2 m", and rounding metres to two decimals
 * would turn a gasket's 8 mm into 0.01. The numbers come from the geometry, so
 * they also distinguish the six same-shaped flanges of different bores.
 */
export function formatDimensions(size: readonly number[] | undefined): string {
  if (!size || size.length < 3) return '';
  const mm = size.slice(0, 3).map((value) => (Number.isFinite(value) ? Math.round(value * 1000) : undefined));
  if (mm.some((value) => value === undefined)) return '';
  return `${mm.join(' × ')} mm`;
}
