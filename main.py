import asyncio
import functools
import hashlib
import io
import os
import re
import secrets
import time
import uuid
from pathlib import Path
from urllib.parse import quote, urlparse

try:  # Local runs load a .env file next to main.py; cloud runs get real env vars.
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).parent / ".env")
except ImportError:
    pass

import boto3
import httpx
import qrcode
from botocore.config import Config
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError

PREFIX = "DB44EBAD63"
MAX_UPLOAD_BYTES = 200 * 1024 * 1024
MAX_PIXELS = 50_000_000
THUMB_SIZE = 320
CACHE_SECONDS = 86400  # owner signed URLs rotate daily; browser caches bite for the whole day
INLINE_TYPES = {"model/gltf-binary", "image/png", "image/jpeg", "image/webp"}
MIME_BY_EXT = {".glb": "model/gltf-binary", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
FRONTEND = Path(__file__).parent / "frontend"
GUEST_COOKIE = "viewer_guest"
GUEST_SESSION_DAYS = 730  # retain the device identity after expiry so a renewal can be requested
GUEST_URL_WINDOW = 300  # guest signed URLs rotate every 5 minutes...
GUEST_URL_TTL = 600     # ...and stay valid for at most 10 minutes
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O/1/I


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
        conn.execute(text("ALTER TABLE viewer_assets ADD COLUMN IF NOT EXISTS content_sha256 TEXT"))
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS viewer_guest_codes (
                id BIGSERIAL PRIMARY KEY,
                owner_id UUID NOT NULL,
                code_hash TEXT NOT NULL UNIQUE,
                guest_name TEXT,
                expires_at TIMESTAMPTZ NOT NULL,
                access_days INTEGER NOT NULL DEFAULT 7,
                redeemed_at TIMESTAMPTZ,
                revoked_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        """))
        conn.execute(text("ALTER TABLE viewer_guest_codes ADD COLUMN IF NOT EXISTS access_days INTEGER NOT NULL DEFAULT 7"))
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS viewer_guest_sessions (
                token_hash TEXT PRIMARY KEY,
                invite_id BIGINT NOT NULL REFERENCES viewer_guest_codes(id) ON DELETE CASCADE,
                expires_at TIMESTAMPTZ NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        """))
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS viewer_guest_renewals (
                id BIGSERIAL PRIMARY KEY,
                invite_id BIGINT NOT NULL REFERENCES viewer_guest_codes(id) ON DELETE CASCADE,
                guest_name TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
                requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                resolved_at TIMESTAMPTZ
            )
        """))
        conn.execute(text("CREATE INDEX IF NOT EXISTS idx_viewer_guest_codes_owner ON viewer_guest_codes (owner_id, id DESC)"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS idx_viewer_guest_renewals_invite ON viewer_guest_renewals (invite_id, id DESC)"))
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS idx_viewer_guest_renewals_one_pending ON viewer_guest_renewals (invite_id) WHERE status = 'pending'"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS idx_viewer_guest_sessions_invite ON viewer_guest_sessions (invite_id)"))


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


def token_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def signed_url(key: str) -> str:
    window = int(time.time() // CACHE_SECONDS)
    return _cached_signed_url(key, window)


@functools.lru_cache(maxsize=5000)
def _cached_signed_url(key: str, window: int) -> str:
    del window
    return storage().generate_presigned_url(
        "get_object", Params={"Bucket": bucket(), "Key": key}, ExpiresIn=CACHE_SECONDS * 2
    )


def guest_signed_url(key: str) -> str:
    window = int(time.time() // GUEST_URL_WINDOW)
    return _cached_guest_signed_url(key, window)


@functools.lru_cache(maxsize=2000)
def _cached_guest_signed_url(key: str, window: int) -> str:
    del window
    return storage().generate_presigned_url(
        "get_object", Params={"Bucket": bucket(), "Key": key}, ExpiresIn=GUEST_URL_TTL
    )


def asset_redirect(key: str, guest: bool) -> RedirectResponse:
    if guest:
        left = GUEST_URL_WINDOW - int(time.time()) % GUEST_URL_WINDOW
        url = guest_signed_url(key)
    else:
        left = CACHE_SECONDS - int(time.time()) % CACHE_SECONDS
        url = signed_url(key)
    return RedirectResponse(url, status_code=307, headers={
        "Cache-Control": f"private, max-age={left}", "X-Content-Type-Options": "nosniff",
    })
def download_redirect(key: str, filename: str) -> RedirectResponse:
    """Owner-only download URL with a signed attachment filename."""
    url = storage().generate_presigned_url(
        "get_object",
        Params={
            "Bucket": bucket(), "Key": key,
            "ResponseContentDisposition": f"attachment; filename*=UTF-8''{quote(filename)}",
            "ResponseContentType": "application/octet-stream",
        },
        ExpiresIn=300,
    )
    return RedirectResponse(url, status_code=307, headers={
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    })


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
    stats_card_id = row.get("stats_card_id")
    return {
        "id": row["id"], "name": row["name"], "mime_type": row["mime_type"],
        "size_bytes": row["size_bytes"], "created_at": row["created_at"].isoformat(),
        "thumbnail_url": f"/api/assets/{row['id']}/thumbnail" if row["thumb_key"] else None,
        "content_url": f"/api/assets/{row['id']}/content",
        "paired_image_id": row.get("paired_image_id"),
        "paired_image_name": row.get("paired_image_name"),
        "paired_image_content_url": f"/api/assets/{row['paired_image_id']}/content" if row.get("paired_image_id") else None,
        "paired_image_thumbnail_url": f"/api/assets/{row['paired_image_id']}/thumbnail" if row.get("paired_image_id") else None,
        "stats_card_id": stats_card_id,
        "stats_card_name": row.get("stats_card_name"),
        "stats_card_content_url": f"/api/assets/{stats_card_id}/content" if stats_card_id else None,
        "stats_card_thumbnail_url": f"/api/assets/{stats_card_id}/thumbnail" if stats_card_id else None,
        "is_stats_card": bool(row.get("is_stats_card")),
        "base_art_id": row.get("base_art_id"),
    }


# A stats card back is named "<base> Stats" (also accepted: "Stat Card",
# "Stats Card", "Card Back", "Stat"/"Back") with a space/hyphen/underscore
# before the suffix, so a beast genuinely named "Redback" is never split.
# Inner word separators accept all three too ('orca-stat-card' works).
_STATS_SUFFIX_RE = re.compile(
    r"[\s\-_]+(?:stat[\s\-_]*card|stats[\s\-_]*card|card[\s\-_]*back|stats|stat|back)$")


def stats_key(stem: str):
    """Return the casefolded base stem if `stem` names a stats-card back.

    'Killer Whale Stats' -> 'killer whale'; 'Killer Whale' -> None;
    'Redback' -> None (no separator before the suffix).
    """
    folded = (stem or "").casefold().strip()
    match = _STATS_SUFFIX_RE.search(folded)
    if not match:
        return None
    base = folded[:match.start()].strip(" -_")
    return base or None


def attach_pairs(rows):
    """Attach same-owner counterparts by case-insensitive basenames.

    - GLB rows get `paired_image_id`: an image whose stem equals the GLB stem.
    - Image rows get `stats_card_id`: an image whose stem is this stem plus a
      stats-card suffix ('Killer Whale Stats.png' pairs 'Killer Whale.png').
    - Stats rows also get `is_stats_card` and `base_art_id` (the art image,
      when it exists) so clients can build a card gallery and hide duplicate
      filmstrip tiles without re-parsing filenames.
    Pairing is derived here, never stored.
    """
    images_by_stem = {}
    stats_by_base = {}
    for row in rows:
        if row["mime_type"].startswith("image/"):
            stem = Path(row["name"]).stem.casefold()
            images_by_stem.setdefault((str(row["owner_id"]), stem), row["id"])
            base = stats_key(Path(row["name"]).stem)
            if base:
                stats_by_base.setdefault((str(row["owner_id"]), base), row["id"])

    enriched = []
    for row in rows:
        item = dict(row)
        owner = str(row["owner_id"])
        stem = Path(row["name"]).stem.casefold()
        stats_base = stats_key(Path(row["name"]).stem) if row["mime_type"].startswith("image/") else None
        if row["mime_type"] == "model/gltf-binary":
            paired_id = images_by_stem.get((owner, stem))
            item["paired_image_id"] = paired_id
            item["paired_image_name"] = next(
                (c["name"] for c in rows if c["id"] == paired_id), None)
            item["stats_card_id"] = stats_by_base.get((owner, stem))
            item["is_stats_card"] = False
            item["base_art_id"] = None
        else:
            item["paired_image_id"] = None
            item["paired_image_name"] = None
            item["stats_card_id"] = stats_by_base.get((owner, stem))
            item["is_stats_card"] = stats_base is not None
            item["base_art_id"] = images_by_stem.get((owner, stats_base)) if stats_base else None
        stats_id = item["stats_card_id"]
        item["stats_card_name"] = next(
            (c["name"] for c in rows if c["id"] == stats_id), None) if stats_id else None
        enriched.append(item)
    return enriched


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


class GuestRedeem(BaseModel):
    code: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=60)


class GuestRenewal(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    note: str = Field(default="", max_length=500)


class GuestRenewalByCode(BaseModel):
    code: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=60)
    note: str = Field(default="", max_length=500)


class GuestIssue(BaseModel):
    days: int = Field(default=7, ge=1, le=365)


class RenewalDecision(BaseModel):
    days: int = Field(default=7, ge=1, le=365)


def new_guest_code() -> str:
    raw = "".join(secrets.choice(CODE_ALPHABET) for _ in range(12))
    return f"{raw[:4]}-{raw[4:8]}-{raw[8:]}"


def normalize_code(value: str) -> str:
    return re.sub(r"[\s-]", "", value).upper()


def is_https(request: Request) -> bool:
    forwarded = request.headers.get("x-forwarded-proto", "").split(",")[0].strip()
    return request.url.scheme == "https" or forwarded == "https"


def public_base_url(request: Request) -> str:
    """Public origin for QR codes. Never derived from Host or request.base_url."""
    domain = os.environ.get("WORKSHOP_CUSTOM_DOMAIN", "").strip()
    if domain:
        return f"https://{domain}"
    for header in ("origin", "referer"):
        try:
            parsed = urlparse(request.headers.get(header, ""))
            if parsed.scheme not in {"http", "https"} or not parsed.hostname:
                continue
            host = f"[{parsed.hostname}]" if ":" in parsed.hostname else parsed.hostname
            port = f":{parsed.port}" if parsed.port else ""
            return f"{parsed.scheme}://{host}{port}"
        except ValueError:
            continue
    raise HTTPException(400, "Open the guest manager from the app to create a QR code")


def find_owner(request: Request) -> dict | None:
    cookie = request.cookies.get("__Secure-neon-auth.session_token", "") or request.cookies.get("neon-auth.session_token", "")
    if not cookie:
        return None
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
    return dict(row) if row else None


def find_guest(request: Request) -> dict | None:
    """Guest session lookup. Expired passes still resolve (for renewal); revoked ones do not."""
    token = request.cookies.get(GUEST_COOKIE, "")
    if not token:
        return None
    try:
        with get_engine().connect() as conn:
            row = conn.execute(text("""
                SELECT c.id AS invite_id, c.owner_id, c.guest_name, c.expires_at,
                       (c.expires_at > NOW()) AS active,
                       EXISTS (SELECT 1 FROM viewer_guest_renewals r WHERE r.invite_id = c.id AND r.status = 'pending') AS renewal_pending
                FROM viewer_guest_sessions s
                JOIN viewer_guest_codes c ON c.id = s.invite_id
                WHERE s.token_hash = :token_hash AND s.expires_at > NOW()
                  AND c.revoked_at IS NULL AND c.redeemed_at IS NOT NULL
            """), {"token_hash": token_hash(token)}).mappings().first()
    except Exception as exc:
        raise HTTPException(503, "Could not validate the guest session") from exc
    return dict(row) if row else None


def resolve_viewer(request: Request) -> tuple[str, bool]:
    """Return (owner_id whose assets may be read, is_guest). Owner auth takes precedence."""
    owner = find_owner(request)
    if owner:
        return str(owner["id"]), False
    guest = find_guest(request)
    if guest:
        if not guest["active"]:
            raise HTTPException(403, "Guest access has expired")
        return str(guest["owner_id"]), True
    raise HTTPException(401, "Sign in required")


def require_owner(request: Request) -> dict:
    owner = find_owner(request)
    if owner:
        return owner
    if find_guest(request):
        raise HTTPException(403, "Guests have view-only access")
    raise HTTPException(401, "Sign in required")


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
        user = find_owner(request)
        if not user:
            raise HTTPException(401, "Sign in required")
        return user

    @app.get("/api/health")
    def health():
        return {"status": "ok"}

    @app.get("/api/assets")
    def list_assets(request: Request):
        owner_id, _ = resolve_viewer(request)
        with get_engine().connect() as conn:
            rows = conn.execute(text(
                "SELECT id, owner_id, name, file_key, thumb_key, mime_type, size_bytes, created_at "
                "FROM viewer_assets WHERE owner_id = :owner_id ORDER BY LOWER(name), id"
            ), {"owner_id": owner_id}).mappings().all()
        return [public_asset(row) for row in attach_pairs(rows)]

    @app.post("/api/assets")
    async def upload_asset(request: Request, file: UploadFile = File(...)):
        user = require_owner(request)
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
        owner_id, is_guest = resolve_viewer(request)
        row = asset_row(asset_id, owner_id)
        return asset_redirect(row["file_key"], is_guest)

    @app.get("/api/assets/{asset_id}/thumbnail")
    def get_thumbnail(asset_id: int, request: Request):
        owner_id, is_guest = resolve_viewer(request)
        row = asset_row(asset_id, owner_id)
        if not row["thumb_key"]:
            raise HTTPException(404, "Thumbnail not available")
        return asset_redirect(row["thumb_key"], is_guest)

    @app.get("/api/assets/{asset_id}/download")
    def download_asset(asset_id: int, request: Request):
        user = require_owner(request)
        row = asset_row(asset_id, user["id"])
        return download_redirect(row["file_key"], row["name"])

    @app.delete("/api/assets/{asset_id}")
    def delete_asset(asset_id: int, request: Request):
        user = require_owner(request)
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

    def guest_me_payload(guest: dict) -> dict:
        return {
            "name": guest["guest_name"],
            "expires_at": guest["expires_at"].isoformat(),
            "expired": not guest["active"],
            "renewal_pending": bool(guest.get("renewal_pending")),
        }

    @app.post("/api/guest/redeem")
    def guest_redeem(body: GuestRedeem, request: Request, response: Response):
        name = body.name.strip()
        if not name:
            raise HTTPException(400, "Enter your name")
        token = secrets.token_urlsafe(32)
        with get_engine().begin() as conn:
            invite = conn.execute(text(
                "UPDATE viewer_guest_codes SET redeemed_at = NOW(), guest_name = :name, "
                "expires_at = NOW() + access_days * INTERVAL '1 day' "
                "WHERE code_hash = :code_hash AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() "
                "RETURNING id, expires_at"
            ), {"name": name, "code_hash": token_hash(normalize_code(body.code))}).mappings().first()
            if not invite:
                raise HTTPException(400, "That code is invalid, already used, expired, or revoked")
            conn.execute(text(
                "INSERT INTO viewer_guest_sessions (token_hash, invite_id, expires_at) "
                "VALUES (:token_hash, :invite_id, NOW() + CAST(:days AS INTEGER) * INTERVAL '1 day')"
            ), {"token_hash": token_hash(token), "invite_id": invite["id"], "days": GUEST_SESSION_DAYS})
        response.set_cookie(GUEST_COOKIE, token, max_age=GUEST_SESSION_DAYS * 86400, path="/",
                            httponly=True, samesite="lax", secure=is_https(request))
        return {"name": name, "expires_at": invite["expires_at"].isoformat(), "expired": False}

    @app.get("/api/guest/me")
    def guest_me(request: Request):
        guest = find_guest(request)
        if not guest:
            raise HTTPException(401, "Sign in required")
        return guest_me_payload(guest)

    @app.post("/api/guest/renewal")
    def guest_renewal(body: GuestRenewal, request: Request):
        token = request.cookies.get(GUEST_COOKIE, "")
        if not token:
            raise HTTPException(401, "Sign in required")
        name = body.name.strip()
        if not name:
            raise HTTPException(400, "Enter your name")
        guest = find_guest(request)
        if not guest:
            raise HTTPException(401, "Sign in required")
        if guest["active"]:
            raise HTTPException(400, "Renewal can be requested after access expires")
        try:
            with get_engine().begin() as conn:
                inserted = conn.execute(text(
                    "INSERT INTO viewer_guest_renewals (invite_id, guest_name, note) "
                    "SELECT c.id, :name, :note FROM viewer_guest_sessions s "
                    "JOIN viewer_guest_codes c ON c.id = s.invite_id "
                    "WHERE s.token_hash = :token_hash AND s.expires_at > NOW() "
                    "AND c.revoked_at IS NULL AND c.redeemed_at IS NOT NULL AND c.expires_at <= NOW() "
                    "RETURNING id"
                ), {"name": name, "note": body.note.strip(), "token_hash": token_hash(token)}).first()
        except IntegrityError as exc:
            raise HTTPException(409, "A renewal request is already waiting for the owner") from exc
        if not inserted:
            raise HTTPException(401, "Sign in required")
        return {"ok": True, "status": "pending"}

    @app.post("/api/guest/renewal-by-code")
    def guest_renewal_by_code(body: GuestRenewalByCode):
        # Works from any device: the code is the credential. Every failure returns the same
        # message so the endpoint cannot be used to tell valid codes from invalid ones.
        name = body.name.strip()
        if not name:
            raise HTTPException(400, "Enter your name")
        try:
            with get_engine().begin() as conn:
                inserted = conn.execute(text(
                    "INSERT INTO viewer_guest_renewals (invite_id, guest_name, note) "
                    "SELECT c.id, :name, :note FROM viewer_guest_codes c "
                    "WHERE c.code_hash = :code_hash AND c.redeemed_at IS NOT NULL "
                    "AND c.revoked_at IS NULL AND c.expires_at <= NOW() "
                    "RETURNING id"
                ), {"name": name, "note": body.note.strip(),
                    "code_hash": token_hash(normalize_code(body.code))}).first()
        except IntegrityError as exc:
            raise HTTPException(409, "A renewal request is already waiting for the owner") from exc
        if not inserted:
            raise HTTPException(400, "That code cannot request a renewal")
        return {"ok": True, "status": "pending"}

    @app.post("/api/guest/sign-out")
    def guest_sign_out(request: Request, response: Response):
        token = request.cookies.get(GUEST_COOKIE, "")
        if token:
            with get_engine().begin() as conn:
                conn.execute(text("DELETE FROM viewer_guest_sessions WHERE token_hash = :token_hash"),
                             {"token_hash": token_hash(token)})
        response.delete_cookie(GUEST_COOKIE, path="/", httponly=True, samesite="lax", secure=is_https(request))
        return {"ok": True}

    @app.get("/api/owner/guests")
    def list_guests(request: Request):
        owner = require_auth(request)
        with get_engine().connect() as conn:
            rows = conn.execute(text(
                "SELECT c.id, c.guest_name, c.expires_at, c.redeemed_at, c.revoked_at, c.created_at, "
                "r.id AS renewal_id, r.guest_name AS renewal_guest_name, r.note AS renewal_note, r.requested_at AS renewal_requested_at "
                "FROM viewer_guest_codes c "
                "LEFT JOIN viewer_guest_renewals r ON r.invite_id = c.id AND r.status = 'pending' "
                "WHERE c.owner_id = :owner_id ORDER BY c.id DESC LIMIT 200"
            ), {"owner_id": owner["id"]}).mappings().all()
        return [{
            "id": row["id"], "guest_name": row["guest_name"],
            "expires_at": row["expires_at"].isoformat(),
            "redeemed_at": row["redeemed_at"].isoformat() if row["redeemed_at"] else None,
            "revoked_at": row["revoked_at"].isoformat() if row["revoked_at"] else None,
            "created_at": row["created_at"].isoformat(),
            "renewal_id": row["renewal_id"], "renewal_guest_name": row["renewal_guest_name"],
            "renewal_note": row["renewal_note"],
            "renewal_requested_at": row["renewal_requested_at"].isoformat() if row["renewal_requested_at"] else None,
        } for row in rows]

    @app.post("/api/owner/guests")
    def create_guest(body: GuestIssue, request: Request):
        owner = require_auth(request)
        code = new_guest_code()
        with get_engine().begin() as conn:
            invite = conn.execute(text(
                "INSERT INTO viewer_guest_codes (owner_id, code_hash, expires_at, access_days) "
                "VALUES (:owner_id, :code_hash, NOW() + CAST(:days AS INTEGER) * INTERVAL '1 day', :days) "
                "RETURNING id, expires_at"
            ), {"owner_id": owner["id"], "code_hash": token_hash(normalize_code(code)), "days": body.days}).mappings().one()
        # The plain code is returned exactly once; only its hash is stored.
        return {"id": invite["id"], "code": code, "days": body.days, "expires_at": invite["expires_at"].isoformat()}

    @app.post("/api/owner/guests/{invite_id}/revoke")
    def revoke_guest(invite_id: int, request: Request):
        owner = require_auth(request)
        with get_engine().begin() as conn:
            invite = conn.execute(text(
                "UPDATE viewer_guest_codes SET revoked_at = COALESCE(revoked_at, NOW()) "
                "WHERE id = :id AND owner_id = :owner_id RETURNING id"
            ), {"id": invite_id, "owner_id": owner["id"]}).first()
            if not invite:
                raise HTTPException(404, "Guest not found")
            conn.execute(text("DELETE FROM viewer_guest_sessions WHERE invite_id = :id"), {"id": invite_id})
            conn.execute(text(
                "UPDATE viewer_guest_renewals SET status = 'denied', resolved_at = NOW() "
                "WHERE invite_id = :id AND status = 'pending'"
            ), {"id": invite_id})
        return {"ok": True}

    @app.get("/api/owner/guests/{invite_id}/qr")
    def guest_qr(invite_id: int, request: Request):
        owner = require_auth(request)
        with get_engine().connect() as conn:
            found = conn.execute(text(
                "SELECT 1 FROM viewer_guest_codes WHERE id = :id AND owner_id = :owner_id"
            ), {"id": invite_id, "owner_id": owner["id"]}).first()
        if not found:
            raise HTTPException(404, "Guest not found")
        # Encodes the public app origin only; the invite code never appears in the QR.
        image = qrcode.make(f"{public_base_url(request)}/")
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        return Response(content=buffer.getvalue(), media_type="image/png",
                        headers={"Cache-Control": "private, no-store"})

    def resolve_renewal(renewal_id: int, owner_id: str, approve: bool, days: int = 0) -> dict:
        with get_engine().begin() as conn:
            row = conn.execute(text(
                "SELECT r.id, r.invite_id, r.status, c.revoked_at "
                "FROM viewer_guest_renewals r JOIN viewer_guest_codes c ON c.id = r.invite_id "
                "WHERE r.id = :id AND c.owner_id = :owner_id FOR UPDATE OF r, c"
            ), {"id": renewal_id, "owner_id": owner_id}).mappings().first()
            if not row:
                raise HTTPException(404, "Renewal not found")
            if row["status"] != "pending":
                raise HTTPException(409, "Renewal was already resolved")
            if approve and row["revoked_at"]:
                raise HTTPException(409, "Guest access was revoked")
            if approve:
                conn.execute(text(
                    "UPDATE viewer_guest_codes SET expires_at = NOW() + CAST(:days AS INTEGER) * INTERVAL '1 day' "
                    "WHERE id = :invite_id"
                ), {"days": days, "invite_id": row["invite_id"]})
            conn.execute(text(
                "UPDATE viewer_guest_renewals SET status = :status, resolved_at = NOW() WHERE id = :id"
            ), {"status": "approved" if approve else "denied", "id": renewal_id})
        return {"ok": True, "status": "approved" if approve else "denied"}

    @app.post("/api/owner/renewals/{renewal_id}/approve")
    def approve_renewal(renewal_id: int, body: RenewalDecision, request: Request):
        owner = require_auth(request)
        return resolve_renewal(renewal_id, owner["id"], approve=True, days=body.days)

    @app.post("/api/owner/renewals/{renewal_id}/deny")
    def deny_renewal(renewal_id: int, request: Request):
        owner = require_auth(request)
        return resolve_renewal(renewal_id, owner["id"], approve=False)

    app.mount("/", StaticFiles(directory=FRONTEND, html=True), name="frontend")
    return app


app = create_app()
