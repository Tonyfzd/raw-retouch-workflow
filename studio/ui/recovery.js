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
