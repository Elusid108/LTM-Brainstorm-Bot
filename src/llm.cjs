const { ingestBrainstorm, retrieveSimilar, getChatHistory, saveChatMessage } = require('./database.cjs');

const OLLAMA_URL = 'http://localhost:11434';

let activeModel = '';
let activeSystemPrompt = '';

// ---------------------------------------------------------------------------
// Model capabilities (from Ollama's /api/show), cached per model name.
// ---------------------------------------------------------------------------
const modelInfoCache = new Map();

async function getModelInfo(model) {
  if (!model) return { capabilities: [], contextLength: null };
  if (modelInfoCache.has(model)) return modelInfoCache.get(model);

  let info = { capabilities: [], contextLength: null };
  try {
    const res = await fetch(`${OLLAMA_URL}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
    });
    if (res.ok) {
      const data = await res.json();
      const modelInfo = data.model_info || {};
      const ctxKey = Object.keys(modelInfo).find((k) => k.endsWith('.context_length'));
      info = {
        capabilities: Array.isArray(data.capabilities) ? data.capabilities : [],
        contextLength: ctxKey ? Number(modelInfo[ctxKey]) || null : null,
      };
    }
  } catch (err) {
    console.warn('[LLM] getModelInfo failed for', model, err.message);
  }

  // Older Ollama builds don't report capabilities: fall back to the name heuristic.
  if (!info.capabilities.length) {
    const name = model.toLowerCase();
    info.capabilities = ['completion'];
    if (name.includes('vl') || name.includes('vision')) info.capabilities.push('vision');
  } else {
    modelInfoCache.set(model, info);
  }
  return info;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------
async function createRagSession(modelPath, systemPrompt) {
  console.log('[LLM] Received request to load:', modelPath, 'systemPrompt length:', systemPrompt?.length);
  if (!modelPath) {
    console.log('[LLM] createRagSession: no modelPath, returning null');
    return null;
  }
  activeModel = modelPath;
  const globalFormattingRule = `\n\n[GLOBAL FORMATTING RULE]\nAlways enclose all physical actions, non-verbal cues, internal thoughts, and environmental descriptions within asterisks (*like this*). Speak dialogue normally without asterisks. Do not use asterisks for emphasis.`;
  // Persona files often illustrate a verbal tic with a sample sentence. Small models tend to
  // copy that sentence word for word every turn, so make clear examples show style only.
  const globalStyleRule = `\n\n[GLOBAL STYLE RULE]\nQuoted lines and "such as" examples in your character description illustrate HOW you speak; they are not lines to recite. Never repeat an example sentence word for word. Express each habit or verbal tic in fresh wording that fits the current moment, and do not reuse the same sentence you said in an earlier reply.`;
  activeSystemPrompt = (systemPrompt ?? '') + globalFormattingRule + globalStyleRule;
  console.log('[LLM] createRagSession: Ollama model set');
  return true;
}

function stripDataUrl(img) {
  if (typeof img === 'string') {
    return img.replace(/^data:image\/\w+;base64,/, '');
  }
  if (Buffer.isBuffer(img)) return img.toString('base64');
  return String(img);
}

function stripThinking(text) {
  return (text || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/<think>[\s\S]*$/, '') // unterminated block
    .trim();
}

// ---------------------------------------------------------------------------
// Anti-parroting. Small models tend to (a) recite sample sentences from the persona's
// rules ("...such as, \"I've got the dinner handled...\"") and (b) copy their own earlier
// sentences, which then snowballs through the history. Collect both and tell the model
// right before the latest message not to repeat them word for word.
// ---------------------------------------------------------------------------
const normalizeSentence = (s) => s.toLowerCase().replace(/[*"“”'‘’]/g, '').replace(/\s+/g, ' ').trim();
const wordCount = (s) => s.split(/\s+/).filter(Boolean).length;

/**
 * Quoted example lines that follow cues like "such as", "for example", "phrases like".
 * Only 8+ words: short catchphrases ("What the absolute zero is this?") are meant to recur.
 */
function extractPersonaExamples(personaText) {
  const examples = [];
  const re = /(?:such as|for example|e\.g\.|for instance|phrases like|lines like|like)[,:]?\s*["“]([^"”]{12,300})["”]/gi;
  let m;
  while ((m = re.exec(personaText || ''))) {
    if (wordCount(m[1]) >= 8) examples.push(m[1].trim());
  }
  return examples;
}

/** Sentences (6+ words) that already appeared in 2+ of the recent assistant replies. */
function findRepeatedSentences(history, recentReplies = 6) {
  const replies = history.filter((m) => m.role === 'assistant').slice(-recentReplies);
  const seenIn = new Map();
  replies.forEach((r, idx) => {
    const sentences = (r.content || '').replace(/\*[^*]*\*/g, ' ').match(/[^.!?\n]+[.!?]+/g) || [];
    for (const raw of sentences) {
      const s = raw.trim();
      if (wordCount(s) < 6) continue;
      const key = normalizeSentence(s);
      if (!seenIn.has(key)) seenIn.set(key, { text: s.replace(/^["“]|["”]$/g, ''), replies: new Set() });
      seenIn.get(key).replies.add(idx);
    }
  });
  return [...seenIn.values()].filter((v) => v.replies.size >= 2).map((v) => v.text);
}

function buildRepetitionNote(personaText, history) {
  const lines = [];
  const seen = new Set();
  for (const s of [...extractPersonaExamples(personaText), ...findRepeatedSentences(history)]) {
    const key = normalizeSentence(s);
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(s);
    if (lines.length >= 8) break;
  }
  if (!lines.length) return null;
  return `[STYLE REMINDER] Do not say any of these lines word for word. They are style examples or lines you have already used. Keep the same character habits, but put them in new words that fit this exact moment:\n${lines.map((l) => `- "${l}"`).join('\n')}`;
}

// Rough token estimate; good enough for budgeting (real tokenizers average ~3.5-4 chars/token).
const estimateTokens = (text) => Math.ceil((text || '').length / 3.5);
const IMAGE_TOKEN_COST = 1024;

/**
 * Fit the conversation into the context window.
 * - Only the most recent image-bearing user message keeps its images; older ones are
 *   replaced by a short note so they aren't re-encoded every turn. If the model has no
 *   vision support, every image is replaced by the note (Ollama rejects the request otherwise).
 * - Oldest messages are dropped first until the history fits the budget. The newest
 *   message is always kept.
 */
function buildHistoryWithinBudget(history, budgetTokens, supportsVision = true) {
  const lastImageIdx = supportsVision ? history.map((m) => !!m.images?.length).lastIndexOf(true) : -1;
  const prepared = history.map((m, i) => {
    if (m.role !== 'user' || !m.images?.length) return { role: m.role, content: m.content };
    if (i === lastImageIdx) return { role: 'user', content: m.content, images: m.images.map(stripDataUrl) };
    return { role: 'user', content: `${m.content}\n*[shared an image earlier]*` };
  });

  const kept = [];
  let used = 0;
  for (let i = prepared.length - 1; i >= 0; i--) {
    const m = prepared[i];
    const cost = estimateTokens(m.content) + (m.images ? m.images.length * IMAGE_TOKEN_COST : 0) + 4;
    if (kept.length > 0 && used + cost > budgetTokens) break;
    kept.unshift(m);
    used += cost;
  }
  if (kept.length < prepared.length) {
    console.log(`[LLM] History trimmed to fit context: kept ${kept.length}/${prepared.length} messages (~${used} tokens)`);
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------
async function streamRagResponse(sessionId, promptPayload, onChunk) {
  const { text: userText, image: userImage, persona, isolate, contextLength, thinkingMode } = promptPayload;
  const personaKey = persona || 'Global';
  console.log('[LLM] streamRagResponse: starting', { sessionId, promptLength: userText?.length, hasImage: !!userImage, persona, isolate });
  if (!activeModel) {
    console.error('[LLM] streamRagResponse: session not initialized');
    throw new Error('LLM session not initialized. Call createRagSession first.');
  }

  const modelInfo = await getModelInfo(activeModel);
  const supportsThinking = modelInfo.capabilities.includes('thinking');
  const supportsVision = modelInfo.capabilities.includes('vision');

  // Never ask for more context than the model was trained for.
  let numCtx = contextLength ?? 8192;
  if (modelInfo.contextLength && numCtx > modelInfo.contextLength) {
    console.log(`[LLM] Requested context ${numCtx} exceeds model max ${modelInfo.contextLength}; clamping`);
    numCtx = modelInfo.contextLength;
  }

  const results = await retrieveSimilar(userText, 5, { persona: personaKey, isolate });
  console.log('[LLM] streamRagResponse: retrieved', results?.length, 'context items');
  const ltmNote = results.length
    ? `\n\n[SYSTEM NOTE: The following are historical interaction logs retrieved from Long-Term Memory. Use them to understand context, track name changes, and recall the Human's facts.]\n${results
        .map((r) => `- [${r.project_tags || 'general'}] ${r.text}`)
        .join('\n')}`
    : '';

  // Models with native reasoning get Ollama's `think` flag. Others fall back to a prompt.
  const promptedThinking = thinkingMode === true && !supportsThinking;
  const thinkingInstruction = promptedThinking
    ? `\n\n[THINKING MODE ENABLED]\nBefore providing your final response, you MUST explore your reasoning process step-by-step. Enclose your entire internal monologue strictly within <think> and </think> XML tags. Do not output your final answer until you have closed the tag.`
    : '';

  const systemContent = ((activeSystemPrompt || '') + ltmNote + thinkingInstruction).trim();

  // Short-term memory: persisted conversation for this persona + the new message.
  const priorHistory = await getChatHistory(personaKey, 200);
  const userImages = userImage && supportsVision ? [userImage] : null;
  const newUserMsg = userImages ? { role: 'user', content: userText, images: userImages } : { role: 'user', content: userText };

  const replyReserve = Math.min(2048, Math.floor(numCtx * 0.25));
  const historyBudget = Math.max(512, numCtx - estimateTokens(systemContent) - replyReserve);
  const history = buildHistoryWithinBudget([...priorHistory, newUserMsg], historyBudget, supportsVision);

  const messages = [];
  if (systemContent) messages.push({ role: 'system', content: systemContent });
  messages.push(...history);

  // Placed just before the newest message, where it carries the most weight.
  const repetitionNote = buildRepetitionNote(activeSystemPrompt, priorHistory);
  if (repetitionNote) {
    messages.splice(messages.length - 1, 0, { role: 'system', content: repetitionNote });
    console.log('[LLM] Added repetition guard:', repetitionNote.split('\n').length - 1, 'line(s)');
  }

  const body = { model: activeModel, messages, stream: true, options: { num_ctx: numCtx } };
  if (supportsThinking) body.think = thinkingMode === true;

  let fullResponse = '';
  let inThinking = false;
  const handleData = (data) => {
    const thinking = data.message?.thinking;
    const content = data.message?.content;
    if (thinking) {
      if (!inThinking) { onChunk('<think>'); inThinking = true; }
      onChunk(thinking);
    }
    if (content) {
      if (inThinking) { onChunk('</think>\n\n'); inThinking = false; }
      fullResponse += content;
      onChunk(content);
    }
  };

  try {
    const response = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Ollama API error ${response.status}: ${errText}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          handleData(JSON.parse(line));
        } catch (e) {
          // Skip malformed JSON lines
        }
      }
    }
    if (buffer.trim()) {
      try {
        handleData(JSON.parse(buffer));
      } catch (e) {
        // Skip
      }
    }
    if (inThinking) { onChunk('</think>\n\n'); inThinking = false; }
    console.log('[LLM] streamRagResponse: Ollama stream completed');
  } catch (error) {
    console.error('[LLM] CRITICAL ERROR during Ollama request:', error);
    const isApiError = /^Ollama API error/.test(error?.message || '');
    onChunk(isApiError
      ? `\n\n*[System Error: ${error.message}]*`
      : '\n\n*[System Error: Could not reach Ollama. Ensure Ollama is running on localhost:11434.]*');
    return null;
  }

  // Reasoning is shown in the UI but never stored in history or long-term memory.
  const reply = stripThinking(fullResponse);

  if (reply) {
    try {
      await saveChatMessage(personaKey, 'user', userText, userImages);
      await saveChatMessage(personaKey, 'assistant', reply);
    } catch (err) {
      console.error('[LLM] Failed to persist chat turn:', err);
    }
  }

  // Ingestion gatekeeping: avoid conversational filler
  if (reply && userText && userText.length >= 20) {
    const cleanedResponse = reply.replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2300}-\u{23FF}\u{2B50}\u{2705}\u{274C}\u{274E}\u{2139}\u{2122}\u{00A9}\u{00AE}\u{FE00}-\u{FE0F}\u{200D}\u{1F1E0}-\u{1F1FF}]/gu, '').replace(/\s{2,}/g, ' ').trim();
    const firstSentence = cleanedResponse.split(/[.!?\n]/)[0].trim();
    if (firstSentence) {
      const memoryBlock = `Log - Human stated: "${userText}" | AI replied: "${firstSentence}"`;
      const personaTag = isolate ? personaKey : 'Global';
      ingestBrainstorm(memoryBlock, ['auto-memory'], personaTag)
        .then(() => console.log('✅ Auto-ingested to LTM'))
        .catch((err) => console.error('[LLM] Auto-ingest failed:', err));
    }
  }

  return reply;
}

module.exports = { createRagSession, streamRagResponse, getModelInfo };
