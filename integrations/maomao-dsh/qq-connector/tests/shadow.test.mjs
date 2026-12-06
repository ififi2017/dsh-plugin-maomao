import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { normalizeInbound } from '../inbound.mjs';
import { PassiveShadow } from '../shadow.mjs';
import { memberTag } from '../../member-labels.mjs';

function inbound(messageId, content, overrides = {}) {
  return normalizeInbound({ kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE',
    groupOpenid: 'group-a', senderId: 'member-a', messageId, content,
    attachments: [], ...overrides }, 1_000_000, 'app-a');
}

test('shadow keeps group context separate, judges followups, and writes no chat bodies', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'maomao-qq-shadow-'));
  const path = join(directory, 'decisions.jsonl');
  let now = 1_000_000;
  const seen = [];
  const shadow = new PassiveShadow(path, { clock: () => now, debounceMs: 1,
    ownerIds: ['member-a'], judge: async (payload) => { seen.push(payload); return { reply: true }; } });
  try {
    const first = inbound('one', '最近上班好累啊');
    assert.equal((await shadow.observe(first)).decision, 'would_reply');
    assert.equal(seen[0].mode, 'unsolicited');
    assert.equal((await shadow.observe(inbound('two', '继续说说'))).reason, 'semantic_yes');
    assert.equal((await shadow.observe(inbound('three', '给@别人看', {
      mentions: [{ is_you: false, member_openid: 'member-b' }],
    }))).reason, 'addressed_other');
    shadow.noteReply(first, '辛苦啦');
    now += 5_000;
    const followup = inbound('four', '有多累？');
    assert.equal((await shadow.observe(followup)).decision, 'would_reply');
    assert.equal(seen.at(-1).mode, 'followup');
    assert.equal(seen.at(-1).same_recipient, true);
    assert.deepEqual(shadow.contextFor(followup).map((row) => row.role),
      ['user', 'user', 'user', 'assistant']);
    assert.deepEqual(shadow.contextFor(inbound('other', '你好', { groupOpenid: 'group-b' })), []);
    const addressed = inbound('five', '@猫猫 你好', { rawEventType: 'GROUP_AT_MESSAGE_CREATE' });
    assert.equal((await shadow.observe(addressed)).reason, 'direct_reply_path');
    const output = await readFile(path, 'utf8');
    assert.doesNotMatch(output, /上班|辛苦|继续说说|member-a|group-a/);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await shadow.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('activity is passed to the model instead of imposing multi-minute or hourly silence', async () => {
  let now = 1_000_000;
  const seen = [];
  const shadow = new PassiveShadow(null, { clock: () => now, debounceMs: 1,
    judge: async (payload) => { seen.push(payload); return { reply: true }; } });
  try {
    for (let i = 0; i < 7; i++) {
      const envelope = inbound(`topic-${i}`, '新来的群友也想聊这个梗', { senderId: `member-${i}` });
      assert.equal((await shadow.observe(envelope)).reason, 'semantic_yes');
      shadow.noteReply(envelope, '接一句');
      now += 5_000;
    }
    assert.equal(seen.length, 7);
    assert.equal(seen.at(-1).mode, 'unsolicited');
    assert.equal(seen.at(-1).recent_interjections, 6);
    assert.equal(seen.at(-1).seconds_since_cat_reply, 5);
    assert.equal((await shadow.observe(inbound('burst', '另一条', { senderId: 'someone' }))).decision, 'would_reply');
    shadow.noteReply(inbound('burst'), '刚回过');
    now += 3_990;
    assert.equal((await shadow.observe(inbound('immediate', '又一条'))).reason, 'semantic_yes');
    assert.equal(seen.at(-1).current.text, '又一条');
  } finally { await shadow.stop(); }
});

test('newer message supersedes a pending judgment and candidate mode never sends', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'maomao-qq-shadow-'));
  let now = 1_000_000;
  const shadow = new PassiveShadow(join(directory, 'decisions.jsonl'), {
    clock: () => now, debounceMs: 20,
  });
  try {
    const first = shadow.observe(inbound('one', '好想'));
    now += 100;
    const second = shadow.observe(inbound('two', '狠狠'));
    assert.equal(await first, null);
    assert.equal((await second).decision, 'candidate');
    assert.equal(shadow.status().semanticJudge, false);
    const pending = shadow.observe(inbound('three', '还有呢'));
    await shadow.stop();
    assert.equal(await pending, null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a participant can be judged after sixty seconds until the actual QQ reply window expires', async () => {
  let now = 1_000_000;
  const judged = [];
  const shadow = new PassiveShadow(null, { clock: () => now, debounceMs: 1,
    judge: async (payload) => { judged.push(payload); return { reply: true }; } });
  const anchor = inbound('human-anchor', '大家聊聊', { rawEventType: 'GROUP_AT_MESSAGE_CREATE' });
  const peer = { maxRounds: 3 };
  try {
    await shadow.observe(anchor);
    now += 75_000;
    const turn = await shadow.notePeer('app-a', 'group-a', peer,
      { messageId: 'late-participant', senderId: 'someone', content: '刚才那个梗我还有个看法' },
      { enabled: () => true });
    assert.ok(turn);
    // Only one person is talking, so bot-to-bot banter is capped at two rounds.
    assert.deepEqual(judged[0].rounds, { used: 0, remaining: 2, limit: 2 });
    assert.equal(judged[0].several_people, false);
    assert.equal(turn.current(), true);
    turn.release();
    now = anchor.receivedAt + 300_001;
    assert.equal(await shadow.notePeer('app-a', 'group-a', peer,
      { messageId: 'expired', senderId: 'someone', content: '过期以后' }, { enabled: () => true }), null);
    assert.equal(judged.length, 1);
    assert.equal(turn.current(), false);
  } finally { await shadow.stop(); }
});

