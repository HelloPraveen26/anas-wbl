"""Dynamic tool handling and data collection for voice agents"""
import logging
from typing import Dict

import aiohttp
from livekit.agents import RunContext, function_tool

from .config import BACKEND_API_URL

logger = logging.getLogger("handlers")


class DynamicToolHandler:
    """Handles dynamic tool configuration and data collection with metadata pre-population"""

    def __init__(self, tool_config: dict, assistant_id: str, metadata: dict = None):
        """Initialize tool handler for a SINGLE tool"""
        self.tool_config = tool_config
        self.tool_name = tool_config.get("toolName", "unknown_tool")
        self.webhook_url = tool_config.get("webhookUrl")
        self.assistant_id = assistant_id
        self.collected_data = {}
        self.metadata = metadata or {}
        self.transcript = []  # Keep track of conversation for summary

    async def prepopulate_from_metadata(self):
        """Pre-populate collected_data with values from metadata that match tool parameters"""
        if not self.tool_config or not self.metadata:
            return

        params = self.tool_config.get("parameters", {})
        if not params:
            return

        logger.info(f"🔍 [{self.tool_name}] Checking metadata for pre-population...")
        prepopulated_count = 0

        for param_name in params.keys():
            metadata_value = None

            # Try exact match first
            if param_name in self.metadata:
                metadata_value = self.metadata[param_name]
            # Try lowercase match
            elif param_name.lower() in {k.lower(): v for k, v in self.metadata.items()}:
                matching_keys = [
                    k for k in self.metadata.keys() if k.lower() == param_name.lower()
                ]
                if matching_keys:
                    metadata_value = self.metadata[matching_keys[0]]

            if metadata_value is not None and metadata_value != "":
                self.collected_data[param_name] = str(metadata_value)
                prepopulated_count += 1
                logger.info(f"✅ [{self.tool_name}] PRE-POPULATED: {param_name}")

        if prepopulated_count > 0:
            logger.info(
                f"🎯 [{self.tool_name}] Pre-populated {prepopulated_count} parameter(s)!"
            )

    async def collect_data(self, key: str, value: str):
        """Store user-provided information with flexible key matching"""
        normalized_key = key.strip().lower()
        actual_key = key

        if self.tool_config and self.tool_config.get("parameters"):
            params = self.tool_config.get("parameters", {})
            for p_name in params.keys():
                if p_name.strip().lower() == normalized_key:
                    actual_key = p_name
                    break

        self.collected_data[actual_key] = value
        logger.info(f"✅ [{self.tool_name}] STORED: {actual_key} = {value}")


    def get_missing_parameters(self):
        """Get list of parameters that haven't been collected yet"""
        if not self.tool_config:
            return []

        params = self.tool_config.get("parameters", {})
        missing = []

        for param_name, param_config in params.items():
            if param_config.get("required", False):
                if param_name not in self.collected_data:
                    missing.append(param_name)

        return missing

    async def add_to_transcript(self, role: str, text: str):
        """Add a message to the internal transcript for summary generation"""
        self.transcript.append(f"{role.capitalize()}: {text}")

    async def get_auto_summary(self):
        """Generate a natural, conversational summary of the call based on what actually occurred"""
        if not self.transcript:
            return "The call disconnected immediately after establishing a connection, before any conversation could take place."

        # Attempt to use OpenAI if the key is available
        from openai import AsyncOpenAI
        import os

        api_key = os.getenv("OPENAI_API_KEY")
        if api_key:
            try:
                client = AsyncOpenAI(api_key=api_key)
                transcript_text = "\n".join(self.transcript)
                
                details = []
                for k, v in self.collected_data.items():
                    if v and v != "not available" and "summary" not in k.lower():
                        details.append(f"- {k}: {v}")
                details_text = "\n".join(details) if details else "None"

                prompt = (
                    "You are an expert call center analyzer. Your task is to generate a concise, accurate, and professional summary of the telephone conversation based ONLY on the provided transcription and collected call data.\n\n"
                    "RULES:\n"
                    "1. Write the summary in a natural, conversational, third-person narrative format (e.g., 'The caller introduced themselves as John...').\n"
                    "2. Do not use bullet points or lists. Provide a single paragraph summary.\n"
                    "3. Highlight key information collected (like name, phone number, appointment time, reason for call, etc.).\n"
                    "4. If the call was dropped or very short, mention that.\n"
                    "5. Keep it concise (2-4 sentences max).\n\n"
                    f"### Collected Parameters:\n{details_text}\n\n"
                    f"### Transcription:\n{transcript_text}\n\n"
                    "### Summary:"
                )

                response = await client.chat.completions.create(
                    model="gpt-4o-mini",
                    messages=[
                        {"role": "system", "content": "You are a professional assistant that generates perfect call summaries."},
                        {"role": "user", "content": prompt}
                    ],
                    max_tokens=150,
                    temperature=0.3,
                )
                summary = response.choices[0].message.content.strip()
                if summary:
                    logger.info(f"✨ [OpenAI] Successfully generated call summary: {summary}")
                    return summary
            except Exception as e:
                logger.error(f"❌ [OpenAI] Failed to generate summary: {e}. Falling back to rule-based summary.")

        # Fallback to local rule-based generation
        has_user_speech = any("User:" in line for line in self.transcript)
        has_agent_speech = any("Assistant:" in line for line in self.transcript)

        if has_agent_speech and not has_user_speech:
            return "The assistant greeted the caller, but the caller remained silent and disconnected without responding."

        # Dynamically inspect collected or extracted parameters for a rich narrative
        details = {}
        for k, v in self.collected_data.items():
            if v and v != "not available" and "summary" not in k.lower():
                details[k.lower()] = v

        # Extract context dynamically from the transcript
        import re
        user_lines = []
        for line in self.transcript:
            if line.startswith("User:"):
                user_lines.append(line[len("User:"):].strip())
        user_text = " ".join(user_lines)

        # Dynamic name and phone extraction from the conversation text
        extracted_name = None
        name_match = re.search(r"\b(?:my name is|this is|i'm|i am)\s+([A-Za-z]+)", user_text, re.IGNORECASE)
        if name_match:
            extracted_name = name_match.group(1).capitalize()

        extracted_phone = None
        digits_only = re.sub(r"[^\d]", "", user_text)
        phone_match = re.search(r"\b\d{10}\b", digits_only)
        if phone_match:
            extracted_phone = phone_match.group(0)

        # Build natural narrative sentences dynamically
        intro = "The caller answered the call. "
        
        name_val = details.get("name") or details.get("customer_name") or extracted_name
        phone_val = details.get("phone") or details.get("phonenumber") or details.get("phone_number") or extracted_phone
        
        if name_val:
            intro += f"The caller introduced themselves as {name_val}. "
        else:
            intro += "The caller engaged in conversation with the assistant. "

        info_sentences = []
        if phone_val:
            info_sentences.append(f"provided their contact number as {phone_val}")

        # Add any other dynamically collected keys
        for key, val in details.items():
            if key not in ["name", "customer_name", "phone", "phonenumber", "phone_number"] and val != "not available":
                readable_key = key.replace("_", " ").replace("appointmet", "appointment")
                info_sentences.append(f"shared their {readable_key} ({val})")

        if info_sentences:
            if len(info_sentences) == 1:
                intro += f"During the call, they {info_sentences[0]}."
            elif len(info_sentences) == 2:
                intro += f"During the call, they {info_sentences[0]} and {info_sentences[1]}."
            else:
                intro += f"During the call, they {', '.join(info_sentences[:-1])}, and {info_sentences[-1]}."
        
        # Check call termination style
        if len(self.transcript) <= 3:
            intro += " The conversation was brief and ended with an abrupt hang-up."
        else:
            intro += " The call concluded after a natural interaction with the assistant."

        return intro

    async def send_to_webhook(self, is_final: bool = False, session = None):
        """Send collected data to backend for webhook routing"""
        try:
            # Resolve transcript from session history if provided
            if session is not None:
                history_items = []
                if hasattr(session, "history") and hasattr(session.history, "to_dict"):
                    history_items = session.history.to_dict().get("items", [])
                elif hasattr(session, "chat_ctx") and hasattr(session.chat_ctx, "messages"):
                    chat_ctx = session.chat_ctx
                    import time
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
                
                # Format history items into readable transcript strings
                session_transcript = []
                for item in history_items:
                    if item.get("type") == "message":
                        role = item.get("role", "unknown").capitalize()
                        content_list = item.get("content", [])
                        content_str = " ".join([str(c) for c in content_list]) if content_list else ""
                        if content_str:
                            session_transcript.append(f"{role}: {content_str}")
                
                if session_transcript:
                    self.transcript = session_transcript

            complete_data = {}
            if self.tool_config and self.tool_config.get("parameters"):
                params = self.tool_config.get("parameters", {})
                for param_name in params.keys():
                    found_value = "not available"
                    normalized_param = param_name.strip().lower()

                    for collected_key, value in self.collected_data.items():
                        if collected_key.strip().lower() == normalized_param:
                            found_value = value
                            break

                    if found_value == "not available" and (
                        "summary" in normalized_param
                        or "call_summary" in normalized_param
                    ):
                        if is_final:
                            found_value = await self.get_auto_summary()
                        else:
                            found_value = "Summary pending end of call"

                    # 🔮 Completely Generic Dynamic Fallback Extraction (No Hardcoding!)
                    if found_value == "not available" and self.transcript:
                        import re
                        # Extract and concatenate all text spoken by the user
                        user_lines = []
                        for line in self.transcript:
                            if line.startswith("User:"):
                                user_lines.append(line[len("User:"):].strip())
                        user_text = " ".join(user_lines)

                        # 1. Specialized phone number extraction (digits-based)
                        if any(k in normalized_param for k in ["phone", "number", "mobile"]):
                            digits_only = re.sub(r"[^\d]", "", user_text)
                            phone_match = re.search(r"\b\d{10}\b", digits_only)
                            if phone_match:
                                found_value = phone_match.group(0)
                                logger.info(f"🔮 [Dynamic Fallback] Extracted 10-digit phone '{found_value}'")
                            else:
                                phone_match = re.search(r"\b\d{7,15}\b", digits_only)
                                if phone_match:
                                    found_value = phone_match.group(0)
                                    logger.info(f"🔮 [Dynamic Fallback] Extracted {len(found_value)}-digit phone '{found_value}'")

                        # 2. Specialized common name introduction patterns
                        if found_value == "not available" and "name" in normalized_param:
                            name_patterns = [
                                r"\b(?:my name is|this is|i'm|i am)\s+([A-Za-z]+)",
                                r"\b(?:it's|it is)\s+([A-Za-z]+)"
                            ]
                            for pattern in name_patterns:
                                match = re.search(pattern, user_text, re.IGNORECASE)
                                if match:
                                    found_value = match.group(1).capitalize()
                                    logger.info(f"🔮 [Dynamic Fallback] Extracted name '{found_value}' from introduction")
                                    break

                        # 3. Completely Generic Dynamic Regex (matches ANY parameter key dynamically!)
                        if found_value == "not available":
                            # Clean parameter name to get alpha-numeric words
                            clean_param = re.sub(r"[^\w\s]", "", normalized_param)
                            words = [w for w in clean_param.split() if len(w) > 2]
                            
                            if words:
                                # Create fuzzy keyword pattern to handle typos (e.g. "appointmet" -> "appoi\w*")
                                fuzzed_words = []
                                for w in words:
                                    if len(w) > 5:
                                        fuzzed_words.append(re.escape(w[:5]) + r"\w*")
                                    else:
                                        fuzzed_words.append(re.escape(w))
                                
                                keyword_pattern = r"(?:" + "|".join(fuzzed_words) + r")"
                                combined_pattern = r"\w*".join([re.escape(w[:4] if len(w) > 4 else w) for w in words])
                                keyword_pattern = r"(?:" + combined_pattern + r"|" + keyword_pattern + r")"
                                
                                dynamic_regex = r"\b" + keyword_pattern + r"\s+(?:is|on|at|for|to|value|of|scheduled for|scheduled on)?\s*([^,\.\?]+)"
                                match = re.search(dynamic_regex, user_text, re.IGNORECASE)
                                if match:
                                    found_value = match.group(1).strip()
                                    logger.info(f"🔮 [Dynamic Fallback] Dynamically matched parameter '{param_name}' with value '{found_value}'")

                    if found_value:
                        self.collected_data[param_name] = found_value
                    complete_data[param_name] = found_value
            else:
                complete_data = dict(self.collected_data)

            # Ensure chat logs and formatted transcript are included in the webhook payload
            complete_data["chat_logs"] = list(self.transcript)
            complete_data["chatLogs"] = list(self.transcript)
            complete_data["transcript"] = "\n".join(self.transcript)

            payload = {
                "assistantId": self.assistant_id,
                "toolName": self.tool_name,
                "collectedData": complete_data,
            }

            backend_url = f"{BACKEND_API_URL}/api/v1/assistants/agent-webhook"
            async with aiohttp.ClientSession() as session:
                async with session.post(backend_url, json=payload) as resp:
                    if resp.status in [200, 201]:
                        logger.info(f"✅ [{self.tool_name}] Webhook sent successfully")
                        return True
                    return False
        except Exception as e:
            logger.error(f"❌ [{self.tool_name}] Webhook failed: {e}")
            return False

    def get_tool_instructions(self):
        """Generate LLM instructions for this specific tool"""
        if not self.tool_config:
            return ""
        params = self.tool_config.get("parameters", {})

        needed = []
        for p_name, cfg in params.items():
            if "summary" in p_name.lower():
                continue
            if p_name not in self.collected_data:
                status = "REQUIRED" if cfg.get("required") else "OPTIONAL"
                needed.append(
                    f" - {p_name} ({status}): {cfg.get('description', p_name)}"
                )

        if not needed:
            return ""

        prompt = f"\n\n🔧 TOOL: {self.tool_name}\n"
        prompt += (
            "ALREADY COLLECTED (DO NOT ASK): "
            + ", ".join(self.collected_data.keys())
            + "\n"
        )
        prompt += "STILL NEED TO COLLECT:\n" + "\n".join(needed)
        prompt += f"\n👉 RULE: Call collect_{self.tool_name}(key, value) immediately when user provides these details.\n"
        return prompt


