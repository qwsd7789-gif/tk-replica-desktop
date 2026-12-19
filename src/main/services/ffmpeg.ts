import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getFfmpegPath } from './paths';

const execFileAsync = promisify(execFile);

export type AspectRatioValue = '9:16' | '16:9' | '1:1' | '3:4' | '4:3';

export interface MediaProbe {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  hasAudio: boolean;
  aspectRatio: AspectRatioValue;
  zhAspectLabel: string;
  sizeBytes: number;
}

export interface L0QcIssue {
  code: string;
  level: 'warn' | 'fail';
  message: string;
}

export interface L0QcMetrics {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  meanVolumeDb: number | null;
  whiteFlashCount: number;
  blackFrameCount: number;
  whiteFlashTimes?: number[];
  blackFrameTimes?: number[];
}

export interface L0QcResult {
  passed: boolean;
  level: 'pass' | 'warn' | 'fail';
  issues: L0QcIssue[];
  metrics: L0QcMetrics;
  checkedAt: string;
}

const ASPECT_CANDIDATES: Array<{ aspectRatio: AspectRatioValue; ratio: number; zhAspectLabel: string }> = [
  { aspectRatio: '9:16', ratio: 9 / 16, zhAspectLabel: '9:16 竖屏' },
  { aspectRatio: '3:4', ratio: 3 / 4, zhAspectLabel: '3:4 竖屏' },
  { aspectRatio: '1:1', ratio: 1, zhAspectLabel: '1:1 方形' },
  { aspectRatio: '4:3', ratio: 4 / 3, zhAspectLabel: '4:3 横屏' },
  { aspectRatio: '16:9', ratio: 16 / 9, zhAspectLabel: '16:9 横屏' },
];

export function aspectToZhLabel(aspect: string): string {
  const found = ASPECT_CANDIDATES.find((c) => c.aspectRatio === aspect);
  return found ? found.zhAspectLabel : `${aspect || '9:16'} 竖屏`;
}

