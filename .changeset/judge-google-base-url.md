---
"@nanocollective/nanotune": patch
---

The judge now sends Google Gemini requests to the `baseUrl` set in `judge.json`, so a proxy or gateway URL is no longer ignored.

If an existing configuration with `"sdkProvider": "google"` uses the previously documented `https://generativelanguage.googleapis.com/v1beta/openai` URL, change `baseUrl` to `https://generativelanguage.googleapis.com/v1beta` to continue using the native Gemini API.
