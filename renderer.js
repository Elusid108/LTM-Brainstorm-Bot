const output = document.getElementById('output');
const input = document.getElementById('input');
const btnChat = document.getElementById('btn-chat');
const statusEl = document.getElementById('status');
const modelStatusEl = document.getElementById('model-status');
const vramMonitorEl = document.getElementById('vram-monitor');
const typingIndicator = document.getElementById('typing-indicator');
const imagePreviewContainer = document.getElementById('image-preview-container');
const previewImg = document.getElementById('preview-img');
const removeImgBtn = document.getElementById('remove-img-btn');
const imageInput = document.getElementById('image-input');
const uploadImgBtn = document.getElementById('upload-img-btn');

let modelPath = null;
let currentBase64Image = null;
let pendingBuffer = '';
let isInitialLoading = false;

function getCurrentPersonaName() {
  const personaSelect = document.getElementById('persona-select');
  return personaSelect?.options[personaSelect.selectedIndex]?.text || 'Global';
}

async function updateAvatar(personaName) {
  const wrapper = document.getElementById('avatar-wrapper');
  const img = document.getElementById('persona-avatar');
  const toggleBtn = document.getElementById('toggle-avatar-btn');
  if (!wrapper || !img) return;
  const dataUrl = await window.ltm.getPersonaAvatar(personaName);
  if (dataUrl) {
    img.src = dataUrl;
    wrapper.style.display = 'flex';
    wrapper.classList.remove('collapsed');
    if (toggleBtn) toggleBtn.textContent = '▼ Hide Avatar';
  } else {
    wrapper.style.display = 'none';
    img.src = '';
    if (toggleBtn) toggleBtn.textContent = '▼ Hide Avatar';
  }
}

function updateStatusBar(personaName, modelName) {
  const personaLabel = document.getElementById('active-persona-label');
  const modelLabel = document.getElementById('active-model-label');
  if (personaLabel) personaLabel.textContent = 'Persona: ' + (personaName || 'None');
  if (modelLabel) modelLabel.textContent = 'Model: ' + (modelName || 'None');
}

/**
 * Renders dialogue/action text.
 *
 * Roleplay convention: *action* blocks get their own italic "action" bubble. But models also
 * use asterisks for emphasis ("a deep *red*", markdown "**circle**"), which used to split
 * sentences into fragment bubbles. So:
 *   - **bold** is always inline emphasis
 *   - *text* is an action only if it is the whole paragraph or has 3+ words;
 *     shorter *word* / *two words* is inline italic emphasis inside the dialogue bubble
 * Everything is rendered with DOM text nodes (never innerHTML).
 */
const ACTION_MIN_WORDS = 3;

function tokenizeDialogue(text) {
  const tokens = [];
  const re = /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
  const whole = (text || '').trim();
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) tokens.push({ type: 'text', value: text.slice(last, m.index) });
    if (m[1] !== undefined) {
      tokens.push({ type: 'strong', value: m[1] });
    } else {
      const inner = m[2].trim();
      const words = inner.split(/\s+/).filter(Boolean).length;
      const isWholeParagraph = m[0].trim() === whole;
      tokens.push(words >= ACTION_MIN_WORDS || isWholeParagraph
        ? { type: 'action', value: m[0].trim() }
        : { type: 'em', value: m[2] });
    }
    last = re.lastIndex;
  }
  if (last < text.length) tokens.push({ type: 'text', value: text.slice(last) });
  return tokens;
}

