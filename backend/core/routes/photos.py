"""Photos sent by clients such as a car camera.

Kept apart from the GPS endpoints: nothing here changes how points are sent or
stored. A photo only carries the time it was taken and is matched to the track
by that time, so any client can send pictures without knowing about points.

API:  POST /api/v1/photos/upload?api_key=<key>&timestamp=<unix seconds>[&source=<text>]
      body: the image (JPEG, PNG or WebP), raw or as multipart field "image"
Web:  /photos (gallery per day), /photos/<id>[?w=<width>] (the file or a thumbnail),
      /photos/near?ts=<iso> (for the map), /photos/timeline and /photos/track (for the scrubber)
"""
import os
import uuid
from datetime import datetime, timedelta, timezone
from io import BytesIO

from flask import abort, g, jsonify, redirect, render_template, request, send_file, url_for
from flask.views import MethodView
from flask_restx import Namespace, Resource
from PIL import Image, ImageOps, UnidentifiedImageError

from ..config import Config
from ..models import GPSData, Photo, db
from ..utils import api_key_required, local_day_range, login_required, photo_file_paths, viewer_zone
from .web import web_bp

FORMATS = {"JPEG": ("image/jpeg", "jpg"), "PNG": ("image/png", "png"), "WEBP": ("image/webp", "webp")}
NEAR_WINDOW = timedelta(seconds=60)
THUMB_WIDTHS = (480, 960)     # sizes the scrubber asks for
TIMELINE_PAGE_MAX = 1000      # photos per timeline request
TRACK_MAX_POINTS = 5000       # points per track request; longer ranges are thinned out
TRACK_MAX_ACCURACY_M = 50     # points less accurate than this are left out of the scrubber's map

api_photos_ns = Namespace("photos", description="Photos, matched to the track by time")


def _owner():
    """(column, id) of the series the request belongs to: the user's own data or a trace."""
    if "trace_id" in g.trace_query:
        return "trace_id", g.trace_query["trace_id"]
    return "user_id", g.trace_query["user_id"]


def _photo_query():
    column, owner_id = _owner()
    return Photo.query.filter(getattr(Photo, column) == owner_id)


def _path(photo: Photo) -> str:
    return os.path.join(Config.PHOTO_FOLDER, photo.filename)


def delete_photos(query) -> int:
    """Delete photos and their files; returns how many were deleted."""
    n = 0
    for photo in query.all():
        for path in photo_file_paths(photo.filename):
            try:
                os.remove(path)
            except FileNotFoundError:
                pass
        db.session.delete(photo)
        n += 1
    return n


def _ms(ts: datetime) -> int:
    """A stored naive UTC time as milliseconds since the epoch."""
    return int(ts.replace(tzinfo=timezone.utc).timestamp() * 1000)


def _from_ms(raw) -> datetime:
    """Milliseconds since the epoch as naive UTC; raises ValueError for bad input."""
    try:
        return datetime.fromtimestamp(int(raw) / 1000, tz=timezone.utc).replace(tzinfo=None)
    except (TypeError, ValueError, OverflowError, OSError) as e:
        raise ValueError(raw) from e


def _thumbnail(photo: Photo, width: int) -> str:
    """Path of a JPEG of the photo at most `width` wide, made on first use and kept next to the photo."""
    thumb = f"{_path(photo)}.w{width}.jpg"
    if not os.path.exists(thumb):
        with Image.open(_path(photo)) as img:
            img = ImageOps.exif_transpose(img)
            img.thumbnail((width, width * 4))
            tmp = f"{thumb}.{uuid.uuid4().hex[:6]}.tmp"
            img.convert("RGB").save(tmp, "JPEG", quality=78, optimize=True)
        os.replace(tmp, thumb)
    return thumb


def _parse_timestamp(raw):
    if raw in (None, ""):
        return datetime.now(timezone.utc).replace(tzinfo=None)
    try:
        return datetime.fromtimestamp(float(raw), tz=timezone.utc).replace(tzinfo=None)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


