import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { CloudApiClient } from '../main/services/cloudApi';
import { analysisKeys, fingerprint } from '../main/services/analysisKeys';

test('analysis cache follows file contents, ordered products and analysis settings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-'));
  try {
    const files = ['a', 'b', 'copy'].map(name => path.join(dir, name));
    files.forEach((file, i) => fs.writeFileSync(file, i === 1 ? 'other' : 'same'));
    const args = { sourceHash: await fingerprint(files[0]), tier: 'quality', aspectRatio: '9:16',
      cuts: [2], swapProductName: '鞋', swapProductNote: '' };
    const a = await analysisKeys(args, files.slice(0, 2));
    assert.deepEqual(a, await analysisKeys({ ...args, sourceHash: await fingerprint(files[2]) }, [files[2], files[1]]));
    const b = await analysisKeys(args, [files[1], files[0]]);
    assert.equal(a?.source_key, b?.source_key);
    assert.notEqual(a?.plan_key, b?.plan_key);
    for (const change of [{ tier: 'efficiency' }, { cuts: [] }, { targetLanguage: 'en' }, { sourceHash: await fingerprint(files[1]) }])
      assert.notEqual(a?.source_key, (await analysisKeys({ ...args, ...change }, []))?.source_key);
  } finally { fs.rmSync(dir, { recursive: true }); }
});
import { compileAndPrecheckStoryboard } from '../main/services/compilerBridge';
import {
  buildFullContactSheetFilter,
  buildHookContactSheetFilter,
  checkAndPadWhiteBg,
  classifyAspectRatio,
  cleanWhiteBgPixels,
  composeFinalVideo,
  extractFrameAtSec,
  prepareLocalMedia,
  probeMedia,
  runL0DeterministicQc,
} from '../main/services/ffmpeg';
import { buildSrtFromAudioTimeline, exportJianyingDraft } from '../main/services/jianyingExport';
import { getFfmpegPath } from '../main/services/paths';
import { OFFICIAL_VIDEO_KEY, ProviderRegistry } from '../main/services/providers';
import { ProjectStore, type ProjectRecord } from '../main/services/projectStore';
import { analysisCost, shouldKeepRequestId, studioStatus, syncSelection } from '../shared/studio';
import { createSemaphore, resolveVideoConcurrency, runReferenceBatch, runWithConcurrency } from '../shared/concurrency';

test('serial reference mode finishes each image before starting the next', async () => {
  const files: Record<number, string> = {};
  await runReferenceBatch([1, 2, 3, 4].map(index => ({ index })), files, async ({ index }) => {
    assert.equal(Object.keys(files).length, index - 1);
    await Promise.resolve();
    files[index] = String(index);
  }, () => {}, undefined, 1);
  assert.equal(Object.keys(files).length, 4);
});
import {
  assembleProductSwapWhiteEditInputs,
  isWhiteBgRefJobMode,
  selectMatchedProductImages,
} from '../shared/refInputs';

const execFileAsync = promisify(execFile);

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function createSampleImage(destPath: string, color: string, centerColor?: string): Promise<string> {
  const vf = centerColor
    ? `drawbox=x=iw/4:y=ih/4:w=iw/2:h=ih/2:color=${centerColor}:t=fill`
    : 'null';
  await execFileAsync(getFfmpegPath(), [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:s=200x200:d=1`,
    '-vf',
    vf,
    '-frames:v',
    '1',
    destPath,
  ]);
  return destPath;
}

async function createSampleVideo(
  destPath: string,
  opts: { color: string; durationSec: number; silentAudio?: boolean },
): Promise<string> {
  const audioSrc = opts.silentAudio ? 'anullsrc=r=44100:cl=stereo' : 'sine=frequency=440:sample_rate=44100';
  await execFileAsync(getFfmpegPath(), [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${opts.color}:s=360x640:r=25:d=${opts.durationSec}`,
    '-f',
    'lavfi',
    '-i',
    audioSrc,
    '-t',
    String(opts.durationSec),
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    destPath,
  ]);
  return destPath;
}

interface RecordedReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}