async def load_all_tools(assistant_id: str) -> list:
    """Load ALL tool configurations for an assistant from backend"""
    try:
        url = f"{BACKEND_API_URL}/api/v1/assistants/tool-config/{assistant_id}"
        async with aiohttp.ClientSession() as session:
            async with session.get(url) as resp:
                if resp.status == 200:
                    res = await resp.json()
                    if res.get("success"):
                        data = res.get("data", [])
                        return [data] if isinstance(data, dict) else data
        return []
    except Exception as e:
        logger.error(f"❌ Error loading tools: {e}")
        return []


class ToolFactory:
    """Factory for creating function_tool wrappers from tool handlers"""

    @staticmethod
    def create_tools(tool_handlers: Dict[str, DynamicToolHandler]):
        """Generate function_tool wrappers from tool configurations"""
        tools = []
        for name, handler in tool_handlers.items():
            # Create a tool function for each handler
            tool_fn = ToolFactory._make_tool_function(handler, f"collect_{name}")
            tools.append(tool_fn)
        return tools

    @staticmethod
    def _make_tool_function(handler: DynamicToolHandler, fn_name: str):
        """Create a function_tool wrapper for a specific handler"""

        @function_tool(name=fn_name, description=f"Store data for {fn_name}")
        async def tool_fn(ctx: RunContext, key: str, value: str):
            logger.info(f"🔧 Tool Call: {fn_name}({key}={value})")
            await handler.collect_data(key, value)
            missing = handler.get_missing_parameters()
            return f"✅ Stored {key}." + (
                f" Still need: {', '.join(missing)}"
                if missing
                else " All information collected!"
            )

        return tool_fn
