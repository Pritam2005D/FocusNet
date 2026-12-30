import os
import hashlib
import hmac
import re
import secrets
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from dotenv import load_dotenv

load_dotenv(dotenv_path=os.path.join(os.path.dirname(os.path.dirname(__file__)), ".env"))

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import inspect
from sqlalchemy import select
from sqlalchemy.orm import Session
from sqlalchemy.exc import IntegrityError

from analysis import generate_recommendations
from models import (
    Base,
    AuthToken,
    DomainRule,
    IdempotencyRecord,
    SessionLocal,
    StudySession,
    UsageInterval,
    User,
    engine,
)
from schemas import (
    LoginIn,
    RegisterIn,
    RuleIn,
    SessionEndIn,
    SessionStartIn,
    SessionStateIn,
    UsageBatchIn,
)
from smart_study import analyze_smart_notification


app = FastAPI(title="FocusNet API")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
bearer_scheme = HTTPBearer(auto_error=False)
TOKEN_LIFETIME_DAYS = 30
EMAIL_PATTERN = re.compile(r"^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$", re.IGNORECASE)


def _password_hash(password: str, salt: bytes | None = None) -> str:
    actual_salt = salt or secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode("utf-8"), salt=actual_salt, n=2**14, r=8, p=1, dklen=32)
    return f"scrypt${actual_salt.hex()}${digest.hex()}"


def _valid_password(password: str) -> bool:
    return (
        len(password) >= 12
        and any(char.islower() for char in password)
        and any(char.isupper() for char in password)
        and any(char.isdigit() for char in password)
        and any(not char.isalnum() for char in password)
    )


def _check_password(password: str, stored_hash: str | None) -> bool:
    if not stored_hash:
        return False
    try:
        algorithm, salt_hex, digest_hex = stored_hash.split("$", 2)
        if algorithm != "scrypt":
            return False
        actual = _password_hash(password, bytes.fromhex(salt_hex)).split("$", 2)[2]
        return hmac.compare_digest(actual, digest_hex)
    except (ValueError, TypeError):
        return False


def _token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _issue_token(db: Session, user_id: int) -> tuple[str, datetime]:
    token = secrets.token_urlsafe(48)
    expires_at = datetime.now(timezone.utc).replace(microsecond=0) + timedelta(days=TOKEN_LIFETIME_DAYS)
    db.add(
        AuthToken(
            token_hash=_token_digest(token),
            user_id=user_id,
            created_at=datetime.now(timezone.utc),
            expires_at=expires_at,
        )
    )
    return token, expires_at


def get_current_user_id(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
) -> int:
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="Sign in to access your FocusNet data.")
    with SessionLocal() as db:
        token_record = db.get(AuthToken, _token_digest(credentials.credentials))
        if token_record is None or _utc(token_record.expires_at) <= datetime.now(timezone.utc):
            raise HTTPException(status_code=401, detail="Your session expired. Please sign in again.")
        return token_record.user_id


def _user_payload(user: User) -> dict:
    return {"id": user.id, "name": user.name, "email": user.email, "course": user.course, "year": user.year}


def _auth_response(db: Session, user: User) -> dict:
    token, expires_at = _issue_token(db, user.id)
    return {
        "accessToken": token,
        "tokenType": "bearer",
        "expiresAt": _to_millis(expires_at),
        "user": _user_payload(user),
    }


def _from_millis(value: int | float) -> datetime:
    return datetime.fromtimestamp(value / 1000, tz=timezone.utc)


def _to_millis(value: datetime | None) -> int | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return int(value.timestamp() * 1000)


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def _get_user(db: Session) -> User:
    user = db.scalar(select(User).where(User.email == "student@focusnet.local"))
    if user is None:
        user = User(
            name=os.getenv("FOCUSNET_USER_NAME", "FocusNet Student"),
            email="student@focusnet.local",
            course="Computer Science",
            year="3rd year",
        )
        db.add(user)
        db.flush()
    return user


def _domain(host: str) -> str:
    value = host.strip().lower()
    if "://" in value:
        value = urlsplit(value).hostname or ""
    else:
        value = value.split("/", 1)[0].split(":", 1)[0]
    return value.removeprefix("www.")


def _category_for_domain(db: Session, user_id: int, domain: str) -> str:
    rules = db.scalars(
        select(DomainRule).where(
            DomainRule.user_id == user_id,
            DomainRule.enabled.is_(True),
        )
    )
    for rule in rules:
        rule_host = _domain(rule.host)
        if domain == rule_host or domain.endswith(f".{rule_host}"):
            return rule.category
    return "mixed"


