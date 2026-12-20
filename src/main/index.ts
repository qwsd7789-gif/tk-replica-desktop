import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CloudApiClient } from './services/cloudApi';
import { analysisKeys, fingerprint } from './services/analysisKeys';
import {
  buildDialogueOverride,
  compileAndPrecheckStoryboard,
  type CompileAndPrecheckArgs,
} from './services/compilerBridge';
import {
  checkAndPadWhiteBg,
  composeFinalVideo,
  extractFrameAtSec,
  prepareLocalMedia,
  probeMedia,
  runL0DeterministicQc,
} from './services/ffmpeg';
import { exportJianyingDraft, type SrtTimelineEntry } from './services/jianyingExport';
import { getFfmpegPath, getTransnetModelPath } from './services/paths';
import { ProjectStore, type ProjectRecord } from './services/projectStore';
import { ProviderRegistry, type ProvidersState } from './services/providers';
import { detectShotCuts } from './services/shotDetect';

export { buildDialogueOverride, compileAndPrecheckStoryboard };

// Physically isolate desktop userData from any legacy workbench
app.setName('TK Replica Studio');

let mainWindow: BrowserWindow | null = null;
const cloud = new CloudApiClient('https://tk-api.haocheng.de5.net');
let providerRegistry: ProviderRegistry;
let projectStore: ProjectStore;

// Always upload fresh relay object keys because cloud Stage-1 tasks delete relay inputs upon completion.
async function uploadImageFresh(localPath: string): Promise<string> {
  return cloud.uploadFileToOss('image', localPath);
}

function getAuthFile(): string {
  return path.join(app.getPath('userData'), 'cloud_session.json');
}

function getProjectsRoot(): string {
  const dir = path.join(app.getPath('userData'), 'projects');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function persistSession(): void {
  const st = cloud.getState();
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(getAuthFile(), JSON.stringify(st, null, 2), 'utf8');
}

function restoreSession(): void {
  try {
    const f = getAuthFile();
    if (fs.existsSync(f)) {
      const saved = JSON.parse(fs.readFileSync(f, 'utf8'));
      cloud.setState(saved);
    }
  } catch {
    // ignore corrupt session file
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1420,
    height: 900,
    minWidth: 1080,
    minHeight: 720,
    title: 'TK Replica Studio',
    backgroundColor: '#080809',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
    },
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // 还有视频在制作时关窗口，先确认，避免中断后云端已生成的结果没人收
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (!mainWindow) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['继续制作', '仍然退出'],
      defaultId: 0,
      cancelId: 0,
      message: '还有视频在制作中',
      detail: '现在退出会中断正在进行的步骤。下次打开点「继续制作」会自动接回云端已经做好的结果，不会重复扣分。',
    });
    if (choice === 1) event.preventDefault();
  });
}

