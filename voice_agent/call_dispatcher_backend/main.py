"""
Call Dispatcher Backend - UPDATED FOR STABILITY
"""
import base64
import json
import logging
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional
from uuid import uuid4

import pymupdf4llm
from dotenv import load_dotenv
from fastapi import BackgroundTasks, Depends, FastAPI, Header, HTTPException, status
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.middleware.cors import CORSMiddleware
from livekit import api
from livekit.api import AccessToken, RoomAgentDispatch, RoomConfiguration, VideoGrants
import datetime as dt
from pydantic import BaseModel, Field, validator

# Load environment variables
_ = load_dotenv()

# E.164 phone number regex pattern
E164_PATTERN = re.compile(r"^\+[1-9]\d{1,14}$")

app = FastAPI(
    title="Telephony Call Dispatcher",
    description="API for dispatching phone calls through LiveKit",
    version="1.0.0",
)

# HTTP Basic Auth scheme (shows Username/Password fields in Swagger UI)
basic_scheme = HTTPBasic()


class CallRequest(BaseModel):
    user_id: Optional[str] = Field(None, description="user_id")
    phone_number: str = Field(
        ...,
        description="Phone number in E.164 format (+ followed by country code and number, up to 15 digits total). "
        "See: https://www.twilio.com/docs/glossary/what-e164",
        examples=["+1234567890", "+441234567890", "+919876543210", "+8613912345678"],
        pattern=r"^\+[1-9]\d{1,14}$",
    )
    outbound_trunk_id: str = Field(
        ...,
        description="Outbound trunk ID to use for the call",
        examples=["trunk1", "trunk2", "trunk3"],
    )
    from_phone_number: Optional[str] = Field(
        None,
        description="From phone number in E.164 format",
        pattern=r"^\+[1-9]\d{1,14}$",
    )

    instructions: Optional[str] = Field(
        None, description="Custom instructions for the AI agent"
    )

    first_message: Optional[str] = Field(
        None, description="Custom first message the agent should say"
    )
    realtime_provider_name: Optional[str] = Field(
        None, description="realtime_provider_name"
    )
    llm_provider_name: Optional[str] = Field(None, description="llm_provider_name")
    stt_provider_name: Optional[str] = Field(None, description="stt_provider_name")
    tts_provider_name: Optional[str] = Field(None, description="tts_provider_name")
    llm_config: Optional[Dict[str, Any]] = Field(None, description="llm_config")
    realtime_model_config: Optional[Dict[str, Any]] = Field(
        None, description="realtime_model_config"
    )
    stt_config: Optional[Dict[str, Any]] = Field(None, description="stt_config")
    tts_config: Optional[Dict[str, Any]] = Field(None, description="tts_config")
    sip_headers: Optional[Dict[str, str]] = Field(
        None,
        description="Optional SIP headers to include in the INVITE request. Required for some providers like Telecimi.",
        examples=[{"X-Provider-Username": "username"}],
    )
    assistant_id: Optional[str] = Field(
        None, description="Assistant ID for webhook routing and tool configuration"
    )

    webhook_url: Optional[str] = Field(
        None, description="Backend webhook URL to send collected data"
    )

    # 🆕 ADD FLEXIBLE METADATA FIELD
    metadata: Optional[Dict[str, Any]] = Field(
        None,
        description="Additional metadata for tool pre-population (e.g., name, email, company, etc.)",
    )
    knowledgebase_file_path: Optional[List[str]] = Field(
        None,
        description="Path to knowledgebase file for agent",
    )

    @validator("phone_number")
    def validate_e164_format(cls, v):
        """Validate that phone number follows E.164 format"""
        if not E164_PATTERN.match(v):
            raise ValueError(
                "Phone number must be in E.164 format: + followed by country code and number (1-15 digits total). "
                "Examples: +1234567890, +441234567890. "
                "Learn more: https://www.twilio.com/docs/glossary/what-e164"
            )
        return v

    class Config:
        json_schema_extra = {
            "example": {
                "phone_number": "+1234567890",
                "outbound_trunk_id": "trunk1",
                "instructions": "You are a friendly customer service agent",
                "first_message": "Hello! How can I help you today?",
                "assistant_id": "016208c6-99c1-4dba-935c-3e6256f60785",
                "webhook_url": "https://webhook.site/your-unique-id",
                "metadata": {
                    "name": "John Doe",
                    "email": "john@example.com",
                    "company": "Acme Corp",
                },
            },
            "description": "Request body for initiating a phone call with custom agent behavior and metadata pre-population",
        }


