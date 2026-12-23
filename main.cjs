const { app, BrowserWindow, ipcMain, Menu, MenuItem, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { initDatabase, ingestBrainstorm, retrieveSimilar, clearMemory, savePersonaSettings, getPersonaSettings, cleanOrphanedPersonas, getChatHistory, clearChatHistory } = require('./src/database.cjs');
const { createRagSession, streamRagResponse, getModelInfo } = require('./src/llm.cjs');

// Personas live next to the code in development. A packaged build's app folder is a
// read-only archive, so there they live in userData (seeded from the bundled set once).
function getPersonasDir() {
  return app.isPackaged
    ? path.join(app.getPath('userData'), 'personas')
    : path.join(__dirname, 'personas');
}

function ensurePersonasDir() {
  const personasDir = getPersonasDir();
  if (!fs.existsSync(personasDir)) {
    fs.mkdirSync(personasDir, { recursive: true });
    const bundledDir = path.join(__dirname, 'personas');
    if (app.isPackaged && fs.existsSync(bundledDir)) {
      for (const f of fs.readdirSync(bundledDir)) {
        if (/\.(txt|png)$/i.test(f)) fs.copyFileSync(path.join(bundledDir, f), path.join(personasDir, f));
      }
      console.log('[Main] Seeded personas into', personasDir);
    }
  }
  return personasDir;
}

function listPersonaNames(personasDir) {
  if (!fs.existsSync(personasDir)) return [];
  return fs.readdirSync(personasDir, { withFileTypes: true })
    .filter((f) => !f.isDirectory() && f.name.endsWith('.txt'))
    .map((f) => f.name.replace(/\.txt$/, ''));
}

let mainWindow = null;
let vramIntervalId = null;

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 700,
    minWidth: 600,
    minHeight: 400,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    backgroundColor: '#0d1117',
    show: false,
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.webContents.on('context-menu', (event, params) => {
    const menu = new Menu();

    // 1. Spelling suggestions
    for (const suggestion of params.dictionarySuggestions || []) {
      menu.append(new MenuItem({
        label: suggestion,
        click: () => mainWindow.webContents.replaceMisspelling(suggestion)
      }));
    }

    // 2. Add to Dictionary (when a misspelled word is present)
    if (params.misspelledWord) {
      menu.append(new MenuItem({
        label: 'Add to Dictionary',
        click: () => mainWindow.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord)
      }));
      menu.append(new MenuItem({ type: 'separator' }));
    }

    // 3. Edit commands
    if (params.isEditable) {
      menu.append(new MenuItem({ role: 'cut' }));
      menu.append(new MenuItem({ role: 'copy' }));
      menu.append(new MenuItem({ role: 'paste' }));
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({ role: 'selectAll' }));
    } else if (params.selectionText) {
      menu.append(new MenuItem({ role: 'copy' }));
    }

    if (menu.items.length > 0) {
      menu.popup({ window: mainWindow });
    }
  });
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (process.env.LTM_DEVTOOLS === '1') {
      mainWindow.webContents.openDevTools();
    }
  });
  mainWindow.on('closed', () => {
    if (vramIntervalId) clearInterval(vramIntervalId);
    vramIntervalId = null;
    mainWindow = null;
  });

  async function fetchVramStats() {
    try {
      const out = await new Promise((resolve, reject) => {
        exec('nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits', { timeout: 3000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
      });
      const nums = out.trim().split(/[,\s]+/).map((n) => parseInt(n, 10)).filter((n) => !isNaN(n));
      if (nums.length >= 2 && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('status:vram', { usedMB: nums[0], totalMB: nums[1] });
      }
    } catch {
      try {
        const si = require('systeminformation');
        const gfx = await si.graphics();
        const ctrl = gfx.controllers?.[0];
        if (ctrl?.vram && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('status:vram', { usedMB: ctrl.memoryUsed ?? 0, totalMB: ctrl.vram });
        }
      } catch {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('status:vram', { usedMB: null, totalMB: null });
        }
      }
    }
  }
  vramIntervalId = setInterval(fetchVramStats, 2000);
  fetchVramStats();
}

const DEFAULT_ANALYTICAL_CONTENT = `You are a local AI assistant with no default name. Adopt the identity provided in the conversation logs. Use the current persona name if one exists.
CRITICAL: Never prefix your response with your name, "Assistant:", or "Insight:". Start your response directly with dialogue or actions.`;

