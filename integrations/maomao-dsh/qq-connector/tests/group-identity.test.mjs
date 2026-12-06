import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HarnessConversation } from '../harness.mjs';
import { normalizeInbound } from '../inbound.mjs';
import { PassiveShadow } from '../shadow.mjs';
import { QqGroupTools } from '../group-tools.mjs';
import { LearningRuntime } from '../../learning.mjs';
import { memberLabel, memberTag, memorySubject } from '../../member-labels.mjs';

// Group chats in these tests: member A ("阿明") and member B ("小北") in one QQ group.
const A = 'member-a-openid';
const B = 'member-b-openid';

function groupMessage(id, senderId, content, { at = 0, senderName = '', addressed = false, ...extra } = {}) {
  return normalizeInbound({ kind: 'group', rawEventType: addressed ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE',
    groupOpenid: 'group-cars', senderId, senderName, messageId: id, content, attachments: [], ...extra }, at, 'app-a');
}

function fakeController() {
  const prompts = [];
  const sections = [];
  const controller = {
    async create() { return { sessionId: 'session-cars' }; },
    async projections() { return { values: { agentPreset: 'maomao-qq-ordinary' } }; },
    async state() { return { cursor: 0 }; },
    async prompt(request) { prompts.push(request.content[0]?.text ?? ''); return { accepted: true }; },
    async resolveAgent() { return { agent: { ctx: { get: (name) => name === 'systemPrompt'
      ? { getSectionOrder: () => 0, section: (value) => { sections.push(value.text); return () => {}; } } : undefined } } }; },
    async wait() {
      return { reason: 'idle', output: { records: [{ event: { type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '喵' }] } } } }] } };
    },
  };
  return { controller, prompts, sections };
}

const harnessState = () => ({ sessionId: () => null, bindSession: async (...args) => args[3], noteSessionTurn: async () => {} });

function learningFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'maomao-group-identity-'));
  const runtime = new LearningRuntime({ get() {} }, { root, delay: 1 });
  t.after(() => { runtime.close(); rmSync(root, { recursive: true, force: true }); });
  const open = (input) => {
    const abort = new AbortController();
    const lease = runtime.open({ namespace: 'qq', scope: 'group-cars-scope', label: 'QQ 群', platform: 'qq', group: true,
      signal: abort.signal, ...input });
    const tools = new Map();
    lease?.bind('session', { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } });
    const run = async (args) => {
      const { status, data } = await tools.get('maomao_memory').execute(args, { agent: { id: 'session' } });
      return { status, ...(data ? JSON.parse(data) : {}) };
    };
    return { lease, run };
  };
  return { runtime, open };
}

// 12/5: A says they are going to the delivery inspection and posts the car, B says "不如问界".
// The cat pinned A's inspection on B because every line reached the model without a speaker.
test('group history keeps a stable label per member, the same in stored turns, recent lines and @mentions', async () => {
  let now = 1_000_000;
  const shadow = new PassiveShadow(null, { clock: () => now, debounceMs: 1 });
  const { controller, prompts, sections } = fakeController();
  const harness = new HarnessConversation(controller, harnessState(), { workspace: '' });
  try {
    const lines = [
      groupMessage('a1', A, '明天去交付中心验车', { at: now, senderName: '阿明' }),
      groupMessage('a2', A, '', { at: now + 1000, senderName: '阿明',
        attachments: [{ content_type: 'image/jpeg', url: 'https://example.invalid/car.jpg' }] }),
      groupMessage('b1', B, '不如问界', { at: now + 2000, senderName: '小北' }),
    ];
    for (const line of lines) { now = line.receivedAt; await shadow.observe(line); }
    now += 3000;
    const question = groupMessage('b2', B, '猫猫你说谁要去验车', { at: now, senderName: '小北', addressed: true });
    await shadow.observe(question);
    await harness.ask(question, { ambient: shadow.contextFor(question) });

    const labelA = memberLabel(A, '阿明');
    const labelB = memberLabel(B, '小北');
    assert.match(labelA, /^群友[a-f0-9]{6}「阿明」$/);
    assert.notEqual(memberTag(A), memberTag(B));
    // Recent lines: A's two lines carry A's label, B's line carries B's.
    const recent = JSON.parse(sections.at(-1).match(/\[近期同群消息[^\]]*\]\n(\[.*\])/)[1]);
    assert.deepEqual(recent.map((row) => [row.speaker, row.text]), [
      [labelA, '明天去交付中心验车'], [labelA, '[图片]'], [labelB, '不如问界']]);
    // The stored turn says who asked, with the same label.
    assert.match(prompts.at(-1), new RegExp(`^\\[[^\\]]+\\] ${labelB}：猫猫你说谁要去验车$`));
    assert.match(sections.at(-1), /同一个标签就是同一个人/);
    // The next turn from A is stored under A's label, so the transcript tells them apart too.
    now += 5000;
    await harness.ask(groupMessage('a3', A, '是我去验车', { at: now, senderName: '阿明', addressed: true }), { ambient: [] });
    assert.match(prompts.at(-1), new RegExp(`\\] ${labelA}：是我去验车$`));
    // An @mention of A uses A's label too.
    const mention = groupMessage('b3', B, '<@member-a-openid> 验完车说一声', { at: now,
      mentions: [{ member_openid: A, bot: false }] });
    assert.equal(mention.text, `@${memberTag(A)} 验完车说一声`);
  } finally { await shadow.stop(); }
});

