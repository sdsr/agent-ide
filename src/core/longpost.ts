// A POST that waits for its answer as long as it takes. Node's fetch gives up when no answer has begun after five
// minutes, and an AI on the user's own computer often needs longer for one: it sends nothing until the answer is whole.
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

export function postJson(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal, redirects = 3): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const to = new URL(url);
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = (to.protocol === 'https:' ? https : http).request(
      to,
      { method: 'POST', headers: { ...headers, 'Accept-Encoding': 'gzip, deflate, br', 'Content-Length': data.length }, signal, agent: false },
      (res) => {
        const status = res.statusCode ?? 0;
        const next = res.headers.location;
        if ((status === 307 || status === 308) && next && redirects > 0) {
          res.resume();
          const there = new URL(next, to);
          // The key goes to the address the user entered, not to wherever that one points.
          const same = there.origin === to.origin;
          const kept = same ? headers : Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'authorization'));
          postJson(there.href, kept, body, signal, redirects - 1).then(resolve, reject);
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('error', reject);
        res.on('end', () => {
          try {
            resolve({ status, text: unpack(Buffer.concat(chunks), res.headers['content-encoding']).toString('utf8') });
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    // The connection is quiet while the model works; this keeps a router on the way from dropping it.
    req.setSocketKeepAlive(true, 30_000);
    req.on('error', (e: any) => reject(signal?.aborted ? e : new Error(`API 주소(${to.origin})에 연결하지 못했어요: ${reason(e)}`)));
    req.end(data);
  });
}

function reason(e: any): string {
  const code = e?.code ?? e?.errors?.[0]?.code;
  if (code === 'ECONNREFUSED') return '그 주소에서 도는 서버가 없어요. 로컬 AI라면 켜져 있는지 확인해 주세요.';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '주소를 찾을 수 없어요. 주소와 인터넷 연결을 확인해 주세요.';
  if (code === 'ECONNRESET') return '답이 오기 전에 연결이 끊겼어요.';
  return String(e?.message || code || e);
}

function unpack(b: Buffer, encoding: string | undefined): Buffer {
  switch ((encoding ?? '').trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return zlib.gunzipSync(b);
    case 'br':
      return zlib.brotliDecompressSync(b);
    case 'deflate':
      return zlib.inflateSync(b);
  }
  return b;
}
