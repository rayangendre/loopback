# Loopback

Rules below are copied from the build plan. **Owner change, 2026-12-26:** skip the stops for review and build straight through. The checks still have to run and be reported.

The access code must never be written in this repo. Change it with `node tools/set-code.mjs`.

## 0. Rules for Claude Code

1. **Build this from scratch.** Another Bay Area ride planner called Fogline exists as a Claude artifact. Do not open, fetch, copy or imitate its code, data files, layout, colors, wording or name. Work only from this plan, open data and library docs. If the owner pastes any of it, stop and say so.
2. **Work one phase at a time.** End each phase by running its checks, showing the actual results, committing, and stopping for review. Never report a check you did not run.
3. **Measure before optimizing.** Sizes and speeds marked *budget* are targets, not known facts. If one is missed, report the number and propose a fix.
4. **Look up current docs** for MapLibre GL JS, PMTiles and Protomaps before using them. Their APIs change between major versions.
5. **The repo is public.** Never commit a home address, saved ride, GPS track or API key. Use public places in tests.
6. **Credit is a feature.** Do not remove or hide map attribution to save space.
7. Copy section 0 into `CLAUDE.md` in the first commit.

Look (owner, 2026-12-26): plain and clean, white surfaces, system font, one blue accent. The plan's ride card style is dropped.
