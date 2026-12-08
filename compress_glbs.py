"""Batch-compress viewer GLBs in place.

For every *uncompressed* model/gltf-binary asset:
  1. inspect its small JSON chunk and skip models already using Meshopt
  2. download the remaining original from the bucket
  3. skip if it doesn't actually shrink (safety floor: at least 20% saving)
  4. copy original bytes to assets/originals/<key> (restore path)
  5. upload optimized GLB over the same key, same ContentType/CacheControl
  6. update viewer_assets.size_bytes

Optimization: quantize + meshopt + 2048px WebP texture. No simplification:
vertex count is preserved (user collects detailed models).

Usage:
  uv run python compress_glbs.py           # do the work
  uv run python compress_glbs.py --dry-run # report sizes only, no writes
"""
import io
import json
import os
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

import boto3
from botocore.config import Config
from sqlalchemy import create_engine, text

# Works in the sandbox (env injected) and on a PC (reads .env beside this file).
try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).parent / ".env")
except ImportError:
    pass

MIN_SAVING_FRACTION = 0.20  # refuse to store anything smaller than this saving

engine = create_engine(os.environ["DB44EBAD63_DATABASE_URL"])

s3 = boto3.client(
    "s3",
    endpoint_url=os.environ["DB44EBAD63_STORAGE_ENDPOINT"],
    region_name=os.environ["DB44EBAD63_STORAGE_REGION"],
    aws_access_key_id=os.environ["DB44EBAD63_STORAGE_ACCESS_KEY_ID"],
    aws_secret_access_key=os.environ["DB44EBAD63_STORAGE_SECRET_ACCESS_KEY"],
    config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
)
BUCKET = os.environ["DB44EBAD63_STORAGE_BUCKET"]
MESHOPT_EXTENSION = "EXT_meshopt_compression"


def already_meshopt_compressed(file_key: str) -> bool:
    """Read only the GLB JSON chunk, not the full model, to detect Meshopt."""
    # 12-byte GLB header, then 8-byte JSON chunk header. The model JSON is
    # usually a few KB; request only 1 MB so already-compressed models are cheap.
    probe = s3.get_object(Bucket=BUCKET, Key=file_key, Range="bytes=0-1048575")["Body"].read()
    if len(probe) < 20 or probe[:4] != b"glTF":
        return False
    json_length, chunk_type = struct.unpack_from("<I4s", probe, 12)
    if chunk_type != b"JSON" or len(probe) < 20 + json_length:
        return False
    try:
        document = json.loads(probe[20:20 + json_length].decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False
    return MESHOPT_EXTENSION in document.get("extensionsUsed", [])


def optimize_bytes(data: bytes) -> bytes | None:
    """Run gltf-transform optimize on a GLB held in memory. None on failure."""
    with tempfile.TemporaryDirectory() as td:
        src = os.path.join(td, "in.glb")
        dst = os.path.join(td, "out.glb")
        with open(src, "wb") as f:
            f.write(data)
        # Windows resolves npx to a .cmd shim; launching bare "npx" through
        # subprocess misses that extension. POSIX uses the normal executable.
        npx = "npx.cmd" if os.name == "nt" else "npx"
        proc = subprocess.run(
            [npx, "--yes", "@gltf-transform/cli", "optimize", src, dst,
             "--texture-compress", "webp", "--texture-size", "2048",
             "--simplify", "false"],
            capture_output=True, text=True, timeout=600,
        )
        if proc.returncode != 0 or not os.path.exists(dst):
            print(f"    OPTIMIZE FAILED: {proc.stderr[-300:]}")
            return None
        with open(dst, "rb") as f:
            return f.read()


def main(dry_run: bool) -> int:
    with engine.connect() as conn:
        rows = conn.execute(text(
            "SELECT id::int, name, file_key, size_bytes::bigint "
            "FROM viewer_assets WHERE mime_type = 'model/gltf-binary' "
            "ORDER BY size_bytes::bigint DESC"
        )).fetchall()

    total_before = total_after = 0
    done = skipped = failed = already_compressed = 0
    for r in rows:
        print(f"[{r.id}] {r.name} ({r.size_bytes/1e6:.1f} MB)")
        if already_meshopt_compressed(r.file_key):
            print("    skip: already Meshopt-compressed")
            already_compressed += 1
            continue

        data = io.BytesIO()
        s3.download_fileobj(BUCKET, r.file_key, data)
        original = data.getvalue()

        optimized = optimize_bytes(original)
        if optimized is None:
            failed += 1
            continue

        saving = 1 - len(optimized) / len(original)
        total_before += len(original)
        if saving < MIN_SAVING_FRACTION:
            print(f"    skip: only {saving*100:.0f}% smaller "
                  f"({len(original)/1e6:.1f} -> {len(optimized)/1e6:.1f} MB)")
            skipped += 1
            total_after += len(original)
            continue

        print(f"    {len(original)/1e6:.1f} -> {len(optimized)/1e6:.1f} MB ({saving*100:.0f}% smaller)")
        total_after += len(optimized)
        if dry_run:
            done += 1  # would compress
            continue

        # restore path first, then swap the live key
        s3.put_object(Bucket=BUCKET, Key=f"originals/{r.file_key}", Body=original,
                      ContentType="model/gltf-binary",
                      CacheControl="private, max-age=86400")
        s3.put_object(Bucket=BUCKET, Key=r.file_key, Body=optimized,
                      ContentType="model/gltf-binary",
                      CacheControl="private, max-age=86400")
        with engine.begin() as conn:
            conn.execute(text(
                "UPDATE viewer_assets SET size_bytes = :s WHERE id = :i"),
                {"s": len(optimized), "i": r.id})
        done += 1

    print(f"\n{'DRY RUN ' if dry_run else ''}summary: "
          f"{done} compressed, {already_compressed} already Meshopt-compressed, "
          f"{skipped} skipped (too small), {failed} failed")
    if total_before:
        print(f"library: {total_before/1e6:.1f} MB -> {total_after/1e6:.1f} MB "
              f"({100*(1-total_after/total_before):.0f}% saved)")
    return 0


if __name__ == "__main__":
    main("--dry-run" in sys.argv)