def _remember_idempotency(db: Session, user_id: int, key: str | None) -> bool:
    if not key:
        return False
    scoped_key = f"{user_id}:{key}"
    if db.get(IdempotencyRecord, scoped_key):
        return True
    db.add(IdempotencyRecord(key=scoped_key))
    return False


def _rule_dict(rule: DomainRule) -> dict:
    return {
        "id": rule.id,
        "label": rule.label,
        "host": rule.host,
        "action": rule.action,
        "kind": rule.kind,
        "category": rule.category,
        "scope": rule.scope,
        "enabled": rule.enabled,
    }


def _seed_rules(db: Session, user_id: int, prefix: str = "") -> None:
    defaults = [
        ("seed-google", "Google", "google.com", "allow", "domain", "study"),
        ("seed-stackoverflow", "Stack Overflow", "stackoverflow.com", "allow", "domain", "study"),
        ("seed-chrome-dev", "Chrome for Developers", "developer.chrome.com", "allow", "domain", "study"),
        ("seed-instagram", "Instagram", "instagram.com", "block", "domain", "distracting"),
        ("seed-youtube-shorts", "YouTube Shorts", "youtube.com/shorts/", "block", "pattern", "distracting"),
    ]
    for rule_id, label, host, action, kind, category in defaults:
        scoped_rule_id = f"{prefix}{rule_id}"
        existing = db.get(DomainRule, scoped_rule_id)
        if existing is None:
            db.add(
                DomainRule(
                    id=scoped_rule_id,
                    user_id=user_id,
                    label=label,
                    host=host,
                    action=action,
                    kind=kind,
                    category=category,
                    scope="global",
                    enabled=True,
                )
            )


@app.on_event("startup")
def initialize_database() -> None:
    Base.metadata.create_all(bind=engine)
    with engine.begin() as connection:
        columns = {column["name"] for column in inspect(connection).get_columns("users")}
        if "password_hash" not in columns:
            connection.exec_driver_sql("ALTER TABLE users ADD COLUMN password_hash VARCHAR(255)")
        session_columns = {
            column["name"] for column in inspect(connection).get_columns("study_sessions")
        }
        if "is_paused" not in session_columns:
            connection.exec_driver_sql(
                "ALTER TABLE study_sessions ADD COLUMN is_paused BOOLEAN NOT NULL DEFAULT 0"
            )
        if "remaining_seconds" not in session_columns:
            connection.exec_driver_sql(
                "ALTER TABLE study_sessions ADD COLUMN remaining_seconds INTEGER"
            )
    with SessionLocal() as db:
        user = _get_user(db)
        _seed_rules(db, user.id)
        db.commit()


@app.post("/api/auth/register", status_code=201)
def register(payload: RegisterIn) -> dict:
    email = payload.email.strip().lower()
    name = payload.name.strip()
    password = payload.password.strip()
    if not EMAIL_PATTERN.fullmatch(email):
        raise HTTPException(status_code=422, detail="Enter a valid email address.")
    if len(name) < 2:
        raise HTTPException(status_code=422, detail="Name must contain at least two characters.")
    if not _valid_password(password):
        raise HTTPException(
            status_code=422,
            detail="Use at least 12 characters with uppercase, lowercase, a number, and a symbol.",
        )
    with SessionLocal() as db:
        if db.scalar(select(User).where(User.email == email)):
            raise HTTPException(status_code=409, detail="An account with this email already exists.")
        user = User(name=name, email=email, password_hash=_password_hash(password))
        try:
            db.add(user)
            db.flush()
            _seed_rules(db, user.id, prefix=f"user-{user.id}-")
            response = _auth_response(db, user)
            db.commit()
            return response
        except IntegrityError as error:
            db.rollback()
            raise HTTPException(status_code=409, detail="An account with this email already exists.") from error


@app.post("/api/auth/login")
def login(payload: LoginIn) -> dict:
    email = payload.email.strip().lower()
    password = payload.password
    normalized_password = password.strip()
    with SessionLocal() as db:
        user = db.scalar(select(User).where(User.email == email))
        if user is None or (
            not _check_password(password, user.password_hash)
            and not _check_password(normalized_password, user.password_hash)
        ):
            raise HTTPException(status_code=401, detail="Email or password is incorrect.")
        response = _auth_response(db, user)
        db.commit()
        return response


@app.get("/api/auth/me")
def current_user(user_id: int = Depends(get_current_user_id)) -> dict:
    with SessionLocal() as db:
        user = db.get(User, user_id)
        if user is None:
            raise HTTPException(status_code=401, detail="Account no longer exists.")
        return _user_payload(user)


