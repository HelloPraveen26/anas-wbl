"""Web caller voice agent - handles browser-based web calls"""

import asyncio
import json
import logging
import os
import time
from datetime import datetime, timezone

import httpx
from dotenv import load_dotenv
from livekit import rtc
from livekit.agents import (
    NOT_GIVEN,
    Agent,
    AgentFalseInterruptionEvent,
    AgentSession,
    APIConnectOptions,
    AutoSubscribe,
    JobContext,
    JobProcess,
    MetricsCollectedEvent,
    RoomInputOptions,
    WorkerOptions,
    cli,
    metrics,
)
from livekit.agents.beta.tools import EndCallTool
from livekit.agents.voice.agent_session import SessionConnectOptions
from livekit.plugins import silero

from shared import (
    BACKEND_API_URL,
    DEFAULT_WEB_PERSONALITY,
    INACTIVITY_TIMEOUT,
    MAX_CALL_DURATION,
    DynamicToolHandler,
    FetchToolHandler,
    ModelProvider,
    ToolFactory,
    load_all_tools,
)
from shared.gemini_tool_call_fix import apply_gemini_3_1_patch

# Apply Gemini 3.1 class-level patch (safe no-op if already applied or not using Google)
apply_gemini_3_1_patch()

logger = logging.getLogger("web-caller-agent")
load_dotenv(".env", override=True)


# Helper function
async def _wait_for_participant(room: rtc.Room, timeout: float = 10.0):
    """Wait for a remote participant (browser user) to connect"""
    if room.remote_participants:
        for p in room.remote_participants.values():
            if p.kind == rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD:
                logger.info("Standard participant already connected")
                return

    logger.info("Waiting for web participant to connect...")
    future = asyncio.Future()

    def _on_participant_connected(p: rtc.RemoteParticipant):
        if p.kind == rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD and not future.done():
            future.set_result(None)

    room.on("participant_connected", _on_participant_connected)

    # Double-check after registering handler
    for p in room.remote_participants.values():
        if p.kind == rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD:
            if not future.done():
                future.set_result(None)
            return

    try:
        await asyncio.wait_for(future, timeout=timeout)
        logger.info("Web participant connection confirmed")
    except asyncio.TimeoutError:
        logger.warning(f"Timeout waiting for web participant to connect after {timeout}s")


# Assistant class — uses the official EndCallTool.
class Assistant(Agent):
    def __init__(self, instructions: str | None = None, tools: list | None = None) -> None:
        all_tools = (tools or []) + [
            EndCallTool(
                end_instructions=(
                    "Say a brief, friendly goodbye like 'Thank you for chatting. "
                    "Have a great day. Goodbye!' Do not ask any further questions."
                ),
                delete_room=True,
            )
        ]
        super().__init__(
            instructions=instructions or DEFAULT_WEB_PERSONALITY,
            tools=all_tools,
        )


def prewarm(proc: JobProcess):
    proc.userdata["vad"] = silero.VAD.load()


