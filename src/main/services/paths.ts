import fs from 'node:fs';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';

export function unwrapAsarPath(rawPath: string): string {
  if (!rawPath) return rawPath;
  if (rawPath.includes('app.asar') && !rawPath.includes('app.asar.unpacked')) {
    const candidate = rawPath.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(candidate)) return candidate;
  }
  return rawPath;
}

export function getFfmpegPath(): string {
  const bundled = typeof ffmpegStatic === 'string' ? unwrapAsarPath(ffmpegStatic) : '';
  if (bundled && fs.existsSync(bundled)) return bundled;
  return 'ffmpeg';
}

export function getTransnetModelPath(): string {
  const candidates: string[] = [];
  if (process.resourcesPath) {
    candidates.push(
      path.join(process.resourcesPath, 'app.asar.unpacked', 'resources', 'models', 'transnetv2.onnx'),
      path.join(process.resourcesPath, 'resources', 'models', 'transnetv2.onnx'),
      path.join(process.resourcesPath, 'models', 'transnetv2.onnx'),
    );
  }
  candidates.push(
    path.resolve(process.cwd(), 'resources', 'models', 'transnetv2.onnx'),
    path.resolve(__dirname, '../../resources/models/transnetv2.onnx'),
    path.resolve(__dirname, '../../../resources/models/transnetv2.onnx'),
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}
