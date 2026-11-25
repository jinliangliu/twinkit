/**
 * Assembly tree.
 *
 * A read-only mirror of the definition: the viewer must never become a second
 * editor, so a row can be selected and acted on (hide / isolate / focus) but
 * nothing here edits the document.
 */
import type { AssemblyDefinition, AssemblyNode } from '@twinkit/protocol';

export interface TreeHandlers {
  onSelect: (nodeId: string) => void;
  onFocus: (nodeId: string) => void;
}

export interface TreeState {
  selectedId?: string;
  hidden: ReadonlySet<string>;
  /** Nodes in the document that have no geometry mounted (missing asset/part). */
  skipped: ReadonlySet<string>;
}

interface Row {
  element: HTMLButtonElement;
  node: AssemblyNode;
}

/** Joint kind of a node, if it carries a movable constraint. */
function jointBadge(node: AssemblyNode): string | undefined {
  const movable = node.constraints?.find(
    (constraint) => constraint.type === 'revolute' || constraint.type === 'prismatic',
  );
  return movable?.type;
}

export class ViewerTree {
  readonly element: HTMLElement;

  private readonly list: HTMLElement;
  private readonly handlers: TreeHandlers;
  private readonly rows = new Map<string, Row>();

  constructor(handlers: TreeHandlers) {
    this.handlers = handlers;

    this.element = document.createElement('aside');
    this.element.className = 'tree-panel';

    const heading = document.createElement('div');
    heading.className = 'tree-heading';
    heading.textContent = 'Assembly';

    this.list = document.createElement('div');
    this.list.className = 'tree-list';

    this.element.append(heading, this.list);
  }

  /** Rebuild the rows. Cheap: a definition is tens of nodes, not thousands. */
  render(definition: AssemblyDefinition): void {
    this.list.replaceChildren();
    this.rows.clear();

    const byId = new Map(definition.nodes.map((node) => [node.id, node]));
    const depthOf = (node: AssemblyNode): number => {
      let depth = 0;
      let current = node.parentId;
      const guard = new Set<string>();
      while (current && !guard.has(current)) {
        guard.add(current);
        depth += 1;
        current = byId.get(current)?.parentId;
      }
      return depth;
    };

    for (const node of definition.nodes) {
      const depth = depthOf(node);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'tree-row';
      row.dataset.nodeId = node.id;
      row.style.paddingLeft = `${8 + depth * 14}px`;
      row.title = node.assetNodeId ? `${node.id} · ${node.assetId}/${node.assetNodeId}` : node.id;

      const name = document.createElement('span');
      name.className = 'tree-name';
      name.textContent = node.id;

      row.append(name);

      const joint = jointBadge(node);
      if (joint) {
        const badge = document.createElement('span');
        badge.className = 'tree-badge';
        badge.textContent = joint === 'revolute' ? 'R' : 'P';
        badge.title = `${joint} joint`;
        row.append(badge);
      }
      if (node.constraints?.some((constraint) => constraint.dataBinding)) {
        const badge = document.createElement('span');
        badge.className = 'tree-badge is-bound';
        badge.textContent = '⚡';
        badge.title = 'driven by telemetry';
        row.append(badge);
      }

      row.addEventListener('click', () => this.handlers.onSelect(node.id));
      row.addEventListener('dblclick', () => this.handlers.onFocus(node.id));

      this.rows.set(node.id, { element: row, node });
      this.list.append(row);
    }
  }

  /** Update row states without rebuilding, so a click does not lose focus. */
  setState(state: TreeState): void {
    for (const [id, row] of this.rows) {
      row.element.classList.toggle('is-selected', id === state.selectedId);
      row.element.classList.toggle('is-hidden', state.hidden.has(id));
      row.element.classList.toggle('is-missing', state.skipped.has(id));
      if (id === state.selectedId) row.element.setAttribute('aria-current', 'true');
      else row.element.removeAttribute('aria-current');
    }
  }

  /** Names in tree order, for tests and the status line. */
  get order(): string[] {
    return [...this.rows.keys()];
  }
}