/** Appends one dialogue bubble from inline runs (text / em / strong). */
function appendDialogueBubble(runs) {
  if (!runs.length) return;
  // Tidy edges: drop a leading speaker label ("Cedar: ") and wrapping quotes.
  const first = runs[0];
  const lastRun = runs[runs.length - 1];
  if (first.type === 'text') {
    first.value = first.value.replace(/^\s*[A-Z][\w.'-]*(?:\s[A-Z][\w.'-]*){0,2}:\s+/, '').replace(/^\s*"/, '');
  }
  if (lastRun.type === 'text') lastRun.value = lastRun.value.replace(/"\s*$/, '');
  if (!runs.some((r) => r.value.trim())) return;

  const bubble = appendLine('', 'assistant');
  const contentEl = bubble.querySelector('.bubble-content');
  runs.forEach((r, i) => {
    let value = r.value;
    if (i === 0) value = value.replace(/^\s+/, '');
    if (i === runs.length - 1) value = value.replace(/\s+$/, '');
    if (r.type === 'text') {
      contentEl.appendChild(document.createTextNode(value));
    } else {
      const el = document.createElement(r.type === 'strong' ? 'strong' : 'em');
      el.textContent = value;
      contentEl.appendChild(el);
    }
  });
}

function renderDialogue(text) {
  let runs = [];
  for (const token of tokenizeDialogue(text || '')) {
    if (token.type === 'action') {
      appendDialogueBubble(runs);
      runs = [];
      appendLine(token.value, 'assistant', true);
    } else {
      runs.push(token);
    }
  }
  appendDialogueBubble(runs);
}

/** Appends a collapsible "Thinking Process" block (content rendered as text). */
function appendThought(text) {
  const thought = (text || '').trim();
  if (!thought) return;
  const details = document.createElement('details');
  details.className = 'thought-block';
  const summary = document.createElement('summary');
  summary.textContent = 'Thinking Process...';
  const body = document.createElement('div');
  body.style.whiteSpace = 'pre-wrap';
  body.textContent = thought;
  details.appendChild(summary);
  details.appendChild(body);
  const bubble = appendLine('', 'assistant');
  bubble.querySelector('.bubble-content').appendChild(details);
}

/**
 * Parses one paragraph: <think>...</think> blocks become collapsible thought bubbles,
 * everything else is rendered as dialogue/actions.
 */
function processParagraph(text) {
  const thinkRe = /<think>([\s\S]*?)(?:<\/think>|$)/g;
  let last = 0;
  let m;
  while ((m = thinkRe.exec(text))) {
    renderDialogue(text.slice(last, m.index));
    appendThought(m[1]);
    last = thinkRe.lastIndex;
  }
  renderDialogue(text.slice(last));
}

/**
 * Splits text into complete paragraphs on blank lines, without splitting inside an
 * unclosed <think> block (reasoning often spans several paragraphs).
 * Returns { parts, rest } where rest is the incomplete tail.
 */
function splitParagraphs(buffer) {
  const parts = [];
  let start = 0;
  let searchFrom = 0;
  while (true) {
    const idx = buffer.indexOf('\n\n', searchFrom);
    if (idx === -1) break;
    const segment = buffer.slice(start, idx);
    const opens = segment.split('<think>').length - 1;
    const closes = segment.split('</think>').length - 1;
    if (opens > closes) {
      searchFrom = idx + 2;
      continue;
    }
    parts.push(segment);
    start = idx + 2;
    searchFrom = start;
  }
  return { parts, rest: buffer.slice(start) };
}

function renderAssistantMessage(text) {
  const { parts, rest } = splitParagraphs(text || '');
  [...parts, rest].forEach((p) => { if (p.trim()) processParagraph(p.trim()); });
}

// Block-style stream parsing: accumulate chunks, emit on \n\n
let hasReceivedFirstChunk = false;
window.ltm.onStreamChunk((chunk) => {
  if (typingIndicator) typingIndicator.style.display = '';
  if (!hasReceivedFirstChunk) {
    hasReceivedFirstChunk = true;
    btnChat.classList.remove('btn-processing');
    btnChat.textContent = 'SEND';
  }
  pendingBuffer += chunk;
  if (pendingBuffer.includes('\n\n')) {
    const { parts, rest } = splitParagraphs(pendingBuffer);
    pendingBuffer = rest;
    parts.forEach((p) => { if (p.trim()) processParagraph(p.trim()); });
  }
  output.scrollTop = output.scrollHeight;
});

window.ltm.onStreamDone((finalText) => {
  console.log('[Renderer] Stream completed');
  hasReceivedFirstChunk = false;
  if (typingIndicator) typingIndicator.style.display = 'none';
  if (pendingBuffer.trim()) {
    processParagraph(pendingBuffer.trim());
  }
  pendingBuffer = '';
  setStatus('Idle');
  btnChat.classList.remove('btn-processing');
  btnChat.textContent = 'SEND';
  btnChat.disabled = false;
  input.focus();
  output.scrollTop = output.scrollHeight;
});

window.ltm.onStreamError((err) => {
  console.error('[Renderer] Stream IPC error:', err);
  hasReceivedFirstChunk = false;
  if (typingIndicator) typingIndicator.style.display = 'none';
  pendingBuffer = '';
  appendLine(`Error: ${err}`, 'assistant');
  setStatus('Idle');
  btnChat.classList.remove('btn-processing');
  btnChat.textContent = 'SEND';
  btnChat.disabled = false;
  input.focus();
});

async function initRagSession() {
  const modelSelect = document.getElementById('model-select');
  const personaSelect = document.getElementById('persona-select');
  const model = modelSelect?.value || modelPath;
  if (!model) {
    updateStatusBar(getCurrentPersonaName(), 'None');
    return { success: false, error: 'No model path' };
  }
  const personaPath = personaSelect?.value || '';
  let personaText = '';
  if (personaPath) {
    try {
      personaText = await window.ltm.readPersona(personaPath);
    } catch (e) {
      console.error('[Renderer] Failed to read persona:', e);
      modelStatusEl.textContent = `Persona: ${e.message}`;
      updateStatusBar(getCurrentPersonaName(), 'Error');
      return { success: false, error: `Persona read failed: ${e.message}` };
    }
  }
  modelStatusEl.textContent = 'Loading...';
  try {
    const init = await window.ltm.initRagChat(model, personaText);
    if (init.success) {
      modelStatusEl.textContent = 'Model: Loaded';
      updateStatusBar(getCurrentPersonaName(), modelSelect.options[modelSelect.selectedIndex]?.text);
    } else {
      modelStatusEl.textContent = `Model: Error - ${init.error}`;
      updateStatusBar(getCurrentPersonaName(), 'Error');
    }
    return init;
  } catch (e) {
    modelStatusEl.textContent = `Model: Error - ${e.message}`;
    updateStatusBar(getCurrentPersonaName(), 'Error');
    return { success: false, error: e.message };
  }
}

/**
 * Shows/hides the image button and caps the context slider using the capabilities
 * Ollama reports for the model (not its name).
 */
async function checkVisionCapability(modelName) {
  const uploadBtn = document.getElementById('upload-img-btn');
  if (!uploadBtn) return;
  let info = { capabilities: [], contextLength: null };
  try {
    info = await window.ltm.getModelInfo(modelName) || info;
  } catch (e) {
    console.warn('[Renderer] getModelInfo failed:', e);
  }
  const isVision = (info.capabilities || []).includes('vision');
  if (isVision) {
    uploadBtn.removeAttribute('disabled');
    uploadBtn.style.display = '';
  } else {
    uploadBtn.setAttribute('disabled', '');
    uploadBtn.style.display = 'none';
    if (imagePreviewContainer && currentBase64Image) {
      currentBase64Image = null;
      if (previewImg) previewImg.src = '';
      imagePreviewContainer.style.display = 'none';
    }
    if (uploadBtn.textContent === '📷 Image Added') uploadBtn.textContent = '📷 Add Image';
  }

  const ctxSlider = document.getElementById('context-slider');
  const ctxVal = document.getElementById('context-value');
  if (ctxSlider) {
    const maxCtx = info.contextLength ? Math.min(info.contextLength, 32768) : 32768;
    ctxSlider.max = String(maxCtx);
    if (parseInt(ctxSlider.value, 10) > maxCtx) ctxSlider.value = String(maxCtx);
    if (ctxVal) ctxVal.textContent = ctxSlider.value;
    ctxSlider.title = info.contextLength ? `Model maximum: ${info.contextLength} tokens` : '';
  }
}

/** Clears the chat UI (keeps the typing indicator). */
function clearChatUI() {
  pendingBuffer = '';
  Array.from(output.children).forEach((child) => {
    if (child !== typingIndicator) child.remove();
  });
}

/** Loads and renders the persisted conversation for a persona. Returns message count. */
async function loadChatHistory(personaName) {
  const res = await window.ltm.getChatHistory(personaName);
  const messages = res?.messages || [];
  for (const m of messages) {
    if (m.role === 'user') {
      appendUserMessage(m.content, m.images?.[0] || null);
    } else if (m.role === 'assistant') {
      renderAssistantMessage(m.content);
    }
  }
  return messages.length;
}

/**
 * Appends a system inline notification (centered, italic).
 * @param {string} text - The notification text
 */
function appendSystemMessage(text) {
  const el = document.createElement('div');
  el.className = 'system-msg';
  el.textContent = text;
  if (typingIndicator && typingIndicator.parentNode === output) {
    output.insertBefore(el, typingIndicator);
  } else {
    output.appendChild(el);
  }
  output.scrollTop = output.scrollHeight;
}

/**
 * Appends a chat bubble to the output.
 * @param {string} content - The message text (or HTML when useHtml is true)
 * @param {'user'|'assistant'|'system'|'ingest'} sender - Sender type
 * @param {boolean} isAction - If true, style as action block (italic, blue tint)
 * @param {boolean} useHtml - If true, render content as innerHTML (for thought blocks)
 * @returns {HTMLElement} The bubble element
 */
function appendLine(content, sender = 'system', isAction = false, useHtml = false) {
  const bubble = document.createElement('div');
  bubble.className = `bubble ${sender}`;
  if (isAction) bubble.classList.add('action-block');
  const contentEl = document.createElement('div');
  contentEl.className = 'bubble-content';
  if (useHtml) {
    contentEl.innerHTML = content;
  } else {
    contentEl.textContent = content;
  }
  bubble.appendChild(contentEl);

  if (sender === 'assistant') {
    const copyBtn = document.createElement('button');
    copyBtn.className = 'copy-btn';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', () => {
      const plainText = contentEl.innerText || contentEl.textContent || '';
      navigator.clipboard.writeText(plainText).then(() => {
        copyBtn.textContent = 'Copied!';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
      });
    });
    bubble.appendChild(copyBtn);
  }

  if (typingIndicator && typingIndicator.parentNode === output) {
    output.insertBefore(bubble, typingIndicator);
  } else {
    output.appendChild(bubble);
  }
  output.scrollTop = output.scrollHeight;
  return bubble;
}

