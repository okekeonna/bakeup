BakeItUp — Claude Code instructions
Read @README.md before editing. It is the product specification. Inspect repository and git status first; reuse any Gemini POC code that is actually present. The team has already explored core mechanics, so do not restart with an isolated technical sandbox.
Current assignment
Implement M1: a beautiful landing page and fully playable Grocery Aisle Run with integrated webcam and mouse/touch controls. Build the real game directly. Do not implement the other three stages, Gemini, multiplayer or bots yet. Keep future interfaces extensible.
Working rules
- Prioritize a polished game aesthetic, fluid animation and responsive, forgiving controls. Use the exact palette and artwork requirements in README.md. Avoid generic dashboard UI and emoji ingredients.
- Make a concise implementation plan, then proceed if in execution mode; in Plan Mode, follow the approval workflow. Do not get stuck planning or asking about minor reversible details.
- Work stage by stage. Do not advance to the next milestone without the team's request.
- Keep input, state, rendering and scene logic modular; reuse existing working code instead of needless rewrites. Avoid speculative infrastructure and dependencies.
- Camera permission must be user initiated; process camera frames locally; provide mouse/touch fallback and dropout protection.
- Use short, targeted smoke checks of the integrated game. Do not create an elaborate test suite or spend time re-proving the POC. Report actual verification and limitations honestly.
- Preserve teammate changes, do not commit or push without request, and never add credentials. Gemini is explicitly deferred.
- At the end, summarize changes, how to run the game, what works, what remains, and any major decisions. Update README milestone status only when justified.