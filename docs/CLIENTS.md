# Connecting Clients, IDEs & SDKs to CliDock

Start CliDock in a terminal before connecting any client:

```bash
clidock all
```

By default, CliDock exposes four local loopback endpoints (every port speaks **Anthropic `/v1/messages`**, **OpenAI `/v1/chat/completions`**, and **OpenAI `/v1/responses`** simultaneously):

| Endpoint | Base URL (OpenAI Clients) | Base URL (Anthropic Clients) | Models Exposed |
| --- | --- | --- | --- |
| **Unified Gateway (Recommended)** | `http://127.0.0.1:4140/v1` | `http://127.0.0.1:4140` | All signed-in subscriptions (`claude/*`, `codex/*`, `agy/*`) |
| **Claude Code Dock** | `http://127.0.0.1:4141/v1` | `http://127.0.0.1:4141` | Anthropic Claude Pro / Max / Team models |
| **OpenAI Codex Dock** | `http://127.0.0.1:4142/v1` | `http://127.0.0.1:4142` | ChatGPT Plus / Pro / Team Codex models |
| **Google Antigravity Dock** | `http://127.0.0.1:4143/v1` | `http://127.0.0.1:4143` | Google Antigravity Gemini & Claude Thinking models |

> **API Key:** Enter any placeholder string (for example `clidock-local`) unless you started CliDock with `CLIDOCK_API_KEY="your-secret"`.

---

## 1. Cherry Studio

1. Open **Settings → Model Provider → Add Provider**.
2. Name: `CliDock` · Provider Type: **Anthropic** *(recommended for full extended thinking, PDFs & 1M context)* or **OpenAI**.
3. **API Host:** `http://127.0.0.1:4140`
4. **API Key:** `clidock-local`
5. Click **Manage / Fetch Models** — Cherry Studio automatically pulls your live unlocked `claude/*`, `codex/*`, and `agy/*` models from `GET /v1/models`.

---

## 2. Cline & Roo Code (VS Code)

1. Open Cline or Roo Code **Settings → API Provider**.
2. Select **OpenAI Compatible** *(or **Anthropic** if using a dedicated port/gateway)*.
3. **Base URL:** `http://127.0.0.1:4140/v1`
4. **API Key:** `clidock-local`
5. **Model ID:** Pick any synced model from `/models` inside the CliDock TUI, e.g.:
   - `claude/claude-sonnet-5-5` or `claude/claude-opus-5-5`
   - `codex/gpt-6.2-sol`
   - `agy/gemini-4-carbon`

---

## 3. Continue (VS Code / JetBrains)

Add to `~/.continue/config.yaml`:

```yaml
models:
  - name: Claude Opus (CliDock)
    provider: anthropic
    apiBase: http://127.0.0.1:4140
    apiKey: clidock-local
    model: claude/claude-opus-5-5

  - name: Codex GPT-6.2-Sol (CliDock)
    provider: openai
    apiBase: http://127.0.0.1:4140/v1
    apiKey: clidock-local
    model: codex/gpt-6.2-sol

  - name: Antigravity Gemini 4 Carbon (CliDock)
    provider: openai
    apiBase: http://127.0.0.1:4140/v1
    apiKey: clidock-local
    model: agy/gemini-4-carbon
```

---

## 4. Open WebUI

When running Open WebUI locally (note: if Open WebUI runs inside Docker on macOS, use `http://host.docker.internal:4140/v1` and start CliDock normally on your Mac):

1. Open **Admin Panel → Settings → Connections → OpenAI API**.
2. Add connection:
   - **URL:** `http://127.0.0.1:4140/v1`
   - **Key:** `clidock-local`
3. Save — all unlocked models across your signed-in subscriptions appear in the model selector.

---

## 5. Zed Editor

Add to `~/.config/zed/settings.json`:

```json
{
  "language_models": {
    "openai": {
      "api_url": "http://127.0.0.1:4140/v1",
      "available_models": [
        { "name": "claude/claude-sonnet-5-5", "max_tokens": 200000 },
        { "name": "codex/gpt-6.2-sol", "max_tokens": 400000 },
        { "name": "agy/gemini-4-carbon", "max_tokens": 1000000 }
      ]
    }
  }
}
```

*(When prompted for an OpenAI API key in Zed, enter `clidock-local`.)*

---

## 6. Official Anthropic & OpenAI SDKs

### TypeScript (`@anthropic-ai/sdk`)

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  baseURL: "http://127.0.0.1:4140",
  apiKey: "clidock-local",
});

const msg = await client.messages.create({
  model: "claude/claude-sonnet-5-5",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Explain zero-copy ring buffers briefly." }],
});
console.log(msg.content);
```

### Python (`openai` SDK — Works for Claude, Codex & Antigravity!)

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:4140/v1",
    api_key="clidock-local",
)

stream = client.chat.completions.create(
    model="codex/gpt-6.2-sol",  # or "claude/claude-opus-5-5" or "agy/gemini-4-carbon"
    reasoning_effort="high",
    messages=[{"role": "user", "content": "Write a lock-free SPSC queue in Rust."}],
    stream=True,
)

for chunk in stream:
    delta = chunk.choices[0].delta
    if delta.content:
        print(delta.content, end="", flush=True)
```
