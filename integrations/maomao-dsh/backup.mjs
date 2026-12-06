// 备份与迁移：把猫猫保存的数据打成一个 zip，再在另一个 DSH 里还原。
//
// 压缩包内容：
//   manifest.json          格式版本、插件版本、导出的目录、DSH 中 maomao-dsh-* 条目的设置，
//                          以及（仅在导出时勾选）Bot 与服务凭据。
//   data/<目录名>/...      ~/.dsh/integrations 下猫猫的数据目录。SQLite 用 VACUUM INTO 取一致快照。
//
// 运行中的连接器一直开着自己的数据库，所以导入只把数据放进 maomao-import-pending，
// 每个插件在下一次启动、打开数据库之前把属于自己的目录换进去（applyPendingImport），
// 被替换的旧数据移到 maomao-before-import-<时间>，不会直接删除。
import { randomUUID } from 'node:crypto';
import {
  closeSync, cpSync, existsSync, openSync, readSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { qqStorageHome } from './qq-connector/state.mjs';

export const BACKUP_FORMAT = 'maomao-backup';
export const BACKUP_VERSION = 1;
export const PENDING = 'maomao-import-pending';
const pluginVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

// 猫猫自己的数据目录。日志、聊天工作区（DSH 会话归 DSH 管）不随备份走。
export const DIRECTORIES = ['maomao-learning', 'maomao-personas', 'maomao-desktop-memory', 'maomao-private-ordinary', 'maomao-qq'];
// 和这台机器、这次登录绑定的状态：QQ 网关续连会话、微信同步游标。换机器后无效，留着反而会出错。
const SKIP = { 'maomao-qq': ['gateway'], 'maomao-private-ordinary': ['weixin'] };
const CONFIG_ENTRIES = ['maomao-dsh-models', 'maomao-dsh-panel', 'maomao-dsh-private', 'maomao-dsh-qq'];
// 猫猫读的 Key：插件专用的 MAOMAO_*，以及 DSH 里通用的服务 Key（模型、识图、生图、向量检索都会用到）。
const MEDIA_CREDENTIALS = ['MAOMAO_GOOGLE_API_KEY', 'MAOMAO_OPENAI_API_KEY', 'MAOMAO_OPENROUTER_API_KEY'];
const SHARED_CREDENTIALS = ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY'];
const credentialName = /^[A-Z][A-Z0-9_]{1,127}$/;
// DSH 的模型服务条目。只带猫猫用到的服务商：它们写明 Key 存在哪个名字下（apiKeyEnv）。
const LLM_ENTRY = 'llm-pi-ai';
const LLM_PROVIDERS = ['google', 'openai', 'openrouter'];
const privatePlatforms = ['feishu', 'telegram', 'weixin'];
const MAX_ARCHIVE = 2 * 1024 ** 3;
const MAX_ENTRIES = 200_000;
export const CHUNK = 1024 * 1024;

export const dshHome = () => process.env.DSH_HOME ?? join(process.env.HOME ?? '', '.dsh');

// ---------- zip（无 zip64，单文件和总大小都限制在 2 GiB 以内） ----------

export function writeZip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  const date = new Date();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  for (const { name, data } of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const deflated = deflateRawSync(data);
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8); local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8); header.writeUInt16LE(stored ? 0 : 8, 10); header.writeUInt16LE(dosTime, 12);
    header.writeUInt16LE(dosDate, 14); header.writeUInt32LE(crc, 16); header.writeUInt32LE(body.length, 20);
    header.writeUInt32LE(data.length, 24); header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, body);
    central.push(header, nameBytes);
    offset += 30 + nameBytes.length + body.length;
    if (offset > MAX_ARCHIVE) throw Object.assign(new Error('archive too large'), { code: 'too_large' });
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  if (files.length > 0xffff) throw Object.assign(new Error('too many files'), { code: 'too_large' });
  return Buffer.concat([...parts, directory, end]);
}

const invalid = (message) => Object.assign(new Error(message), { code: 'invalid_archive' });

