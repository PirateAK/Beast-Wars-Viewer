import asyncio
import functools
import io
import os
import re
import time
import uuid
from pathlib import Path
from urllib.parse import urlparse

try:  # Local runs load a .env file next to main.py; cloud runs get real env vars.
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).parent / ".env")
except ImportError:
    pass

import boto3
import httpx
from botocore.config import Config
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import create_engine, text

PREFIX = "DB44EBAD63"
MAX_UPLOAD_BYTES = 200 * 1024 * 1024
MAX_PIXELS = 50_000_000
THUMB_SIZE = 320
CACHE_SECONDS = 3600
INLINE_TYPES = {"model/gltf-binary", "image/png", "image/jpeg", "image/webp"}
MIME_BY_EXT = {".glb": "model/gltf-binary", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
FRONTEND = Path(__file__).parent / "frontend"


def env(name: str) -> str:
    value = os.environ.get(f"{PREFIX}_{name}")
    if not value:
        raise RuntimeError(f"Missing required connector setting: {PREFIX}_{name}")
    return value


def _driver_scheme() -> str:
    """Prefer whichever Postgres driver actually imports on this machine.

    psycopg2-binary ships no Windows wheels for Python 3.14+, so on newer
    machines its import fails (DLL load error) and we fall back to psycopg 3.
    """
    try:
        import psycopg2  # noqa: F401
        return "postgresql+psycopg2://"
    except ImportError:
        pass
    try:
        import psycopg  # noqa: F401
        return "postgresql+psycopg://"
    except ImportError as exc:
        raise RuntimeError("No Postgres driver: run `uv sync` to install one") from exc


@functools.cache
def get_engine():
    scheme = _driver_scheme()
    raw = env("DATABASE_URL")
    if "://" in raw:
        raw = raw.split("://", 1)[1]
    return create_engine(f"{scheme}{raw}", pool_pre_ping=True)


@functools.cache
def storage():
    return boto3.client(
        "s3",
        endpoint_url=env("STORAGE_ENDPOINT"),
        region_name=env("STORAGE_REGION"),
        aws_access_key_id=env("STORAGE_ACCESS_KEY_ID"),
        aws_secret_access_key=env("STORAGE_SECRET_ACCESS_KEY"),
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
    )


def bucket() -> str:
    return env("STORAGE_BUCKET")


def init_db() -> None:
    with get_engine().begin() as conn:
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS viewer_assets (
                id BIGSERIAL PRIMARY KEY,
                owner_id UUID NOT NULL,
                name TEXT NOT NULL,
                file_key TEXT NOT NULL UNIQUE,
                thumb_key TEXT,
                mime_type TEXT NOT NULL,
                size_bytes BIGINT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        """))
        conn.execute(text("CREATE INDEX IF NOT EXISTS idx_viewer_assets_owner ON viewer_assets (owner_id, id)"))


def thumbnail_bytes(contents: bytes) -> bytes:
    try:
        with Image.open(io.BytesIO(contents)) as image:
            if image.width * image.height > MAX_PIXELS:
                raise ValueError("Image dimensions exceed the 50-megapixel limit")
            image = ImageOps.exif_transpose(image)
            image.thumbnail((THUMB_SIZE, THUMB_SIZE))
            output = io.BytesIO()
            image.convert("RGB").save(output, "WEBP", quality=78)
            return output.getvalue()
    except Image.DecompressionBombError as exc:
        raise ValueError("Image is too large") from exc


def signed_url(key: str) -> str:
    window = int(time.time() // CACHE_SECONDS)
    return _cached_signed_url(key, window)


@functools.lru_cache(maxsize=5000)
def _cached_signed_url(key: str, window: int) -> str:
    del window
    return storage().generate_presigned_url(
        "get_object", Params={"Bucket": bucket(), "Key": key}, ExpiresIn=CACHE_SECONDS * 2
    )


def asset_row(asset_id: int, owner_id: str):
    with get_engine().connect() as conn:
        row = conn.execute(text(
            "SELECT id, owner_id, name, file_key, thumb_key, mime_type, size_bytes, created_at "
            "FROM viewer_assets WHERE id = :id AND owner_id = :owner_id"
        ), {"id": asset_id, "owner_id": owner_id}).mappings().first()
    if not row:
        raise HTTPException(404, "Asset not found")
    return row


def public_asset(row) -> dict:
    return {
        "id": row["id"], "name": row["name"], "mime_type": row["mime_type"],
        "size_bytes": row["size_bytes"], "created_at": row["created_at"].isoformat(),
        "thumbnail_url": f"/api/assets/{row['id']}/thumbnail" if row["thumb_key"] else None,
        "content_url": f"/api/assets/{row['id']}/content",
        "paired_image_id": row.get("paired_image_id"),
        "paired_image_name": row.get("paired_image_name"),
        "paired_image_content_url": f"/api/assets/{row['paired_image_id']}/content" if row.get("paired_image_id") else None,
        "paired_image_thumbnail_url": f"/api/assets/{row['paired_image_id']}/thumbnail" if row.get("paired_image_id") else None,
    }


def attach_pairs(rows):
    """Attach same-owner image counterparts to GLBs using case-insensitive basenames."""
    by_basename = {}
    for row in rows:
        if row["mime_type"].startswith("image/"):
            basename = Path(row["name"]).stem.casefold()
            by_basename.setdefault((str(row["owner_id"]), basename), row["id"])
    return [
        {**dict(row), "paired_image_id": (by_basename.get((str(row["owner_id"]), Path(row["name"]).stem.casefold())) if row["mime_type"] == "model/gltf-binary" else None), "paired_image_name": (next((candidate["name"] for candidate in rows if candidate["id"] == by_basename.get((str(row["owner_id"]), Path(row["name"]).stem.casefold()))), None) if row["mime_type"] == "model/gltf-binary" else None)}
        for row in rows
    ]


def relax_cookie(value: str) -> str:
    """Make a Set-Cookie storable on plain-HTTP origins (LAN addresses).

    Browsers reject __Secure-*/__Host-* cookies over plain HTTP even with the
    Secure flag removed — the name prefix itself requires HTTPS — and they
    reject SameSite=None without Secure, and Partitioned without Secure (the
    CHIPS spec requires Partitioned cookies to be Secure). Rename to the bare
    name (which require_auth also accepts) and drop the HTTP-illegal flags.
    """
    name, eq, rest = value.partition("=")
    if eq and (name.startswith("__Secure-") or name.startswith("__Host-")):
        name = name.split("-", 1)[1]
    out = name + eq + rest
    out = re.sub(r";\s*SameSite=None", "; SameSite=Lax", out, flags=re.IGNORECASE)
    out = re.sub(r";\s*Partitioned", "", out, flags=re.IGNORECASE)
    return re.sub(r";\s*Secure", "", out, flags=re.IGNORECASE)


def create_app() -> FastAPI:
    app = FastAPI(title="Beast Wars Viewer")
    init_db()

    @app.api_route("/api/neon-auth/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"])
    async def neon_auth_proxy(request: Request, path: str):
        auth_base = env("NEON_AUTH_URL").rstrip("/")
        forwarded = {k: v for k, v in request.headers.items()
                     if k.lower() not in {"host", "content-length", "transfer-encoding", "connection"}}
        # Neon Auth trusts only registered origins (localhost is pre-allowed).
        # LAN visitors (http://192.168.x.x) get rejected with 403 INVALID_ORIGIN,
        # so re-present their sign-ins as coming from localhost — or from the
        # deployment's own public domain, when running published.
        origin = forwarded.get("origin", "")
        trusted = os.environ.get("WORKSHOP_CUSTOM_DOMAIN")
        if origin and trusted and trusted not in origin:
            forwarded["origin"] = f"https://{trusted}"
            forwarded["referer"] = f"https://{trusted}/"
        elif origin:
            host = urlparse(origin).hostname
            if host not in {"localhost", "127.0.0.1", "::1"}:
                forwarded["origin"] = origin.replace(host, "localhost", 1)
                if "referer" in forwarded:
                    forwarded["referer"] = forwarded["referer"].replace(host, "localhost", 1)
        is_http = request.url.scheme == "http" and request.headers.get("x-forwarded-proto", "http") == "http"
        if is_http and "cookie" in forwarded:
            # The browser stores the relaxed cookie name (see relax_cookie), but
            # Neon Auth only reads the __Secure- name — rename on the way out.
            pairs = [p.strip() for p in forwarded["cookie"].split(";") if p.strip()]
            if not any(p.startswith("__Secure-neon-auth.session_token=") for p in pairs):
                pairs = [
                    "__Secure-neon-auth.session_token=" + p[len("neon-auth.session_token="):]
                    if p.startswith("neon-auth.session_token=") else p
                    for p in pairs
                ]
            forwarded["cookie"] = "; ".join(pairs)
        async with httpx.AsyncClient() as client:
            upstream = await client.request(
                request.method, f"{auth_base}/{path}", headers=forwarded,
                content=await request.body(), params=list(request.query_params.multi_items()),
                follow_redirects=False, timeout=20,
            )
        response = Response(content=upstream.content, status_code=upstream.status_code)
        raw_headers = []
        for k, v in upstream.headers.multi_items():
            if k.lower() in {"transfer-encoding", "content-encoding", "content-length", "connection"}:
                continue
            if k.lower() == "set-cookie" and is_http:
                # Neon Auth's __Secure- session cookie can't be stored on a
                # plain-HTTP LAN page; relax its name and flags for HTTP.
                v = relax_cookie(v)
            raw_headers.append((k.lower().encode("latin-1"), v.encode("latin-1")))
        response.raw_headers = raw_headers
        return response

    def require_auth(request: Request) -> dict:
        cookie = request.cookies.get("__Secure-neon-auth.session_token", "") or request.cookies.get("neon-auth.session_token", "")
        if not cookie:
            raise HTTPException(401, "Sign in required")
        token = cookie.split(".", 1)[0]
        try:
            with get_engine().connect() as conn:
                row = conn.execute(text("""
                    SELECT u.id, u.email, u.name
                    FROM neon_auth.session s
                    JOIN neon_auth.user u ON s."userId" = u.id
                    WHERE s.token = :token AND s."expiresAt" > NOW()
                """), {"token": token}).mappings().first()
        except Exception as exc:
            raise HTTPException(503, "Could not validate the sign-in session") from exc
        if not row:
            raise HTTPException(401, "Sign in required")
        return dict(row)

    @app.get("/api/health")
    def health():
        return {"status": "ok"}

    @app.get("/api/assets")
    def list_assets(request: Request):
        user = require_auth(request)
        with get_engine().connect() as conn:
            rows = conn.execute(text(
                "SELECT id, owner_id, name, file_key, thumb_key, mime_type, size_bytes, created_at "
                "FROM viewer_assets WHERE owner_id = :owner_id ORDER BY id DESC"
            ), {"owner_id": user["id"]}).mappings().all()
        return [public_asset(row) for row in attach_pairs(rows)]

    @app.post("/api/assets")
    async def upload_asset(request: Request, file: UploadFile = File(...)):
        user = require_auth(request)
        name = Path(file.filename or "").name.strip()
        extension = Path(name).suffix.lower()
        mime = MIME_BY_EXT.get(extension)
        if not name or not mime:
            raise HTTPException(400, "Only .glb, .png, .jpg, .jpeg, and .webp files are supported")
        contents = await file.read(MAX_UPLOAD_BYTES + 1)
        await file.close()
        if not contents:
            raise HTTPException(400, "File is empty")
        if len(contents) > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "File exceeds 200 MB")

        thumb = None
        if mime.startswith("image/"):
            try:
                thumb = await asyncio.to_thread(thumbnail_bytes, contents)
            except ValueError as exc:
                raise HTTPException(413, str(exc)) from exc
            except (UnidentifiedImageError, OSError) as exc:
                raise HTTPException(400, "Image file is invalid") from exc
        key = f"assets/{uuid.uuid4().hex}"
        thumb_key = f"thumbnails/{uuid.uuid4().hex}.webp" if thumb else None

        def save():
            uploaded_keys = []
            try:
                with get_engine().begin() as conn:
                    asset_id = conn.execute(text(
                        "INSERT INTO viewer_assets (owner_id, name, file_key, thumb_key, mime_type, size_bytes) "
                        "VALUES (:owner_id, :name, :key, :thumb, :mime, :size) RETURNING id"
                    ), {"owner_id": user["id"], "name": name, "key": key, "thumb": thumb_key, "mime": mime,
                        "size": len(contents)}).scalar_one()
                    for object_key, body, content_type in [
                        (key, contents, mime),
                        *(([(thumb_key, thumb, "image/webp")] if thumb else [])),
                    ]:
                        uploaded_keys.append(object_key)
                        storage().put_object(
                            Bucket=bucket(), Key=object_key, Body=body,
                            ContentType=content_type, CacheControl="private, max-age=86400",
                            ContentDisposition="inline" if content_type in INLINE_TYPES else "attachment",
                        )
                return asset_id
            except Exception:
                for object_key in uploaded_keys:
                    try:
                        storage().delete_object(Bucket=bucket(), Key=object_key)
                    except Exception:
                        pass
                raise

        try:
            asset_id = await asyncio.to_thread(save)
        except Exception as exc:
            raise HTTPException(502, "Could not save the upload to cloud storage") from exc
        return public_asset(asset_row(asset_id, user["id"]))

    @app.get("/api/assets/{asset_id}/content")
    def get_content(asset_id: int, request: Request):
        user = require_auth(request)
        row = asset_row(asset_id, user["id"])
        left = CACHE_SECONDS - int(time.time()) % CACHE_SECONDS
        return RedirectResponse(signed_url(row["file_key"]), status_code=307, headers={
            "Cache-Control": f"private, max-age={left}", "X-Content-Type-Options": "nosniff",
        })

    @app.get("/api/assets/{asset_id}/thumbnail")
    def get_thumbnail(asset_id: int, request: Request):
        user = require_auth(request)
        row = asset_row(asset_id, user["id"])
        if not row["thumb_key"]:
            raise HTTPException(404, "Thumbnail not available")
        left = CACHE_SECONDS - int(time.time()) % CACHE_SECONDS
        return RedirectResponse(signed_url(row["thumb_key"]), status_code=307, headers={
            "Cache-Control": f"private, max-age={left}", "X-Content-Type-Options": "nosniff",
        })

    @app.delete("/api/assets/{asset_id}")
    def delete_asset(asset_id: int, request: Request):
        user = require_auth(request)
        with get_engine().begin() as conn:
            row = conn.execute(text(
                "DELETE FROM viewer_assets WHERE id = :id AND owner_id = :owner_id "
                "RETURNING id, file_key, thumb_key"
            ), {"id": asset_id, "owner_id": user["id"]}).mappings().first()
            if not row:
                raise HTTPException(404, "Asset not found")
            for key in (row["file_key"], row["thumb_key"]):
                if key:
                    storage().delete_object(Bucket=bucket(), Key=key)
        return {"ok": True}

    app.mount("/", StaticFiles(directory=FRONTEND, html=True), name="frontend")
    return app


app = create_app()
