# video-transcriber

Paste the address of a web page, get a transcript of every video on it.

![The web page](docs/screenshot.png)

A small web page on your own computer takes one or more addresses. For each address it opens the page in a browser, finds the videos, plays them one by one, records the sound, and turns the sound into text. Each video gets its own transcript with timestamps. Nothing is downloaded from the site, and nothing leaves your computer.

## Start

You need [Docker](https://docs.docker.com/get-docker/).

```bash
git clone <this repository> && cd video-transcriber && ./start
```

Then open <http://localhost:4780>. The first start downloads several GB. The speech model (about 3 GB for a GPU, 1.5 GB for a CPU) is downloaded with your first transcript, so that one takes longer.

After restarting your computer, run `./start` again. To stop: `docker compose --profile "*" down`. Your logins and the speech models are kept for next time.

## Use

1. Paste an address and press **Choose folder** next to it. The folder dialog of your system opens; pick where the transcripts of that page go. This works in every browser. Add more pages the same way (pasting a list gives each address its own row), and press **Transcribe**. Without a folder, transcripts go to `transcripts/<page title>/` in this repository.
2. The app uses its own browser, so being logged in in your normal browser does not help. If a site asks for a login, the page shows its built-in browser with "Log in here to continue". Log in there, and it carries on by itself. The login is remembered. For a long password, click the field in the browser and use **Paste text**.
3. Find the transcripts in the folders you chose, or click them on the page. Existing files are never replaced. A copy always stays in `transcripts/`.

You can close the page while it works, and come back later. The list itself is not saved: it is empty after a restart, but the transcripts stay.

| Setting | What it does |
| --- | --- |
| Playback speed | 2× by default, so an hour of video takes half an hour. At 3× the text gets less accurate. |
| Spoken language | English by default. "Detect" lets the model decide. |

Files are named `<page title> - transcript.txt`. With several videos on one page: `01 - <page title> - <heading above the video> - transcript.txt`, in page order.

## Hardware

| | Needs | Speed                                                                                                      | Speech model |
| --- | --- |------------------------------------------------------------------------------------------------------------| --- |
| NVIDIA GPU | about 5 GB of free video memory, the driver and the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) | 20 minutes of speech in about 1 minute (RTX 3000 series)                                                   | Whisper large-v2 |
| CPU only | about 4 GB of free memory | 20 minutes of speech in about 7 minutes (4 cores of a AMD AM4 CPU); older or slower processors take longer | Whisper medium, less accurate |

`./start` picks one for you. To choose yourself: `./start gpu` or `./start cpu`. These are separate Docker images; without an NVIDIA GPU you need the CPU one. AMD and Apple GPUs are not used. Recording always takes as long as the playback, whatever your hardware.

Developed and tested on Linux. Docker Desktop on Windows (inside WSL) and on Mac should work, but has not been tested. On Linux, the folder dialog needs `kdialog` or `zenity`; most desktops have one of them.

## What to expect

- Transcripts contain mistakes, mostly in names and technical terms. Check anything important against the video.
- When a passage comes out garbled, it is transcribed again with another model. If that does not help either, the page shows a note with the time to check.
- Copy-protected (DRM) videos do not work. You then get a message that the recording is silent.
- Some sites use unusual players. If no video is found, the page stays open: press **Show** next to Browser to see it. If it wants a login, log in there and press **Retry**.

## Your data

- The sound is processed on your computer. The only traffic is to the sites you enter, and the download of the images and speech models.
- The web page is reachable only from your own computer. The browser inside it is logged in to your sites, so do not put it on a network.
- The app in the container has no access to your folders. `./start` also runs a small script on your computer, `folder-helper.sh`, that opens the folder dialog and copies finished transcripts to folders you picked there. It stops by itself about a quarter of an hour after you stop the app.
- **Forget logins** removes all cookies and logins. Text you type with **Paste text** is not stored.

## Please respect the rights of others

Only use this for videos you are allowed to watch, and check whether you may record them. Laws and the terms of the site differ. Do not share transcripts of someone else's video without permission. This repository contains no recordings or transcripts.

## Settings file

Everything works without it. To change the port, the `transcripts` folder or the speech model, or to use your own speech server, run `cp .env.example .env` and edit the file.

## Development

```bash
cd app && npm ci && npm test    # needs Node 24 and ffmpeg
```

| File | Does |
| --- | --- |
| `app/server.mjs` | web page, API, browser view |
| `app/jobs.mjs` | the work list: record one at a time, transcribe alongside |
| `app/browser.mjs` | opens pages, finds and plays videos |
| `app/audio.mjs` | records and prepares sound |
| `folder-helper.sh` | runs on your computer: folder dialog, copying to chosen folders |
| `app/folders.mjs` | talks to that script |
| `app/transcribe.mjs` | speech server, quality checks |

MIT licence.
