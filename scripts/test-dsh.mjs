// Run against a packed plugin and a DSH CLI installation, never the desktop profile.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [cliPath, packagePath] = process.argv.slice(2);
assert(cliPath && packagePath, 'Usage: npm run test:dsh -- /path/to/@deepseek-ai/dsh/lib/bin.js ./plugin.tgz');
const cli = resolve(cliPath);
const tarball = resolve(packagePath);
const fromHost = createRequire(cli);
const root = mkdtempSync(join(tmpdir(), 'maomao-dsh-'));
const home = join(root, '.dsh');
const profile = join(home, 'profiles/web');
const plugin = join(profile, 'node_modules/maomao-dsh-panel');
const load = file => import(pathToFileURL(file));

// Check the packed manifest with DSH's own prerelease rules, without version exemptions.
async function checkCompatibility() {
  const { evaluatePluginCompatibility } = await load(fromHost.resolve('@deepseek-ai/dsh-app-boot'));
  const manifest = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'));
  for (const peer of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-typert-protocol']) {
    assert.equal(manifest.peerDependencies[peer], manifest.engines.dsh, peer);
  }
  for (const version of ['0.2.2-rc.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.10', '0.3.0', '0.3.1-rc.1', '0.3.9']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version);
  }
  for (const version of ['0.2.1', '0.3.0-beta.1', '0.4.0-alpha.1', '0.4.0', '1.0.0']) {
    assert.ok(evaluatePluginCompatibility(manifest, {}, version), version);
  }
  console.log('OK DSH compatibility range');
}

async function testProfile() {
  execFileSync(process.execPath, [cli, 'plugin', '--profile', 'web', 'add', '--ignore-scripts', tarball],
    { cwd: root, env: { ...process.env, DSH_HOME: home }, stdio: 'inherit' });
  // Do not inherit API keys, Bot credentials, launch settings or an existing user home.
  process.chdir(root);
  for (const key of Object.keys(process.env)) {
    if (!['PATH', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP'].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: root, USERPROFILE: root, DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1', MAOMAO_REPLY_QUIET_MS: '0' });
  writeFileSync(join(profile, 'cordis.patch.yml'), `- id: maomao-dsh-models
  config:
    chat: { provider: fixture, model: fixture }
- id: maomao-dsh-private
  config:
    enabled: true
    bindings: []
    sharing: { enabled: false }
    memory: { enabled: false }
- id: maomao-dsh-qq
  config:
    enabled: true
    dryRun: true
    agentPreset: maomao-qq-ordinary
`);
  await checkCompatibility();
  const { runProfile } = await load(join(dirname(cli), 'profile-boot.js'));
  const { createLaunchEnvironmentSnapshot } = await load(fromHost.resolve('@deepseek-ai/dsh-launch-environment'));
  const { LlmAdapter } = await load(fromHost.resolve('@deepseek-ai/dsh-llm'));
  class LocalModel extends LlmAdapter {
    async *stream() {
      const text = '合成测试回复';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]);
  const { ctx, shutdown } = await runProfile({ profile: 'web', environment, patchFiles: [],
    args: ['--host', '127.0.0.1', '--port', '0', '--no-open'] });
  try {
    for (const key of ['maomaoPanel', 'maomaoModels', 'maomaoQq', 'maomaoPrivate']) assert.ok(ctx.get(key), key);
    assert.equal(ctx.get('maomaoQq').status().running, false);
    ctx.get('llm').registerAdapter(['fixture'], new LocalModel());
    const controller = ctx.get('sessionController');
    const { runReplyTurn } = await load(join(plugin, 'integrations/maomao-dsh/reply-turn.mjs'));
    for (const [channel, agentPreset] of [['qq', 'maomao-qq-ordinary'], ['private', 'maomao-private-ordinary'],
      ['desktop', 'maomao-desktop'], ['qq', 'maomao-qq-shadow-judge']]) {
      const signal = AbortSignal.timeout(15000);
      const { sessionId } = await controller.create({ agentPreset, cwd: root });
      const projection = await controller.projections({ sessionId }, signal);
      assert.equal(projection.values.agentPreset, agentPreset);
      await ctx.get('maomaoModels').useChat(controller, sessionId);
      const result = await runReplyTurn({ controller, sessionId, channel, signal, current: () => true,
        content: [{ type: 'text', text: '合成测试' }] });
      assert.deepEqual(result, { status: 'ok', text: '合成测试回复' }, agentPreset);
      console.log('OK', agentPreset);
    }
    await testQq(ctx);
  } finally {
    await shutdown.shutdown(0);
  }
}

// Keep the real authorization, preset, model selection and reply queue. Replace only the QQ network transport.
async function testQq(ctx) {
  const { MaomaoQqConnector } = await load(join(plugin, 'integrations/maomao-dsh/qq-connector/index.mjs'));
  const running = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const bot = { use() {}, on() {}, start: () => running.promise, stop: running.resolve,
    async send(request) { sent.resolve(request.content); return { id: 'fixture-reply' }; } };
  const connector = new MaomaoQqConnector(ctx, { groupAllowlist: ['fixture-group'], replyQuietMs: 0, typingPace: false,
    statePath: join(root, 'fixture.json'), gatewaySession: { enabled: false } },
    { botFactory: () => bot, managedCredential: { appId: 'fixture', secret: 'fixture' } });
  const timer = setTimeout(() => sent.reject(new Error('QQ delivery timed out')), 15000);
  try {
    await connector.start();
    const event = { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', groupOpenid: 'fixture-group',
      senderId: 'fixture-user', messageId: 'fixture-message', content: '合成消息', attachments: [] };
    assert.equal(await connector.accept(event), true);
    assert.equal(await sent.promise, '合成测试回复');
    assert.equal(await connector.accept(event), false);
    console.log('OK QQ synthetic delivery and duplicate suppression');
  } finally {
    clearTimeout(timer);
    await connector.stop();
  }
}

const cwd = process.cwd();
try {
  await testProfile();
} finally {
  process.chdir(cwd);
  rmSync(root, { recursive: true, force: true });
}
