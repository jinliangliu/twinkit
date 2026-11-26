/**
 * Assembly workspace: tree, viewport, inspector, publish.
 *
 * The three panels never disagree because they all read the same draft and the
 * viewport is re-posed from it after every edit. Publishing is the only path
 * out, and it runs the runtime's own validator before offering a file.
 */
import {
  anchorsOf,
  authoredAxisAngle,
  bumpVersion,
  isDescendant,
  measureAnchors,
  serializeDefinition,
  worldPose,
} from '@twinkit/authoring';
import type { ConstraintKind, DraftNode } from '@twinkit/authoring';
import type { ExplodeMode } from '@twinkit/core';
import { parseAssemblyDefinition } from '@twinkit/protocol';
import type { Vec3 } from '@twinkit/protocol';

import type { StudioApp } from '../app';
import type { SectionState, StandardView, StudioViewport } from '../render/viewport';
import { ViewCube } from '../render/view-cube';
import { badge, button, clear, el, field, numberInput, selectInput } from '../ui/dom';

/** Camera presets, matching the viewer's keys so the two apps feel the same. */
const VIEWS: { view: StandardView; label: string; key: string }[] = [
  { view: 'iso', label: 'Iso', key: '1' },
  { view: 'front', label: 'Front', key: '2' },
  { view: 'back', label: 'Back', key: '3' },
  { view: 'left', label: 'Left', key: '4' },
  { view: 'right', label: 'Right', key: '5' },
  { view: 'top', label: 'Top', key: '6' },
  { view: 'bottom', label: 'Bottom', key: '7' },
];

const VIEW_KEYS: Record<string, StandardView> = Object.fromEntries(
  VIEWS.map((item) => [item.key, item.view]),
) as Record<string, StandardView>;

/** Icon-only tool for the stage rail; the tooltip carries the name. */
function toolButton(label: string, tooltip: string, paths: string): HTMLButtonElement {
  const element = el('button', { class: 'stage-tool', type: 'button', title: tooltip });
  element.setAttribute('aria-label', label);
  element.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true">${paths}</svg>`;
  return element;
}

const CONSTRAINT_LABELS: { value: ConstraintKind; label: string }[] = [
  { value: 'fixed', label: 'Fixed' },
  { value: 'revolute', label: 'Revolute (rotation)' },
  { value: 'prismatic', label: 'Prismatic (travel)' },
];

const AXES: { value: 'x' | 'y' | 'z'; label: string; vector: Vec3 }[] = [
  { value: 'x', label: 'X', vector: [1, 0, 0] },
  { value: 'y', label: 'Y', vector: [0, 1, 0] },
  { value: 'z', label: 'Z', vector: [0, 0, 1] },
];

/** Registry connection, kept in the browser: it is a deployment detail. */
const REGISTRY_STORAGE = 'twinkit.studio.registry.v1';

interface RegistryConfig {
  url: string;
  token: string;
}

interface RegistryVersion {
  version: string;
  seq: number;
  publishedAt: string;
  note?: string;
  active: boolean;
}

/**
 * Where a registry lives when the operator has not picked one.
 *
 * A hosted Studio and its registry share an origin, so the default is the
 * sibling path of whatever page is being served — that also holds behind a path
 * prefix and behind an SSH tunnel, where the host is 127.0.0.1 but the registry
 * is on the far end of the tunnel. Only the Vite dev server gets the local
 * port, because there is no registry next to it.
 */
function defaultRegistryUrl(): string {
  const configured = import.meta.env.VITE_REGISTRY_URL;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  if (import.meta.env.DEV) return 'http://127.0.0.1:8790';
  return new URL('api/registry', new URL('./', window.location.href)).href;
}

function readRegistryConfig(): RegistryConfig {
  try {
    const raw = localStorage.getItem(REGISTRY_STORAGE);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<RegistryConfig>;
      return {
        url: typeof parsed.url === 'string' ? parsed.url : '',
        token: typeof parsed.token === 'string' ? parsed.token : '',
      };
    }
  } catch {
    // A malformed entry must not stop the editor from opening.
  }
  return { url: defaultRegistryUrl(), token: '' };
}

function writeRegistryConfig(config: RegistryConfig): void {
  try {
    localStorage.setItem(REGISTRY_STORAGE, JSON.stringify(config));
  } catch {
    // Storage full: the connection still works for this session.
  }
}

