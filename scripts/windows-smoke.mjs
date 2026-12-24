import fs from 'node:fs';
import path from 'node:path';
const sample = path.resolve('src/renderer/sample/original.mp4');
class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expr} })()`,
      userGesture: true, awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error');
    }
    return res.result?.value;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}


const t=(await (await fetch('http://127.0.0.1:19515/json/list')).json()).find(x=>x.type==='page');
const c = new CdpClient(t.webSocketDebuggerUrl);
await c.connect();
try {
  await c.send("Page.bringToFront");
  const result = await c.eval(`
const $ = s => document.querySelector(s);
const click = s => $(s).click();
const wait = ms => new Promise(r => setTimeout(r, ms));
const api = window.tkApi;
let info = await api.appInfo();
if (!info.transnetModelExists || !info.ffmpegPath.includes("app.asar.unpacked")) throw Error("wrong environment");
click("#openExampleBtn");
await wait(500);
click("#samplePlay");
await wait(1100);
let times = ["#sampleSource", "#sampleFinal"].map(s => $(s).currentTime);
click("#samplePlay");
click("#sampleShots button:nth-child(3)");
await wait(450);
let seek = ["#sampleSource", "#sampleFinal"].map(s => $(s).currentTime);
let sample = ${JSON.stringify(sample)};
let prepared = await api.media.prepare(sample);
let composed = await api.media.composeFinal({workDir: prepared.workDir, segmentVideos: [sample]});
let output = await api.media.probe(composed.outputPath);
let qc = await api.media.l0qc({videoPath: composed.outputPath, opts: {expectedDuration: 9, expectedAspect: "9:16", expectSpeech: false}});
if (info.version !== ${JSON.stringify(JSON.parse(fs.readFileSync("package.json")).version)} || !times.every(t => t > 0.1) || !seek.every(t => Math.abs(t - 6) < 0.2) || prepared.shots.detector !== "transnetv2-onnx" || prepared.shots.cuts.join(",") !== "3,6" || Math.abs(output.durationSec - 9) > 0.2 || !output.hasAudio || !qc.passed) throw Error(JSON.stringify({info, times, seek, shots: prepared.shots, output, qc}));
return {version: info.version, play: times, seek, shots: prepared.shots, output, qc: qc.passed};
`);
  if (!result?.qc) throw Error('Missing test result');
  console.log(JSON.stringify(result, null, 2));
} finally {
  c.close();
}