/**
 * Appends a user message bubble, optionally with an image thumbnail (clickable for lightbox).
 */
function appendUserMessage(prompt, imageSrc) {
  const bubble = document.createElement('div');
  bubble.className = 'bubble user';
  const contentEl = document.createElement('div');
  contentEl.className = 'bubble-content';
  contentEl.textContent = prompt;
  bubble.appendChild(contentEl);
  if (imageSrc) {
    const img = document.createElement('img');
    img.src = imageSrc;
    img.alt = 'Attached image';
    img.addEventListener('click', () => openModal(img.src));
    bubble.appendChild(img);
  }
  if (typingIndicator && typingIndicator.parentNode === output) {
    output.insertBefore(bubble, typingIndicator);
  } else {
    output.appendChild(bubble);
  }
  output.scrollTop = output.scrollHeight;
  return bubble;
}

function openModal(src) {
  const modal = document.getElementById('image-modal');
  const modalImg = document.getElementById('modal-img');
  if (modal && modalImg) {
    modalImg.src = src;
    modal.classList.remove('hidden');
  }
}

function closeModal() {
  const modal = document.getElementById('image-modal');
  if (modal) modal.classList.add('hidden');
}

function setStatus(msg) {
  statusEl.textContent = msg;
}

// Set models dropdown, version, personas, and auto-init on load
window.addEventListener('DOMContentLoaded', async () => {
  const version = await window.ltm.getAppVersion();
  document.getElementById('version').textContent = `v${version}`;

  window.ltm.onVramUpdate((stats) => {
    if (vramMonitorEl) {
      if (stats?.usedMB != null && stats?.totalMB != null) {
        vramMonitorEl.textContent = `${stats.usedMB} / ${stats.totalMB} MB`;
      } else {
        vramMonitorEl.textContent = '— MB';
      }
    }
  });

  const models = await window.ltm.getModels();
  const modelSelect = document.getElementById('model-select');
  const personaSelect = document.getElementById('persona-select');

  models.forEach((m) => {
    const opt = document.createElement('option');
    opt.value = m.path;
    opt.textContent = m.name;
    modelSelect.appendChild(opt);
  });

  const personas = await window.ltm.getPersonas();
  personas.forEach((p) => {
    const opt = document.createElement('option');
    opt.value = p.path;
    opt.textContent = p.name;
    personaSelect.appendChild(opt);
  });

  // Restore last model and persona from localStorage
  const lastModel = localStorage.getItem('lastModel');
  const lastPersona = localStorage.getItem('lastPersona');
  if (lastModel && [...modelSelect.options].some((o) => o.value === lastModel)) {
    modelSelect.value = lastModel;
  } else if (models.length > 0) {
    modelSelect.value = models[0].path;
  }
  if (lastPersona && [...personaSelect.options].some((o) => o.value === lastPersona)) {
    personaSelect.value = lastPersona;
  } else if (personas.length > 0) {
    const analytical = personas.find((p) => p.name === 'Analytical');
    personaSelect.value = analytical ? analytical.path : personas[0].path;
  }

  await updateAvatar(getCurrentPersonaName());

  const restoredCount = await loadChatHistory(getCurrentPersonaName());
  if (restoredCount > 0) appendSystemMessage(`Restored previous conversation (${restoredCount} messages).`);

  const toggleAvatarBtn = document.getElementById('toggle-avatar-btn');
  const avatarWrapper = document.getElementById('avatar-wrapper');
  if (toggleAvatarBtn && avatarWrapper) {
    toggleAvatarBtn.addEventListener('click', () => {
      avatarWrapper.classList.toggle('collapsed');
      toggleAvatarBtn.textContent = avatarWrapper.classList.contains('collapsed')
        ? '▲ Show Avatar'
        : '▼ Hide Avatar';
    });
  }

  if (models.length > 0) {
    isInitialLoading = true;
    try {
      const personaName = getCurrentPersonaName();
      const settings = await window.ltm.getPersonaSettings(personaName);
      if (settings?.model && [...modelSelect.options].some((o) => o.value === settings.model)) {
        modelSelect.value = settings.model;
        modelPath = settings.model;
      }
      const isolateChk = document.getElementById('isolate-memory-chk');
      if (isolateChk) isolateChk.checked = !!settings?.isolate;
      const ctxSlider = document.getElementById('context-slider');
      if (ctxSlider) ctxSlider.value = settings?.context_length ?? 8192;
      const ctxVal = document.getElementById('context-value');
      if (ctxVal) ctxVal.textContent = ctxSlider?.value ?? 8192;
      const thinkingChk = document.getElementById('thinking-chk');
      if (thinkingChk) thinkingChk.checked = !!settings?.thinking;
    } finally {
      isInitialLoading = false;
    }

    modelPath = modelSelect.value;
    const init = await initRagSession();
    if (!init.success) {
      console.log('[Renderer] Auto-init failed', init.error);
    } else {
      console.log('[Renderer] Auto-loaded model + persona');
      appendSystemMessage('System loaded and ready.');
    }
    await checkVisionCapability(modelSelect.value);
  } else {
    modelPath = await window.ltm.getDefaultModelPath();
    if (modelPath) {
      modelStatusEl.textContent = 'Model: not loaded';
    } else {
      modelStatusEl.textContent = 'Model: none found (is Ollama running?)';
      appendSystemMessage('No Ollama models found. Start Ollama and install a model, then restart.');
    }
    updateStatusBar(getCurrentPersonaName(), 'None');
    modelSelect.disabled = true;
  }

  modelSelect.addEventListener('change', async (e) => {
    if (isInitialLoading) return;

    const newPath = e.target.value;
    const prevPath = modelPath;
    appendSystemMessage('Switching neural pathways... please standby.');
    localStorage.setItem('lastModel', newPath);
    await checkVisionCapability(newPath);

    const init = await initRagSession();
    if (!init.success) {
      e.target.value = prevPath || models[0]?.path || '';
      console.log('[Renderer] Model change failed', init.error);
    } else {
      modelPath = newPath;
      appendSystemMessage('System loaded and ready.');
      const isolateChk = document.getElementById('isolate-memory-chk');
      const ctxSlider = document.getElementById('context-slider');
      const thinkingChk = document.getElementById('thinking-chk');
      await window.ltm.savePersonaSettings(getCurrentPersonaName(), modelSelect.value, isolateChk?.checked ?? false, parseInt(ctxSlider?.value || 8192, 10), thinkingChk?.checked ?? false);
    }
  });

  personaSelect.addEventListener('change', async () => {
    const personaName = getCurrentPersonaName();
    localStorage.setItem('lastPersona', personaSelect.value);
    await updateAvatar(personaName);

    isInitialLoading = true;

    // Each persona has its own conversation; show this persona's, not the previous one's.
    clearChatUI();
    const restored = await loadChatHistory(personaName);
    appendSystemMessage(restored > 0
      ? `Persona switched. Restored conversation (${restored} messages).`
      : 'Persona switched. Ready for a fresh conversation.');

    try {
      const settings = await window.ltm.getPersonaSettings(personaName);

      if (settings?.model && [...modelSelect.options].some((o) => o.value === settings.model)) {
        modelSelect.value = settings.model;
        modelPath = settings.model;
      }
      const isolateChk = document.getElementById('isolate-memory-chk');
      if (isolateChk) isolateChk.checked = !!settings?.isolate;
      const ctxSlider = document.getElementById('context-slider');
      if (ctxSlider) ctxSlider.value = settings?.context_length ?? 8192;
      const ctxVal = document.getElementById('context-value');
      if (ctxVal) ctxVal.textContent = ctxSlider?.value ?? 8192;
      const thinkingChk = document.getElementById('thinking-chk');
      if (thinkingChk) thinkingChk.checked = !!settings?.thinking;

      await initRagSession();
    } finally {
      isInitialLoading = false;
    }
    await checkVisionCapability(modelSelect.value);
  });

  const isolateChk = document.getElementById('isolate-memory-chk');
  const thinkingChk = document.getElementById('thinking-chk');
  if (isolateChk) {
    isolateChk.addEventListener('change', () => {
      if (isInitialLoading) return;
      const ctxSlider = document.getElementById('context-slider');
      window.ltm.savePersonaSettings(getCurrentPersonaName(), modelSelect.value, isolateChk.checked, parseInt(ctxSlider?.value || 8192, 10), thinkingChk?.checked ?? false);
    });
  }
  if (thinkingChk) {
    thinkingChk.addEventListener('change', () => {
      if (isInitialLoading) return;
      const ctxSlider = document.getElementById('context-slider');
      window.ltm.savePersonaSettings(getCurrentPersonaName(), modelSelect.value, isolateChk?.checked ?? false, parseInt(ctxSlider?.value || 8192, 10), thinkingChk.checked);
    });
  }

  // Context slider: display value and persist on change
  const contextSlider = document.getElementById('context-slider');
  const contextValue = document.getElementById('context-value');
  if (contextSlider) {
    contextSlider.addEventListener('input', () => {
      if (contextValue) contextValue.textContent = contextSlider.value;
    });
    contextSlider.addEventListener('change', () => {
      if (isInitialLoading) return;
      window.ltm.savePersonaSettings(getCurrentPersonaName(), modelSelect.value, isolateChk?.checked ?? false, parseInt(contextSlider.value, 10), thinkingChk?.checked ?? false);
    });
  }

  // New chat: clear this persona's conversation (long-term memory is kept)
  const newChatBtn = document.getElementById('btn-new-chat');
  if (newChatBtn) {
    newChatBtn.addEventListener('click', async () => {
      const personaName = getCurrentPersonaName();
      const res = await window.ltm.clearChatHistory(personaName);
      if (res?.success) {
        clearChatUI();
        appendSystemMessage('New conversation started. Long-term memories are kept.');
      } else if (res?.error) {
        appendLine(`Error: ${res.error}`, 'system');
      }
    });
  }

  // Image upload button: open file picker
  if (uploadImgBtn && imageInput) {
    uploadImgBtn.addEventListener('click', () => imageInput.click());
  }

  // Image input: process file, resize to max 1024px, export as Base64
  if (imageInput) {
    imageInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (uploadImgBtn) uploadImgBtn.textContent = 'Processing...';
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = dataUrl;
        });
        const canvas = document.createElement('canvas');
        let { width, height } = img;
        const maxDim = 1024;
        if (width > maxDim || height > maxDim) {
          const scale = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const base64String = canvas.toDataURL('image/jpeg', 0.8);
        currentBase64Image = base64String;
        document.getElementById('preview-img').src = currentBase64Image;
        document.getElementById('image-preview-container').style.display = 'block';
        const ub = document.getElementById('upload-img-btn');
        if (ub) { ub.textContent = '📷'; ub.title = 'Image Added'; }
      } catch (err) {
        console.error('[Renderer] Image processing failed:', err);
      } finally {
        imageInput.value = '';
      }
    });
  }

  // Remove image button
  if (removeImgBtn) {
    removeImgBtn.addEventListener('click', () => {
      currentBase64Image = null;
      if (previewImg) previewImg.src = '';
      if (imagePreviewContainer) imagePreviewContainer.style.display = 'none';
      const ub = document.getElementById('upload-img-btn');
      if (ub) ub.title = 'Add Image';
    });
  }

  // Settings panel toggle
  const settingsBtn = document.getElementById('settings-btn');
  const settingsPanel = document.getElementById('settings-panel');
  const settingsClose = document.getElementById('close-settings');
  if (settingsBtn && settingsPanel) {
    settingsBtn.addEventListener('click', () => settingsPanel.classList.toggle('closed'));
  }
  if (settingsClose && settingsPanel) {
    settingsClose.addEventListener('click', () => settingsPanel.classList.add('closed'));
  }

  // Settings tab switching
  const settingsTabs = document.querySelectorAll('.settings-tab');
  const settingsPanels = document.querySelectorAll('.settings-tab-panel');
  settingsTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const tabId = tab.getAttribute('data-tab');
      settingsTabs.forEach((t) => t.classList.remove('active'));
      settingsPanels.forEach((p) => {
        p.classList.toggle('active', p.id === `tab-${tabId}`);
      });
      tab.classList.add('active');
    });
  });

  // Lightbox: close on X or background click
  const closeModalEl = document.querySelector('.close-modal');
  const imageModal = document.getElementById('image-modal');
  if (closeModalEl) closeModalEl.addEventListener('click', closeModal);
  if (imageModal) {
    imageModal.addEventListener('click', (e) => {
      if (e.target === imageModal) closeModal();
    });
  }
});

