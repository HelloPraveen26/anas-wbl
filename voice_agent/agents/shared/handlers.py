"""Dynamic tool handling and data collection for voice agents"""

import json
import logging
import os
from typing import Any, Dict

import aiohttp
from livekit.agents import RunContext, function_tool

from .config import BACKEND_API_URL

logger = logging.getLogger("handlers")


class DynamicToolHandler:
    """Handles dynamic tool configuration and data collection with metadata pre-population"""

    def __init__(self, tool_config: dict, assistant_id: str, metadata: dict | None = None):
        """Initialize tool handler for a SINGLE tool"""
        self.tool_config = tool_config
        self.tool_name = tool_config.get("toolName", "unknown_tool")
        self.webhook_url: str | None = tool_config.get("webhookUrl")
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

    def get_auto_summary(self):
        """Generate a concise summary from the call data and transcript"""
        has_user_speech = any("User:" in line for line in self.transcript)
        has_agent_speech = any("Assistant:" in line for line in self.transcript)

        if not self.transcript and not self.collected_data:
            return "Call disconnected immediately after connection."

        if has_agent_speech and not has_user_speech and not self.collected_data:
            return "Silent call. Agent greeted user, but there was no response."

        summary_parts = []
        if self.collected_data:
            summary_parts.append(
                f"User provided: {', '.join(self.collected_data.keys())}"
            )

        missing = self.get_missing_parameters()
        missing = [p for p in missing if "summary" not in p.lower()]

        if not self.collected_data:
            return "Call ended early. Conversation occurred but no data collected."
        elif missing:
            return f"{'. '.join(summary_parts)}. Missing: {', '.join(missing)}. Abrupt hang-up."
        else:
            return (
                f"{'. '.join(summary_parts)}. All information collected successfully."
            )

    async def _post_process_with_llm(self, transcript: str):
        """Use OpenAI to extract parameters and generate call summary post-call"""
        api_key = os.getenv("OPENAI_API_KEY")
        if not api_key:
            logger.warning("⚠️ OPENAI_API_KEY not found. Skipping LLM post-processing.")
            return {}

        params = self.tool_config.get("parameters", {}) if self.tool_config else {}
        # Filter out parameters that we already collected successfully
        missing_params = {}
        need_summary = False
        
        for p_name, p_cfg in params.items():
            normalized_p = p_name.strip().lower()
            if "summary" in normalized_p or "call_summary" in normalized_p:
                need_summary = True
                continue
                
            val = self.collected_data.get(p_name)
            if not val or val == "not available":
                missing_params[p_name] = p_cfg

        if not missing_params and not need_summary:
            logger.info(f"⏭️ [{self.tool_name}] No missing parameters or summary requested. Skipping LLM call.")
            return {}

        logger.info(f"🤖 [{self.tool_name}] Invoking post-call LLM for parameter extraction & natural summary...")
        try:
            from openai import AsyncOpenAI
            client = AsyncOpenAI(api_key=api_key)
            
            schema_desc = ""
            for name, cfg in missing_params.items():
                schema_desc += f"- {name} (type: {cfg.get('type', 'string')}): {cfg.get('description', name)}\n"
                
            prompt = f"""
You are an expert call analysis assistant. Analyze the conversation transcript between the User and the Agent below.

Transcript:
\"\"\"
{transcript}
\"\"\"

Task 1: Extract Parameters
We need to extract the following parameters from the conversation if they were mentioned by the user:
{schema_desc}
Only extract values that are clearly present in the conversation. Do not guess or invent information. If a parameter was not mentioned or is not clear, do not include it.

Task 2: Generate Call Summary
{"Generate a natural, clear summary of what conversation actually happened between the user and the agent. Focus on describing the flow of dialogue, what the user said, what the agent said, and the call's outcome. Avoid robotic templates." if need_summary else "Do not generate a summary."}

Your response must be a valid JSON object with the following structure:
{{
  "extracted_parameters": {{
     "param_name": "extracted_value"
  }},
  "call_summary": "Your natural call summary here"
}}
Return ONLY the raw JSON object. Do not include markdown formatting or extra text.
"""
            response = await client.chat.completions.create(
                model="gpt-4o-mini",
                messages=[
                    {"role": "system", "content": "You are a helpful assistant that returns only valid JSON."},
                    {"role": "user", "content": prompt}
                ],
                temperature=0.2,
                response_format={"type": "json_object"}
            )
            
            result_text = response.choices[0].message.content
            import json
            result = json.loads(result_text)
            logger.info(f"✅ [{self.tool_name}] LLM response successfully parsed: {result}")
            return result
        except Exception as e:
            logger.error(f"❌ [{self.tool_name}] Error in post-call LLM processing: {e}")
            return {}

    async def send_to_webhook(self, is_final: bool = False, room_name: str | None = None, history: dict | None = None):
        """Send collected data to backend for webhook routing"""
        try:
            # 1. Format the transcript
            formatted_transcript = ""
            if history:
                lines = []
                for msg in history.get("messages", []):
                    role = msg.get("role", "")
                    content = msg.get("content", "")
                    if not content:
                        continue
                    if role == "user":
                        display_role = "User"
                    elif role == "assistant":
                        display_role = "Agent"
                    elif role == "system":
                        continue
                    else:
                        display_role = role.capitalize()
                    lines.append(f"{display_role}: {content}")
                formatted_transcript = "\n".join(lines)
            
            if not formatted_transcript and self.transcript:
                formatted_transcript = "\n".join(self.transcript)

            # 2. Run post-call LLM extraction and summarization
            llm_result = {}
            if is_final and formatted_transcript:
                llm_result = await self._post_process_with_llm(formatted_transcript)

            extracted_params = llm_result.get("extracted_parameters", {})
            llm_summary = llm_result.get("call_summary", "")

            # 3. Build complete_data payload
            complete_data = {}
            if self.tool_config and self.tool_config.get("parameters"):
                params = self.tool_config.get("parameters", {})
                for param_name in params.keys():
                    found_value = "not available"
                    normalized_param = param_name.strip().lower()

                    # Check dynamically collected data
                    for collected_key, value in self.collected_data.items():
                        if collected_key.strip().lower() == normalized_param:
                            found_value = value
                            break

                    # If not found dynamically, check LLM-extracted data
                    if found_value == "not available":
                        for ext_key, ext_val in extracted_params.items():
                            if ext_key.strip().lower() == normalized_param:
                                found_value = ext_val
                                # Store it in collected_data so it is saved locally
                                self.collected_data[param_name] = ext_val
                                break

                    # Handle summary fields
                    if found_value == "not available" and (
                        "summary" in normalized_param
                        or "call_summary" in normalized_param
                    ):
                        if is_final:
                            if llm_summary:
                                found_value = llm_summary
                            else:
                                found_value = self.get_auto_summary()
                        else:
                            found_value = "Summary pending end of call"

                    complete_data[param_name] = found_value
            else:
                complete_data = {**self.collected_data, **extracted_params}

            # 4. Inject chat_logs / transcript into the payload so it ALWAYS goes to webhook
            complete_data["chat_logs"] = formatted_transcript

            payload = {
                "assistantId": self.assistant_id,
                "toolName": self.tool_name,
                "collectedData": complete_data,
                "roomName": room_name,
            }

            backend_url = f"{BACKEND_API_URL}/api/v1/assistants/agent-webhook"
            api_user = os.getenv("API_USERNAME", "")
            api_pass = os.getenv("API_PASSWORD", "")
            auth = (
                aiohttp.BasicAuth(api_user, api_pass) if api_user and api_pass else None
            )
            async with aiohttp.ClientSession() as session:
                async with session.post(backend_url, json=payload, auth=auth) as resp:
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
        api_user = os.getenv("API_USERNAME", "")
        api_pass = os.getenv("API_PASSWORD", "")
        auth = aiohttp.BasicAuth(api_user, api_pass) if api_user and api_pass else None
        async with aiohttp.ClientSession() as session:
            async with session.get(url, auth=auth) as resp:
                if resp.status == 200:
                    res = await resp.json()
                    if res.get("success"):
                        data = res.get("data", [])
                        return [data] if isinstance(data, dict) else data
        return []
    except Exception as e:
        logger.error(f"❌ Error loading tools: {e}")
        return []