function registerIpc(): void {
  // App & environment info
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    userData: app.getPath('userData'),
    projectsRoot: getProjectsRoot(),
    ffmpegPath: getFfmpegPath(),
    transnetModelExists: fs.existsSync(getTransnetModelPath()),
    session: {
      apiBase: cloud.getState().apiBase,
      email: cloud.getState().email,
      loggedIn: Boolean(cloud.getState().accessToken),
    },
  }));

  // File dialogs (including multi-select batch video picker & ComfyUI workflow picker)
  ipcMain.handle('dialog:pickVideo', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: '视频文件', extensions: ['mp4', 'mov', 'webm', 'mkv'] }],
    });
    return res.canceled ? null : res.filePaths[0];
  });

  ipcMain.handle('dialog:pickVideos', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '视频文件', extensions: ['mp4', 'mov', 'webm', 'mkv'] }],
    });
    return res.canceled ? [] : res.filePaths;
  });

  ipcMain.handle('dialog:pickImages', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    return res.canceled ? [] : res.filePaths;
  });

  ipcMain.handle('dialog:pickWorkflowFile', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: '工作流文件', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const filePath = res.filePaths[0];
    return { filePath, fileName: path.basename(filePath) };
  });

  ipcMain.handle('dialog:pickDirectory', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled || !res.filePaths[0] ? null : res.filePaths[0];
  });

  ipcMain.handle('shell:openPath', async (_e, targetPath: string) => {
    if (!targetPath || !fs.existsSync(targetPath)) throw new Error('文件或目录已移动或删除，请检查保存位置');
    shell.showItemInFolder(targetPath);
    return true;
  });

  // Persistent local project library
  ipcMain.handle('projects:copyAnalysis', (_e, id: string) =>
    projectStore.copyAnalysis(id, `proj_${crypto.randomUUID()}`));
  ipcMain.handle('projects:list', () => projectStore.list());
  ipcMain.handle('projects:get', (_e, jobId: string) => projectStore.get(jobId));
  ipcMain.handle('projects:save', (_e, rec: ProjectRecord) => projectStore.save(rec));
  ipcMain.handle('projects:delete', (_e, jobId: string) => projectStore.delete(jobId));

  // Cloud auth & credits
  ipcMain.handle('cloud:setApiBase', (_e, apiBase: string) => {
    cloud.setState({ apiBase });
    persistSession();
    return cloud.getState();
  });
  ipcMain.handle('cloud:healthz', () => cloud.healthz());
  ipcMain.handle('cloud:sendCode', (_e, email: string, purpose: 'register' | 'reset') =>
    cloud.sendEmailCode(email, purpose),
  );
  ipcMain.handle('cloud:register', async (_e, email: string, password: string, code: string) => {
    const res = await cloud.register(email, password, code);
    persistSession();
    return res;
  });
  ipcMain.handle('cloud:login', async (_e, email: string, password: string) => {
    const res = await cloud.login(email, password);
    persistSession();
    return res;
  });
  ipcMain.handle('cloud:logout', () => {
    cloud.setState({ accessToken: '', refreshToken: '', email: '' });
    persistSession();
    return { ok: true };
  });
  ipcMain.handle('cloud:me', () => cloud.getMe());
  ipcMain.handle('cloud:redeem', (_e, code: string) => cloud.redeemCode(code));
  ipcMain.handle('cloud:version', () => cloud.getClientVersion());
  ipcMain.handle('cloud:listTasks', () => cloud.listTasks(30));
  ipcMain.handle('cloud:getTask', (_e, taskId: string) => cloud.getTask(taskId));

  // Local media preparation (valid first frame + 0-3s hook_5x5.jpg + full sheet_1fps.jpg + 540p proxy + audio + neural cuts)
  ipcMain.handle('media:prepare', async (_e, sourceVideoPath: string) => {
    const jobId = `proj_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const workDir = path.join(getProjectsRoot(), jobId);
    const [prep, sourceHash] = await Promise.all([
      prepareLocalMedia(sourceVideoPath, path.join(workDir, '00_prep')), fingerprint(sourceVideoPath),
    ]);
    const shots = await detectShotCuts(prep.proxyVideoPath);
    // Cover-flash auto-skip: if neural cut detects Shot 1 <= 0.28s (platform cover thumbnail flash),
    // replace first_frame.jpg with Shot 2's real opening frame before uploading to cloud.
    let coverFlashSkipped: { coverEndSec: number; effectiveStartSec: number } | null = null;
    if (
      shots.cuts.length > 0 &&
      shots.cuts[0] > 0 &&
      shots.cuts[0] <= 0.28 &&
      prep.probe.durationSec - shots.cuts[0] >= 0.35
    ) {
      const effSec = Number((shots.cuts[0] + 0.05).toFixed(3));
      try {
        await extractFrameAtSec(sourceVideoPath, effSec, prep.firstFramePath);
        coverFlashSkipped = { coverEndSec: shots.cuts[0], effectiveStartSec: effSec };
      } catch {
        // Keep previously extracted valid firstFramePath on fallback
      }
    }
    return {
      jobId,
      workDir,
      sourceVideoPath,
      sourceHash,
      prep,
      shots,
      coverFlashSkipped,
    };
  });

  // Submit full analysis pack (uploads proxy, audio, product images, AND valid first_frame + hook_5x5 + sheet_1fps!)
  ipcMain.handle(
    'cloud:submitPack',
    async (
      _e,
      args: {
        requestId: string;
        sourceHash?: string;
        forceNew?: boolean;
        tier: 'efficiency' | 'quality';
        durationSec: number;
        aspectRatio: string;
        proxyVideoPath: string;
        audioPath: string | null;
        firstFramePath?: string;
        hookContactSheetPath?: string;
        fullSheetPath?: string;
        productImagePaths: string[];
        productAngles?: Array<{ index: number; label: string; best_for?: string }>;
        targetLanguage?: string;
        cuts: number[];
        swapProductName: string;
        swapProductNote: string;
      },
    ) => {
      const requestId = args.requestId;
      const seenFrames = new Set<string>();
      const validFrames: string[] = [];
      for (const fp of [args.firstFramePath, args.hookContactSheetPath, args.fullSheetPath]) {
        if (fp && !seenFrames.has(fp) && fs.existsSync(fp)) {
          seenFrames.add(fp);
          validFrames.push(fp);
        }
      }
      const validImages = (args.productImagePaths || [])
        .slice(0, 4)
        .filter((imgPath): imgPath is string => Boolean(imgPath && fs.existsSync(imgPath)));

      const keys = await analysisKeys(args, validImages);
      if (keys && !args.forceNew) {
        const hit = await cloud.reuseAnalysis({ request_id: requestId, ...keys });
        if (hit.task_id) return hit;
        if (hit.parent_task_id && (args.swapProductName.trim() || validImages.length)) {
          const [first, ...products] = await Promise.all([
            args.firstFramePath ? uploadImageFresh(args.firstFramePath) : '', ...validImages.map(uploadImageFresh),
          ]);
          return cloud.submitReswapTask(hit.parent_task_id, {
            ...keys, request_id: requestId, swap_product_name: args.swapProductName.trim() || '目标商品',
            swap_product_note: args.swapProductNote, image_oss_keys: products,
            frame_oss_keys: first ? [first] : [], product_angles: args.productAngles || [],
            target_language: args.targetLanguage === 'follow' ? '' : args.targetLanguage,
          });
        }
      }
      // Bounded parallel OSS uploads (max 4 concurrent) while strictly preserving key ordering
      const uploadTasks: Array<() => Promise<void>> = [];
      let audioOssKey = '';
      let videoOssKey = '';
      const frameOssKeys = new Array<string>(validFrames.length);
      const imageOssKeys = new Array<string>(validImages.length);

      if (args.audioPath && fs.existsSync(args.audioPath)) {
        const audioPath = args.audioPath;
        uploadTasks.push(async () => {
          audioOssKey = await cloud.uploadFileToOss('audio', audioPath);
        });
      }
      if (args.proxyVideoPath && fs.existsSync(args.proxyVideoPath)) {
        const proxyPath = args.proxyVideoPath;
        uploadTasks.push(async () => {
          videoOssKey = await cloud.uploadFileToOss('video', proxyPath);
        });
      }
      validFrames.forEach((fp, idx) => {
        uploadTasks.push(async () => {
          frameOssKeys[idx] = await uploadImageFresh(fp);
        });
      });
      validImages.forEach((imgPath, idx) => {
        uploadTasks.push(async () => {
          imageOssKeys[idx] = await uploadImageFresh(imgPath);
        });
      });

      const workerLimit = Math.min(4, Math.max(1, uploadTasks.length));
      let nextIdx = 0;
      await Promise.all(
        Array.from({ length: workerLimit }, async () => {
          while (nextIdx < uploadTasks.length) {
            const cur = nextIdx++;
            await uploadTasks[cur]();
          }
        }),
      );
      const targetLang = String(args.targetLanguage || '').trim();
      return cloud.submitPackTask({
        ...keys,
        request_id: requestId,
        tier: args.tier,
        duration_sec: args.durationSec,
        aspect_ratio: args.aspectRatio,
        audio_oss_key: audioOssKey,
        video_oss_key: videoOssKey,
        frame_oss_keys: frameOssKeys,
        image_oss_keys: imageOssKeys,
        cuts: args.cuts,
        swap_product_name: args.swapProductName,
        swap_product_note: args.swapProductNote,
        ...(targetLang && targetLang !== 'follow' ? { target_language: targetLang } : { target_language: '' }),
        ...(Array.isArray(args.productAngles) && args.productAngles.length
          ? { product_angles: args.productAngles }
          : {}),
      });
    },
  );

  // Quick reswap based on existing cloud task
  ipcMain.handle(
    'cloud:submitReswap',
    async (
      _e,
      args: {
        parentTaskId: string;
        swapProductName: string;
        swapProductNote: string;
        productImagePaths: string[];
        productAngles?: Array<{ index: number; label: string; best_for?: string }>;
        targetLanguage?: string;
      },
    ) => {
      const requestId = `reswap_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      const validImages = (args.productImagePaths || [])
        .slice(0, 4)
        .filter((imgPath): imgPath is string => Boolean(imgPath && fs.existsSync(imgPath)));
      const imageOssKeys = await Promise.all(validImages.map((imgPath) => uploadImageFresh(imgPath)));
      const targetLang = String(args.targetLanguage || '').trim();
      return cloud.submitReswapTask(args.parentTaskId, {
        request_id: requestId,
        swap_product_name: args.swapProductName,
        swap_product_note: args.swapProductNote,
        image_oss_keys: imageOssKeys,
        ...(targetLang && targetLang !== 'follow' ? { target_language: targetLang } : { target_language: '' }),
        ...(Array.isArray(args.productAngles) && args.productAngles.length
          ? { product_angles: args.productAngles }
          : {}),
      });
    },
  );

  // Stage 2 single-card reroll (character / scene)
  ipcMain.handle(
    'cloud:rerollRef',
    async (
      _e,
      args: {
        taskId: string;
        refIndex: number;
        previousCharacter?: string;
        previousScene?: string;
        userHint?: string;
      },
    ) =>
      cloud.rerollRef(args.taskId, {
        ref_index: args.refIndex,
        previous_character: args.previousCharacter || '',
        previous_scene: args.previousScene || '',
        user_hint: args.userHint || '',
      }),
  );

  // Stage 3 lightweight AI prompt adjust / language switch
  ipcMain.handle(
    'cloud:adjustPrompt',
    async (
      _e,
      args: {
        taskId: string;
        segmentIndex: number;
        currentPrompt: string;
        instruction?: string;
        targetLanguage?: string;
        aspectRatio?: string;
      },
    ) =>
      cloud.adjustPrompt(args.taskId, {
        segment_index: args.segmentIndex,
        current_prompt: args.currentPrompt,
        instruction: args.instruction || '',
        target_language: args.targetLanguage || '',
        aspect_ratio: args.aspectRatio || '',
      }),
  );

  // Local multi-model storyboard compilation + upgraded pack-level precheckPack
  ipcMain.handle('compiler:compile', (_e, args: CompileAndPrecheckArgs) =>
    compileAndPrecheckStoryboard(args),
  );

  // Separated Image & Video Model Registry + Multi-Engine Execution
  ipcMain.handle('providers:load', () => providerRegistry.load());
  ipcMain.handle('providers:save', (_e, nextState: ProvidersState) => providerRegistry.save(nextState));
  ipcMain.handle('providers:test', (_e, providerId: string) => providerRegistry.testConnection(providerId, cloud));
  ipcMain.handle('providers:fetchRunningHubNodes', (_e, providerId: string) =>
    providerRegistry.fetchRunningHubNodes(providerId),
  );
  ipcMain.handle(
    'providers:generateImage',
    async (
      _e,
      args: {
        modelKey?: string;
        prompt: string;
        aspectRatio: string;
        refImagePaths: string[];
        existingRefOssKeys?: string[];
        workDir: string;
        filename: string;
        requestId?: string;
        isWhiteBg?: boolean;
      },
    ) =>
      providerRegistry.generateImage({
        cloud,
        modelKey: args.modelKey,
        uploadImageCached: uploadImageFresh,
        prompt: args.prompt,
        aspectRatio: args.aspectRatio,
        refImagePaths: args.refImagePaths || [],
        existingRefOssKeys: args.existingRefOssKeys || [],
        workDir: args.workDir || getProjectsRoot(),
        filename: args.filename,
        requestId: args.requestId,
        isWhiteBg: Boolean(args.isWhiteBg),
      }),
  );
  ipcMain.handle(
    'providers:generateVideo',
    async (
      _e,
      args: {
        modelKey?: string;
        prompt: string;
        duration: number;
        aspectRatio: string;
        refImagePaths: string[];
        refOssKeys?: string[];
        workDir: string;
        filename: string;
        requestId?: string;
      },
    ) =>
      providerRegistry.generateVideo({
        cloud,
        modelKey: args.modelKey,
        uploadImageCached: uploadImageFresh,
        prompt: args.prompt,
        duration: args.duration,
        aspectRatio: args.aspectRatio,
        refImagePaths: args.refImagePaths || [],
        refOssKeys: args.refOssKeys || [],
        workDir: args.workDir || getProjectsRoot(),
        filename: args.filename,
        requestId: args.requestId,
      }),
  );

  // Local pure-FFmpeg tools: probe, L0 deterministic QC, frame extract, white-bg pad, clean concat & pure-video Jianying export
  ipcMain.handle('media:probe', (_e, videoPath: string) => probeMedia(videoPath));
  ipcMain.handle(
    'media:l0qc',
    (
      _e,
      args: {
        videoPath: string;
        opts?: { expectedDuration?: number; expectedAspect?: string; expectSpeech?: boolean };
      },
    ) => runL0DeterministicQc(args.videoPath, args.opts),
  );
  ipcMain.handle(
    'media:extractFrame',
    (_e, args: { videoPath: string; sec: number; outPath: string }) =>
      extractFrameAtSec(args.videoPath, args.sec, args.outPath),
  );
  ipcMain.handle(
    'media:prepareWhiteProduct',
    (_e, args: { imagePath: string; aspectRatio: string; outPath: string }) =>
      checkAndPadWhiteBg(args.imagePath, args.aspectRatio, args.outPath),
  );
  ipcMain.handle(
    'media:composeFinal',
    async (
      _e,
      args: {
        workDir: string;
        segmentVideos: string[];
      },
    ) => {
      const outDir = path.join(args.workDir || getProjectsRoot(), '06_post');
      const outputPath = path.join(outDir, `final_${Date.now().toString(36)}.mp4`);
      return composeFinalVideo({
        segmentVideos: args.segmentVideos,
        overlays: [],
        outputPath,
      });
    },
  );
  ipcMain.handle(
    'media:exportJianying',
    async (
      _e,
      args: {
        projectTitle: string;
        workDir: string;
        draftRootDir?: string;
        videoClips: string[];
        includeSrt?: boolean;
        audioTimeline?: SrtTimelineEntry[];
        clipRanges?: Array<{ start: number; end: number }>;
        dialogueReplacements?: Array<Record<string, unknown>>;
      },
    ) => {
      const targetRoot =
        args.draftRootDir && args.draftRootDir.trim()
          ? args.draftRootDir.trim()
          : path.join(args.workDir || getProjectsRoot(), '05_export', 'jianying_draft');
      return exportJianyingDraft({
        projectTitle: args.projectTitle,
        draftRootDir: targetRoot,
        videoClips: args.videoClips,
        includeSrt: Boolean(args.includeSrt),
        audioTimeline: args.audioTimeline || [],
        clipRanges: args.clipRanges,
        dialogueTransform: buildDialogueOverride(args.dialogueReplacements || []),
      });
    },
  );
}

app.whenReady().then(() => {
  providerRegistry = new ProviderRegistry(app.getPath('userData'));
  projectStore = new ProjectStore(getProjectsRoot());
  restoreSession();
  cloud.setOnStateChange(() => persistSession());
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
