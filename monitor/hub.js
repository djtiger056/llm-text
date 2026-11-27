/**
 * SSE 广播。大屏只保持一条连接，服务端推 probe / state / incident，
 * 断线由浏览器的 EventSource 自动重连（retry 5s）。
 */
const clients = new Set();

export function addClient(res) {
  clients.add(res);
  res.on('close', () => clients.delete(res));
  res.on('error', () => clients.delete(res));
}

export function broadcast(type, data) {
  if (!clients.size) return;
  let payload;
  try {
    payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  } catch {
    return;
  }
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

export function clientCount() {
  return clients.size;
}

export function closeAll() {
  for (const res of clients) {
    try { res.end(); } catch { /* 已断开 */ }
  }
  clients.clear();
}
