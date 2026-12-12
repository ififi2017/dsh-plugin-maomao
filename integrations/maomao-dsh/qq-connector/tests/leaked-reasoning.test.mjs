import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessConversation } from '../harness.mjs';
import { normalizeInbound } from '../inbound.mjs';
import { cleanReply, leakedReasoning, REPLY_ONLY, REPLY_RETRY } from '../../reply-cleanup.mjs';

// What the model sent to a QQ group on 12/10 23:38 as a single text block: the chat lines it was
// given, its analysis, the guidance it was quoting, candidate replies, and only then the line.
const LEAKED = `结合前文：
[23:38] 群友3e7245「fi_niaR🅴」：“好想”
群友3e7245「fi_niaR🅴」：“狠狠”
另一个机器人「猫猫」插话：“狠狠咋了？话说一半怪让人好奇的，快说完呀！”
群友3e7245「fi_niaR🅴」：“干”

他在连句：“好想” -> “狠狠” -> “干” ...
可能后面还有词，或者单纯连起来就是这句粗口/暴躁发言。
结合群聊自主接话规则：
“只接当前这一句，这次一句很短的话或一个语气词就够；用户要求“一句”时严格只回一句，不连续追问。”
语气随意自然，河南猫娘口吻，短促回复。
比如：
“干啥啊这是，突然暴躁”
“……连起来了是吧”
“想干啥，话说完整啊喂”
“？？干啥”
“连着念怪吓猫的”……连着念怪吓猫的，你想干啥啊？`;

test('a reply with the model planning written into it is recognised', () => {
  assert.equal(leakedReasoning(LEAKED), true);
  // Shorter leaks of the same kind.
  assert.equal(leakedReasoning('结合前文：\n[23:38] 阿明：干\n回一句：干啥呀'), true);
  assert.equal(leakedReasoning('**Analyzing the chat**\nThe user is joking around, I should reply short.\n干啥呀'), true);
  assert.equal(leakedReasoning('群友3e7245 在接龙，回个短的。\n干啥呀'), true);
  assert.equal(leakedReasoning('候选回复：\n“干啥”\n“咋了”\n“说完整呀”'), true);
});

test('ordinary replies are sent as they are', () => {
  const ordinary = [
    '它搁那儿硬编那么一大串，戏忒多啦。<|bubble|>要俺说，吉B开头后面还带个6322，这不开着车直接进抽象直播间了么。',
    '晚安啦，明天睡醒再杠。',
    '是「6」吧？之前说车运到长春，计划昨天提车来着。不知提着没呢。',
    '这个价格仅供参考哈，你去店里问问最新的。',
    '可以分三步：\n1. 先备份\n2. 再升级\n3. 最后重启',
    '比如：烩面、胡辣汤、羊肉汤，俺都爱吃。',
    '他说「明天见」，结果今天就来了，哈哈。',
    '`a -> b` 这种写法是箭头函数里常见的。',
    'Let it go 这首歌你也会唱？',
    '[QQ 表情：旺柴] 才不要',
    '',
  ];
  for (const text of ordinary) assert.equal(leakedReasoning(text), false, text);
});

test('the leaked reply is held back, asked again once, and the clean rewrite is sent', async () => {
  const prompts = [];
  const sections = [];
  const replies = [LEAKED, '连着念怪吓猫的，你想干啥啊？'];
  const controller = {
    async create() { return { sessionId: 'session-leak' }; },
    async projections() { return { values: { agentPreset: 'maomao-qq-ordinary' } }; },
    async state() { return { cursor: prompts.length }; },
    async prompt(request) { prompts.push(request.content[0]?.text ?? ''); return { accepted: true }; },
    async resolveAgent() { return { agent: { ctx: { get: (name) => name === 'systemPrompt'
      ? { getSectionOrder: () => 0, section: (value) => { sections.push(value.text); return () => {}; } } : undefined } } }; },
    async wait() {
      const text = replies.shift() ?? '喵';
      return { reason: 'idle', output: { records: [{ event: { type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text }] } } } }] } };
    },
  };
  const state = { sessionId: () => null, bindSession: async (...args) => args[3], noteSessionTurn: async () => {} };
  const harness = new HarnessConversation(controller, state, { workspace: '' });
  const message = normalizeInbound({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', groupOpenid: 'group-a',
    senderId: 'member-a', senderName: '阿明', messageId: 'm1', content: '干', attachments: [] }, 1_000, 'app-a');

  assert.equal(await harness.ask(message, { ambient: [] }), '连着念怪吓猫的，你想干啥啊？');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1], REPLY_RETRY);
  assert.match(sections.at(-1), new RegExp(REPLY_ONLY.replace(/[[\]]/g, '\\$&')));

  // If the rewrite leaks too, nothing is sent.
  replies.push(LEAKED, LEAKED);
  assert.equal(await harness.ask({ ...message, messageId: 'm2' }, { ambient: [] }), '');
  assert.equal(prompts.length, 4);
});

test('cleanReply still drops tagged thinking', () => {
  assert.equal(cleanReply('<thought>想想怎么说</thought>喵'), '喵');
});