export function readZip(buffer, { maxTotal = MAX_ARCHIVE * 2 } = {}) {
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 0xffff); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw invalid('not a zip archive');
  const count = buffer.readUInt16LE(end + 10);
  const size = buffer.readUInt32LE(end + 12);
  let cursor = buffer.readUInt32LE(end + 16);
  if (count > MAX_ENTRIES || cursor + size > end) throw invalid('bad central directory');
  const files = new Map();
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    if (cursor + 46 > end || buffer.readUInt32LE(cursor) !== 0x02014b50) throw invalid('bad central header');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const length = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extra = buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
    const local = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extra;
    if (flags & 1) throw invalid('encrypted entries are not supported');
    if (name.endsWith('/')) continue;
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) throw invalid('bad local header');
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (start + compressed > buffer.length) throw invalid('truncated entry');
    total += length;
    if (total > maxTotal) throw invalid('archive expands too much');
    const raw = buffer.subarray(start, start + compressed);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = inflateRawSync(raw, { maxOutputLength: Math.max(1, length) }); } catch { throw invalid('corrupt entry'); }
    } else throw invalid('unsupported compression');
    if (data.length !== length || crc32(data) !== crc) throw invalid('checksum mismatch');
    if (files.has(name)) throw invalid('duplicate entry');
    files.set(name, data);
  }
  return files;
}

// ---------- 导出 ----------

const isSqlite = (path) => {
  let fd;
  try {
    const header = Buffer.alloc(16);
    fd = openSync(path, 'r');
    return readSync(fd, header, 0, 16, 0) === 16 && header.toString('latin1') === 'SQLite format 3\0';
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
};

// 运行中的数据库可能还有未合并的 WAL，直接复制文件会丢数据；VACUUM INTO 得到一个完整的单文件快照。
function snapshotSqlite(path, scratch) {
  const target = join(scratch, `${randomUUID()}.sqlite3`);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare('VACUUM INTO ?').run(target);
  } finally { db.close(); }
  const data = readFileSync(target);
  rmSync(target, { force: true });
  return data;
}

function collect(name, root, scratch, files) {
  if (!existsSync(root)) return false;
  const skip = new Set(SKIP[name] ?? []);
  const walk = (dir, depth) => {
    if (depth > 12) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (depth === 0 && skip.has(entry.name)) continue;
      if (entry.name === '__pycache__' || entry.name === '.DS_Store') continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { walk(path, depth + 1); continue; }
      if (!entry.isFile() || /-(wal|shm|journal)$/.test(entry.name) || /\.(lock|tmp|sock)$/.test(entry.name)) continue;
      const rel = relative(root, path).split(sep).join('/');
      files.push({ name: `data/${name}/${rel}`, data: isSqlite(path) ? snapshotSqlite(path, scratch) : readFileSync(path) });
    }
  };
  walk(root, 0);
  return true;
}

function profileDir(ctx) {
  const document = ctx.get?.('configEditor')?.documentPath;
  return document ? dirname(document) : process.env.DSH_PROFILE_DIR;
}

// 每个数据目录在这台 DSH 上的实际位置。QQ 在非桌面配置档下放在配置档目录里。
export function directoryRoots(ctx, home = dshHome()) {
  return Object.fromEntries(DIRECTORIES.map((name) => [name,
    join(name === 'maomao-qq' ? qqStorageHome(home, profileDir(ctx)) : home, 'integrations', name)]));
}

const plainObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

// 只留服务商的连接设置，不带写在配置里的明文 Key（Key 走凭据，由「同时导出凭据」决定）。
function llmProviders(config) {
  const providers = Object.fromEntries(LLM_PROVIDERS.flatMap((name) => {
    const provider = config?.providers?.[name];
    if (!plainObject(provider)) return [];
    const { apiKey, ...rest } = structuredClone(provider);
    return [[name, rest]];
  }));
  return Object.keys(providers).length ? { providers } : null;
}

function configEntries(ctx) {
  const editor = ctx.get?.('configEditor');
  const find = (id) => editor?.entries?.().find((row) => row.options.id === id);
  const config = Object.fromEntries(CONFIG_ENTRIES.flatMap((id) => {
    const entry = find(id);
    return entry ? [[id, structuredClone(entry.options.config ?? {})]] : [];
  }));
  const llm = llmProviders(find(LLM_ENTRY)?.options.config);
  if (llm) config[LLM_ENTRY] = llm;
  return config;
}