class FetchToolHandler:
    """Handles fetch-type tools that call external APIs and return data to the agent."""

    def __init__(self, tool_config: dict, assistant_id: str, metadata: dict | None = None):
        self.tool_config = tool_config
        self.tool_name = tool_config.get("toolName", "unknown_fetch_tool")
        self.webhook_url = tool_config.get("webhookUrl")
        self.http_headers = tool_config.get("httpHeaders") or {}
        self.http_method = tool_config.get("httpMethod", "POST").upper()
        self.assistant_id = assistant_id
        self.metadata = metadata or {}

    def get_tool_instructions(self) -> str:
        """Generate LLM instructions for this fetch tool."""
        if not self.tool_config:
            return ""
        params = self.tool_config.get("parameters", {})
        description = self.tool_config.get("description", f"Fetch data using {self.tool_name}")

        param_lines = []
        for p_name, cfg in params.items():
            status = "REQUIRED" if cfg.get("required") else "OPTIONAL"
            param_lines.append(f" - {p_name} ({status}): {cfg.get('description', p_name)}")

        prompt = f"\n\n🔧 FETCH TOOL: {self.tool_name}\n"
        prompt += f"PURPOSE: {description}\n"
        if param_lines:
            prompt += "PARAMETERS:\n" + "\n".join(param_lines) + "\n"
        prompt += f"👉 RULE: Call fetch_{self.tool_name}(key, value) when the user asks for information this tool can provide.\n"
        return prompt

    async def fetch_data(self, params: Dict[str, Any]) -> str:
        """Call the external API and return the response as a string for the LLM."""
        if not self.webhook_url:
            return "Error: No API endpoint configured for this tool."

        try:
            headers = {**self.http_headers}
            if "Content-Type" not in headers:
                headers["Content-Type"] = "application/json"

            api_user = os.getenv("API_USERNAME", "")
            api_pass = os.getenv("API_PASSWORD", "")
            auth = aiohttp.BasicAuth(api_user, api_pass) if api_user and api_pass else None

            async with aiohttp.ClientSession() as session:
                if self.http_method == "GET":
                    async with session.get(
                        self.webhook_url, params=params, headers=headers, auth=auth, timeout=aiohttp.ClientTimeout(total=10)
                    ) as resp:
                        return await self._parse_response(resp)
                else:
                    async with session.post(
                        self.webhook_url, json=params, headers=headers, auth=auth, timeout=aiohttp.ClientTimeout(total=10)
                    ) as resp:
                        return await self._parse_response(resp)

        except aiohttp.ClientError as e:
            logger.error(f"❌ [{self.tool_name}] API call failed: {e}")
            return f"Sorry, I couldn't fetch that information right now. Please try again later."
        except Exception as e:
            logger.error(f"❌ [{self.tool_name}] Unexpected error: {e}")
            return "Sorry, an error occurred while looking up that information."

    async def _parse_response(self, resp: aiohttp.ClientResponse) -> str:
        """Parse the API response into a string the LLM can use."""
        if resp.status not in (200, 201):
            logger.warning(f"[{self.tool_name}] API returned status {resp.status}")
            return f"The lookup returned an error (status {resp.status}). The information is not available right now."

        content_type = resp.headers.get("Content-Type", "")
        body = await resp.text()

        if "application/json" in content_type:
            try:
                data = json.loads(body)
                response_mapping = self.tool_config.get("responseMapping")
                if response_mapping:
                    return self._apply_mapping(data, response_mapping)
                return json.dumps(data, indent=2, default=str)
            except json.JSONDecodeError:
                return body

        return body

    @staticmethod
    def _apply_mapping(data: Any, mapping: str) -> str:
        """Extract fields from API response using a simple dot-notation mapping.

        mapping format: "field1,field2,nested.field" — extracts those fields
        and returns them as "field1: value, field2: value, ..."
        """
        if not mapping:
            return json.dumps(data, indent=2, default=str)

        parts = []
        for field_path in mapping.split(","):
            field_path = field_path.strip()
            value = data
            for key in field_path.split("."):
                if isinstance(value, dict):
                    value = value.get(key, "N/A")
                else:
                    value = "N/A"
                    break
            parts.append(f"{field_path}: {value}")
        return ", ".join(parts)


