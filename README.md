# GestureArena

A 1v1 fighting game where you cast techniques by forming hand seals in front of your webcam (or with the keyboard).
Hand tracking runs in the browser with MediaPipe. Video never leaves the device: only seal and movement events go to the match server.

| Folder | What it is |
|---|---|
| `client/` | React + Pixi v8 game (Vite). Hand tracking, the seal classifier, local fights vs the Ink Oni, Local 2P |
| `server/` | FastAPI match server: rooms and the authoritative combat sim over `/ws`. In production it also serves the built client |
| `shared/` | `skills.json` (seals, techniques, balance) and the cross-language combat test vectors |
| `ml-pipeline/` | Trains the seal classifier from `/trainer` recordings into `client/src/cv/model/` |
| `docs/` | Design blueprint |

## Develop

```sh
cd client && npm install && npm run dev               # http://localhost:5173
cd server && pip install -r requirements.txt && uvicorn main:app --reload   # ws://localhost:8000/ws (online play)
```

Tests: `npm test` in `client/`, `python -m pytest` in `server/` and `ml-pipeline/`.

Retrain the classifier: put `/trainer` exports in `ml-pipeline/datasets/` (git-ignored: it's recorded hand data), then `python train.py`.

## Deploy

One container serves the game and the match server on the same origin:

```sh
docker build -t gesture-arena .
docker run -p 8000:8000 gesture-arena                   # http://localhost:8000
```

On every push to `main`, CI runs all the tests and then publishes `ghcr.io/origiri1/gesture-arena:latest`.
Run that image on any container host (Fly.io, Render, Railway, Cloud Run, a VPS). The host must serve it over **HTTPS**, because browsers only allow the camera on secure pages.
The image listens on `$PORT` (default 8000) and has a health check at `/health`.

To host the client somewhere else, build it with `VITE_SERVER_URL=wss://your-server/ws`.
