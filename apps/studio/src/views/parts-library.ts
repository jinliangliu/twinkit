/**
 * Parts library view.
 *
 * A Part is a reusable, versioned definition of a mechanism: which asset node
 * it comes from, which joints it owns and which parameters an assembly may
 * override. This view edits that definition only; it never touches a PLC and
 * never writes a binary asset. Publishing creates a new immutable version, so
 * assemblies that pinned an older one keep resolving to the same behaviour.
 */
import { bumpVersion, interfaceCandidates, removeInterface, setInterface, type PartInterfaceTarget, type PartTemplate } from '@twinkit/authoring';

import type { StudioApp } from '../app';
import { badge, button, el, field, numberInput, selectInput } from '../ui/dom';

type JointKind = 'fixed' | 'revolute' | 'prismatic';

// The selected asset's exact version is pinned into the template; it is kept
// beside the editable fields rather than typed by the operator.
type DraftState = {
  partId: string;
  version: string;
  assetId: string;
  assetVersion: string;
  assetNodeId: string;
  constraint: JointKind;
  axis: [number, number, number];
  pivot: [number, number, number];
  limits: [number, number];
  dataBinding: string;
  /** Assembly-facing contract names mapped to anchors on the selected CAD part. */
  interfaces: Record<string, PartInterfaceTarget>;
};

const DEFAULT: DraftState = {
  partId: '', version: '1.0.0', assetId: '', assetVersion: '', assetNodeId: '',
  constraint: 'revolute', axis: [0, 1, 0], pivot: [0, 0, 0], limits: [0, 90], dataBinding: '', interfaces: {},
};

function templateFrom(state: DraftState): PartTemplate {
  const partId = state.partId.trim();
  if (!partId) throw new Error('A part template needs a part id.');
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(state.version.trim())) {
    throw new Error('Version must be an exact value such as 1.0.0.');
  }
  if (!state.assetId) throw new Error('Choose a geometry asset.');
  const dynamic = state.constraint !== 'fixed';
  return {
    schemaVersion: 1,
    partId,
    version: state.version.trim(),
    assets: [{ assetId: state.assetId, version: state.assetVersion }],
    nodes: [{
      id: 'part_root',
      assetId: state.assetId,
      ...(state.assetNodeId ? { assetNodeId: state.assetNodeId } : {}),
      position: [0, 0, 0],
      rotation: [0, 0, 0, 1],
      constraint: state.constraint,
      axis: state.axis,
      ...(dynamic ? { pivot: [...state.pivot] as [number, number, number] } : {}),
      ...(dynamic ? { limits: state.limits } : {}),
      ...(dynamic && state.dataBinding.trim() ? { dataBinding: state.dataBinding.trim() } : {}),
    }],
    interfaces: structuredClone(state.interfaces),
    ...(dynamic
      ? { parameters: [{ nodeId: 'part_root', fields: ['limits', 'dataBinding'] as ('limits' | 'dataBinding')[] }] }
      : {}),
  };
}