class SIPDetails(BaseModel):
    participant_id: str
    participant_identity: str
    room_name: str
    sip_call_id: str
    phone_number: str
    sip_status: str = "initiated"
    created_at: datetime = datetime.now()


class DispatchDetails(BaseModel):
    id: str
    agent_name: str
    phone_number: str
    created: datetime = datetime.now()
    dispatch_status: str = "active"


class CallResponse(BaseModel):
    success: bool = Field(description="Whether the call was successfully initiated")
    room_name: str = Field(description="LiveKit room name for this call")
    phone_number: str = Field(description="Phone number that was called")
    sip_details: Dict[str, Any] = Field(description="SIP participant details")
    dispatch: Dict[str, Any] = Field(description="Agent dispatch details")

    class Config:
        json_schema_extra = {
            "example": {
                "success": True,
                "room_name": "sip-a1b2c3d4",
                "phone_number": "+1234567890",
                "sip_details": {
                    "participant_id": "PA_12345",
                    "participant_identity": "phone_user",
                    "room_name": "sip-a1b2c3d4",
                    "sip_call_id": "call_67890",
                    "phone_number": "+1234567890",
                    "sip_status": "initiated",
                },
                "dispatch": {
                    "id": "dispatch_12345",
                    "agent_name": "hexite-outbound-caller",
                    "phone_number": "+1234567890",
                    "dispatch_status": "active",
                },
            }
        }


class HangupResponse(BaseModel):
    message: str = Field(description="Confirmation message for hangup action")
    room_name: str = Field(description="Name of the room that was deleted")
    timestamp: str = Field(description="Timestamp when the hangup occurred")

    class Config:
        json_schema_extra = {
            "example": {
                "message": "Call ended successfully",
                "room_name": "sip-a1b2c3d4",
                "timestamp": "2025-09-25T10:30:00Z",
            }
        }


class ErrorResponse(BaseModel):
    detail: str = Field(description="Error message describing what went wrong")

    class Config:
        json_schema_extra = {"example": {"detail": "Phone number is required"}}


class TranscriptRequest(BaseModel):
    room_name: str
    history: Dict[str, Any]  # Raw history structure from session.history.to_dict()
    captured_at: str


class WebhookDataResponse(BaseModel):
    room_name: str
    event_type: str
    webhook_timestamp: str
    transcript: Optional[Dict[str, Any]] = None
    room_info: Dict[str, Any]
    participants: list[Dict[str, Any]]
    metadata: Optional[Dict[str, Any]] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    call_duration: Optional[float] = None


def sip_parser(sip_details: str, phone_number: str) -> dict:
    parsed = {}
    for line in sip_details.strip().split("\n"):
        if ": " in line:
            key, value = line.split(": ", 1)
            parsed[key.strip()] = value.strip().strip('"')

    return SIPDetails(**parsed, phone_number=phone_number).model_dump()


def dispatch_parser(dispatch: str, phone_number: str) -> dict:
    parsed = {}
    for line in dispatch.strip().split("\n"):
        if ": " in line:
            key, value = line.split(": ", 1)
            parsed[key.strip()] = value.strip().strip('"')

    return DispatchDetails(**parsed, phone_number=phone_number).model_dump()


# Global variable to track current active room
current_active_room = None

# Set up logging
logger = logging.getLogger("make-call")
logger.setLevel(logging.INFO)

# Add console handler to make logs visible
console_handler = logging.StreamHandler()
console_handler.setLevel(logging.INFO)
formatter = logging.Formatter("%(asctime)s - %(name)s - %(levelname)s - %(message)s")
console_handler.setFormatter(formatter)
logger.addHandler(console_handler)

