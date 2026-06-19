"""Inbound voice agent - handles incoming phone calls"""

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
    APIConnectOptions,
    Agent,
    AgentFalseInterruptionEvent,
    AgentSession,
    AutoSubscribe,
    JobContext,
    JobProcess,
    MetricsCollectedEvent,
    RoomInputOptions,
    RunContext,
    WorkerOptions,
    cli,
    function_tool,
    get_job_context,
    metrics,
)
from livekit.agents.voice.agent_session import SessionConnectOptions
from livekit.plugins import silero
from shared import (
    DEFAULT_INBOUND_PERSONALITY,
    INACTIVITY_TIMEOUT,
    MAX_CALL_DURATION,
    DynamicToolHandler,
    ModelProvider,
    ToolFactory,
    load_all_tools,
)
from shared.gemini_tool_call_fix import apply_gemini_3_1_patch

# Apply Gemini 3.1 class-level patch (safe no-op if already applied or not using Google)
apply_gemini_3_1_patch()

logger = logging.getLogger("livekit.agents.inbound")
load_dotenv(".env", override=True)


# Helper function
async def _wait_for_participant(room: rtc.Room, timeout: float = 10.0):
    """Wait for a remote participant to connect"""
    if room.remote_participants:
        logger.info("Participant already connected")
        return

    logger.info("Waiting for participant to connect...")
    future = asyncio.Future()

    def _on_participant_connected(p: rtc.RemoteParticipant):
        if not future.done():
            future.set_result(None)

    room.on("participant_connected", _on_participant_connected)

    if room.remote_participants:
        if not future.done():
            future.set_result(None)
        return

    try:
        await asyncio.wait_for(future, timeout=timeout)
        logger.info("Participant connection confirmed")
    except asyncio.TimeoutError:
        logger.warning(f"Timeout waiting for participant to connect after {timeout}s")


# Assistant class with end_call function
class Assistant(Agent):
    def __init__(self, instructions: str | None = None, tools: list = None) -> None:
        super().__init__(
            instructions=instructions or DEFAULT_INBOUND_PERSONALITY, tools=tools or []
        )

    @function_tool
    async def end_call(self, ctx: RunContext):
        """Called when the user wants to end the call"""
        await ctx.wait_for_playout()
        logger.info("User requested to end the call")
        goodbye_said = False

        try:
            goodbye_handle = await ctx.session.say(
                "Thank you for calling. Have a great day! Goodbye!",
                allow_interruptions=False,
            )
            await goodbye_handle.wait_for_playout()
            goodbye_said = True
            logger.info("Goodbye message delivered via session.say()")
        except Exception:
            try:
                goodbye_handle = await asyncio.wait_for(
                    ctx.session.generate_reply(
                        instructions="Say a brief, friendly goodbye message like 'Thank you for calling. Have a great day! Goodbye!'",
                    ),
                    timeout=3.0,
                )
                try:
                    await asyncio.wait_for(
                        goodbye_handle.wait_for_playout(), timeout=3.0
                    )
                    goodbye_said = True
                    logger.info("Goodbye message delivered via generate_reply()")
                except asyncio.TimeoutError:
                    logger.warning("Goodbye message playout timeout")
            except Exception as e:
                logger.warning(f"Could not say goodbye: {e}")

        ctx.session.shutdown(drain=True)
        job_ctx = get_job_context()
        if job_ctx:
            logger.info(f"Deleting room: {job_ctx.room.name}")
            await job_ctx.delete_room()


async def _fetch_assistant_config(
    assistant_id: str, assistant_phone_number: str, caller_phone: str
) -> dict | None:
    """Fetch full assistant config from dispatcher backend. Returns None on 404 or error."""
    backend_url = os.getenv("BACKEND_BASE_URL", "http://localhost:8000")
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            resp = await client.post(
                f"{backend_url}/api/v1/phone/make_inbound_call",
                json={
                    "phoneNumber": caller_phone,
                    "fromPhoneNumber": assistant_phone_number,
                    "selectedAssistant": assistant_id,
                },
            )
            if resp.status_code == 201:
                logger.info(f"payload:{resp.json().get('config', {})}")
                return resp.json().get("config", {})
    except Exception as e:
        logger.warning(f"Could not fetch assistant config for {assistant_id}: {e}")
    return None


async def _fetch_caller_override(assistant_id: str, caller_phone: str) -> dict | None:
    """Fetch per-caller override from dispatcher backend. Returns None on 404 or error."""
    phone_key = caller_phone.replace("+", "").replace("-", "")
    backend_url = os.getenv("FASTAPI_BASE_URL", "http://localhost:8000")
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            resp = await client.get(
                f"{backend_url}/caller-override/{assistant_id}/{phone_key}"
            )
            if resp.status_code == 200:
                return resp.json().get("override", {})
    except Exception as e:
        logger.warning(f"Could not fetch caller override for {caller_phone}: {e}")
    return None


