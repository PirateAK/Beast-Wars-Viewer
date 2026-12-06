# Beast Wars Viewer

A phone-friendly browser viewer for a personal 3D model / image archive.
Sign in, upload `.glb` models and `.png` / `.jpg` / `.webp` images, then orbit
models, pinch-zoom images, and browse everything through a filmstrip reel.
A GLB and an image whose filenames share the same stem (e.g. `cheetor.glb` and
`cheetor.png`) are shown as one tile with a 3D Model / PNG Image toggle.

## Tech

- FastAPI backend (`main.py`) — Neon Postgres for metadata, Neon file storage
  (S3-compatible bucket) for file bytes, Neon Auth for sign-in.
- Vanilla HTML/CSS/JS frontend (`frontend/`) with Three.js for GLB rendering,
  a custom pan/pinch image viewer, PWA manifest + service worker.
- Thumbnails are generated for images at upload time.

## Running locally

Requirements: Python 3.12+ and [uv](https://docs.astral.sh/uv/) (`pip install uv`),
or just `pip install -r requirements.txt` equivalents via `uv sync`.

1. Clone this repo and `cd` into it.
2. Create a `.env` file in the project folder (see `.env.example` for the exact
   variable names). Copy the values from the Workshop project's connector
   settings — they all share the `DB44EBAD63_` prefix.
3. Install dependencies and start:

   ```bash
   uv sync
   bash start.sh          # serves on port 3001, or:
   APP_PORT=8000 bash start.sh
   ```

4. Open http://localhost:3001 (or your chosen port).

## Phone access

Run the app on a machine on the same Wi-Fi as the phone, then visit
`http://<computer-LAN-IP>:<port>` from the phone's browser, or deploy the app
publicly (it's a standard FastAPI + static-frontend app).

## Deploying

`main.py` exposes the FastAPI `app` object; serve it with any ASGI server:

```bash
uvicorn main:app --host 0.0.0.0 --port 8000
```

The service worker (`frontend/sw.js`) caches the app shell — bump
`CACHE = 'bwv-shell-vN'` and the `?v=` asset URLs in `index.html` when you
change frontend files so phones pick up the new version.