async function startMockServer(
  handler: (req: RecordedReq, res: http.ServerResponse, baseUrl: string) => void,
): Promise<{ baseUrl: string; requests: RecordedReq[]; close: () => Promise<void> }> {
  const requests: RecordedReq[] = [];
  let baseUrl = '';
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rec: RecordedReq = {
        method: req.method || 'GET',
        url: req.url || '/',
        headers: req.headers,
        bodyText: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(rec);
      handler(rec, res, baseUrl);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('CloudApiClient auto-refreshes expired access token on 401 and persists state', async () => {
  let meCalls = 0;
  let refreshCalls = 0;
  const mock = await startMockServer((req, res) => {
    if (req.url === '/v1/me') {
      meCalls += 1;
      if (req.headers.authorization === 'Bearer expired_token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'token expired' }));
        return;
      }
      if (req.headers.authorization === 'Bearer fresh_token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ user: { email: 'test@example.com', balance_credits: 500 } }));
        return;
      }
    }
    if (req.url === '/v1/auth/refresh') {
      refreshCalls += 1;
      const body = JSON.parse(req.bodyText || '{}') as { refresh_token?: string };
      assert.equal(body.refresh_token, 'rt_valid');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'fresh_token', refresh_token: 'rt_rotated' }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const persistedStates: Array<{ accessToken: string; refreshToken: string }> = [];
    const client = new CloudApiClient(mock.baseUrl);
    client.setState({ accessToken: 'expired_token', refreshToken: 'rt_valid', email: 'test@example.com' });
    client.setOnStateChange((st) => persistedStates.push({ accessToken: st.accessToken, refreshToken: st.refreshToken }));

    const me = (await client.getMe()) as { user: { email: string; balance_credits: number } };
    assert.equal(me.user.email, 'test@example.com');
    assert.equal(me.user.balance_credits, 500);
    assert.equal(meCalls, 2);
    assert.equal(refreshCalls, 1);
    assert.equal(client.getState().accessToken, 'fresh_token');
    assert.equal(client.getState().refreshToken, 'rt_rotated');
    assert.equal(persistedStates.length, 1);
  } finally {
    await mock.close();
  }
});

test('ProviderRegistry defaults to 768p official video, removes 1080p tier, and testConnection rejects HTTP 404', async () => {
  const dir = makeTmpDir('tk-prov-404-');
  const mock = await startMockServer((req, res) => {
    if (req.url === '/models') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const reg = new ProviderRegistry(dir, { pollIntervalMs: 10 });
    const st = reg.load();
    assert.equal(st.activeVideoKey, OFFICIAL_VIDEO_KEY);
    assert.ok(OFFICIAL_VIDEO_KEY.includes('768p'));
    const officialVideo = st.providers.find((p) => p.id === 'haoge-official-video')!;
    assert.deepEqual(
      officialVideo.models.map((m) => m.id),
      ['official-h3-768p'],
    );

    st.activeVideoKey = 'haoge-official-video::official-h3-1080p';
    reg.save(st);
    assert.equal(reg.load().activeVideoKey, OFFICIAL_VIDEO_KEY);

    const openai = st.providers.find((p) => p.id === 'vendor-img-openai')!;
    openai.baseUrl = mock.baseUrl;
    openai.apiKey = 'sk-test';
    reg.save(st);

    const cloud = new CloudApiClient(mock.baseUrl);
    const res = await reg.testConnection('vendor-img-openai', cloud);
    assert.equal(res.ok, false);
    assert.equal(res.status, 404);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ProviderRegistry supports official DashScope/Volc image and MiniMax/Seedance/DashScope/Kling/GoogleVeo/ComfyUI video protocols', async () => {
  const dir = makeTmpDir('tk-prov-all-');
  const ref1 = await createSampleImage(path.join(dir, 'ref1.png'), 'white', 'red');
  const ref2 = await createSampleImage(path.join(dir, 'ref2.png'), 'blue', 'yellow');
  const fakePng = fs.readFileSync(ref1);
  const fakeMp4 = Buffer.from('FAKE_MP4_PAYLOAD_OK');

  const mock = await startMockServer((req, res, baseUrl) => {
    if (req.url === '/media/out.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fakePng);
      return;
    }
    if (req.url === '/media/out.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(fakeMp4);
      return;
    }

    // 1. DashScope Multimodal Image
    if (req.url === '/services/aigc/multimodal-generation/generation' && req.method === 'POST') {
      const body = JSON.parse(req.bodyText) as {
        input?: { messages?: Array<{ content?: Array<{ image?: string; text?: string }> }> };
      };
      const items = body.input?.messages?.[0]?.content || [];
      assert.ok(items.some((x) => x.image?.startsWith('data:image/png;base64,')));
      assert.ok(items.some((x) => x.text === 'extract white bg'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ output: { choices: [{ message: { content: [{ image: `${baseUrl}/media/out.png` }] } }] } }));
      return;
    }

    // 2. Volc Image
    if (req.url === '/images/generations' && req.method === 'POST') {
      const body = JSON.parse(req.bodyText) as { image?: string[] };
      assert.equal(Array.isArray(body.image), true);
      assert.equal(body.image?.length, 2);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: fakePng.toString('base64') }] }));
      return;
    }

    // 3. MiniMax Async Video
    if (req.url === '/video_generation' && req.method === 'POST') {
      const body = JSON.parse(req.bodyText) as { first_frame_image?: string; subject_reference?: Array<{ image: string[] }> };
      assert.ok(body.first_frame_image?.startsWith('data:image/png;base64,'));
      assert.equal(body.subject_reference?.[0]?.image?.length, 2);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ task_id: 'mm_task_1', base_resp: { status_code: 0 } }));
      return;
    }
    if (req.url === '/query/video_generation?task_id=mm_task_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'Success', file_id: 'mm_file_1' }));
      return;
    }
    if (req.url === '/files/retrieve?file_id=mm_file_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ file: { download_url: `${baseUrl}/media/out.mp4` } }));
      return;
    }

    // 4. Volc Seedance v2 Video
    if (req.url === '/contents/generations/tasks' && req.method === 'POST') {
      const body = JSON.parse(req.bodyText) as { content?: Array<{ type: string }> };
      assert.equal(body.content?.filter((c) => c.type === 'image_url').length, 2);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'sd_task_1' }));
      return;
    }
    if (req.url === '/contents/generations/tasks/sd_task_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'succeeded', content: { video_url: `${baseUrl}/media/out.mp4` } }));
      return;
    }

    // 5. DashScope Async Video
    if (req.url === '/services/aigc/video-generation/video-synthesis' && req.method === 'POST') {
      assert.equal(req.headers['x-dashscope-async'], 'enable');
      const body = JSON.parse(req.bodyText) as { input?: { img_url?: string } };
      assert.ok(body.input?.img_url?.startsWith('data:image/png;base64,'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ output: { task_id: 'ds_vid_1' } }));
      return;
    }
    if (req.url === '/tasks/ds_vid_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ output: { task_status: 'SUCCEEDED', video_url: `${baseUrl}/media/out.mp4` } }));
      return;
    }

    // 6. Kling Async Video
    if (req.url === '/videos/image2video' && req.method === 'POST') {
      const body = JSON.parse(req.bodyText) as { image?: string; image_tail?: string };
      assert.ok(body.image && !body.image.startsWith('data:'));
      assert.ok(body.image_tail && !body.image_tail.startsWith('data:'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { task_id: 'kl_1' } }));
      return;
    }
    if (req.url === '/videos/image2video/kl_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { task_status: 'succeed', task_result: { videos: [{ url: `${baseUrl}/media/out.mp4` }] } } }));
      return;
    }

    // 7. Google Veo Long-Running Op
    if (req.url === '/models/veo-3-generate:predictLongRunning' && req.method === 'POST') {
      assert.equal(req.headers['x-goog-api-key'], 'key-veo');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'operations/veo_op_1' }));
      return;
    }
    if (req.url === '/operations/veo_op_1') {
      assert.equal(req.headers['x-goog-api-key'], 'key-veo');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        done: true,
        response: { generateVideoResponse: { generatedSamples: [{ video: { uri: `${baseUrl}/media/out.mp4` } }] } },
      }));
      return;
    }

    // 8. ComfyUI Video with nodeOut.videos
    if (req.url === '/upload/image' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'uploaded_ref.png' }));
      return;
    }
    if (req.url === '/prompt' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: 'comfy_1' }));
      return;
    }
    if (req.url === '/history/comfy_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ comfy_1: { outputs: { '42': { videos: [{ filename: 'out.mp4', type: 'output' }] } } } }));
      return;
    }
    if (req.url?.startsWith('/view?')) {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(fakeMp4);
      return;
    }

    res.writeHead(404);
    res.end(`unhandled ${req.method} ${req.url}`);
  });

  try {
    const reg = new ProviderRegistry(dir, { pollIntervalMs: 10 });
    const cloud = new CloudApiClient(mock.baseUrl);
    const dummyUpload = async (): Promise<string> => 'unused';
    const workflowJson = path.join(dir, 'wf.json');
    fs.writeFileSync(workflowJson, JSON.stringify({ '18': { inputs: { prompt: '', duration: 5 } }, '10': { inputs: { image: '' } } }));

    // Helper to activate a provider & point at mock server
    const useProvider = (id: string, modelId: string, apiKey = 'sk-test'): void => {
      const st = reg.load();
      const p = st.providers.find((x) => x.id === id)!;
      p.baseUrl = mock.baseUrl;
      p.apiKey = apiKey;
      if (p.engineType === 'comfyui') p.workflowPath = workflowJson;
      if (p.category === 'image') st.activeImageKey = `${id}::${modelId}`;
      else st.activeVideoKey = `${id}::${modelId}`;
      reg.save(st);
    };

    useProvider('vendor-img-dashscope', 'qwen-image-edit');
    const dsImg = await reg.generateImage({
      cloud,
      uploadImageCached: dummyUpload,
      prompt: 'extract white bg',
      aspectRatio: '9:16',
      refImagePaths: [ref1],
      workDir: dir,
      filename: 'ds.png',
    });
    assert.equal(dsImg.sizeBytes, fakePng.length);

    useProvider('vendor-img-volc', 'seedream-3.0');
    const volcImg = await reg.generateImage({
      cloud,
      uploadImageCached: dummyUpload,
      prompt: 'volc edit',
      aspectRatio: '9:16',
      refImagePaths: [ref1, ref2],
      workDir: dir,
      filename: 'volc.png',
    });
    assert.equal(volcImg.sizeBytes, fakePng.length);

    const videoCases: Array<[string, string, string]> = [
      ['vendor-vid-minimax', 'MiniMax-Hailuo-H3', 'sk-mm'],
      ['vendor-vid-volc', 'seedance-2.5', 'sk-volc'],
      ['vendor-vid-dashscope', 'wan-3.0-i2v', 'sk-ds'],
      ['vendor-vid-kling', 'kling-v2-master', 'sk-kl'],
      ['vendor-vid-google', 'veo-3-generate', 'key-veo'],
      ['workflow-vid-comfyui', 'comfy-minimax', ''],
    ];

    for (const [pid, mid, key] of videoCases) {
      useProvider(pid, mid, key);
      const out = await reg.generateVideo({
        cloud,
        uploadImageCached: dummyUpload,
        prompt: 'test video prompt',
        duration: 8,
        aspectRatio: '9:16',
        refImagePaths: [ref1, ref2],
        workDir: dir,
        filename: `${pid}.mp4`,
      });
      assert.equal(out.sizeBytes, fakeMp4.length, `video size mismatch for ${pid}`);
      assert.equal(fs.readFileSync(out.localPath).toString('utf8'), fakeMp4.toString('utf8'));
    }
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkAndPadWhiteBg distinguishes pure white product photos from non-white scene photos', async () => {
  const dir = makeTmpDir('tk-whitebg-');
  try {
    const cleanWhite = await createSampleImage(path.join(dir, 'clean.png'), 'white', 'red');
    const scenePhoto = await createSampleImage(path.join(dir, 'scene.png'), '0x224466', 'orange');

    const rClean = await checkAndPadWhiteBg(cleanWhite, '9:16', path.join(dir, 'clean_padded.png'));
    assert.equal(rClean.isCleanWhite, true);
    assert.ok(rClean.edgeRatio >= 0.9);
    assert.ok(rClean.paddedPath && fs.existsSync(rClean.paddedPath));
    const paddedMeta = await probeMedia(rClean.paddedPath);
    assert.equal(paddedMeta.width, 1080);
    assert.equal(paddedMeta.height, 1920);

    const rScene = await checkAndPadWhiteBg(scenePhoto, '9:16', path.join(dir, 'scene_padded.png'));
    assert.equal(rScene.isCleanWhite, false);
    assert.equal(rScene.paddedPath, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractFrameAtSec, probeMedia and composeFinalVideo work end-to-end', async () => {
  const dir = makeTmpDir('tk-ffmpeg-');
  try {
    const goodClip = await createSampleVideo(path.join(dir, 'good.mp4'), { color: '0x336699', durationSec: 5 });

    const meta = await probeMedia(goodClip);
    assert.equal(meta.width, 360);
    assert.equal(meta.height, 640);
    assert.equal(meta.aspectRatio, '9:16');
    assert.equal(meta.hasAudio, true);

    const frame = await extractFrameAtSec(goodClip, 2.5, path.join(dir, 'frame_2.5.jpg'));
    assert.ok(fs.existsSync(frame) && fs.statSync(frame).size > 500);

    const composed = await composeFinalVideo({
      segmentVideos: [goodClip, goodClip],
      overlays: [],
      outputPath: path.join(dir, 'final.mp4'),
    });
    assert.ok(fs.existsSync(composed.outputPath));
    assert.ok(composed.durationSec >= 9.5 && composed.durationSec <= 10.5);

    const prepDir = path.join(dir, 'prep');
    const prepared = await prepareLocalMedia(goodClip, prepDir);
    assert.ok(fs.existsSync(prepared.hookContactSheetPath));
    const hookFilter = buildHookContactSheetFilter(3.0);
    assert.match(hookFilter, /fps=5:start_time=0:round=up/);
    assert.match(hookFilter, /pad=iw:ih\+28:0:28/);
    assert.match(hookFilter, /drawtext=/);
    const hookMeta = await probeMedia(prepared.hookContactSheetPath);
    // 360x640 -> scaled 270x480 + 28px header bar per cell -> 5x3 grid = 1350x1524
    assert.equal(hookMeta.width, 1350);
    assert.equal(hookMeta.height, 1524);

    assert.ok(prepared.fullSheetPath && fs.existsSync(prepared.fullSheetPath));
    assert.equal(path.basename(prepared.fullSheetPath), 'sheet_1fps.jpg');
    const fullMeta = await probeMedia(prepared.fullSheetPath);
    // 5s clip -> 1fps, 5 tiles in 5x1 grid; 360x640 -> scaled 220x392 + 24px header = 220x416 -> 1100x416
    assert.equal(fullMeta.width, 1100);
    assert.equal(fullMeta.height, 416);

    const specShort = buildFullContactSheetFilter(9.0);
    assert.equal(specShort.sampleFps, 1);
    assert.equal(specShort.cols, 5);
    assert.equal(specShort.rows, 2);
    assert.match(specShort.filter, /fps=1:start_time=0:round=up/);
    assert.match(specShort.filter, /scale=220:-2:flags=lanczos/);
    assert.match(specShort.filter, /tile=5x2/);

    const specLong = buildFullContactSheetFilter(60.0);
    assert.equal(specLong.targetFrames, 30);
    assert.equal(specLong.sampleFps, 0.5);
    assert.equal(specLong.cols, 5);
    assert.equal(specLong.rows, 6);
    assert.match(specLong.filter, /fps=0\.500000:start_time=0:round=up/);
    assert.match(specLong.filter, /tile=5x6/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyAspectRatio and probeMedia accurately recognize 9:16, 3:4, 1:1, 4:3 and 16:9', async () => {
  assert.equal(classifyAspectRatio(1080, 1920).aspectRatio, '9:16');
  assert.equal(classifyAspectRatio(900, 1200).aspectRatio, '3:4');
  assert.equal(classifyAspectRatio(1080, 1080).aspectRatio, '1:1');
  assert.equal(classifyAspectRatio(1200, 900).aspectRatio, '4:3');
  assert.equal(classifyAspectRatio(1920, 1080).aspectRatio, '16:9');

  const dir = makeTmpDir('tk-aspect-');
  try {
    const vid34 = path.join(dir, 'v34.mp4');
    const vid43 = path.join(dir, 'v43.mp4');
    await execFileAsync(getFfmpegPath(), [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x336699:s=360x480:r=25:d=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vid34,
    ]);
    await execFileAsync(getFfmpegPath(), [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x336699:s=480x360:r=25:d=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vid43,
    ]);
    assert.equal((await probeMedia(vid34)).aspectRatio, '3:4');
    assert.equal((await probeMedia(vid43)).aspectRatio, '4:3');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runL0DeterministicQc checks duration, audio silence, 12fps white flash and black frames with zero LLM', async () => {
  const dir = makeTmpDir('tk-l0qc-');
  try {
    const okClip = await createSampleVideo(path.join(dir, 'ok.mp4'), { color: '0x336699', durationSec: 5 });
    const silentClip = await createSampleVideo(path.join(dir, 'silent.mp4'), {
      color: '0x336699',
      durationSec: 5,
      silentAudio: true,
    });
    const shortClip = await createSampleVideo(path.join(dir, 'short.mp4'), { color: '0x336699', durationSec: 2 });
    const whiteClip = await createSampleVideo(path.join(dir, 'white.mp4'), { color: 'white', durationSec: 4 });
    const blackClip = await createSampleVideo(path.join(dir, 'black.mp4'), { color: 'black', durationSec: 4 });

    const rOk = await runL0DeterministicQc(okClip, {
      expectedDuration: 5,
      expectedAspect: '9:16',
      expectSpeech: true,
    });
    assert.equal(rOk.passed, true);
    assert.equal(rOk.level, 'pass');
    assert.equal(rOk.issues.length, 0);
    assert.equal(rOk.metrics.hasAudio, true);
    assert.equal(rOk.metrics.whiteFlashCount, 0);
    assert.equal(rOk.metrics.blackFrameCount, 0);

    const rSilent = await runL0DeterministicQc(silentClip, { expectedDuration: 5, expectSpeech: true });
    assert.equal(rSilent.level, 'warn');
    assert.ok(rSilent.issues.some((i) => i.code === 'AUDIO_NEAR_SILENT'));
    assert.ok(rSilent.metrics.meanVolumeDb !== null && rSilent.metrics.meanVolumeDb < -55);

    const rShort = await runL0DeterministicQc(shortClip, { expectedDuration: 6 });
    assert.equal(rShort.passed, false);
    assert.equal(rShort.level, 'fail');
    assert.ok(rShort.issues.some((i) => i.code === 'DURATION_TOO_SHORT'));

    const rDev = await runL0DeterministicQc(okClip, { expectedDuration: 7.5 });
    assert.equal(rDev.level, 'warn');
    assert.ok(rDev.issues.some((i) => i.code === 'DURATION_DEVIATION'));

    const rWhite = await runL0DeterministicQc(whiteClip, { expectedDuration: 4 });
    assert.equal(rWhite.passed, false);
    assert.ok(rWhite.metrics.whiteFlashCount >= 10);
    assert.ok(rWhite.issues.some((i) => i.code === 'WHITE_FLASH_FRAMES'));

    const rBlack = await runL0DeterministicQc(blackClip, { expectedDuration: 4 });
    assert.equal(rBlack.passed, false);
    assert.ok(rBlack.metrics.blackFrameCount >= 10);
    assert.ok(rBlack.issues.some((i) => i.code === 'BLACK_FRAMES'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runWithConcurrency enforces bounded 2-way parallelism and respects stop signal', async () => {
  assert.equal(resolveVideoConcurrency(true), 10);
  assert.equal(resolveVideoConcurrency(false), 2);
  assert.equal(resolveVideoConcurrency(false, 5), 3);

  let active = 0;
  let maxActive = 0;
  const done: number[] = [];
  const res = await runWithConcurrency([1, 2, 3, 4, 5], 2, async (item) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 25));
    done.push(item);
    active -= 1;
  });
  assert.equal(maxActive, 2);
  assert.equal(res.completed, 5);
  assert.equal(res.errors.length, 0);
  assert.deepEqual(done.sort((a, b) => a - b), [1, 2, 3, 4, 5]);

  let videoActive = 0;
  let videoPeak = 0;
  const videos = Array.from({ length: 12 }, (_, index) => index);
  const videoResult = await runWithConcurrency(videos, resolveVideoConcurrency(true), async () => {
    videoActive += 1;
    videoPeak = Math.max(videoPeak, videoActive);
    await new Promise((r) => setTimeout(r, 15));
    videoActive -= 1;
  });
  assert.equal(videoPeak, 10);
  assert.equal(videoResult.completed, 12);
  assert.equal(videoResult.errors.length, 0);

  let stopped = false;
  const started: number[] = [];
  const resStop = await runWithConcurrency(
    [1, 2, 3, 4],
    2,
    async (item) => {
      started.push(item);
      stopped = true;
      await new Promise((r) => setTimeout(r, 10));
    },
    { shouldStop: () => stopped },
  );
  assert.equal(resStop.stoppedEarly, true);
  assert.ok(started.length <= 2);
});

test('partial exports stay unfinished and subtitles follow the selected clip', async () => {
  const record = { status: 'completed', finalVideoPath: 'partial.mp4', completedSteps: [1,2,4],
    cloudOutput: { storyboard_bundle: { segments: [{}, {}, {}] } }, generatedSegVideos: { 2: 'second.mp4' } } as unknown as ProjectRecord;
  assert.equal(studioStatus(record), 'draft');
  assert.equal(studioStatus({ ...record, generatedSegVideos: { 1:'a', 2:'b', 3:'c' } }), 'completed');
  const cues = buildSrtFromAudioTimeline([
    { start_time: 0, end_time: 4, text: 'first' },
    { start_time: 12, end_time: 19, text: 'second' },
    { start_time: 20, end_time: 21, text: 'third' },
  ], undefined, [{ start: 10, end: 18, duration: 6 }]);
  assert.equal(cues.cueCount, 1);
  assert.match(cues.srtText, /00:00:01,500 --> 00:00:06,000\nsecond/);
  await assert.rejects(exportJianyingDraft({ projectTitle: 'missing', draftRootDir: os.tmpdir(),
    videoClips: [__filename, 'missing-clip.mp4'] }), /第 2 个视频文件不存在/);
});

test('exportJianyingDraft exports pure main video track (zero BGM, zero stickers) with optional SRT', async () => {
  const dir = makeTmpDir('tk-jy-');
  try {
    const clip1 = await createSampleVideo(path.join(dir, 'seg1.mp4'), { color: '0x336699', durationSec: 4 });
    const clip2 = await createSampleVideo(path.join(dir, 'seg2.mp4'), { color: '0x664488', durationSec: 4 });
    const draftRoot = path.join(dir, 'drafts');

    const srtBuilt = buildSrtFromAudioTimeline(
      [
        { start_time: '00:00.200', end_time: '00:02.500', type: '口播', content: 'Try OldBrand serum today!' },
        { start_time: '00:02.500', end_time: '00:03.000', type: '环境音', content: 'bottle click' },
        { start_time: 3.2, end_time: 5.8, type: '画外音', content: 'Smooth glow in seconds.' },
      ],
      (txt) => txt.replace(/OldBrand/g, 'NewBrand'),
    );
    assert.equal(srtBuilt.cueCount, 2);
    assert.match(srtBuilt.srtText, /NewBrand serum today!/);
    assert.doesNotMatch(srtBuilt.srtText, /bottle click/);

    const exported = await exportJianyingDraft({
      projectTitle: '测试纯视频草稿',
      draftRootDir: draftRoot,
      videoClips: [clip1, clip2],
      includeSrt: true,
      audioTimeline: [
        { start_time: '00:00.200', end_time: '00:02.500', type: '口播', content: 'Hello TikTok!' },
      ],
    });

    assert.equal(exported.clipCount, 2);
    assert.equal(exported.srtCueCount, 1);
    assert.ok(exported.srtPath && fs.existsSync(exported.srtPath));

    const contentPath = path.join(exported.draftDir, 'draft_content.json');
    const metaPath = path.join(exported.draftDir, 'draft_meta_info.json');
    assert.ok(fs.existsSync(contentPath));
    assert.ok(fs.existsSync(metaPath));

    const content = JSON.parse(fs.readFileSync(contentPath, 'utf8')) as {
      tracks: Array<{ type: string; name: string; segments: unknown[] }>;
      materials: { videos: unknown[]; audios: unknown[]; stickers: unknown[] };
    };
    assert.equal(content.tracks.length, 1);
    assert.equal(content.tracks[0].type, 'video');
    assert.equal(content.tracks[0].name, '主视频轨');
    assert.equal(content.tracks[0].segments.length, 2);
    assert.equal(content.materials.videos.length, 2);
    assert.equal(content.materials.audios.length, 0);
    assert.equal(content.materials.stickers.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanWhiteBgPixels clears bottom-right corner watermark and normalizes light-gray outer border to #FFFFFF', async () => {
  const dir = makeTmpDir('tk-cleanwb-');
  try {
    const imgPath = path.join(dir, 'byok_product.png');
    // White corners (0xF5F5F5 >= 240), centered red product, and dark bottom-right fake watermark
    await execFileAsync(getFfmpegPath(), [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0xF5F5F5:s=240x320:d=1',
      '-vf',
      'drawbox=x=70:y=90:w=100:h=140:color=red:t=fill,drawbox=x=212:y=298:w=22:h=16:color=0x333333:t=fill',
      '-frames:v', '1',
      imgPath,
    ]);

    const res = await cleanWhiteBgPixels(imgPath);
    assert.equal(res.cleaned, true);
    assert.equal(res.watermarkCleared, true);
    assert.ok(res.floodedPixels > 0);

    // Second pass should be idempotent (already pure white)
    const res2 = await cleanWhiteBgPixels(imgPath);
    assert.equal(res2.cleaned, false);

    // Non-white scene photo must stay untouched
    const scenePath = await createSampleImage(path.join(dir, 'scene.png'), '0x223344', 'orange');
    const resScene = await cleanWhiteBgPixels(scenePath);
    assert.equal(resScene.cleaned, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CloudApiClient sends target_language, product_angles, rerollRef and adjustPrompt payloads cleanly', async () => {
  const mock = await startMockServer((req, res) => {
    if (req.url === '/v1/tasks/pack' && req.method === 'POST') {
      const body = JSON.parse(req.bodyText) as { target_language?: string; product_angles?: Array<{ label: string }> };
      assert.equal(body.target_language, 'Spanish');
      assert.equal(body.product_angles?.[0]?.label, '正面包装');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ task_id: 't_pack_1' }));
      return;
    }
    if (req.url === '/v1/tasks/t_pack_1/reroll-ref' && req.method === 'POST') {
      const body = JSON.parse(req.bodyText) as { ref_index?: number; previous_character?: string };
      assert.equal(body.ref_index, 1);
      assert.equal(body.previous_character, 'old char');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ref_index: 1, job: { index: 1, prompt: 'new prompt' }, credits_charged: 2 }));
      return;
    }
    if (req.url === '/v1/tasks/t_pack_1/adjust-prompt' && req.method === 'POST') {
      const body = JSON.parse(req.bodyText) as { segment_index?: number; target_language?: string };
      assert.equal(body.segment_index, 2);
      assert.equal(body.target_language, 'German');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, segment_index: 2, adjusted_prompt: 'updated prompt', summary: '切为德语' }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const client = new CloudApiClient(mock.baseUrl);
    client.setState({ accessToken: 'tok_1' });
    const p = (await client.submitPackTask({
      request_id: 'r1',
      tier: 'efficiency',
      duration_sec: 12,
      aspect_ratio: '9:16',
      cuts: [3.2],
      target_language: 'Spanish',
      product_angles: [{ index: 0, label: '正面包装', best_for: '手持/正面特写' }],
    })) as { task_id: string };
    assert.equal(p.task_id, 't_pack_1');

    const rr = (await client.rerollRef('t_pack_1', { ref_index: 1, previous_character: 'old char' })) as { ok: boolean };
    assert.equal(rr.ok, true);

    const adj = (await client.adjustPrompt('t_pack_1', {
      segment_index: 2,
      current_prompt: 'orig',
      target_language: 'German',
      aspect_ratio: '3:4',
    })) as { adjusted_prompt: string };
    assert.equal(adj.adjusted_prompt, 'updated prompt');
  } finally {
    await mock.close();
  }
});

test('compileAndPrecheckStoryboard passes replaced speech_catalog and normalized_bundle to precheckPack with zero false positives', () => {
  const res = compileAndPrecheckStoryboard({
    finalAnalysis: {
      audio_timeline: [
        {
          start_time: '00:00.200',
          end_time: '00:03.200',
          type: '口播',
          speaker: 'Host',
          content: 'This old cream removes dark spots fast.',
        },
        {
          start_time: '00:06.100',
          end_time: '00:09.000',
          type: '画外音',
          speaker: 'Host',
          content: 'Try old cream every morning.',
        },
      ],
    },
    bundle: {
      style_profile: {
        visual_style: 'iPhone 手机直拍写实商业短视频，自然日常照明',
        speech_language: 'English',
      },
      subjects: [
        { id: 'person_1', kind: 'person', ref_indices: [1], description: '真实日常出镜女性', speaker_code: 'Host' },
        { id: 'prod_1', kind: 'product', ref_indices: [2], description: '全新亮肤精华瓶', speaker_code: '' },
      ],
      segments: [
        {
          source_start: 0,
          source_end: 6,
          duration: 6,
          refs: [1, 2],
          subject_ids: ['person_1', 'prod_1'],
          summary_action: '{{person_1}} 手持 {{prod_1}} 开场展示',
          state_change_allowance: '',
          soundscape: '清晰自然室内同期人声与轻触瓶身声。',
          shots: [
            {
              source_shot_index: 1,
              cut_sec: 0,
              camera: '中景固定镜头',
              action: '{{person_1}} 面向镜头自然展示 {{prod_1}}：{{a1}}',
              speech_refs: [
                { audio_id: 'a1', mode: 'sync', speaker_id: 'person_1', delivery: '自然' },
                // Deliberately misplaced J-cut speech a2 (6.1s-9.0s) in seg 1 to test normalized_bundle reconciliation
                { audio_id: 'a2', mode: 'vo', speaker_id: 'person_1', delivery: '轻快' },
              ],
            },
          ],
        },
        {
          source_start: 6,
          source_end: 10,
          duration: 4,
          refs: [1, 2],
          subject_ids: ['person_1', 'prod_1'],
          summary_action: '{{person_1}} 近景展示 {{prod_1}} 质地',
          state_change_allowance: '',
          soundscape: '轻柔涂抹声与清晰画外音。',
          shots: [
            {
              source_shot_index: 2,
              cut_sec: 0,
              camera: '特写镜头',
              action: '{{person_1}} 轻涂 {{prod_1}} 展现光泽质感。',
              speech_refs: [],
            },
          ],
        },
      ],
    },
    totalDuration: 10,
    jobs: [
      { index: 1, is_scene_first_frame: true, role: 'first_frame_scene', prompt: '首帧实景' },
      { index: 2, is_scene_first_frame: false, role: 'product_white_bg', mode: 'product_swap_white_edit', prompt: '纯白底换品参考图' },
    ],
    aspectLabel: '9:16 竖屏',
    aspectRatio: '9:16',
    overrideAspect: '3:4',
    swapAdaptation: {
      dialogue_replacements: [{ original: 'old cream', replacement: 'glow serum' }],
    },
  });

  assert.equal(res.all_prechecks_ok, true, `unexpected errors: ${JSON.stringify(res.pack_precheck.errors)}`);
  assert.equal(res.pack_precheck.ok, true);
  assert.equal(res.pack_precheck.errors.length, 0);
  assert.match(res.segments[0].prompts.minimax_h3, /glow serum removes dark spots fast/);
  assert.doesNotMatch(res.segments[0].prompts.minimax_h3, /old cream/);
  assert.match(res.segments[0].prompts.minimax_h3, /3:4/);
  assert.match(res.segments[1].prompts.minimax_h3, /Try glow serum every morning/);
});

test('product_swap_white_edit input ordering and white-bg classification align with cloud Stage 2 contract', () => {
  const prodImgs = ['/tmp/front.png', '/tmp/side.png', '/tmp/detail.png'];
  const inputs = assembleProductSwapWhiteEditInputs('/tmp/shot3_frame.jpg', prodImgs, 1);
  assert.deepEqual(inputs, ['/tmp/shot3_frame.jpg', '/tmp/side.png', '/tmp/front.png']);

  assert.deepEqual(selectMatchedProductImages(prodImgs, 2, 2), ['/tmp/detail.png', '/tmp/front.png']);
  assert.equal(
    isWhiteBgRefJobMode({ index: 2, is_scene_first_frame: false, mode: 'product_swap_white_edit', prompt: '纯白底换品' }),
    true,
  );
  assert.equal(
    isWhiteBgRefJobMode({ index: 3, is_scene_first_frame: false, mode: 'non_first_frame_person_edit' }),
    true,
  );
  assert.equal(
    isWhiteBgRefJobMode({ index: 1, is_scene_first_frame: true, mode: 'first_frame_product_swap_scene' }),
    false,
  );
});

test('createSemaphore enforces global max concurrency=2 across overlapping batch projects', async () => {
  const sem = createSemaphore(2);
  let active = 0;
  let peak = 0;
  const completed: number[] = [];

  await Promise.all(
    [1, 2, 3, 4, 5, 6].map((id) =>
      sem.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        completed.push(id);
        active -= 1;
      }),
    ),
  );

  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.equal(sem.activeCount(), 0);
  assert.equal(sem.pendingCount(), 0);
  assert.equal(completed.length, 6);
});

test('Select all and changing filters cannot select hidden projects', () => {
  const ids = new Set(['old']);
  syncSelection(ids, ['visible'], true);
  assert.deepEqual([...ids], ['visible']);
  syncSelection(ids, ['different']);
  assert.equal(ids.size, 0);
});

test('Queue separates active, queued, failed, paused and pending review including old projects', () => {
  const record = { status: 'paused', completedSteps: [1, 2], generatedSegVideos: {} } as ProjectRecord;
  assert.equal(studioStatus(record), 'review');
  assert.equal(studioStatus({...record, awaitingReview:false}), 'paused');
  assert.equal(studioStatus({...record, status:'running'}), 'paused');
  for (const status of ['draft', 'failed', 'completed'] as const) assert.equal(studioStatus({...record, status}), status);
  assert.equal(studioStatus(record, 'queued'), 'queued');
  assert.equal(studioStatus(record, 'running'), 'running');
});

test('Round each video independently after the first 30 seconds', () => {
  assert.equal(analysisCost([]), 0);
  assert.deepEqual([1, 30, 30.01, 45, 45.01, 60, 61].map(t => analysisCost([t])), [5, 5, 8, 8, 11, 11, 14]);
  assert.equal(analysisCost([29, 31, 46]), 24);
});

test('Preserve media IDs until explicit failure and refund', () => {
  for (const msg of ['socket reset', 'HTTP 502', 'HTTP 503', 'HTTP 504', '下载失败', '任务状态待核对']) {
    assert.equal(shouldKeepRequestId(msg), true);
  }
  assert.equal(shouldKeepRequestId('生成失败（积分已自动退回）：上游错误'), false);
});

test('Old project models migrate on list and resume, custom models remain intact', () => {
  const dir = makeTmpDir('migration-');
  try {
    const store = new ProjectStore(dir);
    for (const key of ['haoge-official-video::official-h3-1080p', 'custom::1080p']) {
      store.save({ jobId: 'test', videoModelKey: key } as ProjectRecord);
      const expected = key.startsWith('custom') ? key : OFFICIAL_VIDEO_KEY;
      assert.equal(store.list()[0].videoModelKey, expected);
      assert.equal(store.get('test')?.videoModelKey, expected);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('A product variant owns its prep files and never overwrites original versions', async () => {
  const dir = makeTmpDir('tk-variant-');
  try {
    const store = new ProjectStore(dir);
    const workDir = path.join(dir,'source');
    const frame = path.join(workDir,'00_prep','frame.jpg');
    fs.mkdirSync(path.dirname(frame), {recursive:true});
    fs.writeFileSync(frame,'original');
    const original = store.save({ jobId:'source',workDir,firstFramePath:frame,sourceVideoPath:'/external/source.mp4',
      promptHistory:{1:[{ts:'2026',source:'manual',prompt:'original'}]},segVideoVersions:{1:['a','b']} } as unknown as ProjectRecord);
    const copy = await store.copyAnalysis('source','variant');
    assert.notEqual(copy.firstFramePath, frame);
    assert.equal(copy.sourceVideoPath,original.sourceVideoPath);
    store.save({...copy, promptHistory:{},segVideoVersions:{}});
    assert.deepEqual(store.get('source'),original);
    store.delete('source');
    assert.equal(fs.readFileSync(copy.firstFramePath, 'utf8'),'original');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('promptView builds clean storyboard prompt and embeds reference images for H3 <Picture>/<Subject> chips', async () => {
  const { buildCleanStoryboardModel, parseSubjectCatalog, renderH3PromptRichHtml } = await import(
    '../renderer/promptView'
  );
  const refs = [
    { picNum: 1, refIndex: 1, role: 'first_frame_scene', mode: 'first_frame_scene_edit', label: '首帧实景', imgUrl: 'file:///ref1.png', hasFile: true },
    { picNum: 2, refIndex: 2, role: 'product_white_bg', mode: 'product_white_bg', label: '商品白底', imgUrl: 'file:///ref2.png', hasFile: true },
  ];
  const sampleH3 = [
    'subject_definitions:',
    '<Subject 1> (S1) ：来自 <Picture 1>，欧美女性，身穿浅蓝色背心',
    '<Subject 2>（S2）：来自 <Picture 1>，画外第一视角操作手',
    '<Subject 3>：来自 <Picture 1> 与 <Picture 2>，橙色罐装姜黄磨砂膏',
    '',
    'summary:',
    '[reference generation] 生成一段 9 秒实拍。Strictly no subtitles, burnt-in captions, floating text, or watermarks.',
    '',
    'detailed_description:',
    '[Shot 1] 0.0s <Subject 2>将<Subject 3>拍到<Subject 1>右肩，喊出<d>[English] What the hell are you doing?</d>，同时嘴唇保持完全闭合。',
    '',
    'overall_soundscape:',
    '超市扫码声与<Subject 1>惊呼声。',
  ].join('\n');

  const subjects = parseSubjectCatalog(sampleH3, refs);
  assert.equal(subjects.get(1)?.shortName, '女主');
  assert.equal(subjects.get(1)?.imgUrl, 'file:///ref1.png');
  assert.equal(subjects.get(2)?.shortName, '操作手');
  assert.equal(subjects.get(3)?.shortName, '商品');
  assert.equal(subjects.get(3)?.imgUrl, 'file:///ref2.png');

  const richHtml = renderH3PromptRichHtml(sampleH3, refs, subjects);
  assert.match(richHtml, /data-mention="&lt;Picture 1&gt;"/);
  assert.match(richHtml, /data-mention="&lt;Picture 2&gt;"/);
  assert.doesNotMatch(richHtml, /data-mention="&lt;Subject 1&gt;/);
  assert.match(richHtml, /src="file:\/\/\/ref1\.png"/);
  assert.match(richHtml, /src="file:\/\/\/ref2\.png"/);
  assert.match(richHtml, /inline-dlg-tag/);

  const clean = buildCleanStoryboardModel({
    segIndex: 1,
    durationSec: 9,
    sourceStart: 0,
    sourceEnd: 9,
    aspectRatio: '9:16',
    h3Text: sampleH3,
    refs,
    subjects,
  });
  assert.equal(clean.shots.length, 1);
  assert.equal(clean.shots[0].timeLabel, '0.0s–9.0s');
  assert.match(clean.plainText, /「What the hell are you doing\?」/);
  assert.doesNotMatch(clean.plainText, /subject_definitions|Strictly no subtitles|同时嘴唇保持完全闭合|<Subject|<d>/);
});

test('CloudApiClient retries transient socket reset and HTTP 502 on media polling', async () => {
  let attempts = 0;
  const mock = await startMockServer((req, res) => {
    if (req.url === '/v1/media/mjb_retry_1' && req.method === 'GET') {
      attempts += 1;
      if (attempts === 1) {
        res.socket?.destroy();
        return;
      }
      if (attempts === 2) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Bad Gateway');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'succeeded', download_url: 'https://example.com/ok.mp4' }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const client = new CloudApiClient(mock.baseUrl);
    client.setState({ accessToken: 'tok_retry' });
    const res = (await client.getMediaJob('mjb_retry_1')) as { status: string; download_url: string };
    assert.equal(attempts, 3);
    assert.equal(res.status, 'succeeded');
    assert.equal(res.download_url, 'https://example.com/ok.mp4');
  } finally {
    await mock.close();
  }
});

test('Reference batch runs two at once, preserves indices and skips saved images', async () => {
  const files: Record<number, string> = { 1: 'saved' };
  const progress: number[] = [];
  const starts: number[] = [];
  let finishSecond!: () => void;
  const blocked = new Promise<void>(resolve => { finishSecond = resolve; });
  const batch = runReferenceBatch([1, 2, 3, 4].map(index => ({ index })), files, async ({ index }) => {
    starts.push(index);
    if (index === 2) await blocked;
    files[index] = 'image' + index;
  }, done => progress.push(done));
  assert.deepEqual(starts, [2, 3]);
  finishSecond();
  await batch;
  assert.deepEqual(starts, [2, 3, 4]);
  assert.deepEqual(progress, [1, 2, 3, 4]);
  assert.deepEqual(files, { 1: 'saved', 2: 'image2', 3: 'image3', 4: 'image4' });
});

test('Failed reference waits for its sibling to save, retry only fills gaps', async () => {
  const files: Record<number, string> = {};
  const jobs = [1, 2, 3].map(index => ({ index }));
  await assert.rejects(runReferenceBatch(jobs, files, async ({ index }) => {
    if (index === 1) throw new Error('failed image');
    await new Promise(resolve => setTimeout(resolve, 10));
    files[index] = 'ok';
  }, () => {}), /failed image/);
  assert.deepEqual({ ...files }, { 2: 'ok' });
  const retried: number[] = [];
  await runReferenceBatch(jobs, files, async ({ index }) => {
    retried.push(index);
    files[index] = 'ok';
  }, () => {});
  assert.deepEqual(retried, [1, 3]);
});

test('Pause blocks queued references even after acquiring the official slot', async () => {
  const pool = createSemaphore(1);
  let paused = false;
  const files: Record<number, string> = {};
  await runReferenceBatch([1, 2, 3].map(index => ({ index })), files, ({ index }, canSubmit) =>
    pool.run(async () => {
      if (!canSubmit()) return;
      paused = true;
      files[index] = 'saved';
    }), () => {}, () => paused);
  assert.deepEqual(files, { 1: 'saved' });
  assert.equal(pool.activeCount(), 0);
});

function speechFixture(start: number, end: number, boundary: number, type = '口播', action = 'char_1手持prod_1') {
  return compileAndPrecheckStoryboard({
    finalAnalysis: { audio_timeline: [
      { start_time: 0, end_time: 18, type: 'bgm_vocal', content: 'canción' },
      { start_time: 0, end_time: 18, type: '旁白', content: 'lyrics', include_in_dialogue: false },
      { start_time: start, end_time: end, type, language: 'English', content: 'Three two one' },
    ] },
    bundle: {
      style_profile: { visual_style: '手机实拍', speech_language: 'Spanish' },
      subjects: [
        { id: 'char_1', kind: 'person', ref_indices: [1], description: '人物', speaker_code: 'S1' },
        { id: 'prod_1', kind: 'product', ref_indices: [1], description: '杯架', speaker_code: '' },
      ],
      segments: [0, boundary].map((t, i) => ({
        source_start: t, source_end: i ? 24 : boundary, duration: i ? 24 - t : boundary,
        refs: [1], subject_ids: i ? ['prod_1', 'char_1'] : ['char_1', 'prod_1'],
        summary_action: action + '倒数{{a1}}', state_change_allowance: '', soundscape: '自然环境声',
        shots: [{ source_shot_index: i + 1, cut_sec: 0, camera: '近景', action, speech_refs: [] }],
      })),
    },
    jobs: [{ index: 1, is_scene_first_frame: true, prompt: '首帧' }],
    totalDuration: 24, aspectLabel: '9:16 竖屏',
  });
}

test('mix separates singing, uses spoken language and reserves the full 8.94–13.06 line', () => {
  const result = speechFixture(8.94, 13.06, 11.01);
  assert.equal(result.speech_catalog.length, 1);
  assert.equal(result.segments[0].duration, 14);
  assert.match(result.segments[0].prompts.minimax_h3, /<d>\[English\] Three two one<\/d>/);
  assert.doesNotMatch(result.segments[0].prompts.minimax_h3, /lyrics|canción|\{\{a1\}\}/);
});

test('move a full crossing VO once, block sync overflow', () => {
  const moved = speechFixture(12, 15, 14, '画外音');
  assert.doesNotMatch(moved.segments[0].prompts.minimax_h3, /Three two one/);
  assert.match(moved.segments[1].prompts.minimax_h3, /Three two one/);
  assert.ok(speechFixture(12, 15, 14).segments[0].precheck.errors.some(e => e.code === 'SPEECH_OVERFLOW'));
});

test('map bare subjects per segment and reject unknown IDs without prefix matches', () => {
  const result = speechFixture(1, 3, 11);
  assert.match(result.segments[0].prompts.minimax_h3, /<Subject 1>手持<Subject 2>/);
  assert.match(result.segments[1].prompts.minimax_h3, /<Subject 2>手持<Subject 1>/);
  assert.ok(speechFixture(1, 3, 11, '口播', 'char_10手持prod_1').segments[0].precheck.errors.some(e => e.code === 'SYNTAX_UNRESOLVED_PLACEHOLDER'));
});