# Configuration
agent_name = "hexite-outbound-caller"
web_agent_name = "hexite-web-caller"
outbound_trunk_id = os.getenv("SIP_OUTBOUND_TRUNK_ID", "")
lk_url = os.getenv("LIVEKIT_URL", "")
lk_public_url = os.getenv("LIVEKIT_PUBLIC_URL", lk_url)
lk_api_secret = os.getenv("LIVEKIT_API_SECRET", "")
lk_api_key = os.getenv("LIVEKIT_API_KEY", "")
main_server_url_cfg = os.getenv("NESTJS_SERVER_URL", "http://127.0.0.1:8000")

# In-memory storage for transcripts and webhooks
# Using dictionaries to temporarily hold data until retrieved or combined
transcript_buffer: Dict[str, Dict[str, Any]] = {}
webhook_buffer: Dict[str, Dict[str, Any]] = {}
TTL_SECONDS = 3600  # 1 hour for cleanup

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # <-- allow all origins
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def cleanup_expired_data():
    """Cleanup expired in-memory data periodically"""
    now = datetime.now(timezone.utc)

    # Cleanup transcripts
    expired_transcripts = [
        room
        for room, data in transcript_buffer.items()
        if (now - datetime.fromisoformat(data["created_at"])).total_seconds()
        > TTL_SECONDS
    ]
    for room in expired_transcripts:
        del transcript_buffer[room]

    # Cleanup webhooks
    expired_webhooks = [
        room
        for room, data in webhook_buffer.items()
        if (now - datetime.fromisoformat(data["created_at"])).total_seconds()
        > TTL_SECONDS
    ]
    for room in expired_webhooks:
        del webhook_buffer[room]

    if expired_transcripts or expired_webhooks:
        logger.info(
            f"Cleaned up {len(expired_transcripts)} transcripts and {len(expired_webhooks)} webhooks from memory."
        )


import httpx


async def verify_basic_auth(
    authorization: Optional[str] = Header(None),
) -> str:
    """
    Validate Authentication against the NestJS auth server.
    Supports both:
        1. Authorization: Basic <base64(email:password)>
        2. Authorization: Bearer <jwt_token>
    """
    if not authorization:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authorization header is missing",
            headers={"WWW-Authenticate": "Basic"},
        )

    auth_type, credentials = (
        authorization.split(" ", 1) if " " in authorization else (None, None)
    )

    if auth_type == "Basic":
        try:
            decoded = base64.b64decode(credentials).decode("utf-8")
            email, password = decoded.split(":", 1)
        except Exception:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid Basic Auth format",
            )

        signin_url = f"{main_server_url_cfg}/api/v1/auth/signin"
        payload = {"email": email, "password": password}
        
    elif auth_type == "Bearer":
        # Validate JWT by calling the NestJS profile endpoint
        signin_url = f"{main_server_url_cfg}/api/v1/auth/profile"
        payload = {} # GET request usually, but let's check NestJS
        
    else:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unsupported authentication type. Use Basic or Bearer.",
        )

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            if auth_type == "Basic":
                resp = await client.post(signin_url, json=payload)
            else:
                resp = await client.get(signin_url, headers={"Authorization": authorization})
                
    except httpx.RequestError as exc:
        logger.error(f"Auth server unreachable: {exc}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication service is unavailable.",
        )

    if resp.status_code == 200:
        data = resp.json()
        # Extract email from response data if available
        user_email = "authenticated_user"
        if auth_type == "Basic":
             user_email = data.get("data", {}).get("user", {}).get("email", email)
        else:
             user_email = data.get("data", {}).get("user", {}).get("email", "jwt_user")
             
        logger.info(f"Auth: accepted for {user_email}")
        return user_email

    logger.warning(
        f"Auth failed: NestJS returned {resp.status_code}"
    )
    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid credentials or token",
        headers={"WWW-Authenticate": "Basic"},
    )