test('bot-to-bot banter stops after two rounds for one person, and uses the full setting when several people talk', async () => {
  let now = 1_000_000;
  const shadow = new PassiveShadow(null, { clock: () => now, debounceMs: 1, judge: async () => ({ reply: true, form: 'brief' }) });
  const peer = { maxRounds: 4 };
  const banter = async (id) => {
    now += 2_000;
    const turn = await shadow.notePeer('app-a', 'group-a', peer, { messageId: id, senderId: 'other-bot', content: `接梗 ${id}` }, { enabled: () => true });
    turn?.release();
    return turn;
  };
  try {
    await shadow.observe(inbound('solo', '大家聊聊', { rawEventType: 'GROUP_AT_MESSAGE_CREATE' }));
    const first = await banter('b1');
    assert.equal(first.peerTurn.form, 'brief', 'the chosen reply form reaches the answer');
    assert.ok(await banter('b2'));
    assert.equal(await banter('b3'), null, 'third round in front of a single person is skipped');
    now += 1_000;
    await shadow.observe(inbound('second-person', '我也来', { senderId: 'another-human' }));
    for (const id of ['c1', 'c2', 'c3', 'c4']) assert.ok(await banter(id), `${id} is allowed while two people talk`);
    assert.equal(await banter('c5'), null);
  } finally { await shadow.stop(); }
});

test('a single person egging both bots on cannot keep the banter going: at most 3 replies to the bot in ten minutes', async () => {
  let now = 1_000_000;
  const shadow = new PassiveShadow(null, { clock: () => now, debounceMs: 1, judge: async () => ({ reply: true, form: 'brief' }) });
  const peer = { maxRounds: 2 };
  // Each human line arrives at the current test time, so the five-minute reply window stays open.
  const human = (id) => shadow.observe(normalizeInbound({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    groupOpenid: 'group-a', senderId: 'member-a', messageId: id, content: '你俩谁是老大', attachments: [] }, now, 'app-a'));
  const banter = async (id) => {
    now += 5_000;
    const turn = await shadow.notePeer('app-a', 'group-a', peer, { messageId: id, senderId: 'other-bot', content: `接梗 ${id}` }, { enabled: () => true });
    turn?.release();
    return turn;
  };
  try {
    // Each new human line resets the per-exchange rounds, but the burst cap still holds.
    await human('h1'); assert.ok(await banter('a1')); assert.ok(await banter('a2'));
    now += 5_000; await human('h2'); assert.ok(await banter('a3'));
    assert.equal(await banter('a4'), null, 'fourth reply to the bot within ten minutes is skipped');
    now += 11 * 60_000; await human('h3');
    assert.ok(await banter('a5'), 'the burst window has passed');
  } finally { await shadow.stop(); }
});

test('after @-mentioning another member, the same person\'s next line without @ is judged as part of that talk', async () => {
  let now = 1_000_000;
  const payloads = [];
  const shadow = new PassiveShadow(null, { clock: () => now, debounceMs: 1, judge: async (payload) => { payloads.push(payload); return { reply: false }; } });
  const at = (id, content, extra = {}) => normalizeInbound({ kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', groupOpenid: 'group-a',
    senderId: 'member-a', messageId: id, content, attachments: [], ...extra }, now, 'app-a');
  try {
    await shadow.observe(at('aside', '<@friend123> 笑死，我公司的 jc 给我打了个企微电话', { mentions: [{ member_openid: 'friend123', bot: false }] }));
    now += 5_000;
    await shadow.observe(at('next', '我还以为是你打的'));
    const last = payloads.at(-1);
    assert.equal(last.mode, 'group_interjection');
    assert.equal(last.continues_talk_with_other, true);
    assert.match(JSON.stringify(last.recent_messages), new RegExp(`@${memberTag('friend123')} 笑死`), 'the earlier @ is shown as a member, not a raw id');
    now += 3 * 60_000;
    await shadow.observe(at('later', '你们在聊啥'));
    assert.equal(payloads.at(-1).continues_talk_with_other, undefined, 'minutes later it is a fresh line');
  } finally { await shadow.stop(); }
});
