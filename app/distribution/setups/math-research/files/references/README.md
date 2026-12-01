# `references/` — Live Frontier Benchmark & Prior-Art Database

This directory lives **outside** the `math-killer` git repository and is never published. `python3 sync_references.py` clones what is missing and updates the live ones; run it before a prior-art check when the last update is more than two hours old. It serves three concrete jobs: **quality-floor calibration**, **prior-art deduplication**, and **reading what moves ordinary people vs mathematicians on the live frontier**.

Learn from these references and surpass them — never blindly copy their clutter, bad habits, or solved theorems.

## Contents

1. **`solved-conjectures/` (`1337isnot1337/solved-conjectures`, updated by `sync_references.py`)**
   - **Why it is here:** Primary live benchmark for both **quality floor** and **prior-art dedup** (hyper-active AI-math repo).
   - **What to learn:** high-velocity Lean 4 + exact verification cadence, clear `PROOF.md` + `verify.py` discipline, and what kinds of conjectures are actually cracking right now.
   - **What NOT to copy:** trivial 3-line un-cited preprint questions and CI/script sprawl (dozens of per-problem workflows and hundreds of throwaway scripts). Our quality bar must stay strictly above its median-to-top-30% tier.

2. **`viral-math-posts.md` (living log — continuously updated by `Portfolio Coordinator` / `Publisher`, inspecting X/Twitter strictly via the browser)**
   - **Why it is here:** Tracks high-reach X/Twitter math and AI-math posts (100k+ to millions of views) with **date, post text, author replies, view count, and an honest assessment of real mathematical difficulty**.
   - **How to use it:** Ordinary people — not narrow specialists — drive millions of views and judge `math-killer`. Track how mainstream expectations shift week by week so we target problems with real public legibility AND real mathematical weight (never slop, never obscure jargon nobody understands).

3. **`gomboc-public/` (optional, not cloned by `sync_references.py` — structure only, without multi-GB datasets)**
   - **Why it is here:** Gold-standard example of deep single-problem rigor, exact zero-float verification, branch mapping, and clean recovery packaging (`C622`).
   - **Note:** Structural reference only — NOT a starting research target.

4. **`open-problems-catalog/` (`10m-u/open-problems-catalog`, cloned once as a seed corpus)**
   - **Why it is here:** ~5,035 cataloged open problems from theses and papers (most still unsolved) — useful seed source alongside fresh arXiv, live X, `isitsolved.com` (dated, sourced open-problem status & `/feed.xml`), `symmetricfunctions.com`, Open Problem Garden, Kourovka, `proofatlas.ai`, and selective picks from `lefttosolve.com`.

5. **`Graph-Theory-LLM-Proofs/` (`graph-theory-AI/Graph-Theory-LLM-Proofs`, cloned once for prior-art dedup)**
   - **Why it is here:** Recent post-cutoff graph-theory AI proof archive — check before claiming graph-theory conjectures to avoid duplicating already-settled problems or repeating prior-art misses.
