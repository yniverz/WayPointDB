from dataclasses import dataclass, field
from datetime import datetime, timezone
import uuid
from werkzeug.security import generate_password_hash, check_password_hash
from .extensions import db
from sqlalchemy.dialects.postgresql import UUID, JSON
from sqlalchemy.ext.mutable import MutableList

class User(db.Model):
    """Simple User model with is_admin boolean and a single API key."""
    __tablename__ = "user"

    id = db.Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    email = db.Column(db.String(255), unique=True, nullable=False)
    password = db.Column(db.String(255), nullable=False)
    is_admin = db.Column(db.Boolean, default=False)
    api_keys = db.Column(MutableList.as_mutable(JSON), default=list[tuple[str, str]])

    def set_password(self, raw_password):
        self.password = generate_password_hash(raw_password)

    def check_password(self, raw_password):
        return check_password_hash(self.password, raw_password)
    
    def get_user_from_api_key(api_key):
        for user in User.query.all():
            for key, trace_id in user.api_keys:
                if key == api_key:
                    return user
    
    def get_trace_from_api_key(api_key):
        for user in User.query.all():
            for key, trace_id in user.api_keys:
                if key == api_key:
                    return AdditionalTrace.query.get(trace_id)
    

class AdditionalTrace(db.Model):
    """Stores additional traces for a user."""
    __tablename__ = "additional_trace"

    id = db.Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    owner_id = db.Column(UUID(as_uuid=True), db.ForeignKey("user.id"), nullable=False)
    name = db.Column(db.String(255), nullable=False)
    description = db.Column(db.Text, nullable=True)
    share_with_list = db.Column(MutableList.as_mutable(JSON), default=list[str])
    

class Import(db.Model):
    """Stores information about a GPS data import."""
    __tablename__ = "import"

    id = db.Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id = db.Column(UUID(as_uuid=True), db.ForeignKey("user.id"), nullable=True)
    trace_id = db.Column(UUID(as_uuid=True), db.ForeignKey("additional_trace.id"), nullable=True)
    filename = db.Column(db.String(255), nullable=False)
    original_filename = db.Column(db.String(255), nullable=True)
    created_at = db.Column(db.DateTime, nullable=False, default=lambda: datetime.now(timezone.utc))
    total_entries = db.Column(db.Integer, default=0)
    done_importing = db.Column(db.Boolean, default=False)

    __table_args__ = (
        db.CheckConstraint("user_id IS NOT NULL OR trace_id IS NOT NULL"),
    )


class GPSData(db.Model):
    """Stores GPS data tied to a user."""
    __tablename__ = "gps_data"

    id = db.Column(db.Integer, primary_key=True, autoincrement=True)
    user_id = db.Column(UUID(as_uuid=True), db.ForeignKey("user.id"), nullable=True)
    trace_id = db.Column(UUID(as_uuid=True), db.ForeignKey("additional_trace.id"), nullable=True)
    import_id = db.Column(UUID(as_uuid=True), db.ForeignKey("import.id"), nullable=True)

    timestamp = db.Column(db.DateTime, nullable=False, default=lambda: datetime.now(timezone.utc))
    latitude = db.Column(db.Float, nullable=False)
    longitude = db.Column(db.Float, nullable=False)
    horizontal_accuracy = db.Column(db.Float)
    altitude = db.Column(db.Float)
    vertical_accuracy = db.Column(db.Float)
    heading = db.Column(db.Float)
    heading_accuracy = db.Column(db.Float)
    speed = db.Column(db.Float)
    speed_accuracy = db.Column(db.Float)

    reverse_geocoded = db.Column(db.Boolean, default=False)
    country = db.Column(db.String(255))
    city = db.Column(db.String(255))
    state = db.Column(db.String(255))
    postal_code = db.Column(db.String(255))
    street = db.Column(db.String(255))
    street_number = db.Column(db.String(255))


    __table_args__ = (
        db.CheckConstraint("user_id IS NOT NULL OR trace_id IS NOT NULL"),
        db.Index("ix_gps_data_user_id_timestamp", "user_id", "timestamp"),
        db.Index("ix_gps_data_trace_id_timestamp", "trace_id", "timestamp"),
        db.Index("ix_gps_data_import_id", "import_id"),
    )




class Photo(db.Model):
    """A picture sent by a client (e.g. a car camera), matched to the track by time only."""
    __tablename__ = "photo"

    id = db.Column(db.Integer, primary_key=True, autoincrement=True)
    user_id = db.Column(UUID(as_uuid=True), db.ForeignKey("user.id"), nullable=True)
    trace_id = db.Column(UUID(as_uuid=True), db.ForeignKey("additional_trace.id"), nullable=True)

    timestamp = db.Column(db.DateTime, nullable=False)  # when it was taken, naive UTC
    filename = db.Column(db.String(255), nullable=False)  # relative to Config.PHOTO_FOLDER
    content_type = db.Column(db.String(32), nullable=False)
    size_bytes = db.Column(db.Integer, nullable=False)
    width = db.Column(db.Integer)
    height = db.Column(db.Integer)
    source = db.Column(db.String(64))  # free text from the client, e.g. "car front"

    __table_args__ = (
        db.CheckConstraint("user_id IS NOT NULL OR trace_id IS NOT NULL"),
        db.Index("ix_photo_user_id_timestamp", "user_id", "timestamp"),
        db.Index("ix_photo_trace_id_timestamp", "trace_id", "timestamp"),
    )


class DailyStatistic(db.Model):
    """Stores daily statistics for a user."""
    __tablename__ = "daily_statistic"

    id = db.Column(db.Integer, primary_key=True, autoincrement=True)
    user_id = db.Column(UUID(as_uuid=True), db.ForeignKey("user.id"), nullable=True)
    trace_id = db.Column(UUID(as_uuid=True), db.ForeignKey("additional_trace.id"), nullable=True)
    year = db.Column(db.Integer, nullable=False)
    month = db.Column(db.Integer, nullable=False)
    day = db.Column(db.Integer, nullable=False)
    total_distance_m = db.Column(db.Float, default=0.0)
    visited_countries = db.Column(db.JSON, default=[])
    visited_cities = db.Column(db.JSON, default=[])

    __table_args__ = (
        db.CheckConstraint("user_id IS NOT NULL OR trace_id IS NOT NULL"),
        db.Index("ix_daily_statistic_user_id", "user_id"),
        db.Index("ix_daily_statistic_trace_id", "trace_id"),
    )

class ScheduledJob(db.Model):
    """A job a user wants run automatically once per day at a given hour (server time)."""
    __tablename__ = "scheduled_job"

    id = db.Column(db.Integer, primary_key=True, autoincrement=True)
    user_id = db.Column(UUID(as_uuid=True), db.ForeignKey("user.id", ondelete="CASCADE"), nullable=False)
    job_name = db.Column(db.String(64), nullable=False)
    enabled = db.Column(db.Boolean, nullable=False, default=False)
    hour = db.Column(db.Integer, nullable=False, default=0)
    params = db.Column(db.JSON, nullable=False, default=dict)
    last_run_date = db.Column(db.Date, nullable=True)

    # One row per user and job type, so each job can be scheduled at most once a day.
    __table_args__ = (
        db.UniqueConstraint("user_id", "job_name"),
        db.CheckConstraint("hour >= 0 AND hour <= 23"),
    )
