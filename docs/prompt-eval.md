# Prompt evaluation (Promptfoo)

This project includes `promptfooconfig.yaml` to test Gemini prompt quality against real sample cases.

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
- Set `GEMINI_MODEL` deliberately to a stable model available to your account.
- Compare outputs on the same test set (accuracy, clarity, tone, handoff, latency/cost).
- Keep temperature low for factual consistency (`AI_TEMPERATURE=0.2` is the default).
