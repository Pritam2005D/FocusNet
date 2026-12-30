import json
import os
from datetime import datetime
from pathlib import Path
from typing import Iterable

from dotenv import load_dotenv


load_dotenv(dotenv_path=Path(__file__).resolve().parent.parent / ".env")
SESSIONS_PATH = Path(__file__).with_name("mock_study_sessions.json")
GEMINI_MODEL = "gemini-3.5-flash-lite"


def load_study_sessions() -> list[dict]:
    if SESSIONS_PATH.exists():
        try:
            sessions = json.loads(SESSIONS_PATH.read_text(encoding="utf-8"))
            if isinstance(sessions, list) and sessions:
                return sessions
        except json.JSONDecodeError:
            pass

    from seed_study_sessions import build_sessions

    return build_sessions()


def window_for_time(start_time: str) -> str:
    hour = int(start_time.split(":", 1)[0])
    if 7 <= hour < 9:
        return "07:00-09:00"
    if 14 <= hour < 16:
        return "14:00-16:00"
    if 20 <= hour < 23:
        return "20:30-22:30"
    return "Other"


def aggregate_sessions(sessions: Iterable[dict]) -> dict:
    grouped: dict[str, list[dict]] = {}
    for session in sessions:
        window = window_for_time(session["start_time"])
        if window != "Other":
            grouped.setdefault(window, []).append(session)

    summary = {}
    for window, rows in grouped.items():
        count = len(rows)
        summary[window] = {
            "avg_duration_minutes": round(sum(r["duration_minutes"] for r in rows) / count, 1),
            "avg_focus_score": round(sum(r["focus_score"] for r in rows) / count, 1),
            "avg_distractions": round(sum(r["distraction_count"] for r in rows) / count, 1),
            "session_count": count,
        }
    return summary


def fallback_result(summary: dict) -> dict:
    best = max(
        summary,
        key=lambda window: (
            summary[window]["avg_focus_score"]
            - summary[window]["avg_distractions"]
            + summary[window]["avg_duration_minutes"] / 10
        ),
    )
    stats = summary[best]
    start = "20:30" if best == "20:30-22:30" else best.split("-", 1)[0]
    hour, minute = map(int, start.split(":"))
    notify_minutes = hour * 60 + minute - 15
    notify_at = f"{notify_minutes // 60:02d}:{notify_minutes % 60:02d}"
    return {
        "best_window": best.replace("-", "-"),
        "notify_at": notify_at,
        "confidence_reason": (
            f"This window averaged {stats['avg_focus_score']:.1f}% focus "
            f"with {stats['avg_distractions']:.1f} distractions."
        ),
        "notification_title": "Your deep-work window is ready",
        "notification_message": "Protect the next block for focused study and start 15 minutes early.",
        "source": "fallback",
        "summary": summary,
    }


def analyze_smart_notification() -> dict:
    summary = aggregate_sessions(load_study_sessions())
    fallback = fallback_result(summary)

    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        fallback["source"] = "fallback_missing_key"
        return fallback

    try:
        from google import genai
        from google.genai import types

        client = genai.Client(api_key=api_key)
        prompt = (
            "Analyze this compact student study-session summary and recommend the strongest "
            "deep-work window. Return exactly valid JSON with keys best_window, notify_at, "
            "confidence_reason, notification_title, and notification_message. "
            "notify_at must be 10-15 minutes before the best window starts in 24-hour HH:MM. "
            "Keep confidence_reason to one short sentence citing the actual averages. "
            f"Summary: {json.dumps(summary, ensure_ascii=False)}"
        )
        response = client.models.generate_content(
            model=GEMINI_MODEL,
            contents=prompt,
            config=types.GenerateContentConfig(
                response_mime_type="application/json",
                temperature=0.2,
            ),
        )
        result = json.loads(response.text)
        required = {
            "best_window",
            "notify_at",
            "confidence_reason",
            "notification_title",
            "notification_message",
        }
        if not required.issubset(result):
            raise ValueError("Gemini response omitted required fields")
        result["source"] = "gemini"
        result["model"] = GEMINI_MODEL
        result["summary"] = summary
        return result
    except Exception as error:
        fallback["source"] = "fallback_api_error"
        fallback["error"] = str(error)
        return fallback
