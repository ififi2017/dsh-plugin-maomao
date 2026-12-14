import { randomUUID } from 'node:crypto';
import { checkedReply, REPLY_RETRY } from './reply-cleanup.mjs';
import { log } from './debug-log.mjs';

// DSH wait() returns committed assistant appends, newest first. The limit drops
// older records. Never substitute a draft if the last step was a tool call or empty.
export function finalAssistantText(records, afterSeq = -1, throughSeq = Infinity) {
  let latest;
  for (const record of records ?? []) {
    const event = record?.event;
    if (event?.type !== 'assistant/message' || event.seq <= afterSeq || event.seq > throughSeq) continue;
    if (!latest || event.seq > latest.seq) latest = event;
  }
  if (latest?.data?.interrupted) return '';
  const content = latest?.data?.message?.content;
  if (!Array.isArray(content) || content.some(part => part?.type === 'tool-call')) return '';
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n').trim();
}

// requestId lives on the appended user message (source.rpcId), not on assistant
// output. Read at the exact wait cursor so a later prompt cannot change the cut.
async function requestText(controller, sessionId, requestId, afterSeq, result, signal) {
  const { records = [] } = result.output ?? {};
  const throughSeq = result.state?.cursor;
  // Some adapters only provide the cursor-filtered wait window.
  const readEvents = controller.events ?? controller.page;
  if (typeof readEvents !== 'function') return finalAssistantText(records, afterSeq, throughSeq);
  if (!Number.isSafeInteger(throughSeq) || throughSeq <= afterSeq) return null;
  // The event count bounds the message count even for a turn with many tool steps.
  const page = await readEvents.call(controller, {
    address: { kind: 'session', sessionId }, throughSeq, maxMessages: throughSeq - afterSeq,
    turnWindow: { minTurns: 1, minMessages: 1 },
  }, signal);
  const events = page.records.map(record => record.event).filter(event => event.seq > afterSeq && event.seq <= throughSeq);
  const inputs = events.filter(event => event.type === 'user/message' && event.surfaceOp === 'append'
    && ['user', 'retry'].includes(event.data.source.kind));
  // A simultaneous prompt or interrupted generation cannot safely be attributed to this chat.
  const end = events.findLast(event => event.type === 'turn/end');
  if (inputs.length !== 1 || inputs[0].data.source.rpcId !== requestId
    || !['completed', 'max-tokens'].includes(end?.data.reason?.kind)) return null;
  return finalAssistantText(records, inputs[0].seq, end.seq);
}

export function replyResult(text, status = text ? 'ok' : 'empty') {
  return { text, status };
}

export async function runReplyTurn({ controller, sessionId, channel, content, signal, current,
  chatTools, stickerTools, groupTools, learning }) {
  const active = () => !signal.aborted && current();
  const cancelled = () => replyResult('', 'cancelled');
  const disposers = [];
  const closeTools = () => Promise.all(disposers.splice(0).map(async close => close?.()));

  async function prompt(parts) {
    if (!active()) return cancelled();
    const { cursor: afterSeq } = await controller.state({ sessionId }, signal);
    if (!active()) return cancelled();
    const requestId = `${channel}-${randomUUID()}`;
    await controller.prompt({ sessionId, requestId, mode: 'queue', content: parts }, signal);
    while (active()) {
      let result;
      try {
        result = await controller.wait({ sessionId, afterSeq, timeoutMs: channel === 'qq' ? 30_000 : 25_000, maxMessages: 8 }, signal);
      } catch (error) {
        if (error?.code === 'session/wait-timeout') continue;
        throw error;
      }
      if (!active()) return cancelled();
      if (result.reason === 'timeout') continue;
      if (result.reason === 'input-required') return replyResult('', 'input-required');
      if (result.reason !== 'idle') return cancelled();
      const raw = await requestText(controller, sessionId, requestId, afterSeq, result, signal);
      if (raw === null || !active()) return cancelled();
      const text = checkedReply(raw);
      return text === null ? replyResult('', 'blocked') : replyResult(text);
    }
    return cancelled();
  }

  try {
    if (!active()) return cancelled();
    const leases = [chatTools?.names.length ? chatTools : null, groupTools, learning, stickerTools].filter(Boolean);
    if (leases.length) {
      const { agent } = await controller.resolveAgent(sessionId);
      const tools = agent?.ctx.get('tools');
      if (tools) for (const lease of leases) disposers.push(lease.bind(sessionId, tools));
    }
    const first = await prompt(content);
    if (first.status !== 'blocked') return first;
    const attempted = [chatTools, stickerTools].some(tool => tool?.deliveryAttempted?.() || tool?.outcome?.());
    log('warn', channel, attempted ? '回复未通过检查，已尝试投递，不重写' : '回复未通过检查，尝试纯文字重写');
    if (attempted) return first;
    await closeTools();
    const rewrite = await prompt([{ type: 'text', text: REPLY_RETRY }]);
    if (rewrite.status === 'blocked') log('warn', channel, '重写后仍未通过检查，本轮不发送文字');
    return rewrite;
  } catch (error) {
    if (signal.aborted) return cancelled();
    throw error;
  } finally {
    await closeTools();
  }
}
