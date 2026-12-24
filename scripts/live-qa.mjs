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
const acct = JSON.parse(process.env.TK_LIVE);
for (const value of [acct.email,acct.password]) console.log('::add-mask::'+value);
const prefix='winqa51512251_'+acct.key;
let stage='login';
try {
  const run = expr => c.eval('const api=window.tkApi;'+expr);
  const login = await run('const r=await api.cloud.login('+JSON.stringify(acct.email)+','+JSON.stringify(acct.password)+');return r.user.id');
  if(login!==acct.uid) throw Error('account mismatch');
  async function balance() {
    const b=await run('const {user:u}=await api.cloud.me();return [u.balance_credits,u.frozen_credits]');
    console.log(stage,'available/frozen',b);
    return b;
  }
  await balance();
  stage='prepare';
  await run('window.qa=await api.media.prepare('+JSON.stringify(sample)+')');
  stage='analysis';
  const task=await run(`const {prep:p,shots,sourceHash}=window.qa;
    const t=await api.cloud.submitPack({...p,requestId:'${prefix}_analysis',sourceHash,
      tier:'efficiency',durationSec:p.probe.durationSec,aspectRatio:'9:16',cuts:shots.cuts,
      productImagePaths:[],swapProductName:'',swapProductNote:'',targetLanguage:'follow'});
    return t.task_id`);
  for(let i=0;i<150;i++){
    const result=await run(`const t=await api.cloud.getTask(${JSON.stringify(task)});return [t.status,t.progress,t.output?.ref_jobs?.length,Object.keys(t.output||{})]`);
    if(i%6===0||result[0]==='succeeded') console.log('Analysis',result);
    if(result[0]==='succeeded'&&result[3].length) break;
    if(['failed','cancelled'].includes(result[0])||i===149) throw Error('analysis failure');
    await new Promise(r=>setTimeout(r,5000));
  }
  await balance();
  stage='image';
  const img=await run(`const q=window.qa;
    q.img=await api.providers.generateImage({modelKey:'haoge-official-image::official-img-2k',
    prompt:'一只简约的无标识绿色随行杯，放在暖白色摄影棚桌面，侧面柔和自然光，竖屏产品摄影，无人物无文字。',
    aspectRatio:'9:16',refImagePaths:[q.prep.firstFramePath],workDir:q.workDir,filename:'qa.png',requestId:'${prefix}_image'});
    return q.img.localPath`);
  console.log('Image bytes',fs.statSync(img).size);
  await balance();
  stage='video';
  const video=await run(`const q=window.qa;
    q.video=await api.providers.generateVideo({modelKey:'haoge-official-video::official-h3-768p',
    prompt:'<Picture 1> 绿色随行杯静置于暖白色桌面，镜头缓慢推近，柔和侧光变化，单一连续镜头，无人物无文字，完全静音，无音乐无旁白无音效。',
    duration:5,aspectRatio:'9:16',refImagePaths:[q.img.localPath],refOssKeys:[q.img.ossKey],
    workDir:q.workDir,filename:'qa.mp4',requestId:'${prefix}_video'});
    return q.video.localPath`);
  console.log('Video bytes',fs.statSync(video).size);
  stage='compose';
  const out=await run(`const q=window.qa;const raw=await api.media.probe(q.video.localPath);
    const final=await api.media.composeFinal({workDir:q.workDir,segmentVideos:[q.video.localPath]});
    const meta=await api.media.probe(final.outputPath);
    const qc=await api.media.l0qc({videoPath:final.outputPath,opts:{expectedDuration:5,expectedAspect:'9:16',expectSpeech:false}});
    return {raw,meta,passed:qc.passed,issues:qc.issues?.map(x=>x.code)}`);
  console.log(JSON.stringify(out));
  const b=await balance();
  if(!out.passed||Math.abs(out.meta.durationSec-5)>0.5||b[0]!==0||b[1]!==0) throw Error('output or settlement mismatch');
  console.log('PAID E2E PASS');
} catch(e) {
  const msg=String(e).replace(/https?:\S+/g,'[url]').replace(/[A-Za-z0-9_=-]{22,}/g,'[id]').split('\n')[0].slice(0,180);
  console.error('Stage',stage,msg);process.exitCode=1;
} finally {
  await c.eval('await window.tkApi.cloud.logout()').catch(()=>{});
  c.close();
}
