import crypto from 'node:crypto';
import fs from 'node:fs';

export async function fingerprint(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function analysisKeys(args: {
  sourceHash?: string; tier: string; aspectRatio: string; cuts: number[]; targetLanguage?: string;
  swapProductName: string; swapProductNote: string; productAngles?: unknown[];
}, images: string[]) {
  if (!args.sourceHash) return undefined;
  const key = (parts: unknown[]) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const source_key = key(['analysis-v2-audio', args.sourceHash, args.tier, args.aspectRatio, args.cuts,
    args.targetLanguage?.trim() || 'follow']);
  const plan_key = key([source_key, args.swapProductName, args.swapProductNote,
    args.productAngles || [], await Promise.all(images.map(fingerprint))]);
  return { source_key, plan_key };
}
