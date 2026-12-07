"""Sync a local folder of .glb / .png / .jpg / .webp files into your Beast Wars library.

Run on your PC (the published app cannot read local folders):

    uv run python sync_beasts.py "C:\\path\\to\\folder" --email you@example.com
    uv run python sync_beasts.py "C:\\path\\to\\folder" --email you@example.com --dry-run

Rules:
- New filename            -> uploaded.
- Same name, same bytes   -> skipped (compared by SHA-256).
- Same name, bytes differ -> re-uploaded in place; the asset keeps its id and name.
- Files missing locally   -> never removed from the library.
- Pairing (.glb <-> .png) is automatic in the app by filename stem; nothing extra is stored.
"""

import argparse
import hashlib
import sys
import uuid
from pathlib import Path

from sqlalchemy import text

import main  # importing main loads .env and runs init_db(); reuses the app's storage helpers


def owner_id_for(email: str) -> str:
    with main.get_engine().connect() as conn:
        row = conn.execute(
            text("SELECT id FROM neon_auth.user WHERE lower(email) = lower(:e)"), {"e": email}
        ).first()
    if not row:
        raise SystemExit(f"No account for {email}. Sign in to the app once with that email first.")
    return str(row.id)


def existing_by_name(owner_id: str) -> dict:
    # Ascending id, so the newest row with a given name wins.
    with main.get_engine().connect() as conn:
        rows = conn.execute(text(
            "SELECT id, name, file_key, thumb_key, content_sha256 FROM viewer_assets "
            "WHERE owner_id = :o ORDER BY id"
        ), {"o": owner_id}).mappings().all()
    return {r["name"]: r for r in rows}


def put(key: str, body: bytes, content_type: str) -> None:
    main.storage().put_object(
        Bucket=main.bucket(), Key=key, Body=body, ContentType=content_type,
        CacheControl="private, max-age=86400",
        ContentDisposition="inline" if content_type in main.INLINE_TYPES else "attachment",
    )


def delete_keys(keys: list) -> None:
    for key in keys:
        if not key:
            continue
        try:
            main.storage().delete_object(Bucket=main.bucket(), Key=key)
        except Exception as exc:  # old objects are only garbage; never fail the sync over them
            print(f"  warning: could not delete old object {key}: {exc}")


def sync(folder: Path, owner_id: str, dry_run: bool = False) -> dict:
    stats = {"added": 0, "updated": 0, "unchanged": 0, "skipped": 0}
    existing = existing_by_name(owner_id)
    files = sorted(
        p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in main.MIME_BY_EXT
    )
    for path in files:
        data = path.read_bytes()
        if not data or len(data) > main.MAX_UPLOAD_BYTES:
            print(f"skip   {path.name} (empty or over 200 MB)")
            stats["skipped"] += 1
            continue
        digest = hashlib.sha256(data).hexdigest()
        mime = main.MIME_BY_EXT[path.suffix.lower()]
        row = existing.get(path.name)
        if row and row["content_sha256"] == digest:
            stats["unchanged"] += 1
            continue
        action = "update" if row else "add"
        if dry_run:
            print(f"{action:<6} {path.name} (dry run)")
            stats["updated" if row else "added"] += 1
            continue

        thumb = None
        if mime.startswith("image/"):
            try:
                thumb = main.thumbnail_bytes(data)
            except Exception as exc:
                print(f"skip   {path.name}: not a readable image ({exc})")
                stats["skipped"] += 1
                continue

        key = f"assets/{uuid.uuid4().hex}"
        thumb_key = f"thumbnails/{uuid.uuid4().hex}.webp" if thumb else None
        uploaded = []
        try:
            put(key, data, mime)
            uploaded.append(key)
            if thumb:
                put(thumb_key, thumb, "image/webp")
                uploaded.append(thumb_key)
            with main.get_engine().begin() as conn:
                if row:
                    conn.execute(text(
                        "UPDATE viewer_assets SET file_key = :k, thumb_key = :t, mime_type = :m, "
                        "size_bytes = :s, content_sha256 = :h WHERE id = :id"
                    ), {"k": key, "t": thumb_key, "m": mime, "s": len(data), "h": digest, "id": row["id"]})
                else:
                    conn.execute(text(
                        "INSERT INTO viewer_assets (owner_id, name, file_key, thumb_key, mime_type, "
                        "size_bytes, content_sha256) VALUES (:o, :n, :k, :t, :m, :s, :h)"
                    ), {"o": owner_id, "n": path.name, "k": key, "t": thumb_key, "m": mime,
                        "s": len(data), "h": digest})
        except Exception as exc:
            delete_keys(uploaded)  # the DB rolled back, so these objects are orphaned
            print(f"error  {path.name}: {exc}")
            stats["skipped"] += 1
            continue

        if row:
            delete_keys([row["file_key"], row["thumb_key"]])  # replaced; the row now points at the new keys
            stats["updated"] += 1
            print(f"update {path.name}")
        else:
            stats["added"] += 1
            print(f"add    {path.name}")
    return stats


def main_cli() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--email", required=True, help="the owner account you sign in with")
    parser.add_argument("--dry-run", action="store_true", help="show what would change, change nothing")
    args = parser.parse_args()
    if not args.folder.is_dir():
        raise SystemExit(f"Not a folder: {args.folder}")
    stats = sync(args.folder, owner_id_for(args.email), dry_run=args.dry_run)
    print(
        f"\nDone{' (dry run)' if args.dry_run else ''}: "
        f"{stats['added']} added, {stats['updated']} updated, "
        f"{stats['unchanged']} unchanged, {stats['skipped']} skipped."
    )


if __name__ == "__main__":
    sys.exit(main_cli())
