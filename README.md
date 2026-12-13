# llmer.js

A standalone, zero-build, multi-provider LLM client and drop-in chat UI library for browser apps. Supports **OpenAI**, **Anthropic**, **Gemini**, and **OpenAI-compatible Custom endpoints** with streaming, reasoning/thinking blocks, automatic retries with exponential backoff, and clipboard fallback when unconfigured.

---

## Quick Start

Include `llmer.js` in your HTML. Optionally include [`marked`](https://github.com/markedjs/marked) and [`DOMPurify`](https://github.com/cure53/DOMPurify) before it for sanitized Markdown rendering in assistant replies (if omitted, `llmer` safely falls back to plain preformatted text).

```html
<script src="llmer.js"></script>
```

Including `llmer.js` exposes:
- `window.llmer` — a ready-to-use singleton instance
- `window.createLLMer()` — a factory function if you ever need separate, isolated instances

---

## Minimal Test Example (`index.html`)

Save this next to `llmer.js` and open it in your browser. It renders a config bar and a chat submission box with system prompt `""`.

> **Tip:** Without entering an API key, typing a message and hitting **Submit** will copy your input to the clipboard (clipboard fallback). Once you select a provider, enter your API key, and click **Fetch Models**, submitting will stream directly from the selected model.

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>llmer Test</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; }
    .hidden { display: none !important; }

    /* Minimal styling for llmer components */
    .llmer-config { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 1.5rem; padding: 0.75rem; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; }
    .chat-history { display: flex; flex-direction: column; gap: 0.75rem; max-height: 400px; overflow-y: auto; margin-bottom: 0.75rem; }
    .chat-msg { padding: 0.6rem 0.8rem; border-radius: 6px; }
    .chat-msg.user { background: #e0f2fe; align-self: flex-end; }
    .chat-msg.assistant { background: #f1f5f9; }
    .submission-controls { display: flex; gap: 0.5rem; }
    .submission-controls input { flex: 1; padding: 0.5rem; }
    .thinking-block { font-size: 0.85em; color: #475569; margin-bottom: 0.5rem; white-space: pre-wrap; }
    #toast { position: fixed; bottom: 1rem; right: 1rem; background: #1e293b; color: #fff; padding: 0.5rem 0.9rem; border-radius: 6px; }
  </style>
</head>
<body>
  <div id="config-mount"></div>
  <div id="chat-mount"></div>
  <div id="toast" class="hidden"></div>

  <!-- Optional: Markdown + sanitization -->
  <!-- <script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script> -->
  <!-- <script src="https://cdn.jsdelivr.net/npm/dompurify/dist/purify.min.js"></script> -->
  <script src="llmer.js"></script>
  <script>
    const STORAGE_KEY = 'llmer_test_config';
    const savedConfig = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');

    // 1. Mount the config box (persists non-secret settings to localStorage)
    const configUI = llmer.createConfigDiv(savedConfig, (publicConfig) => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(publicConfig));
    });
    document.getElementById('config-mount').appendChild(configUI.el);

    // 2. Mount a submission / chat box with an empty system prompt ""
    const chatBox = llmer.createSubmissionDiv('', {
      placeholder: 'Ask anything...',
    });
    document.getElementById('chat-mount').appendChild(chatBox.el);
  </script>
</body>
</html>
```

---

## Public API

### Configuration & State

#### `llmer.config(options)`
Updates the active configuration and returns `llmer`. Calling this is optional—`llmer` works immediately out of the box (using clipboard fallback until configured).

- `options.provider`: `'OpenAI' | 'Anthropic' | 'Gemini' | 'Custom'`
- `options.customEndpoint`: Base URL string (used when `provider === 'Custom'`, e.g. `'http://localhost:11434'`)
- `options.selectedModel`: Model ID string
- `options.apiKey`: API key string (kept in memory only)
- `options.onNotify`: `(message: string) => void` — custom notification/toast handler. Defaults to updating `#toast` if present, or `console.info`.
- `options.renderMarkdown`: `(markdown: string) => string` — custom renderer for assistant output. Defaults to `DOMPurify.sanitize(marked.parse(...))` if available, else escaped `<pre>`.

```js
llmer.config({
  provider: 'OpenAI',
  selectedModel: 'gpt-4o-mini',
  apiKey: 'sk-...',
  onNotify: (msg) => myToast(msg),
});
```

#### `llmer.getConfig()`
Returns the non-secret configuration object:
```js
{ provider, customEndpoint, selectedModel }
```
*(Intentionally excludes `apiKey` so you can safely serialize the return value to `localStorage`.)*

#### `llmer.isConfigured()`
Returns `true` if `apiKey`, `selectedModel`, and (when `provider === 'Custom'`) `customEndpoint` are all set.

#### `llmer.setModel(model)`
Sets `selectedModel` and keeps any mounted `createConfigDiv` model dropdowns in sync.

#### `llmer.fetchModels()`
Fetches available model IDs from the configured provider.
- **Returns:** `Promise<string[]>`
- **Throws:** If no API key is set or the HTTP request fails.

---

### Streaming (Headless)

#### `llmer.stream(messages, options?)`
#### `llmer.stream(history, userPrompt, options?)`
Async generator that streams chunks from the active LLM provider.

- `messages` / `history`: Array of OpenAI-style message objects:
  ```js
  [
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: 'Hello!' },
    { role: 'assistant', content: 'Hi there!' },
  ]
  ```
- `userPrompt` *(optional string)*: Convenience argument; appended as `{ role: 'user', content: userPrompt }` without mutating `history`.
- `options.signal` *(optional `AbortSignal`)*: Cancels the active request.
- **Yields:** `{ type: 'thinking' | 'text', delta: string }`

```js
const controller = new AbortController();
const history = [{ role: 'system', content: 'Be concise.' }];

for await (const chunk of llmer.stream(history, 'What is 2 + 2?', { signal: controller.signal })) {
  if (chunk.type === 'thinking') {
    console.debug(chunk.delta);
  } else {
    outputEl.textContent += chunk.delta;
  }
}
```

---

### UI Components

#### `llmer.createConfigDiv(initialState?, onChangeCallback?)`
Creates a self-contained configuration bar with:
- Provider selector (`OpenAI`, `Anthropic`, `Gemini`, `Custom`)
- Custom endpoint input (auto-toggles visibility for `Custom`)
- Password-manager-friendly `<form>` with hidden username (`provider`) + API key input + **Fetch Models** button
- Model selector

- **Parameters:**
  - `initialState`: Partial config object (e.g. loaded from `localStorage`). Applied via `llmer.config(initialState)`.
  - `onChangeCallback(publicConfig, meta)`: Fired whenever `provider`, `customEndpoint`, or `selectedModel` changes (including auto-selection after fetching models). `publicConfig` excludes `apiKey`; `meta` is `{ isConfigured: boolean }`.
- **Returns:** `{ el, destroy }`
  - `el`: `HTMLDivElement` (`.llmer-config`) to insert into your DOM.
  - `destroy()`: Detaches the internal model-sync listener if you unmount the config bar.

---

#### `llmer.createSubmissionDiv(systemPrompt, options?)`
Creates a self-contained chat/submission widget with its own conversation history, streaming UI, **Submit** / **Stop** / **Clear** buttons, `Enter` to submit, and `Ctrl/Cmd+C` (inside the input when no text is selected) to abort streaming.

If `llmer.isConfigured()` is `false`, submitting copies the formatted prompt + user text to the clipboard instead of making an API call.

- **Parameters:**
  - `systemPrompt`: `string | (() => string)` — passed as the `system` message (or evaluated lazily on each submit if a function is given). Pass `''` for no system prompt.
  - `options`:
    - `placeholder` *(string)*: Input placeholder text.
    - `history` *(Array)*: Initial chat history array. `llmer` mutates this array in place, so passing an array from a `Map` preserves chat history across page re-renders.
    - `onSubmit(userText, handle)`: Called whenever Submit/Enter is triggered (even if `userText` is empty, before the early return).
    - `onCancel(handle)`: Called when an active stream is aborted and the last user message is restored to the input box.
    - `onClear(handle)`: Called when the Clear button is clicked.
    - `onCopy(copiedText, userText)`: Overrides the default toast notification on unconfigured clipboard fallback.

- **Returns (`handle`):**
  - `el`: `HTMLDivElement` (`.submission-container`)
  - `inputEl`: The `<input>` element
  - `historyEl`: The `.chat-history` container element
  - `submit()`: Programmatically triggers submission
  - `cancel()`: Aborts the active stream (if any) and restores the pending user message to the input
  - `clear()`: Cancels any stream and clears the chat history
  - `focus()`: Focuses `inputEl`
  - `getHistory()`: Returns the history array
  - `setHistory(nextHistory)`: Replaces and re-renders the history
  - `setSystemPrompt(nextPrompt)`: Updates the system prompt (`string | (() => string)`)

---

## CSS Classes Reference

`llmer.js` does not inject a stylesheet—it relies on your app's CSS (plus a `.hidden { display: none; }` utility class):

| Class | Component | Purpose |
| :--- | :--- | :--- |
| `.hidden` | Both | Hides inactive controls (Stop button, Custom endpoint input) |
| `.llmer-config` | `createConfigDiv` | Outer wrapper for config controls |
| `.llmer-provider`, `.llmer-endpoint`, `.llmer-key`, `.llmer-fetch-btn`, `.llmer-model` | `createConfigDiv` | Individual config inputs/buttons |
| `.submission-container` | `createSubmissionDiv` | Outer wrapper for the chat widget |
| `.chat-history` | `createSubmissionDiv` | Scrollable message list |
| `.chat-msg.user`, `.chat-msg.assistant` | `createSubmissionDiv` | User and assistant message bubbles |
| `.thinking-block` | `createSubmissionDiv` | Collapsible `<details>` block for model reasoning |
| `.submission-controls` | `createSubmissionDiv` | Row holding the text input and buttons |
| `.submit-btn`, `.stop-btn`, `.clear-btn` | `createSubmissionDiv` | Action buttons (also include `.btn`, `.btn-primary`, `.btn-danger`, `.btn-secondary`) |