async def notify_call_completed(room_name: str, webhook_data: Dict[str, Any]):
    """Internal callback for call completion notification - forwards to main server"""
    logger.info(f"DEBUG: Processing call completion for room {room_name}")
    logger.info(f"DEBUG: Webhook data keys: {list(webhook_data.keys())}")
    
    # 1. Extract timing data
    call_duration = webhook_data.get("call_duration")
    if call_duration is None:
        call_duration = webhook_data.get("call_duration_seconds")
    if call_duration is None:
        call_duration = 0.0
    
    logger.info(f"DEBUG: Calculated call_duration={call_duration} (type={type(call_duration)})")
        
    start_time = webhook_data.get("start_time") or webhook_data.get("call_start_time")
    end_time = webhook_data.get("end_time") or webhook_data.get("call_end_time")
    
    # 2. Prepare payload for NestJS server (CallSummaryDto schema)
    payload = {
        "room_name": room_name,
        "history": webhook_data.get("transcript", {}).get("history", {"items": []}),
        "captured_at": webhook_data.get("webhook_timestamp"),
        "start_time": start_time or datetime.now(timezone.utc).isoformat(),
        "end_time": end_time or datetime.now(timezone.utc).isoformat(),
        "call_duration_seconds": float(call_duration)
    }
    
    # 3. Handle potential missing history
    if not payload["history"] or not payload["history"].get("items"):
        # Take it from buffered data if available and not yet cleared (though it should be in transcript by now)
        logger.debug(f"History empty in webhook data for {room_name}, checking if we have cached transcript")

    # 4. Forward to NestJS server
    webhook_endpoint = f"{main_server_url_cfg}/api/v1/webhooks/call-summary"
    
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.post(webhook_endpoint, json=payload)
            if response.status_code in (200, 201):
                logger.info(f"✅ Successfully forwarded call summary for {room_name} to main server")
            else:
                logger.error(f"❌ Failed to forward call summary for {room_name}: {response.status_code} - {response.text}")
    except Exception as e:
        logger.error(f"❌ Error forwarding call summary: {e}")



@app.on_event("startup")
async def startup_event():
    """Validate configuration on startup"""
    missing_vars = []
    if not lk_url:
        missing_vars.append("LIVEKIT_URL")
    if not lk_api_secret:
        missing_vars.append("LIVEKIT_API_SECRET")
    if not lk_api_key:
        missing_vars.append("LIVEKIT_API_KEY")
    if not outbound_trunk_id:
        missing_vars.append("SIP_OUTBOUND_TRUNK_ID")

    if missing_vars:
        logger.error(
            f"Missing required environment variables: {', '.join(missing_vars)}"
        )
        raise RuntimeError(
            f"Missing required environment variables: {', '.join(missing_vars)}"
        )

    logger.info("Call dispatcher backend started successfully")


@app.get(
    "/health",
    summary="Health Check",
    description="Check if the service is running and healthy. Returns service status and timestamp.",
)
async def health_check():
    """Health check endpoint - returns service status and current timestamp"""
    return {
        "status": "healthy",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "service": "telephony-call-dispatcher",
        "version": "1.0.0",
    }


async def make_call(
    metadata, room_name, phone_number, outbound_trunk_id, sip_headers=None
):
    """Create a dispatch and add a SIP participant to call the phone number"""
    if not phone_number:
        raise HTTPException(status_code=400, detail="Phone number is required")

    lkapi = api.LiveKitAPI(
        api_secret=lk_api_secret,
        api_key=lk_api_key,
        url=lk_url,
    )

    try:
        logger.info(f"Creating dispatch for agent {agent_name} in room {room_name}")
        logger.info(f"Metadata: {metadata}")
        dispatch = await lkapi.agent_dispatch.create_dispatch(
            api.CreateAgentDispatchRequest(
                agent_name=agent_name, room=room_name, metadata=metadata
            )
        )
        logger.info(f"Created dispatch: {dispatch}")
        logger.info(f"Dialing {phone_number} to room {room_name}")

    except Exception as e:
        await lkapi.aclose()
        logger.error(f"Error dispatching the agent to room: {e}")
        raise HTTPException(
            status_code=400,
            detail=f"Error occurred while dispatching the agent to room: {e}",
        )

    try:
        logger.info(sip_headers)
        sip_participant = await lkapi.sip.create_sip_participant(
            api.CreateSIPParticipantRequest(
                room_name=room_name,
                sip_trunk_id=outbound_trunk_id,
                sip_call_to=phone_number,
                participant_identity="phone_user",
                participant_metadata=metadata,
                headers=sip_headers,
            )
        )
        logger.info(f"Created SIP participant: {sip_participant}")
        await lkapi.aclose()
        return sip_participant, dispatch

    except Exception as e:
        await lkapi.aclose()
        logger.error(f"Error creating SIP participant: {e}")
        raise HTTPException(
            status_code=400,
            detail=f"Error occurred while creating SIP participant: {e}",
        )


