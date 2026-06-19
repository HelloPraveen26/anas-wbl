"use client";

import { useEffect, useRef, useState } from "react";
import {
  ConnectionState,
  Room,
  RoomEvent,
  Track,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type TranscriptionSegment,
} from "livekit-client";
import { Mic, MicOff, Phone, PhoneOff, X } from "lucide-react";
import { authManager } from "@/lib/auth";
import { getApiBaseUrl } from "@/lib/api";

type TranscriptMessage = {
  id: string;
  speaker: "user" | "agent" | "system";
  text: string;
  timestamp: number;
  final?: boolean;
};

type AgentState = "idle" | "initializing" | "listening" | "thinking" | "speaking";

const STATUS_LABEL: Record<string, string> = {
  disconnected: "Ready to call",
  connecting: "Connecting...",
  connected: "Waiting for agent...",
  initializing: "Agent initializing...",
  listening: "Agent listening",
  thinking: "Agent thinking...",
  speaking: "Agent speaking",
};

const STATUS_COLOR: Record<string, string> = {
  disconnected: "text-gray-400",
  connecting: "text-yellow-500",
  connected: "text-yellow-500",
  initializing: "text-yellow-500",
  listening: "text-emerald-500",
  thinking: "text-teal-400",
  speaking: "text-emerald-600",
};

type Props = {
  assistantId: string;
  onClose: () => void;
};

