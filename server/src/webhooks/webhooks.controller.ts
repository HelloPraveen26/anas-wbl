import {
  Controller,
  Post,
  Body,
  Logger,
  HttpCode,
  HttpStatus,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiResponse, ApiBody } from "@nestjs/swagger";
import { CallSummaryDto } from "./dto/call-summary.dto";
import { CallLogsService } from "../call-logs/call-logs.service";
import { ChatLogsService } from "../chat-logs/chat-logs.service";
import { UsersService } from "../users/users.service";
import { ConfigService } from "@nestjs/config";
import OpenAI from "openai";

@ApiTags("webhooks")
@Controller("webhooks")
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);
  private readonly openai: OpenAI | null = null;

  constructor(
    private readonly callLogsService: CallLogsService,
    private readonly chatLogsService: ChatLogsService,
    private readonly usersService: UsersService,
    private readonly configService: ConfigService,
  ) {
    const apiKey = this.configService.get<string>("OPENAI_API_KEY");
    if (apiKey) {
      this.openai = new OpenAI({ apiKey });
    }
  }

  private async translateHistoryToEnglish(historyItems: any[]): Promise<any[]> {
    if (!this.openai || historyItems.length === 0) return historyItems;
    
    try {
      const messagesToTranslate = historyItems
        .map((item, index) => {
          if (item.type === "message" && item.content) {
            return `[${index}] ${item.role}: ${item.content}`;
          }
          return null;
        })
        .filter(Boolean);

      if (messagesToTranslate.length === 0) return historyItems;
      
      this.logger.log(`Translating ${messagesToTranslate.length} messages to English...`);
      
      const prompt = `Translate the following conversation logs into English. Maintain the exact same format ([index] role: content). If it is already in English, return it exactly as is.\n\n${messagesToTranslate.join("\n")}`;
      
      const completion = await this.openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.3,
      });
      
      const translatedText = completion.choices[0]?.message?.content || "";
      const translatedLines = translatedText.split("\n");
      const translatedMap = new Map<number, string>();
      
      for (const line of translatedLines) {
        const match = line.match(/^\[(\d+)\]\s+(?:user|assistant|tool):\s+(.*)$/i);
        if (match) {
          translatedMap.set(parseInt(match[1], 10), match[2].trim());
        }
      }
      
      return historyItems.map((item, index) => {
        if (item.type === "message" && translatedMap.has(index)) {
          return { ...item, content: translatedMap.get(index) };
        }
        return item;
      });
    } catch (error) {
      this.logger.error(`Failed to translate history: ${error.message}`);
      return historyItems; // Fallback to original
    }
  }

  @Post("call-summary")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Receive call summary webhook",
    description:
      "Endpoint to receive detailed call summary data including conversation history, timestamps, and call metrics.",
  })
  @ApiBody({
    description: "Detailed call summary with conversation history",
    type: CallSummaryDto,
    schema: {
      type: "object",
      properties: {
        room_name: {
          type: "string",
          example: "sip-fd6e29e3",
        },
        history: {
          type: "object",
          properties: {
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  type: { type: "string" },
                  role: { type: "string" },
                  content: {
                    type: "array",
                    items: { type: "string" },
                  },
                  new_agent_id: { type: "string" },
                  interrupted: { type: "boolean" },
                  extra: { type: "object" },
                  metrics: {
                    type: "object",
                    properties: {
                      started_speaking_at: { type: "number" },
                      stopped_speaking_at: { type: "number" },
                    },
                  },
                },
              },
              example: [
                {
                  id: "item_6c9b175b7ee3",
                  type: "agent_handoff",
                  new_agent_id: "assistant",
                },
                {
                  id: "GR_7887fee2c470",
                  type: "message",
                  role: "assistant",
                  content: ["Hello How can I help you today"],
                  interrupted: false,
                  extra: {},
                  metrics: {
                    started_speaking_at: 1771866892.414398,
                    stopped_speaking_at: 1771866894.043726,
                  },
                },
                {
                  id: "GI_71db268a330e",
                  type: "message",
                  role: "user",
                  content: ["I just want to know a few information."],
                  interrupted: false,
                  extra: {},
                  metrics: {},
                },
              ],
            },
          },
        },
        captured_at: {
          type: "string",
          example: "2026-02-23T17:15:39.339795+00:00",
        },
        start_time: {
          type: "string",
          example: "2026-02-23T17:14:34.870660+00:00",
        },
        end_time: {
          type: "string",
          example: "2026-02-23T17:15:39.319380+00:00",
        },
        call_duration_seconds: {
          type: "number",
          example: 64.44871997833252,
        },
      },
    },
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: "Call summary received successfully",
    schema: {
      type: "object",
      properties: {
        success: { type: "boolean", example: true },
        message: {
          type: "string",
          example: "Call summary received and logged",
        },
        timestamp: { type: "string", example: "2024-01-01T00:00:00.000Z" },
        room_name: { type: "string", example: "sip-fd6e29e3" },
        message_count: { type: "number", example: 5 },
        duration_seconds: { type: "number", example: 64.45 },
      },
    },
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: "Invalid call summary data",
  })
  async receiveCallSummary(@Body() callSummary: CallSummaryDto) {
    this.logger.log("=".repeat(80));
    this.logger.log("📞 CALL SUMMARY WEBHOOK RECEIVED");
    this.logger.log("=".repeat(80));

    this.logger.log(`Room Name: ${callSummary.room_name}`);
    this.logger.log(
      `Call Duration: ${callSummary.call_duration_seconds.toFixed(2)} seconds`,
    );
    this.logger.log(`Call Start: ${callSummary.start_time}`);
    this.logger.log(`Call End: ${callSummary.end_time}`);
    this.logger.log(
      `Message Count: ${callSummary.history?.items?.length || 0}`,
    );
    try {
      let callLog;
      if (callSummary.call_log_id) {
        callLog = await this.callLogsService.findOne(callSummary.call_log_id);
      }
      
      if (!callLog) {
        callLog = await this.callLogsService.findBySessionId(
          callSummary.room_name,
        );
      }

      if (callLog) {
        const historyItems = callSummary.history?.items || [];
        const processedHistory = historyItems
          .filter(
            (item) =>
              (item.role !== undefined && item.content !== undefined) ||
              item.arguments !== undefined ||
              item.name !== undefined ||
              item.type === "function_call" ||
              item.type === "tool_call",
          )
          .map((item) => {
            if (
              item.arguments !== undefined ||
              item.name !== undefined ||
              item.type === "function_call" ||
              item.type === "tool_call"
            ) {
              return {
                role: "tool",
                type: item.type || "function_call",
                name: item.name || "",
                arguments: item.arguments || "",
                output: item.output || "",
                content: item.output || "",
                interrupted: false,
              };
            }
            return {
              role: item.role,
              type: "message",
              content: Array.isArray(item.content)
                ? item.content.join(" ")
                : item.content,
              interrupted: item.interrupted ?? false,
            };
          });

        this.logger.log(
          `📊 Processed history count: ${processedHistory.length}`,
        );
        this.logger.log(
          `📊 Raw call_duration_seconds from agent: ${callSummary.call_duration_seconds}`,
        );
        let durationInSeconds = Math.round(
          Number(callSummary.call_duration_seconds) || 0,
        );

        // 🧠 Smarter status determination
        const isConnected = callSummary.participant_connected !== false;

        let finalStatus: string = "completed";

        if (!isConnected) {
          finalStatus = "unanswered";
        }

        // 💰 Deduct usage based on user specific perminute charge
        let costInRupees = 0;
        if (finalStatus === "completed") {
          try {
            costInRupees = await this.usersService.deductUsage(
              callLog.userId,
              durationInSeconds,
            );
            this.logger.log(
              `✅ Deducted usage from user ${callLog.userId}. Cost: ₹${costInRupees.toFixed(4)}`,
            );
          } catch (creditError) {
            this.logger.error(
              `❌ Error deducting credits from user ${callLog.userId}: ${creditError.message}`,
            );
            // Fallback calculation using a default rate of 5.00 if deductUsage fails
            const minutesUsed = durationInSeconds / 60;
            costInRupees = minutesUsed * 5.00;
          }
        }

        await this.callLogsService.update(callLog.id, {
          duration: durationInSeconds,
          cost: costInRupees,
          callStatus: finalStatus,
          sessionId: callSummary.room_name,
          roomName: callSummary.room_name,
        });

        this.logger.log(
          `${finalStatus === "completed" ? "✅" : "⚠️"} Updated call log ${callLog.id} with duration: ${durationInSeconds}s, cost: ₹${costInRupees.toFixed(4)}, status: ${finalStatus}`,
        );

        if (processedHistory.length > 0) {
          try {
            // Translate history to English before saving
            const translatedHistory = await this.translateHistoryToEnglish(processedHistory);
            
            await this.chatLogsService.create({
              callLogId: callLog.id,
              roomName: callSummary.room_name,
              history: translatedHistory,
            });
            this.logger.log(
              `✅ Saved ${translatedHistory.length} chat messages to chat log (translated to English)`,
            );
          } catch (chatLogError) {
            this.logger.error(
              `❌ Error saving chat log: ${chatLogError.message}`,
              chatLogError.stack,
            );
          }
        }
      } else {
        this.logger.warn(
          `⚠️ No call log found for session ID: ${callSummary.room_name}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `❌ Error updating call log: ${error.message}`,
        error.stack,
      );
    }

    return {
      success: true,
      message: "Call summary received and logged",
      timestamp: new Date().toISOString(),
      room_name: callSummary.room_name,
      message_count: callSummary.history?.items?.length || 0,
      duration_seconds: callSummary.call_duration_seconds,
    };
  }
}
