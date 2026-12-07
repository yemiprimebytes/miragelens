# Mirage Lens

A localhost recreation of the **Mirage Lens** playground: upload a photo or point
your camera at the world, and [Cactus Mirage](https://huggingface.co/Cactus-Compute/mirage)
names what it sees, reads text, traces masks and fills small forms — all on this
machine's CPU, with no external API.

![Mirage Lens](screenshots/image-1.png)

## Run it

The project already has a Python virtual environment with `cactus-compute` and
Pillow installed:

```sh
./run.sh
```

Then open <http://127.0.0.1:8000>. Use `./run.sh --port 8001` or
`./run.sh --open` if you prefer. The first run downloads the ~22 MB Mirage
weights from Hugging Face and caches them under `~/.cache/cactus`.

If you prefer to call Python directly:

```sh
./env/bin/python server.py
```

`server.py` also re-executes itself through `env/bin/python` when needed, so
`python3 server.py` works too. If `env/` is missing:

```sh
python3 -m venv env
./env/bin/pip install cactus-compute pillow
```

## What is in the box

```
server.py            local HTTP server + Mirage inference endpoints
static/index.html    page structure
static/styles.css    the dark "Mirage Lens" look
static/app.js        camera, upload, canvas overlays, results sidebar
samples/             a sample photo used while testing
screenshots/         the reference screenshots
```

## Using the app

- **Describe** draws Mirage's scene, objects, masks, OCR boxes, relations and
  reasoning trace over the image.
- **Extract** fills a JSON-schema form (choice, count and text fields) and shows
  the probability of every option. Edit the schema and press **Run extract**.
- **Upload image** accepts a file, drag-and-drop, or a pasted image.
- **Live camera** runs inference continuously on 640 px frames and overlays the
  latest result while the next one is computing.
- **conf** filters detections; **lang** picks one of Mirage's seven languages;
  **masks** toggles segmentation; **box** chooses the coordinate notation shown
  for a selected object.

Everything except the browser UI runs in the Python process. The API is small:

| Endpoint | Body | Returns |
| --- | --- | --- |
| `GET /api/status` | — | machine/CPU/RSS and model facts |
| `POST /api/describe` | `{image, language, options}` | Mirage's structured description |
| `POST /api/extract` | `{image, language, form}` | `{form: {...}}` with probabilities |