async def entrypoint(ctx: JobContext):
    entrypoint_start = time.time()
    ctx.log_context_fields = {"room": ctx.room.name}

    # Connect first
    connect_start = time.time()
    await ctx.connect(auto_subscribe=AutoSubscribe.AUDIO_ONLY)
    logger.info(f"Connection established in {time.time() - connect_start:.2f}s")

    # Parse metadata
    metadata_start = time.time()
    metadata = {}
    raw_meta = ctx.job.metadata or ctx.room.metadata or "{}"
    try:
        metadata = json.loads(raw_meta) if isinstance(raw_meta, str) else raw_meta
    except:
        logger.warning("Failed to parse metadata")

    logger.info(f"Metadata parsed in {time.time() - metadata_start:.2f}s")

    # Get dynamic parameters
    custom_instructions = metadata.get("instructions")
    custom_first_message = metadata.get(
        "first_message", "Hello! How can I help you today?"
    )
    realtime_provider_name = metadata.get("realtime_provider_name")
    llm_provider_name = metadata.get("llm_provider_name")
    stt_provider_name = metadata.get("stt_provider_name")
    tts_provider_name = metadata.get("tts_provider_name")
    llm_config = metadata.get("llm_config")
    realtime_model_config = metadata.get("realtime_model_config")
    stt_config = metadata.get("stt_config")
    tts_config = metadata.get("tts_config")
    assistant_id = metadata.get("assistant_id")
    call_log_id = metadata.get("call_log_id")
    knowledgebase_content = metadata.get("knowledgebase_content")

    # Merge instructions (Personality + Metadata + Tools)
    final_instructions = DEFAULT_WEB_PERSONALITY
    if custom_instructions:
        final_instructions += (
            f"\n\nAdditional contexts and instructions:\n{custom_instructions}"
        )
    if knowledgebase_content:
        logger.info(
            f"📚 Knowledge base found ({len(knowledgebase_content)} chars), injecting into instructions"
        )
        final_instructions += f"\n\n## Knowledge Base\nUse the following information to answer user questions:\n\n{knowledgebase_content}"

    # Load tools (collect-type and fetch-type)
    tool_handlers = {}
    fetch_handlers = {}
    if assistant_id:
        logger.info("🔧 Loading tools for assistant...")
        tools_data = await load_all_tools(assistant_id)
        for cfg in tools_data:
            name = cfg.get("toolName")
            if not name:
                continue
            tool_type = cfg.get("toolType", "collect")
            if tool_type == "fetch":
                handler = FetchToolHandler(cfg, assistant_id, metadata)
                fetch_handlers[name] = handler
                tool_prompt = handler.get_tool_instructions()
                if tool_prompt:
                    final_instructions += tool_prompt
            else:
                handler = DynamicToolHandler(cfg, assistant_id, metadata)
                await handler.prepopulate_from_metadata()
                tool_handlers[name] = handler
                tool_prompt = handler.get_tool_instructions()
                if tool_prompt:
                    final_instructions += tool_prompt

    # Initialize models via shared factory
    models_start = time.time()

    if realtime_provider_name is None:
        llm, stt, tts = await asyncio.gather(
            ModelProvider.create_llm(
                llm_provider_name,
                realtime_provider_name,
                llm_config,
                realtime_model_config,
                final_instructions,
            ),
            ModelProvider.create_stt(stt_provider_name, stt_config),
            ModelProvider.create_tts(tts_provider_name, tts_config),
        )
    else:
        llm = await ModelProvider.create_llm(
            llm_provider_name,
            realtime_provider_name,
            llm_config,
            realtime_model_config,
            final_instructions,
        )
        stt, tts = NOT_GIVEN, NOT_GIVEN

    logger.info(f"All models initialized in {time.time() - models_start:.2f}s")

    # Tool Factory
    all_tools = ToolFactory.create_tools(tool_handlers, fetch_handlers)

    # Setup Session
    # Force VAD-based interruption to avoid LiveKit Cloud adaptive interruption
    # which requires agent-gateway.livekit.cloud access.
    turn_handling = {"interruption": {"mode": "vad"}}

    if realtime_provider_name is None:
        session = AgentSession(
            llm=llm,
            stt=stt,
            tts=tts,
            vad=ctx.proc.userdata["vad"],
            preemptive_generation=True,
            turn_handling=turn_handling,  # type: ignore[arg-type]
        )
    else:
        gemini_conn_options = APIConnectOptions(
            max_retry=5, retry_interval=2.0, timeout=15.0
        )
        session = AgentSession(
            llm=llm,
            vad=ctx.proc.userdata["vad"],
            conn_options=SessionConnectOptions(
                llm_conn_options=gemini_conn_options,
                max_unrecoverable_errors=5,
            ),
            turn_handling=turn_handling,  # type: ignore[arg-type]
        )

    @session.on("agent_false_interruption")
    def _on_agent_false_interruption(ev: AgentFalseInterruptionEvent):
        logger.info("false positive interruption, resuming")
        session.generate_reply(instructions=ev.extra_instructions or NOT_GIVEN)

    # Metrics
    usage_collector = metrics.UsageCollector()

    @session.on("metrics_collected")
    def _on_metrics_collected(ev: MetricsCollectedEvent):
        usage_collector.collect(ev.metrics)

    _last_logged_turn = [0]

    @session.on("agent_state_changed")
    def _on_agent_state_changed_metrics(ev):
        if ev.new_state == "listening" and ev.old_state == "speaking":
            _last_logged_turn[0] += 1
            logger.info(
                f"Turn {_last_logged_turn[0]} usage: {usage_collector.get_summary()}"
            )

    async def log_usage():
        summary = usage_collector.get_summary()
        logger.info(f"Usage: {summary}")

    ctx.add_shutdown_callback(log_usage)

    # Transcript Sync
    @session.on("agent_state_changed")
    def _on_state_change(state):
        chat = getattr(session, "chat_ctx", None)
        messages = getattr(chat, "messages", [])
        if messages:
            last = messages[-1]
            role = "Assistant" if last.role == "assistant" else "User"
            content = str(last.content)
            for handler in tool_handlers.values():
                if (
                    not handler.transcript
                    or handler.transcript[-1] != f"{role}: {content}"
                ):
                    asyncio.create_task(handler.add_to_transcript(role, content))

    # Call timing tracking
    call_timing: dict = {"start_time": None, "end_time": None, "disconnect_reason": None}

    # Captured chat items (last-resort fallback)
    captured_items: list[dict] = []

    # SHUTDOWN CALLBACK: WEBHOOKS & PERSISTENCE
    async def shutdown_cleanup():
        logger.info("📞 Web call ending - syncing webhooks...")

        # Compute call timing
        call_timing["end_time"] = datetime.now(timezone.utc)
        call_duration_seconds = 0.0
        if call_timing["start_time"]:
            raw_duration = (call_timing["end_time"] - call_timing["start_time"]).total_seconds()
            # Sanity cap: a call cannot exceed MAX_CALL_DURATION seconds
            call_duration_seconds = round(min(raw_duration, MAX_CALL_DURATION), 2)
            logger.info(
                f"📊 Call duration: {call_duration_seconds}s "
                f"(raw={raw_duration:.2f}s, start={call_timing['start_time'].isoformat()}, "
                f"end={call_timing['end_time'].isoformat()})"
            )
        else:
            # Participant never connected — use elapsed time from entrypoint start as a fallback
            elapsed_fallback = round(time.time() - entrypoint_start, 2)
            # Only charge if at least 5 seconds elapsed (avoid charging for instant failures)
            call_duration_seconds = elapsed_fallback if elapsed_fallback >= 5 else 0.0
            logger.warning(
                f"Call start time was never recorded (participant may not have connected). "
                f"Fallback duration: {call_duration_seconds}s"
            )

        # 2. Transcript, Call Summary, and Call Completion
        history_dict = {}
        if hasattr(session, "history") and hasattr(session.history, "to_dict"):
            try:
                history_dict = session.history.to_dict()
            except Exception:
                logger.warning("Failed to get session.history")
        
        # If history_dict is empty or lacks items, fall back to building it from chat_ctx or captured_items
        if not history_dict or "items" not in history_dict:
            history_items = []
            if hasattr(session, "chat_ctx") and hasattr(session.chat_ctx, "messages"):
                try:
                    messages = getattr(session.chat_ctx, "messages", [])
                    for m in messages:
                        if m.content:
                            role_str = str(m.role).lower()
                            if "user" in role_str: role_str = "user"
                            elif "assistant" in role_str: role_str = "assistant"
                            history_items.append({
                                "id": getattr(m, "id", f"msg_{int(time.time()*1000)}"),
                                "type": "message",
                                "role": role_str,
                                "content": [str(m.content)] if not isinstance(m.content, list) else [str(c) for c in m.content],
                                "interrupted": False
                            })
                except Exception:
                    logger.warning("Failed to get session.chat_ctx")
            
            if not history_items and captured_items:
                for item in captured_items:
                    role_str = item.get("role", "user")
                    content_val = item.get("content", "")
                    content_list = [content_val] if isinstance(content_val, str) else content_val
                    history_items.append({
                        "id": item.get("id", f"msg_{int(time.time()*1000)}"),
                        "type": "message",
                        "role": role_str,
                        "content": content_list,
                        "interrupted": False
                    })
            
            history_dict = {"items": history_items}

        # 1. Tool-specific webhooks — only if call was connected
        tool_tasks = []
        if call_timing.get("start_time") is not None:
            logger.info("Triggering tool webhooks since call connected successfully")
            tool_tasks = [
                h.send_to_webhook(is_final=True, room_name=ctx.room.name, history=history_dict)
                for h in tool_handlers.values()
            ]
        else:
            logger.info("Skipping tool webhooks — call was never connected")

        try:
            fastapi_url = os.getenv("FASTAPI_BASE_URL", "http://localhost:8003")
            api_user = os.getenv("API_USERNAME", "")
            api_pass = os.getenv("API_PASSWORD", "")
            auth = (api_user, api_pass) if api_user and api_pass else None
            async with httpx.AsyncClient(timeout=5.0, auth=auth) as client:
                # Call Completion Webhook
                logger.info(f"➡️ [1/3] call-completion -> {fastapi_url}/webhook")
                try:
                    resp1 = await client.post(
                        f"{fastapi_url}/webhook",
                        json={
                            "room_name": ctx.room.name,
                            "event_type": "call_completed",
                        },
                    )
                    logger.info(f"✅ [1/3] call-completion sent: status={resp1.status_code}")
                except Exception as e:
                    logger.error(f"❌ [1/3] call-completion webhook failed: {e}")

                # Transcript — only if user actually spoke
                if user_has_spoken:
                    logger.info(f"➡️ [2/3] transcript -> {fastapi_url}/transcript/{ctx.room.name}")
                    try:
                        resp2 = await client.post(
                            f"{fastapi_url}/transcript/{ctx.room.name}",
                            json={
                                "room_name": ctx.room.name,
                                "history": history_dict,
                                "captured_at": datetime.now(timezone.utc).isoformat(),
                            },
                        )
                        logger.info(f"✅ [2/3] transcript sent: status={resp2.status_code}")
                    except Exception as e:
                        logger.error(f"❌ [2/3] transcript webhook failed: {e}")
                else:
                    logger.info("⏭️ [2/3] Skipping transcript webhook — user never spoke")

                # Call Summary — always sent so backend can log the call
                logger.info(f"➡️ [3/3] call-summary -> {BACKEND_API_URL}/api/v1/webhooks/call-summary")
                try:
                    resp3 = await client.post(
                        f"{BACKEND_API_URL}/api/v1/webhooks/call-summary",
                        json={
                            "room_name": ctx.room.name,
                            "call_log_id": call_log_id,
                            "history": history_dict,
                            "start_time": call_timing["start_time"].isoformat()
                            if call_timing["start_time"]
                            else None,
                            "end_time": call_timing["end_time"].isoformat()
                            if call_timing["end_time"]
                            else None,
                            "call_duration_seconds": call_duration_seconds or 0.0,
                            "user_has_spoken": user_has_spoken,
                            "disconnect_reason": call_timing["disconnect_reason"],
                            "participant_connected": call_timing["start_time"] is not None,
                        },
                    )
                    logger.info(f"✅ [3/3] call-summary sent: status={resp3.status_code}, response={resp3.text}")
                except Exception as e:
                    logger.error(f"❌ [3/3] call-summary webhook failed: {e}")
        except Exception as e:
            logger.error(f"Persistence setup error: {e}")

        if tool_tasks:
            await asyncio.gather(*tool_tasks, return_exceptions=True)

    ctx.add_shutdown_callback(shutdown_cleanup)

    # Start session and wait for participant concurrently
    session_start_time = time.time()
    participant_task = asyncio.create_task(_wait_for_participant(ctx.room))

    await session.start(
        agent=Assistant(instructions=final_instructions, tools=all_tools),
        room=ctx.room,
        room_input_options=RoomInputOptions(
            close_on_disconnect=True,
            delete_room_on_close=True,
        ),
    )
    logger.info(f"Session started in {time.time() - session_start_time:.2f}s")

    # Ensure participant is connected before greeting
    await participant_task
    call_timing["start_time"] = datetime.now(timezone.utc)
    logger.info(f"📞 Web call start time recorded: {call_timing['start_time'].isoformat()}")
    logger.info(f"✨ Total Boot Time: {time.time() - entrypoint_start:.2f}s")

    # Fire-and-forget greeting
    session.generate_reply(instructions=f"Start by saying: '{custom_first_message}'")

    # Call Safeguards
    last_user_activity = time.time()
    user_has_spoken = False
    call_ended = False

    @session.on("user_input_transcribed")
    def _on_user_activity(ev):
        nonlocal last_user_activity, user_has_spoken
        last_user_activity = time.time()
        user_has_spoken = True
        if ev.is_final:
            logger.info(
                "received user transcript",
                extra={
                    "user_transcript": ev.transcript,
                    "language": ev.language,
                    "transcript_delay": time.time() - ev.created_at,
                },
            )

    @session.on("user_state_changed")
    def _on_user_state_changed(ev):
        nonlocal last_user_activity, user_has_spoken
        if ev.new_state == "speaking":
            last_user_activity = time.time()
            user_has_spoken = True

    # Per-turn capture for shutdown_cleanup history fallback
    @session.on("conversation_item_added")
    def _on_conversation_item_added(ev):
        item = ev.item
        try:
            captured_items.append(item.model_dump())
        except Exception:
            pass
        if item.role == "assistant":
            logger.info(
                "received agent transcript",
                extra={
                    "agent_transcript": item.text_content,
                    "interrupted": item.interrupted,
                    "transcript_delay": time.time() - item.created_at,
                },
            )

    # Handle standard (browser) participant disconnection
    @ctx.room.on("participant_disconnected")
    def _on_participant_disconnected(participant: rtc.RemoteParticipant):
        nonlocal call_ended
        if participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD:
            reason = rtc.DisconnectReason.Name(participant.disconnect_reason or 0)  # type: ignore[arg-type]
            logger.info(f"Web participant disconnected: {participant.identity}, reason: {reason}")
            call_timing["disconnect_reason"] = reason
            call_ended = True
            try:
                ctx.shutdown(reason="participant_disconnected")
            except Exception as e:
                logger.error(f"Failed to shutdown on participant disconnect: {e}")

    async def _watchdog_task():
        """Hard watchdog: unconditionally terminates the call after MAX_CALL_DURATION"""
        call_start = time.time()
        while not call_ended:
            await asyncio.sleep(10)

            elapsed = time.time() - call_start
            inactive = time.time() - last_user_activity

            if elapsed >= MAX_CALL_DURATION:
                logger.warning(
                    f"Hard call limit reached: {elapsed:.0f}s >= {MAX_CALL_DURATION}s. Cutting call."
                )
                try:
                    ctx.shutdown(reason="max_duration_exceeded")
                except Exception as e:
                    logger.error(f"Failed to shutdown on hard timeout: {e}")
                break

            if inactive >= INACTIVITY_TIMEOUT:
                logger.warning(
                    f"Inactivity timeout: {inactive:.0f}s >= {INACTIVITY_TIMEOUT}s. Cutting call."
                )
                try:
                    ctx.shutdown(reason="inactivity_timeout")
                except Exception as e:
                    logger.error(f"Failed to shutdown on inactivity: {e}")
                break

    watchdog = asyncio.create_task(_watchdog_task())

    # Cancel watchdog on normal shutdown
    async def _cancel_watchdog():
        watchdog.cancel()

    ctx.add_shutdown_callback(_cancel_watchdog)


if __name__ == "__main__":
    cli.run_app(
        WorkerOptions(
            entrypoint_fnc=entrypoint,
            prewarm_fnc=prewarm,
            agent_name="hexite-web-caller",
            num_idle_processes=1,
            port=8083,
        )
    )