// 11/28: someone asked who is picking up a car; the cat only knew "那位群友", because the memory
// subject it saw was not something the group tools accepted (invalid_target).
test('memory recall is per member, and a remembered member can be looked up by the label memory shows', async (t) => {
  const { runtime, open } = learningFixture(t);
  const a = open({ subject: A, name: '阿明', text: '我的车下周三到，到时候去提车', sourceId: 'turn-a' });
  assert.equal((await a.run({ action: 'save', kind: 'followup', title: '等提车', body: '车下周三到，要去提车',
    quote: '我的车下周三到', source: a.lease.source, certainty: 'confirmed' })).status, 'saved');
  assert.equal((await a.run({ action: 'save', kind: 'episode', title: '群里一起去自驾', body: '全群约了周末一起自驾',
    quote: '到时候去提车', source: a.lease.source, about: 'group' })).status, 'saved');

  const b = open({ subject: B, name: '', text: '谁的车要到了？', sourceId: 'turn-b' });
  const context = b.lease.context();
  // B's default view has no "其他人" rows and none of A's personal facts, but keeps what the group shares.
  assert.doesNotMatch(context, /其他人|等提车/);
  assert.match(context, /群里一起去自驾[^\]]*群聊共同/);
  assert.match(context, /member 填那位群友的标签或 "all"/);
  // Raw memory subjects never reach the model; it sees labels it can use.
  assert.doesNotMatch(context, new RegExp(`${memorySubject(A)}|${memorySubject(B)}`));
  assert.match(context, new RegExp(`"subject":"当前发言者 ${memberTag(B)}"`));
  // Default search stays with B; asking about others finds A, labelled with A's group nickname.
  assert.deepEqual((await b.run({ action: 'search', query: '提车' })).items, []);
  const found = (await b.run({ action: 'search', query: '提车', member: 'all' })).items;
  assert.deepEqual(found.map((row) => [row.title, row.subject]), [['等提车', memberLabel(A, '阿明')]]);
  assert.deepEqual((await b.run({ action: 'search', member: memberTag(A) })).items.map((row) => row.title), ['等提车']);

  // The label goes straight into qq_group_query, and so does a raw memory subject from older rows.
  const routes = [];
  const query = new QqGroupTools({ async request(_token, _method, route) {
    routes.push(route);
    return { member_openid: A, username: '阿明', member_role: 'member' };
  } });
  let tool;
  query.open({ bot: { api: { async getToken() { return 'token'; } } }, groupId: 'group-cars', speakerId: B, current: () => true,
    resolveMember: (token) => b.lease.memberRef(token) })
    .bind('chat-session', { register(spec) { tool = spec; return () => {}; } });
  const run = (args) => tool.execute(args, { agent: { id: 'chat-session' } });
  const detail = await run({ operation: 'member', member: found[0].subject });
  assert.equal(detail.status, 'ok');
  assert.deepEqual(JSON.parse(detail.data), { member: memberTag(A), nickname: '阿明', role: 'member', is_bot: null, joined_at: '' });
  assert.doesNotMatch(detail.data, new RegExp(A));
  const subject = runtime.store(b.lease.scopeId).list({ kind: 'followup' }).items[0].subject;
  assert.equal((await run({ operation: 'member', member: subject })).status, 'ok');
  assert.equal((await run({ operation: 'member', member: '群友000000' })).status, 'invalid_target');
  assert.deepEqual(routes, [`/v2/groups/group-cars/members/${A}`, `/v2/groups/group-cars/members/${A}`]);
});