@app.post("/api/auth/logout")
def logout(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    user_id: int = Depends(get_current_user_id),
) -> dict:
    if credentials is None:
        raise HTTPException(status_code=401, detail="Sign in first.")
    with SessionLocal() as db:
        token = db.get(AuthToken, _token_digest(credentials.credentials))
        if token and token.user_id == user_id:
            db.delete(token)
            db.commit()
    return {"status": "ok"}


@app.get("/api/health")
def health() -> dict:
    return {"status": "ok"}


@app.get("/api/smart-notification")
def smart_notification() -> dict:
    return analyze_smart_notification()


@app.get("/api/sessions/active")
def get_active_session(user_id: int = Depends(get_current_user_id)) -> dict:
    now = datetime.now(timezone.utc)
    with SessionLocal() as db:
        active = db.scalar(
            select(StudySession)
            .where(StudySession.user_id == user_id, StudySession.status == "active")
            .order_by(StudySession.started_at.desc())
        )
        if active and not active.is_paused and _utc(active.ends_at) <= now:
            active.status = "completed"
            active.completed_at = active.ends_at
            db.commit()
        if not active or active.status != "active":
            latest = db.scalar(
                select(StudySession)
                .where(StudySession.user_id == user_id)
                .order_by(StudySession.started_at.desc())
                .limit(1)
            )
            if latest and latest.status == "completed":
                return {
                    "active": False,
                    "status": "completed",
                    "id": latest.id,
                    "name": latest.name,
                    "durationSeconds": latest.duration_seconds,
                    "startedAt": _to_millis(latest.started_at),
                    "endsAt": _to_millis(latest.ends_at),
                    "mode": latest.mode,
                }
            return {"active": False, "status": "idle"}
        paused = active.is_paused
        return {
            "active": not paused,
            "status": "paused" if paused else "active",
            "id": active.id,
            "name": active.name,
            "durationSeconds": active.duration_seconds,
            "startedAt": _to_millis(active.started_at),
            "endsAt": _to_millis(active.ends_at),
            "remainingSeconds": (
                active.remaining_seconds
                if paused
                else max(0, int((_utc(active.ends_at) - now).total_seconds() + 0.999))
            ),
            "mode": active.mode,
        }


@app.post("/api/sessions/start")
def start_session(payload: SessionStartIn, idempotency_key: str | None = Header(default=None, alias="X-Idempotency-Key"), user_id: int = Depends(get_current_user_id)) -> dict:
    with SessionLocal() as db:
        if _remember_idempotency(db, user_id, idempotency_key):
            existing = db.get(StudySession, payload.session_id)
            db.rollback()
            if existing and existing.user_id != user_id:
                raise HTTPException(status_code=409, detail="Session identifier is already in use.")
            return {"status": "ok", "id": payload.session_id, "duplicate": True, "active": bool(existing and existing.status == "active")}
        session = db.get(StudySession, payload.session_id)
        if session and session.user_id != user_id:
            raise HTTPException(status_code=409, detail="Session identifier is already in use.")
        now = datetime.now(timezone.utc)
        other_active = db.scalars(
            select(StudySession).where(
                StudySession.user_id == user_id,
                StudySession.status == "active",
                StudySession.id != payload.session_id,
            )
        )
        for previous in other_active:
            previous.status = "completed"
            previous.completed_at = now
            previous.is_paused = False
            previous.remaining_seconds = None
        if session is None:
            session = StudySession(
                id=payload.session_id,
                user_id=user_id,
                name=payload.name,
                mode=payload.mode,
                duration_seconds=payload.duration_seconds,
                status="active",
                started_at=_from_millis(payload.started_at),
                ends_at=_from_millis(payload.ends_at),
                is_paused=False,
                remaining_seconds=None,
            )
            db.add(session)
        else:
            session.name = payload.name
            session.mode = payload.mode
            session.duration_seconds = payload.duration_seconds
            session.status = "active"
            session.started_at = _from_millis(payload.started_at)
            session.ends_at = _from_millis(payload.ends_at)
            session.completed_at = None
            session.is_paused = False
            session.remaining_seconds = None
        db.commit()
        return {"status": "ok", "id": session.id, "active": True}