export function mountPartsLibrary(root: HTMLElement, app: StudioApp): () => void {
  const { store } = app;
  const draft: DraftState = { ...DEFAULT, assetVersion: '' };
  const error = el('p', { class: 'issue parts-error', role: 'alert' });
  error.hidden = true;
  const list = el('div', { class: 'parts-list' });
  const detail = el('div', { class: 'parts-detail' });

  const assets = store.state.catalog;
  const assetOptions = assets.map((entry) => ({ value: entry.assetId, label: entry.displayName }));
  const partOptions = (assetId: string) => {
    const entry = assets.find((item) => item.assetId === assetId);
    return (entry?.parts ?? []).map((part) => ({
      value: part.id,
      label: part.name ?? part.id,
    }));
  };

  const selectAsset = selectInput(assetOptions, draft.assetId, (next) => {
    const entry = assets.find((item) => item.assetId === next);
    draft.assetId = next;
    draft.assetVersion = entry?.version ?? '';
    draft.assetNodeId = partOptions(next)[0]?.value ?? '';
    draft.partId ||= next;
    syncPivot();
    renderPartSelect();
    renderInterfaces();
  });

  const pivotInputs = ([0, 1, 2] as const).map((axis) => {
    const input = el('input', { class: 'input', type: 'number', step: '0.01', value: '0' });
    input.addEventListener('change', () => {
      const value = Number(input.value);
      if (Number.isFinite(value)) draft.pivot[axis] = value;
      else input.value = String(draft.pivot[axis]);
    });
    return input;
  });
  const pivotRow = el('div', { class: 'triplet' },
    ...pivotInputs.map((input, axis) => el('div', { class: 'axis-input' },
      el('span', { class: 'axis-label', text: 'XYZ'[axis] }), input)),
  );

  const syncPivot = (): void => {
    const entry = assets.find((item) => item.assetId === draft.assetId);
    const part = entry?.parts.find((item) => item.id === draft.assetNodeId);
    draft.pivot = part?.pivot ? [...part.pivot] as [number, number, number] : [0, 0, 0];
    for (let axis = 0; axis < 3; axis += 1) {
      const input = pivotInputs[axis];
      if (input) input.value = String(draft.pivot[axis]);
    }
  };

  const partSelectHost = el('div', { class: 'parts-part-select' });
  function renderPartSelect(): void {
    partSelectHost.replaceChildren();
    const options = partOptions(draft.assetId);
    if (options.length === 0) {
      partSelectHost.append(el('p', { class: 'hint', text: 'This asset has no parts to instantiate.' }));
      return;
    }
    if (!options.some((option) => option.value === draft.assetNodeId)) draft.assetNodeId = options[0]!.value;
    partSelectHost.append(selectInput(options, draft.assetNodeId, (next) => {
      draft.assetNodeId = next;
      syncPivot();
      renderInterfaces();
    }));
  }

  const idInput = el('input', { class: 'input', type: 'text', value: draft.partId, autocomplete: 'off' });
  // Set after the version field exists; the part-id handler needs to move it.
  let versionInputRef: HTMLInputElement | undefined;
  idInput.addEventListener('change', () => {
    draft.partId = idInput.value;
    // A new version of an existing part starts from the latest published
    // interfaces. Otherwise upgrading a pinned instance silently drops the
    // assembly-facing contract the operator already connected against.
    const versions = store.parts.versionsOf(idInput.value.trim());
    const latest = versions.at(-1);
    if (latest) {
      draft.interfaces = structuredClone(latest.interfaces);
      // Prefill the next free version: leaving the published one in the field
      // guarantees a rejection the operator has to discover by clicking.
      draft.version = bumpVersion(latest.version, 'patch');
      if (versionInputRef) versionInputRef.value = draft.version;
    }
    renderInterfaces();
  });
  const versionInput = el('input', { class: 'input', type: 'text', value: draft.version, autocomplete: 'off' });
  versionInputRef = versionInput;
  versionInput.addEventListener('change', () => { draft.version = versionInput.value; });
  const bindingInput = el('input', { class: 'input', type: 'text', autocomplete: 'off' });
  bindingInput.addEventListener('change', () => { draft.dataBinding = bindingInput.value; });

  const jointSelect = selectInput<JointKind>([
    { value: 'revolute', label: 'Rotation (degrees)' },
    { value: 'prismatic', label: 'Slide (metres)' },
    { value: 'fixed', label: 'Fixed' },
  ], draft.constraint, (next) => { draft.constraint = next; renderDetail(); });

  const errorText = el('span', { class: 'parts-error-text' });
  const fixVersion = button('Use suggested version', () => {
    versionInput.value = bumpVersion(draft.version, 'patch');
    versionInput.dispatchEvent(new Event('change'));
    versionInput.classList.remove('is-invalid');
    error.hidden = true;
    publish.disabled = false;
  }, 'ghost');
  fixVersion.classList.add('btn-compact', 'parts-error-fix');
  fixVersion.hidden = true;
  error.replaceChildren(errorText, fixVersion);

  const publish = button('Publish version', () => {
    error.hidden = true;
    fixVersion.hidden = true;
    try {
      const template = templateFrom(draft);
      store.publishPart(template);
      versionInput.classList.remove('is-invalid');
      idInput.classList.remove('is-invalid');
      idInput.value = template.partId;
      // Advance the version so the next publish is a new version by default,
      // not a repeat of the one just accepted.
      draft.version = bumpVersion(template.version, 'patch');
      versionInput.value = draft.version;
      renderTemplates();
      app.toast(`Published ${template.partId}@${template.version}`);
    } catch (cause) {
      errorText.textContent = cause instanceof Error ? cause.message : String(cause);
      error.hidden = false;
      // An invalid form must not keep offering the same rejected submit.
      // Fixing a field re-enables it through the shared change handler below.
      publish.disabled = true;
      fixVersion.textContent = `Use ${bumpVersion(draft.version, 'patch')}`;
      // A stale success toast beside a rejection reads as "published anyway".
      // Remove the previous result before showing why this one failed.
      for (const stale of document.querySelectorAll('.toasts .toast-info')) stale.remove();
      // Mark the rejected field in place: an error paragraph far from the
      // input reads as a general warning, not "fix this value".
      versionInput.classList.remove('is-invalid');
      idInput.classList.remove('is-invalid');
      const message = errorText.textContent ?? '';
      if (/version|版本/i.test(message)) {
        versionInput.classList.add('is-invalid');
        fixVersion.hidden = false;
        versionInput.focus();
      } else if (/partId/i.test(message)) {
        idInput.classList.add('is-invalid');
        idInput.focus();
      }
    }
  }, 'primary');
  publish.classList.add('parts-publish-button');

  const interfaceHost = el('div', { class: 'parts-interfaces' });
  const newInterfaceName = el('input', {
    class: 'input', type: 'text', placeholder: 'interface name', autocomplete: 'off', 'aria-label': 'New interface name',
  });
  const addInterface = button('Add interface', () => {
    const name = newInterfaceName.value.trim();
    const candidate = interfaceCandidatesForSelection()[0];
    if (!candidate) {
      showInterfaceError('This part has no anchors to declare an interface on.');
      return;
    }
    try {
      draft.interfaces = setInterface(draftTemplate(), name, {
        nodeId: 'part_root', anchorId: candidate.anchorId,
      }, manifestsForSelection()).interfaces;
      newInterfaceName.value = '';
      showInterfaceError('');
      renderInterfaces();
    } catch (cause) {
      showInterfaceError(cause instanceof Error ? cause.message : String(cause));
    }
  }, 'ghost', 'Declare a named mounting interface on this part');

  function manifestsForSelection() {
    const entry = assets.find((item) => item.assetId === draft.assetId);
    return entry ? [entry.manifest] : [];
  }

  function interfaceCandidatesForSelection() {
    const entry = assets.find((item) => item.assetId === draft.assetId);
    if (!entry) return [];
    return interfaceCandidates(entry.manifest, draft.assetNodeId || undefined);
  }

  function showInterfaceError(message: string): void {
    const host = interfaceHost.querySelector<HTMLElement>('.parts-interface-error');
    if (!host) return;
    host.textContent = message;
    host.hidden = !message;
    // A rejected interface must not leave Publish available: two contradictory
    // errors beside a live submit read as "the form is still valid".
    if (message) {
      publish.disabled = true;
      for (const stale of document.querySelectorAll('.toasts .toast-info')) stale.remove();
    }
    // Mark the field the message is about. The rejected value stays in the
    // input on purpose: clearing it would leave an error quoting a name that is
    // no longer on screen.
    newInterfaceName.classList.toggle('is-invalid', Boolean(message));
    // The interface editor sits at the bottom of a form taller than the pane;
    // bring the field and its message into view instead of letting the pinned
    // publish bar cover the last line.
    // Center, not "nearest": the message is two lines and the pinned publish bar
    // covers the pane's last 56px, so nearest leaves the second line clipped.
    if (message) host.scrollIntoView({ block: 'center' });
  }

  function draftTemplate(): PartTemplate {
    // Reuse the same builder that publishes, so an interface edit validates
    // against exactly the template that will be stored.
    return templateFrom(draft);
  }

  function renderInterfaces(): void {
    interfaceHost.replaceChildren();
    const candidates = interfaceCandidatesForSelection();
    const hint = el('p', {
      class: 'muted note',
      text: candidates.length === 0
        ? 'This part has no anchors. Only parts whose asset manifest declares anchors can expose mounting interfaces.'
        // The rule, before the attempt: a rejected name should not be the first
        // place an author learns the naming grammar.
        : 'Lowercase letters, digits, "-" or "_" (start with a letter, max 40). The name is the assembly-facing contract; anchors come from the asset manifest.',
    });
    const rows = Object.entries(draft.interfaces).map(([name, target]) => {
      const anchorId = 'anchorId' in target ? target.anchorId : '';
      const select = selectInput(
        candidates.map((item) => ({ value: item.anchorId, label: item.label })),
        anchorId,
        (next) => {
          try {
            draft.interfaces = setInterface(draftTemplate(), name, {
              nodeId: 'part_root', anchorId: next,
            }, manifestsForSelection()).interfaces;
            showInterfaceError('');
          } catch (cause) {
            showInterfaceError(cause instanceof Error ? cause.message : String(cause));
          }
        },
      );
      if (!candidates.some((item) => item.anchorId === anchorId)) {
        const stale = el('option', { value: anchorId, text: `Missing anchor: ${anchorId}` });
        stale.selected = true;
        select.append(stale);
      }
      const remove = button('Remove', () => {
        draft.interfaces = removeInterface(draftTemplate(), name).interfaces;
        renderInterfaces();
      }, 'ghost', `Remove interface ${name}`);
      remove.classList.add('btn-compact', 'parts-interface-remove');
      return el('div', { class: 'parts-interface-row' },
        el('span', { class: 'parts-interface-name', text: name }), select, remove);
    });
    const errorLine = el('p', { class: 'issue parts-interface-error', role: 'alert' });
    errorLine.hidden = true;
    interfaceHost.replaceChildren(
      el('div', { class: 'parts-interface-head' },
        el('h3', { class: 'parts-interface-title', text: 'Installation interfaces' }),
        el('span', { class: 'muted', text: `${Object.keys(draft.interfaces).length} declared` }),
      ),
      hint,
      ...rows,
      ...(candidates.length > 0
        ? [el('div', { class: 'parts-interface-add' }, newInterfaceName, addInterface)]
        : []),
      errorLine,
    );
  }

  function renderDetail(): void {
    // Any field edit clears a rejected state and makes the submit available
    // again; the error named the field, so the operator is already fixing it.
    detail.oninput = (event) => {
      // Interface edits live in this panel too, but they are not the field the
      // publish rejection named. Letting them re-enable Publish would offer to
      // submit a still-invalid version, so only form fields clear that state.
      if (event.target instanceof Node && interfaceHost.contains(event.target)) return;
      publish.disabled = false;
      fixVersion.hidden = true;
      versionInput.classList.remove('is-invalid');
      idInput.classList.remove('is-invalid');
    };
    detail.replaceChildren(
      el('div', { class: 'panel-head' }, el('h2', { text: 'Draft — next version' })),
      // Above the fields, not below the publish button: the rejection names
      // Part id or Version, and 400px of form between the message and the field
      // made it read as a general warning.
      error,
      el('div', { class: 'parts-form' },
        field('Part id', idInput),
        field('Version', versionInput),
        // Say the rule before the click, not after the rejection. One line: the
        // form already needs the height for its fields.
        el('p', { class: 'hint', text: 'Versions are immutable — republish with a new number.' }),
        field('Geometry asset', selectAsset),
        field('Source part', partSelectHost),
        field('Joint type', jointSelect),
        ...(draft.constraint !== 'fixed' ? [
          field('Pivot (m)', pivotRow),
          el('p', { class: 'hint parts-pivot-hint', text: 'Rotation centre in the part’s own frame. A zero pivot swings a baked part around the machine origin.' }),
          field('Low limit', numberInput(draft.limits[0], (next) => { draft.limits[0] = next; })),
          field('High limit', numberInput(draft.limits[1], (next) => { draft.limits[1] = next; })),
          field('Signal binding', bindingInput),
        ] : []),
        interfaceHost,
      ),
      // The publish action sits below the fields it validates, so an empty
      // form cannot be accepted by a stray click on a header control.
      el('div', { class: 'parts-publish' }, publish),
    );
    // replaceChildren detaches the interface host; refill it after every
    // detail rebuild (joint type changes, for instance).
    renderInterfaces();
  }

  function renderTemplates(): void {
    list.replaceChildren();
    const ids = store.parts.partIds;
    if (ids.length === 0) {
      list.append(
        el('div', { class: 'parts-empty' },
          el('div', { class: 'parts-empty-mark', 'aria-hidden': 'true', text: '01' }),
          el('h3', { text: 'Define your first part' }),
          el('ol', { class: 'parts-empty-steps' },
            el('li', { text: 'Review the pre-filled form on the right — id, version and geometry are ready.' }),
            el('li', { text: 'Adjust the joint type, pivot and travel for your part.' }),
            el('li', { text: 'Select Publish version — the part appears here.' }),
          ),
          el('p', { class: 'hint', text: 'A part is a reusable definition. Place as many instances as you need in Assembly.' }),
        ),
      );
      return;
    }
    for (const partId of ids) {
      const versions = store.parts.versionsOf(partId);
      const latest = versions.at(-1)!;
      const row = el('div', { class: 'parts-row' },
        el('div', { class: 'parts-row-head' },
          el('strong', { text: partId }),
          badge(`latest ${latest.version}`, 'accent'),
          // Provenance: a module was published from an assembly subtree, which
          // is a different thing from a part authored on its own even when it
          // happens to embed no child template yet.
          ...(latest.kind === 'module' ? [badge('module', 'accent')] : []),
          // A composite pins child templates; saying how many lets an operator
          // tell a module from a plain part at a glance.
          ...(latest.components?.length
            ? [badge(`${latest.components.length} component${latest.components.length > 1 ? 's' : ''}`, 'neutral')]
            : []),
        ),
        el('div', { class: 'parts-versions' }, ...versions.map((template) =>
          el('div', { class: 'parts-version' },
            el('span', { class: 'parts-version-id', text: template.version }),
            button('Add to assembly', () => {
              // Instance ids are assembly identities: the same template may be
              // placed many times, and resolvePart namespaces nodes by id. A
              // stable prefix plus the count of existing instances keeps them
              // unique without depending on insertion order of unrelated parts.
              const taken = new Set(store.state.draft.partBindings?.map((item) => item.instanceId) ?? []);
              // A short mnemonic plus a letter stays legible in the narrow tree;
              // the Part template section carries the full partId and version.
              const prefix = partId.split('_').map((word) => word[0] ?? '').join('').slice(0, 3) || 'part';
              // resolvePart prefixes nodes with `part_<id length>_<id>_`.
              // Give each instance a different id length so the distinguishing
              // digit lands before the tree column truncates the label.
              let ordinal = 1;
              let id = `${prefix}1`;
              while (taken.has(id)) {
                ordinal += 1;
                id = `${prefix}${ordinal}${'0'.repeat(ordinal - 1)}`;
              }
              store.addPartInstance(template, id, [0, 0, 0]);
              app.navigate('#/assembly');
              app.toast(`Added ${id}`);
            }, 'ghost', 'Add an instance and open it in Assembly'),
          ),
        )),
      );
      list.append(row);
    }
  }

  if (assets[0]) {
    draft.assetId = assets[0].assetId;
    draft.assetVersion = assets[0].version;
    draft.assetNodeId = partOptions(assets[0].assetId)[0]?.value ?? '';
    syncPivot();
    draft.partId = assets[0].assetId;
    idInput.value = draft.partId;
    selectAsset.value = draft.assetId;
  }
  renderPartSelect();
  renderDetail();
  renderTemplates();

  root.append(
    el('div', { class: 'parts-view' },
      el('section', { class: 'panel parts-panel' },
        el('div', { class: 'panel-head' }, el('h2', { text: 'Published parts' })),
        el('div', { class: 'panel-body' }, list),
      ),
      el('section', { class: 'panel parts-panel' }, detail),
    ),
  );
  return () => {};
}