// 11/30: B quoted A's 腊肠饭 picture and asked the cat to rate it; the cat treated B as the one eating.
test('a quoted picture belongs to whoever posted it: never a fact about the quoter, and the model is told so', async (t) => {
  const { runtime, open } = learningFixture(t);
  const quoter = open({ subject: B, name: '小北', text: '评价一下这个腊肠饭', sourceId: 'quote-turn', relay: true });
  assert.match(quoter.lease.context(), /"relay":"这条引用或转述了别人的消息或图片/);
  for (const kind of ['profile', 'episode', 'followup']) {
    assert.equal((await quoter.run({ action: 'save', kind, title: '吃腊肠饭', body: '中午吃了腊肠饭',
      quote: '评价一下这个腊肠饭', source: quoter.lease.source })).status, 'relayed', kind);
    assert.equal((await quoter.run({ action: 'save', kind, title: '群里的腊肠饭', body: '有人吃了腊肠饭',
      quote: '评价一下这个腊肠饭', source: quoter.lease.source, about: 'group' })).status, 'relayed', kind);
  }
  // The background review cannot slip it in either.
  const reviewed = new LearningRuntime({ get() {} }, { root: runtime.root, delay: 1,
    reviewer: async (input) => ({ ordinary: true, updates: [{ kind: 'profile', title: '爱吃腊肠饭', body: '喜欢腊肠饭',
      quote: '评价一下这个腊肠饭', source: input.evidence[0].id, certainty: 'confirmed' }] }) });
  t.after(() => reviewed.close());
  const store = runtime.store(quoter.lease.scopeId);
  await reviewed.review({ id: 'x', source: quoter.lease.source, store, authority: { subject: memorySubject(B) },
    current: () => true, answer: '看着不错', tools: [], evidence: store.evidence(memorySubject(B)) });
  assert.equal(store.list().total, 0);
  // Something B says about themself in their own words is still theirs.
  const own = open({ subject: B, name: '小北', text: '我中午也吃了腊肠饭', sourceId: 'own-turn' });
  assert.equal((await own.run({ action: 'save', kind: 'episode', title: '吃腊肠饭', body: '中午吃了腊肠饭',
    quote: '我中午也吃了腊肠饭', source: own.lease.source })).status, 'saved');

  // The reply turn says whose picture it is.
  const { controller, prompts } = fakeController();
  const harness = new HarnessConversation(controller, harnessState(), { workspace: '' });
  const question = groupMessage('q1', B, '猫猫评价一下这个腊肠饭', { senderName: '小北', addressed: true });
  await harness.ask(question, { imageDescription: '一盘腊肠煲仔饭',
    referencedImage: { quoted: true, sameSender: false, author: memberLabel(A, '阿明') } });
  assert.match(prompts.at(-1), new RegExp(`图片来自用户在 QQ 引用的消息。原图是${memberLabel(A, '阿明')}发的，不是当前提问者`));
  await harness.ask({ ...question, messageId: 'q2' }, { imageDescription: '一盘腊肠煲仔饭', referencedImage: { quoted: true } });
  assert.match(prompts.at(-1), /原图的作者不确定，不一定是当前提问者；别把图里的东西和经历说成提问者的/);
});

test('the connector names the author of a quoted picture and opens memory for the quoter as relayed content', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { setTimeout: pause } = await import('node:timers/promises');
  const { MaomaoQqConnector } = await import('../index.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'maomao-qq-quote-author-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from('89504e470d0a1a0a', 'hex')));
  const asks = [];
  const opens = [];
  let finish;
  const bot = { api: { async getToken() { return 'fake-token'; } }, use() {}, on() {},
    start() { return new Promise((resolve) => { finish = resolve; }); }, stop() { finish(); }, async send() { return { id: 'sent' }; } };
  const models = { mediaChoice: (kind) => kind === 'vision' ? { enabled: true } : null,
    async mediaAdapter() { return { async inspect() { return '一盘腊肠煲仔饭'; } }; } };
  const learning = { settings: {}, open(args) { opens.push(args); return null; } };
  const connector = new MaomaoQqConnector(
    { sessionController: {}, emit() {}, logger: {}, get: (key) => ({ maomaoModels: models, maomaoLearning: learning })[key] },
    { groupAllowlist: ['group-cars'], statePath: join(directory, 'state.json'), ordinary: { enabled: true } },
    { managedCredential: { appId: 'test-app', secret: 'test-secret' }, botFactory: () => bot,
      ordinary: { async media() { return { allowed: true }; }, async stop() {} },
      harness: { async ask(envelope, options) { asks.push([envelope.messageId, options]); return '看着不错'; } } });
  const image = (name) => ({ content_type: 'image/png', url: `//img.qpic.cn/${name}`, filename: name });
  const raw = (extra) => ({ kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', groupOpenid: 'group-cars',
    content: '', attachments: [], timestamp: '2026-11-30T04:00:00Z', ...extra });
  try {
    await connector.start();
    await connector.accept(raw({ senderId: A, senderName: '阿明', messageId: 'rice', msgIdx: '300', attachments: [image('rice')] }));
    await connector.accept(raw({ senderId: B, senderName: '小北', messageId: 'ask', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
      content: '评价一下这个腊肠饭', msgType: 103, refMsgIdx: '300', msgElements: [{ msg_idx: '300', attachments: [image('rice')] }] }));
    for (let i = 0; i < 250 && !asks.length; i++) await pause(10);
    assert.equal(asks.length, 1);
    assert.deepEqual(asks[0][1].referencedImage, { quoted: true, sameSender: false, author: memberLabel(A, '阿明') });
    const turn = opens.find((args) => args.sourceId?.endsWith(':ask'));
    assert.equal(turn.subject, B);
    assert.equal(turn.relay, true);
    assert.equal(turn.group, true);
  } finally { await connector.stop(); }
});
