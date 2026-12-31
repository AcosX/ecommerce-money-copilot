"""Exercise real, independent MariaDB transactions while the model is busy."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event

import pytest
from fastapi import Request
from sqlalchemy import select

from emc_api.errors import VersionConflict
from emc_api.models import Artifact, ArtifactRevision, AuditEvent, VerificationSubmission
from emc_api.routers.verifications import VerificationSubmitIn, submit_verification
from emc_api.services import agent_runtime as runtime


def test_approval_during_generation_preserves_certified_revision(
    database, db_session, settings, make_player, monkeypatch
):
    owner = make_player()
    player_id = owner.id
    original = {"summary": "先做小户型家居收纳试销，按周记录供货成本、物流费用和顾客反馈。" * 2}
    draft = runtime.tool_save_business_draft(db_session, player_id, level_id="L1", content=original)
    db_session.commit()
    artifact_id = draft["artifact_id"]
    plan = "调整为桌面文具，重新核对库存、采购价格与物流成本。" * 4
    waiting, resume = Event(), Event()

    def generate(*args, **kwargs):
        waiting.set()
        assert resume.wait(10)
        return plan, {"provider": "ai_gateway_live"}

    monkeypatch.setattr(runtime.AgentProviderAdapter, "complete_json_or_text", generate)

    def chat():
        with database.sessionmaker() as db:
            return runtime.run_companion_chat(
                db,
                settings,
                player_id=player_id,
                message="请整理经营方案并生成草稿",
                level_id="L1",
                client_context={"active_project": {"id": draft["project_id"]}},
            )

    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(chat)
        try:
            assert waiting.wait(10)
            response = submit_verification(
                VerificationSubmitIn(artifact_id=artifact_id, artifact_version=1),
                Request(
                    {"type": "http", "method": "POST", "path": "/api/verifications", "headers": []}
                ),
                key=None,
                player=owner,
                settings=settings,
                db=db_session,
            )
            assert response.status_code == 201
        finally:
            resume.set()
        saved = pending.result(timeout=10)["saved_artifact"]

    with database.sessionmaker() as db:
        approved = db.get(Artifact, artifact_id)
        submission = db.scalars(select(VerificationSubmission)).one()
        assert approved.status == submission.status == "approved"
        assert approved.current_revision == submission.artifact_revision == 1
        assert approved.version == 2
        assert db.get(ArtifactRevision, (artifact_id, 1)).content == original
        assert submission.snapshot["content"] == original
        assert saved["id"] != artifact_id
        assert db.get(Artifact, saved["id"]).status == "draft"
        assert db.get(ArtifactRevision, (saved["id"], 1)).content["planning_report"] == plan


def test_resaving_stale_content_does_not_replace_newer_draft(
    database, db_session, settings, make_player, monkeypatch
):
    player_id = make_player().id
    draft = runtime.tool_save_business_draft(
        db_session, player_id, level_id="L1", content={"summary": "原方案", "budget": 100}
    )
    db_session.commit()

    def edit_during_generation(*args, **kwargs):
        assert not db_session.in_transaction()
        with database.sessionmaker() as other:
            runtime.tool_save_business_draft(
                other, player_id, level_id="L1", content={"budget": 200}
            )
            other.commit()
        return "收到。", {"provider": "ai_gateway_live"}

    monkeypatch.setattr(
        runtime.AgentProviderAdapter, "complete_json_or_text", edit_during_generation
    )
    with pytest.raises(VersionConflict):
        runtime.run_companion_chat(
            db_session, settings, player_id=player_id, message="把刚才的方案保存草稿", level_id="L1"
        )
    db_session.rollback()
    artifact = db_session.get(Artifact, draft["artifact_id"])
    assert artifact.current_revision == 2
    assert db_session.get(ArtifactRevision, (artifact.id, 2)).content["budget"] == 200


def test_overlapping_turns_accumulate_memory(database, settings, make_player, monkeypatch):
    player_id = make_player().id
    ready = Barrier(2, timeout=10)

    def respond(*args, **kwargs):
        ready.wait()
        return "记下了。", {"provider": "ai_gateway_live"}

    monkeypatch.setattr(runtime.AgentProviderAdapter, "complete_json_or_text", respond)

    def chat(message):
        with database.sessionmaker() as db:
            turn = runtime.run_companion_chat(db, settings, player_id=player_id, message=message)
            return turn["memory"]["interactions_count"]

    messages = ["这次我想专门做小红书", "我的主打产品是家居收纳盒"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        counts = list(pool.map(chat, messages))

    with database.sessionmaker() as db:
        actions = db.scalars(
            select(AuditEvent.action).where(AuditEvent.actor_player_id == player_id)
        ).all()
        assert actions.count("agent.chat.turn") == actions.count("agent.memory.upsert") == 2
        memory = runtime.get_player_memory(db, player_id)
        assert sorted(counts) == [1, 2]
        assert memory["interactions_count"] == 2
        assert memory["intimacy_score"] == 31
        assert set(memory["key_notes"]) == set(messages)
