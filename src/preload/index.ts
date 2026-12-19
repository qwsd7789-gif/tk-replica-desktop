import { contextBridge, ipcRenderer, webUtils } from 'electron';

const api = {
  appInfo: () => ipcRenderer.invoke('app:info'),
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  pickVideo: () => ipcRenderer.invoke('dialog:pickVideo'),
  pickVideos: () => ipcRenderer.invoke('dialog:pickVideos'),
  pickImages: () => ipcRenderer.invoke('dialog:pickImages'),
  pickWorkflowFile: () => ipcRenderer.invoke('dialog:pickWorkflowFile'),
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
  openPath: (targetPath: string) => ipcRenderer.invoke('shell:openPath', targetPath),

  projects: {
    copyAnalysis: (jobId: string) => ipcRenderer.invoke('projects:copyAnalysis', jobId),
    list: () => ipcRenderer.invoke('projects:list'),
    get: (jobId: string) => ipcRenderer.invoke('projects:get', jobId),
    save: (rec: Record<string, unknown>) => ipcRenderer.invoke('projects:save', rec),
    delete: (jobId: string) => ipcRenderer.invoke('projects:delete', jobId),
  },

  cloud: {
    setApiBase: (apiBase: string) => ipcRenderer.invoke('cloud:setApiBase', apiBase),
    healthz: () => ipcRenderer.invoke('cloud:healthz'),
    sendCode: (email: string, purpose: 'register' | 'reset') =>
      ipcRenderer.invoke('cloud:sendCode', email, purpose),
    register: (email: string, password: string, code: string) =>
      ipcRenderer.invoke('cloud:register', email, password, code),
    login: (email: string, password: string) => ipcRenderer.invoke('cloud:login', email, password),
    logout: () => ipcRenderer.invoke('cloud:logout'),
    me: () => ipcRenderer.invoke('cloud:me'),
    redeem: (code: string) => ipcRenderer.invoke('cloud:redeem', code),
    version: () => ipcRenderer.invoke('cloud:version'),
    listTasks: () => ipcRenderer.invoke('cloud:listTasks'),
    getTask: (taskId: string) => ipcRenderer.invoke('cloud:getTask', taskId),
    submitPack: (args: Record<string, unknown>) => ipcRenderer.invoke('cloud:submitPack', args),
    submitReswap: (args: Record<string, unknown>) => ipcRenderer.invoke('cloud:submitReswap', args),
    rerollRef: (args: Record<string, unknown>) => ipcRenderer.invoke('cloud:rerollRef', args),
    adjustPrompt: (args: Record<string, unknown>) => ipcRenderer.invoke('cloud:adjustPrompt', args),
  },

  providers: {
    load: () => ipcRenderer.invoke('providers:load'),
    save: (state: Record<string, unknown>) => ipcRenderer.invoke('providers:save', state),
    test: (providerId: string) => ipcRenderer.invoke('providers:test', providerId),
    fetchRunningHubNodes: (providerId: string) => ipcRenderer.invoke('providers:fetchRunningHubNodes', providerId),
    generateImage: (args: Record<string, unknown>) => ipcRenderer.invoke('providers:generateImage', args),
    generateVideo: (args: Record<string, unknown>) => ipcRenderer.invoke('providers:generateVideo', args),
  },

  media: {
    prepare: (sourceVideoPath: string) => ipcRenderer.invoke('media:prepare', sourceVideoPath),
    probe: (videoPath: string) => ipcRenderer.invoke('media:probe', videoPath),
    l0qc: (args: {
      videoPath: string;
      opts?: { expectedDuration?: number; expectedAspect?: string; expectSpeech?: boolean };
    }) => ipcRenderer.invoke('media:l0qc', args),
    extractFrame: (args: { videoPath: string; sec: number; outPath: string }) =>
      ipcRenderer.invoke('media:extractFrame', args),
    prepareWhiteProduct: (args: { imagePath: string; aspectRatio: string; outPath: string }) =>
      ipcRenderer.invoke('media:prepareWhiteProduct', args),
    composeFinal: (args: Record<string, unknown>) => ipcRenderer.invoke('media:composeFinal', args),
    exportJianying: (args: Record<string, unknown>) => ipcRenderer.invoke('media:exportJianying', args),
  },

  compiler: {
    compile: (args: Record<string, unknown>) => ipcRenderer.invoke('compiler:compile', args),
  },
};

contextBridge.exposeInMainWorld('tkApi', api);
export type TkDesktopApi = typeof api;
