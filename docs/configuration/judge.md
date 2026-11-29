---
title: "Judge Configuration"
description: "Reference for the .nanotune/judge.json configuration file"
sidebar_order: 2
---

# Judge Configuration

The LLM judge configuration is stored in `.nanotune/judge.json`. This file is created by `nanotune judge configure` and defines which LLM provider evaluates open-ended benchmark responses.

## judge.json Reference

```json
{
  "name": "OpenRouter",
  "baseUrl": "https://openrouter.ai/api/v1",
  "apiKey": "${OPENROUTER_API_KEY}",
  "model": "anthropic/claude-haiku"
}
```

## Fields

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | Provider name (for display purposes) |
| `baseUrl` | string | API endpoint URL |
| `apiKey` | string | API key (supports environment variable substitution) |
| `model` | string | Model identifier for the provider |

## Environment Variable Substitution

API keys support `${ENV_VAR}` syntax to keep secrets out of config files:

```json
{
  "apiKey": "${OPENROUTER_API_KEY}"
}
```

Default values are also supported:

```json
{
  "apiKey": "${OPENROUTER_API_KEY:-sk-default-key}"
}
```

This resolves at runtime from your shell environment, so the actual key is never stored in the config file.

A value is substituted only when it is *entirely* one reference. Anything else
is a literal and is used exactly as written, so a key pasted from a provider
console survives even when it contains `$`:

| Value | Result |
|-------|--------|
| `"${OPENROUTER_API_KEY}"` | the variable's value |
| `"${OPENROUTER_API_KEY:-sk-default}"` | the variable's value, or `sk-default` if unset |
| `"sk-ant-api03-AB$CD-EF"` | used as-is |
| `"https://${REGION}.example.com/v1"` | used as-is — not a whole-value reference |

Defaults are literal text and cannot contain a closing `}`. A variable that
is set to an empty string still counts as set, so its empty value takes
precedence over a default.

If a referenced variable is unset and has no default, nanotune stops and names
it rather than sending a blank credential:

```
judge.json "apiKey" is set to ${OPENROUTER_API_KEY}, but that environment
variable is not set. Export it, or give it a default with ${VAR:-value}.
```

## Keeping the Key Out of Git

`apiKey` may hold a literal secret rather than the `${ENV_VAR}` form, so
`judge.json` is written with `0600` permissions and `.nanotune/.gitignore`
carries a `judge.json*` entry — the glob also covers the `judge.json.tmp` an
interrupted save can leave behind.

Projects created before that entry existed keep the `.gitignore` they were
initialised with. Saving a judge configuration back-fills any missing entries
into the existing file, so a project made with an older Nanotune picks the
protection up on its next `nanotune judge configure`.

## Supported Providers

### Cloud Providers

| Provider | Base URL |
|----------|----------|
| OpenRouter | `https://openrouter.ai/api/v1` |
| OpenAI | `https://api.openai.com/v1` |
| Anthropic | `https://api.anthropic.com/v1` |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` |
| Mistral | `https://api.mistral.ai/v1` |
| Z.ai | `https://api.z.ai/api/paas/v4/` |
| Z.ai Coding Subscription | `https://api.z.ai/api/coding/paas/v4/` |
| GitHub Models | `https://models.github.ai/inference` |
| Kimi Code | `https://api.kimi.com/coding/v1` |
| MiniMax Coding Plan | `https://api.minimax.io/anthropic/v1` |
| Poe | `https://api.poe.com/v1` |

With `"sdkProvider": "google"`, use the native Gemini API URL above. The
`/v1beta/openai` endpoint requires the OpenAI-compatible provider.

### Local Providers

| Provider | Default Base URL |
|----------|-----------------|
| Ollama | `http://localhost:11434/v1` |
| llama.cpp | `http://localhost:8080/v1` |
| LM Studio | `http://localhost:1234/v1` |

Choose **Custom Provider** in `nanotune judge configure` for any other OpenAI-compatible endpoint.

## See Also

- [LLM Judge Guide](../guides/llm-judge.md) — How to use the judge in benchmarks
- [`nanotune judge`](../commands/judge.md) — Command reference
