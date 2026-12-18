import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { settings } from './ui/color.js';
import { GENRES, DENOISERS, normalizeQa, exportRecipe, parseRecipe } from './ui/xmp.js';

const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '');

export class ProfileStore {
  constructor(root) {
    this.root = root;
    mkdirSync(root, { recursive: true });
    this.path = join(root, 'profiles.json');
    this.backupPath = join(root, 'profiles.json.bak');
    this.data = existsSync(this.path)
      ? JSON.parse(readFileSync(this.path, 'utf8'))
      : { schema: 1, profiles: [] };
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
    const entry = {
      id: existing ? existing.id : randomUUID(),
      name,
      genre,
      denoiser,
      ...(notes && { notes }),
      ...(qa && { qa }),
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
}