export function classifyAspectRatio(width: number, height: number): { aspectRatio: AspectRatioValue; zhAspectLabel: string } {
  if (!width || !height || width <= 0 || height <= 0) {
    return { aspectRatio: '9:16', zhAspectLabel: '9:16 竖屏' };
  }
  const actual = width / height;
  let best = ASPECT_CANDIDATES[0];
  let bestDist = Number.POSITIVE_INFINITY;
  for (const cand of ASPECT_CANDIDATES) {
    const dist = Math.abs(Math.log(actual / cand.ratio));
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return { aspectRatio: best.aspectRatio, zhAspectLabel: best.zhAspectLabel };
}

export interface PreparedMedia {
  probe: MediaProbe;
  proxyVideoPath: string;
  audioPath: string | null;
  audioPresent: boolean;
  meanVolumeDb: number | null;
  firstFramePath: string;
  hookContactSheetPath: string;
  fullSheetPath: string;
}

export interface CaptionOverlayInput {
  pngPath: string;
  startSec: number;
  endSec: number;
}

function parseFps(raw: string | undefined): number {
  if (!raw) return 30;
  if (raw.includes('/')) {
    const [a, b] = raw.split('/').map(Number);
    if (a > 0 && b > 0) return Math.round((a / b) * 1000) / 1000;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= 240 ? n : 30;
}

export async function probeMedia(filePath: string): Promise<MediaProbe> {
  let stderr = '';
  try {
    const res = await execFileAsync(getFfmpegPath(), ['-hide_banner', '-i', filePath]);
    stderr = res.stderr || '';
  } catch (err) {
    // ffmpeg -i without output exits with code 1 while writing stream metadata to stderr
    stderr = String((err as { stderr?: string })?.stderr || '');
  }

  const videoLineMatch = stderr.match(/Stream #\d+:\d+[^\n]*?:\s*Video:\s*([^\n]+)/i);
  if (!videoLineMatch) throw new Error('无法读取视频流（文件可能已损坏）');
  const videoLine = videoLineMatch[1];

  const dimMatch = videoLine.match(/,\s*(\d{2,5})x(\d{2,5})(?:[\s,\[])/);
  let width = dimMatch ? Number(dimMatch[1]) : 0;
  let height = dimMatch ? Number(dimMatch[2]) : 0;
  if (!width || !height) throw new Error('无法识别视频分辨率');

  // Respect mobile rotation metadata (90 / -90 / 270 degrees swaps display width & height)
  const rotMatch = stderr.match(/(?:rotation of|rotate\s*:)\s*(-?\d+(?:\.\d+)?)/i);
  if (rotMatch) {
    const deg = Math.abs(Math.round(Number(rotMatch[1]))) % 360;
    if (deg === 90 || deg === 270) {
      [width, height] = [height, width];
    }
  }

  const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
  const durationSec = durMatch
    ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
    : 0;

  const fpsMatch = videoLine.match(/(\d+(?:\.\d+)?)\s*(?:fps|tbr)/i);
  const fps = parseFps(fpsMatch ? fpsMatch[1] : '30');
  const hasAudio = /Stream #\d+:\d+[^\n]*?:\s*Audio:/i.test(stderr);

  const { aspectRatio, zhAspectLabel } = classifyAspectRatio(width, height);

  return {
    width,
    height,
    fps,
    durationSec: Math.round(durationSec * 1000) / 1000,
    hasAudio,
    aspectRatio,
    zhAspectLabel,
    sizeBytes: fs.statSync(filePath).size,
  };
}

export async function detectMeanVolumeDb(filePath: string): Promise<number | null> {
  try {
    const { stderr } = await execFileAsync(getFfmpegPath(), [
      '-v',
      'info',
      '-i',
      filePath,
      '-af',
      'volumedetect',
      '-vn',
      '-sn',
      '-dn',
      '-f',
      'null',
      '-',
    ]);
    const m = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

export async function prepareLocalMedia(sourceVideo: string, outDir: string): Promise<PreparedMedia> {
  fs.mkdirSync(outDir, { recursive: true });
  const meta = await probeMedia(sourceVideo);
  const proxyVideoPath = path.join(outDir, 'proxy_540p.mp4');
  const audioPath = path.join(outDir, 'audio_16k.mp3');
  const firstFramePath = path.join(outDir, 'first_frame.jpg');

  const scaleFilter =
    meta.width >= meta.height
      ? "scale='min(960,iw)':-2:flags=lanczos"
      : "scale=-2:'min(960,ih)':flags=lanczos";

  const hookContactSheetPath = path.join(outDir, 'hook_5x5.jpg');
  const hookWindow = Math.min(3.0, Math.max(0.6, meta.durationSec));
  const hookVf = buildHookContactSheetFilter(hookWindow);
  const fullSheetPath = path.join(outDir, 'sheet_1fps.jpg');
  const fullSheetSpec = buildFullContactSheetFilter(meta.durationSec);

  // Run independent FFmpeg preparation tasks concurrently for faster local ingest
  const transcodeProxyTask = execFileAsync(getFfmpegPath(), [
    '-v',
    'error',
    '-y',
    '-i',
    sourceVideo,
    '-vf',
    scaleFilter,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '28',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    ...(meta.hasAudio ? ['-c:a', 'aac', '-b:a', '64k', '-ac', '1'] : ['-an']),
    proxyVideoPath,
  ]);

  const extractFirstFrameTask = (async () => {
    const candidateTimes = meta.durationSec > 0.6 ? ['0.00', '0.15', '0.35'] : ['0.00'];
    for (const ts of candidateTimes) {
      await execFileAsync(getFfmpegPath(), [
        '-v',
        'error',
        '-y',
        '-ss',
        ts,
        '-i',
        sourceVideo,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        firstFramePath,
      ]);
      const stats = await scanExtremeLuminanceFrames(firstFramePath);
      if (stats.whiteFlashFrames === 0 && stats.blackFrames === 0) {
        break;
      }
    }
  })();

  const extractHookSheetTask = (async () => {
    try {
      await execFileAsync(getFfmpegPath(), [
        '-v',
        'error',
        '-y',
        '-i',
        sourceVideo,
        '-vf',
        hookVf,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        hookContactSheetPath,
      ]);
    } catch {
      try {
        await execFileAsync(getFfmpegPath(), [
          '-v',
          'error',
          '-y',
          '-t',
          hookWindow.toFixed(2),
          '-i',
          sourceVideo,
          '-vf',
          'fps=5:start_time=0:round=up,scale=270:-2:flags=lanczos,tile=5x3',
          '-frames:v',
          '1',
          '-q:v',
          '3',
          hookContactSheetPath,
        ]);
      } catch {
        // Fallback to firstFramePath handled after Promise.all completes
      }
    }
  })();

  const extractFullSheetTask = (async () => {
    try {
      await execFileAsync(getFfmpegPath(), [
        '-v',
        'error',
        '-y',
        '-i',
        sourceVideo,
        '-vf',
        fullSheetSpec.filter,
        '-frames:v',
        '1',
        '-q:v',
        '5',
        fullSheetPath,
      ]);
    } catch {
      try {
        await execFileAsync(getFfmpegPath(), [
          '-v',
          'error',
          '-y',
          '-i',
          sourceVideo,
          '-vf',
          fullSheetSpec.fallbackFilter,
          '-frames:v',
          '1',
          '-q:v',
          '5',
          fullSheetPath,
        ]);
      } catch {
        // Safe fallback to hookContactSheetPath handled on return
      }
    }
  })();

  const extractAudioTask = (async (): Promise<{ audioPresent: boolean; meanVolumeDb: number | null }> => {
    if (!meta.hasAudio) return { audioPresent: false, meanVolumeDb: null };
    const meanVolumeDb = await detectMeanVolumeDb(sourceVideo);
    if (meanVolumeDb !== null && meanVolumeDb <= -65.0) {
      return { audioPresent: false, meanVolumeDb };
    }
    await execFileAsync(getFfmpegPath(), [
      '-v',
      'error',
      '-y',
      '-i',
      sourceVideo,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-b:a',
      '64k',
      audioPath,
    ]);
    const audioPresent = fs.existsSync(audioPath) && fs.statSync(audioPath).size > 512;
    return { audioPresent, meanVolumeDb };
  })();

  const [, , , , audioOutcome] = await Promise.all([
    transcodeProxyTask,
    extractFirstFrameTask,
    extractHookSheetTask,
    extractFullSheetTask,
    extractAudioTask,
  ]);
  const { audioPresent, meanVolumeDb } = audioOutcome;

  if (!fs.existsSync(hookContactSheetPath) && fs.existsSync(firstFramePath)) {
    fs.copyFileSync(firstFramePath, hookContactSheetPath);
  }

  const resolvedHookSheetPath =
    fs.existsSync(hookContactSheetPath) && fs.statSync(hookContactSheetPath).size > 0
      ? hookContactSheetPath
      : firstFramePath;
  const resolvedFullSheetPath =
    fs.existsSync(fullSheetPath) && fs.statSync(fullSheetPath).size > 0 ? fullSheetPath : resolvedHookSheetPath;

  return {
    probe: meta,
    proxyVideoPath,
    audioPath: audioPresent ? audioPath : null,
    audioPresent,
    meanVolumeDb,
    firstFramePath,
    hookContactSheetPath: resolvedHookSheetPath,
    fullSheetPath: resolvedFullSheetPath,
  };
}

function resolveDrawtextFontFile(): string | null {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:/Windows/Fonts/consola.ttf',
          'C:/Windows/Fonts/arial.ttf',
          'C:/Windows/Fonts/segoeui.ttf',
        ]
      : process.platform === 'darwin'
        ? [
            '/System/Library/Fonts/Menlo.ttc',
            '/System/Library/Fonts/Helvetica.ttc',
            '/System/Library/Fonts/Supplemental/Arial.ttf',
          ]
        : [
            '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf',
          ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return cand;
    }
  }
  return null;
}

export function buildHookContactSheetFilter(hookWindowSec: number): string {
  const safeEnd = Math.min(3.0, Math.max(0.6, hookWindowSec)).toFixed(6);
  const fontFile = resolveDrawtextFontFile();
  const fontArg = fontFile
    ? `fontfile='${fontFile.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")}':`
    : '';
  // Aligns frame sampling (5fps, start_time=0, round=up) and per-cell top header (#01 00:00.000)
  // with local :18902 prepare_hook.py so VLM Stage 1 locks 0.2s hook timing accurately.
  return [
    `trim=start=0:end=${safeEnd}`,
    'fps=5:start_time=0:round=up',
    'scale=270:-2:flags=lanczos',
    'pad=iw:ih+28:0:28:color=0x1C1C1C',
    `drawtext=${fontArg}text='#%{eif\\:n+1\\:d\\:2} 00\\:%{eif\\:trunc(n/5)\\:d\\:2}.%{eif\\:mod(n,5)*200\\:d\\:3}':x=6:y=7:fontsize=16:fontcolor=white`,
    'tile=5x3',
  ].join(',');
}

export interface FullContactSheetFilterSpec {
  filter: string;
  fallbackFilter: string;
  cols: number;
  rows: number;
  sampleFps: number;
  targetFrames: number;
}

export function buildFullContactSheetFilter(durationSec: number): FullContactSheetFilterSpec {
  const safeDur = Math.max(1, Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1);
  const capped = safeDur > 30;
  const targetFrames = capped ? 30 : Math.max(1, Math.min(30, Math.ceil(safeDur)));
  const sampleFps = capped ? 30 / safeDur : 1;
  const cols = Math.min(5, targetFrames);
  const rows = Math.ceil(targetFrames / cols);
  const fpsExpr = capped ? `fps=${sampleFps.toFixed(6)}:start_time=0:round=up` : 'fps=1:start_time=0:round=up';
  const stepMs = Math.round(1000 / sampleFps);
  const fontFile = resolveDrawtextFontFile();
  const fontArg = fontFile
    ? `fontfile='${fontFile.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")}':`
    : '';
  const totalTenths = `trunc((n*${stepMs}+50)/100)`;
  const filter = [
    fpsExpr,
    'scale=220:-2:flags=lanczos',
    'pad=iw:ih+24:0:24:color=0x1C1C1C',
    `drawtext=${fontArg}text='#%{eif\\:n+1\\:d\\:2} %{eif\\:trunc(${totalTenths}/600)\\:d\\:2}\\:%{eif\\:mod(trunc(${totalTenths}/10),60)\\:d\\:2}.%{eif\\:mod(${totalTenths},10)\\:d\\:1}':x=6:y=5:fontsize=14:fontcolor=white`,
    `tile=${cols}x${rows}`,
  ].join(',');
  const fallbackFilter = [fpsExpr, 'scale=220:-2:flags=lanczos', `tile=${cols}x${rows}`].join(',');
  return { filter, fallbackFilter, cols, rows, sampleFps, targetFrames };
}

function scan12fpsLumaFrames(videoPath: string): Promise<{
  whiteFlashCount: number;
  blackFrameCount: number;
  whiteFlashTimes: number[];
  blackFrameTimes: number[];
}> {
  return new Promise((resolve) => {
    const W = 64;
    const H = 36;
    const frameBytes = W * H * 3;
    const child = spawn(getFfmpegPath(), [
      '-v',
      'error',
      '-i',
      videoPath,
      '-vf',
      `fps=12,scale=${W}:${H}:flags=fast_bilinear`,
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.on('error', () => resolve({ whiteFlashCount: 0, blackFrameCount: 0, whiteFlashTimes: [], blackFrameTimes: [] }));
    child.on('close', () => {
      const buf = Buffer.concat(chunks);
      const count = Math.floor(buf.length / frameBytes);
      const pixels = W * H;
      const whiteFlashTimes: number[] = [];
      const blackFrameTimes: number[] = [];
      for (let f = 0; f < count; f += 1) {
        const off = f * frameBytes;
        let lumaSum = 0;
        for (let p = 0; p < pixels; p += 1) {
          const r = buf[off + p * 3];
          const g = buf[off + p * 3 + 1];
          const b = buf[off + p * 3 + 2];
          lumaSum += 0.299 * r + 0.587 * g + 0.114 * b;
        }
        const yAvg = lumaSum / pixels;
        const ts = Math.round((f / 12) * 100) / 100;
        if (yAvg > 246) whiteFlashTimes.push(ts);
        else if (yAvg < 12) blackFrameTimes.push(ts);
      }
      resolve({
        whiteFlashCount: whiteFlashTimes.length,
        blackFrameCount: blackFrameTimes.length,
        whiteFlashTimes,
        blackFrameTimes,
      });
    });
  });
}

function formatTimesPreview(times: number[]): string {
  const shown = times.slice(0, 4).map((t) => `${t.toFixed(2)}s`);
  return times.length > 4 ? `${shown.join('、')} 等` : shown.join('、');
}

/**
 * Pure FFmpeg L0 deterministic hard quality gate (zero LLM cost).
 * Checks stream integrity, resolution, FPS, duration deviation, audio presence & volume,
 * and 12fps full-white flash frames (YAVG > 246) / pure-black frames (YAVG < 12).
 */
export async function runL0DeterministicQc(
  videoPath: string,
  opts?: { expectedDuration?: number; expectedAspect?: string; expectSpeech?: boolean },
): Promise<L0QcResult> {
  const checkedAt = new Date().toISOString();
  const emptyMetrics: L0QcMetrics = {
    duration: 0,
    width: 0,
    height: 0,
    fps: 0,
    hasAudio: false,
    meanVolumeDb: null,
    whiteFlashCount: 0,
    blackFrameCount: 0,
    whiteFlashTimes: [],
    blackFrameTimes: [],
  };

  if (!videoPath || !fs.existsSync(videoPath) || fs.statSync(videoPath).size === 0) {
    return {
      passed: false,
      level: 'fail',
      issues: [{ code: 'FILE_MISSING', level: 'fail', message: '视频文件不存在或为空' }],
      metrics: emptyMetrics,
      checkedAt,
    };
  }

  let meta: MediaProbe;
  try {
    meta = await probeMedia(videoPath);
  } catch (err) {
    return {
      passed: false,
      level: 'fail',
      issues: [{ code: 'PROBE_FAILED', level: 'fail', message: `无法解析视频流：${String((err as Error)?.message || err)}` }],
      metrics: emptyMetrics,
      checkedAt,
    };
  }

  const issues: L0QcIssue[] = [];

  if (meta.width < 240 || meta.height < 240) {
    issues.push({
      code: 'LOW_RESOLUTION',
      level: 'fail',
      message: `分辨率异常偏低（${meta.width}×${meta.height}）`,
    });
  }

  if (meta.fps < 10) {
    issues.push({
      code: 'LOW_FPS',
      level: 'warn',
      message: `帧率偏低（${meta.fps} fps）`,
    });
  }

  if (meta.durationSec < 3.0) {
    issues.push({
      code: 'DURATION_TOO_SHORT',
      level: 'fail',
      message: `视频时长过短（${meta.durationSec.toFixed(1)}s < 3.0s）`,
    });
  } else if (opts?.expectedDuration && opts.expectedDuration > 0) {
    const diff = Math.abs(meta.durationSec - opts.expectedDuration);
    if (diff > 3.5) {
      issues.push({
        code: 'DURATION_DEVIATION',
        level: 'fail',
        message: `时长偏差过大（实际 ${meta.durationSec.toFixed(1)}s，预期 ${opts.expectedDuration.toFixed(1)}s，偏差 ${diff.toFixed(1)}s）`,
      });
    } else if (diff > 2.0) {
      issues.push({
        code: 'DURATION_DEVIATION',
        level: 'warn',
        message: `时长偏差较大（实际 ${meta.durationSec.toFixed(1)}s，预期 ${opts.expectedDuration.toFixed(1)}s，偏差 ${diff.toFixed(1)}s）`,
      });
    }
  }

  if (opts?.expectedAspect && opts.expectedAspect !== 'follow' && meta.aspectRatio !== opts.expectedAspect) {
    issues.push({
      code: 'ASPECT_MISMATCH',
      level: 'warn',
      message: `生成画幅与目标不一致（实际 ${meta.aspectRatio}，目标 ${opts.expectedAspect}）`,
    });
  }

  let meanVolumeDb: number | null = null;
  if (!meta.hasAudio) {
    issues.push({
      code: 'NO_AUDIO_STREAM',
      level: opts?.expectSpeech ? 'fail' : 'warn',
      message: opts?.expectSpeech ? '预期包含台词但成片缺少音频流' : '成片未包含音频流',
    });
  } else {
    meanVolumeDb = await detectMeanVolumeDb(videoPath);
    if (opts?.expectSpeech && meanVolumeDb !== null && meanVolumeDb < -55) {
      issues.push({
        code: 'AUDIO_NEAR_SILENT',
        level: 'warn',
        message: `预期有口播台词但整段几乎静音（平均音量 ${meanVolumeDb.toFixed(1)} dB < -55 dB）`,
      });
    }
  }

  const lumaScan = await scan12fpsLumaFrames(videoPath);
  if (lumaScan.whiteFlashCount >= 3) {
    issues.push({
      code: 'WHITE_FLASH_FRAMES',
      level: 'fail',
      message: `检测到 ${lumaScan.whiteFlashCount} 帧全白闪帧（YAVG>246，出现于 ${formatTimesPreview(lumaScan.whiteFlashTimes)}）`,
    });
  } else if (lumaScan.whiteFlashCount >= 1) {
    issues.push({
      code: 'WHITE_FLASH_FRAMES',
      level: 'warn',
      message: `检测到 ${lumaScan.whiteFlashCount} 帧疑似白闪帧（YAVG>246，出现于 ${formatTimesPreview(lumaScan.whiteFlashTimes)}）`,
    });
  }

  if (lumaScan.blackFrameCount >= 6) {
    issues.push({
      code: 'BLACK_FRAMES',
      level: 'fail',
      message: `检测到 ${lumaScan.blackFrameCount} 帧纯黑帧（YAVG<12，出现于 ${formatTimesPreview(lumaScan.blackFrameTimes)}）`,
    });
  } else if (lumaScan.blackFrameCount >= 1) {
    issues.push({
      code: 'BLACK_FRAMES',
      level: 'warn',
      message: `检测到 ${lumaScan.blackFrameCount} 帧纯黑帧（YAVG<12，出现于 ${formatTimesPreview(lumaScan.blackFrameTimes)}）`,
    });
  }

  const hasFail = issues.some((i) => i.level === 'fail');
  const hasWarn = issues.some((i) => i.level === 'warn');
  const level: 'pass' | 'warn' | 'fail' = hasFail ? 'fail' : hasWarn ? 'warn' : 'pass';

  return {
    passed: !hasFail,
    level,
    issues,
    metrics: {
      duration: meta.durationSec,
      width: meta.width,
      height: meta.height,
      fps: meta.fps,
      hasAudio: meta.hasAudio,
      meanVolumeDb,
      whiteFlashCount: lumaScan.whiteFlashCount,
      blackFrameCount: lumaScan.blackFrameCount,
      whiteFlashTimes: lumaScan.whiteFlashTimes,
      blackFrameTimes: lumaScan.blackFrameTimes,
    },
    checkedAt,
  };
}

function scanExtremeLuminanceFrames(videoPath: string): Promise<{ whiteFlashFrames: number; blackFrames: number }> {
  return new Promise((resolve) => {
    const W = 64;
    const H = 36;
    const frameBytes = W * H * 3;
    const child = spawn(getFfmpegPath(), [
      '-v',
      'error',
      '-i',
      videoPath,
      '-vf',
      `fps=4,scale=${W}:${H}:flags=fast_bilinear`,
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.on('error', () => resolve({ whiteFlashFrames: 0, blackFrames: 0 }));
    child.on('close', () => {
      const buf = Buffer.concat(chunks);
      const count = Math.floor(buf.length / frameBytes);
      let whiteFlashFrames = 0;
      let blackFrames = 0;
      for (let f = 0; f < count; f += 1) {
        const off = f * frameBytes;
        let whitePx = 0;
        let darkPx = 0;
        const pixels = W * H;
        for (let p = 0; p < pixels; p += 1) {
          const r = buf[off + p * 3];
          const g = buf[off + p * 3 + 1];
          const b = buf[off + p * 3 + 2];
          if (r >= 248 && g >= 248 && b >= 248) whitePx += 1;
          if (r <= 8 && g <= 8 && b <= 8) darkPx += 1;
        }
        if (whitePx / pixels >= 0.72) whiteFlashFrames += 1;
        if (darkPx / pixels >= 0.96) blackFrames += 1;
      }
      resolve({ whiteFlashFrames, blackFrames });
    });
  });
}

/**
 * Concat segment clips (normalized to CFR 30fps + loudnorm) and overlay transparent RGBA PNG captions in 1 FFmpeg pass.
 * Zero Remotion, zero Headless Chrome — renders in ~2-5s.
 */
export async function composeFinalVideo(options: {
  segmentVideos: string[];
  overlays: CaptionOverlayInput[];
  outputPath: string;
}): Promise<{ outputPath: string; durationSec: number }> {
  const { segmentVideos, overlays, outputPath } = options;
  if (!segmentVideos.length) throw new Error('至少需要 1 个视频片段才能合成成片');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const workDir = path.join(path.dirname(outputPath), '_compose_tmp');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    // 1. Normalize each clip to constant 30fps CFR + 48kHz stereo AAC + loudnorm to prevent A/V drift
    const normPaths: string[] = [];
    const refMeta = await probeMedia(segmentVideos[0]);
    const targetW = refMeta.width || 1080;
    const targetH = refMeta.height || 1920;

    for (let i = 0; i < segmentVideos.length; i += 1) {
      const segIn = segmentVideos[i];
      const segMeta = await probeMedia(segIn);
      const segOut = path.join(workDir, `norm_${String(i + 1).padStart(2, '0')}.mp4`);
      const args = ['-v', 'error', '-y', '-i', segIn];
      if (!segMeta.hasAudio) {
        args.push('-f', 'lavfi', '-t', String(segMeta.durationSec), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
      }
      args.push(
        '-vf',
        `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2,fps=30`,
        '-vsync',
        'cfr',
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-crf',
        '20',
        '-pix_fmt',
        'yuv420p',
        '-af',
        'loudnorm=I=-16:TP=-1.5:LRA=11',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-shortest',
        segOut,
      );
      await execFileAsync(getFfmpegPath(), args);
      normPaths.push(segOut);
    }

    // 2. Concat normalized CFR segments losslessly
    let baseVideo = normPaths[0];
    if (normPaths.length > 1) {
      const listFile = path.join(workDir, 'concat.txt');
      fs.writeFileSync(
        listFile,
        normPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n',
        'utf8',
      );
      baseVideo = path.join(workDir, 'concat_base.mp4');
      await execFileAsync(getFfmpegPath(), [
        '-v',
        'error',
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listFile,
        '-c',
        'copy',
        baseVideo,
      ]);
    }

    // 3. Apply Canvas-exported RGBA PNG caption overlays in one FFmpeg filter_complex pass
    const validOverlays = overlays.filter((o) => o.pngPath && fs.existsSync(o.pngPath) && o.endSec > o.startSec);
    if (validOverlays.length === 0) {
      fs.copyFileSync(baseVideo, outputPath);
    } else {
      const args = ['-v', 'error', '-y', '-i', baseVideo];
      const filterParts: string[] = [];
      let prev = '0:v';
      validOverlays.forEach((ov, idx) => {
        args.push('-i', ov.pngPath);
        const inpIdx = idx + 1;
        const outLabel = idx === validOverlays.length - 1 ? 'vout' : `v${idx + 1}`;
        filterParts.push(
          `[${prev}][${inpIdx}:v]overlay=0:0:enable='between(t,${ov.startSec.toFixed(3)},${ov.endSec.toFixed(3)})'[${outLabel}]`,
        );
        prev = outLabel;
      });
      args.push(
        '-filter_complex',
        filterParts.join(';'),
        '-map',
        '[vout]',
        '-map',
        '0:a?',
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-crf',
        '20',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        outputPath,
      );
      await execFileAsync(getFfmpegPath(), args);
    }

    const outMeta = await probeMedia(outputPath);
    return { outputPath, durationSec: outMeta.durationSec };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Extract a single high-quality frame from a video at a specified timestamp (seconds).
 */
export async function extractFrameAtSec(videoPath: string, sec: number, outPath: string): Promise<string> {
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error('找不到原视频文件，无法抽取对应时刻帧');
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const safeSec = Math.max(0, Number.isFinite(sec) ? sec : 0);
  await execFileAsync(getFfmpegPath(), [
    '-v',
    'error',
    '-y',
    '-ss',
    safeSec.toFixed(2),
    '-i',
    videoPath,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    outPath,
  ]);
  return outPath;
}

export interface WhiteBgCheckResult {
  isCleanWhite: boolean;
  edgeRatio: number;
  paddedPath?: string;
}

/**
 * Inspect whether an uploaded product image already has a clean white (or transparent) background.
 * - If clean white (>= 90% border pixels near #FFFFFF): losslessly center & pad onto target aspect #FFFFFF canvas.
 * - If non-white (lifestyle/scene photo): return isCleanWhite=false so Step 2 runs AI white-bg extraction.
 */
export async function checkAndPadWhiteBg(
  imagePath: string,
  aspectRatio: string,
  outPath: string,
): Promise<WhiteBgCheckResult> {
  if (!imagePath || !fs.existsSync(imagePath)) {
    return { isCleanWhite: false, edgeRatio: 0 };
  }
  const W = 64;
  const H = 64;
  const rgbBuf = await new Promise<Buffer>((resolve) => {
    const child = spawn(getFfmpegPath(), [
      '-v',
      'error',
      '-i',
      imagePath,
      '-filter_complex',
      `color=white:s=${W}x${H}[bg];[0:v]scale=${W}:${H}:flags=fast_bilinear,format=rgba[fg];[bg][fg]overlay=0:0:shortest=1,format=rgb24`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.on('error', () => resolve(Buffer.alloc(0)));
    child.on('close', () => resolve(Buffer.concat(chunks)));
  });

  if (rgbBuf.length < W * H * 3) {
    return { isCleanWhite: false, edgeRatio: 0 };
  }

  let borderTotal = 0;
  let borderWhite = 0;
  const band = 4;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (x >= band && x < W - band && y >= band && y < H - band) continue;
      borderTotal += 1;
      const off = (y * W + x) * 3;
      const r = rgbBuf[off];
      const g = rgbBuf[off + 1];
      const b = rgbBuf[off + 2];
      const minC = Math.min(r, g, b);
      const maxC = Math.max(r, g, b);
      if (minC >= 240 && maxC - minC <= 14) {
        borderWhite += 1;
      }
    }
  }
  const edgeRatio = borderTotal > 0 ? Math.round((borderWhite / borderTotal) * 1000) / 1000 : 0;
  if (edgeRatio < 0.9) {
    return { isCleanWhite: false, edgeRatio };
  }

  const targetW =
    aspectRatio === '16:9' ? 1920 : aspectRatio === '4:3' ? 1440 : 1080;
  const targetH =
    aspectRatio === '16:9'
      ? 1080
      : aspectRatio === '4:3'
        ? 1080
        : aspectRatio === '1:1'
          ? 1080
          : aspectRatio === '3:4'
            ? 1440
            : 1920;
  const innerW = Math.round(targetW * 0.82);
  const innerH = Math.round(targetH * 0.82);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  await execFileAsync(getFfmpegPath(), [
    '-v',
    'error',
    '-y',
    '-i',
    imagePath,
    '-filter_complex',
    `color=white:s=${targetW}x${targetH}[bg];[0:v]scale=${innerW}:${innerH}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,format=rgb24`,
    '-frames:v',
    '1',
    outPath,
  ]);
  return { isCleanWhite: true, edgeRatio, paddedPath: outPath };
}

export interface WhiteBgCleanResult {
  cleaned: boolean;
  watermarkCleared: boolean;
  floodedPixels: number;
  cornerWhiteRatio: number;
}

/**
 * Pure-pixel local white-background cleaner for BYOK generated reference images (0 LLM cost).
 * - Checks top-left, top-right, bottom-left corner patches: if >= 85% pixels are near-white (>= 240),
 *   treats the image as a white-bg cutout.
 * - Clears isolated small watermark in the bottom-right corner to #FFFFFF (only if its inner seam is near-white
 *   so real subjects extending into the corner are never clipped).
 * - Runs 4-neighbor BFS flood-fill from image borders to normalize outer near-white / light-gray edges to #FFFFFF.
 */
export async function cleanWhiteBgPixels(imagePath: string): Promise<WhiteBgCleanResult> {
  if (!imagePath || !fs.existsSync(imagePath)) {
    return { cleaned: false, watermarkCleared: false, floodedPixels: 0, cornerWhiteRatio: 0 };
  }
  const meta = await probeMedia(imagePath);
  const W = meta.width;
  const H = meta.height;
  if (!W || !H || W * H > 45_000_000) {
    return { cleaned: false, watermarkCleared: false, floodedPixels: 0, cornerWhiteRatio: 0 };
  }

  const rgbBuf = await new Promise<Buffer>((resolve) => {
    const child = spawn(getFfmpegPath(), [
      '-v',
      'error',
      '-i',
      imagePath,
      '-filter_complex',
      `color=white:s=${W}x${H},format=rgb24[bg];[0:v]format=rgba[fg];[bg][fg]overlay=0:0:shortest=1:format=rgb,format=rgb24`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.on('error', () => resolve(Buffer.alloc(0)));
    child.on('close', () => resolve(Buffer.concat(chunks)));
  });

  if (rgbBuf.length < W * H * 3) {
    return { cleaned: false, watermarkCleared: false, floodedPixels: 0, cornerWhiteRatio: 0 };
  }

  const isNearPureWhite = (off: number): boolean => {
    const r = rgbBuf[off];
    const g = rgbBuf[off + 1];
    const b = rgbBuf[off + 2];
    return r >= 240 && g >= 240 && b >= 240;
  };

  // 1. Inspect the 3 non-bottom-right corners (TL, TR, BL)
  const cw = Math.max(8, Math.min(48, Math.round(W * 0.05)));
  const ch = Math.max(8, Math.min(48, Math.round(H * 0.05)));
  const corners: Array<[number, number]> = [
    [0, 0],
    [W - cw, 0],
    [0, H - ch],
  ];
  let cornerTotal = 0;
  let cornerWhite = 0;
  for (const [cx, cy] of corners) {
    for (let y = cy; y < cy + ch; y += 1) {
      for (let x = cx; x < cx + cw; x += 1) {
        cornerTotal += 1;
        if (isNearPureWhite((y * W + x) * 3)) cornerWhite += 1;
      }
    }
  }
  const cornerWhiteRatio = cornerTotal > 0 ? Math.round((cornerWhite / cornerTotal) * 1000) / 1000 : 0;
  if (cornerWhiteRatio < 0.85) {
    return { cleaned: false, watermarkCleared: false, floodedPixels: 0, cornerWhiteRatio };
  }

  // 2. Clear potential isolated bottom-right watermark patch to #FFFFFF if its top & left seams are clean near-white
  let watermarkCleared = false;
  const wmW = Math.max(24, Math.min(Math.round(W * 0.16), 240));
  const wmH = Math.max(20, Math.min(Math.round(H * 0.1), 160));
  const wmX0 = Math.max(0, W - wmW);
  const wmY0 = Math.max(0, H - wmH);
  let seamTotal = 0;
  let seamWhite = 0;
  for (let x = wmX0; x < W; x += 1) {
    seamTotal += 1;
    const off = (wmY0 * W + x) * 3;
    if (rgbBuf[off] >= 225 && rgbBuf[off + 1] >= 225 && rgbBuf[off + 2] >= 225) seamWhite += 1;
  }
  for (let y = wmY0; y < H; y += 1) {
    seamTotal += 1;
    const off = (y * W + wmX0) * 3;
    if (rgbBuf[off] >= 225 && rgbBuf[off + 1] >= 225 && rgbBuf[off + 2] >= 225) seamWhite += 1;
  }
  if (seamTotal > 0 && seamWhite / seamTotal >= 0.92) {
    let dirtyInPatch = 0;
    for (let y = wmY0; y < H; y += 1) {
      for (let x = wmX0; x < W; x += 1) {
        const off = (y * W + x) * 3;
        if (rgbBuf[off] < 245 || rgbBuf[off + 1] < 245 || rgbBuf[off + 2] < 245) {
          dirtyInPatch += 1;
        }
        rgbBuf[off] = 255;
        rgbBuf[off + 1] = 255;
        rgbBuf[off + 2] = 255;
      }
    }
    watermarkCleared = dirtyInPatch > 0;
  }

  // 3. BFS 4-neighbor flood-fill from image borders to normalize light-gray / off-white background to pure #FFFFFF
  const visited = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  let qHead = 0;
  let qTail = 0;

  const isFloodableBg = (idx: number): boolean => {
    const off = idx * 3;
    const r = rgbBuf[off];
    const g = rgbBuf[off + 1];
    const b = rgbBuf[off + 2];
    const minC = Math.min(r, g, b);
    const maxC = Math.max(r, g, b);
    return minC >= 226 && maxC - minC <= 18;
  };

  const tryPush = (x: number, y: number): void => {
    const idx = y * W + x;
    if (visited[idx]) return;
    if (!isFloodableBg(idx)) return;
    visited[idx] = 1;
    queue[qTail++] = idx;
  };

  for (let x = 0; x < W; x += 1) {
    tryPush(x, 0);
    tryPush(x, H - 1);
  }
  for (let y = 1; y < H - 1; y += 1) {
    tryPush(0, y);
    tryPush(W - 1, y);
  }

  let floodedPixels = 0;
  while (qHead < qTail) {
    const idx = queue[qHead++];
    const off = idx * 3;
    if (rgbBuf[off] !== 255 || rgbBuf[off + 1] !== 255 || rgbBuf[off + 2] !== 255) {
      rgbBuf[off] = 255;
      rgbBuf[off + 1] = 255;
      rgbBuf[off + 2] = 255;
      floodedPixels += 1;
    }
    const x = idx % W;
    const y = (idx - x) / W;
    if (x > 0) tryPush(x - 1, y);
    if (x + 1 < W) tryPush(x + 1, y);
    if (y > 0) tryPush(x, y - 1);
    if (y + 1 < H) tryPush(x, y + 1);
  }

  if (!watermarkCleared && floodedPixels === 0) {
    return { cleaned: false, watermarkCleared: false, floodedPixels: 0, cornerWhiteRatio };
  }

  // 4. Write cleaned RGB24 back to imagePath atomically via temp file
  const tmpOut = `${imagePath}.clean${path.extname(imagePath) || '.png'}`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(getFfmpegPath(), [
      '-v',
      'error',
      '-y',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-s',
      `${W}x${H}`,
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      tmpOut,
    ]);
    let errText = '';
    child.stderr.on('data', (d: Buffer) => {
      errText += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(tmpOut)) resolve();
      else reject(new Error(errText || `FFmpeg 写回白底图失败 (code ${code})`));
    });
    child.stdin.end(rgbBuf);
  });
  fs.renameSync(tmpOut, imagePath);

  return { cleaned: true, watermarkCleared, floodedPixels, cornerWhiteRatio };
}