const providerRefs = (config) => Object.values(config[LLM_ENTRY]?.providers ?? {})
  .map((provider) => provider?.apiKeyEnv).filter((ref) => typeof ref === 'string');

function credentialRefs(config) {
  const refs = new Set([...MEDIA_CREDENTIALS, ...SHARED_CREDENTIALS, ...providerRefs(config)]);
  for (const platform of privatePlatforms) {
    const ref = config['maomao-dsh-private']?.[platform]?.credentialRef;
    if (typeof ref === 'string') refs.add(ref);
  }
  if (typeof config['maomao-dsh-qq']?.credentialRef === 'string') refs.add(config['maomao-dsh-qq'].credentialRef);
  return [...refs].filter((ref) => credentialName.test(ref));
}

export async function createBackup(ctx, { credentials = false, home = dshHome(), now = Date.now() } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'maomao-backup-'));
  try {
    const files = [];
    const directories = [];
    for (const [name, root] of Object.entries(directoryRoots(ctx, home))) {
      if (collect(name, root, scratch, files)) directories.push(name);
    }
    const config = configEntries(ctx);
    const manifest = { format: BACKUP_FORMAT, version: BACKUP_VERSION, plugin: pluginVersion, createdAt: now,
      directories, files: files.length, config };
    if (credentials) {
      const vault = ctx.get?.('credentials');
      const saved = {};
      for (const ref of credentialRefs(config)) {
        const value = (await Promise.resolve(vault?.resolve?.(ref)).catch(() => null))?.value;
        if (typeof value === 'string' && value) saved[ref] = value;
      }
      if (Object.keys(saved).length) manifest.credentials = saved;
    }
    const archive = writeZip([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) }, ...files]);
    const stamp = new Date(now).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    return { archive, filename: `maomao-backup-${stamp}.zip`, directories, files: files.length,
      credentials: Object.keys(manifest.credentials ?? {}).length };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// ---------- 导入 ----------

const safeSegment = (segment) => segment && segment !== '.' && segment !== '..' && !/[\0\\:]/.test(segment);

export function inspectBackup(buffer) {
  const files = readZip(buffer);
  const raw = files.get('manifest.json');
  if (!raw) throw invalid('missing manifest');
  let manifest;
  try { manifest = JSON.parse(raw.toString('utf8')); } catch { throw invalid('bad manifest'); }
  if (manifest?.format !== BACKUP_FORMAT) throw invalid('not a maomao backup');
  if (!Number.isInteger(manifest.version) || manifest.version > BACKUP_VERSION) {
    throw Object.assign(new Error('newer backup format'), { code: 'newer_version' });
  }
  const directories = Array.isArray(manifest.directories) ? manifest.directories.filter((name) => DIRECTORIES.includes(name)) : [];
  const data = [];
  for (const [name, content] of files) {
    if (name === 'manifest.json') continue;
    const parts = name.split('/');
    if (parts[0] !== 'data' || !directories.includes(parts[1]) || parts.length < 3 || !parts.slice(1).every(safeSegment)) {
      throw invalid(`unexpected entry ${name.slice(0, 200)}`);
    }
    data.push({ directory: parts[1], path: parts.slice(2), content });
  }
  const config = Object.fromEntries(Object.entries(manifest.config ?? {})
    .filter(([id, value]) => CONFIG_ENTRIES.includes(id) && plainObject(value)));
  const llm = llmProviders(manifest.config?.[LLM_ENTRY]);
  if (llm) config[LLM_ENTRY] = llm;
  // 只还原猫猫会读的 Key 名，备份里夹带的其他名字一律忽略。
  const allowed = new Set([...SHARED_CREDENTIALS, ...providerRefs(config)]);
  const credentials = Object.fromEntries(Object.entries(manifest.credentials ?? {})
    .filter(([ref, value]) => credentialName.test(ref) && (ref.startsWith('MAOMAO_') || allowed.has(ref))
      && typeof value === 'string' && value.length <= 4096));
  return {
    summary: { plugin: typeof manifest.plugin === 'string' ? manifest.plugin.slice(0, 40) : '',
      createdAt: Number.isFinite(manifest.createdAt) ? manifest.createdAt : null,
      directories, files: data.length, settings: Object.keys(config), credentials: Object.keys(credentials).length },
    data, config, credentials, directories,
  };
}

