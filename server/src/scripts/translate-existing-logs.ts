import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module";
import { ChatLogsService } from "../chat-logs/chat-logs.service";
import { ConfigService } from "@nestjs/config";
import OpenAI from "openai";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { ChatLog } from "../chat-logs/entities/chat-log.entity";
import { getRepositoryToken } from "@nestjs/typeorm";

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(AppModule);
  const configService = app.get(ConfigService);
  const apiKey = configService.get<string>("OPENAI_API_KEY");
  
  if (!apiKey) {
    console.error("No OPENAI_API_KEY found");
    process.exit(1);
  }
  
  const openai = new OpenAI({ apiKey });
  const chatLogRepo = app.get<Repository<ChatLog>>(getRepositoryToken(ChatLog));
  
  console.log("Fetching existing chat logs...");
  const logs = await chatLogRepo.find();
  
  console.log(`Found ${logs.length} logs to check/translate.`);
  
  for (const log of logs) {
    if (!log.history || !Array.isArray(log.history) || log.history.length === 0) continue;
    
    console.log(`Translating log ${log.id}...`);
    const historyItems = log.history;
    
    try {
      const messagesToTranslate = historyItems
        .map((item: any, index: number) => {
          if (item.type === "message" && item.content) {
            return `[${index}] ${item.role}: ${item.content}`;
          }
          return null;
        })
        .filter(Boolean);

      if (messagesToTranslate.length === 0) continue;
      
      const prompt = `Translate the following conversation logs into English. Maintain the exact same format ([index] role: content). If it is already in English, return it exactly as is.\n\n${messagesToTranslate.join("\n")}`;
      
      const completion = await openai.chat.completions.create({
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
      
      const newHistory = historyItems.map((item: any, index: number) => {
        if (item.type === "message" && translatedMap.has(index)) {
          return { ...item, content: translatedMap.get(index) };
        }
        return item;
      });
      
      log.history = newHistory;
      await chatLogRepo.save(log);
      console.log(`Successfully translated log ${log.id}`);
    } catch (e) {
      console.error(`Error translating log ${log.id}:`, e);
    }
  }
  
  console.log("Done.");
  await app.close();
  process.exit(0);
}

bootstrap();
