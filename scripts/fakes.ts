// Stand-ins for what connecting an AI or GitHub would reach over the internet, for tests: an npm registry on this
// computer with made-up packages, and a gh.exe that logs in when it is told to.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

function tar(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(`package/${name}`, 0);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\x0000', 257);
    h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

/**
 * packages: { name: { version, bin, files } }, changed freely while it runs. `delay` holds a package's file back that
 * long (ms). npm finds it through npm_config_registry.
 */
export async function fakeNpm(packages: Record<string, any>, opts: { delay?: number } = {}) {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url!.split('?')[0]);
    hits.push(url);
    const file = url.endsWith('.tgz');
    const name = file ? url.slice(1, url.indexOf('/-/')) : url.slice(1);
    const p = packages[name];
    if (!p) {
      res.statusCode = 404;
      return res.end('{"error":"not found"}');
    }
    const manifest = { name, version: p.version, bin: p.bin };
    const tgz = tar({ 'package.json': JSON.stringify(manifest), ...p.files });
    if (file) return void setTimeout(() => res.end(tgz), opts.delay ?? 0);
    const dist = { tarball: `${base()}${name}/-/x-${p.version}.tgz`, integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}` };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name, 'dist-tags': { latest: p.version }, versions: { [p.version]: { ...manifest, dist } } }));
  });
  const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: base(), hits, close: () => (server.closeAllConnections(), server.close()) };
}

/**
 * Builds gh.exe into `bin`. It keeps its state in the folder FAKE_GH: `auth login` prints a one-time code and waits
 * for the file "answer" ("ok" or anything else); after "ok" it is logged in as octo-tester. calls.txt has each call.
 */
export function buildFakeGh(bin: string): void {
  mkdirSync(bin, { recursive: true });
  const src = path.join(bin, 'gh.cs');
  writeFileSync(
    src,
    `using System; using System.IO; using System.Threading;
class G { static int Main(string[] a) {
  Console.OutputEncoding = new System.Text.UTF8Encoding(false);
  string dir = Environment.GetEnvironmentVariable("FAKE_GH"), all = string.Join(" ", a), who = Path.Combine(dir, "in.txt"), answer = Path.Combine(dir, "answer");
  File.AppendAllText(Path.Combine(dir, "calls.txt"), all + "\\n");
  bool logged = File.Exists(who);
  if (all == "--version") { Console.WriteLine("gh version 2.0.0 (fake)"); return 0; }
  if (all.StartsWith("auth login")) {
    Console.Error.WriteLine("\\n! First copy your one-time code: ABCD-1234");
    Console.Error.WriteLine("Open this URL to continue in your web browser: https://github.com/login/device");
    while (!File.Exists(answer)) Thread.Sleep(50);
    Thread.Sleep(50); string t = File.ReadAllText(answer); File.Delete(answer);
    if (t != "ok") { Console.Error.WriteLine("failed to authenticate via web browser: access_denied"); return 1; }
    File.WriteAllText(who, "octo-tester"); return 0;
  }
  if (all.StartsWith("auth status")) { if (logged) Console.WriteLine("github.com\\n  Logged in to github.com account octo-tester (keyring)"); return logged ? 0 : 1; }
  if (all.StartsWith("auth git-credential get")) { if (logged) Console.Write("protocol=https\\nhost=github.com\\nusername=octo-tester\\npassword=made-up-token\\n"); return logged ? 0 : 1; }
  if (all == "api user") { if (logged) Console.WriteLine("{\\"login\\":\\"octo-tester\\",\\"id\\":1234,\\"name\\":\\"테스트 사용자\\"}"); return logged ? 0 : 1; }
  return 1;
} }`,
  );
  const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(csc, ['/nologo', '/codepage:65001', `/out:${path.join(bin, 'gh.exe')}`, src], { stdio: 'ignore' });
}