@app.post(
    "/make_call",
    response_model=CallResponse,
    responses={
        200: {"description": "Call successfully initiated", "model": CallResponse},
        400: {
            "description": "Bad Request - Invalid phone number format or missing required fields",
            "model": ErrorResponse,
        },
        401: {
            "description": "Unauthorized — missing or invalid Basic Auth credentials (email:password)",
            "model": ErrorResponse,
        },
        500: {
            "description": "Internal Server Error - Failed to initiate call",
            "model": ErrorResponse,
        },
    },
    summary="Initiate Outbound Phone Call",
)
async def make_call_endpoint(
    request: CallRequest,
    _caller: str = Depends(verify_basic_auth),
):
    """Endpoint to initiate a call to the provided phone number"""
    # Extract parameters from request
    outbound_trunk_id = request.outbound_trunk_id
    phone_number = request.phone_number
    instructions = request.instructions
    first_message = request.first_message
    realtime_provider_name = request.realtime_provider_name
    llm_provider_name = request.llm_provider_name
    stt_provider_name = request.stt_provider_name
    tts_provider_name = request.tts_provider_name
    realtime_model_config = request.realtime_model_config
    llm_config = request.llm_config
    stt_config = request.stt_config
    tts_config = request.tts_config
    assistant_id = request.assistant_id
    webhook_url = request.webhook_url
    user_id = request.user_id
    custom_metadata = request.metadata or {}  # 🆕 Extract custom metadata
    knowledgebase_file_path = request.knowledgebase_file_path or []
    sip_headers = request.sip_headers

    if not phone_number:
        raise HTTPException(status_code=400, detail="Phone number is required")

    if not E164_PATTERN.match(phone_number):
        raise HTTPException(
            status_code=400,
            detail="Phone number must be in E.164 format: + followed by country code and number (1-15 digits total). "
            "Examples: +1234567890, +441234567890. "
            "Learn more: https://www.twilio.com/docs/glossary/what-e164",
        )

    try:
        # 🆕 Create base metadata for the call
        base_metadata = {
            "outbound_trunk_id": outbound_trunk_id,
            "phone_number": phone_number,
            "call_type": "outbound",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "instructions": instructions,
            "first_message": first_message,
            "realtime_provider_name": realtime_provider_name,
            "llm_provider_name": llm_provider_name,
            "stt_provider_name": stt_provider_name,
            "tts_provider_name": tts_provider_name,
            "realtime_model_config": realtime_model_config,
            "llm_config": llm_config,
            "stt_config": stt_config,
            "tts_config": tts_config,
            "assistant_id": assistant_id,
            "webhook_url": webhook_url,
            "user_id": user_id,
        }

        # 🆕 Process knowledgebase files if provided
        concatenated_content = ""
        if knowledgebase_file_path:
            logger.info(
                f"📚 Processing {len(knowledgebase_file_path)} knowledgebase file(s)"
            )
            for path in knowledgebase_file_path:
                try:
                    markdown_content = pymupdf4llm.to_markdown(path)
                    if isinstance(markdown_content, str):
                        concatenated_content += markdown_content + "\n\n"
                    else:
                        concatenated_content += str(markdown_content) + "\n\n"
                    logger.info(f"✅ Successfully processed: {path}")
                except Exception as e:
                    logger.error(f"❌ Failed to process {path}: {str(e)}")

            if concatenated_content:
                logger.info(
                    f"📄 Total knowledgebase content length: {len(concatenated_content)} characters"
                )

        # 🆕 MERGE CUSTOM METADATA - This allows pre-population of tool parameters
        metadata = {**base_metadata, **custom_metadata}

        # Add concatenated knowledgebase content to metadata if available
        if concatenated_content:
            metadata["knowledgebase_content"] = concatenated_content

        # Log the metadata for debugging
        logger.info("=============================================")
        logger.info(f"📞 Initiating call with metadata:")
        logger.info(f"📱 Phone: {phone_number}")
        logger.info(f"🆔 Assistant ID: {assistant_id}")
        logger.info(f"🔗 Webhook URL: {webhook_url}")

        # Log custom metadata if present
        if custom_metadata:
            logger.info("🎯 Custom metadata for tool pre-population:")
            for key, value in custom_metadata.items():
                logger.info(f"   • {key}: {value}")

        logger.info("=============================================")

        # Generate unique room name
        room_name = f"sip-{str(uuid4().hex[:8])}"

        # Track the current active room globally
        global current_active_room
        current_active_room = room_name

        # Make the call with merged metadata
        sip_details, dispatch = await make_call(
            json.dumps(metadata),
            room_name,
            phone_number,
            outbound_trunk_id,
            sip_headers,
        )

        logger.info(
            f"✅ Successfully initiated call to {phone_number} in room {room_name}"
        )

        return {
            "success": True,
            "room_name": room_name,
            "phone_number": phone_number,
            "sip_details": sip_parser(str(sip_details), phone_number),
            "dispatch": dispatch_parser(str(dispatch), phone_number),
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Failed to initiate call to {phone_number}: {e}")
        raise HTTPException(
            status_code=500, detail=f"Failed to initiate the call: {str(e)}"
        )


# ── Web Call Models & Endpoint ────────────────────────────────────────


class WebCallRequest(BaseModel):
    user_id: Optional[str] = Field(None, description="User ID")
    assistant_id: Optional[str] = Field(
        None, description="Assistant ID for webhook routing and tool configuration"
    )
    instructions: Optional[str] = Field(
        None, description="Custom instructions for the AI agent"
    )
    first_message: Optional[str] = Field(
        None, description="Custom first message the agent should say"
    )
    realtime_provider_name: Optional[str] = Field(None)
    llm_provider_name: Optional[str] = Field(None)
    stt_provider_name: Optional[str] = Field(None)
    tts_provider_name: Optional[str] = Field(None)
    llm_config: Optional[Dict[str, Any]] = Field(None)
    realtime_model_config: Optional[Dict[str, Any]] = Field(None)
    stt_config: Optional[Dict[str, Any]] = Field(None)
    tts_config: Optional[Dict[str, Any]] = Field(None)
    webhook_url: Optional[str] = Field(None)
    metadata: Optional[Dict[str, Any]] = Field(
        None,
        description="Additional metadata for tool pre-population",
    )
    knowledgebase_file_path: Optional[List[str]] = Field(None)


class WebCallResponse(BaseModel):
    success: bool = Field(description="Whether the web call was successfully set up")
    server_url: str = Field(description="LiveKit server URL for WebRTC connection")
    participant_token: str = Field(description="JWT token for the web participant")
    room_name: str = Field(description="LiveKit room name for this web call")


@app.post(
    "/web_call",
    response_model=WebCallResponse,
    responses={
        200: {"description": "Web call successfully set up", "model": WebCallResponse},
        500: {
            "description": "Internal Server Error",
            "model": ErrorResponse,
        },
    },
    summary="Initiate Web Call (browser-based)",
)
async def web_call_endpoint(request: WebCallRequest):
    """Generate a LiveKit access token for a browser-based web call.

    Unlike /make_call, this does NOT create a SIP participant.
    The browser user connects directly via WebRTC using the returned token.
    The token carries a RoomAgentDispatch that dispatches the web caller agent.
    """
    with open("request.log", "a") as f:
        f.write(f"--- WEB_CALL_ENDPOINT CALL AT {datetime.now()} ---\n")
        f.write(f"Request: {request.json()}\n")
        f.write(f"lk_public_url: {lk_public_url}\n")
        f.write(f"lk_url: {lk_url}\n\n")
    try:
        custom_metadata = request.metadata or {}

        # Process knowledgebase files if provided
        concatenated_content = ""
        if request.knowledgebase_file_path:
            logger.info(
                f"Processing {len(request.knowledgebase_file_path)} knowledgebase file(s)"
            )
            for path in request.knowledgebase_file_path:
                try:
                    markdown_content = pymupdf4llm.to_markdown(path)
                    if isinstance(markdown_content, str):
                        concatenated_content += markdown_content + "\n\n"
                    else:
                        concatenated_content += str(markdown_content) + "\n\n"
                    logger.info(f"Successfully processed: {path}")
                except Exception as e:
                    logger.error(f"Failed to process {path}: {str(e)}")

        # Build metadata for the agent dispatch
        base_metadata: Dict[str, Any] = {
            "call_type": "web",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "instructions": request.instructions,
            "first_message": request.first_message,
            "realtime_provider_name": request.realtime_provider_name,
            "llm_provider_name": request.llm_provider_name,
            "stt_provider_name": request.stt_provider_name,
            "tts_provider_name": request.tts_provider_name,
            "realtime_model_config": request.realtime_model_config,
            "llm_config": request.llm_config,
            "stt_config": request.stt_config,
            "tts_config": request.tts_config,
            "assistant_id": request.assistant_id,
            "webhook_url": request.webhook_url,
            "user_id": request.user_id,
        }

        metadata = {**base_metadata, **custom_metadata}

        if concatenated_content:
            metadata["knowledgebase_content"] = concatenated_content

        # Generate unique room name with web-hex prefix
        room_name = f"web-hex-{uuid4().hex[:8]}"

        logger.info("=============================================")
        logger.info(f"Initiating web call:")
        logger.info(f"Room: {room_name}")
        logger.info(f"Agent: {web_agent_name}")
        logger.info(f"Assistant ID: {request.assistant_id}")
        logger.info("=============================================")

        # Generate access token with agent dispatch embedded
        participant_identity = f"web-user-{uuid4().hex[:6]}"
        token = (
            AccessToken(lk_api_key, lk_api_secret)
            .with_identity(participant_identity)
            .with_name("Web User")
            .with_grants(
                VideoGrants(
                    room_join=True,
                    room=room_name,
                    can_publish=True,
                    can_publish_data=True,
                    can_subscribe=True,
                )
            )
            .with_ttl(dt.timedelta(minutes=15))
            .with_room_config(
                RoomConfiguration(
                    agents=[
                        RoomAgentDispatch(
                            agent_name=web_agent_name,
                            metadata=json.dumps(metadata),
                        )
                    ],
                ),
            )
            .to_jwt()
        )

        logger.info(f"Successfully created web call token for room {room_name}")

        return {
            "success": True,
            "server_url": lk_public_url,
            "participant_token": token,
            "room_name": room_name,
        }

    except Exception as e:
        logger.error(f"Failed to create web call: {e}")
        raise HTTPException(
            status_code=500, detail=f"Failed to create web call: {str(e)}"
        )


@app.post("/hangup", response_model=HangupResponse)
async def hangup_call():
    """Endpoint to hangup/terminate the current active call"""
    global current_active_room

    try:
        if not current_active_room:
            raise HTTPException(
                status_code=404, detail="No active call found to hangup"
            )

        room_name = current_active_room

        lkapi = api.LiveKitAPI(
            api_key=lk_api_key,
            api_secret=lk_api_secret,
            url=lk_url,
        )

        try:
            await lkapi.room.delete_room(api.DeleteRoomRequest(room=room_name))
            logger.info(f"Room deleted successfully: {room_name}")
        except Exception as room_error:
            logger.warning(f"Failed to delete room {room_name}: {room_error}")
            raise HTTPException(
                status_code=400, detail=f"Failed to delete room: {str(room_error)}"
            )
        finally:
            await lkapi.aclose()

        logger.info(f"Call hung up - Room deleted: {room_name}")

        # Clear the active room since it's been deleted
        current_active_room = None

        return {
            "message": "Call ended successfully",
            "room_name": room_name,
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error hanging up call: {str(e)}")
        raise HTTPException(status_code=500, detail=f"Failed to hangup call: {str(e)}")


@app.get("/active_call")
async def get_active_call():
    """Get information about the current active call"""
    global current_active_room

    if not current_active_room:
        return {"active": False, "message": "No active call", "room_name": None}

    return {
        "active": True,
        "message": "Call is active",
        "room_name": current_active_room,
    }


@app.post(
    "/transcript/{room_name}",
    summary="Receive Transcript from Agent",
    description="Endpoint for agent to send transcript data when session ends",
    status_code=status.HTTP_200_OK,
)
async def receive_transcript(room_name: str, transcript_data: TranscriptRequest):
    """Receive and store transcript from agent in memory"""
    try:
        transcript_buffer[room_name] = {
            "data": transcript_data.model_dump(),
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        logger.info(f"Transcript stored in memory for room {room_name}")

        return {"status": "success", "room_name": room_name}
    except Exception as e:
        logger.error(f"Error storing transcript for room {room_name}: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to store transcript: {str(e)}",
        )


@app.post(
    "/webhook",
    summary="Webhook Endpoint",
    description="Receives webhook from agent when call completes. Stores webhook data with transcript.",
    status_code=status.HTTP_200_OK,
)
async def webhook_handler(
    webhook_data: Dict[str, Any], background_tasks: BackgroundTasks
):
    """Handle webhook from agent when call completes"""
    try:
        room_name = webhook_data.get("room_name")
        if not room_name:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Webhook missing room_name",
            )

        # Retrieve transcript from memory
        transcript_entry = transcript_buffer.get(room_name)
        transcript_data = None
        if transcript_entry:
            transcript_data = transcript_entry.get("data")
            # Delete from buffer after retrieval to keep memory clean
            del transcript_buffer[room_name]
            logger.info(f"Transcript found in memory for room {room_name}")
        else:
            logger.warning(f"No transcript found in memory for room {room_name}")

        # Prepare final webhook data with transcript
        final_webhook_data = {
            "room_name": room_name,
            "event_type": webhook_data.get("event_type", "call_completed"),
            "webhook_timestamp": datetime.now(timezone.utc).isoformat(),
            "transcript": transcript_data,
            "room_info": webhook_data.get("room_info", {"name": room_name}),
            "participants": webhook_data.get("participants", []),
            "metadata": webhook_data.get("metadata"),
            "start_time": webhook_data.get("start_time"),
            "end_time": webhook_data.get("end_time"),
            "call_duration": webhook_data.get("call_duration"),
            "call_duration_seconds": webhook_data.get("call_duration_seconds"),
            "call_start_time": webhook_data.get("call_start_time"),
            "call_end_time": webhook_data.get("call_end_time"),
        }

        # Store webhook data in memory buffer
        webhook_buffer[room_name] = {
            "data": final_webhook_data,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        logger.info(f"Webhook data buffered in memory for room {room_name}")

        # Trigger internal callback in background - DISABLED to prevent overwriting accurate agent data
        # background_tasks.add_task(notify_call_completed, room_name, final_webhook_data)

        # Periodically cleanup old memory entries
        background_tasks.add_task(cleanup_expired_data)

        return {"status": "success", "room_name": room_name}

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error processing webhook: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to process webhook: {str(e)}",
        )


@app.get(
    "/webhook/{room_name}",
    response_model=WebhookDataResponse,
    summary="Get Webhook Data",
    description="Retrieve stored webhook data (including transcript) for a specific room. File is deleted after successful retrieval (one-time read).",
    responses={
        200: {
            "description": "Webhook data retrieved successfully",
            "model": WebhookDataResponse,
        },
        404: {
            "description": "Webhook data not found or expired",
            "model": ErrorResponse,
        },
    },
)
async def get_webhook_data(room_name: str):
    """Retrieve stored webhook data from memory for a room and delete it after reading"""
    try:
        webhook_entry = webhook_buffer.get(room_name)

        if not webhook_entry:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Webhook data not found or expired in memory for room {room_name}",
            )

        data = webhook_entry.get("data")
        # One-time read: delete from memory after retrieval
        del webhook_buffer[room_name]
        logger.info(f"Webhook memory data retrieved and cleared for room {room_name}")

        return data

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error retrieving webhook data for room {room_name}: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to retrieve webhook data: {str(e)}",
        )


@app.get(
    "/",
    summary="API Information",
    description="Root endpoint with API version and description",
)
async def root():
    """Root endpoint with API information"""
    return {
        "service": "Telephony Call Dispatcher",
        "version": "1.0.0",
        "description": "API for dispatching outbound phone calls through LiveKit SIP integration with metadata pre-population support",
    }
