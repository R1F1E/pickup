import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const edge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
const outDir = join(root, 'dist', 'browser-verify');
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

async function writeTone(file) {
  const rate = 48000;
  const frames = rate * 4;
  const dataBytes = frames * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.45 * 32767);
    buf.writeInt16LE(sample, 44 + i * 4);
    buf.writeInt16LE(sample, 46 + i * 4);
  }
  await writeFile(file, buf);
}

function serve() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    if (rel.includes('..')) {
      res.writeHead(400).end();
      return;
    }
    try {
      const body = await readFile(join(root, rel));
      res.writeHead(200, { 'content-type': types[extname(rel)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let next = 0;
  const pending = new Map();
  const dialogs = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Page.javascriptDialogOpening') {
      dialogs.push(message.params.message);
      ws.send(JSON.stringify({ id: ++next, method: 'Page.handleJavaScriptDialog', params: { accept: true } }));
    }
  });
  function send(method, params = {}) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression, awaitPromise = false) {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''));
    }
    return result.result.value;
  }
  return { ws, send, evaluate, dialogs };
}

async function click(cdp, selector) {
  const point = await cdp.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, text: node.textContent };
  })()`);
  if (!point) throw new Error('missing ' + selector);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  return point;
}

async function waitFor(cdp, expression, timeout, label) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await cdp.evaluate(expression);
    if (last) return last;
    await sleep(120);
  }
  throw new Error('timeout: ' + label + ' last=' + JSON.stringify(last));
}

async function exportFormat(cdp, format) {
  await cdp.evaluate(`document.querySelector('#exportOpen').click()`);
  await waitFor(cdp, `!!document.querySelector('#exportDialog[open]')`, 3000, 'export dialog');
  await click(cdp, `[data-format="${format}"]`);
  const name = await waitFor(
    cdp,
    `(() => {
      const link = document.querySelector('#exportFile');
      return link && !link.hidden && link.href ? link.download : '';
    })()`,
    30000,
    format + ' export'
  );
  const dataUrl = await cdp.evaluate(`(async () => {
    const blob = await fetch(document.querySelector('#exportFile').href).then((response) => response.blob());
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
  })()`, true);
  const decoded = await cdp.evaluate(`(async () => {
    const blob = await fetch(document.querySelector('#exportFile').href).then((response) => response.blob());
    const audio = new AudioContext();
    const buffer = await audio.decodeAudioData(await blob.arrayBuffer());
    const channel = buffer.getChannelData(0);
    let energy = 0;
    const step = Math.max(1, Math.floor(channel.length / 20000));
    let count = 0;
    for (let i = 0; i < channel.length; i += step) {
      energy += channel[i] * channel[i];
      count++;
    }
    return {
      duration: buffer.duration,
      sampleRate: buffer.sampleRate,
      channels: buffer.numberOfChannels,
      rms: Math.sqrt(energy / count),
    };
  })()`, true);
  await cdp.evaluate(`document.querySelector('#exportDialog').close()`);
  return { name, dataUrl, decoded };
}

const temp = await mkdtemp(join(tmpdir(), 'pickup-verify-'));
const tone = join(temp, 'tone.wav');
await writeTone(tone);
await mkdir(outDir, { recursive: true });
const server = await serve();
const { port } = server.address();
const browser = spawn(edge, [
  '--headless=new',
  '--remote-debugging-port=9333',
  '--remote-allow-origins=*',
  `--user-data-dir=${join(temp, 'edge')}`,
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  '--no-first-run',
  '--disable-gpu',
  `http://127.0.0.1:${port}/index.html`,
], { stdio: 'ignore' });

let cdp;
try {
  let page;
  for (let i = 0; i < 50; i++) {
    try {
      const list = await fetch('http://127.0.0.1:9333/json/list').then((response) => response.json());
      page = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
      if (page) break;
    } catch {}
    await sleep(200);
  }
  if (!page) throw new Error('Edge 调试端口没有页面');
  cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Page.reload', { ignoreCache: true });
  await waitFor(cdp, `!!document.querySelector('#rec')`, 10000, 'home record button');
  await cdp.evaluate(`(() => {
    window.__alerts = [];
    window.alert = (message) => { window.__alerts.push(String(message)); };
    window.__starts = [];
    const original = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when, offset) {
      window.__starts.push({
        when,
        offset: offset || 0,
        current: this.context.currentTime,
        duration: this.buffer ? this.buffer.duration : null,
      });
      return original.apply(this, arguments);
    };
  })()`);
  const before = await cdp.evaluate(`document.querySelector('#app').dataset.recording || ''`);
  await click(cdp, '#rec');
  await waitFor(cdp, `document.querySelector('#app').dataset.recording === 'true'`, 8000, 'one tap record');
  await sleep(2200);
  const clock = await cdp.evaluate(`document.querySelector('output').textContent`);
  await click(cdp, '#rec');
  await waitFor(cdp, `!!document.querySelector('#rename') && document.querySelector('#app').dataset.recording !== 'true'`, 8000, 'studio after stop');
  const first = await cdp.evaluate(`JSON.parse(localStorage.getItem('shiyin-prototype'))[0]`);
  await click(cdp, '#add');
  await waitFor(cdp, `document.querySelectorAll('.lane').length === 2`, 3000, 'second track');
  await click(cdp, '#rec');
  await waitFor(cdp, `document.querySelector('#app').dataset.recording === 'true'`, 8000, 'overdub record');
  await waitFor(cdp, `window.__starts.length > 0`, 8000, 'aligned playback start');
  await sleep(900);
  await click(cdp, '#rec');
  await waitFor(cdp, `document.querySelector('#app').dataset.recording !== 'true' && !!document.querySelector('#exportOpen')`, 8000, 'overdub stop');
  const project = await cdp.evaluate(`JSON.parse(localStorage.getItem('shiyin-prototype'))[0]`);
  const starts = await cdp.evaluate(`window.__starts`);
  const alerts = await cdp.evaluate(`window.__alerts`);
  const wav = await exportFormat(cdp, 'wav');
  const mp3 = await exportFormat(cdp, 'mp3');
  const wavBytes = Buffer.from(wav.dataUrl.split(',')[1], 'base64');
  const mp3Bytes = Buffer.from(mp3.dataUrl.split(',')[1], 'base64');
  await writeFile(join(outDir, 'pickup-export.wav'), wavBytes);
  await writeFile(join(outDir, 'pickup-export.mp3'), mp3Bytes);
  const clips = project.tracks.map((track) => track.map((clip) => ({ at: clip.at, len: clip.len, audio: Boolean(clip.audio) })));
  const result = {
    oneTap: { before, clock, alerts },
    firstProjectTracks: first.tracks.length,
    clips,
    overdubStarts: starts,
    longestSeconds: Math.max(...project.tracks.flat().map((clip) => clip.len)) * 2,
    wav: { name: wav.name, ...wav.decoded, bytes: wavBytes.length },
    mp3: { name: mp3.name, ...mp3.decoded, bytes: mp3Bytes.length },
    dialogs: cdp.dialogs,
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  browser.kill('SIGKILL');
  server.close();
  cdp?.ws.close();
  await rm(temp, { recursive: true, force: true });
}
