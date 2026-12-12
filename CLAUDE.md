# 3D Object Scanner: context for Claude

iPhone PWA (no build step) plus a Python photogrammetry backend that runs on a free Colab GPU.

## Run / verify

```
npx --yes http-server -p 8000 -c-1 .     # the PWA; camera needs HTTPS (GitHub Pages) on a phone
pip install -r backend/requirements.txt && python backend/server.py    # backend, see README
```

## Map

`index.html`, `src/app.js` app · `src/frameExtractor.js` sharp-frame picking · `src/exporter.js`, `src/viewer.js` · `src/adapters/` backends · `backend/` server, pipeline, Colab notebook.

## Session protocol (CLAW repo standard v1)

- **Start:** read `docs/STATUS.md` before anything else. It's the hand-off: state, what's in flight, next up.
- **Finish:** in the same branch/PR as the work, add a dated entry at the top of `docs/LOG.md`
  (did / verified / left) and refresh `docs/STATUS.md` (In flight, Next up, Waiting on Caleb).
  `.claude/hooks/docs-check.sh` stops the session once if code changed and these didn't.
- Long-range plans stay in their own docs (`docs/ROADMAP.md` etc.); STATUS links to them, it doesn't copy them.
- Dated one-off reports (audits, reviews) go in `docs/archive/` once they're acted on.
