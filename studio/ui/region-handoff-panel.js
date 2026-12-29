// v2.9 Modal dialog UI for Region Handoff (Photoshop / Lightroom XMP) & Privacy-Safe Delivery Archive.
// Exports pure HTML builder `renderHandoffDialogHtml` (DOM-free for Node tests)
// and interactive controller `openHandoffDialog`.
import { t } from './i18n.js';

const DELIVERY_MODES = new Set([
  'locked_layer',
  'adjustment_layer',
  'rendered_layer',
  'check_only',
  'no_op'
]);

const NON_TRANSFERABLE_KEYS = new Set([
  'local_polygon_mask',
  'local_tone_params',
  'local_denoise_detail',
  'lock_region_invariance',
  'overlap_priority_blend',
  'check_only_annotation'
]);

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function safeFileName(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (s.includes('/') || s.includes('\\')) {
    const parts = s.split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }
  return s;
}

function shortHash(v) {
  return String(v ?? '').trim().slice(0, 12);
}

function toKeyList(val) {
  if (Array.isArray(val)) {
    return val
      .map(item => (typeof item === 'string' ? item : (item?.key || item?.param || item?.name || '')))
      .map(s => String(s ?? '').trim())
      .filter(Boolean);
  }
  if (val && typeof val === 'object') {
    return Object.keys(val).map(s => s.trim()).filter(Boolean);
  }
  return [];
}

function modeLabel(mode) {
  const key = String(mode ?? '').trim();
  if (DELIVERY_MODES.has(key)) return t('regHandoffMode_' + key);
  return key || t('regHandoffMode_no_op');
}

function modeBadgeClass(mode) {
  switch (mode) {
    case 'locked_layer': return 'is-locked';
    case 'adjustment_layer': return 'is-adjust';
    case 'rendered_layer': return 'is-render';
    case 'check_only': return 'is-check';
    default: return 'is-noop';
  }
}

function ntLabel(code) {
  const key = String(code ?? '').trim();
  if (NON_TRANSFERABLE_KEYS.has(key)) return t('regHandoffNt_' + key);
  return key;
}

function renderChips(items, cls, formatter = x => x) {
  if (!items.length) return '<span class="reg-handoff-none">—</span>';
  return items.map(item => `<span class="reg-handoff-chip ${cls}">${esc(formatter(item))}</span>`).join('');
}

