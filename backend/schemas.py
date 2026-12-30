from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class ContractModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")


class RegisterIn(ContractModel):
    name: str = Field(min_length=2, max_length=120)
    email: str = Field(min_length=6, max_length=255)
    password: str = Field(min_length=12, max_length=128)


class LoginIn(ContractModel):
    email: str = Field(min_length=6, max_length=255)
    password: str = Field(min_length=1, max_length=128)


class SessionStartIn(ContractModel):
    session_id: str = Field(alias="sessionId", min_length=1, max_length=120)
    name: str = Field(min_length=1, max_length=200)
    duration_seconds: int = Field(alias="durationSeconds", gt=0, le=86400)
    started_at: int | float = Field(alias="startedAt")
    ends_at: int | float = Field(alias="endsAt")
    mode: str = "normal"


class SessionEndIn(ContractModel):
    session_id: str = Field(alias="sessionId", min_length=1, max_length=120)
    name: str = Field(min_length=1, max_length=200)
    started_at: int | float = Field(alias="startedAt")
    completed_at: int | float = Field(alias="completedAt")
    eligible_browsing_ms: int = Field(alias="eligibleBrowsingMs", ge=0)


class SessionStateIn(ContractModel):
    session_id: str = Field(alias="sessionId", min_length=1, max_length=120)
    status: Literal["active", "paused"]
    ends_at: int | float | None = Field(default=None, alias="endsAt")
    remaining_seconds: int | None = Field(default=None, alias="remainingSeconds", ge=0)


class UsageIntervalIn(ContractModel):
    interval_id: str = Field(alias="intervalId", min_length=1, max_length=160)
    domain: str = Field(min_length=1, max_length=255)
    started_at: int | float = Field(alias="startedAt")
    ended_at: int | float = Field(alias="endedAt")
    duration_ms: int = Field(alias="durationMs", ge=0)


class UsageBatchIn(ContractModel):
    session_id: str | None = Field(default=None, alias="sessionId", max_length=120)
    date_key: str = Field(alias="dateKey", min_length=10, max_length=10)
    total_eligible_ms: int = Field(alias="totalEligibleMs", ge=0)
    intervals: list[UsageIntervalIn] = Field(default_factory=list, max_length=1000)


class RuleIn(ContractModel):
    id: str = Field(min_length=1, max_length=120)
    label: str = Field(min_length=1, max_length=120)
    host: str = Field(min_length=1, max_length=255)
    action: Literal["block", "allow"]
    kind: Literal["domain", "pattern"]
    category: Literal["study", "mixed", "distracting"]
    scope: Literal["global", "session"]
    enabled: bool = True
