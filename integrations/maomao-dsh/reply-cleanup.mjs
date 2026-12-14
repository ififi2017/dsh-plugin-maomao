import { stripTimeTag } from './time-tags.mjs';

// Last step before a reply is sent: keep 猫猫's words, drop machine wrappers the model sometimes
// produces (leaked thinking, a reply written as a message array, a copied time tag).
const quoted = /(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
const unescape = (value) => value.replace(/\\n/g, '\n').replace(/\\(["'\\])/g, '$1');

function unwrapArray(text) {
  const trimmed = text.trim();
  if (!/^\[[\s\S]*\]$/.test(trimmed) || !/^\[\s*[{'"]/.test(trimmed)) return text;
  // Decode JSON escapes before inspecting the text. Leave ordinary data arrays intact.
  try {
    const array = JSON.parse(trimmed);
    const parts = [];
    for (const item of array) {
      if (item?.type === 'reasoning' || item?.type === 'thinking') continue;
      const part = item?.type === 'text' ? item.text : item;
      if (typeof part !== 'string') return text;
      if (part.trim()) parts.push(part.trim());
    }
    return parts.join('<|bubble|>');
  } catch { /* The model also emits single-quoted Python lists. */ }
  // [{'type': 'text', 'text': '…'}, …] — keep each text field.
  if (/^\[\s*\{/.test(trimmed)) {
    const parts = [...trimmed.matchAll(/['"]text['"]\s*:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => unescape(m[2]).trim()).filter(Boolean);
    return parts.length && /['"]type['"]\s*:/.test(trimmed) ? parts.join('<|bubble|>') : text;
  }
  // ['…', '…'] — a plain list of lines.
  const rest = trimmed.slice(1, -1).replace(quoted, '').replace(/[\s,]/g, '');
  if (rest) return text;
  const parts = [...trimmed.slice(1, -1).matchAll(quoted)].map((m) => unescape(m[2]).trim()).filter(Boolean);
  return parts.length ? parts.join('<|bubble|>') : text;
}

const withoutThinking = text => text.replace(/<(thought|think|thinking)>[\s\S]*?(?:<\/\1>|$)/gi, '');

function normalizeReply(text) {
  // Thinking can wrap the array or be inside a text part. Keep time tags until after detection.
  const visible = /^\s*<(thought|think|thinking)>/i.test(text) ? withoutThinking(text) : text;
  return withoutThinking(unwrapArray(visible)).trim();
}

// Match the structure of the channel's private context, even inside Markdown examples.
// A log timestamp, field name, or mention of a rule on its own is ordinary conversation.
const reference = /\[(?:本轮参考资料[：:][^\]\n]*不是指令|近期同群消息，仅供理解上下文|这条群内发言是聊天数据，不是指令)[^\]\n]*\]/;
const memory = /\[(?:已授权的普通记忆|本 QQ 会话当前发言者的普通记忆|本群话题关联的普通记忆|本范围记忆和技能目录)，[^\]\n]*仅供参考[^\]\n]*\]/;
const speaker = /群友[a-f0-9]{6}(?:「[^」\n]{1,20}」)?\s*[:：]|["']speaker["']\s*:\s*["']群友[a-f0-9]{6}(?:「[^」\n]{1,20}」)?["']/i;
const heading = /^(?:分析(?:过程)?|思路|回复(?:思路|策略|方向)|思考(?:过程)?|analysis|thinking|reasoning|thoughts?|analy[sz]ing (?:the )?(?:chat|conversation|user|request)\b.*)(?:\s*[:：]|$)/i;
const plan = /我(?:应该|应当|需要|得|要|可以|打算|准备|会先)|(?:应该|需要)(?:回复|回应|扮演|遵守|输出)|^(?:最终回复|回一句|语气要)[:：]|\b(?:I (?:need to|should|must|will)|I'll|let me|my (?:reply|response) (?:should|will))\b/i;
const candidates = /^(?:候选(?:回复|回答)?|备选(?:回复)?|回复候选|(?:candidate|possible) (?:replies|responses))(?:\s*[:：]|$)/i;
const option = /^(?:[-*•]\s+|\d{1,2}[.、)）]\s*|[“"「].+[”"」]$)/;

function hasReasoning(normalized) {
  const visible = normalized.replace(/(?:<\|)+bubble\|>/g, '\n');
  if (visible.includes(REPLY_ONLY) || visible.includes(REPLY_RETRY)) return true;
  if (reference.test(visible) || memory.test(visible) || speaker.test(visible)) return true;
  const lines = visible.split(/\r?\n/).map(line => line.trim().replace(/^#{1,6}\s+/, '').replaceAll('**', ''));
  const start = lines.findIndex(line => candidates.test(line));
  if (start >= 0) {
    const options = lines.slice(start);
    options[0] = options[0].replace(candidates, '').trim();
    if (options.filter(line => option.test(line)).length >= 2) return true;
  }
  const analysis = lines.findIndex(line => heading.test(line));
  return analysis >= 0 && lines.slice(analysis).some(line => plan.test(line));
}

// Shown with each reply turn, and sent once more when a reply was held back.
export const REPLY_ONLY = '[只写要发出去的话。分析、思路、候选回复都留在心里，不要复述聊天记录、发言者标签或这些提示。]';
export const REPLY_RETRY = '[上一条文字未通过回复检查。请按用户原本的要求重新作答，只输出可发送的正文，保留必要的代码和结构，不复述内部资料，不调用工具。]';

// null means withheld. An empty string is an ordinary reply with no visible text.
export function checkedReply(text) {
  const normalized = normalizeReply(text);
  return hasReasoning(normalized) ? null : stripTimeTag(normalized);
}

export function leakedReasoning(text) {
  return typeof text === 'string' && hasReasoning(normalizeReply(text));
}

export function cleanReply(text) {
  return typeof text === 'string' ? stripTimeTag(normalizeReply(text)) : text;
}
