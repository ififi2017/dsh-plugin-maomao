import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  BackupJobs, PENDING, applyBackup, applyPendingImport, createBackup, directoryRoots, inspectBackup, pendingImport, readZip, writeZip,
} from '../integrations/maomao-dsh/backup.mjs';

function fakeCtx(configs, secrets = {}) {
  const entries = Object.entries(configs).map(([id, config]) => ({ options: { id, config } }));
  const vault = new Map(Object.entries(secrets));
  return {
    vault,
    get(name) {
      if (name === 'configEditor') {
        return { entries: () => entries, async edit(entry, change) { entry.options.config = change(entry.options.config); } };
      }
      if (name === 'credentials') {
        return { async resolve(ref) { return vault.has(ref) ? { value: vault.get(ref) } : null; },
          async set(ref, value) { vault.set(ref, value); } };
      }
      return undefined;
    },
  };
}

function home(t) {
  const directory = mkdtempSync(join(tmpdir(), 'maomao-backup-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('zip round trip keeps names and bytes, and rejects tampering', () => {
  const files = [{ name: 'manifest.json', data: Buffer.from('{"a":1}') }, { name: 'data/x/图.png', data: Buffer.alloc(5000, 7) }];
  const zip = writeZip(files);
  const read = readZip(zip);
  assert.deepEqual([...read.keys()], ['manifest.json', 'data/x/图.png']);
  assert.deepEqual(read.get('data/x/图.png'), files[1].data);
  const broken = Buffer.from(zip); broken[30 + 'manifest.json'.length + 2] ^= 0xff;
  assert.throws(() => readZip(broken), { code: 'invalid_archive' });
  assert.throws(() => readZip(Buffer.from('not a zip at all, definitely not')), { code: 'invalid_archive' });
});

test('a backup carries every store and setting to a new DSH, which swaps them in on start', async (t) => {
  const source = home(t);
  const roots = directoryRoots({ get: () => undefined }, source);
  mkdirSync(join(roots['maomao-learning']), { recursive: true });
  // A WAL database with rows not yet checkpointed must still be complete in the backup.
  const db = new DatabaseSync(join(roots['maomao-learning'], 'catalog.sqlite3'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(v TEXT); INSERT INTO t VALUES (\'喵\');');
  mkdirSync(join(roots['maomao-qq'], 'gateway'), { recursive: true });
  writeFileSync(join(roots['maomao-qq'], 'state.json'), '{"bindings":1}');
  writeFileSync(join(roots['maomao-qq'], 'gateway', 'session.json'), '{}');
  mkdirSync(join(roots['maomao-private-ordinary'], 'ordinary', 'gallery'), { recursive: true });
  writeFileSync(join(roots['maomao-private-ordinary'], 'ordinary', 'gallery', 'cat.gif'), 'GIF89a');
  const configs = {
    'maomao-dsh-private': { enabled: true, telegram: { enabled: true, credentialRef: 'MAOMAO_PANEL_TELEGRAM_X', accountId: '1' }, bindings: [{ a: 1 }] },
    'maomao-dsh-qq': { enabled: true, credentialRef: 'MAOMAO_PANEL_QQ_Y', accountId: '2' },
    'maomao-dsh-models': { chat: { inherit: true } },
    'llm-pi-ai': { providers: { google: { apiKeyEnv: 'GOOGLE_API_KEY' }, openai: { apiKeyEnv: 'OPENAI_API_KEY', apiKey: 'inline' },
      anthropic: { apiKeyEnv: 'OTHER' } } },
  };
  const ctx = fakeCtx(configs, { MAOMAO_PANEL_TELEGRAM_X: 'tg-secret', MAOMAO_OPENAI_API_KEY: 'sk-test', GOOGLE_API_KEY: 'g-key', OTHER: 'no' });

  const plain = await createBackup(ctx, { home: source });
  assert.equal(plain.credentials, 0);
  const withSecrets = await createBackup(ctx, { home: source, credentials: true });
  db.close();
  assert.equal(withSecrets.credentials, 3);
  assert.match(withSecrets.filename, /^maomao-backup-\d{12}\.zip$/);

  const backup = inspectBackup(withSecrets.archive);
  assert.deepEqual(backup.summary.directories.sort(), ['maomao-learning', 'maomao-private-ordinary', 'maomao-qq']);
  assert.deepEqual(Object.keys(backup.credentials).sort(), ['GOOGLE_API_KEY', 'MAOMAO_OPENAI_API_KEY', 'MAOMAO_PANEL_TELEGRAM_X']);
  assert.deepEqual(backup.config['llm-pi-ai'], { providers: { google: { apiKeyEnv: 'GOOGLE_API_KEY' }, openai: { apiKeyEnv: 'OPENAI_API_KEY' } } },
    'only the providers 猫猫 uses, without inline keys');
  assert.ok(!backup.data.some(({ path }) => path[0] === 'gateway'), 'machine-bound QQ gateway session stays behind');

  const target = home(t);
  const targetRoots = directoryRoots({ get: () => undefined }, target);
  mkdirSync(targetRoots['maomao-qq'], { recursive: true });
  writeFileSync(join(targetRoots['maomao-qq'], 'state.json'), '{"old":true}');
  // Without the keys, channels come back disconnected: their bot secrets are not on this DSH.
  const bare = fakeCtx({ 'maomao-dsh-private': {}, 'maomao-dsh-qq': {} });
  const plainResult = await applyBackup(bare, backup, { home: home(t) });
  assert.equal(plainResult.channels, 'disconnected');
  assert.equal(bare.get('configEditor').entries()[0].options.config.telegram.enabled, false);
  assert.equal(bare.get('configEditor').entries()[1].options.config.enabled, false);

  const newCtx = fakeCtx({ 'llm-pi-ai': { providers: { deepseek: { apiKeyEnv: 'DEEPSEEK_API_KEY' } } }, 'maomao-dsh-private': {}, 'maomao-dsh-qq': {} });
  const result = await applyBackup(newCtx, backup, { home: target, credentials: true });
  assert.deepEqual(result.settings, ['llm-pi-ai', 'maomao-dsh-private', 'maomao-dsh-qq']);
  assert.deepEqual(result.missing, ['maomao-dsh-models']);
  assert.equal(result.credentials, 3);
  assert.equal(result.channels, 'kept');
  assert.equal(newCtx.vault.get('MAOMAO_PANEL_TELEGRAM_X'), 'tg-secret');
  assert.equal(newCtx.vault.get('GOOGLE_API_KEY'), 'g-key');
  assert.equal(newCtx.vault.has('OTHER'), false);
  const [llmEntry, privateEntry, qqEntry] = newCtx.get('configEditor').entries();
  assert.deepEqual(Object.keys(llmEntry.options.config.providers).sort(), ['deepseek', 'google', 'openai'], 'providers are merged');
  assert.equal(privateEntry.options.config.telegram.enabled, true, 'with the keys restored, channels keep their state');
  assert.equal(privateEntry.options.config.telegram.credentialRef, 'MAOMAO_PANEL_TELEGRAM_X');
  assert.deepEqual(privateEntry.options.config.bindings, [{ a: 1 }]);
  assert.equal(qqEntry.options.config.enabled, true);

  // Nothing is replaced until each plugin starts again.
  assert.equal(readFileSync(join(targetRoots['maomao-qq'], 'state.json'), 'utf8'), '{"old":true}');
  assert.deepEqual(pendingImport(target).sort(), backup.directories.slice().sort());
  for (const name of backup.directories) assert.equal(applyPendingImport(name, targetRoots[name], { home: target }), true);
  assert.equal(existsSync(join(target, 'integrations', PENDING)), false);
  assert.equal(readFileSync(join(targetRoots['maomao-qq'], 'state.json'), 'utf8'), '{"bindings":1}');
  assert.equal(readFileSync(join(targetRoots['maomao-private-ordinary'], 'ordinary', 'gallery', 'cat.gif'), 'utf8'), 'GIF89a');
  const restored = new DatabaseSync(join(targetRoots['maomao-learning'], 'catalog.sqlite3'));
  assert.equal(restored.prepare('SELECT v FROM t').get().v, '喵');
  restored.close();
  const previous = readdirSync(join(target, 'integrations')).find((name) => name.startsWith('maomao-before-import-'));
  assert.equal(readFileSync(join(target, 'integrations', previous, 'maomao-qq', 'state.json'), 'utf8'), '{"old":true}');
});

test('archives with paths outside the data folders are refused', () => {
  const manifest = Buffer.from(JSON.stringify({ format: 'maomao-backup', version: 1, directories: ['maomao-qq'] }));
  for (const name of ['data/maomao-qq/../../evil', 'data/elsewhere/x', 'evil.sh', 'data/maomao-qq/a\\b']) {
    assert.throws(() => inspectBackup(writeZip([{ name: 'manifest.json', data: manifest }, { name, data: Buffer.from('x') }])),
      { code: 'invalid_archive' }, name);
  }
  const newer = Buffer.from(JSON.stringify({ format: 'maomao-backup', version: 99, directories: [] }));
  assert.throws(() => inspectBackup(writeZip([{ name: 'manifest.json', data: newer }])), { code: 'newer_version' });
});

test('the panel moves an archive through chunks both ways', async (t) => {
  const source = home(t);
  const roots = directoryRoots({ get: () => undefined }, source);
  mkdirSync(roots['maomao-personas'], { recursive: true });
  writeFileSync(join(roots['maomao-personas'], 'big.bin'), randomBytes(3_000_000));
  const jobs = new BackupJobs(fakeCtx({}), { home: source });
  const ready = await jobs.request({ action: 'export' });
  assert.equal(ready.status, 'ready');
  assert.ok(ready.chunks >= 2);
  const parts = [];
  for (let index = 0; index < ready.chunks; index += 1) {
    parts.push(Buffer.from((await jobs.request({ action: 'download', id: ready.id, index })).data, 'base64'));
  }
  assert.equal((await jobs.request({ action: 'download', id: ready.id, index: 0 })).status, 'expired');
  const archive = Buffer.concat(parts);

  const target = home(t);
  const importer = new BackupJobs(fakeCtx({}), { home: target });
  const start = await importer.request({ action: 'upload_start', size: archive.length });
  for (let index = 0; index * start.chunk < archive.length; index += 1) {
    const data = archive.subarray(index * start.chunk, (index + 1) * start.chunk).toString('base64');
    assert.equal((await importer.request({ action: 'upload_chunk', id: start.id, index, data })).status, 'ok');
  }
  const checked = await importer.request({ action: 'upload_finish', id: start.id });
  assert.deepEqual(checked.summary.directories, ['maomao-personas']);
  assert.equal((await importer.request({ action: 'import', id: start.id })).status, 'invalid', 'needs explicit confirmation');
  assert.equal((await importer.request({ action: 'import', id: start.id, confirm: true })).status, 'restart_required');
  assert.deepEqual((await importer.request({ action: 'status' })).pending, ['maomao-personas']);
});