function renderPsSection(plan, { psEnabled, psResult, busy }) {
  const ps = plan?.photoshop || null;
  const layers = Array.isArray(ps?.layers) ? ps.layers : [];
  const statusClass = psEnabled ? 'reg-badge-ok' : 'reg-badge-warn';
  const statusText = t(psEnabled ? 'regHandoffPsReady' : 'regHandoffPsDisabled');
  const disBundle = busy ? ' disabled' : '';
  const disLaunch = (!psEnabled || busy) ? ' disabled' : '';

  const rowsHtml = layers.length
    ? `<div class="reg-handoff-list">${layers.map((layer, idx) => {
      const groupName = layer?.groupName || layer?.name || `#${idx + 1}`;
      const mode = String(layer?.deliveryMode || 'no_op');
      const mapped = toKeyList(layer?.mappedAdjustments);
      const fallback = toKeyList(layer?.renderedFallback);
      const maskName = safeFileName(layer?.maskFile);
      return `<div class="reg-handoff-row" data-ps-mode="${esc(mode)}">
        <div class="reg-handoff-row-head">
          <b class="reg-handoff-name">${esc(groupName)}</b>
          <span class="reg-handoff-badge ${modeBadgeClass(mode)}">${esc(modeLabel(mode))}</span>
        </div>
        <div class="reg-handoff-kv">
          <span class="reg-handoff-label">${esc(t('regHandoffMappedLabel'))}</span>
          <div class="reg-handoff-chips">${renderChips(mapped, 'is-ok')}</div>
        </div>
        <div class="reg-handoff-kv">
          <span class="reg-handoff-label">${esc(t('regHandoffFallbackLabel'))}</span>
          <div class="reg-handoff-chips">${renderChips(fallback, 'is-warn')}</div>
        </div>
        ${maskName ? `<div class="reg-handoff-kv">
          <span class="reg-handoff-label">${esc(t('regHandoffMaskLabel'))}</span>
          <code class="reg-handoff-code">${esc(maskName)}</code>
        </div>` : ''}
      </div>`;
    }).join('')}</div>`
    : `<p class="reg-handoff-empty">${esc(t('regHandoffEmpty'))}</p>`;

  let psResultHtml = '';
  if (psResult) {
    const layerCount = Number.isFinite(Number(psResult.count))
      ? Number(psResult.count)
      : (Number.isFinite(Number(psResult.layerCount))
        ? Number(psResult.layerCount)
        : (Array.isArray(psResult.layers) ? psResult.layers.length : layers.length));
    const launchedBadge = psResult.launched
      ? `<span class="reg-handoff-badge is-adjust">${esc(t('regHandoffPsLaunched'))}</span>`
      : '';
    psResultHtml = `<div class="reg-handoff-result is-ok" role="status" data-handoff-ps-result="1">
      <span>${esc(t('regHandoffPsDone', { n: layerCount }))}</span>
      ${launchedBadge}
    </div>`;
  }

  return `<section class="reg-handoff-section" data-handoff-section="ps" data-ps-enabled="${psEnabled ? '1' : '0'}">
    <div class="reg-handoff-sec-head">
      <h3>${esc(t('regHandoffPsTitle'))}</h3>
      <span class="reg-badge ${statusClass}">${esc(statusText)}</span>
    </div>
    ${rowsHtml}
    ${psResultHtml}
    <div class="reg-handoff-actions">
      <button type="button" data-handoff-do="psBundle"${disBundle}>${esc(t('regHandoffBuildPsBundle'))}</button>
      <button type="button" class="primary" data-handoff-do="psLaunch"${disLaunch}>${esc(t('regHandoffLaunchPs'))}</button>
    </div>
  </section>`;
}

function renderLrSection(plan) {
  const lr = plan?.lightroom || null;
  const objects = Array.isArray(lr?.objects) ? lr.objects : [];
  const recommended = lr?.recommendedDelivery === 'standalone_tiff_with_xmp_meta'
    ? 'standalone_tiff_with_xmp_meta'
    : 'xmp_sidecar_only';
  const recLabel = recommended === 'standalone_tiff_with_xmp_meta'
    ? t('regHandoffLrStandalone')
    : t('regHandoffLrXmpOnly');
  const recClass = recommended === 'standalone_tiff_with_xmp_meta' ? 'reg-badge-warn' : 'reg-badge-ok';

  const objectsHtml = objects.length
    ? `<div class="reg-handoff-list">${objects.map((obj, idx) => {
      const objName = obj?.name || `#${idx + 1}`;
      const transferable = toKeyList(obj?.transferable);
      const nonTransferable = toKeyList(obj?.nonTransferable);
      const standalone = obj?.standaloneTiffRequired === true;
      return `<div class="reg-handoff-row" data-lr-standalone="${standalone ? '1' : '0'}">
        <div class="reg-handoff-row-head">
          <b class="reg-handoff-name">${esc(objName)}</b>
          ${standalone ? `<span class="reg-handoff-badge is-render">${esc(t('regHandoffLrStandalone'))}</span>` : ''}
        </div>
        <div class="reg-handoff-kv">
          <span class="reg-handoff-label">${esc(t('regHandoffTransferable'))}</span>
          <div class="reg-handoff-chips">${renderChips(transferable, 'is-ok')}</div>
        </div>
        <div class="reg-handoff-kv">
          <span class="reg-handoff-label">${esc(t('regHandoffNonTransferable'))}</span>
          <div class="reg-handoff-chips">${renderChips(nonTransferable, 'is-muted', ntLabel)}</div>
        </div>
      </div>`;
    }).join('')}</div>`
    : `<p class="reg-handoff-empty">${esc(t('regHandoffEmpty'))}</p>`;

  return `<section class="reg-handoff-section" data-handoff-section="lr" data-lr-delivery="${esc(recommended)}">
    <div class="reg-handoff-sec-head">
      <h3>${esc(t('regHandoffLrTitle'))}</h3>
      <span class="reg-badge ${recClass}">${esc(recLabel)}</span>
    </div>
    <p class="reg-handoff-note is-warn">${esc(t('regHandoffLrGlobalOnly'))}</p>
    ${objectsHtml}
  </section>`;
}

function renderArchiveSection({ archiveResult, verifyResult, busy }) {
  const hasArchiveId = Boolean(archiveResult?.archiveId);
  const disArchive = busy ? ' disabled' : '';
  const disVerify = (busy || !hasArchiveId) ? ' disabled' : '';

  let archiveHtml = '';
  if (archiveResult) {
    const count = Number(archiveResult.count ?? archiveResult.objectCount ?? 0) || 0;
    const maskCount = Number(archiveResult.maskCount ?? (Array.isArray(archiveResult.masks) ? archiveResult.masks.length : 0)) || 0;
    const shaPrefix = shortHash(archiveResult.manifestSha256);
    archiveHtml = `<div class="reg-handoff-result is-ok" role="status" data-handoff-archive="1" data-archive-id="${esc(archiveResult.archiveId || '')}">
      <span>${esc(t('regHandoffArchiveDone', { count, masks: maskCount }))}</span>
      ${shaPrefix ? `<code class="reg-handoff-code" data-sha-prefix="${esc(shaPrefix)}">SHA-256: ${esc(shaPrefix)}</code>` : ''}
    </div>`;
  }

  let verifyHtml = '';
  if (verifyResult) {
    const ok = verifyResult.ok === true;
    const missingCount = Array.isArray(verifyResult.missingFiles) ? verifyResult.missingFiles.length : (Number(verifyResult.missingCount) || 0);
    const hashMismatchCount = Array.isArray(verifyResult.hashMismatches) ? verifyResult.hashMismatches.length : (Number(verifyResult.hashMismatchCount) || 0);
    const corruptMaskCount = Array.isArray(verifyResult.corruptMasks) ? verifyResult.corruptMasks.length : (Number(verifyResult.corruptMaskCount) || 0);
    verifyHtml = `<div class="reg-handoff-result ${ok ? 'is-ok' : 'is-warn'}" role="status"
      data-handoff-verify="1"
      data-verify-ok="${ok ? '1' : '0'}"
      data-missing="${esc(missingCount)}"
      data-hash-mismatch="${esc(hashMismatchCount)}"
      data-corrupt-mask="${esc(corruptMaskCount)}">
      <span class="reg-badge ${ok ? 'reg-badge-ok' : 'reg-badge-warn'}">${esc(t(ok ? 'regHandoffVerifyOk' : 'regHandoffVerifyWarn'))}</span>
      <span class="reg-handoff-metrics">${esc(t('regHandoffVerifyMetrics', { missing: missingCount, hash: hashMismatchCount, masks: corruptMaskCount }))}</span>
    </div>`;
  }

  return `<section class="reg-handoff-section" data-handoff-section="archive">
    <div class="reg-handoff-sec-head">
      <h3>${esc(t('regHandoffArchiveTitle'))}</h3>
    </div>
    <p class="reg-handoff-note">${esc(t('regHandoffArchivePrivacy'))}</p>
    <div class="reg-handoff-actions">
      <button type="button" data-handoff-do="archive"${disArchive}>${esc(t('regHandoffExportArchive'))}</button>
      <button type="button" data-handoff-do="verifyArchive"${disVerify}>${esc(t('regHandoffVerifyArchive'))}</button>
    </div>
    ${archiveHtml}
    ${verifyHtml}
  </section>`;
}

export function renderHandoffDialogHtml(opts = {}) {
  const {
    plan = null,
    archiveResult = null,
    verifyResult = null,
    psResult = null,
    busy = false,
    error = '',
    psEnabled = false
  } = opts || {};

  const effectivePsEnabled = Boolean(psEnabled);

  return `<div class="reg-handoff-wrap">
    <div class="reg-handoff-head">
      <div>
        <h2>${esc(t('regHandoffTitle'))}</h2>
        <p class="reg-handoff-privacy">${esc(t('regHandoffPrivacyNote'))}</p>
      </div>
      <button type="button" class="reg-handoff-close" data-handoff-do="close">${esc(t('regHandoffClose'))}</button>
    </div>
    ${error ? `<div class="reg-handoff-error" role="alert">${esc(error)}</div>` : ''}
    ${busy && !plan ? `<div class="reg-handoff-loading" role="status">${esc(t('regHandoffLoading'))}</div>` : ''}
    ${renderPsSection(plan, { psEnabled: effectivePsEnabled, psResult, busy })}
    ${renderLrSection(plan)}
    ${renderArchiveSection({ archiveResult, verifyResult, busy })}
  </div>`;
}

export function openHandoffDialog({ id, f, d, state, toast, psEnabled = false }) {
  void state;
  let dlg = document.querySelector('#regHandoffDialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'regHandoffDialog';
    dlg.className = 'reg-handoff-dialog';
    document.body.appendChild(dlg);
  }

  const sessionToken = String(Date.now()) + ':' + Math.random().toString(36).slice(2, 8);
  dlg.dataset.handoffSession = sessionToken;
  const isLive = () => dlg.isConnected && dlg.open && dlg.dataset.handoffSession === sessionToken;

  const view = {
    plan: null,
    archiveResult: null,
    verifyResult: null,
    psResult: null,
    busy: true,
    error: '',
    psEnabled: Boolean(psEnabled)
  };

  const paint = () => {
    dlg.innerHTML = renderHandoffDialogHtml({
      plan: view.plan,
      archiveResult: view.archiveResult,
      verifyResult: view.verifyResult,
      psResult: view.psResult,
      busy: view.busy,
      error: view.error,
      psEnabled: view.psEnabled
    });
  };

  const fetchJson = async (url, init) => {
    const res = await fetch(url, init);
    if (!isLive()) return { aborted: true, data: null };
    let data = null;
    try { data = await res.json(); } catch {}
    if (!isLive()) return { aborted: true, data: null };
    if (!res.ok) throw Error(data?.error || t('reqFailed'));
    return { aborted: false, data: data || {} };
  };

  const postJson = (endpoint, payload) => fetchJson(
    `${endpoint}?id=${encodeURIComponent(String(id ?? ''))}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Studio': 'local' },
      body: JSON.stringify(payload)
    }
  );

  const loadPlan = async () => {
    const url = `/region-handoff-plan?id=${encodeURIComponent(String(id ?? ''))}&f=${encodeURIComponent(String(f?.id ?? ''))}&v=${encodeURIComponent(String(d?.base ?? ''))}`;
    try {
      const { aborted, data } = await fetchJson(url, { headers: { 'X-Studio': 'local' } });
      if (aborted || !isLive()) return;
      const plan = (data?.plan && (data.plan.photoshop || data.plan.lightroom)) ? data.plan : data;
      view.plan = plan;
      if (typeof plan?.photoshop?.psEnabled === 'boolean') view.psEnabled = plan.photoshop.psEnabled;
      else if (typeof plan?.photoshop?.enabled === 'boolean') view.psEnabled = plan.photoshop.enabled;
    } catch (err) {
      if (!isLive()) return;
      view.error = String(err?.message || t('reqFailed'));
      toast?.(view.error);
    } finally {
      if (isLive()) {
        view.busy = false;
        paint();
      }
    }
  };

  dlg.onclick = async ev => {
    if (!isLive()) return;
    const btn = ev.target?.closest?.('[data-handoff-do]');
    if (!btn || btn.disabled) return;
    const op = btn.dataset.handoffDo;

    if (op === 'close') {
      dlg.close();
      return;
    }
    if (view.busy) return;

    if (op === 'psLaunch' && !view.psEnabled) return;
    if (op === 'verifyArchive' && !view.archiveResult?.archiveId) return;

    view.busy = true;
    view.error = '';
    paint();

    try {
      if (op === 'psBundle' || op === 'psLaunch') {
        const { aborted, data } = await postJson('/region-handoff-ps', {
          frame: f?.id,
          version: d?.base,
          expectedBaseSha256: view.plan?.baseSha256 || undefined,
          launch: op === 'psLaunch'
        });
        if (aborted || !isLive()) return;
        const raw = data?.bundle && typeof data.bundle === 'object'
          ? { ...data.bundle, launched: Boolean(data.launched ?? data.bundle.launched) }
          : data;
        view.psResult = raw;
        const fallbackCount = Array.isArray(view.plan?.photoshop?.layers) ? view.plan.photoshop.layers.length : 0;
        const layerCount = Number.isFinite(Number(raw?.count))
          ? Number(raw.count)
          : (Number.isFinite(Number(raw?.layerCount))
            ? Number(raw.layerCount)
            : (Array.isArray(raw?.layers) ? raw.layers.length : fallbackCount));
        toast?.(t('regHandoffPsDone', { n: layerCount }));
      } else if (op === 'archive') {
        const { aborted, data } = await postJson('/region-handoff-archive', {
          frame: f?.id,
          version: d?.base
        });
        if (aborted || !isLive()) return;
        const archive = data?.archive?.archiveId ? data.archive : data;
        view.archiveResult = archive;
        view.verifyResult = null;
        const count = Number(archive?.count ?? archive?.objectCount ?? 0) || 0;
        const maskCount = Number(archive?.maskCount ?? (Array.isArray(archive?.masks) ? archive.masks.length : 0)) || 0;
        toast?.(t('regHandoffArchiveDone', { count, masks: maskCount }));
      } else if (op === 'verifyArchive') {
        const { aborted, data } = await postJson('/region-handoff-verify', {
          archiveId: view.archiveResult.archiveId,
          frame: f?.id,
          version: d?.base
        });
        if (aborted || !isLive()) return;
        const verify = typeof data?.verify?.ok === 'boolean' ? data.verify : data;
        view.verifyResult = verify;
        toast?.(t(verify?.ok === true ? 'regHandoffVerifyOk' : 'regHandoffVerifyWarn'));
      }
    } catch (err) {
      if (!isLive()) return;
      view.error = String(err?.message || t('reqFailed'));
      toast?.(view.error);
    } finally {
      if (isLive()) {
        view.busy = false;
        paint();
      }
    }
  };

  paint();
  if (!dlg.open) dlg.showModal();
  loadPlan();
  return dlg;
}
