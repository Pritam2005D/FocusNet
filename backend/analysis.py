from datetime import datetime, timezone
from math import ceil

import pandas as pd
from sklearn.linear_model import Ridge
from sklearn.metrics import mean_absolute_error

from models import StudySession


def _session_features(session: StudySession) -> dict[str, float | int]:
    started = session.started_at
    if started.tzinfo is None:
        started = started.replace(tzinfo=timezone.utc)
    duration_minutes = max(1, session.duration_seconds / 60)
    eligible_ms = max(0, session.eligible_browsing_ms)
    return {
        "hour": started.hour,
        "day_of_week": started.weekday(),
        "duration_minutes": duration_minutes,
        "eligible_focus_share": min(1.0, eligible_ms / (session.duration_seconds * 1000)),
    }


def generate_recommendations(sessions: list[StudySession]) -> dict:
    completed = [item for item in sessions if item.status == "completed"]
    if len(completed) < 5:
        return {
            "mode": "cold_start",
            "sampleCount": len(completed),
            "baseline": {
                "description": "Time-of-day starter schedule; no personalized model is trained yet.",
                "studyPeriods": [
                    {"startHour": 9, "endHour": 11, "label": "Morning focus"},
                    {"startHour": 14, "endHour": 16, "label": "Afternoon focus"},
                    {"startHour": 19, "endHour": 20, "label": "Evening review"},
                ],
            },
            "metrics": {"modelMae": None, "meanBaselineMae": None},
            "candidates": [],
        }

    rows = [_session_features(item) for item in completed]
    frame = pd.DataFrame(rows).reset_index(drop=True)
    features = ["hour", "day_of_week", "duration_minutes"]
    split_at = max(1, min(len(frame) - 1, ceil(len(frame) * 0.8)))
    train, test = frame.iloc[:split_at], frame.iloc[split_at:]
    model = Ridge()
    model.fit(train[features], train["eligible_focus_share"])
    predictions = model.predict(test[features])
    model_mae = float(mean_absolute_error(test["eligible_focus_share"], predictions))
    baseline_value = float(train["eligible_focus_share"].mean())
    baseline_mae = float(
        mean_absolute_error(test["eligible_focus_share"], [baseline_value] * len(test))
    )

    candidates = []
    for day in range(7):
        for hour in range(7, 22):
            for duration in (25, 50, 60):
                candidate_frame = pd.DataFrame(
                    [{"hour": hour, "day_of_week": day, "duration_minutes": duration}]
                )
                predicted_share = float(model.predict(candidate_frame[features])[0])
                candidates.append(
                    {
                        "dayOfWeek": day,
                        "hour": hour,
                        "durationMinutes": duration,
                        "predictedFocusShare": round(max(0.0, min(1.0, predicted_share)), 3),
                    }
                )
    candidates.sort(key=lambda item: item["predictedFocusShare"], reverse=True)
    return {
        "mode": "regression",
        "sampleCount": len(completed),
        "baseline": {
            "description": "Ridge regression compared with a historical-mean baseline using an 80/20 temporal split.",
            "historicalMeanFocusShare": round(baseline_value, 3),
        },
        "metrics": {
            "modelMae": round(model_mae, 4),
            "meanBaselineMae": round(baseline_mae, 4),
            "testSamples": len(test),
        },
        "candidates": candidates[:10],
    }
