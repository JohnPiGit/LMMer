/* ==========================================================================
   llmer.js — Standalone Multi-Provider LLM Client & UI Components
   ========================================================================== */
(() => {
  const PROVIDERS = ['OpenAI', 'Anthropic', 'Gemini', 'Custom'];

  /* ------------------------------------------------------------------------
     Utilities (SSE, Retry, Clipboard, Escaping)
     ------------------------------------------------------------------------ */
  function escapeHtml(str) {
    return (str || '').replace(/[&<>'"]/g, tag => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
    }[tag] || tag));
  }

  function defaultRenderMarkdown(md) {
    if (window.marked && window.DOMPurify) {
      return window.DOMPurify.sanitize(window.marked.parse(md || ''));
    }
    return `<pre style="white-space:pre-wrap;margin:0">${escapeHtml(md || '')}</pre>`;
  }

  async function copyToClipboard(text) {
    if (navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(text);
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      document.execCommand('copy');
    } finally {
      document.body.removeChild(ta);
    }
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
  }

  async function* parseSSE(response) {
    if (!response.ok) throw new Error(`HTTP Error: ${response.status} ${response.statusText}`);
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
        const trimmed = line.trim();
        if (!trimmed.startsWith('data: ') || trimmed.includes('[DONE]')) continue;
        try {
          yield JSON.parse(trimmed.slice(6));
        } catch {
          // Discard keep-alives or non-JSON payloads
        }
      }
    }
  }

  /* ------------------------------------------------------------------------
     Provider Adapters
     ------------------------------------------------------------------------ */
  function createAdapters(fetchWithRetry) {
    const OpenAI = {
      async listModels({ customEndpoint }, apiKey) {
        const base = (customEndpoint || 'https://api.openai.com').replace(/\/+$/, '');
        const res = await fetchWithRetry(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (!res.ok) throw new Error(`HTTP Error ${res.status}: ${res.statusText}`);
        const data = await res.json();
        return (data.data || []).map(m => m.id).sort();
      },
      async *streamChat({ customEndpoint, selectedModel }, apiKey, messages, signal) {
        const base = (customEndpoint || 'https://api.openai.com').replace(/\/+$/, '');
        const res = await fetchWithRetry(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: selectedModel, stream: true, messages }),
          signal,
        });

        for await (const chunk of parseSSE(res)) {
          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;
          const thinking = delta.reasoning_content || delta.reasoning;
          if (thinking) yield { type: 'thinking', delta: thinking };
          if (delta.content) yield { type: 'text', delta: delta.content };
        }
      },
    };

    const Anthropic = {
      async listModels(_, apiKey) {
        const res = await fetchWithRetry('https://api.anthropic.com/v1/models', {
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true',
          },
        });
        if (!res.ok) throw new Error(`HTTP Error ${res.status}: ${res.statusText}`);
        const data = await res.json();
        return (data.data || []).map(m => m.id).sort();
      },
      async *streamChat({ selectedModel }, apiKey, messages, signal) {
        const systemMsg = messages.find(m => m.role === 'system')?.content || '';
        const convMessages = messages.filter(m => m.role !== 'system');

        const res = await fetchWithRetry('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: selectedModel,
            stream: true,
            max_tokens: 4096,
            system: systemMsg,
            messages: convMessages,
          }),
          signal,
        });

        for await (const chunk of parseSSE(res)) {
          if (chunk.type !== 'content_block_delta') continue;
          const { delta } = chunk;
          if (delta?.type === 'thinking_delta' && delta.thinking) {
            yield { type: 'thinking', delta: delta.thinking };
          } else if (delta?.type === 'text_delta' && delta.text) {
            yield { type: 'text', delta: delta.text };
          }
        }
      },
    };

    const Gemini = {
      async listModels(_, apiKey) {
        const res = await fetchWithRetry(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);
        if (!res.ok) throw new Error(`HTTP Error ${res.status}: ${res.statusText}`);
        const data = await res.json();
        return (data.models || [])
          .filter(m => m.supportedGenerationMethods?.includes('generateContent'))
          .map(m => m.name.replace('models/', ''));
      },
      async *streamChat({ selectedModel }, apiKey, messages, signal) {
        const contents = messages.filter(m => m.role !== 'system').map(m => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        }));
        const systemPrompt = messages.find(m => m.role === 'system')?.content;
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${selectedModel}:streamGenerateContent?alt=sse&key=${apiKey}`;
        const res = await fetchWithRetry(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents,
            ...(systemPrompt && { systemInstruction: { parts: [{ text: systemPrompt }] } }),
          }),
          signal,
        });

        for await (const chunk of parseSSE(res)) {
          const parts = chunk.candidates?.[0]?.content?.parts || [];
          for (const part of parts) {
            if (!part.text) continue;
            yield { type: part.thought ? 'thinking' : 'text', delta: part.text };
          }
        }
      },
    };

    return { OpenAI, Anthropic, Gemini, Custom: OpenAI };
  }

  /* ------------------------------------------------------------------------
     LLMer Factory
     ------------------------------------------------------------------------ */
  function createLLMer() {
    const cfg = {
      provider: 'OpenAI',
      customEndpoint: '',
      selectedModel: '',
      apiKey: '',
      onNotify: null,
      renderMarkdown: defaultRenderMarkdown,
    };

    // Tracks mounted config UIs so setModel() keeps dropdowns in sync
    const modelSelectListeners = new Set();

    function notify(msg) {
      if (typeof cfg.onNotify === 'function') {
        cfg.onNotify(msg);
      } else {
        const toast = document.getElementById('toast');
        if (toast) {
          toast.textContent = msg;
          toast.classList.remove('hidden');
          clearTimeout(notify._timer);
          notify._timer = setTimeout(() => toast.classList.add('hidden'), 3500);
        } else {
          console.info('[llmer]', msg);
        }
      }
    }

    async function fetchWithRetry(url, options = {}, {
      maxRetries = 3,
      initialDelay = 1000,
      backoffFactor = 2,
      maxDelay = 15000,
    } = {}) {
      const signal = options.signal;
      let attempt = 0;
      let delay = initialDelay;

      while (true) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        try {
          const res = await fetch(url, options);
          const isRetryable = res.status === 429 || (res.status >= 500 && res.status <= 504);

          if (!res.ok && isRetryable && attempt < maxRetries) {
            attempt++;
            let waitTime = delay;
            const retryAfter = res.headers.get('retry-after');
            if (retryAfter) {
              const seconds = Number(retryAfter);
              const parsedDate = Date.parse(retryAfter);
              if (!Number.isNaN(seconds)) waitTime = seconds * 1000;
              else if (!Number.isNaN(parsedDate)) waitTime = Math.max(0, parsedDate - Date.now());
            } else {
              waitTime = Math.min(maxDelay, delay * (0.8 + 0.4 * Math.random()));
              delay *= backoffFactor;
            }
            notify(`Request busy (${res.status}). Retrying in ${(waitTime / 1000).toFixed(1)}s (attempt ${attempt}/${maxRetries})...`);
            await sleep(waitTime, signal);
            continue;
          }
          return res;
        } catch (err) {
          if (err.name === 'AbortError' || signal?.aborted) throw err;
          if (attempt < maxRetries) {
            attempt++;
            const waitTime = Math.min(maxDelay, delay * (0.8 + 0.4 * Math.random()));
            delay *= backoffFactor;
            notify(`Network error. Retrying in ${(waitTime / 1000).toFixed(1)}s (attempt ${attempt}/${maxRetries})...`);
            await sleep(waitTime, signal);
            continue;
          }
          throw err;
        }
      }
    }

    const adapters = createAdapters(fetchWithRetry);

    function getPublicConfig() {
      return {
        provider: cfg.provider,
        customEndpoint: cfg.customEndpoint,
        selectedModel: cfg.selectedModel,
      };
    }

    function config(next = {}) {
      if (next.provider !== undefined && PROVIDERS.includes(next.provider)) cfg.provider = next.provider;
      if (next.customEndpoint !== undefined) cfg.customEndpoint = String(next.customEndpoint);
      if (next.selectedModel !== undefined) cfg.selectedModel = String(next.selectedModel);
      if (next.apiKey !== undefined) cfg.apiKey = String(next.apiKey);
      if (next.onNotify !== undefined) cfg.onNotify = next.onNotify;
      if (next.renderMarkdown !== undefined) cfg.renderMarkdown = next.renderMarkdown;
      return api;
    }

    function isConfigured() {
      const hasEndpoint = cfg.provider !== 'Custom' || Boolean(cfg.customEndpoint.trim());
      return Boolean(cfg.apiKey && cfg.selectedModel && hasEndpoint);
    }

    function setModel(model) {
      cfg.selectedModel = model || '';
      modelSelectListeners.forEach(fn => fn(cfg.selectedModel));
    }

    async function fetchModels() {
      const adapter = adapters[cfg.provider];
      if (!adapter || !cfg.apiKey) {
        throw new Error('Enter an API Key to fetch models.');
      }
      return adapter.listModels(cfg, cfg.apiKey);
    }

    /**
     * Streams a response as { type: 'thinking' | 'text', delta: string }.
     * Accepts either:
     *   stream(messages, { signal }?)
     *   stream(history, userPrompt, { signal }?)
     */
    async function* stream(messagesOrHistory, userPromptOrOptions, maybeOptions) {
      if (!isConfigured()) {
        throw new Error('LLM is not configured (provider, model, and API key required).');
      }

      let messages = (messagesOrHistory || []).map(({ role, content }) => ({ role, content }));
      let options = userPromptOrOptions || {};

      if (typeof userPromptOrOptions === 'string') {
        messages = [...messages, { role: 'user', content: userPromptOrOptions }];
        options = maybeOptions || {};
      }

      const adapter = adapters[cfg.provider];
      if (!adapter) throw new Error(`Unsupported provider: ${cfg.provider}`);

      yield* adapter.streamChat(cfg, cfg.apiKey, messages, options.signal);
    }

    /* ----------------------------------------------------------------------
       UI Component: createConfigDiv(initialState, onChangeCallback)
       ---------------------------------------------------------------------- */
    function createConfigDiv(initialState = {}, onChangeCallback) {
      config(initialState);

      const el = document.createElement('div');
      el.className = 'llmer-config';
      el.innerHTML = `
        <select class="llmer-provider" title="Provider">
          ${PROVIDERS.map(p => `<option value="${p}">${p}</option>`).join('')}
        </select>
        <input type="text" class="llmer-endpoint hidden" placeholder="https://api.example.com" title="Custom Base URL">
        <form class="llmer-key-form" style="display:contents">
          <input type="text" class="llmer-username" autocomplete="username" style="display:none" aria-hidden="true">
          <input type="password" class="llmer-key" placeholder="API Key (Enter to save & fetch)" autocomplete="current-password">
          <button type="submit" class="btn llmer-fetch-btn">Fetch Models</button>
        </form>
        <select class="llmer-model" title="Model">
          <option value="">Select or fetch model...</option>
        </select>
      `;

      const providerEl = el.querySelector('.llmer-provider');
      const endpointEl = el.querySelector('.llmer-endpoint');
      const keyForm = el.querySelector('.llmer-key-form');
      const usernameEl = el.querySelector('.llmer-username');
      const keyEl = el.querySelector('.llmer-key');
      const fetchBtn = el.querySelector('.llmer-fetch-btn');
      const modelEl = el.querySelector('.llmer-model');

      const emitChange = () => onChangeCallback?.(getPublicConfig(), { isConfigured: isConfigured() });

      const syncUI = () => {
        providerEl.value = cfg.provider;
        usernameEl.value = cfg.provider;
        endpointEl.value = cfg.customEndpoint;
        endpointEl.classList.toggle('hidden', cfg.provider !== 'Custom');
        if (cfg.selectedModel && !Array.from(modelEl.options).some(o => o.value === cfg.selectedModel)) {
          const opt = document.createElement('option');
          opt.value = cfg.selectedModel;
          opt.textContent = cfg.selectedModel;
          modelEl.appendChild(opt);
        }
        modelEl.value = cfg.selectedModel || '';
      };

      const syncModelListener = (model) => { modelEl.value = model || ''; };
      modelSelectListeners.add(syncModelListener);
      syncUI();

      async function handleFetchModels() {
        const key = keyEl.value.trim();
        if (key) cfg.apiKey = key;
        if (!cfg.apiKey) {
          notify('Enter an API Key to fetch models.');
          return;
        }

        fetchBtn.textContent = 'Fetching...';
        fetchBtn.disabled = true;
        try {
          const models = await fetchModels();
          modelEl.innerHTML = '<option value="">Select a model...</option>' +
            models.map(m => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');

          if (cfg.selectedModel && models.includes(cfg.selectedModel)) {
            modelEl.value = cfg.selectedModel;
          } else if (models.length > 0) {
            cfg.selectedModel = models[0];
            modelEl.value = models[0];
            emitChange();
          }
          notify(`Fetched ${models.length} models.`);
        } catch (err) {
          notify(`Error fetching models: ${err.message}`);
        } finally {
          fetchBtn.textContent = 'Fetch Models';
          fetchBtn.disabled = false;
        }
      }

      providerEl.addEventListener('change', () => {
        cfg.provider = providerEl.value;
        cfg.apiKey = '';
        cfg.selectedModel = '';
        usernameEl.value = cfg.provider;
        keyEl.value = '';
        modelEl.innerHTML = '<option value="">Select or fetch model...</option>';
        endpointEl.classList.toggle('hidden', cfg.provider !== 'Custom');
        emitChange();
      });

      endpointEl.addEventListener('input', () => {
        cfg.customEndpoint = endpointEl.value;
        emitChange();
      });

      keyForm.addEventListener('submit', (e) => {
        e.preventDefault();
        handleFetchModels();
      });

      modelEl.addEventListener('change', () => {
        cfg.selectedModel = modelEl.value;
        emitChange();
      });

      return {
        el,
        destroy() { modelSelectListeners.delete(syncModelListener); },
      };
    }

    /* ----------------------------------------------------------------------
       UI Component: createSubmissionDiv(systemPrompt, options)
       ---------------------------------------------------------------------- */
    function createSubmissionDiv(systemPromptOrFn, options = {}) {
      const {
        placeholder = 'Type your message...',
        history: initialHistory = [],
        onSubmit,
        onCancel,
        onClear,
        onCopy,
      } = options;

      let getSystemPrompt = typeof systemPromptOrFn === 'function'
        ? systemPromptOrFn
        : () => String(systemPromptOrFn || '');

      // Keep reference to caller's array if passed, so history persists across re-renders if desired
      const history = initialHistory;
      let activeController = null;

      const el = document.createElement('div');
      el.className = 'submission-container';
      el.innerHTML = `
        <div class="chat-history"></div>
        <div class="submission-controls">
          <input type="text" placeholder="${escapeHtml(placeholder)}">
          <button type="button" class="btn btn-primary submit-btn" tabindex="-1">Submit</button>
          <button type="button" class="btn btn-danger stop-btn hidden" tabindex="-1">Stop</button>
          <button type="button" class="btn btn-secondary clear-btn" tabindex="-1">Clear</button>
        </div>
      `;

      const historyEl = el.querySelector('.chat-history');
      const inputEl = el.querySelector('input');
      const submitBtn = el.querySelector('.submit-btn');
      const stopBtn = el.querySelector('.stop-btn');
      const clearBtn = el.querySelector('.clear-btn');

      let liveReplyEl = null;

      function setStreaming(isStreaming) {
        submitBtn.classList.toggle('hidden', isStreaming);
        stopBtn.classList.toggle('hidden', !isStreaming);
      }

      function renderHistory() {
        historyEl.innerHTML = history.map(msg => {
          if (msg.role === 'user') {
            return `<div class="chat-msg user">${escapeHtml(msg.content)}</div>`;
          }
          return `
            <div class="chat-msg assistant">
              ${msg.thinking ? `<details class="thinking-block"><summary>Reasoning</summary><div>${escapeHtml(msg.thinking)}</div></details>` : ''}
              <div>${cfg.renderMarkdown(msg.content || '')}</div>
            </div>`;
        }).join('');

        liveReplyEl = document.createElement('div');
        historyEl.appendChild(liveReplyEl);
      }

      function updateStreamingUI({ thinking, content }) {
        if (!liveReplyEl) return;
        const threshold = 50;
        const prevHeight = historyEl.scrollHeight;
        const isAtBottom = prevHeight - historyEl.scrollTop - historyEl.clientHeight <= threshold;

        const thinkingBlock = thinking
          ? `<details open class="thinking-block"><summary>Reasoning</summary><div>${escapeHtml(thinking)}</div></details>`
          : '';
        const contentBlock = content
          ? `<div>${cfg.renderMarkdown(content)}</div>`
          : (thinking ? '' : '<div>...</div>');

        liveReplyEl.innerHTML = thinkingBlock + contentBlock;

        if (historyEl.scrollHeight !== prevHeight && isAtBottom) {
          historyEl.scrollTop = historyEl.scrollHeight;
        }
      }

      async function submit() {
        const userText = inputEl.value.trim();
        onSubmit?.(userText, handle);
        if (!userText) return;

        const sysPrompt = getSystemPrompt();

        if (!isConfigured()) {
          const standalone = sysPrompt
            ? `${sysPrompt}\n\nStudent Submission / Question:\n${userText}`
            : userText;
          await copyToClipboard(standalone);
          if (onCopy) onCopy(standalone, userText);
          else notify('Prompt copied to clipboard!');
          return;
        }

        inputEl.value = '';
        history.push({ role: 'user', content: userText });
        renderHistory();
        historyEl.scrollTop = historyEl.scrollHeight;

        const apiMessages = [
          ...(sysPrompt ? [{ role: 'system', content: sysPrompt }] : []),
          ...history.map(({ role, content }) => ({ role, content })),
        ];

        activeController = new AbortController();
        setStreaming(true);
        const assistantMessage = { role: 'assistant', content: '', thinking: '' };

        try {
          for await (const chunk of stream(apiMessages, { signal: activeController.signal })) {
            if (chunk.type === 'thinking') assistantMessage.thinking += chunk.delta;
            else assistantMessage.content += chunk.delta;
            updateStreamingUI(assistantMessage);
          }
          history.push(assistantMessage);
        } catch (err) {
          if (err.name !== 'AbortError') {
            notify(`Stream error: ${err.message}`);
          }
        } finally {
          activeController = null;
          setStreaming(false);
          renderHistory();
        }
      }

      function cancel() {
        if (activeController) {
          activeController.abort();
          if (history.length > 0 && history[history.length - 1].role === 'user') {
            inputEl.value = history.pop().content;
          }
          onCancel?.(handle);
        }
        inputEl.focus();
      }

      function clear() {
        cancel();
        history.length = 0;
        renderHistory();
        onClear?.(handle);
      }

      // Wire events locally (no global IDs needed!)
      submitBtn.addEventListener('click', submit);
      stopBtn.addEventListener('click', cancel);
      clearBtn.addEventListener('click', clear);

      inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          submit();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
          if (activeController && inputEl.selectionStart === inputEl.selectionEnd) {
            e.preventDefault();
            cancel();
            notify('Streaming stopped');
          }
        }
      });

      renderHistory();

      const handle = {
        el,
        inputEl,
        historyEl,
        submit,
        cancel,
        clear,
        focus: () => inputEl.focus(),
        getHistory: () => history,
        setHistory: (next) => {
          history.splice(0, history.length, ...(next || []));
          renderHistory();
        },
        setSystemPrompt: (next) => {
          getSystemPrompt = typeof next === 'function' ? next : () => String(next || '');
        },
      };

      return handle;
    }

    const api = {
      config,
      isConfigured,
      fetchModels,
      setModel,
      stream,
      createConfigDiv,
      createSubmissionDiv,
      getConfig: getPublicConfig,
    };

    return api;
  }

  window.createLLMer = createLLMer;
  window.llmer = createLLMer();
})();