const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ltm', {
  getAppVersion: () => ipcRenderer.invoke('brainstorm:get-app-version'),
  getDefaultModelPath: () =>
    ipcRenderer.invoke('brainstorm:get-default-model-path'),
  getModels: () => ipcRenderer.invoke('brainstorm:get-models'),
  getModelInfo: (model) => ipcRenderer.invoke('brainstorm:get-model-info', model),
  getChatHistory: (persona) => ipcRenderer.invoke('brainstorm:get-chat-history', { persona }),
  clearChatHistory: (persona) => ipcRenderer.invoke('brainstorm:clear-chat-history', { persona }),
  getPersonas: () => ipcRenderer.invoke('brainstorm:get-personas'),
  getPersonaAvatar: (name) => ipcRenderer.invoke('brainstorm:get-persona-avatar', name),
  readPersona: (filePath) => ipcRenderer.invoke('brainstorm:read-persona', filePath),
  savePersonaSettings: (name, model, isolate, contextLength, thinking) =>
    ipcRenderer.invoke('brainstorm:save-persona-settings', { name, model, isolate, context_length: contextLength, thinking }),
  getPersonaSettings: (name) =>
    ipcRenderer.invoke('brainstorm:get-persona-settings', { name }),

  ingest: (text, projectTags = [], persona = 'Global') =>
    ipcRenderer.invoke('brainstorm:ingest', { text, projectTags, persona }),

  retrieve: (query, limit = 5, persona = 'Global', isolate = false) =>
    ipcRenderer.invoke('brainstorm:retrieve', { query, limit, persona, isolate }),

  clearMemory: () => ipcRenderer.invoke('brainstorm:clear'),
  cleanupOrphanedData: () => ipcRenderer.invoke('brainstorm:cleanup-orphaned-data'),

  initRagChat: (modelPath, personaText) =>
    ipcRenderer.invoke('brainstorm:rag-chat', { modelPath, systemPrompt: personaText }),

  streamRag: (prompt) =>
    ipcRenderer.invoke('brainstorm:stream-rag', { prompt }),
  streamRagResponse: (payload) =>
    ipcRenderer.invoke('brainstorm:stream-rag', {
      prompt: payload?.text ?? '',
      image: payload?.image ?? null,
      persona: payload?.persona ?? 'Global',
      isolate: payload?.isolate ?? false,
      contextLength: payload?.contextLength ?? 8192,
      thinkingMode: payload?.thinkingMode ?? false
    }),

  onStreamChunk: (callback) => {
    ipcRenderer.on('brainstorm:stream-chunk', (_, { chunk }) => callback(chunk));
  },

  onStreamDone: (callback) => {
    ipcRenderer.on('brainstorm:stream-done', (_, { finalText }) => callback(finalText ?? ''));
  },

  onStreamError: (callback) => {
    ipcRenderer.on('brainstorm:stream-error', (_, { error }) => callback(error));
  },

  onVramUpdate: (callback) => {
    ipcRenderer.on('status:vram', (_, stats) => callback(stats));
  },
});
