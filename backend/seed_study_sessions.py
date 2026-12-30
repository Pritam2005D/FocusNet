import json
from datetime import date, timedelta
from pathlib import Path


OUTPUT_PATH = Path(__file__).with_name("mock_study_sessions.json")


def build_sessions() -> list[dict]:
    today = date.today()
    templates = [
        (-9, "07:45", "08:25", 40, "Mathematics", 3, 72),
        (-8, "14:20", "14:45", 25, "History", 7, 58),
        (-8, "20:45", "22:10", 85, "Computer Networks", 1, 92),
        (-7, "08:10", "08:48", 38, "Physics", 4, 70),
        (-6, "14:35", "15:00", 25, "Literature", 8, 56),
        (-6, "20:30", "21:55", 85, "Algorithms", 0, 94),
        (-5, "07:30", "08:10", 40, "Chemistry", 3, 74),
        (-4, "15:05", "15:30", 25, "Statistics", 6, 60),
        (-4, "21:00", "22:25", 85, "Database Systems", 1, 91),
        (-3, "08:20", "09:00", 40, "Operating Systems", 4, 71),
        (-2, "14:10", "14:35", 25, "Economics", 9, 54),
        (-2, "20:40", "22:15", 95, "Software Engineering", 0, 95),
        (-1, "07:50", "08:30", 40, "Data Structures", 3, 73),
        (-1, "21:00", "22:10", 70, "Machine Learning", 1, 89),
    ]

    sessions = []
    for day_offset, start_time, end_time, duration, subject, distractions, focus in templates:
        sessions.append({
            "date": (today + timedelta(days=day_offset)).isoformat(),
            "start_time": start_time,
            "end_time": end_time,
            "duration_minutes": duration,
            "subject": subject,
            "distraction_count": distractions,
            "focus_score": focus,
        })
    return sessions


def main() -> None:
    sessions = build_sessions()
    OUTPUT_PATH.write_text(json.dumps(sessions, indent=2), encoding="utf-8")
    print(f"Seeded {len(sessions)} study sessions into {OUTPUT_PATH.name}")


if __name__ == "__main__":
    main()
