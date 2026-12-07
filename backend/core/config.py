import os
import uuid

class Config:
    SECRET_KEY = uuid.uuid4().hex
    VERSION = open(os.path.join(os.path.dirname(os.path.dirname(__file__)), "VERSION"), "r").read().strip()
    DB_HOST = os.environ.get("POSTGRES_HOST")
    DB_NAME = os.environ.get("POSTGRES_DB")
    DB_USER = os.environ.get("POSTGRES_USER")
    DB_PASS = os.environ.get("POSTGRES_PASSWORD", "password")
    UPLOAD_FOLDER = os.environ.get("UPLOAD_FOLDER", "/app/imports")
    PHOTO_FOLDER = os.environ.get("PHOTO_FOLDER", "/app/photos")
    PHOTO_MAX_BYTES = int(os.getenv("PHOTO_MAX_BYTES", 10 * 1024 * 1024))
    BACKGROUND_MAX_THREADS = int(os.getenv("BACKGROUND_MAX_THREADS", 1))
    MIN_COUNTRY_VISIT_DURATION_FOR_STATS = int(os.getenv("MIN_COUNTRY_VISIT_DURATION_FOR_STATS", 60 * 5))
    MIN_CITY_VISIT_DURATION_FOR_STATS = int(os.getenv("MIN_CITY_VISIT_DURATION_FOR_STATS", 60 * 60))
    SQLALCHEMY_DATABASE_URI = f"postgresql+psycopg2://{DB_USER}:{DB_PASS}@{DB_HOST}/{DB_NAME}"
    SQLALCHEMY_TRACK_MODIFICATIONS = False
    # Timestamps are stored as naive UTC, whatever timezone the database or server runs in.
    SQLALCHEMY_ENGINE_OPTIONS = {"connect_args": {"options": "-c timezone=utc"}}
    PHOTON_SERVER_HOST = os.getenv("PHOTON_SERVER_HOST", "")
    PHOTON_SERVER_HTTPS = os.getenv("PHOTON_SERVER_HTTPS", "true").strip().lower() in ("1", "true", "yes")
    PHOTON_SERVER_API_KEY = os.getenv("PHOTON_SERVER_API_KEY", "")
    # Parallel requests to the Photon server while geocoding.
    PHOTON_SERVER_CONCURRENCY = max(1, int(os.getenv("PHOTON_SERVER_CONCURRENCY", 4)))