async function onChat() {
  const prompt = input.value.trim();
  if (!prompt) return;

  if (currentBase64Image) {
    appendUserMessage(prompt, currentBase64Image);
  } else {
    appendLine(prompt, 'user');
  }
  input.value = '';

  setStatus('Initializing RAG…');
  btnChat.disabled = true;

  function showError(msg) {
    appendLine(`Error: ${msg}`, 'assistant');
    if (typingIndicator) typingIndicator.style.display = 'none';
    setStatus('Idle');
    btnChat.classList.remove('btn-processing');
    btnChat.textContent = 'SEND';
    btnChat.disabled = false;
    input.focus();
  }

  if (!modelPath) {
    showError('No model selected. Make sure Ollama is running and has at least one model installed.');
    return;
  }

  try {
    const init = await initRagSession();
    if (!init.success) {
      console.error('[Renderer] Model load IPC error:', init.error);
      showError(init.error);
      return;
    }
    modelStatusEl.textContent = 'Model: loaded';
    console.log('[Renderer] Stream started');
    setStatus('Streaming…');

    const personaSelect = document.getElementById('persona-select');
    const currentPersona = personaSelect?.options[personaSelect.selectedIndex]?.text || 'Global';
    const isIsolated = document.getElementById('isolate-memory-chk')?.checked ?? false;

    // Conversation history is loaded and saved by the main process.
    const payload = {
      text: prompt,
      image: currentBase64Image,
      persona: currentPersona,
      isolate: isIsolated,
      contextLength: parseInt(document.getElementById('context-slider')?.value || 8192, 10),
      thinkingMode: document.getElementById('thinking-chk')?.checked ?? false
    };

    if (currentBase64Image) {
      btnChat.textContent = 'Processing Vision...';
      btnChat.classList.add('btn-processing');
    }
    await window.ltm.streamRagResponse(payload);

    currentBase64Image = null;
    if (previewImg) previewImg.src = '';
    if (imagePreviewContainer) imagePreviewContainer.style.display = 'none';
  } catch (e) {
    console.error('[Renderer] Chat exception:', e);
    showError(e.message);
  }
}