@api_photos_ns.route("/upload")
class PhotoUpload(Resource):
    @api_photos_ns.doc(params={
        "api_key": "API key",
        "timestamp": "When the photo was taken, seconds since epoch (default: now)",
        "source": "Optional label, e.g. 'car front'",
    })
    @api_photos_ns.response(201, "Stored")
    @api_photos_ns.response(400, "Not an image or bad timestamp")
    @api_photos_ns.response(413, "Too large")
    @api_key_required
    def post(self):
        """Store one photo (the image as request body, or multipart field 'image')."""
        if request.content_length and request.content_length > Config.PHOTO_MAX_BYTES + 64 * 1024:
            return {"error": "Photo too large"}, 413
        upload = request.files.get("image")
        data = upload.read(Config.PHOTO_MAX_BYTES + 1) if upload else request.get_data(cache=False)
        if not data:
            return {"error": "No image in the request"}, 400
        if len(data) > Config.PHOTO_MAX_BYTES:
            return {"error": "Photo too large"}, 413

        ts = _parse_timestamp(request.args.get("timestamp") or request.form.get("timestamp"))
        if ts is None:
            return {"error": "Invalid timestamp"}, 400

        try:
            with Image.open(BytesIO(data)) as img:
                fmt, (width, height) = img.format, img.size
                img.verify()
        except (UnidentifiedImageError, OSError, SyntaxError):
            return {"error": "Not a JPEG, PNG or WebP image"}, 400
        if fmt not in FORMATS:
            return {"error": "Not a JPEG, PNG or WebP image"}, 400
        content_type, ext = FORMATS[fmt]

        column, owner_id = _owner()
        rel = os.path.join(str(owner_id), ts.strftime("%Y-%m-%d"), f"{ts.strftime('%H%M%S')}_{uuid.uuid4().hex[:8]}.{ext}")
        path = os.path.join(Config.PHOTO_FOLDER, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)

        source = (request.args.get("source") or request.form.get("source") or "").strip()[:64] or None
        photo = Photo(timestamp=ts, filename=rel, content_type=content_type, size_bytes=len(data),
                      width=width, height=height, source=source, **{column: owner_id})
        db.session.add(photo)
        try:
            db.session.commit()
        except Exception:
            db.session.rollback()
            os.remove(path)
            raise
        return {"message": "Photo stored", "id": photo.id}, 201


class PhotosView(MethodView):
    """Photos of one day, newest first."""
    decorators = [login_required]

    def get(self):
        # the page sends the browser's time zone, so a day means the viewer's local day
        zone = viewer_zone(request.args.get("tz"))
        day = request.args.get("date") or datetime.now(zone).strftime("%Y-%m-%d")
        try:
            lo, hi = local_day_range(datetime.strptime(day, "%Y-%m-%d").date(), datetime.strptime(day, "%Y-%m-%d").date(), zone)
        except ValueError:
            abort(400)
        photos = _photo_query().filter(Photo.timestamp >= lo, Photo.timestamp < hi).order_by(Photo.timestamp.desc()).all()
        # local dates in Postgres: stored naive UTC -> timestamptz -> the viewer's zone
        local_date = db.func.date(db.func.timezone(getattr(zone, "key", "UTC"), db.func.timezone("UTC", Photo.timestamp)))
        days = (
            db.session.query(local_date)
            .filter(getattr(Photo, _owner()[0]) == _owner()[1])
            .distinct().order_by(local_date.desc()).limit(60).all()
        )
        return render_template(
            "photos.jinja", photos=photos, day=day,
            total_bytes=sum(p.size_bytes for p in photos),
            recent_days=[d[0].isoformat() for d in days if d[0]],
        )

    def post(self):
        action = request.form.get("action")
        day, tz = request.form.get("date", ""), request.form.get("tz", "")
        if action == "delete":
            delete_photos(_photo_query().filter(Photo.id == request.form.get("id", type=int)))
        elif action == "delete_day":
            try:
                d = datetime.strptime(day, "%Y-%m-%d").date()
            except ValueError:
                abort(400)
            lo, hi = local_day_range(d, d, viewer_zone(tz))
            delete_photos(_photo_query().filter(Photo.timestamp >= lo, Photo.timestamp < hi))
        db.session.commit()
        return redirect(url_for("web.photos", date=day, tz=tz))


class PhotoFileView(MethodView):
    decorators = [login_required]

    def get(self, photo_id):
        photo = _photo_query().filter(Photo.id == photo_id).first()
        if not photo or not os.path.exists(_path(photo)):
            abort(404)
        width = request.args.get("w", type=int)
        if width in THUMB_WIDTHS:
            # a thumbnail is only worth it for pictures larger than it
            if photo.width and photo.width <= width:
                return redirect(url_for("web.photo_file", photo_id=photo.id))
            resp = send_file(_thumbnail(photo, width), mimetype="image/jpeg", max_age=86400)
        else:
            resp = send_file(_path(photo), mimetype=photo.content_type, max_age=86400)
        resp.headers["Cache-Control"] = "private, max-age=86400"
        return resp


