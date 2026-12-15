"""
Local embedding server on the Mac GPU (PyTorch MPS) for scripts/embed.ts --embed-url.

Same model and output as shoal's built-in embedder (BAAI/bge-small-en-v1.5: CLS token,
L2-normalised, 384 floats), so query vectors that shoal computes match these document vectors.
Shoal skips embedding rows that already carry a vector, so it only stores what this returns.

  ~/.cache/tbdb-embed/.venv/bin/python scripts/embed-server.py [--port 7190] [--max-tokens 256] [--batch 64]
  POST /embed  {"texts": [...]}  ->  {"vectors": [[...384 floats], ...]}
"""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock

import torch
from transformers import AutoModel, AutoTokenizer

ap = argparse.ArgumentParser()
ap.add_argument("--port", type=int, default=7190)
ap.add_argument("--max-tokens", type=int, default=256)
ap.add_argument("--batch", type=int, default=64)
ap.add_argument("--model", default="BAAI/bge-small-en-v1.5")
args = ap.parse_args()

device = "mps" if torch.backends.mps.is_available() else "cpu"
tok = AutoTokenizer.from_pretrained(args.model)
model = AutoModel.from_pretrained(args.model).to(device).eval()
if device == "mps":
    model = model.half()
gpu = Lock()  # one batch on the GPU at a time; HTTP threads queue here


@torch.inference_mode()
def embed(texts: list[str]) -> list[list[float]]:
    # Sort by length so each batch pads to similar lengths, then restore the input order.
    order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
    out: list = [None] * len(texts)
    for s in range(0, len(order), args.batch):
        idx = order[s : s + args.batch]
        enc = tok([texts[i] for i in idx], padding=True, truncation=True, max_length=args.max_tokens, return_tensors="pt").to(device)
        with gpu:
            cls = model(**enc).last_hidden_state[:, 0].float()
            vecs = torch.nn.functional.normalize(cls, dim=-1).cpu().tolist()
        for i, v in zip(idx, vecs):
            out[i] = v
    return out


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            data = json.dumps({"vectors": embed(body["texts"])}).encode()
            self.send_response(200)
        except Exception as e:  # report, don't kill the server
            data = json.dumps({"error": str(e)}).encode()
            self.send_response(500)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


print(f"embedding {args.model} on {device}, max {args.max_tokens} tokens, batch {args.batch}, :{args.port}", flush=True)
ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()
