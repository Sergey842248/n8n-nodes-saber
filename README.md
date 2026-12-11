# n8n-nodes-saber

An [n8n](https://n8n.io/) community node for **[Saber](https://github.com/saber-notes/saber)** handwritten notes stored on your own **Nextcloud** instance.

It pulls encrypted Saber notes directly from a custom Nextcloud URL via WebDAV, decrypts both file paths and note payloads with your Saber encryption password, and exports single pages, whole documents, or entire folders as **PDF**, **PNG**, or **SBA** — including linked/referenced files — with an optional **OpenAI-compatible Vision AI** switch to convert handwriting into computer text.

## Features

- **Custom Nextcloud + Saber End-to-End Decryption**:
  - Connects to any Nextcloud server URL (including subpaths) using WebDAV (`Basic` auth with password or app password).
  - Verifies your **Saber Encryption Password** against `Saber/config.sbc` (`SHA-256(password + salt)` + `AES-256-SIC/CTR` + `PKCS7`).
  - Decrypts remote hex-encoded `.sbe` paths and `.sbn2` / legacy `.sbn` note payloads and sidecar assets.
- **Flexible Export Scopes**:
  - **Single Page**: Export one specific page from a note.
  - **Whole Document**: Export a full note (or a custom page range like `1, 3-5`).
  - **Folder (All Documents)**: Export every note in a Saber folder (optionally including subfolders and archived notes).
- **Multiple Output Formats**:
  - **PDF (`.pdf`)**: Vector strokes, shapes, highlighter blend mode, Quill rich text, embedded images, and embedded PDFs.
  - **PNG (`.png`)**: High-resolution rasterization per page (up to `4096px` on the longest side by default).
  - **SBA (`.sba`)**: Self-contained Saber `.sba` ZIP archive (`main.sbn2` + assets) ready to re-import into Saber.
- **Linked / Referenced Files**:
  - Automatically resolves Saber `.link` cards (notes stored in `Linked/`) and external PDF references (`epdf`), recursively.
  - Output linked files either in the selected export format (`PDF`/`PNG`/`SBA`), as their original embedded file (e.g. raw `.pdf` / `.png`), or both.
- **AI Handwriting-to-Computer-Text Switch (Vision OCR)**:
  - Toggle **Convert Handwriting to Text (AI Vision OCR)** to connect any **OpenAI-compatible Vision API** (OpenAI, OpenRouter, Ollama, LM Studio, vLLM, llama.cpp, Groq, Together, Azure OpenAI, etc.).
  - Convert **all** exported pages/documents, **only selected pages**, or **only selected documents** (supports wildcards like `/School/*`).
  - Returns transcribed Markdown/text in `json.text` and `json.ocr`, and optionally attaches a `.md` binary file.

## Installation

### In n8n (Community Nodes)

1. Open **Settings → Community Nodes** in n8n.
2. Click **Install a community node**.
3. Enter `n8n-nodes-saber` and install.

### Manual / Local Development

```bash
npm install n8n-nodes-saber
```

## Credentials

1. **Saber API (`saberApi`)**:
   - **Nextcloud URL**: Base URL of your Nextcloud instance (e.g. `https://cloud.example.com`).
   - **Username or User ID**: Your Nextcloud username.
   - **Password or App Password**: Your Nextcloud password or an app password from *Nextcloud → Settings → Security*.
   - **Saber Encryption Password**: The encryption password you set in Saber (distinct from your Nextcloud password).
2. **OpenAI-Compatible Vision API (`saberOcrApi`)** *(required only when Vision OCR is enabled)*:
   - **Base URL**: OpenAI-compatible API base URL (e.g. `https://api.openai.com/v1` or `http://localhost:11434/v1`).
   - **API Key**: Bearer token (optional for local servers without authentication).
   - **Organization / Project ID**: Optional header.

## Development & Testing

```bash
npm install
npm run build
npm test
```

## License

MIT © [Sergey842248](https://github.com/Sergey842248)
