import { learningKey } from './learning-store.mjs';

// One label per group member, wherever the model sees who said or did something: the stored
// chat turn, recent group lines, @mentions and memory rows. It comes from the memory subject
// (the first 16 hex of learningKey(member id)), so a memory row and a chat line about the same
// person carry the same label, and the raw platform id never reaches the model.
export const GROUP_SUBJECT = 'group';
export const memorySubject = (id) => learningKey(id).slice(0, 16);
export const tagForSubject = (subject) => typeof subject === 'string' && /^[a-f0-9]{16}$/.test(subject)
  ? `群友${subject.slice(0, 6)}` : '';
export const memberTag = (id) => typeof id === 'string' && id ? tagForSubject(memorySubject(id)) : '';
// A nickname the platform sent, cleaned so it cannot pose as a label or break the line format.
export const cleanName = (name) => typeof name === 'string'
  ? name.replace(/[\x00-\x1f\u2028\u2029「」\[\]【】<>]/g, '').trim().slice(0, 20) : '';
export const labelWithName = (tag, name) => {
  const clean = cleanName(name);
  return tag && clean ? `${tag}「${clean}」` : tag || clean;
};
export const memberLabel = (id, name) => labelWithName(memberTag(id), name);
// "群友a1b2c3", "群友a1b2c3「阿明」", or a raw 16-hex memory subject, back to the subject.
export function subjectForToken(token) {
  if (typeof token !== 'string') return '';
  const value = token.trim();
  if (/^[a-f0-9]{16}$/.test(value)) return value;
  const tag = /^群友([a-f0-9]{6})(?:「[^」]*」)?$/.exec(value);
  return tag ? tag[1] : '';
}
// subjectForToken gives 6 hex for a tag; a subject matches when it starts with them.
export const tokenMatches = (token, subject) => {
  const key = subjectForToken(token);
  return Boolean(key) && typeof subject === 'string' && subject.startsWith(key);
};

export const SPEAKER_TAG_NOTE = '[群聊里每条用户消息在时间后面先写发言者标签（「群友」加六位编号，后面「」里是对方的群昵称，如有），近期群消息的 speaker、@ 提到的人和记忆里的对象用的是同一种标签。同一个标签就是同一个人，不同标签是不同的人：谁说的、谁做的、讲的是谁，都按标签对上，别把一个人的事安到另一个人身上。标签只是给你分人用的，回复时叫昵称或直接说，别念编号。]';
