# Math research

A setup that turns a new Home into a mathematics swarm: one run holds the whole
space, starts work, and keeps it going on its own. It scouts open problems,
hands them to parallel workers, audits and formalizes what they find, and
publishes the results in a local git repository.

Two minutes after setup finishes, the first trigger delivers the founding
letter and the swarm starts. It then runs until you stop it, with this
computer's access and the accounts you connected. It is meant for a Home of its
own on a machine you can leave to it, and it uses model limits quickly.

## Start it

1. Open a new Home and choose **Import setup…** on the first step. The dialog
   opens in the folder of ready-made setups: pick
   `math-research/math-research.octopus-setup.json`.
2. Check each step and select **Set up Octopus**. Setup signs Home in to
   Antigravity; sign in to ChatGPT too, because the workers run on Codex.
3. Optional: install **Claude Code** in Applications. The models guide then
   moves mathematical leadership to it.
4. Optional: add a remote named `origin` to `~/math-research/math-killer`. The
   publisher pushes `main` there and answers its issues. Without it, results
   stay on this computer.

To keep it from starting, open **Triggers** and pause `genesis`
before it fires.

## What setup creates

| | |
|---|---|
| Space | `Existence`, with the projects Math Research, Self-Improvement and Continuity |
| Folders | `~/math-research`: `math-killer` (results repository), `campaigns`, `briefs`, `problems`, `references`, `worktrees` |
| Agents | Portfolio Coordinator and Publisher in Math Research, on Gemini 4 Neon (`high`) |
| Skills | portfolio coordinator, deep campaign coordinator, research worker, publisher, carrying a large goal without pausing |
| Attached artifacts | the founding letter, the models guide and the working rules |
| Trigger | `genesis`: once, two minutes after setup, in the space, with the letter as its text |

`math-killer` holds a Lean 4 and Mathlib project, two CI workflows and the
catalogue and proof checks. `references/sync_references.py` clones the public
benchmark repositories. Files that already exist are left as they are, so the
same folders can be taken over by a new Home.

## Change it

Everything is in this folder: the setup file names each part, and the texts sit
beside it in `texts/`, `skills/` and `files/`. Copy the folder, edit it, and
import the copy. The format is described in
[Setup files](../../../../docs/getting-started.md#setup-files).
