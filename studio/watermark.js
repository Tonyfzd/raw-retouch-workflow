import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, unlinkSync, lstatSync } from 'node:fs';
import { extname, join, parse } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BYTES = 4 * 1024 * 1024;
const UNSAFE_SVG = /<!(?:doctype|entity)\b|<script\b|<foreignObject\b|javascript:|on[a-z]+\s*=|(?:xlink:)?href\s*=\s*["']\s*(?:https?:|file:|ftp:|\/\/)/i;
const cleanName = (raw) =>
  String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);

const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex');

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

export class WatermarkStore {
  constructor(root) {
    this.root = root;
    this.dir = join(root, 'watermarks');
    mkdirSync(this.dir, { recursive: true });
    this.path = join(this.dir, 'watermarks.json');
    this.backupPath = join(this.dir, 'watermarks.json.bak');
    this.data = loadJsonWithBackup(this.path, this.backupPath, { schema: 1, items: [] });
    if (!Array.isArray(this.data.items)) this.data.items = [];
  }

  saveFile() {
    if (existsSync(this.path)) copyFileSync(this.path, this.backupPath);
    const temp = this.path + '.tmp';
    writeFileSync(temp, JSON.stringify(this.data, null, 2), { flush: true });
    renameSync(temp, this.path);
  }

  list() {
    return this.data.items
      .filter((it) => {
        try {
          return UUID_RE.test(it.id) && lstatSync(join(this.dir, it.id + it.ext)).isFile();
        } catch {
          return false;
        }
      })
      .map(({ id, name, ext, width, height, sha256, created }) => ({ id, name, ext, width, height, sha256, created }))
      .sort((a, b) => (b.created || 0) - (a.created || 0));
  }

  get(id) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw Error('无效水印标识');
    const found = this.data.items.find((it) => it.id === id);
    if (!found) throw Error('未找到该水印文件');
    const file = join(this.dir, found.id + found.ext);
    if (!lstatSync(file).isFile()) throw Error('水印文件已丢失');
    const currentHash = sha256Buf(readFileSync(file));
    if (currentHash !== found.sha256) throw Error('水印文件校验不一致');
    return { ...found, file };
  }

  async save(filename, buffer) {
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_BYTES) {
      throw Error('水印文件须为 4 MiB 以内的 PNG 或 SVG');
    }
    const ext = extname(String(filename || '')).toLowerCase();
    if (ext !== '.png' && ext !== '.svg') throw Error('仅支持透明 PNG 或矢量 SVG 水印');
    if (ext === '.svg') {
      const text = buffer.toString('utf8');
      if (!/<svg\b/i.test(text) || UNSAFE_SVG.test(text)) {
        throw Error('SVG 水印包含不支持的外部引用或脚本');
      }
    }
    const meta = await sharp(buffer, { failOn: 'error', density: 150 }).metadata();
    if (meta.format !== ext.slice(1)) throw Error('水印格式与扩展名不匹配 / Watermark format mismatch');
    if (!meta.width || !meta.height || meta.width > 16000 || meta.height > 16000) {
      throw Error('无法读取水印尺寸');
    }
    const sha256 = sha256Buf(buffer);
    const name = cleanName(parse(String(filename || '')).name) || 'Watermark';
    const existing = this.data.items.find((it) => it.sha256 === sha256 && it.ext === ext);
    if (existing && existsSync(join(this.dir, existing.id + existing.ext))) {
      existing.name = name;
      this.saveFile();
      return { id: existing.id, name: existing.name, ext: existing.ext, width: existing.width, height: existing.height, sha256, created: existing.created };
    }
    if (this.data.items.length >= 40) throw Error('最多保存 40 个水印，请先清理');
    const id = randomUUID();
    const target = join(this.dir, id + ext);
    writeFileSync(target, buffer, { flag: 'wx' });
    const entry = { id, name, ext, width: meta.width, height: meta.height, sha256, created: Date.now() };
    this.data.items.push(entry);
    this.saveFile();
    return entry;
  }

  remove(id) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw Error('无效水印标识');
    const idx = this.data.items.findIndex((it) => it.id === id);
    if (idx < 0) throw Error('未找到该水印文件');
    const [removed] = this.data.items.splice(idx, 1);
    const file = join(this.dir, removed.id + removed.ext);
    try { unlinkSync(file); } catch {}
    this.saveFile();
    return removed;
  }
}
