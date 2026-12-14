import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { PrivateConnector, PRESET } from '../integrations/maomao-dsh/private-connector/index.mjs';
import { PrivateLedger } from '../integrations/maomao-dsh/private-connector/ledger.mjs';
import { digest } from '../integrations/maomao-dsh/private-connector/identity.mjs';
import { MaomaoQqConnector } from '../integrations/maomao-dsh/qq-connector/index.mjs';
import { QQ_PRESET } from '../integrations/maomao-dsh/qq-connector/harness.mjs';
import { REPLY_ONLY, REPLY_RETRY } from '../integrations/maomao-dsh/reply-cleanup.mjs';
import { openStickerTools } from '../integrations/maomao-dsh/sticker-tools.mjs';
import { finalAssistantText, runReplyTurn } from '../integrations/maomao-dsh/reply-turn.mjs';

const unsafe = '分析：\n我应该先判断用户的意图。';
const safe = '合成回复';
const technical = '回复规则可以配置成 YAML，字段示例 {"speaker":"demo"}。';
const imageArgs = { prompt: 'synthetic', aspect_ratio: '1:1', use_reference: false };
const assistant = text => ({ type: 'assistant/message', surfaceOp: 'append', data: {
  message: { content: [{ type: 'text', text }] },
} });

// Exercise both real admission queues, tool registries, ledgers and delivery paths.
// Only DSH and the external model / platform are simulated.
async function run(t, channel, { replies = [[unsafe], [safe]], timeout, stop, media, opener, foreign, end = 'completed' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'maomao-turn-'));
  const qq = channel === 'qq';
  const trace = { states: [], waits: [], prompts: [], mounted: [], closed: [], sends: [], media: [], cuts: [], sections: [] };
  const active = new Map();
  const tools = { register(def) {
    active.set(def.name, def);
    trace.mounted.push(def.name);
    return () => { trace.closed.push(def.name); active.delete(def.name); };
  } };
  const systemPrompt = { getSectionOrder: () => 0, section({ text }) {
    trace.sections.push(text);
    return () => { trace.personaClosed = true; };
  } };
  const agent = { id: 'synthetic-session', ctx: { get: key => ({ tools, systemPrompt })[key] } };
  const profile = { token: 'one', changedAt: 0 };
  const personas = { use: () => ({ ...profile }), current: () => profile };
  let connector, revoke, stopping;
  const history = [{ event: { ...assistant('旧回复'), seq: 10 } }];
  const cursor = () => history.at(-1).event.seq;
  const append = event => history.push({ type: 'event', event: { ...event, seq: cursor() + 1 } });
  const controller = {
    async create() { return { sessionId: agent.id }; },
    async projections() { return { values: { agentPreset: qq ? QQ_PRESET : PRESET } }; },
    async resolveAgent() { return { agent }; },
    async state() {
      trace.states.push(cursor());
      if (stop === 'persona-before-retry' && trace.states.length === 2) profile.token = 'two';
      return { cursor: cursor() };
    },
    async prompt(request) {
      const index = trace.prompts.length;
      trace.prompts.push({ ...request, tools: [...active.keys()] });
      append({ type: 'turn/start' });
      const rpcId = foreign === index ? 'other-request' : request.requestId;
      append({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId } } });
      append({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'runtime-context' } } });
      if (!index && media) {
        const tool = active.get('maomao_generate_image');
        trace.tool = await tool.execute({ ...imageArgs, say_first: opener }, { agent });
      }
      for (const text of replies[index] ?? []) append(assistant(text));
      append({ type: 'turn/end', data: { reason: { kind: end } } });
      return { accepted: true };
    },
    async wait({ afterSeq, maxMessages }) {
      trace.waits.push(afterSeq);
      if (timeout && trace.waits.length === 1) {
        if (timeout === 'error') throw Object.assign(new Error('timeout'), { code: 'session/wait-timeout' });
        return { reason: 'timeout', output: { records: [{ event: assistant('未完成') }] } };
      }
      if (stop === 'persona') profile.token = 'two';
      if (stop === 'revoke') revoke();
      if (stop === 'abort') stopping = connector.stop();
      const rows = history.filter(({ event }) => event.seq > afterSeq && event.type === 'assistant/message').reverse();
      const output = { records: rows.slice(0, maxMessages), truncated: rows.length > maxMessages };
      trace.truncated = output.truncated;
      return { reason: stop === 'input' ? 'input-required' : 'idle', state: { cursor: cursor() }, output };
    },
    async events({ address, throughSeq, maxMessages }) {
      trace.cuts.push([address.sessionId, throughSeq]);
      const page = history.filter(({ event }) => event.seq <= throughSeq);
      return { records: page.slice(page.findLastIndex(({ event }) => event.type === 'turn/start')).slice(-maxMessages) };
    },
  };
  const models = {
    mediaChoice: role => ({ enabled: role === 'image' }),
    mediaAdapter: async () => ({ generate: async () => media === 'unavailable' ? null
      : { buffer: Buffer.from('89504e470d0a1a0a', 'hex'), fileName: 'test.png' } }),
  };
  const ctx = { sessionController: controller, emit() {}, get: key => ({ maomaoModels: models, maomaoPersonas: personas })[key] };
  const sendMedia = () => {
    trace.media.push('image');
    if (media === 'uncertain') throw new Error('synthetic lost acknowledgement');
    return 'media-id';
  };
  const config = { replyQuietMs: 0, typingPace: false };
  let incoming;
  if (qq) {
    const runBot = Promise.withResolvers();
    const bot = {
      use() {}, on() {}, start: () => runBot.promise, stop: runBot.resolve,
      async uploadMedia() { return { file_info: 'synthetic' }; },
      async send(req) {
        if (req.msgType === 7) return { id: sendMedia() };
        trace.sends.push(req.content);
        return { id: 'text-id' };
      },
    };
    const groupAllowlist = ['synthetic-group'];
    revoke = () => groupAllowlist.pop();
    connector = new MaomaoQqConnector(ctx, { ...config, groupAllowlist, statePath: join(root, 'state.json'),
      gatewaySession: { enabled: false } }, { botFactory: () => bot, managedCredential: { appId: 'app', secret: 'test' } });
    incoming = { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', groupOpenid: groupAllowlist[0],
      senderId: 'sender', messageId: 'message-1', content: '请解释配置', attachments: [] };
    await connector.start();
  } else {
    const ledger = new PrivateLedger(join(root, 'ledger.sqlite3'));
    const route = digest(['telegram', '2000', '1001', null]);
    ledger.addPanelBinding({ route, peer: digest([route, '1001']), account: digest(['telegram', '2000']), owner: 'owner' });
    revoke = () => connector.unbind('telegram', route);
    const transport = { ready: () => true, async reply(_event, text) { trace.sends.push(text); return 'text-id'; },
      async replyMedia() { return sendMedia(); } };
    connector = new PrivateConnector(ctx, { ...config, stateRoot: root, memory: { enabled: false },
      telegram: { accountId: '2000' } }, { ledger, routes: new Map([['telegram', transport]]) });
    incoming = { platform: 'telegram', accountId: '2000', chatId: '1001', senderId: '1001',
      messageId: 'message-1', text: '请解释配置', receivedAt: Date.now() };
  }
  t.after(async () => {
    await (stopping ?? connector.stop());
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(await connector.accept(incoming), true);
  const diagnostics = () => qq ? connector.status().diagnostics : connector.status().diagnostics.telegram;
  for (let i = 0; i < 500 && !stopping; i++) {
    const { model, reply } = diagnostics();
    const needsText = model?.outcome === 'ok' || (model?.outcome === 'empty' && media === 'unavailable');
    if (model && (!needsText || reply)) break;
    await pause(5);
  }
  if (stopping) await stopping;
  else {
    trace.status = diagnostics().model?.outcome;
    assert.ok(trace.status && trace.status !== 'failed', JSON.stringify(trace));
    assert.equal(await connector.accept(incoming), false, 'receipt cannot be admitted twice');
  }
  assert.ok(trace.personaClosed && trace.sections[0].includes(REPLY_ONLY));
  assert.equal(active.size, 0);
  assert.deepEqual(trace.closed.sort(), trace.mounted.sort());
  return trace;
}

for (const channel of ['qq', 'private']) {
  test(channel + ' sends a technical answer once without a rewrite', async t => {
    const trace = await run(t, channel, { replies: [[technical]] });
    assert.deepEqual(trace.sends, [technical]);
    assert.equal(trace.prompts.length, 1);
  });

  for (const timeout of ['result', 'error']) {
    test(channel + ' waits again after timeout (' + timeout + ') then rewrites once without tools', async t => {
      const trace = await run(t, channel, { timeout });
      assert.deepEqual(trace.states, [10, 15]);
      assert.deepEqual(trace.waits, [10, 10, 15]);
      assert.deepEqual(trace.cuts, [['synthetic-session', 15], ['synthetic-session', 20]]);
      assert.equal(trace.prompts.length, 2);
      const [first, second] = trace.prompts;
      assert.notEqual(first.requestId, second.requestId);
      assert.equal(first.sessionId, second.sessionId);
      assert.deepEqual(second.content, [{ type: 'text', text: REPLY_RETRY }]);
      assert.ok(first.tools.includes('maomao_generate_image'));
      assert.deepEqual(second.tools, []);
      assert.equal(trace.mounted.length, new Set(trace.mounted).size);
      assert.deepEqual(trace.sends, [safe]);
    });
  }

  test(channel + ' keeps the final message when the wait window is truncated', async t => {
    const trace = await run(t, channel, { replies: [[...Array(10).fill('旧草稿'), safe]] });
    assert.equal(trace.truncated, true);
    assert.deepEqual(trace.sends, [safe]);
  });

  for (const [name, options, count, status] of [
    ['two unsafe replies', { replies: [[unsafe], [unsafe]] }, 2, 'blocked'],
    ['rewrite with no new assistant record', { replies: [[unsafe], []] }, 2, 'empty'],
    ['foreign request', { foreign: 0 }, 1, 'cancelled'],
    ['foreign rewrite', { foreign: 1 }, 2, 'cancelled'],
    ['incomplete turn', { end: 'aborted' }, 1, 'cancelled'],
    ['input required', { stop: 'input' }, 1, 'input-required'],
    ['connector shutdown', { stop: 'abort' }, 1, undefined],
    ['persona switch', { stop: 'persona' }, 1, 'cancelled'],
    ['revocation', { stop: 'revoke' }, 1, 'cancelled'],
    ['persona switch before second prompt', { stop: 'persona-before-retry' }, 1, 'cancelled'],
  ]) test(channel + ' stays silent on ' + name, async t => {
    const trace = await run(t, channel, options);
    assert.equal(trace.status, status);
    assert.equal(trace.prompts.length, count);
    assert.deepEqual(trace.sends, []);
  });

  test(channel + ' retains the media failure notice for a genuine empty reply', async t => {
    const trace = await run(t, channel, { replies: [['']], media: 'unavailable' });
    assert.equal(trace.status, 'empty');
    assert.deepEqual(trace.sends, ['这次媒体没发出去，等会儿再试一下喵。']);
  });

  for (const media of ['sent', 'uncertain', 'unavailable']) {
    test(channel + ' never replays tools or appends a fallback after blocked text and ' + media + ' media', async t => {
      const trace = await run(t, channel, { media, opener: '稍等一下' });
      assert.equal(trace.tool.status, media);
      assert.equal(trace.status, 'blocked');
      assert.equal(trace.prompts.length, 1);
      assert.deepEqual(trace.media, media === 'unavailable' ? [] : ['image']);
      assert.deepEqual(trace.sends, ['稍等一下']);
    });
  }
}

test('stale, out-of-window, interrupted and tool steps never replace the latest answer', () => {
  const old = { event: { ...assistant('旧'), seq: 11 } };
  const latest = { event: { ...assistant(safe), seq: 12 } };
  assert.equal(finalAssistantText([old, latest], 10), safe);
  assert.equal(finalAssistantText([latest, old], 10), safe);
  assert.equal(finalAssistantText([old], 11), '');
  assert.equal(finalAssistantText([latest], 10, 11), '');
  latest.event.data.interrupted = true;
  assert.equal(finalAssistantText([latest, old], 10), '');
  latest.event.data.interrupted = false;
  latest.event.data.message.content.push({ type: 'tool-call' });
  assert.equal(finalAssistantText([latest, old], 10), '');
});

test('an exception from sticker delivery prevents rewriting even without a confirmed outcome', async () => {
  const signal = AbortSignal.timeout(2000);
  const current = () => true;
  let tool, attempts = 0, prompts = 0;
  const tools = { register(def) { tool = def; return () => { tool = null; }; } };
  const agent = { id: 'sticker-test', ctx: { get: () => tools } };
  const stickerTools = openStickerTools({ signal, current,
    operate: async action => action === 'search' ? { items: [{ id: 'a' }] } : { status: 'ok', path: import.meta.filename },
    send: async () => { attempts++; throw new Error('acknowledgement lost'); },
  });
  const controller = {
    async resolveAgent() { return { agent }; },
    async state() { return { cursor: 10 }; },
    async prompt() {
      prompts++;
      await tool.execute({ action: 'search' }, { agent });
      await tool.execute({ action: 'send', id: 'a' }, { agent });
    },
    async wait() { return { reason: 'idle', output: { records: [{ event: { ...assistant(unsafe), seq: 11 } }] } }; },
  };
  const result = await runReplyTurn({ controller, sessionId: agent.id, channel: 'qq', content: [{ type: 'text', text: 'test' }],
    signal, current, stickerTools });
  assert.equal(result.status, 'blocked');
  assert.equal(stickerTools.outcome(), null);
  assert.equal(attempts, 1);
  assert.equal(prompts, 1);
  assert.equal(tool, null);
});
