import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply, manageChatModel } from '../model-config.mjs';

test('cat model changes are stored in the cat plugin and applied only to the given chat session', async () => {
  const hostDefault = { provider: 'host', model: 'default' };
  const chosen = { provider: 'cat-provider', model: 'chat-model' };
  const entry = { options: { id: 'maomao-dsh-models', config: {} } };
  const sessions = [];
  const services = {
    agentDefaultModel: { currentSelection: () => hostDefault },
    configEditor: { entries: () => [entry], async edit(row, change) { row.options.config = change(row.options.config); } },
    llm: {
      async prepareCall(config) {
        return { config, inputModalities: ['text'], async *stream(options) {
          assert.equal(options.maxTokens, 256);
          assert.match(options.messages[0].content[0].text, /模型连接测试/);
          yield { type: 'text-delta', text: '你好喵。' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        } };
      },
    },
  };
  const ctx = { get: (key) => services[key], provide: (key, value) => { services[key] = value; } };
  const signal = new AbortController().signal;
  assert.deepEqual(await manageChatModel(ctx, { action: 'test', selection: chosen }, signal),
    { status: 'tested', text: '你好喵。' });
  assert.deepEqual(entry.options.config, {});
  assert.deepEqual(await manageChatModel(ctx, { action: 'save', selection: chosen }, signal), { status: 'saved' });
  apply(ctx, entry.options.config);
  const controller = { async resolveAgent(session) {
    return { agent: { model: { select: (model) => sessions.push({ session, model }) } } };
  } };
  await services.maomaoModels.useChat(controller, 'telegram-only');
  assert.deepEqual(sessions, [{ session: 'telegram-only', model: chosen }]);
  assert.deepEqual(hostDefault, { provider: 'host', model: 'default' });
  assert.deepEqual(await manageChatModel(ctx, { action: 'save', selection: { inherit: true } }, signal), { status: 'saved' });
  apply(ctx, entry.options.config);
  await services.maomaoModels.useChat(controller, 'telegram-only');
  assert.deepEqual(sessions.at(-1), { session: 'telegram-only', model: hostDefault });
});

// DSH 0.3 serves the catalog from modelController (the `models` namespace); 0.2 from the Session
// controller. With only the 0.2 call, the 0.3 panel offered nothing but "跟随 DSH".
test('the chat model list reads the DSH 0.3 catalog and still reads the 0.2 one', async () => {
  const catalog = { default: { provider: 'deepseek-account', model: 'deepseek-flash' }, routableProviders: ['google'], failures: [],
    groups: [{ id: 'google', name: 'Google', models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
      { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: '' }] }] };
  const entry = { options: { id: 'maomao-dsh-models', config: {} } };
  const host = (services) => ({ get: (name) => ({ configEditor: { entries: () => [entry] }, ...services })[name] });
  const expected = [{ provider: 'google', model: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
    { provider: 'deepseek-account', model: 'deepseek-flash', name: 'deepseek-flash' }];

  const v3 = await manageChatModel(host({ modelController: { catalog: async () => catalog }, sessionController: {} }), { action: 'list' });
  assert.deepEqual(v3.choices, expected);
  assert.deepEqual(v3.default, { provider: 'deepseek-account', model: 'deepseek-flash' });

  const v2 = await manageChatModel(host({ sessionController: { modelCatalog: async () => catalog } }), { action: 'list' });
  assert.deepEqual(v2.choices, expected);

  // A catalog that fails to load leaves the host default to follow instead of breaking the page.
  const failed = await manageChatModel(host({ modelController: { catalog: async () => { throw new Error('offline'); } },
    agentDefaultModel: { currentSelection: () => catalog.default } }), { action: 'list' });
  assert.deepEqual(failed.choices, []);
  assert.deepEqual(failed.default, catalog.default);
});

test('a chat model can be saved with a thinking level, which reaches the test call and the chat session', async () => {
  const catalog = { default: { provider: 'google', model: 'gemini-3.8-flash' }, routableProviders: ['openai'], failures: [],
    groups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra',
      reasoning: { efforts: [{ id: 'low', name: '轻度' }, { id: 'high', name: '深度' }], defaultEffort: 'high' } }] }] };
  const entry = { options: { id: 'maomao-dsh-models', config: {} } };
  const calls = [];
  const services = {
    modelController: { catalog: async () => catalog },
    configEditor: { entries: () => [entry], async edit(row, change) { row.options.config = change(row.options.config); } },
    llm: { async prepareCall(config) { calls.push(config); return { config, inputModalities: ['text'], async *stream() {
      yield { type: 'text-delta', text: '喵。' }; yield { type: 'finish', reason: { kind: 'stop' } }; } }; } },
  };
  const ctx = { get: (name) => services[name], provide: (name, value) => { services[name] = value; } };
  const listed = await manageChatModel(ctx, { action: 'list' });
  assert.deepEqual(listed.choices[0].efforts, [{ id: 'low', name: '轻度' }, { id: 'high', name: '深度' }]);
  assert.equal(listed.choices[0].defaultEffort, 'high');

  const chosen = { provider: 'openai', model: 'gpt-6.2-astra', reasoningEffort: 'low' };
  const signal = new AbortController().signal;
  assert.equal((await manageChatModel(ctx, { action: 'test', selection: chosen }, signal)).status, 'tested');
  assert.equal(calls[0].reasoningEffort, 'low');
  assert.deepEqual(await manageChatModel(ctx, { action: 'save', selection: chosen }, signal), { status: 'saved' });
  assert.deepEqual(entry.options.config.chat, chosen);

  apply(ctx, entry.options.config);
  const selected = [];
  const controller = { resolveAgent: async () => ({ agent: { model: { select: (value) => selected.push(value) } } }) };
  await services.maomaoModels.useChat(controller, 'session');
  assert.deepEqual(selected, [chosen]);
  assert.deepEqual((await manageChatModel(ctx, { action: 'list' })).saved, chosen);
});