app.whenReady().then(async () => {
  console.log('[Main] App ready');
  const personasDir = ensurePersonasDir();
  const analyticalPath = path.join(personasDir, 'Analytical.txt');
  if (!fs.existsSync(analyticalPath)) {
    fs.writeFileSync(analyticalPath, DEFAULT_ANALYTICAL_CONTENT.trim(), 'utf-8');
    console.log('[Main] Created default persona: Analytical.txt');
  }
  const dbPath = path.join(app.getPath('userData'), 'ltm-brainstorm.db');
  console.log('[Main] Initializing database', { dbPath });
  await initDatabase(dbPath);

  await cleanOrphanedPersonas(listPersonaNames(personasDir));

  console.log('[Main] Database initialized, creating window');
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// IPC: Get app version from package.json
ipcMain.handle('brainstorm:get-app-version', () => {
  const { version } = require('./package.json');
  return version;
});

// IPC: Get default model name (Ollama). No hardcoded fallback: the app only uses models
// that Ollama reports as installed.
ipcMain.handle('brainstorm:get-default-model-path', () => {
  return null;
});

// IPC: Model capabilities (vision, thinking, tools) and trained context length
ipcMain.handle('brainstorm:get-model-info', async (_, model) => {
  return getModelInfo(model);
});

// IPC: Get list of .txt persona files from local personas directory
ipcMain.handle('brainstorm:get-personas', () => {
  const personasDir = getPersonasDir();
  try {
    const files = fs.readdirSync(personasDir, { withFileTypes: true });
    return files
      .filter(f => !f.isDirectory() && f.name.endsWith('.txt'))
      .map(f => ({ name: f.name.replace('.txt', ''), path: path.join(personasDir, f.name) }));
  } catch (err) {
    console.error('[Main] brainstorm:get-personas:', err);
    return [];
  }
});

ipcMain.handle('brainstorm:get-persona-avatar', (_, personaName) => {
  if (typeof personaName !== 'string' || !personaName.trim()) return null;
  const personasDir = getPersonasDir();
  const filePath = path.join(personasDir, `${personaName}.png`);
  if (path.dirname(path.resolve(filePath)) !== path.resolve(personasDir)) return null;
  if (!fs.existsSync(filePath)) return null;
  const b64 = fs.readFileSync(filePath, 'base64');
  return `data:image/png;base64,${b64}`;
});

// Strip chat-template tokens (Llama 3, ChatML) from persona text; return raw prose only.
// Adonis exports a full Llama 3 prompt (system turn + "{{user_input}}" user turn), so when a
// system turn is present keep only its contents and drop the template's other turns.
function stripPersonaTags(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n/g, '\n');

  const llamaSystem = text.match(/<\|start_header_id\|>\s*system\s*<\|end_header_id\|>([\s\S]*?)(?:<\|eot_id\|>|$)/);
  const chatmlSystem = text.match(/<\|im_start\|>\s*system\s*\n([\s\S]*?)(?:<\|im_end\|>|$)/);
  if (llamaSystem) text = llamaSystem[1];
  else if (chatmlSystem) text = chatmlSystem[1];

  return text
    .replace(/<\|start_header_id\|>\s*\w*\s*<\|end_header_id\|>/g, '')
    .replace(/<\|im_start\|>\s*\w*\n?/g, '')
    .replace(/<\|[a-z_]+\|>/gi, '')
    .replace(/\{\{\s*user_input\s*\}\}/gi, '')
    .replace(/\[Llama\]\s*/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// IPC: Read persona file contents (prose only, tags stripped)
ipcMain.handle('brainstorm:read-persona', (_, filePath) => {
  const personasDir = path.resolve(getPersonasDir());
  if (typeof filePath !== 'string' || path.dirname(path.resolve(filePath)) !== personasDir) {
    throw new Error('Persona file must be inside the personas folder');
  }
  const raw = fs.readFileSync(filePath, 'utf-8');
  return stripPersonaTags(raw);
});

// IPC: Save persona settings (model, isolate, context_length, thinking per persona)
ipcMain.handle('brainstorm:save-persona-settings', async (_, { name, model, isolate, context_length, thinking }) => {
  try {
    await savePersonaSettings(name, model, isolate, context_length, thinking);
    return { success: true };
  } catch (err) {
    console.error('[Main] brainstorm:save-persona-settings:', err);
    return { success: false, error: err.message };
  }
});

// IPC: Get persona settings (returns default if none saved)
ipcMain.handle('brainstorm:get-persona-settings', async (_, { name }) => {
  const row = await getPersonaSettings(name);
  return row || { model: null, isolate: 1, context_length: 8192, thinking: 0 };
});

// IPC: Get list of models from Ollama API
ipcMain.handle('brainstorm:get-models', async () => {
  try {
    const response = await fetch('http://localhost:11434/api/tags');
    const data = await response.json();
    return (data.models || []).map(m => ({ name: m.name, path: m.name }));
  } catch (err) {
    console.warn('[Main] Ollama not reachable:', err.message);
    return [];
  }
});

// IPC: Ingest a brainstorm (save thought + embed + store)
ipcMain.handle('brainstorm:ingest', async (_, { text, projectTags, persona }) => {
  console.log('[Main] brainstorm:ingest received', { textLength: text?.length, projectTags, persona });
  try {
    const id = await ingestBrainstorm(text, projectTags || [], persona ?? 'Global');
    console.log('[Main] brainstorm:ingest success', { id });
    return { success: true, id };
  } catch (err) {
    console.error('Error in brainstorm:ingest:', err);
    return { success: false, error: err.message };
  }
});

// IPC: Clear all LTM memory (wipe brainstorms + vec_brainstorms)
ipcMain.handle('brainstorm:clear', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Cancel', 'Yes, Wipe Memory'],
    defaultId: 0,
    cancelId: 0,
    title: 'Confirm Memory Wipe',
    message: 'Are you sure you want to clear the Long-Term Memory?',
    detail: 'This will permanently delete ALL stored long-term memories for every persona, including shared (Global) memories. This cannot be undone.'
  });
  if (response !== 1) {
    return { success: false };
  }
  try {
    await clearMemory();
    console.log('[Main] brainstorm:clear success');
    return { success: true };
  } catch (err) {
    console.error('Error in brainstorm:clear:', err);
    return { success: false, error: err.message };
  }
});