btnChat.addEventListener('click', onChat);

// Cleanup orphaned data: remove DB entries for deleted persona files
document.getElementById('btn-cleanup-orphaned').addEventListener('click', async () => {
  try {
    const result = await window.ltm.cleanupOrphanedData();
    if (result?.success) {
      appendSystemMessage('Orphaned data cleaned successfully.');
    } else {
      appendLine(`Error: ${result?.error || 'Cleanup failed'}`, 'system');
    }
  } catch (e) {
    console.error('[Renderer] Cleanup orphaned error:', e);
    appendLine(`Error: ${e.message}`, 'system');
  }
});

// Wipe LTM: clear database, chat UI, and show confirmation
// Disabled by user request
/*
document.getElementById('btn-wipe-ltm').addEventListener('click', async () => {
  try {
    const result = await window.ltm.clearMemory();
    if (result?.success) {
      Array.from(output.children).forEach((child) => {
        if (child !== typingIndicator) child.remove();
      });
      appendLine('$ Long-Term Memory completely wiped.', 'system');
    } else {
      appendLine(`Error: ${result?.error || 'Failed to wipe memory'}`, 'system');
    }
  } catch (e) {
    console.error('[Renderer] Wipe LTM error:', e);
    appendLine(`Error: ${e.message}`, 'system');
  }
});
*/

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    onChat();
  }
});
