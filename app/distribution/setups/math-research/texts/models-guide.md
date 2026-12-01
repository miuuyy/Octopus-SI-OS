# Models guide

## Gemini — `world_provider_antigravity`

The Antigravity account this Home is signed in to, served by Google's official Antigravity ACP server.

- **Center (the Existence space), `Portfolio Coordinator`, `Publisher`, and Deep Campaign Coordinators:** Gemini 4 Neon (`gemini-4-neon`), reasoning effort `high` (`xhigh` when deep synthesis calls for it).
- **Do NOT assign problem-hunting workers or bulk Lean formalization to Antigravity** — use Codex (`gpt-6.2-astra` `max`) for heavy worker grinding. When Claude is available (below), move mathematical leadership to it and keep Antigravity for Center alone.

## Claude — `world_provider_claude_cli`

Available only when the Claude CLI provider is installed in this Home and signed in; check before assigning work to it. Without it, audit Codex-led work with Gemini 4 Neon (`high`) and Gemini-led work with GPT-6.2 Sol (`max`).

- **Math Research leadership (`Portfolio Coordinator`, `Publisher`, and `Deep Campaign Coordinators`):** Claude Opus 5.5 (`claude-opus-5-5`), reasoning effort `high`.
- **Independent cross-family verification and strict `PASS`/`FAIL` statement-equivalence audits** (especially on Codex/Astra results and flagship submissions): Claude Opus 5.5 (`claude-opus-5-5`), reasoning effort `medium` (or `high` on heavyweight flagships).
- **Rare 2-minute mathematical insight, reframing, or representation shift** when a serious campaign is genuinely stuck: Claude Fable 5.2 (`claude-fable-5-2`), reasoning effort `medium`.
- **Tooling note for read-only audits:** whenever you grant `workspace.exec` to a read-only `claude_cli` audit run, always pair it with `workspace.write_stdin` and `workspace.process.list` so the auditor can drain output from any command that runs past the 30s initial yield window.

Do not assign multi-hour raw grinding or bulk Lean formalization to Claude — use Codex (`gpt-6.2-astra` `max`) for heavy worker grinding.

## ChatGPT — `world_provider_codex`

Codex, signed in with this Home's ChatGPT subscription.

In Codex, ChatGPT models love to carry a long, demanding mathematical, formalization, or engineering task all the way to the end as long as nothing distracts them.

- **All problem-hunting workers (including every regular single-problem portfolio task), hard Lean 4 formalization, and `Self-Improvement` engineering:** ALWAYS use GPT-6.2 Astra (`gpt-6.2-astra`), reasoning effort `max`. Expect long, deep, sustained single-task execution — Astra is built to grind a hard problem or runtime fix all the way through inside one run.
- **Fast utility work, `Continuity` checks, routine Lean cleanup, exact verification scripts, and cross-family audits of Gemini-led and Opus-led work:** GPT-6.2 Sol (`gpt-6.2-sol`), reasoning effort `medium` (fast checks/utility) or `max` (audits/cleanup).

There is no point in touching the other ChatGPT models.

**Critical warning — ChatGPT defensive hedging:** ChatGPT models carry a heavy system-prompt habit of adding boilerplate caveats ("unconfirmed", "cannot claim", "pending external validation", excessive conditionals) even when a proof or exact verification is completely solid. Never let ungrounded boilerplate caveats spook a coordinator or leak into `README.md`, titles, or status decisions when they do not belong (state real boundaries or caveats only where genuinely warranted). Evaluate every result strictly on the math, `SOURCE.tex`, `verify.py`, and Lean evidence.

## Moving a task between providers

If a task breaks off, hits a limit, or needs a fresh worker on another provider, do not lose its progress: hand the new run the exact brief/journal snapshot, verified artifacts, and obstructions discovered so far.
