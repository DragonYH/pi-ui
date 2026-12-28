# Regenerate the README demo

From the repository root, use a POSIX system with PTYs and `/bin/bash` (CI uses Ubuntu), Node.js 24 with npm, Python 3.13 with `venv`, `fd` (or `fdfind`), and `rg` (ripgrep). On Ubuntu, install the last two with `sudo apt-get install fd-find ripgrep`.

Install the project and demo dependencies once (repeat when the dependency pins change):

```sh
npm ci
python3 -m venv .pi/demo-venv
. .pi/demo-venv/bin/activate
python3 -m pip install -r scripts/demo/requirements.txt
```

To regenerate and check the images later, activate the environment in your shell:

```sh
. .pi/demo-venv/bin/activate
npm run demo
python3 scripts/demo/check.py
```

The generator records the real Pi CLI running pi-ui in an isolated temporary directory. A scripted offline provider supplies the model responses while Pi runs the real tools, whose execution times can vary between runs. No model connection or API key is needed.

If you set `MAPLE_FONT_DIR`, it must contain both pinned Maple Mono NF CN v7.9 files: `MapleMono-NF-CN-Regular.ttf` and `MapleMono-NF-CN-Bold.ttf`. Missing files or checksum mismatches stop generation without a download. Otherwise, the generator checks `~/.local/share/fonts` and `.pi/demo-fonts` for valid copies, then downloads and verifies the release archive if needed. Only the two verified font files are cached.

Open [the animation](../../docs/demo/overview.webp) and [the cover](../../docs/demo/cover.webp) to review them, then commit `docs/demo/overview.webp` and `docs/demo/cover.webp` manually if they look right. The GitHub Actions workflow uploads both images as one artifact. It does not commit or push changes, publish to npm, or create a release.