@app.post("/api/sessions/state")
def update_session_state(
    payload: SessionStateIn,
    user_id: int = Depends(get_current_user_id),
) -> dict:
    with SessionLocal() as db:
        session = db.get(StudySession, payload.session_id)
        if session is None or session.user_id != user_id or session.status != "active":
            raise HTTPException(status_code=404, detail="Active study session not found.")
        if payload.status == "paused":
            remaining = payload.remaining_seconds
            if remaining is None:
                remaining = max(
                    0,
                    int((_utc(session.ends_at) - datetime.now(timezone.utc)).total_seconds() + 0.999),
                )
            session.is_paused = True
            session.remaining_seconds = remaining
        else:
            if payload.ends_at is None:
                raise HTTPException(status_code=422, detail="endsAt is required when resuming.")
            session.is_paused = False
            session.remaining_seconds = None
            session.ends_at = _from_millis(payload.ends_at)
        db.commit()
        return {
            "status": "ok",
            "id": session.id,
            "sessionStatus": payload.status,
        }


@app.post("/api/sessions/end")
def end_session(payload: SessionEndIn, idempotency_key: str | None = Header(default=None, alias="X-Idempotency-Key"), user_id: int = Depends(get_current_user_id)) -> dict:
    with SessionLocal() as db:
        if _remember_idempotency(db, user_id, idempotency_key):
            db.rollback()
            return {"status": "ok", "id": payload.session_id, "duplicate": True}
        session = db.get(StudySession, payload.session_id)
        if session and session.user_id != user_id:
            raise HTTPException(status_code=404, detail="Study session not found.")
        completed_at = _from_millis(payload.completed_at)
        if session is None:
            session = StudySession(
                id=payload.session_id,
                user_id=user_id,
                name=payload.name,
                mode="normal",
                duration_seconds=max(1, int((payload.completed_at - payload.started_at) / 1000)),
                status="completed",
                started_at=_from_millis(payload.started_at),
                ends_at=completed_at,
                completed_at=completed_at,
                eligible_browsing_ms=payload.eligible_browsing_ms,
            )
            db.add(session)
        else:
            session.status = "completed"
            session.completed_at = completed_at
            session.eligible_browsing_ms = payload.eligible_browsing_ms
            session.is_paused = False
            session.remaining_seconds = None
        db.commit()
        return {"status": "ok", "id": session.id}


@app.get("/api/rules")
def get_rules(user_id: int = Depends(get_current_user_id)) -> dict:
    with SessionLocal() as db:
        items = list(
            db.scalars(
                select(DomainRule).where(DomainRule.user_id == user_id).order_by(DomainRule.label)
            )
        )
        enabled = [rule for rule in items if rule.enabled]
        domain_rules = [rule for rule in enabled if rule.kind == "domain"]
        url_rules = [
            {
                "id": rule.id,
                "pattern": rule.host,
                "action": rule.action,
                "scope": rule.scope,
                "enabled": rule.enabled,
            }
            for rule in enabled
            if rule.kind == "pattern"
        ]
        return {
            "allowlist": [rule.host for rule in domain_rules if rule.action == "allow" and rule.scope == "global"],
            "blocklist": [rule.host for rule in domain_rules if rule.action == "block" and rule.scope == "global"],
            "urlRules": url_rules,
            "sessionOverrides": {
                "allow": [rule.host for rule in domain_rules if rule.action == "allow" and rule.scope == "session"],
                "block": [rule.host for rule in domain_rules if rule.action == "block" and rule.scope == "session"],
            },
            "items": [_rule_dict(rule) for rule in items],
        }


@app.post("/api/rules")
def save_rule(payload: RuleIn, user_id: int = Depends(get_current_user_id)) -> dict:
    host = payload.host.strip()
    if payload.kind == "domain" and not re.fullmatch(r"(?i)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", host):
        raise HTTPException(status_code=422, detail="Invalid domain hostname.")
    if payload.kind == "pattern":
        parsed = urlsplit(host if "://" in host else f"https://{host}")
        if not parsed.hostname or parsed.path in ("", "/") or "*" in host:
            raise HTTPException(status_code=422, detail="URL patterns must include a path and cannot use wildcards.")
        host = f"{parsed.hostname.lower()}{parsed.path}"
    with SessionLocal() as db:
        rule = db.get(DomainRule, payload.id)
        if rule is not None and rule.user_id != user_id:
            raise HTTPException(status_code=404, detail="Rule not found.")
        if rule is None:
            rule = DomainRule(id=payload.id, user_id=user_id, label=payload.label.strip(), host=host, action=payload.action, kind=payload.kind, category=payload.category, scope=payload.scope, enabled=payload.enabled)
            db.add(rule)
        else:
            rule.label = payload.label.strip()
            rule.host = host
            rule.action = payload.action
            rule.kind = payload.kind
            rule.category = payload.category
            rule.scope = payload.scope
            rule.enabled = payload.enabled
        db.commit()
        return _rule_dict(rule)


