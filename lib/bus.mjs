// In-process pub/sub for Server-Sent Events.
const subs = new Map(); // channel -> Set(res)

export function subscribe(channel, res) {
  if (!subs.has(channel)) subs.set(channel, new Set());
  subs.get(channel).add(res);
  return () => subs.get(channel)?.delete(res);
}

export function publish(channel, event, data) {
  const set = subs.get(channel);
  if (!set?.size) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) { try { res.write(payload); } catch { set.delete(res); } }
}