class PhotoNearView(MethodView):
    """The photo closest to a time (ISO 8601), within a minute; for the map popup."""
    decorators = [login_required]

    def get(self):
        # an unencoded "+00:00" arrives as " 00:00"
        raw = request.args.get("ts", "").strip().replace(" ", "+")
        try:
            ts = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError:
            return jsonify({"error": "bad ts"}), 400
        if ts.tzinfo:
            ts = ts.astimezone(timezone.utc).replace(tzinfo=None)
        q = _photo_query().filter(Photo.timestamp >= ts - NEAR_WINDOW, Photo.timestamp <= ts + NEAR_WINDOW)
        best = min(q.all(), key=lambda p: abs((p.timestamp - ts).total_seconds()), default=None)
        if not best:
            return jsonify({"photo": None})
        return jsonify({"photo": {
            "id": best.id,
            "url": url_for("web.photo_file", photo_id=best.id),
            "timestamp": best.timestamp.replace(tzinfo=timezone.utc).isoformat(),
            "offset_s": round((best.timestamp - ts).total_seconds(), 1),
        }})


class PhotoTimelineView(MethodView):
    """Photo times for the scrubber, a page at a time: up to `limit` photos at or after
    `after`, or at or before `before` (milliseconds since the epoch), oldest first.
    The client asks again from the last time it has; it drops the photo it already has."""
    decorators = [login_required]

    def get(self):
        limit = max(1, min(request.args.get("limit", 300, type=int), TIMELINE_PAGE_MAX))
        q = _photo_query().with_entities(Photo.id, Photo.timestamp, Photo.source)
        try:
            if "after" in request.args:
                q = q.filter(Photo.timestamp >= _from_ms(request.args["after"])).order_by(Photo.timestamp.asc(), Photo.id.asc())
                backwards = False
            elif "before" in request.args:
                # +1 ms: times are cut to whole milliseconds, so this keeps the photo the client asked from
                q = q.filter(Photo.timestamp < _from_ms(int(request.args["before"]) + 1)).order_by(Photo.timestamp.desc(), Photo.id.desc())
                backwards = True
            else:
                return jsonify({"error": "after or before is required"}), 400
        except ValueError:
            return jsonify({"error": "bad time"}), 400
        rows = q.limit(limit + 1).all()
        more = len(rows) > limit
        rows = rows[:limit]
        if backwards:
            rows.reverse()
        return jsonify({"photos": [[r.id, _ms(r.timestamp), r.source] for r in rows], "more": more})


class PhotoTrackView(MethodView):
    """The track between two times (milliseconds since the epoch) for the scrubber's map:
    [[ms, lat, lng], ...], thinned out evenly when there are more than TRACK_MAX_POINTS."""
    decorators = [login_required]

    def get(self):
        try:
            lo, hi = _from_ms(request.args.get("from")), _from_ms(request.args.get("to"))
        except ValueError:
            return jsonify({"error": "bad time"}), 400
        column, owner_id = _owner()
        where = (
            getattr(GPSData, column) == owner_id,
            GPSData.timestamp >= lo, GPSData.timestamp <= hi,
            db.or_(GPSData.horizontal_accuracy.is_(None), GPSData.horizontal_accuracy < TRACK_MAX_ACCURACY_M),
        )
        total = db.session.query(db.func.count(GPSData.id)).filter(*where).scalar() or 0
        step = max(1, -(-total // TRACK_MAX_POINTS))
        row_num = db.func.row_number().over(order_by=GPSData.timestamp).label("n")
        # not "t": that name is taken by SQLAlchemy rows (Row.t is the row as a tuple)
        sub = db.session.query(GPSData.timestamp.label("ts"), GPSData.latitude.label("lat"),
                               GPSData.longitude.label("lng"), row_num).filter(*where).subquery()
        rows = db.session.query(sub.c.ts, sub.c.lat, sub.c.lng).filter((sub.c.n - 1) % step == 0).order_by(sub.c.ts).all()
        return jsonify({"points": [[_ms(r.ts), round(r.lat, 6), round(r.lng, 6)] for r in rows], "thinned": step > 1})


web_bp.add_url_rule("/photos", view_func=PhotosView.as_view("photos"), methods=["GET", "POST"])
web_bp.add_url_rule("/photos/<int:photo_id>", view_func=PhotoFileView.as_view("photo_file"))
web_bp.add_url_rule("/photos/near", view_func=PhotoNearView.as_view("photo_near"))
web_bp.add_url_rule("/photos/timeline", view_func=PhotoTimelineView.as_view("photo_timeline"))
web_bp.add_url_rule("/photos/track", view_func=PhotoTrackView.as_view("photo_track"))