def prewarm(proc: JobProcess):
    proc.userdata["vad"] = silero.VAD.load()


async def entrypoint(ctx: JobContext):
    entrypoint_start = time.time()
    ctx.log_context_fields = {"room": ctx.room.name}

    # Connect first
    connect_start = time.time()
    await ctx.connect(auto_subscribe=AutoSubscribe.AUDIO_ONLY)
    logger.info(f"Connection established in {time.time() - connect_start:.2f}s")

    # Wait for SIP participant BEFORE model init so we can extract caller phone
    # and fetch per-caller config before choosing LLM/STT/TTS settings.
    # (SIP participant is already in the room by the time the agent joins — usually instant.)
    await _wait_for_participant(ctx.room)

    # Extract caller phone early — needed for per-caller config lookup before model init
    caller_phone: str | None = None
    for p in ctx.room.remote_participants.values():
        if p.kind == rtc.ParticipantKind.PARTICIPANT_KIND_SIP:
            caller_phone = p.attributes.get("sip.phoneNumber", "") or None
            if caller_phone:
                logger.info(f"Inbound caller phone: {caller_phone}")
            break

    # --- Metadata loading (3-layer merge: job → assistant config → caller override) ---
    metadata_start = time.time()
    metadata: dict = {}

    # Layer 1: job metadata from RoomAgentDispatch (highest precedence for dispatch-level config)
    raw_meta = ctx.job.metadata or "{}"
    try:
        job_meta = json.loads(raw_meta) if isinstance(raw_meta, str) else raw_meta
        if job_meta:
            metadata = {**job_meta}
            logger.info("📦 Loaded metadata from job dispatch")
    except Exception as e:
        logger.warning(f"Failed to parse job metadata: {e}")

    # Layer 1b: room metadata fallback (for older dispatch rules without job metadata)
    if not metadata:
        room_meta_str = ctx.room.metadata or "{}"
        try:
            room_meta = (
                json.loads(room_meta_str)
                if isinstance(room_meta_str, str)
                else room_meta_str
            )
            if "agent_metadata" in room_meta:
                metadata = room_meta["agent_metadata"]
                logger.info("📦 Loaded metadata from room configuration")
            elif room_meta:
                metadata = room_meta
                logger.info("📦 Loaded metadata from room (fallback)")
        except Exception as e:
            logger.warning(f"Failed to parse room metadata: {e}")

    # Layer 2 + 3: Fetch assistant config and caller override concurrently.
    # Also start tool loading in parallel (only needs assistant_id from dispatch metadata).
    assistant_id_from_dispatch = metadata.get("assistant_id")
    assistant_phone_number = metadata.get("phone_number")
    if assistant_id_from_dispatch:
        # Fire all HTTP requests concurrently
        config_task = asyncio.create_task(
            _fetch_assistant_config(
                assistant_id_from_dispatch, assistant_phone_number, caller_phone
            )
        )
        override_task = (
            asyncio.create_task(
                _fetch_caller_override(assistant_id_from_dispatch, caller_phone)
            )
            if caller_phone
            else None
        )
        tools_task = asyncio.create_task(load_all_tools(assistant_id_from_dispatch))

        # Apply results in precedence order: assistant config, then caller override
        assistant_cfg = await config_task
        if assistant_cfg:
            metadata = {**metadata, **assistant_cfg}
            logger.info(
                f"📦 Loaded assistant config for {assistant_id_from_dispatch} ({list(assistant_cfg.keys())})"
            )
        else:
            logger.debug(
                f"No assistant config found for {assistant_id_from_dispatch}, using dispatch defaults"
            )

        if override_task:
            caller_override = await override_task
            if caller_override:
                metadata = {**metadata, **caller_override}
                logger.info(f"📦 Loaded caller override for {caller_phone}")

        tools_data = await tools_task
    else:
        tools_data = []

    logger.info(f"Metadata parsed in {time.time() - metadata_start:.2f}s")

    # Handle nested config if present (from some dispatchers)
    if "config" in metadata and isinstance(metadata["config"], dict):
        logger.info("📦 Merging nested config into metadata")
        config_data = metadata.pop("config")
        metadata = {**config_data, **metadata}

    # Get dynamic parameters
    # Use caller_phone extracted from SIP participant above; fall back to metadata field
    phone_number = caller_phone or metadata.get("phone_number")
    custom_instructions = metadata.get("instructions") or metadata.get("system_prompt")
    # custom_first_message: caller override key is "custom_first_message", assistant config key is "first_message"
    custom_first_message = (
        metadata.get("custom_first_message")
        or metadata.get("first_message")
        or "Hello! Thank you for calling. How can I help you?"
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
    knowledgebase_content = metadata.get("knowledgebase_content")
    call_log_id = metadata.get("call_log_id")

    # Merge instructions (Personality + Metadata + Tools)
    final_instructions = DEFAULT_INBOUND_PERSONALITY
    if custom_instructions:
        final_instructions += (
            f"\n\nAdditional contexts and instructions:\n{custom_instructions}"
        )
    if knowledgebase_content:
        logger.info(
            f"📚 Knowledge base found ({len(knowledgebase_content)} chars), injecting into instructions"
        )
        final_instructions += f"\n\n## Knowledge Base\nUse the following information to answer user questions:\n\n{knowledgebase_content}"

    # Process pre-fetched tools
    tool_handlers = {}
    for cfg in tools_data:
        name = cfg.get("toolName")
        if name:
            handler = DynamicToolHandler(cfg, assistant_id or assistant_id_from_dispatch, metadata)
            await handler.prepopulate_from_metadata()
            tool_handlers[name] = handler
            # Merge tool prompts into final instructions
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
        stt, tts = None, None

    logger.info(f"All models initialized in {time.time() - models_start:.2f}s")

    # Tool Factory
    all_tools = ToolFactory.create_tools(tool_handlers)

    # Setup Session
    if realtime_provider_name is None:
        session = AgentSession(
            llm=llm,
            stt=stt,
            tts=tts,
            vad=ctx.proc.userdata["vad"],
            preemptive_generation=True,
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
        )

    @session.on("agent_false_interruption")
    def _on_agent_false_interruption(ev: AgentFalseInterruptionEvent):
        logger.info("false positive interruption, resuming")
        session.generate_reply(instructions=ev.extra_instructions or NOT_GIVEN)

    # Metrics
    usage_collector = metrics.UsageCollector()

    @session.on("metrics_collected")
    def _on_metrics_collected(ev: MetricsCollectedEvent):
        metrics.log_metrics(ev.metrics)
        usage_collector.collect(ev.metrics)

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

    # Call timing tracking (mutable dict so shutdown_cleanup closure can read updates)
    call_timing = {"start_time": None, "end_time": None, "connected": True}

    # SHUTDOWN CALLBACK: WEBHOOKS & PERSISTENCE
    async def shutdown_cleanup():
        logger.info("📞 Call ending - syncing webhooks...")

        # Compute call timing
        call_timing["end_time"] = datetime.now(timezone.utc)
        call_duration_seconds = None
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
            logger.warning(
                "Call start time was never recorded (participant may not have connected)"
            )
        # 1. Tool-specific webhooks - trigger IMMEDIATELY to avoid timeouts or aborts on abrupt hang-ups
        tool_tasks = [h.send_to_webhook(is_final=True, session=session) for h in tool_handlers.values()]
        if tool_tasks:
            logger.info(f"🚀 Sending {len(tool_tasks)} tool-specific webhooks immediately...")
            await asyncio.gather(*tool_tasks, return_exceptions=True)
 
        # 2. Transcript and Call Completion
        try:
            # Use session.history.to_dict() if available, fallback to chat_ctx
            if hasattr(session, "history") and hasattr(session.history, "to_dict"):
                history_items = session.history.to_dict().get("items", [])
                logger.info(f"📊 Captured {len(history_items)} history items from session.history")
            elif hasattr(session, "chat_ctx") and hasattr(session.chat_ctx, "messages"):
                chat_ctx = session.chat_ctx
                history_items = []
                for m in chat_ctx.messages:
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
                logger.info(f"📊 Captured {len(history_items)} history items from session.chat_ctx")
            else:
                logger.warning("⚠️ Could not find session.history or session.chat_ctx")
                history_items = []

            # 🆕 Dynamic injection of dynamically collected tool parameters to history_items so backend saves it
            for h in tool_handlers.values():
                if hasattr(h, "collected_data") and h.collected_data:
                    # Clean up metadata fields
                    clean_collected = {k: v for k, v in h.collected_data.items() if k not in ["chat_logs", "chatLogs", "transcript"]}
                    if clean_collected:
                        logger.info(f"Injecting collected tool parameters into history: {clean_collected}")
                        history_items.append({
                            "id": f"collected_tool_{int(time.time()*1000)}",
                            "type": "function_call",
                            "name": h.tool_name,
                            "arguments": json.dumps(clean_collected),
                            "role": "tool"
                        })
            # Write to temp file for debugging since terminal is not working
            try:
                with open("./debug_history.json", "w") as f:
                    json.dump({
                        "session_type": str(type(session)),
                        "has_chat_ctx": hasattr(session, "chat_ctx"),
                        "history_count": len(history_items),
                        "history": history_items,
                        "metadata": metadata
                    }, f, indent=2)
                logger.info("DEBUG: Wrote history to d:/newfixed/debug_history.json")
            except Exception as e:
                logger.error(f"DEBUG: Failed to write debug file: {e}")
 
            # Always send summary to update duration/status, even if history is empty
            fastapi_url = os.getenv("FASTAPI_BASE_URL", "http://localhost:8003")
            async with httpx.AsyncClient(timeout=5.0) as client:
                # Transcript (only if there are messages)
                if history_items:
                    await client.post(
                        f"{fastapi_url}/transcript/{ctx.room.name}",
                        json={
                            "room_name": ctx.room.name,
                            "history": {"items": history_items},
                            "captured_at": datetime.now(timezone.utc).isoformat(),
                        },
                    )
                
                # Call Summary Hook (Always)
                await client.post(
                    "http://localhost:8000/api/v1/webhooks/call-summary",
                    json={
                        "room_name": ctx.room.name,
                        "history": {"items": history_items},
                        "start_time": (call_timing["start_time"] or datetime.now(timezone.utc)).isoformat(),
                        "end_time": (call_timing["end_time"] or datetime.now(timezone.utc)).isoformat(),
                        "call_duration_seconds": call_duration_seconds or 0,
                        "call_log_id": call_log_id,
                        "type": "inbound",
                        "participant_connected": True,
                    },
                )
                # Call Completion Webhook
                await client.post(
                    f"{fastapi_url}/webhook",
                    json={
                        "room_name": ctx.room.name,
                        "event_type": "call_completed",
                    },
                )
        except Exception as e:
            logger.error(f"Persistence error: {e}")

    ctx.add_shutdown_callback(shutdown_cleanup)

    # Start Session
    session_start_time = time.time()
    # Set start_time immediately for inbound as participant is already here
    if not call_timing["start_time"]:
        call_timing["start_time"] = datetime.now(timezone.utc)
        logger.info(f"📞 Inbound call start time recorded: {call_timing['start_time'].isoformat()}")

    await session.start(
        agent=Assistant(instructions=final_instructions, tools=all_tools),
        room=ctx.room,
        room_input_options=RoomInputOptions(
            close_on_disconnect=True,
            delete_room_on_close=True,
        ),
    )
    logger.info(f"Session started in {time.time() - session_start_time:.2f}s")

    # Pre-populate caller phone into tool handlers (participant + phone already extracted above)
    if phone_number:
        for handler in tool_handlers.values():
            params = handler.tool_config.get("parameters", {})
            for param_name in params:
                if param_name.lower() in ("phone_number", "phonenumber", "phone"):
                    if param_name not in handler.collected_data:
                        handler.collected_data[param_name] = phone_number

    # Greet (participant already connected — wait was done before model init)
    logger.info(f"✨ Total Boot Time: {time.time() - entrypoint_start:.2f}s")

    # Fire-and-forget greeting — generate_reply returns a SpeechHandle, not a coroutine
    session.generate_reply(
        instructions=f"Start by saying: '{custom_first_message}'"
    )

    # Call Safeguards
    last_user_activity = time.time()
    call_ended = False

    @session.on("user_input_transcribed")
    def _on_user_activity(ev):
        nonlocal last_user_activity
        last_user_activity = time.time()

    # Handle SIP participant disconnection
    @ctx.room.on("participant_disconnected")
    def _on_participant_disconnected(participant: rtc.RemoteParticipant):
        nonlocal call_ended
        if participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_SIP:
            logger.info(f"SIP participant disconnected: {participant.identity}")
            call_ended = True
            ctx.delete_room()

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
                    await ctx.delete_room()
                except Exception as e:
                    logger.error(f"Failed to delete room on hard timeout: {e}")
                break

            if inactive >= INACTIVITY_TIMEOUT:
                logger.warning(
                    f"Inactivity timeout: {inactive:.0f}s >= {INACTIVITY_TIMEOUT}s. Cutting call."
                )
                try:
                    await ctx.delete_room()
                except Exception as e:
                    logger.error(f"Failed to delete room on inactivity: {e}")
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
            agent_name="inbound-agent",
            num_idle_processes=1,
            port=8081,
        )
    )