export function WebCallPanel({ assistantId, onClose }: Props) {
  const [connState, setConnState] = useState<ConnectionState>(
    ConnectionState.Disconnected,
  );
  const [agentState, setAgentState] = useState<AgentState | null>(null);
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [micEnabled, setMicEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [userCredits, setUserCredits] = useState<number | null>(null);
  const [secondsRemaining, setSecondsRemaining] = useState<number | null>(null);
  const [secondsElapsed, setSecondsElapsed] = useState<number>(0);
  const roomRef = useRef<Room | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      roomRef.current?.disconnect();
    };
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [messages.length]);

  const status =
    connState === ConnectionState.Connected
      ? agentState ?? "connected"
      : connState === ConnectionState.Connecting ||
          connState === ConnectionState.Reconnecting
        ? "connecting"
        : "disconnected";

  const isIdle = connState === ConnectionState.Disconnected;
  const isActive = connState === ConnectionState.Connected;

  function addMessage(m: TranscriptMessage) {
    setMessages((prev) => {
      const existing = prev.findIndex((p) => p.id === m.id);
      if (existing >= 0) {
        const updated = [...prev];
        updated[existing] = m;
        return updated;
      }
      return [...prev, m];
    });
  }

  // Timer countdown and count-up effect
  useEffect(() => {
    if (connState !== ConnectionState.Connected) {
      if (connState === ConnectionState.Disconnected) {
        setSecondsElapsed(0);
      }
      return;
    }

    if (secondsRemaining !== null && secondsRemaining <= 0) {
      addMessage({
        id: `timeout-${Date.now()}`,
        speaker: "system",
        text: "Credits depleted. Call ending...",
        timestamp: Date.now(),
      });
      endCall();
      return;
    }

    const interval = setInterval(() => {
      setSecondsElapsed((prev) => prev + 1);
      setSecondsRemaining((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
    }, 1000);

    return () => clearInterval(interval);
  }, [connState, secondsRemaining]);

  async function startCall() {
    if (busy || !isIdle) return;
    setBusy(true);
    setMessages([]);
    setSecondsRemaining(null);

    try {
      const token = authManager.getToken();
      if (!token) throw new Error("Authentication token not found");

      // Fetch freshest profile details to obtain exact credit balance
      let currentCredits = 0;
      try {
        const profileRes = await fetch(`${getApiBaseUrl()}/auth/profile`, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });
        if (profileRes.ok) {
          const profileData = await profileRes.json();
          currentCredits = Number(profileData.data?.user?.credits || profileData.user?.credits || 0);
          setUserCredits(currentCredits);
        } else {
          throw new Error("Profile endpoint returned error");
        }
      } catch (err) {
        console.error("Failed to fetch fresh user credits", err);
        const storedUser = authManager.getUser();
        currentCredits = Number(storedUser?.credits || 0);
        setUserCredits(currentCredits);
      }

      if (currentCredits <= 0) {
        throw new Error("Insufficient credits. Please recharge your account to start a web call.");
      }

      // Calculate max call length based on ₹3.85 per minute standard rate
      const maxSeconds = Math.floor((currentCredits / 3.85) * 60);
      setSecondsRemaining(maxSeconds);

      const res = await fetch(
        `${getApiBaseUrl()}/assistants/${assistantId}/web-call`,
        {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
        },
      );

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.message || `Failed to get token: ${res.status}`);
      }

      const data = await res.json();
      const { serverUrl: livekitUrl, participantToken } = data;

      const room = new Room({ adaptiveStream: true, dynacast: true });
      roomRef.current = room;

      room.on(RoomEvent.ConnectionStateChanged, (s) => setConnState(s));

      // Watch agent state via the lk.agent.state participant attribute
      room.on(
        RoomEvent.ParticipantAttributesChanged,
        (changed: Record<string, string>, participant: Participant) => {
          const state = (changed["lk.agent.state"] ??
            participant.attributes?.["lk.agent.state"]) as AgentState | undefined;
          if (state) setAgentState(state);
        },
      );

      room.on(
        RoomEvent.ParticipantConnected,
        (participant: RemoteParticipant) => {
          const attr = participant.attributes?.["lk.agent.state"] as
            | AgentState
            | undefined;
          if (attr) setAgentState(attr);
          addMessage({
            id: `agent-joined-${Date.now()}`,
            speaker: "system",
            text: "Agent joined the call",
            timestamp: Date.now(),
          });
        },
      );

      room.on(
        RoomEvent.TranscriptionReceived,
        (segments: TranscriptionSegment[], participant?: Participant) => {
          for (const seg of segments) {
            const isAgent =
              !!participant &&
              participant.identity !== room.localParticipant.identity;
            addMessage({
              id: seg.id,
              speaker: isAgent ? "agent" : "user",
              text: seg.text,
              timestamp: Date.now(),
              final: seg.final,
            });
          }
        },
      );

      room.on(
        RoomEvent.TrackSubscribed,
        (track: RemoteTrack, _pub: RemoteTrackPublication) => {
          if (track.kind === Track.Kind.Audio && audioRef.current) {
            track.attach(audioRef.current);
          }
        },
      );

      room.on(RoomEvent.Disconnected, () => {
        setConnState(ConnectionState.Disconnected);
        setAgentState(null);
        addMessage({
          id: `disc-${Date.now()}`,
          speaker: "system",
          text: "Call ended",
          timestamp: Date.now(),
        });
      });

      await room.connect(livekitUrl, participantToken);
      await room.localParticipant.setMicrophoneEnabled(true);

      addMessage({
        id: `start-${Date.now()}`,
        speaker: "system",
        text: "Connected — waiting for agent...",
        timestamp: Date.now(),
      });

      // Check existing remote participants for agent state
      for (const p of room.remoteParticipants.values()) {
        const attr = p.attributes?.["lk.agent.state"] as AgentState | undefined;
        if (attr) setAgentState(attr);
      }
    } catch (e) {
      addMessage({
        id: `error-${Date.now()}`,
        speaker: "system",
        text: `Error: ${(e as Error).message}`,
        timestamp: Date.now(),
      });
      roomRef.current?.disconnect();
      roomRef.current = null;
    } finally {
      setBusy(false);
    }
  }

  async function endCall() {
    await roomRef.current?.disconnect();
    roomRef.current = null;
  }

  async function toggleMic() {
    if (!roomRef.current) return;
    const newEnabled = !micEnabled;
    await roomRef.current.localParticipant.setMicrophoneEnabled(newEnabled);
    setMicEnabled(newEnabled);
  }

  return (
    <div className="sticky top-0 flex h-screen w-[380px] shrink-0 flex-col self-start border-l border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-950">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3 dark:border-gray-800">
        <div className="flex items-center gap-2">
          <div
            className={`h-2 w-2 rounded-full ${
              isIdle
                ? "bg-gray-400"
                : agentState === "listening" || agentState === "speaking"
                  ? "animate-pulse bg-emerald-500"
                  : "animate-pulse bg-yellow-500"
            }`}
          />
          <span className={`text-sm font-medium ${STATUS_COLOR[status] ?? "text-gray-400"}`}>
            {STATUS_LABEL[status] ?? status}
          </span>
        </div>
        <button
          onClick={onClose}
          className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-300"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Timer / Credit Bar */}
      {isActive && (
        <div className={`flex flex-col gap-1.5 border-b px-4 py-2 text-[11px] font-medium transition-all ${
          secondsRemaining !== null && secondsRemaining < 60
            ? "bg-red-50 text-red-600 animate-pulse border-red-100 dark:bg-red-950/20 dark:border-red-900/30"
            : "bg-emerald-50 text-emerald-700 border-emerald-100 dark:bg-emerald-950/20 dark:border-emerald-900/30"
        }`}>
          <div className="flex items-center justify-between">
            <span>Call Duration:</span>
            <span className="font-mono text-xs font-bold bg-white px-2 py-0.5 rounded shadow-sm dark:bg-gray-900 dark:text-gray-100">
              {Math.floor(secondsElapsed / 60)}:{(secondsElapsed % 60).toString().padStart(2, '0')}
            </span>
          </div>
          {secondsRemaining !== null && (
            <div className="flex items-center justify-between border-t border-dashed border-emerald-200/50 pt-1.5 mt-0.5 dark:border-gray-800">
              <span>Time Remaining:</span>
              <span className={`font-mono text-xs font-bold px-2 py-0.5 rounded shadow-sm ${
                secondsRemaining < 60
                  ? "bg-red-200 text-red-800 dark:bg-red-900 dark:text-red-100"
                  : "bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-100"
              }`}>
                {Math.floor(secondsRemaining / 60)}:{(secondsRemaining % 60).toString().padStart(2, '0')}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Transcript */}
      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto p-4">
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center text-center text-xs text-gray-400">
            <div>
              No transcript yet.
              <br />
              Start a call to see the conversation here.
            </div>
          </div>
        ) : (
          messages.map((m) => <Bubble key={m.id} m={m} />)
        )}
      </div>

      {/* Controls */}
      <div className="border-t border-gray-200 px-4 py-3 dark:border-gray-800">
        {isIdle ? (
          <button
            onClick={startCall}
            disabled={busy}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
          >
            <Phone className="h-4 w-4" />
            {busy ? "Starting..." : "Start Call"}
          </button>
        ) : isActive ? (
          <div className="flex items-center gap-2">
            <button
              onClick={toggleMic}
              className={`flex flex-1 items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors ${
                micEnabled
                  ? "bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                  : "bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-900/30 dark:text-red-400"
              }`}
            >
              {micEnabled ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
              {micEnabled ? "Mute" : "Unmute"}
            </button>
            <button
              onClick={endCall}
              className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-red-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-red-700"
            >
              <PhoneOff className="h-4 w-4" />
              End Call
            </button>
          </div>
        ) : null}
      </div>

      <audio ref={audioRef} autoPlay />
    </div>
  );
}

function Bubble({ m }: { m: TranscriptMessage }) {
  if (m.speaker === "system") {
    return (
      <div className="text-center text-[11px] text-gray-400">
        {m.text}
      </div>
    );
  }
  const isUser = m.speaker === "user";
  return (
    <div className={`flex gap-2 ${isUser ? "justify-end" : "justify-start"}`}>
      {!isUser && (
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400">
          <span className="text-xs font-bold">A</span>
        </div>
      )}
      <div
        className={`max-w-[80%] rounded-2xl px-4 py-2 text-sm ${
          isUser
            ? "rounded-tr-sm bg-teal-50 text-gray-800 dark:bg-teal-900/20 dark:text-gray-200"
            : "rounded-tl-sm bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200"
        } ${m.final === false ? "opacity-60" : ""}`}
      >
        <div className="mb-0.5 text-[10px] font-medium uppercase text-gray-400">
          {isUser ? "You" : "Agent"}
          {m.final === false && " ..."}
        </div>
        <div className="whitespace-pre-wrap leading-relaxed">{m.text}</div>
      </div>
      {isUser && (
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400">
          <span className="text-xs font-bold">U</span>
        </div>
      )}
    </div>
  );
}
