"""Replay: move through a trace's time like a film, with the track, the speed and the photos.

Web:  /replay[?t=<ms>|point_id=<id>|photo_id=<id>] (the page)
      /replay/track?from=<ms>&to=<ms>[&max=<n>]  points with speed, thinned out to at most n
      /replay/neighbors?t=<ms>                    the nearest data and photos before and after a time
Times are milliseconds since the epoch; photo times come from /photos/timeline.
"""
from flask import jsonify, render_template, request
from flask.views import MethodView
from sqlalchemy import func, or_

from ..models import GPSData, Photo, db
from ..utils import login_required
from .photos import _from_ms, _ms, _owner
from .web import web_bp

MAX_ACCURACY_M = 50        # points less accurate than this are left out
TRACK_MAX_POINTS = 5000    # per track request; longer stretches are thinned out evenly


def _point_filters(*extra):
    column, owner_id = _owner()
    return (
        getattr(GPSData, column) == owner_id,
        or_(GPSData.horizontal_accuracy.is_(None), GPSData.horizontal_accuracy < MAX_ACCURACY_M),
        *extra,
    )


def _photo_filters(*extra):
    column, owner_id = _owner()
    return (getattr(Photo, column) == owner_id, *extra)


def _edge(model, filters, fn):
    value = db.session.query(fn(model.timestamp)).filter(*filters).scalar()
    return _ms(value) if value else None


class ReplayView(MethodView):
    decorators = [login_required]

    def get(self):
        first = [v for v in (_edge(GPSData, _point_filters(), func.min), _edge(Photo, _photo_filters(), func.min)) if v]
        last = [v for v in (_edge(GPSData, _point_filters(), func.max), _edge(Photo, _photo_filters(), func.max)) if v]
        has_photos = db.session.query(Photo.id).filter(*_photo_filters()).first() is not None

        # where to start: a time, a point (from the map) or a photo (from the Photos page), else the latest data
        start = None
        if request.args.get("t", "").isdigit():
            start = int(request.args["t"])
        elif request.args.get("point_id", type=int):
            # any point of the series, also one too inaccurate to be drawn here
            column, owner_id = _owner()
            row = db.session.query(GPSData.timestamp).filter(
                getattr(GPSData, column) == owner_id, GPSData.id == request.args.get("point_id", type=int)).first()
            start = _ms(row.timestamp) if row else None
        elif request.args.get("photo_id", type=int):
            row = db.session.query(Photo.timestamp).filter(*_photo_filters(Photo.id == request.args.get("photo_id", type=int))).first()
            start = _ms(row.timestamp) if row else None
        if start is None:
            start = max(last) if last else None

        config = {
            "start": start,
            "first": min(first) if first else None,
            "last": max(last) if last else None,
            "hasPhotos": has_photos,
        }
        return render_template("replay.jinja", config=config)


class ReplayTrackView(MethodView):
    """[[ms, lat, lng, speed m/s or null], ...] between two times, oldest first."""
    decorators = [login_required]

    def get(self):
        try:
            lo, hi = _from_ms(request.args.get("from")), _from_ms(request.args.get("to"))
        except ValueError:
            return jsonify({"error": "bad time"}), 400
        limit = max(10, min(request.args.get("max", TRACK_MAX_POINTS, type=int), TRACK_MAX_POINTS))
        filters = _point_filters(GPSData.timestamp >= lo, GPSData.timestamp <= hi)
        total = db.session.query(func.count(GPSData.id)).filter(*filters).scalar() or 0
        step = max(1, -(-total // limit))
        row_num = func.row_number().over(order_by=GPSData.timestamp).label("n")
        # not "t": that name is taken by SQLAlchemy rows (Row.t is the row as a tuple)
        sub = db.session.query(GPSData.timestamp.label("ts"), GPSData.latitude.label("lat"), GPSData.longitude.label("lng"),
                               GPSData.speed.label("speed"), row_num).filter(*filters).subquery()
        rows = db.session.query(sub.c.ts, sub.c.lat, sub.c.lng, sub.c.speed).filter((sub.c.n - 1) % step == 0).order_by(sub.c.ts).all()
        points = [[_ms(r.ts), round(r.lat, 6), round(r.lng, 6),
                   round(r.speed, 2) if r.speed is not None and r.speed >= 0 else None] for r in rows]
        return jsonify({"points": points, "thinned": step > 1})


class ReplayNeighborsView(MethodView):
    """The last data (point or photo) before and the first after a time, and the same for photos alone,
    so the page can skip stretches without data and knows how far away the nearest photo is."""
    decorators = [login_required]

    def get(self):
        try:
            ts = _from_ms(request.args.get("t"))
        except ValueError:
            return jsonify({"error": "bad time"}), 400
        prev_point = _edge(GPSData, _point_filters(GPSData.timestamp < ts), func.max)
        next_point = _edge(GPSData, _point_filters(GPSData.timestamp > ts), func.min)
        prev_photo = _edge(Photo, _photo_filters(Photo.timestamp < ts), func.max)
        next_photo = _edge(Photo, _photo_filters(Photo.timestamp > ts), func.min)
        before = [v for v in (prev_point, prev_photo) if v is not None]
        after = [v for v in (next_point, next_photo) if v is not None]
        return jsonify({
            "t": _ms(ts),
            "prev": max(before) if before else None,
            "next": min(after) if after else None,
            "prevPhoto": prev_photo,
            "nextPhoto": next_photo,
        })


web_bp.add_url_rule("/replay", view_func=ReplayView.as_view("replay"))
web_bp.add_url_rule("/replay/track", view_func=ReplayTrackView.as_view("replay_track"))
web_bp.add_url_rule("/replay/neighbors", view_func=ReplayNeighborsView.as_view("replay_neighbors"))