@app.delete("/api/rules/{rule_id}")
def delete_rule(rule_id: str, user_id: int = Depends(get_current_user_id)) -> dict:
    with SessionLocal() as db:
        rule = db.get(DomainRule, rule_id)
        if rule is None or rule.user_id != user_id:
            raise HTTPException(status_code=404, detail="Rule not found.")
        db.delete(rule)
        db.commit()
        return {"status": "ok", "id": rule_id}


@app.post("/api/usage")
def upload_usage(payload: UsageBatchIn, idempotency_key: str | None = Header(default=None, alias="X-Idempotency-Key"), user_id: int = Depends(get_current_user_id)) -> dict:
    with SessionLocal() as db:
        if _remember_idempotency(db, user_id, idempotency_key):
            db.rollback()
            return {"status": "ok", "duplicate": True, "stored": 0}
        session = db.get(StudySession, payload.session_id) if payload.session_id else None
        if session and session.user_id != user_id:
            raise HTTPException(status_code=422, detail="Session does not belong to this user.")
        stored = 0
        for entry in payload.intervals:
            interval_id = f"{user_id}:{entry.interval_id}"
            if db.get(UsageInterval, interval_id):
                continue
            domain = _domain(entry.domain)
            if not domain or "." not in domain:
                raise HTTPException(status_code=422, detail="Usage domain must be a hostname.")
            db.add(
                UsageInterval(
                    id=interval_id,
                    user_id=user_id,
                    session_id=payload.session_id if session else None,
                    date_key=payload.date_key,
                    domain=domain,
                    category=_category_for_domain(db, user_id, domain),
                    started_at=_from_millis(entry.started_at),
                    ended_at=_from_millis(entry.ended_at),
                    duration_ms=entry.duration_ms,
                )
            )
            stored += 1
        db.commit()
        return {"status": "ok", "stored": stored, "totalEligibleMs": payload.total_eligible_ms}


@app.delete("/api/usage")
def clear_usage(user_id: int = Depends(get_current_user_id)) -> dict:
    with SessionLocal() as db:
        db.query(UsageInterval).filter(UsageInterval.user_id == user_id).delete(synchronize_session=False)
        db.commit()
        return {"status": "ok", "deleted": True}


@app.get("/api/analytics")
def get_analytics(user_id: int = Depends(get_current_user_id)) -> dict:
    with SessionLocal() as db:
        intervals = list(db.scalars(select(UsageInterval).where(UsageInterval.user_id == user_id)))
        productive_ms = sum(row.duration_ms for row in intervals if row.category == "study")
        distracting_ms = sum(row.duration_ms for row in intervals if row.category == "distracting")
        total_ms = sum(row.duration_ms for row in intervals)
        sites: dict[str, dict] = {}
        for row in intervals:
            site = sites.setdefault(row.domain, {"domain": row.domain, "category": row.category, "durationMs": 0})
            site["durationMs"] += row.duration_ms
        top_sites = sorted(sites.values(), key=lambda row: row["durationMs"], reverse=True)[:10]
        sessions = list(
            db.scalars(
                select(StudySession)
                .where(StudySession.user_id == user_id)
                .order_by(StudySession.started_at.desc())
                .limit(10)
            )
        )
        return {
            "productiveMs": productive_ms,
            "distractingMs": distracting_ms,
            "totalMs": total_ms,
            "topSites": top_sites,
            "recentSessions": [
                {
                    "id": row.id,
                    "name": row.name,
                    "mode": row.mode,
                    "status": row.status,
                    "durationSeconds": row.duration_seconds,
                    "startedAt": _to_millis(row.started_at),
                    "completedAt": _to_millis(row.completed_at),
                }
                for row in sessions
            ],
            "recentActivity": [
                {
                    "domain": row.domain,
                    "category": row.category,
                    "startedAt": _to_millis(row.started_at),
                    "durationMs": row.duration_ms,
                }
                for row in sorted(intervals, key=lambda item: item.started_at, reverse=True)[:20]
            ],
        }


@app.get("/api/recommendations")
def recommendations(user_id: int = Depends(get_current_user_id)) -> dict:
    with SessionLocal() as db:
        sessions = list(
            db.scalars(
                select(StudySession)
                .where(StudySession.user_id == user_id, StudySession.status == "completed")
                .order_by(StudySession.started_at.asc())
            )
        )
        return generate_recommendations(sessions)
