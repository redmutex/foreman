// Tells the board that something needs attention: desktop notifications (through the dashboard's event stream)
// and, if configured, a webhook (ntfy, Slack, Discord or plain JSON).
import { setting } from './db.mjs';
import { publish } from './bus.mjs';

const clip = (s, n) => { const t = String(s ?? '').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

export function buildRequest({ event, title, text, link }) {
  const base = setting('public_url').replace(/\/+$/, '');
  const url = base ? `${base}/${link}` : '';
  const format = setting('notify_format');
  const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const line = `*${title}*${text ? `\n${text}` : ''}${url ? `\n${url}` : ''}`;
  if (format === 'slack') return post({ text: line });
  if (format === 'discord') return post({ content: clip(line.replace(/^\*(.*)\*/, '**$1**'), 1900), allowed_mentions: { parse: [] } });
  if (format === 'json') return post({ event, title, text, url });
  const headers = { Title: `=?UTF-8?B?${Buffer.from(title).toString('base64')}?=`, Tags: event };   // ntfy; header values must be ASCII
  if (url) headers.Click = url;
  return { method: 'POST', headers, body: text || title };
}

// Throws when the webhook can't be reached or refuses the message.
export async function sendWebhook(msg) {
  let res;
  try { res = await fetch(setting('notify_url'), { ...buildRequest(msg), signal: AbortSignal.timeout(10_000) }); }
  catch (e) { throw new Error(`could not reach the webhook: ${e.cause?.code || e.name}`); }
  if (!res.ok) throw new Error(`the webhook answered ${res.status} ${res.statusText}`.trim());
}

// link is a dashboard hash such as '#/issue/FM-12'.
export function notify(event, title, text = '', link = '#/') {
  if (!setting('notify_events').split(',').includes(event)) return;
  const msg = { event, title: clip(title, 150), text: clip(text, 500), link };
  publish('global', 'notify', msg);
  if (setting('notify_url')) sendWebhook(msg).catch(e => console.error('notification not sent:', e.message));   // never logs the address
}