// 没有一起还原凭据时，渠道先断开：Bot 密钥不在这台 DSH 上，连不上，等重新连接。
// 还原了凭据就保持原来的启用状态，直接上线（面板会提醒先关掉旧的 DSH）。
export function importedConfig(id, value, { keepChannels = false } = {}) {
  const next = structuredClone(value);
  if (keepChannels) return next;
  if (id === 'maomao-dsh-private') {
    for (const platform of privatePlatforms) if (next[platform]) next[platform] = { ...next[platform], enabled: false };
  }
  if (id === 'maomao-dsh-qq') next.enabled = false;
  return next;
}

export function stageImport(backup, { home = dshHome(), now = Date.now() } = {}) {
  const integrations = join(home, 'integrations');
  mkdirSync(integrations, { recursive: true, mode: 0o700 });
  const staging = join(integrations, `${PENDING}.tmp-${randomUUID()}`);
  try {
    mkdirSync(staging, { mode: 0o700 });
    for (const name of backup.directories) mkdirSync(join(staging, name), { mode: 0o700 });
    for (const { directory, path, content } of backup.data) {
      const target = resolve(staging, directory, ...path);
      if (!target.startsWith(join(staging, directory) + sep)) throw invalid('unsafe path');
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, content, { mode: 0o600 });
    }
    writeFileSync(join(staging, 'batch.json'), JSON.stringify({ id: new Date(now).toISOString().replace(/[-:.]/g, '').slice(0, 15) }));
    const pending = join(integrations, PENDING);
    rmSync(pending, { recursive: true, force: true });
    renameSync(staging, pending);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

const move = (from, to) => {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  try { renameSync(from, to); } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
};

// 在打开数据库之前调用：把待导入的目录换到 target，原来的移到 maomao-before-import-<批次>/。
export function applyPendingImport(name, target, { home = dshHome(), log } = {}) {
  const pending = join(home, 'integrations', PENDING);
  const source = join(pending, name);
  try {
    if (!existsSync(source) || !lstatSync(source).isDirectory()) return false;
    let batch = 'unknown';
    try { batch = JSON.parse(readFileSync(join(pending, 'batch.json'), 'utf8')).id.replace(/[^0-9A-Za-z]/g, '') || batch; } catch {}
    if (existsSync(target)) move(target, join(home, 'integrations', `maomao-before-import-${batch}`, name));
    move(source, target);
    if (!readdirSync(pending).some((entry) => entry !== 'batch.json')) rmSync(pending, { recursive: true, force: true });
    log?.('info', 'plugin', '已还原导入的猫猫数据', { directory: name });
    return true;
  } catch (error) {
    log?.('error', 'plugin', '还原导入的猫猫数据失败', { directory: name, error: error?.message ?? String(error) });
    return false;
  }
}

export function pendingImport(home = dshHome()) {
  const pending = join(home, 'integrations', PENDING);
  try { return readdirSync(pending).filter((entry) => DIRECTORIES.includes(entry)); } catch { return []; }
}

export async function applyBackup(ctx, backup, { credentials = false, home = dshHome() } = {}) {
  stageImport(backup, { home });
  const restored = [];
  if (credentials && Object.keys(backup.credentials).length) {
    const vault = ctx.get?.('credentials');
    if (!vault?.set) throw Object.assign(new Error('credential store unavailable'), { code: 'credentials_unavailable' });
    for (const [ref, value] of Object.entries(backup.credentials)) { await vault.set(ref, value); restored.push(ref); }
  }
  const editor = ctx.get?.('configEditor');
  const settings = [];
  const missing = [];
  const keepChannels = restored.length > 0;
  // 先写模型服务（Key 的去处），面板自己的条目放到最后：改它会让面板重新加载。
  const order = [LLM_ENTRY, ...CONFIG_ENTRIES.filter((id) => id !== 'maomao-dsh-panel'), 'maomao-dsh-panel'];
  for (const id of order) {
    if (!Object.hasOwn(backup.config, id)) continue;
    const entry = editor?.entries?.().find((row) => row.options.id === id);
    if (!entry) { missing.push(id); continue; }
    await editor.edit(entry, (current) => id === LLM_ENTRY
      ? { ...current, providers: { ...current?.providers, ...backup.config[id].providers } }
      : importedConfig(id, backup.config[id], { keepChannels }));
    settings.push(id);
  }
  return { directories: backup.directories, settings, missing, credentials: restored.length, channels: keepChannels ? 'kept' : 'disconnected' };
}

// ---------- 面板接口 ----------

export class BackupJobs {
  #ctx;
  #home;
  #downloads = new Map();
  #uploads = new Map();

  constructor(ctx, { home = dshHome() } = {}) { this.#ctx = ctx; this.#home = home; }

  #expire() {
    const now = Date.now();
    for (const map of [this.#downloads, this.#uploads]) {
      for (const [id, job] of map) if (job.expires < now) map.delete(id);
    }
  }

  close() { this.#downloads.clear(); this.#uploads.clear(); }

  async request(request) {
    this.#expire();
    const { action, id } = request ?? {};
    const known = (map) => typeof id === 'string' && map.get(id);
    if (action === 'status') return { status: 'ok', pending: pendingImport(this.#home) };
    if (action === 'export') {
      try {
        const result = await createBackup(this.#ctx, { credentials: request.credentials === true, home: this.#home });
        const job = { id: randomUUID(), archive: result.archive, expires: Date.now() + 10 * 60_000 };
        this.#downloads.clear();
        this.#downloads.set(job.id, job);
        return { status: 'ready', id: job.id, filename: result.filename, size: result.archive.length,
          chunks: Math.ceil(result.archive.length / CHUNK), directories: result.directories, files: result.files,
          credentials: result.credentials };
      } catch (error) {
        return { status: error?.code === 'too_large' ? 'too_large' : 'failed' };
      }
    }
    if (action === 'download') {
      const job = known(this.#downloads);
      if (!job || !Number.isSafeInteger(request.index) || request.index < 0 || request.index * CHUNK >= job.archive.length) return { status: 'expired' };
      const data = job.archive.subarray(request.index * CHUNK, (request.index + 1) * CHUNK).toString('base64');
      if ((request.index + 1) * CHUNK >= job.archive.length) this.#downloads.delete(id);
      return { status: 'ok', data };
    }
    if (action === 'upload_start') {
      if (!Number.isSafeInteger(request.size) || request.size < 22 || request.size > MAX_ARCHIVE) return { status: 'too_large' };
      const job = { id: randomUUID(), size: request.size, parts: [], received: 0, backup: null, expires: Date.now() + 30 * 60_000 };
      this.#uploads.clear();
      this.#uploads.set(job.id, job);
      return { status: 'ok', id: job.id, chunk: CHUNK };
    }
    if (action === 'upload_chunk') {
      const job = known(this.#uploads);
      if (!job || job.backup || request.index !== job.parts.length || typeof request.data !== 'string') return { status: 'expired' };
      const part = Buffer.from(request.data, 'base64');
      if (!part.length || part.length > CHUNK || job.received + part.length > job.size) return { status: 'invalid' };
      job.parts.push(part); job.received += part.length;
      return { status: 'ok', received: job.received };
    }
    if (action === 'upload_finish') {
      const job = known(this.#uploads);
      if (!job || job.received !== job.size) return { status: 'expired' };
      try {
        job.backup = inspectBackup(Buffer.concat(job.parts));
        job.parts = [];
        return { status: 'ok', summary: job.backup.summary };
      } catch (error) {
        this.#uploads.delete(id);
        return { status: error?.code === 'newer_version' ? 'newer_version' : 'invalid_archive' };
      }
    }
    if (action === 'import') {
      const job = known(this.#uploads);
      if (!job?.backup) return { status: 'expired' };
      if (request.confirm !== true) return { status: 'invalid' };
      this.#uploads.delete(id);
      try {
        const result = await applyBackup(this.#ctx, job.backup, { credentials: request.credentials === true, home: this.#home });
        return { status: 'restart_required', ...result };
      } catch (error) {
        return { status: error?.code === 'credentials_unavailable' ? 'credentials_unavailable' : 'failed' };
      }
    }
    if (action === 'cancel') {
      if (typeof id === 'string') { this.#uploads.delete(id); this.#downloads.delete(id); }
      return { status: 'ok' };
    }
    return { status: 'invalid' };
  }
}
