# Prompt evaluation (Promptfoo)

This project includes `promptfooconfig.yaml` to evaluate the production-aligned Gemini prompt behavior against sample cases. Promptfoo evaluates quality; it does not configure or control the live bot.

## What it checks
- Professional/warm tone
- Direct, clear answers
- No invented prices/commitments/private details
- Clarifying question on unclear input
- Proper handoff/message guidance

## Run
1. Install deps: `npm install`
2. Set your key (same key used by the bot):
   - PowerShell: `$env:GEMINI_API_KEY="..."`
3. Run:
   - `npx promptfoo eval`
   - `npx promptfoo view`

## Before changing models
- The default model is `gemini-3.6-flash`; `GEMINI_MODEL` can override it for both the live bot and this evaluation.
- Compare outputs on the same test set (accuracy, clarity, tone, handoff, latency/cost).
- The live prompt temperature is fixed at `0.2` for factual consistency.