// IPC: Cleanup orphaned data (personas that no longer exist in /personas folder)
ipcMain.handle('brainstorm:cleanup-orphaned-data', async () => {
  try {
    await cleanOrphanedPersonas(listPersonaNames(getPersonasDir()));
    console.log('[Main] brainstorm:cleanup-orphaned-data success');
    return { success: true };
  } catch (err) {
    console.error('[Main] brainstorm:cleanup-orphaned-data:', err);
    return { success: false, error: err.message };
  }
});

// IPC: Retrieve similar brainstorms (RAG context)
ipcMain.handle('brainstorm:retrieve', async (_, { query, limit, persona, isolate }) => {
  console.log('[Main] brainstorm:retrieve received', { query, limit, persona, isolate });
  try {
    const results = await retrieveSimilar(query, limit ?? 5, { persona, isolate });
    console.log('[Main] brainstorm:retrieve success', { resultCount: results?.length });
    return { success: true, results };
  } catch (err) {
    console.error('Error in brainstorm:retrieve:', err);
    return { success: false, error: err.message, results: [] };
  }
});

// IPC: Initialize RAG chat (load model + system prompt from persona)
ipcMain.handle('brainstorm:rag-chat', async (_, { modelPath, systemPrompt }) => {
  console.log('[Main] brainstorm:rag-chat received', { modelPath, systemPromptLength: systemPrompt?.length });
  try {
    console.log('[Main] Attempting to load model path:', modelPath);
    const session = await createRagSession(modelPath, systemPrompt ?? '');
    if (!session) {
      console.log('[Main] brainstorm:rag-chat: session is null');
      return { success: false, error: 'LLM not initialized. Provide model path.' };
    }
    console.log('[Main] brainstorm:rag-chat success');
    return { success: true };
  } catch (err) {
    console.error('[Main] Model initialization crashed:', err);
    throw err;
  }
});

// IPC: Stream RAG response (retrieve + LLM stream)
ipcMain.handle('brainstorm:stream-rag', async (event, { prompt, image, persona, isolate, contextLength, thinkingMode }) => {
  console.log('[Main] brainstorm:stream-rag received', { promptLength: prompt?.length, hasImage: !!image, persona, isolate, contextLength, thinkingMode });
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) {
    console.error('[Main] brainstorm:stream-rag: no window');
    return { success: false, error: 'No window' };
  }

  try {
    const promptPayload = { text: prompt, image: image ?? null, persona: persona ?? 'Global', isolate: isolate ?? false, contextLength: contextLength ?? 8192, thinkingMode: thinkingMode ?? false };
    const finalText = await streamRagResponse('default', promptPayload, (chunk) => {
      win.webContents.send('brainstorm:stream-chunk', { chunk });
    });
    win.webContents.send('brainstorm:stream-done', { finalText: finalText ?? '' });
    console.log('[Main] brainstorm:stream-rag completed');
    return { success: true };
  } catch (err) {
    console.error('Error in brainstorm:stream-rag:', err);
    win.webContents.send('brainstorm:stream-error', { error: err.message });
    return { success: false, error: err.message };
  }
});

// IPC: Short-term memory (persisted conversation) for a persona
ipcMain.handle('brainstorm:get-chat-history', async (_, { persona }) => {
  try {
    return { success: true, messages: await getChatHistory(persona ?? 'Global', 200) };
  } catch (err) {
    console.error('[Main] brainstorm:get-chat-history:', err);
    return { success: false, error: err.message, messages: [] };
  }
});

ipcMain.handle('brainstorm:clear-chat-history', async (event, { persona }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Cancel', 'Start New Chat'],
    defaultId: 1,
    cancelId: 0,
    title: 'New Conversation',
    message: `Start a new conversation with ${persona ?? 'this persona'}?`,
    detail: 'The current conversation will be cleared. Long-term memories are kept.'
  });
  if (response !== 1) return { success: false, cancelled: true };
  try {
    await clearChatHistory(persona ?? 'Global');
    return { success: true };
  } catch (err) {
    console.error('[Main] brainstorm:clear-chat-history:', err);
    return { success: false, error: err.message };
  }
});
