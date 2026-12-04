---
"@nanocollective/nanotune": patch
---

The LLM judge can read a single JSON verdict surrounded by prose or `<think>` blocks. It uses a JSON code fence as a fallback and reports a parse failure when multiple verdicts compete in the selected format.
