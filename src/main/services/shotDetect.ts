import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import * as ort from 'onnxruntime-node';
import { getFfmpegPath, getTransnetModelPath } from './paths';
import { probeMedia } from './ffmpeg';

const execFileAsync = promisify(execFile);

export interface ShotDetectResult {
  detector: 'transnetv2-onnx' | 'ffmpeg-scdet';
  durationSec: number;
  frameCount: number;
  cuts: number[];
  elapsedMs: number;
}

function decodeSmallRgbFrames(videoPath: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(getFfmpegPath(), [
      '-v',
      'error',
      '-i',
      videoPath,
      '-vf',
      'scale=48:27:flags=area',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`FFmpeg 抽帧失败 (exit ${code}): ${stderr.slice(0, 200)}`));
      else resolve(Buffer.concat(chunks));
    });
  });
}

async function fallbackFfmpegScdet(videoPath: string, durationSec: number): Promise<number[]> {
  try {
    const { stderr } = await execFileAsync(getFfmpegPath(), [
      '-v',
      'info',
      '-i',
      videoPath,
      '-vf',
      'scdet=t=10.0',
      '-an',
      '-f',
      'null',
      '-',
    ]);
    const cuts: number[] = [];
    for (const m of stderr.matchAll(/lavfi\.scd\.time:\s*(\d+(?:\.\d+)?)/g)) {
      const t = Math.round(Number(m[1]) * 1000) / 1000;
      if (t >= 0.25 && t <= durationSec - 0.25) cuts.push(t);
    }
    return cuts;
  } catch {
    return [];
  }
}

export async function detectShotCuts(videoPath: string, threshold = 0.5): Promise<ShotDetectResult> {
  const t0 = Date.now();
  const meta = await probeMedia(videoPath);
  const modelPath = getTransnetModelPath();

  if (!fs.existsSync(modelPath)) {
    const cuts = await fallbackFfmpegScdet(videoPath, meta.durationSec);
    return {
      detector: 'ffmpeg-scdet',
      durationSec: meta.durationSec,
      frameCount: Math.round(meta.durationSec * meta.fps),
      cuts,
      elapsedMs: Date.now() - t0,
    };
  }

  const rawBuf = await decodeSmallRgbFrames(videoPath);
  const frameBytes = 48 * 27 * 3; // 3888 bytes per RGB frame
  const n = Math.floor(rawBuf.length / frameBytes);
  if (n < 2) {
    return {
      detector: 'transnetv2-onnx',
      durationSec: meta.durationSec,
      frameCount: n,
      cuts: [],
      elapsedMs: Date.now() - t0,
    };
  }

  const session = await ort.InferenceSession.create(modelPath, {
    intraOpNumThreads: 2,
    interOpNumThreads: 1,
    logSeverityLevel: 3,
  });

  try {
    const inName = session.inputNames[0];
    const outName = session.outputNames.includes('output') ? 'output' : session.outputNames[0];
    const rawMeta = session.inputMetadata as unknown;
    const inMeta = Array.isArray(rawMeta)
      ? (rawMeta[0] as { type?: string } | undefined)
      : (rawMeta as Record<string, { type?: string }> | undefined)?.[inName];
    const useUint8 = Boolean(inMeta?.type && String(inMeta.type).toLowerCase().includes('uint8'));

    // Standard TransNetV2 100-frame window with 25-frame edge padding advancing by 50
    const noPadEnd = n % 50 !== 0 ? 50 - (n % 50) : 50;
    const totalPadded = 25 + n + noPadEnd + 25;
    const padded = Buffer.allocUnsafe(totalPadded * frameBytes);
    const firstFrame = rawBuf.subarray(0, frameBytes);
    const lastFrame = rawBuf.subarray((n - 1) * frameBytes, n * frameBytes);

    for (let i = 0; i < 25; i += 1) {
      firstFrame.copy(padded, i * frameBytes);
    }
    rawBuf.copy(padded, 25 * frameBytes, 0, n * frameBytes);
    for (let i = 0; i < noPadEnd + 25; i += 1) {
      lastFrame.copy(padded, (25 + n + i) * frameBytes);
    }

    const probs = new Float32Array(n);
    const winElems = 100 * 27 * 48 * 3;

    for (let pos = 0; pos + 100 <= totalPadded && pos < n; pos += 50) {
      const slice = padded.subarray(pos * frameBytes, (pos + 100) * frameBytes);
      let tensor: ort.Tensor;
      if (useUint8) {
        tensor = new ort.Tensor('uint8', new Uint8Array(slice.buffer, slice.byteOffset, winElems), [1, 100, 27, 48, 3]);
      } else {
        const f32 = new Float32Array(winElems);
        for (let k = 0; k < winElems; k += 1) f32[k] = slice[k];
        tensor = new ort.Tensor('float32', f32, [1, 100, 27, 48, 3]);
      }
      const res = await session.run({ [inName]: tensor });
      const outData = res[outName].data as Float32Array;
      const take = Math.min(50, n - pos);
      for (let j = 0; j < take; j += 1) {
        probs[pos + j] = outData[25 + j];
      }
    }

    // Group continuous p > threshold segments and take peak frame -> clean deduped cut seconds
    const rawCuts: number[] = [];
    const edgeGuard = meta.durationSec > 0.5 ? 0.25 : 0.05;
    let i = 0;
    while (i < n) {
      if (probs[i] > threshold) {
        let bestIdx = i;
        let bestP = probs[i];
        let j = i + 1;
        while (j < n && probs[j] > threshold) {
          if (probs[j] > bestP) {
            bestP = probs[j];
            bestIdx = j;
          }
          j += 1;
        }
        const cutFrame = Math.min(n - 1, bestIdx + 1);
        const tSec = Math.round((cutFrame / Math.max(1, n)) * meta.durationSec * 1000) / 1000;
        if (tSec >= edgeGuard && tSec <= meta.durationSec - edgeGuard) {
          rawCuts.push(tSec);
        }
        i = j;
      } else {
        i += 1;
      }
    }

    // Deduplicate boundaries closer than 0.15s
    const cuts: number[] = [];
    for (const c of rawCuts.sort((a, b) => a - b)) {
      if (!cuts.length || c - cuts[cuts.length - 1] >= 0.15) {
        cuts.push(c);
      }
    }

    // Fallback union with ffmpeg scdet when neural detector misses hard cuts on static-background clips (> 6s)
    if (cuts.length === 0 && meta.durationSec > 6.0) {
      const scdetCuts = await fallbackFfmpegScdet(videoPath, meta.durationSec);
      for (const c of scdetCuts.sort((a, b) => a - b)) {
        if (!cuts.length || c - cuts[cuts.length - 1] >= 0.25) {
          cuts.push(c);
        }
      }
    }

    return {
      detector: 'transnetv2-onnx',
      durationSec: meta.durationSec,
      frameCount: n,
      cuts,
      elapsedMs: Date.now() - t0,
    };
  } finally {
    await session.release();
  }
}
