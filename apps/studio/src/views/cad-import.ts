/**
 * CAD import view: upload sources, watch a real three-phase conversion, and
 * manage a multi-file queue.
 *
 * Design-time only. The browser never parses STEP and never talks to a
 * device: it streams bytes to the local conversion service and reloads the
 * generated library when a job succeeds.
 */
import { formatCount } from '@twinkit/authoring';

import type { StudioApp } from '../app';
import { loadLibrary } from '../library';
import { badge, button, clear, el, formatBytes, selectInput } from '../ui/dom';

const ACCEPTED = ['.step', '.stp', '.glb'];
const MAX_BYTES = 64 * 1024 * 1024;
const PHASES = [
  { key: 'inspect', label: 'Inspect' },
  { key: 'build', label: 'Build' },
  { key: 'verify', label: 'Verify' },
] as const;

type JobStatus = 'uploading' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

interface Job {
  id: string;
  fileName: string;
  bytes: number;
  status: JobStatus;
  phase: string;
  progress: number;
  message?: string;
  error?: string;
  createdAt: number;
  result?: {
    assetId: string;
    version: string;
    triangles: number;
    glbBytes: number;
    parts: number;
    libraryAssets: number;
  };
}

interface UploadJob extends Job {
  xhr?: XMLHttpRequest;
}

function convertBase(): string {
  // Vite dev has no proxy for the conversion service; production is served
  // under the same origin as Studio by nginx.
  return import.meta.env.DEV ? 'http://127.0.0.1:8793' : new URL('api/convert/', window.location.href).href;
}

function api(path: string): string {
  return `${convertBase().replace(/\/$/, '')}${path}`;
}

/**
 * The conversion service's bearer token, when the deployment sets one.
 *
 * `VITE_` variables are compiled into the bundle, so this is a per-deployment
 * *gate* against anonymous queueing, not a secret that protects the plant. The
 * service stays bound to loopback; nginx is the only public ingress.
 */