class ToolFactory:
    """Factory for creating function_tool wrappers from tool handlers"""

    @staticmethod
    def create_tools(
        tool_handlers: Dict[str, DynamicToolHandler],
        fetch_handlers: Dict[str, FetchToolHandler] | None = None,
    ):
        """Generate function_tool wrappers from tool configurations"""
        tools = []
        for name, handler in tool_handlers.items():
            tool_fn = ToolFactory._make_collect_tool(handler, f"collect_{name}")
            tools.append(tool_fn)
        for name, handler in (fetch_handlers or {}).items():
            tool_fn = ToolFactory._make_fetch_tool(handler, f"fetch_{name}")
            tools.append(tool_fn)
        return tools

    @staticmethod
    def _make_collect_tool(handler: DynamicToolHandler, fn_name: str):
        """Create a function_tool wrapper for a collect-type handler"""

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

    @staticmethod
    def _make_fetch_tool(handler: FetchToolHandler, fn_name: str):
        """Create a function_tool wrapper for a fetch-type handler"""
        description = handler.tool_config.get("description", f"Fetch data via {fn_name}")

        @function_tool(name=fn_name, description=description)
        async def tool_fn(ctx: RunContext, key: str, value: str):
            logger.info(f"🔧 Fetch Tool Call: {fn_name}({key}={value})")
            result = await handler.fetch_data({key: value})
            return result

        return tool_fn
