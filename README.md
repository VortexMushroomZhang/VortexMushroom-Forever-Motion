# Forever Motion

A browser-based generative tool that turns a photograph into a living CV-style overlay — detection peaks, proximity mesh, bounding boxes, and numeric labels — then exports stills (PNG) or motion (WebM).

Inspired by the parameter logic of [Brand Asset Generator](https://brand-generator.stoyanov.works/), adapted for animated video.

**Live demo:** open `index.html` locally, or use the GitHub Pages deploy once published.

## Features

- **Image mode** — tune detection, shapes, connections, and overlays; export PNG
- **Motion mode** — selective parameter re-rolls with min/max ranges, playback, record & download WebM
- Canvas presets (A4, Square, Desktop, Phone) plus custom size
- Grain / noise layer with texture options
- Background image locked during motion (never randomized)

## Files

| File | Role |
|------|------|
| `index.html` | Layout |
| `styles.css` | UI |
| `app.js` | Analysis, nodes, rendering, recording, controls |
| `assets/demo.png` | Default demo image |

## Run locally

No build step. Open `index.html` in Chrome or Firefox, or serve the folder:

```bash
python3 -m http.server 8080
```

## Keyboard

| Key | Action |
|-----|--------|
| `R` | Randomize all |
| `Space` | Pause / play (motion) |
| `V` | Start / stop recording (motion) |
| `E` | Export PNG |

## License

Personal / portfolio project.
