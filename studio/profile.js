import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { settings } from './ui/color.js';
import { GENRES, DENOISERS, normalizeQa, exportRecipe, parseRecipe, fromXmp } from './ui/xmp.js';

const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '');

function loadJsonWithBackup(filePath, backupPath, fallback) {
  const tryRead = (p) => {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Invalid store root object');
    }
    return parsed;
  };
  if (existsSync(filePath)) {
    try {
      return tryRead(filePath);
    } catch (err) {
      if (err instanceof SyntaxError && existsSync(backupPath)) {
        try {
          const recovered = tryRead(backupPath);
          const temp = filePath + '.tmp';
          writeFileSync(temp, JSON.stringify(recovered, null, 2), { flush: true });
          renameSync(temp, filePath);
          return recovered;
        } catch { /* both corrupt */ }
      }
      throw err;
    }
  }
  if (existsSync(backupPath)) {
    try {
      return tryRead(backupPath);
    } catch { /* fall through */ }
  }
  return fallback;
}

export class ProfileStore {
  constructor(root) {
    this.root = root;
    mkdirSync(root, { recursive: true });
    this.path = join(root, 'profiles.json');
    this.backupPath = join(root, 'profiles.json.bak');
    this.data = loadJsonWithBackup(this.path, this.backupPath, { schema: 1, profiles: [] });
    if (!Array.isArray(this.data.profiles)) this.data.profiles = [];
  }

  saveFile() {
    if (existsSync(this.path)) copyFileSync(this.path, this.backupPath);
    const temp = this.path + '.tmp';
    writeFileSync(temp, JSON.stringify(this.data, null, 2), { flush: true });
    renameSync(temp, this.path);
  }

  list() {
    return [...this.data.profiles].sort((a, b) => (b.updated || 0) - (a.updated || 0));
  }

  get(id) {
    const found = this.data.profiles.find(p => p.id === id);
    if (!found) throw Error('未找到审美档案');
    return found;
  }

  save(input) {
    const name = clean(input?.name, 60);
    if (!name) throw Error('请输入审美档案名称');
    const params = settings(input.params);
    if (!Object.values(params).some(Boolean)) throw Error('请先调整参数再保存档案');
    const genre = GENRES.includes(input.genre) ? input.genre : 'general';
    const denoiser = DENOISERS.includes(input.denoiser) ? input.denoiser : 'original';
    const notes = clean(input.notes || input.cameraNotes || '', 240);
    const qa = normalizeQa(input.qa);
    const existing = input.id
      ? this.data.profiles.find(p => p.id === input.id)
      : this.data.profiles.find(p => p.name.toLowerCase() === name.toLowerCase());
    const source = input.source && typeof input.source === 'object' &&
      input.source.type === 'lightroom-xmp' && typeof input.source.sha256 === 'string' &&
      /^[0-9a-f]{64}$/i.test(input.source.sha256)
      ? { type: 'lightroom-xmp', sha256: input.source.sha256.toLowerCase() }
      : undefined;
    const entry = {
      id: existing ? existing.id : randomUUID(),
      name,
      genre,
      denoiser,
      ...(notes && { notes }),
      ...(qa && { qa }),
      ...(source && { source }),
      params,
      updated: Date.now()
    };
    if (!existing && this.data.profiles.length >= 100) throw Error('最多保存 100 个档案，请先清理不再使用的档案');
    if (existing) this.data.profiles = this.data.profiles.filter(p => p.id !== existing.id);
    this.data.profiles.unshift(entry);
    this.saveFile();
    return entry;
  }

  remove(id) {
    const before = this.data.profiles.length;
    this.data.profiles = this.data.profiles.filter(p => p.id !== id);
    if (this.data.profiles.length === before) throw Error('未找到审美档案');
    this.saveFile();
  }

  exportBundle(id, meta = {}) {
    const p = this.get(id);
    return exportRecipe({
      name: p.name,
      genre: p.genre,
      denoiser: p.denoiser,
      cameraNotes: p.notes,
      qa: p.qa,
      params: p.params,
      ...meta
    });
  }

  importBundle(raw) {
    const parsed = parseRecipe(raw);
    return this.save({
      name: parsed.name || 'Imported Look',
      genre: parsed.genre,
      denoiser: parsed.denoiser,
      notes: parsed.cameraNotes,
      qa: parsed.qa,
      params: parsed.params
    });
  }

  importXmpBatch(items, { genre = 'general' } = {}) {
    if (!Array.isArray(items) || !items.length) throw Error('请选择至少一个 Lightroom .xmp 预设文件');
    if (items.length > 50) throw Error('单次最多批量导入 50 个 .xmp 预设');
    const safeGenre = GENRES.includes(genre) ? genre : 'general';
    const imported = [];
    const updated = [];
    const skipped = [];
    const failed = [];
    let dirty = false;

    for (const item of items) {
      const rawName = clean(item?.filename || 'preset.xmp', 120) || 'preset.xmp';
      try {
        const content = item?.content;
        if (typeof content !== 'string' || !content.trim() || content.length > 262144) {
          throw Error('XMP 文件无效或过大');
        }
        const parsed = fromXmp(content);
        const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
        const name = clean(parsed.name || parse(rawName).name || 'Lightroom Preset', 60) || 'Lightroom Preset';
        const params = settings(parsed.params);
        if (!Object.values(params).some(Boolean)) throw Error('未包含有效的调色参数');
        const existing = this.data.profiles.find(p => p.name.toLowerCase() === name.toLowerCase());
        if (existing && existing.source?.sha256 === sha256) {
          skipped.push({ filename: rawName, name, reason: 'duplicate' });
          continue;
        }
        if (!existing && this.data.profiles.length >= 100) {
          throw Error('已达到 100 个审美档案上限');
        }
        const entry = {
          id: existing ? existing.id : randomUUID(),
          name,
          genre: safeGenre,
          denoiser: existing?.denoiser || 'original',
          ...(existing?.notes && { notes: existing.notes }),
          ...(existing?.qa && { qa: existing.qa }),
          source: { type: 'lightroom-xmp', sha256 },
          params,
          updated: Date.now()
        };
        if (existing) {
          this.data.profiles = this.data.profiles.filter(p => p.id !== existing.id);
          updated.push(entry);
        } else {
          imported.push(entry);
        }
        this.data.profiles.unshift(entry);
        dirty = true;
      } catch (err) {
        failed.push({ filename: rawName, error: err?.message || 'XMP 解析失败' });
      }
    }
    if (dirty) this.saveFile();
    return {
      importedCount: imported.length,
      updatedCount: updated.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      imported: imported.map(p => ({ id: p.id, name: p.name, sha256: p.source.sha256 })),
      updated: updated.map(p => ({ id: p.id, name: p.name, sha256: p.source.sha256 })),
      skipped,
      failed
    };
  }
}