export function mountAssemblyWorkspace(root: HTMLElement, app: StudioApp): () => void {
  const { store } = app;
  /** Design-time joint angles. Deliberately not part of the draft: they must
   * never reach the published document. */
  const previews = new Map<string, number>();

  /** Anchor pair chosen in the inspector, as `nodeId|anchorId`. Not saved. */
  const measureChoice = { a: '', b: '', visible: true };
  let measureReadout: HTMLElement | undefined;

  let viewport: StudioViewport | undefined;
  let viewportError: string | undefined;
  /** The explode fly-out stays open while the operator tunes it, even at 0. */
  let explodeOpen = false;
  const treeBody = el('div', { class: 'tree-body' });
  const stage = el('div', { class: 'stage' });
  const overlay = el('div', { class: 'stage-toolbar' });
  const inspector = el('div', { class: 'inspector' });

  // Section and explode live in a left rail, as icons with fly-outs, and the
  // orientation cube is the only view control. That is the whole viewport
  // chrome: two tools and one diagram, instead of nine text buttons.
  const dock = el('div', { class: 'stage-dock' });
  const sectionBar = el('div', { class: 'stage-bar section-bar' });
  const sectionAxes = (['x', 'y', 'z'] as const).map((axis) => {
    const element = el('button', { class: 'stage-axis', type: 'button', text: axis.toUpperCase(), title: `Cut along ${axis.toUpperCase()}` });
    element.dataset.axis = axis;
    return element;
  });
  const sectionOffset = el('input', { class: 'stage-range section-offset', type: 'range', min: '-1', max: '1', step: '0.01', value: '0', title: 'Move the plane through the model' });
  sectionBar.append(el('span', { class: 'stage-bar-label', text: 'Cut' }), ...sectionAxes, sectionOffset);
  sectionBar.hidden = true;

  const explodeBar = el('div', { class: 'stage-bar explode-bar' });
  const explodeModes = ([
    ['parts', 'Parts'],
    ['modules', 'Modules'],
  ] as const).map(([mode, label]) => {
    const element = el('button', { class: 'stage-mode', type: 'button', text: label, title: mode === 'parts' ? 'Separate every part' : 'Separate at subassembly boundaries: parts with children stay together' });
    element.dataset.mode = mode;
    return element;
  });
  const explodeRange = el('input', { class: 'stage-range explode-offset', type: 'range', min: '0', max: '1', step: '0.01', value: '0', title: 'How far the parts separate' });
  const moduleHint = el('span', { class: 'stage-bar-note', text: 'Parent parts to form modules' });
  moduleHint.hidden = true;
  explodeBar.append(el('span', { class: 'stage-bar-label', text: 'Separate' }), el('div', { class: 'stage-modes' }, ...explodeModes), explodeRange, moduleHint);
  explodeBar.hidden = true;

  const rail = el('div', { class: 'stage-rail' });
  const sectionButton = toolButton('Section (S)', 'Cut the assembly with a plane', '<path d="M3 3h14v14H3z" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M3 17 17 3v14z" fill="currentColor" opacity=".28"/>');
  const explodeButton = toolButton('Explode (E)', 'Separate parts or whole modules', '<rect x="3" y="3" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="10" y="7" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="5" y="11" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.4"/>');
  rail.append(sectionButton, explodeButton);

  const cube = new ViewCube({
    onView: (view) => viewport?.setView(view),
    onIso: () => viewport?.setView('iso'),
    onFit: () => viewport?.frameAll(true),
  });

  dock.append(sectionBar, explodeBar);
  stage.append(rail, dock, cube.element);

  root.append(
    el(
      'div',
      { class: 'view view-workspace' },
      el(
        'aside',
        { class: 'panel panel-tree' },
        el(
          'header',
          { class: 'panel-head' },
          el('h2', { text: 'Scene tree' }),
          el('div', { class: 'panel-head-actions' }, button('Browse assets', () => app.navigate('#/assets'), 'ghost')),
        ),
        treeBody,
      ),
      el('section', { class: 'panel panel-stage' }, stage, overlay),
      el('aside', { class: 'panel panel-inspector' }, inspector),
    ),
  );

  // ---------------------------------------------------------------- viewport

  void app
    .ensureViewport(stage)
    .then((created) => {
      viewport = created;
      created.onSectionChange = (state) => renderSection(state);
      created.onExplodeChange = (amount) => renderExplode(amount);
      created.onExplodeModeChange = (mode) => renderExplodeMode(mode);
      created.onCameraChange = (camera) => cube.update(camera.yaw, camera.pitch);
      applyScene();
      created.frameAll();
      renderOverlay();
      renderSection(created.sectionState);
      renderExplode(created.explode);
      renderExplodeMode(created.explodeMode);
      cube.update(created.camera.yaw, created.camera.pitch);
      wirePicking(created);
    })
    .catch((error: Error) => {
      viewportError = error.message;
      renderOverlay();
    });

  /**
   * Click to select, hover to show that a part is clickable.
   *
   * A pointerup that moved more than a few pixels is an orbit drag, not a
   * click — without that check every camera move would also change the
   * selection.
   */
  function wirePicking(target: StudioViewport): void {
    let pressed: { x: number; y: number } | undefined;

    target.element.addEventListener('pointerdown', (event) => {
      pressed = { x: event.clientX, y: event.clientY };
    });

    target.element.addEventListener('pointermove', (event) => {
      if (pressed) return; // dragging the camera
      const over = target.pick(event.clientX, event.clientY);
      target.element.classList.toggle('is-over-part', over !== undefined);
    });

    target.element.addEventListener('pointerup', (event) => {
      const start = pressed;
      pressed = undefined;
      if (!start) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
      store.select(target.pick(event.clientX, event.clientY));
    });

    target.element.addEventListener('pointerleave', () => {
      target.element.classList.remove('is-over-part');
    });
  }

  function applyScene(): void {
    viewport?.setScene(store.state.draft.nodes, Object.fromEntries(previews));
    // Every rebuild recreates the geometry the shell borrows, so the selection
    // is re-applied rather than assumed to survive.
    viewport?.setSelection(store.state.selectedId);
    // Anchors live on the draft, so the measurement follows an edit like any
    // other view of it.
    refreshMeasure();
  }

  // ------------------------------------------------------------- measurement

  function anchorOptions(): { value: string; label: string }[] {
    const { draft, catalog } = store.state;
    const manifests = catalog.map((entry) => entry.manifest);
    const options: { value: string; label: string }[] = [];
    for (const node of draft.nodes) {
      for (const anchor of anchorsOf(draft, manifests, node.id)) {
        options.push({
          value: `${node.id}|${anchor.id}`,
          label: `${node.id} · ${anchor.name ?? anchor.id}${anchor.derived ? ' ≈' : ''}`,
        });
      }
    }
    return options;
  }

  function parseAnchor(value: string): { nodeId: string; anchorId: string } | undefined {
    const index = value.indexOf('|');
    if (index <= 0 || index === value.length - 1) return undefined;
    return { nodeId: value.slice(0, index), anchorId: value.slice(index + 1) };
  }

  /** Drop choices whose node or anchor disappeared with an edit. */
  function normalizeMeasure(): void {
    const options = anchorOptions();
    const values = options.map((option) => option.value);
    if (!values.includes(measureChoice.a)) measureChoice.a = values[0] ?? '';
    if (!values.includes(measureChoice.b)) {
      measureChoice.b = values.find((value) => value !== measureChoice.a) ?? values[0] ?? '';
    }
  }

  function formatDistance(metres: number): string {
    return metres < 1 ? `${(metres * 1000).toFixed(1)} mm` : `${metres.toFixed(3)} m`;
  }

  /**
   * Recompute the chosen span and hand the two world points to the viewport.
   * A measurement is never stored in the draft: it describes the model, it is
   * not part of it.
   */
  function refreshMeasure(): void {
    normalizeMeasure();
    const a = parseAnchor(measureChoice.a);
    const b = parseAnchor(measureChoice.b);

    let result: ReturnType<typeof measureAnchors> | undefined;
    if (a && b) {
      try {
        result = measureAnchors(store.state.draft, store.state.catalog.map((entry) => entry.manifest), a, b);
      } catch {
        // The picker offered the pair, so a failure here means the draft moved
        // under it; the next render normalises the choice.
        result = undefined;
      }
    }

    if (!result) {
      viewport?.setMeasure(undefined);
      if (measureReadout) {
        clear(measureReadout);
        measureReadout.textContent = 'No anchor pair to measure.';
      }
      return;
    }

    const label = formatDistance(result.distance);
    if (measureReadout) {
      clear(measureReadout);
      measureReadout.append(
        el('strong', { class: 'measure-value', text: label }),
        el('span', {
          class: 'measure-delta',
          text: `Δ ${result.delta.map((value) => value.toFixed(3)).join(', ')} m`,
        }),
      );
    }
    // The readout stays visible; the line is optional and can clutter the
    // viewport while assembling.
    viewport?.setMeasure(
      measureChoice.visible ? { from: result.from, to: result.to, label } : undefined,
    );
  }

  function measureSection(): HTMLElement {
    const options = anchorOptions();
    if (options.length < 2) {
      return section(
        'Measure',
        el('p', {
          class: 'muted note',
          text:
            options.length === 0
              ? 'These parts carry no anchors. The STEP pipeline authors them; derived face anchors are the fallback.'
              : 'Only one anchor in the assembly — measuring needs two.',
        }),
      );
    }

    const aSelect = selectInput(options, measureChoice.a, (next) => {
      measureChoice.a = next;
      refreshMeasure();
    });
    const bSelect = selectInput(options, measureChoice.b, (next) => {
      measureChoice.b = next;
      refreshMeasure();
    });

    const showLine = el('input', { class: 'measure-toggle', type: 'checkbox' });
    showLine.checked = measureChoice.visible;
    showLine.addEventListener('change', () => {
      measureChoice.visible = showLine.checked;
      refreshMeasure();
    });

    measureReadout = el('div', { class: 'measure-readout' });
    return section(
      'Measure',
      el('p', {
        class: 'muted note',
        text: 'Anchor-to-anchor distance through the parent chain — not a scale bar. Nothing is written to the document.',
      }),
      field('From', aSelect),
      field('To', bSelect),
      field('Show line', showLine),
      measureReadout,
      el('p', {
        class: 'muted note',
        text: '≈ marks an anchor derived from the part’s bounds rather than authored in CAD. Both anchors may sit on one part.',
      }),
    );
  }

  // ------------------------------------------------------------------- tree

  function treeRows(): HTMLElement[] {
    const { draft, selectedId } = store.state;
    const byParent = new Map<string | undefined, DraftNode[]>();
    for (const node of draft.nodes) {
      const bucket = byParent.get(node.parentId) ?? [];
      bucket.push(node);
      byParent.set(node.parentId, bucket);
    }

    const rows: HTMLElement[] = [];
    const visited = new Set<string>();

    const walk = (parentId: string | undefined, depth: number): void => {
      for (const node of byParent.get(parentId) ?? []) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);

        const joint = node.constraint !== 'fixed';
        const isModule = (byParent.get(node.id)?.length ?? 0) > 0;
        const row = el(
          'div',
          {
            class: `tree-row${node.id === selectedId ? ' is-selected' : ''}`,
            style: `padding-left:${8 + depth * 14}px`,
            role: 'treeitem',
            tabindex: '0',
          },
          el('span', { class: 'tree-name', title: node.id, text: node.id }),
          el('span', { class: 'tree-badges' }, ...(isModule ? [badge('mod')] : []), ...(joint ? [badge(node.constraint === 'revolute' ? 'rev' : 'pris', 'accent')] : []), ...(node.dataBinding ? [badge('bind', 'ok')] : [])),
          el(
            'button',
            { class: 'tree-remove', type: 'button', title: `Remove ${node.id}`, text: '×' },
          ),
        );

        row.addEventListener('click', (event) => {
          if ((event.target as HTMLElement).classList.contains('tree-remove')) return;
          store.select(node.id);
        });
        row.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            store.select(node.id);
          }
        });
        row.querySelector('.tree-remove')?.addEventListener('click', (event) => {
          event.stopPropagation();
          store.remove(node.id);
        });

        rows.push(row);
        walk(node.id, depth + 1);
      }
    };

    walk(undefined, 0);
    return rows;
  }

  function renderTree(): void {
    clear(treeBody);
    if (store.state.draft.nodes.length === 0) {
      treeBody.append(
        el(
          'div',
          { class: 'empty-state small' },
          el('p', { text: 'The assembly is empty.' }),
          button('Add parts from the library', () => app.navigate('#/assets'), 'primary'),
        ),
      );
      return;
    }
    treeBody.append(...treeRows());
  }

  // -------------------------------------------------------------- inspector

  /**
   * Snap one part onto another's anchor. Only appears when the pipeline gave the
   * selected part anchors — an asset without them cannot be snapped, and a
   * disabled control would just be a riddle.
   */
  function snapSection(): HTMLElement | undefined {
    const selected = store.selected;
    if (!selected) return undefined;

    const manifests = store.state.catalog.map((entry) => entry.manifest);
    const sources = anchorsOf(store.state.draft, manifests, selected.id);
    if (sources.length === 0) return undefined;

    const targets = store.state.draft.nodes
      .filter((node) => node.id !== selected.id)
      .flatMap((node) =>
        anchorsOf(store.state.draft, manifests, node.id).map((anchor) => ({
          value: `${node.id}|${anchor.id}`,
          label: `${node.id} · ${anchor.name ?? anchor.id}`,
        })),
      );
    if (targets.length === 0) return undefined;

    const sourceSelect = selectInput(
      sources.map((anchor) => ({
        value: anchor.id,
        label: `${anchor.derived ? '≈ ' : ''}${anchor.name ?? anchor.id}`,
      })),
      sources[0]?.id ?? '',
      () => {},
    );
    const targetSelect = selectInput(targets, targets[0]?.value ?? '', () => {});

    return section(
      'Snap',
      el('p', { class: 'muted note', text: 'Place this part so two anchors meet. Rotation is kept.' }),
      field('This anchor', sourceSelect),
      field('To', targetSelect),
      el(
        'div',
        { class: 'button-row' },
        button(
          'Snap',
          () => {
            const [nodeId, anchorId] = targetSelect.value.split('|');
            if (!nodeId || !anchorId) return;
            try {
              const result = store.snap(selected.id, sourceSelect.value, { nodeId, anchorId });
              app.toast(`Moved ${result.nodeId} onto ${result.target.nodeId}`);
            } catch (error) {
              app.toast((error as Error).message, 'error');
            }
          },
          'primary',
        ),
      ),
      el('p', {
        class: 'muted note',
        text: '≈ marks an anchor derived from the part’s bounds rather than authored in CAD.',
      }),
    );
  }

  function section(title: string, ...children: (HTMLElement | string)[]): HTMLElement {
    return el('section', { class: 'inspector-section' }, el('h3', { class: 'section-title', text: title }), ...children);
  }

  function assemblySection(): HTMLElement {
    const { draft } = store.state;
    const idInput = el('input', { class: 'input', type: 'text', value: draft.assemblyId });
    idInput.addEventListener('change', () => store.setMeta({ assemblyId: idInput.value }));

    const versionInput = el('input', { class: 'input', type: 'text', value: draft.version });
    versionInput.addEventListener('change', () => store.setMeta({ version: versionInput.value }));

    return section(
      'Assembly',
      field('Assembly id', idInput),
      field('Version', versionInput),
      el(
        'div',
        { class: 'button-row' },
        button('Bump minor', () => {
          try {
            store.setMeta({ version: bumpVersion(store.state.draft.version, 'minor') });
          } catch (error) {
            app.toast((error as Error).message, 'error');
          }
        }, 'ghost'),
        button('New document', () => store.createDocument(), 'ghost'),
        store.state.documents.length > 1
          ? button('Delete document', () => {
              const active = store.state.documents.find((item) => item.id === store.state.activeId);
              if (window.confirm(`Delete "${active?.name ?? 'this document'}"? Its undo history goes with it.`)) {
                store.removeDocument(store.state.activeId);
              }
            }, 'danger')
          : el('span'),
      ),
    );
  }

  function positionRow(node: DraftNode): HTMLElement {
    const [x, y, z] = node.position;
    const write = (index: 0 | 1 | 2, next: number): void => {
      const position: Vec3 = [node.position[0], node.position[1], node.position[2]];
      position[index] = next;
      store.setPosition(node.id, position);
    };
    return el(
      'div',
      { class: 'triplet' },
      numberInput(x, (next) => write(0, next)),
      numberInput(y, (next) => write(1, next)),
      numberInput(z, (next) => write(2, next)),
    );
  }

  function rotationEditor(node: DraftNode): HTMLElement {
    const current = authoredAxisAngle(store.state.draft, node.id);
    let axisKey: 'x' | 'y' | 'z' = 'y';
    let degrees = current.degrees;
    if (current.degrees > 0) {
      const dominant = current.axis.map(Math.abs);
      const index = dominant.indexOf(Math.max(...dominant));
      axisKey = index === 0 ? 'x' : index === 2 ? 'z' : 'y';
    }

    const axisSelect = selectInput(AXES.map(({ value, label }) => ({ value, label })), axisKey, (next) => {
      axisKey = next;
    });
    const degreesInput = numberInput(current.degrees, (next) => {
      degrees = next;
    }, 1);

    const apply = button(
      'Apply',
      () => {
        const axis = AXES.find((item) => item.value === axisKey)?.vector ?? [0, 1, 0];
        store.setRotation(node.id, axis as Vec3, degrees);
      },
      'ghost',
    );

    return el(
      'div',
      { class: 'inline-row' },
      axisSelect,
      degreesInput,
      apply,
      button('Reset', () => store.setRotation(node.id, [0, 1, 0], 0), 'ghost'),
    );
  }

  function constraintEditor(node: DraftNode): HTMLElement {
    const typeSelect = selectInput(CONSTRAINT_LABELS, node.constraint, (next) => {
      // A preview value is meaningful only in the unit system it was set in.
      previews.delete(node.id);
      store.setConstraint(node.id, { constraint: next });
    });

    const axisWrite = (index: 0 | 1 | 2, next: number): void => {
      const axis: Vec3 = [node.axis[0], node.axis[1], node.axis[2]];
      axis[index] = next;
      store.setConstraint(node.id, { axis });
    };

    const rows: HTMLElement[] = [field('Joint type', typeSelect)];

    if (node.constraint !== 'fixed') {
      const prismatic = node.constraint === 'prismatic';
      const limits = node.limits ?? (prismatic ? [0, 0.1] : [0, 90]);
      const step = prismatic ? 0.001 : 0.1;
      const limitsInput = el(
        'div',
        { class: 'inline-row' },
        numberInput(limits[0], (next) => store.setConstraint(node.id, { limits: [next, limits[1]] }), step),
        el('span', { class: 'unit', text: 'to' }),
        numberInput(limits[1], (next) => store.setConstraint(node.id, { limits: [limits[0], next] }), step),
      );

      const bindingInput = el('input', {
        class: 'input',
        type: 'text',
        placeholder: 'PLC.valve_01_status',
        value: node.dataBinding ?? '',
      });
      bindingInput.addEventListener('change', () => store.setConstraint(node.id, { dataBinding: bindingInput.value }));

      rows.push(
        field('Axis', el('div', { class: 'triplet' }, numberInput(node.axis[0], (n) => axisWrite(0, n), 0.1), numberInput(node.axis[1], (n) => axisWrite(1, n), 0.1), numberInput(node.axis[2], (n) => axisWrite(2, n), 0.1))),
        field(prismatic ? 'Travel (m)' : 'Travel (°)', limitsInput),
        field('Telemetry signal', bindingInput),
      );
    }

    return section('Joint', ...rows);
  }

  function previewEditor(node: DraftNode): HTMLElement | undefined {
    if (node.constraint === 'fixed') return undefined;
    const prismatic = node.constraint === 'prismatic';
    const [min, max] = node.limits ?? (prismatic ? [0, 0.1] : [0, 90]);
    // Switching a joint from revolute to prismatic leaves a value in the old
    // unit behind; clamp instead of rendering a slider the limits exclude.
    const value = Math.min(max, Math.max(min, previews.get(node.id) ?? min));
    const format = (next: number): string => (prismatic ? `${(next * 1000).toFixed(1)} mm` : `${next.toFixed(1)}°`);
    const readout = el('span', { class: 'preview-value', text: format(value) });

    const slider = el('input', {
      class: 'slider',
      type: 'range',
      min: String(min),
      max: String(max),
      step: prismatic ? '0.001' : '0.5',
      value: String(value),
    });

    slider.addEventListener('input', () => {
      const next = Number(slider.value);
      previews.set(node.id, next);
      readout.textContent = format(next);
      applyScene();
    });

    return section(
      'Preview',
      el('div', { class: 'inline-row' }, slider, readout),
      el('p', {
        class: 'muted note',
        text: prismatic
          ? 'Design-time pose only: the joint slides along its axis. Nothing is sent anywhere; the value is never published.'
          : 'Design-time pose only. Nothing is sent anywhere; the value is never published.',
      }),
    );
  }

  function nodeSection(): HTMLElement {
    const node = store.selected;
    if (!node) {
      return section('Node', el('p', { class: 'muted', text: 'Select a node in the scene tree to edit its placement and joint.' }));
    }

    const { draft } = store.state;
    const parentOptions: { value: string; label: string }[] = [{ value: '', label: '— root —' }];
    for (const candidate of draft.nodes) {
      if (candidate.id === node.id) continue;
      if (isDescendant(draft, candidate.id, node.id)) continue;
      parentOptions.push({ value: candidate.id, label: candidate.id });
    }

    const parentSelect = selectInput(parentOptions, node.parentId ?? '', (next) => {
      try {
        store.move(node.id, next || undefined);
      } catch (error) {
        app.toast((error as Error).message, 'error');
      }
    });

    const world = worldPose(draft, node.id);
    const sections = [
      section(
        'Node',
        el('div', { class: 'node-title' }, el('code', { text: node.id }), badge(node.constraint, node.constraint === 'fixed' ? 'neutral' : 'accent')),
        el('p', { class: 'muted note', text: `${node.assetId}${node.assetNodeId ? ` / ${node.assetNodeId}` : ''}` }),
        field('Parent', parentSelect),
        field('Position (m)', positionRow(node)),
        field('Authored rotation', rotationEditor(node)),
        el('p', { class: 'muted note', text: `World: ${world.position.map((value) => value.toFixed(3)).join(', ')}` }),
        el('div', { class: 'button-row' }, button('Focus', () => viewport?.focus(world.position), 'ghost'), button('Remove node', () => store.remove(node.id), 'danger')),
      ),
      constraintEditor(node),
    ];

    const preview = previewEditor(node);
    if (preview) sections.push(preview);
    return el('div', {}, ...sections);
  }

  function publishSection(): HTMLElement {
    const result = store.preflight();
    const items: HTMLElement[] = [
      el(
        'div',
        { class: 'publish-verdict', 'data-tone': result.ok ? 'ok' : 'error' },
        el('strong', { text: result.ok ? 'Ready to publish' : 'Blocked' }),
        el('span', {
          text: `${result.stats.nodes} nodes · ${result.stats.joints} joints · ${result.stats.bindings} bindings · ${result.stats.triangles} triangles`,
        }),
      ),
      el(
        'div',
        { class: 'kv-grid compact' },
        kv('Nodes', String(result.stats.nodes)),
        kv('Joints', String(result.stats.joints)),
        kv('Bindings', String(result.stats.bindings)),
        kv('Assets', String(result.stats.assets)),
        kv('Triangles', String(result.stats.triangles)),
      ),
    ];

    if (result.validation.issues.length > 0) {
      items.push(el('h4', { class: 'subhead', text: 'Validation' }));
      items.push(
        el(
          'ul',
          { class: 'issue-list' },
          ...result.validation.issues.map((issue) =>
            el('li', {}, el('code', { text: issue.path || '(document)' }), el('span', { text: issue.message })),
          ),
        ),
      );
    }

    if (result.unresolved.length > 0) {
      items.push(el('h4', { class: 'subhead', text: 'Unresolved assets' }));
      items.push(
        el(
          'ul',
          { class: 'issue-list' },
          ...result.unresolved.map((item) =>
            el('li', {}, el('code', { text: item.nodeId }), el('span', { text: `${item.assetId} (${item.reason})` })),
          ),
        ),
      );
    }

    if (result.warnings.length > 0) {
      items.push(el('h4', { class: 'subhead', text: 'Warnings' }));
      items.push(el('ul', { class: 'issue-list warn' }, ...result.warnings.map((warning) => el('li', { text: warning.message }))));
    }

    const filePicker = el('input', { class: 'file-picker', type: 'file', accept: 'application/json,.json' });
    filePicker.addEventListener('change', () => {
      const file = filePicker.files?.[0];
      if (file) void importDocument(file);
      filePicker.value = '';
    });

    items.push(
      el(
        'div',
        { class: 'button-row' },
        button('Export JSON', () => exportDocument(), 'primary'),
        button('Import JSON', () => filePicker.click(), 'ghost'),
        button('Copy', () => {
          const text = serializeDefinition(store.preflight().definition);
          void navigator.clipboard.writeText(text).then(
            () => app.toast('Definition copied'),
            () => app.toast('Clipboard unavailable', 'warn'),
          );
        }, 'ghost'),
        app.exampleUrl
          ? button('Load example', () => {
              void loadExample();
            }, 'ghost')
          : el('span'),
        filePicker,
      ),
    );

    return section('Publish', ...items);
  }

  // --------------------------------------------------------------- registry
  //
  // Publishing is optional: without a URL, Export JSON is still the whole
  // story. With one, the panel becomes the version list a runtime reads.

  const registryConfig = readRegistryConfig();
  let registryView: { versions: RegistryVersion[]; error?: string; busy?: boolean } = { versions: [] };

  function registryBase(): string {
    return registryConfig.url.replace(/\/+$/, '');
  }

  async function registryFetch(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const base = registryBase();
    if (!base) throw new Error('Set the registry URL first.');

    const headers: Record<string, string> = {};
    if (init.body) headers['content-type'] = 'application/json';
    if (registryConfig.token) headers.authorization = `Bearer ${registryConfig.token}`;

    const response = await fetch(`${base}${path}`, { ...init, headers });
    const text = await response.text();
    const body = (text ? JSON.parse(text) : undefined) as Record<string, unknown> | undefined;
    if (!response.ok) {
      const detail = (body?.error as { message?: string } | undefined)?.message;
      throw new Error(detail ?? `${response.status} ${response.statusText}`);
    }
    return body ?? {};
  }

  async function refreshRegistry(): Promise<void> {
    if (!registryBase()) {
      registryView = { versions: [] };
      renderInspector();
      return;
    }
    try {
      const payload = await registryFetch(
        `/assemblies/${encodeURIComponent(store.state.draft.assemblyId)}/versions`,
      );
      registryView = { versions: (payload.versions as RegistryVersion[]) ?? [] };
    } catch (error) {
      // "Not found" is the normal state for a document that was never
      // published; showing it as an error would be noise on first open.
      const message = (error as Error).message;
      registryView = { versions: [], ...(/(404|Unknown assembly)/.test(message) ? {} : { error: message }) };
    }
    renderInspector();
  }

  async function publishToRegistry(): Promise<void> {
    const result = store.preflight();
    if (!result.ok) {
      app.toast('Fix the validation issues before publishing — the registry checks the same contract.', 'warn');
      return;
    }

    try {
      const payload = await registryFetch('/assemblies', {
        method: 'POST',
        body: JSON.stringify({ definition: result.definition }),
      });
      const record = payload.assembly as { version: string; active: boolean };
      app.toast(
        `Published v${record.version}${record.active ? ' (live)' : ' (dormant — activate it when ready)'}`,
      );
      await refreshRegistry();
    } catch (error) {
      app.toast(`Publish failed — ${(error as Error).message}`, 'error');
    }
  }

  async function activateVersion(version: string): Promise<void> {
    try {
      await registryFetch(`/assemblies/${encodeURIComponent(store.state.draft.assemblyId)}/activate`, {
        method: 'POST',
        body: JSON.stringify({ version }),
      });
      app.toast(`Activated v${version} — a runtime picks it up on reload`);
      await refreshRegistry();
    } catch (error) {
      app.toast(`Activation failed — ${(error as Error).message}`, 'error');
    }
  }

  function registrySection(): HTMLElement {
    const urlInput = el('input', {
      class: 'input',
      type: 'text',
      placeholder: 'http://127.0.0.1:8790',
      value: registryConfig.url,
    });
    const tokenInput = el('input', {
      class: 'input',
      type: 'password',
      placeholder: 'optional bearer token',
      value: registryConfig.token,
    });

    const apply = (): void => {
      registryConfig.url = urlInput.value.trim();
      registryConfig.token = tokenInput.value.trim();
      writeRegistryConfig(registryConfig);
      void refreshRegistry();
    };
    urlInput.addEventListener('change', apply);
    tokenInput.addEventListener('change', apply);

    const rows = registryView.versions.map((item) =>
      el(
        'div',
        { class: 'version-row' },
        el('code', { text: `v${item.version}` }),
        el('span', { class: 'muted', text: new Date(item.publishedAt).toLocaleString() }),
        item.active ? badge('live', 'ok') : button('Activate', () => void activateVersion(item.version), 'ghost'),
      ),
    );

    return section(
      'Registry',
      field('URL', urlInput),
      field('Token', tokenInput),
      el(
        'div',
        { class: 'button-row' },
        button('Publish', () => void publishToRegistry(), registryBase() ? 'primary' : 'ghost'),
        el('span', {
          class: 'muted note',
          text: registryBase()
            ? `${registryView.versions.length} version(s)`
            : 'Optional. Publishing makes this version loadable by a twin.',
        }),
      ),
      ...(rows.length > 0 ? [el('div', { class: 'version-list' }, ...rows)] : []),
      ...(registryView.error
        ? [el('p', { class: 'issue', text: `Registry — ${registryView.error}` })]
        : []),
    );
  }

  function exportDocument(): void {    const result = store.preflight();
    if (!result.ok) app.toast('Exporting a document the runtime will reject — see the issues above.', 'warn');
    const blob = new Blob([serializeDefinition(result.definition)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = el('a', { href: url, download: 'Assembly_Definition.json' });
    link.click();
    URL.revokeObjectURL(url);
    // The marker means "changed since this document left Studio".
    store.markExported();
  }

  async function loadExample(): Promise<void> {
    if (!app.exampleUrl) return;
    try {
      const response = await fetch(app.exampleUrl);
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      const document_ = parseAssemblyDefinition(await response.json());
      store.openDocument(document_);
      app.toast(`Opened ${document_.assemblyId} v${document_.version} as a document`);
    } catch (error) {
      app.toast(`Could not load the example — ${(error as Error).message}`, 'error');
    }
  }

  /**
   * Open a document the runtime already accepts. Export is only half a round
   * trip: without this, a definition could leave Studio and never come back.
   * It opens as its own document rather than overwriting what is on screen.
   */
  async function importDocument(file: File): Promise<void> {
    try {
      const definition = parseAssemblyDefinition(JSON.parse(await file.text()));
      store.openDocument(definition);

      const known = new Set(store.state.catalog.map((entry) => entry.assetId));
      const missing = [...new Set(definition.nodes.map((node) => node.assetId))].filter(
        (assetId) => !known.has(assetId),
      );
      if (missing.length > 0) {
        // The document is valid, but the viewport cannot mount these parts.
        app.toast(
          `Opened ${definition.assemblyId} v${definition.version} — assets missing from the library: ${missing.join(', ')}`,
          'warn',
        );
      } else {
        app.toast(`Opened ${definition.assemblyId} v${definition.version}`);
      }
    } catch (error) {
      app.toast(`Could not import — ${(error as Error).message}`, 'error');
    }
  }

  function kv(key: string, value: string): HTMLElement {
    return el('div', { class: 'kv' }, el('span', { class: 'kv-key', text: key }), el('span', { class: 'kv-value', text: value }));
  }

  function renderInspector(): void {
    const scroll = inspector.scrollTop;
    clear(inspector);
    const blocks = [
      assemblySection(),
      nodeSection(),
      snapSection(),
      measureSection(),
      publishSection(),
      registrySection(),
    ].filter((block): block is HTMLElement => block !== undefined);
    inspector.append(...blocks);
    inspector.scrollTop = scroll;
  }

  // ---------------------------------------------------------------- overlay

  function toggleSection(): void {
    if (!viewport) return;
    viewport.setSection({ enabled: !viewport.sectionState.enabled });
  }

  function toggleExplode(): void {
    if (!viewport) return;
    explodeOpen = !explodeOpen;
    if (explodeOpen) {
      if (viewport.explode === 0) viewport.setExplode(1);
      // Parts move outward; frame them again so none leaves the viewport.
      viewport.frameAll(true);
    } else {
      viewport.setExplode(0);
    }
    renderExplode(viewport.explode);
  }

  function renderSection(state: SectionState): void {
    sectionBar.hidden = !state.enabled;
    sectionButton.classList.toggle('is-active', state.enabled);
    for (const element of sectionAxes) {
      element.classList.toggle('is-active', element.dataset.axis === state.axis);
    }
    if (Number(sectionOffset.value) !== state.offset) sectionOffset.value = String(state.offset);
  }

  function renderExplode(amount: number): void {
    explodeBar.hidden = !explodeOpen;
    explodeButton.classList.toggle('is-active', explodeOpen);
    if (Number(explodeRange.value) !== amount) explodeRange.value = String(amount);
  }

  function renderExplodeMode(mode: ExplodeMode): void {
    for (const element of explodeModes) {
      element.classList.toggle('is-active', element.dataset.mode === mode);
    }
    // Without a parent there is no boundary to separate at; say why instead of
    // letting Modules look identical to Parts.
    const hasModule = store.state.draft.nodes.some((node) => node.parentId);
    moduleHint.hidden = !(mode === 'modules' && !hasModule);
  }

  sectionButton.addEventListener('click', toggleSection);
  explodeButton.addEventListener('click', toggleExplode);

  for (const element of explodeModes) {
    element.addEventListener('click', () => {
      viewport?.setExplodeMode(element.dataset.mode as ExplodeMode);
    });
  }
  for (const element of sectionAxes) {
    element.addEventListener('click', () => {
      viewport?.setSection({ axis: element.dataset.axis as SectionState['axis'], enabled: true });
    });
  }
  sectionOffset.addEventListener('input', () => {
    viewport?.setSection({ offset: Number(sectionOffset.value) });
  });
  explodeRange.addEventListener('input', () => {
    viewport?.setExplode(Number(explodeRange.value));
  });

  function renderOverlay(): void {
    clear(overlay);
    if (!viewportError) return;

    overlay.append(
      el(
        'div',
        { class: 'stage-error' },
        el('strong', { text: 'Renderer unavailable' }),
        el('p', { text: viewportError }),
        el('p', { class: 'muted', text: 'Studio needs WebGL2. The library and publish panel still work.' }),
      ),
    );
  }

  // ------------------------------------------------------------------ wiring

  function renderAll(): void {
    previews.forEach((_, nodeId) => {
      if (!store.state.draft.nodes.some((node) => node.id === nodeId)) previews.delete(nodeId);
    });
    // The measurement pickers are built from the draft, so settle the choice
    // before rendering them rather than showing a stale node for one frame.
    normalizeMeasure();
    renderTree();
    renderInspector();
    renderOverlay();
    applyScene();
    if (viewport) renderExplodeMode(viewport.explodeMode);
  }

  renderAll();

  // Views and fit: the same keys as the viewer. Removed when the route changes,
  // otherwise every visit would add another listener.
  const onKey = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target instanceof HTMLElement ? event.target : undefined;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;

    const view = VIEW_KEYS[event.key];
    if (view) {
      event.preventDefault();
      viewport?.setView(view);
    } else if (event.key === 'Home' || event.key === '0') {
      event.preventDefault();
      viewport?.frameAll(true);
    } else if (event.key === 's' || event.key === 'S') {
      event.preventDefault();
      toggleSection();
    } else if (event.key === 'e' || event.key === 'E') {
      event.preventDefault();
      toggleExplode();
    }
  };
  document.addEventListener('keydown', onKey);

  const unsubscribe = store.subscribe(renderAll);

  // Fetch the version list once per visit when a registry is configured; the
  // inspector renders immediately with what it has.
  if (registryBase()) void refreshRegistry();

  return () => {
    document.removeEventListener('keydown', onKey);
    unsubscribe();
    viewport?.element.remove();
  };
}
