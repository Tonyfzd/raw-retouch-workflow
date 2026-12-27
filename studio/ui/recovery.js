import { genres } from './genres.js';

export function retryNotice(j, lang) {
  if (!j || j.type !== 'version' || j.protection || j.grade) return '';
  if (j.engine !== 'drunet' && j.engine !== 'scunet_onnx') return '';
  if (j.cpuSession === true && j.attempt > 0 && ['running','done','failed'].includes(j.status))
    return /^zh($|[-_])/i.test(lang) ? '手动指定 CPU（本次会话）' : 'CPU selected manually for this session';
  if (j.retryReason !== 'ONNX_CHILD_CRASH' || j.retryPhase !== 'onnx_first_run_dml') return '';
  const s = j.status;
  const ok = (j.attempt === 1 && s === 'queued') || (j.attempt === 2 && (s === 'running' || s === 'done' || s === 'failed'));
  if (!ok) return '';
  return (/^zh($|[-_])/i.test(String(lang || '')) ? {
    queued: '待自动 CPU 重试（同模型，较慢）',
    running: '自动 CPU 重试中（同模型，较慢）',
    done: '自动 CPU 重试完成（同模型，较慢）',
    failed: '自动 CPU 重试失败（同模型，较慢）',
  } : {
    queued: 'Auto CPU retry pending (same model, slower)',
    running: 'Auto CPU retry running (same model, slower)',
    done: 'Completed via auto CPU retry (same model, slower)',
    failed: 'Auto CPU retry failed (same model, slower)',
  })[s];
}

export const SUBJECT_UNCERTAIN_CODE = 'SUBJECT_UNCERTAIN';
export const SUBJECT_RECOVERY_ENGINES = new Set([
  'local', 'refine', 'chroma', 'median',
  'drunet', 'scunet_onnx', 'guided', 'scunet', 'waifu2x',
]);

function fmtTime(s){
  if(!Number.isFinite(s)||Math.abs(s)>=8640000000000)return '—';
  const d=new Date(s*1000);
  return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,19).replace('T',' ');
}
const fmtSize = (w, h) => (w && h ? `${w}×${h} (${(w / h).toFixed(3)})` : '—');
export function recoveryDialog({ frame, candidate, convert, english, esc, btn, photo }) {
  const t = (zh, en) => (english ? en : zh);
  const e = (v) => esc(v == null || v === '' ? '—' : String(v));
  const f = frame || {};
  const fTime = f.exif?.time;
  if (!candidate) {
    const convertHtml = convert
      ? btn('convertDng', t('转无损 DNG（独立目录）', 'Convert to Lossless DNG'), 'primary')
      : `<span class="recovery-note">${t('未检测到转换器，可直接关联现成 DNG。', 'No converter found. Link an existing DNG.')}</span>`;
    return `<section class="recovery-dialog">
  <h3>${t('RAW 显影失败恢复', 'RAW Decode Recovery')}</h3>
  <p class="recovery-note">${t('原片与 XMP 保持只读。恢复文件保存在独立目录，请选择同一帧的全尺寸无损 DNG。', 'RAW and XMP stay read-only. Recovery files go to a separate folder. Choose a full-size lossless DNG of this frame.')}</p>
  <p class="recovery-meta">${e(f.name)} · ${e(f.camera)} · ${e(fmtTime(fTime))} · ${e(fmtSize(f.width, f.height))}</p>
  <div class="recovery-actions">
    ${convertHtml}
    <label class="recovery-file" for="dngFile">${t('手动选择现成 DNG', 'Choose Existing DNG')}</label>
    <input type="file" accept=".dng" id="dngFile" name="dngFile" class="recovery-input">
  </div>
</section>`;
  }
  const src = candidate.method === 'adobe' ? t('Adobe 无损转换', 'Adobe lossless conversion') : t('手动关联', 'Manual link');
  const shot = (title, url, rows) => `<figure class="recovery-shot">
    <figcaption>${e(title)}</figcaption>
    ${url ? `<img src="${esc(String(url))}" alt="${e(title)}">` : `<div class="recovery-empty">${t('无预览', 'No preview')}</div>`}
    <dl class="recovery-meta">${rows.map(([k, v]) => `<dt>${e(k)}</dt><dd>${e(v)}</dd>`).join('')}</dl>
  </figure>`;
  const origRows = [
    [t('文件', 'File'), f.name],
    [t('机型', 'Camera'), f.camera],
    [t('拍摄时间', 'Shot Time'), fmtTime(fTime)],
    [t('预览尺寸', 'Preview size'), fmtSize(f.width, f.height)],
    [t('显影参考尺寸', 'RAW dimensions'), fmtSize(f.sensor?.width, f.sensor?.height)],
  ];
  const candRows = [
    [t('来源', 'Source'), src],
    [t('机型', 'Camera'), candidate.camera],
    [t('拍摄时间', 'Shot Time'), fmtTime(candidate.time)],
    [t('显影尺寸', 'Developed size'), fmtSize(candidate.width, candidate.height)],
  ];
  return `<section class="recovery-dialog">
  <h3>${t('核验候选 DNG', 'Verify Candidate DNG')}</h3>
  <p class="recovery-note">${t('同秒连拍仍可能关联错片，请并排核对画面与元数据，并检查色偏、暗部与细节。', 'Same-second bursts may still mismatch. Verify visuals & metadata and check color cast, shadows, and detail.')}</p>
  ${candidate.toneWarning?'<p class="warn">'+t('显影与机内预览有明显明暗或色彩差异，请复核白平衡和曝光后再交付。','Brightness or color differs from the camera preview. Review white balance and exposure before delivery.')+'</p>':''}
  <div class="recovery-grid">
    ${shot(t('原片预览', 'Original Preview'), photo, origRows)}
    ${shot(t('候选 DNG', 'Candidate DNG'), candidate.url, candRows)}
  </div>
  <div class="recovery-actions">
    ${btn('acceptDng', t('确认同帧，恢复仍有效任务', 'Confirm Frame and Resume'), 'primary')}
    ${btn('rejectDng', t('放弃', 'Discard'))}
  </div>
</section>`;
}