function convertToken(): string | undefined {
  const token = import.meta.env.VITE_CONVERT_TOKEN;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

export function mountCadImport(root: HTMLElement, app: StudioApp): () => void {
  const form = el('form', { class: 'convert-form' });
  const fileInput = el('input', {
    class: 'file-picker',
    type: 'file',
    name: 'cad',
    multiple: true,
    accept: ACCEPTED.join(','),
    'aria-describedby': 'cad-help',
  });
  const choose = el('button', {
    class: 'btn btn-primary',
    type: 'button',
    text: 'Choose CAD files',
  });
  const preset = selectInput(
    [
      { value: 'web', label: 'Web — smaller GLB' },
      { value: 'high', label: 'High — more detail' },
    ],
    'web',
    () => {},
  );
  const submit = el('button', { class: 'btn btn-ghost', type: 'submit', text: 'Add to queue' });
  const presetField = el(
    'label',
    { class: 'convert-preset' },
    el('span', { text: 'Output preset' }),
    preset,
  );
  const dropZone = el('div', {
    class: 'convert-dropzone',
    text: 'Drop .step, .stp or .glb files here — or use Choose CAD files',
  });
  const selection = el('div', { class: 'convert-selection' });
  const validation = el('p', { class: 'issue', role: 'alert' });
  validation.hidden = true;
  const serviceText = el('span');
  const serviceIssue = el('div', { class: 'issue convert-service-issue', role: 'alert' });
  const serviceRetry = button('Check connection', () => void poll(), 'ghost');
  serviceIssue.append(serviceText, serviceRetry);
  serviceIssue.hidden = true;
  const summary = el('p', { class: 'convert-summary', role: 'status', 'aria-live': 'polite' });
  const queue = el('div', { class: 'convert-queue' });
  const queueHint = el('p', { class: 'convert-queue-hint', role: 'status' });
  queueHint.hidden = true;
  const clearFinished = button('Clear finished', () => {
    // Local upload failures live in `uploads`, server jobs in `serverJobs`.
    // Clearing only one map leaves terminal rows behind — which the queue
    // summary then contradicts.
    for (const job of [...uploads.values(), ...serverJobs.values()]) {
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) void removeJob(job.id);
    }
  }, 'ghost');
  const reload = button('Refresh library', () => void refreshLibrary(), 'ghost');

  const uploads = new Map<string, UploadJob>();
  const serverJobs = new Map<string, Job>();
  const rows = new Map<string, HTMLElement>();
  let selectedFiles: File[] = [];
  const knownSucceeded = new Set<string>();
  let refreshTimer: number | undefined;
  /**
   * The queue poll runs once a second and usually finds nothing new. Two things
   * it must not do: stack requests when the service is slow (two in flight can
   * interleave stale job lists), and redraw an unchanged list every second.
   */
  let polling = false;
  let lastJobsKey = '';

  root.append(
    el(
      'div',
      { class: 'view view-convert' },
      el(
        'section',
        { class: 'panel panel-main convert-panel' },
        el(
          'header',
          { class: 'panel-head' },
          el('h2', { text: 'CAD import' }),
          badge('Design-time', 'accent'),
        ),
        el(
          'div',
          { class: 'panel-body convert-body' },
          el(
            'div',
            { class: 'convert-intro' },
            el('h3', { text: 'Convert a source into a Studio asset' }),
            el('p', {
              class: 'muted note',
              text: 'STEP/STP and GLB are accepted. The source stays the design truth; the Draco GLB is a lossy visual proxy, not a manufacturing model.',
            }),
          ),
          dropZone,
          form,
          validation,
          serviceIssue,
          summary,
          el('div', { class: 'button-row convert-tools' }, clearFinished, reload),
          queueHint,
          queue,
        ),
      ),
    ),
  );

  form.append(
    el('div', { class: 'convert-form-row' }, choose, fileInput, presetField, submit),
    selection,
    el('p', {
      class: 'muted note',
      id: 'cad-help',
      text: `Supported: ${ACCEPTED.join(', ')}. ISO 10303-21 STEP text or glTF 2.0 GLB only. Max ${Math.round(MAX_BYTES / (1024 * 1024))} MB per file. step2glb 0.2.0 accepts at most 512 occurrences.`,
    }),
  );
  choose.addEventListener('click', () => fileInput.click());

  function isSupported(file: File): boolean {
    const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
    return ACCEPTED.includes(extension) && file.size > 0 && file.size <= MAX_BYTES;
  }

  function renderSelection(): void {
    clear(selection);
    selection.hidden = selectedFiles.length === 0;
    for (const [index, file] of selectedFiles.entries()) {
      const remove = button('×', () => {
        selectedFiles.splice(index, 1);
        renderSelection();
      }, 'ghost', `Remove ${file.name}`);
      remove.dataset.action = 'drop-file';
      remove.dataset.index = String(index);
      selection.append(
        el(
          'span',
          { class: 'convert-file-chip' },
          el('code', { text: file.name }),
          el('span', { class: 'muted', text: formatBytes(file.size) }),
          remove,
        ),
      );
    }
    choose.textContent = selectedFiles.length ? `Choose files (${selectedFiles.length})` : 'Choose CAD files';
    choose.className = `btn ${selectedFiles.length ? 'btn-ghost' : 'btn-primary'}`;
    submit.className = `btn ${selectedFiles.length ? 'btn-primary' : 'btn-ghost'}`;
  }

  function addFiles(files: File[]): void {
    const valid = files.filter(isSupported);
    const invalid = files.filter((file) => !isSupported(file));
    validation.hidden = invalid.length === 0;
    validation.textContent = invalid.length
      ? `Skipped ${invalid.length} file(s): ${invalid.map((file) => file.name).join(', ')}. Only ${ACCEPTED.join(', ')} up to ${Math.round(MAX_BYTES / (1024 * 1024))} MB are accepted.`
      : '';
    if (valid.length) selectedFiles = [...selectedFiles, ...valid];
    renderSelection();
  }

  fileInput.addEventListener('change', () => {
    addFiles([...(fileInput.files ?? [])]);
    fileInput.value = '';
  });

  // Drag-and-drop is the natural gesture for CAD files; the picker stays as
  // the keyboard-accessible equivalent.
  for (const target of [form, dropZone]) {
    target.addEventListener('dragover', (event) => {
      event.preventDefault();
      dropZone.classList.add('is-dragover');
    });
    target.addEventListener('dragleave', () => dropZone.classList.remove('is-dragover'));
    target.addEventListener('drop', (event) => {
      event.preventDefault();
      dropZone.classList.remove('is-dragover');
      const dropped = (event as DragEvent).dataTransfer?.files;
      addFiles(dropped ? [...dropped] : []);
    });
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (selectedFiles.length === 0) {
      validation.hidden = false;
      validation.textContent = 'Choose at least one supported CAD file first.';
      return;
    }
    validation.hidden = true;
    for (const file of selectedFiles) void upload(file);
    selectedFiles = [];
    renderSelection();
  });

  queue.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const action = target.dataset.action;
    const id = target.dataset.id;
    if (!action || !id) return;
    if (action === 'cancel') void cancelJob(id);
    else if (action === 'retry') void retryJob(id);
    else if (action === 'remove') void removeJob(id);
    else if (action === 'open') app.navigate('#/assets');
    else if (action === 'replace') fileInput.click();
  });

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const token = convertToken();
    const headers = token
      ? { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` }
      : init.headers;
    const response = await fetch(api(path), { ...init, ...(headers ? { headers } : {}) });
    if (!response.ok) {
      let detail = `${response.status} ${response.statusText}`;
      try {
        const payload = (await response.json()) as { error?: string };
        if (payload.error) detail = payload.error;
      } catch {
        // A proxy error page is not JSON; the status is still useful.
      }
      throw new Error(detail);
    }
    return response;
  }

  function reportService(error: unknown): void {
    serviceIssue.hidden = false;
    const detail = /failed to fetch/i.test((error as Error).message)
      ? 'the service did not respond'
      : (error as Error).message;
    serviceText.textContent = import.meta.env.DEV
      ? `Conversion service unavailable (${detail}). Start it with: node scripts/convert-http.mjs`
      : `Conversion service unavailable (${detail}). The local conversion service is not running.`;
  }

  async function poll(): Promise<void> {
    // A request that outlives the interval must not stack.
    if (polling) return;
    polling = true;
    try {
      const response = await request('/jobs');
      const payload = (await response.json()) as { jobs: Job[] };
      serverJobs.clear();
      for (const job of payload.jobs) {
        serverJobs.set(job.id, job);
        if (job.status === 'succeeded' && !knownSucceeded.has(job.id)) {
          knownSucceeded.add(job.id);
          queueLibraryRefresh();
        }
      }
      serviceIssue.hidden = true;
      // The poll exists to notice changes. When there are none, redrawing the
      // whole queue is DOM churn that reads as activity in a profile and does
      // nothing for the operator.
      const key = JSON.stringify(payload.jobs);
      if (key === lastJobsKey) return;
      lastJobsKey = key;
      renderQueue();
    } catch (error) {
      reportService(error);
    } finally {
      polling = false;
    }
  }

  function queueLibraryRefresh(): void {
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
      refreshTimer = undefined;
      void refreshLibrary();
    }, 600);
  }

  async function refreshLibrary(): Promise<void> {
    try {
      const loaded = await loadLibrary();
      app.store.setCatalog(loaded.assets, loaded.issues);
      app.toast(`Library refreshed — ${formatCount(loaded.assets.length)} assets`);
    } catch (error) {
      app.toast(`Could not refresh the library: ${(error as Error).message}`, 'error');
    }
  }

  function upload(file: File): Promise<void> {
    const unique = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const id = `upload-${unique}`;
    const job: UploadJob = {
      id,
      fileName: file.name,
      bytes: file.size,
      status: 'uploading',
      phase: 'upload',
      progress: 0,
      message: 'Uploading',
      createdAt: Date.now(),
    };
    uploads.set(id, job);
    renderQueue();

    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      job.xhr = xhr;
      xhr.open('POST', api('/jobs'));
      xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name));
      xhr.setRequestHeader('x-preset', preset.value);
      const token = convertToken();
      if (token) xhr.setRequestHeader('authorization', `Bearer ${token}`);
      xhr.upload.addEventListener('progress', (event) => {
        if (!event.lengthComputable) return;
        job.progress = Math.round((event.loaded / event.total) * 30);
        job.message = `Uploading ${formatBytes(event.loaded)} of ${formatBytes(event.total)}`;
        renderQueue();
      });
      xhr.addEventListener('load', () => {
        uploads.delete(id);
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const created = JSON.parse(xhr.responseText) as Job;
            serverJobs.set(created.id, created);
          } catch {
            job.status = 'failed';
            job.error = 'The service accepted the file but returned an unreadable job.';
            uploads.set(id, job);
          }
        } else {
          job.status = 'failed';
          job.phase = 'upload';
          job.progress = 0;
          let detail = xhr.responseText || `Upload failed (${xhr.status}).`;
          try {
            const payload = JSON.parse(xhr.responseText) as { error?: string };
            if (payload.error) detail = payload.error;
          } catch {
            // A proxy error page is not JSON; keep the raw text.
          }
          job.error = detail;
          uploads.set(id, job);
        }
        renderQueue();
        resolve();
      });
      xhr.addEventListener('error', () => {
        uploads.delete(id);
        job.status = 'failed';
        job.progress = 0;
        job.error = 'Network error while uploading.';
        uploads.set(id, job);
        renderQueue();
        resolve();
      });
      xhr.addEventListener('abort', () => {
        uploads.delete(id);
        job.status = 'cancelled';
        job.message = 'Cancelled';
        uploads.set(id, job);
        renderQueue();
        resolve();
      });
      xhr.send(file);
    });
  }

  async function cancelJob(id: string): Promise<void> {
    const local = uploads.get(id);
    if (local) {
      local.xhr?.abort();
      return;
    }
    try {
      await request(`/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      await poll();
    } catch (error) {
      app.toast((error as Error).message, 'error');
    }
  }

  async function retryJob(id: string): Promise<void> {
    try {
      await request(`/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' });
      await poll();
    } catch (error) {
      app.toast((error as Error).message, 'error');
    }
  }

  async function removeJob(id: string): Promise<void> {
    const local = uploads.get(id);
    if (local) {
      uploads.delete(id);
      renderQueue();
      return;
    }
    try {
      await request(`/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      serverJobs.delete(id);
      renderQueue();
    } catch (error) {
      app.toast((error as Error).message, 'error');
    }
  }

  function renderQueue(): void {
    const jobs = [...uploads.values(), ...serverJobs.values()].sort((a, b) => b.createdAt - a.createdAt);
    const counts = {
      queued: jobs.filter((job) => job.status === 'queued').length,
      running: jobs.filter((job) => job.status === 'running' || job.status === 'uploading').length,
      succeeded: jobs.filter((job) => job.status === 'succeeded').length,
      failed: jobs.filter((job) => job.status === 'failed').length,
      cancelled: jobs.filter((job) => job.status === 'cancelled').length,
    };
    summary.textContent =
      `Queued ${counts.queued} · Active ${counts.running} · Done ${counts.succeeded} · Failed ${counts.failed} · Cancelled ${counts.cancelled}` +
      (selectedFiles.length ? ` · ${selectedFiles.length} file${selectedFiles.length === 1 ? '' : 's'} ready to add` : '');
    clearFinished.disabled = counts.succeeded + counts.failed + counts.cancelled === 0;
    queueHint.hidden = jobs.length <= 3;
    queueHint.textContent = jobs.length > 3 ? `${jobs.length} jobs — scroll the list to see them all` : '';

    const seen = new Set<string>();
    if (jobs.length === 0 && queue.querySelector('.convert-empty') === null) {
      queue.append(el(
        'div',
        { class: 'convert-empty' },
        el('strong', { text: 'No conversions yet' }),
        el('p', {
          class: 'muted note',
          text: 'Choose or drop STEP/STP/GLB files above. Jobs run one at a time; each shows Inspect → Build → Verify, and can be cancelled while queued.',
        }),
      ));
    } else if (jobs.length > 0) {
      queue.querySelector('.convert-empty')?.remove();
    }
    for (const job of jobs) {
      seen.add(job.id);
      let row = rows.get(job.id);
      if (!row) {
        row = createRow();
        rows.set(job.id, row);
        queue.append(row);
      }
      updateRow(row, job);
    }
    for (const [id, row] of rows) {
      if (seen.has(id)) continue;
      row.remove();
      rows.delete(id);
    }
  }

  function createRow(): HTMLElement {
    const name = el('code', { class: 'convert-job-name' });
    const status = el('span', { class: 'convert-job-status' });
    const message = el('p', { class: 'convert-job-message' });
    const phases = el('ol', { class: 'convert-phases' });
    for (const phase of PHASES) {
      const description = {
        inspect: 'Read the CAD assembly tree',
        build: 'Tessellate and compress into GLB',
        verify: 'Validate manifest, bytes and library',
      }[phase.key];
      phases.append(el(
        'li',
        { class: 'convert-phase', 'data-phase': phase.key, text: phase.label, title: description },
      ));
    }
    const progress = el('progress', { class: 'convert-progress', max: 100, value: 0 });
    progress.setAttribute('aria-label', 'Conversion progress');
    const result = el('p', { class: 'convert-job-result' });
    const actions = el('div', { class: 'button-row' });
    const row = el(
      'div',
      { class: 'convert-job' },
      el('div', { class: 'convert-job-head' }, name, status),
      message,
      phases,
      progress,
      result,
      actions,
    );
    return row;
  }

  function updateRow(row: HTMLElement, job: Job): void {
    const name = row.querySelector<HTMLElement>('.convert-job-name')!;
    const status = row.querySelector<HTMLElement>('.convert-job-status')!;
    const message = row.querySelector<HTMLElement>('.convert-job-message')!;
    const result = row.querySelector<HTMLElement>('.convert-job-result')!;
    const progress = row.querySelector<HTMLProgressElement>('.convert-progress')!;
    const actions = row.querySelector<HTMLElement>('.button-row')!;

    name.textContent = `${job.fileName} · ${formatBytes(job.bytes)}`;
    status.replaceChildren(badge(job.status, toneOf(job.status)));
    message.textContent = job.error ?? job.message ?? '';
    result.textContent = job.result
      ? `${job.result.assetId.replace(/^lib_/, '')} v${job.result.version} · ${formatCount(job.result.parts)} parts · ${formatCount(job.result.triangles)} triangles`
      : '';
    progress.value = Math.max(0, Math.min(100, job.progress));
    progress.dataset.tone =
      job.status === 'failed' ? 'stopped' : job.status === 'cancelled' ? 'cancelled' : 'active';
    if (job.status === 'running' || job.status === 'uploading') progress.removeAttribute('aria-valuetext');
    else progress.setAttribute('aria-valuetext', job.status);

    const phases = row.querySelector<HTMLElement>('.convert-phases')!;
    phases.dataset.tone = job.status === 'failed' ? 'stopped' : 'active';
    for (const item of row.querySelectorAll<HTMLElement>('.convert-phase')) {
      const key = item.dataset.phase ?? '';
      const state = phaseState(job, key);
      item.dataset.state = state;
      if (state === 'active') item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    }

    const wanted = actionLabels(job);
    const signature = wanted.map((item) => `${item.action}:${job.id}`).join('|');
    if (actions.dataset.signature !== signature) {
      clear(actions);
      for (const item of wanted) {
        const control = button(item.label, () => {}, item.action === 'cancel' ? 'ghost' : 'ghost');
        control.dataset.action = item.action;
        control.dataset.id = job.id;
        actions.append(control);
      }
      actions.dataset.signature = signature;
    }
  }

  function phaseState(job: Job, key: string): 'done' | 'active' | 'todo' {
    if (job.status === 'succeeded') return 'done';
    if (job.status === 'failed' || job.status === 'cancelled') {
      return job.phase === key ? 'active' : 'todo';
    }
    const order = ['upload', ...PHASES.map((phase) => phase.key)];
    const current = order.indexOf(job.phase);
    const index = order.indexOf(key);
    if (job.phase === key) return 'active';
    return index >= 0 && current > index ? 'done' : 'todo';
  }

  function actionLabels(job: Job): { action: string; label: string }[] {
    if (job.status === 'queued' || job.status === 'running' || job.status === 'uploading') {
      return [{ action: 'cancel', label: 'Cancel' }];
    }
    if (job.status === 'failed') {
      return [
        ...(job.id.startsWith('upload-')
          ? [{ action: 'replace', label: 'Choose another' }]
          : [{ action: 'retry', label: 'Retry' }]),
        { action: 'remove', label: 'Remove' },
      ];
    }
    if (job.status === 'cancelled') {
      return [
        ...(job.id.startsWith('upload-') ? [] : [{ action: 'retry', label: 'Retry' }]),
        { action: 'remove', label: 'Remove' },
      ];
    }
    return [
      { action: 'open', label: 'Open in Assets' },
      { action: 'remove', label: 'Remove' },
    ];
  }

  function toneOf(status: JobStatus): 'neutral' | 'accent' | 'warn' | 'ok' | 'error' {
    if (status === 'succeeded') return 'ok';
    if (status === 'failed') return 'error';
    if (status === 'running' || status === 'uploading') return 'accent';
    return 'neutral';
  }

  renderQueue();
  void poll().catch(reportService);
  const timer = window.setInterval(() => void poll(), 1000);

  return () => {
    window.clearInterval(timer);
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
    for (const job of uploads.values()) job.xhr?.abort();
  };
}