export function subjectRecoveryKey(projectId, job) {
  if (!job || typeof job !== 'object' || typeof job.id !== 'string' || !job.id) return '';
  return `${projectId || ''}:${job.id}:${Number.isFinite(job.attempt) ? job.attempt : 0}:${Number.isFinite(job.started) ? job.started : 0}`;
}

export function isProtectableBase(frame, base) {
  if (!frame || typeof frame !== 'object') return false;
  if (typeof base !== 'string' || base === 'original' || !SUBJECT_RECOVERY_ENGINES.has(base)) return false;
  const versions = frame.versions;
  return Boolean(versions && typeof versions === 'object' && Object.hasOwn(versions, 'original') && versions.original && Object.hasOwn(versions, base) && versions[base]);
}

function isMoreRecentJob(candidate, candIdx, current, currIdx) {
  if (!current) return true;
  const aTime = Number.isFinite(candidate.started) ? candidate.started : null;
  const bTime = Number.isFinite(current.started) ? current.started : null;
  if (aTime !== null && bTime !== null && aTime !== bTime) return aTime > bTime;
  return candIdx > currIdx;
}

export function findSubjectRecovery({ projectId = '', frame, base, jobs, superseded = null } = {}) {
  if (!isProtectableBase(frame, base) || !Array.isArray(jobs)) return null;
  let latest = null;
  let latestIdx = -1;
  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i];
    if (!j || typeof j !== 'object') continue;
    if (j.type !== 'version' || j.frame !== frame.id || j.protection?.base !== base) continue;
    if (j.status === 'cancelled') continue;
    if (j.status === 'queued' || j.status === 'running' || j.status === 'blocked') return null;
    if (isMoreRecentJob(j, i, latest, latestIdx)) {
      latest = j;
      latestIdx = i;
    }
  }
  if (!latest || typeof latest.id !== 'string' || !latest.id) return null;
  if (latest.protection?.mode !== 'subject' || latest.status !== 'failed' || latest.code !== SUBJECT_UNCERTAIN_CODE) return null;
  if (typeof latest.engine === 'string' && Object.hasOwn(frame.versions, latest.engine)) return null;
  const token = subjectRecoveryKey(projectId, latest);
  if (superseded?.has?.(token)) return null;
  return { job: latest, jobId: latest.id, frameId: frame.id, base, token };
}

export function renderSubjectRecovery(recovery, { t, esc, busy = false } = {}) {
  if (!recovery) return '';
  const disabled = busy ? ' disabled' : '';
  const attrs = `data-job="${esc(recovery.jobId)}" data-frame="${recovery.frameId}" data-base="${esc(recovery.base)}"`;
  return `<section class="subject-recovery" aria-labelledby="subject-recovery-title" data-subject-recovery="${esc(recovery.jobId)}" data-frame="${recovery.frameId}" data-base="${esc(recovery.base)}">`
    + `<div class="subject-recovery-head">`
    + `<h2 id="subject-recovery-title" class="subject-recovery-title">${esc(t('subjectRecoveryTitle'))}</h2>`
    + `<span class="src-badge src-warn">${esc(t('subjectRecoveryBadge'))}</span>`
    + `</div>`
    + `<p class="subject-recovery-body">${esc(t('subjectRecoveryBody'))}</p>`
    + `<div class="subject-recovery-actions">`
    + `<button type="button" data-do="subjectRecoveryManual" ${attrs}${disabled}>${esc(t('subjectRecoveryManual'))}</button>`
    + `<button type="button" data-do="subjectRecoveryFullFrame" ${attrs}${disabled}>${esc(t('subjectRecoveryFullFrame'))}</button>`
    + `</div>`
    + `</section>`;
}

export function resolveSubjectRecoveryAction({
  kind, projectId = '', frame, base, jobs, genre = 'general',
  expectedJobId, expectedFrameId, expectedBase, superseded = null,
} = {}) {
  if (kind !== 'manual' && kind !== 'full-frame') return null;
  if (!frame || Number(expectedFrameId) !== frame.id) return null;
  if (typeof expectedBase !== 'string' || expectedBase !== base) return null;
  if (typeof expectedJobId !== 'string' || !expectedJobId) return null;
  const active = findSubjectRecovery({ projectId, frame, base, jobs, superseded });
  if (!active || active.jobId !== expectedJobId) return null;
  if (kind === 'manual') {
    return { kind: 'manual', jobId: active.jobId, token: active.token, frameId: frame.id, base };
  }
  const safeGenre = typeof genre === 'string' && Object.hasOwn(genres, genre) ? genre : 'general';
  return {
    kind: 'full-frame',
    jobId: active.jobId,
    token: active.token,
    frameId: frame.id,
    base,
    actionOp: 'protect',
    payload: {
      frame: frame.id,
      base,
      mode: 'frame',
      adaptive: { genre: safeGenre, level: 'light' },
      strength: 0,
    },
  };
}
