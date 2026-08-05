"use client";
import { useState, useEffect, useCallback } from "react";
import { Zap, Upload, Play, Pause, RefreshCw, Search, PhoneOff, AlertCircle, CheckCircle, FileSpreadsheet, ChevronDown, ChevronUp, Download, Trash2, Clock } from "lucide-react";
import { authManager } from "@/lib/auth";
import { getApiBaseUrl, api } from "@/lib/api";

interface Assistant { id: string; name: string; createdAt: string; }
interface CampaignSession {
  sessionId: string; sessionName: string; createdAt: string;
  triggerTime?: string | null; endTime?: string | null;
  totalCount: number; completedCount: number; failedCount: number;
  inProgressCount: number; pendingCount: number; isPaused: boolean;
}
interface CampaignEntry {
  id: string; agentPhone: string; customerPhone: string; status: string;
  retryCount: number; maxRetries: number; roomName: string | null;
  schedulerStartDate: string | null; schedulerEndDate: string | null;
  metadata: Record<string, any> | null;
}

export default function CampaignsPage() {
  const [assistants, setAssistants] = useState<Assistant[]>([]);
  const [selectedAssistantId, setSelectedAssistantId] = useState("");
  const [sessionName, setSessionName] = useState("");
  const [callDelaySeconds, setCallDelaySeconds] = useState(5);
  const [callHangupSeconds, setCallHangupSeconds] = useState(120);
  const [maxRetries, setMaxRetries] = useState(0);
  const [startDate, setStartDate] = useState("");
  const [startTime, setStartTime] = useState("");
  const [endDate, setEndDate] = useState("");
  const [endTime, setEndTime] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [sessions, setSessions] = useState<CampaignSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionSearch, setSessionSearch] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [entries, setEntries] = useState<CampaignEntry[]>([]);
  const [entriesLoading, setEntriesLoading] = useState(false);

  const headers = () => ({ Authorization: `Bearer ${authManager.getToken()}` });

  const fetchAssistants = useCallback(async () => {
    const res = await fetch(`${getApiBaseUrl()}/assistants`, { headers: headers() });
    if (res.ok) { const d = await res.json(); setAssistants(d); }
  }, []);

  const fetchSessions = useCallback(async () => {
    setSessionsLoading(true);
    try {
      const res = await fetch(`${getApiBaseUrl()}/call-campaigns/sessions`, { headers: headers() });
      if (res.ok) setSessions(await res.json());
    } finally { setSessionsLoading(false); }
  }, []);

  useEffect(() => {
    fetchAssistants();
    fetchSessions();
    const token = authManager.getToken();
    if (token) api.getProfile(token).then(r => {
      if (r.success && r.data?.user) {
        const u = r.data.user as any;
        if (u.callDelaySeconds) setCallDelaySeconds(u.callDelaySeconds);
        if (u.callHangupSeconds) setCallHangupSeconds(u.callHangupSeconds);
      }
    });
  }, []);

  const handleUpload = async () => {
    if (!file) { setMsg({ type: "err", text: "Please upload a CSV or XLSX file." }); return; }
    if (!selectedAssistantId) { setMsg({ type: "err", text: "Please select an assistant." }); return; }
    setLoading(true); setMsg(null);
    try {
      const token = authManager.getToken()!;
      await api.updateProfile(token, { callDelaySeconds, callHangupSeconds });
      const fd = new FormData();
      fd.append("file", file);
      fd.append("assistantId", selectedAssistantId);
      fd.append("maxRetries", String(maxRetries));
      if (sessionName.trim()) fd.append("sessionName", sessionName.trim());
      const schedulerStartDate = startDate && startTime ? `${startDate}T${startTime}` : startDate || "";
      const schedulerEndDate = endDate && endTime ? `${endDate}T${endTime}` : endDate || "";
      if (schedulerStartDate) fd.append("schedulerStartDate", schedulerStartDate);
      if (schedulerEndDate) fd.append("schedulerEndDate", schedulerEndDate);
      const res = await fetch(`${getApiBaseUrl()}/call-campaigns/upload`, { method: "POST", headers: headers(), body: fd });
      if (!res.ok) { const e = await res.json(); throw new Error(e.message); }
      const result = await res.json();
      const newSessionId: string = result.sessionId;
      setMsg({ type: "ok", text: `Session created with ${result.count} contacts! Queuing calls...` });
      setFile(null);

      // Auto-start the campaign immediately after upload
      const runRes = await fetch(`${getApiBaseUrl()}/call-campaigns/run`, {
        method: "POST",
        headers: { ...headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: newSessionId }),
      });
      if (runRes.ok) {
        const runResult = await runRes.json();
        setMsg({ type: "ok", text: `✅ Campaign started! ${runResult.enqueuedCount} calls queued.` });
      }
      fetchSessions();
    } catch (e: any) { setMsg({ type: "err", text: e.message }); }
    finally { setLoading(false); }
  };

  const startCampaign = async (sessionId: string) => {
    await fetch(`${getApiBaseUrl()}/call-campaigns/run`, { method: "POST", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ sessionId }) });
    fetchSessions(); if (expandedId === sessionId) fetchEntries(sessionId);
  };

  const pauseQueue = async () => { await fetch(`${getApiBaseUrl()}/call-campaigns/pause`, { method: "POST", headers: headers() }); fetchSessions(); };
  const resumeQueue = async () => { await fetch(`${getApiBaseUrl()}/call-campaigns/resume`, { method: "POST", headers: headers() }); fetchSessions(); };
  const retrigger = async (id: string) => { await fetch(`${getApiBaseUrl()}/call-campaigns/sessions/${id}/retrigger`, { method: "POST", headers: headers() }); fetchSessions(); if (expandedId === id) fetchEntries(id); };
  const retryEntry = async (id: string) => { await fetch(`${getApiBaseUrl()}/call-campaigns/entries/${id}/retry`, { method: "POST", headers: headers() }); if (expandedId) fetchEntries(expandedId); fetchSessions(); };
  const hangupEntry = async (id: string) => { await fetch(`${getApiBaseUrl()}/call-campaigns/entries/${id}/hangup`, { method: "POST", headers: headers() }); if (expandedId) fetchEntries(expandedId); fetchSessions(); };

  const deleteSession = async (sessionId: string) => {
    if (!confirm("Are you sure you want to delete this campaign session and all its contacts?")) return;
    try {
      const res = await fetch(`${getApiBaseUrl()}/call-campaigns/sessions/${sessionId}`, { method: "DELETE", headers: headers() });
      if (res.ok) {
        if (expandedId === sessionId) { setExpandedId(null); setEntries([]); }
        fetchSessions();
      }
    } catch (e: any) { setMsg({ type: "err", text: e.message }); }
  };

  const deleteEntry = async (id: string) => {
    if (!confirm("Are you sure you want to delete this contact entry?")) return;
    try {
      const res = await fetch(`${getApiBaseUrl()}/call-campaigns/entries/${id}`, { method: "DELETE", headers: headers() });
      if (res.ok) {
        if (expandedId) fetchEntries(expandedId);
        fetchSessions();
      }
    } catch (e: any) { setMsg({ type: "err", text: e.message }); }
  };

  const fetchEntries = async (sessionId: string) => {
    setEntriesLoading(true);
    try { const res = await fetch(`${getApiBaseUrl()}/call-campaigns/sessions/${sessionId}/entries`, { headers: headers() }); if (res.ok) setEntries(await res.json()); }
    finally { setEntriesLoading(false); }
  };

  const toggleExpand = (id: string) => {
    if (expandedId === id) { setExpandedId(null); setEntries([]); }
    else { setExpandedId(id); fetchEntries(id); }
  };

  const statusColor = (s: string) => {
    switch (s.toLowerCase()) {
      case "completed": case "success": return "bg-green-100 text-green-700";
      case "failed": return "bg-red-100 text-red-700";
      case "in-progress": return "bg-yellow-100 text-yellow-700";
      case "voicemail": return "bg-indigo-100 text-indigo-700";
      default: return "bg-gray-100 text-gray-600";
    }
  };

  const hangupLabel = (s: number) => s >= 3600 ? `${(s / 3600).toFixed(1)}hr` : s >= 60 ? `${Math.round(s / 60)}min` : `${s}s`;
  const filtered = sessions.filter(s => s.sessionName?.toLowerCase().includes(sessionSearch.toLowerCase()) || s.sessionId.includes(sessionSearch));

  const downloadCsvTemplate = () => {
    const rows = [
      ["assistant-phone", "customer-phone", "Name"],
      ["+13502072714", "+919361363667", "harsha"],
    ];
    const csv = rows.map(r => r.join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "campaign_template.csv"; a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-screen bg-gray-50 p-6">
      <div className="max-w-7xl mx-auto space-y-6">

        {/* Header */}
        <div className="bg-white border border-black rounded-xl p-6 flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
              <Zap className="w-6 h-6 text-emerald-500" /> Call Campaign
            </h1>
            <p className="text-sm text-gray-500 mt-0.5">Upload a contact list and assign an assistant to launch a call campaign.</p>
          </div>
          <button onClick={downloadCsvTemplate}
            className="flex items-center gap-2 px-4 py-2 border border-gray-200 hover:bg-gray-50 text-gray-600 text-sm font-semibold rounded-lg transition-colors">
            <Download className="w-4 h-4" /> Download CSV Template
          </button>
        </div>

        {/* Step 1 - Upload */}
        <div className="bg-white border border-gray-200 rounded-xl p-6 space-y-5">
          <div className="flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5 text-emerald-500" />
            <h2 className="font-bold text-gray-800">Step 1 — Upload Contact File</h2>
            <span className="text-xs text-gray-400">Accepted formats: .csv and .xlsx</span>
          </div>

          {/* Drop Zone */}
          <label className="relative flex flex-col items-center justify-center border-2 border-dashed border-gray-300 hover:border-emerald-400 rounded-xl p-12 cursor-pointer transition-colors bg-gray-50 hover:bg-emerald-50/20">
            <input type="file" accept=".csv,.xlsx,.xls" className="absolute inset-0 opacity-0 cursor-pointer"
              onChange={e => e.target.files?.[0] && setFile(e.target.files[0])} />
            <Upload className="w-10 h-10 text-gray-400 mb-3" />
            {file ? (
              <span className="font-semibold text-emerald-600">{file.name}</span>
            ) : (
              <>
                <span className="text-gray-700 font-medium">Drag & drop your file here</span>
                <span className="text-sm text-emerald-500 mt-1">or click to browse</span>
                <span className="text-xs text-gray-400 mt-1">Supported: .csv, .xlsx</span>
              </>
            )}
          </label>

          {/* Session Name + Calls Per Minute */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div>
              <label className="text-xs font-bold uppercase tracking-wide text-gray-700 mb-1.5 block">Session Name Label</label>
              <input
                value={sessionName}
                onChange={e => setSessionName(e.target.value)}
                placeholder="e.g. June Campaign Batch 1"
                className="w-full h-10 px-3 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-400"
              />
            </div>
            <div>
              <div className="flex justify-between mb-1.5">
                <label className="text-xs font-bold uppercase tracking-wide text-gray-700">Number of Calls Per Minute</label>
                <span className="text-xs font-bold text-emerald-600">{callDelaySeconds}s delaySeconds</span>
              </div>
              <input type="range" min="4" max="7" step="1" value={callDelaySeconds}
                onChange={e => setCallDelaySeconds(+e.target.value)}
                className="w-full accent-emerald-500" />
              <div className="flex justify-between text-xs text-gray-400 mt-0.5">
                <span>FAST</span><span className="text-gray-400 text-[10px]">Standard pace: ~12 calls/min</span><span>STEADY</span>
              </div>
            </div>
          </div>

          {/* Auto Hangup */}
          <div>
            <div className="flex justify-between mb-1">
              <label className="text-xs font-bold uppercase tracking-wide text-gray-500 flex items-center gap-1">
                ⏱ Auto-Hangup
              </label>
              <span className="text-xs font-bold text-gray-700">{hangupLabel(callHangupSeconds)}</span>
            </div>
            <input type="range" min="10" max="3600" step="10" value={callHangupSeconds}
              onChange={e => setCallHangupSeconds(+e.target.value)}
              className="w-full accent-gray-500" />
            <div className="flex justify-between text-xs text-gray-400 mt-0.5">
              <span>10S</span><span className="text-gray-400 text-[10px]">Maximum duration a call will stay connected</span><span>1HR</span>
            </div>
          </div>

          {/* Scheduler & Retries */}
          <div className="border-t pt-4">
            <p className="text-xs font-bold uppercase tracking-wide text-gray-500 mb-3 flex items-center gap-1">
              ⏰ Scheduler & Retry Settings (Optional)
            </p>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="text-xs font-semibold text-gray-600 mb-1.5 block">Start Date & Time</label>
                <div className="flex gap-2">
                  <input
                    type="date"
                    value={startDate}
                    onChange={e => setStartDate(e.target.value)}
                    className="flex-1 h-10 px-3 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-400"
                  />
                  <input
                    type="time"
                    value={startTime}
                    onChange={e => setStartTime(e.target.value)}
                    className="w-28 h-10 px-3 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-400"
                  />
                </div>
              </div>
              <div>
                <label className="text-xs font-semibold text-gray-600 mb-1.5 block">End Date & Time</label>
                <div className="flex gap-2">
                  <input
                    type="date"
                    value={endDate}
                    onChange={e => setEndDate(e.target.value)}
                    className="flex-1 h-10 px-3 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-400"
                  />
                  <input
                    type="time"
                    value={endTime}
                    onChange={e => setEndTime(e.target.value)}
                    className="w-28 h-10 px-3 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-400"
                  />
                </div>
              </div>
              <div>
                <div className="flex justify-between mb-1.5">
                  <label className="text-xs font-semibold text-gray-600">↺ Failed Call Retries</label>
                  <span className="text-xs font-bold text-emerald-600">{maxRetries === 0 ? "No Retries" : `${maxRetries} MAX`}</span>
                </div>
                <input type="range" min="0" max="5" step="1" value={maxRetries}
                  onChange={e => setMaxRetries(+e.target.value)}
                  className="w-full accent-emerald-600 mt-2" />
                <div className="flex justify-between text-xs text-gray-400 mt-0.5"><span>NONE</span><span>5 MAX</span></div>
                <p className="text-[10px] text-gray-400 mt-1">Times failed or unanswered calls will be retriggered</p>
              </div>
            </div>
          </div>
        </div>

        {/* Step 2 - Select Assistant */}
        <div className="bg-white border border-gray-200 rounded-xl p-6 space-y-4">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 bg-emerald-100 rounded-lg flex items-center justify-center">
              <Zap className="w-4 h-4 text-emerald-500" />
            </div>
            <div>
              <h2 className="font-bold text-gray-800">Step 2 — Select an Assistant</h2>
              <p className="text-xs text-gray-400">Choose the assistant that will handle the campaign calls.</p>
            </div>
          </div>
          <div className="space-y-2">
            {assistants.length === 0 ? (
              <p className="text-sm text-gray-400 py-4 text-center">No assistants found. Create one first.</p>
            ) : assistants.map(a => (
              <label key={a.id} className={`flex items-center gap-3 p-3 border rounded-xl cursor-pointer transition-all ${selectedAssistantId === a.id ? "border-emerald-400 bg-emerald-50" : "border-gray-200 hover:border-gray-300"}`}>
                <input type="radio" name="assistant" value={a.id} checked={selectedAssistantId === a.id}
                  onChange={() => setSelectedAssistantId(a.id)} className="accent-emerald-500" />
                <div className="w-8 h-8 bg-gray-100 rounded-lg flex items-center justify-center text-gray-500 text-xs">🎤</div>
                <div>
                  <p className="text-sm font-semibold text-gray-800">{a.name}</p>
                  <p className="text-xs text-gray-400">{new Date(a.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}</p>
                </div>
              </label>
            ))}
          </div>
        </div>

        {/* Validation + Action Buttons */}
        <div className="bg-white border border-gray-200 rounded-xl p-4 flex items-center justify-between gap-4">
          <div className="space-y-1">
            {!file && <p className="text-xs text-orange-500 flex items-center gap-1"><AlertCircle className="w-3 h-3" /> Please upload a CSV or XLSX file.</p>}
            {!selectedAssistantId && <p className="text-xs text-orange-500 flex items-center gap-1"><AlertCircle className="w-3 h-3" /> Please select an assistant.</p>}
            {msg && (
              <p className={`text-xs flex items-center gap-1 ${msg.type === "ok" ? "text-green-600" : "text-red-500"}`}>
                {msg.type === "ok" ? <CheckCircle className="w-3 h-3" /> : <AlertCircle className="w-3 h-3" />} {msg.text}
              </p>
            )}
          </div>
          <div className="flex gap-3 flex-shrink-0">
            <button onClick={handleUpload} disabled={loading}
              className="flex items-center gap-2 px-5 py-2.5 bg-gray-200 hover:bg-gray-300 text-gray-700 rounded-lg text-sm font-semibold transition-colors disabled:opacity-50">
              <Upload className="w-4 h-4" /> {loading ? "Uploading..." : "Upload"}
            </button>
            <button onClick={() => { if (sessions[0]) startCampaign(sessions[0].sessionId); }}
              className="flex items-center gap-2 px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-sm font-semibold transition-colors shadow-md shadow-emerald-500/20">
              <Play className="w-4 h-4" /> Start Campaign
            </button>
          </div>
        </div>

        {/* Call Campaign Sessions */}
        <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
          <div className="flex items-center justify-between p-4 border-b border-gray-100">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 bg-emerald-100 rounded-lg flex items-center justify-center">
                <Zap className="w-4 h-4 text-emerald-500" />
              </div>
              <div>
                <h2 className="font-bold text-gray-800">Call Campaign Sessions</h2>
                <p className="text-xs text-gray-400">Showing {filtered.length} of {sessions.length} campaign upload batches</p>
              </div>
            </div>
            <span className="text-sm font-bold text-gray-500">{sessions.length} Sessions</span>
          </div>

          <div className="p-4 flex items-center justify-between gap-3 border-b border-gray-100">
            <div className="relative flex-1 max-w-xs">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
              <input value={sessionSearch} onChange={e => setSessionSearch(e.target.value)}
                placeholder="Search Uploaded Session"
                className="w-full pl-9 pr-3 h-9 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-400" />
            </div>
            <div className="flex gap-2">
              <button onClick={pauseQueue} className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-lg transition-colors">
                <Pause className="w-3 h-3" /> Pause Queue
              </button>
              <button onClick={resumeQueue} className="flex items-center gap-1.5 px-3 py-1.5 border border-gray-200 hover:bg-gray-50 text-gray-600 text-xs font-semibold rounded-lg transition-colors">
                <Play className="w-3 h-3" /> Resume
              </button>
              <button onClick={fetchSessions} className="flex items-center gap-1.5 px-3 py-1.5 border border-gray-200 hover:bg-gray-50 text-gray-600 text-xs font-semibold rounded-lg transition-colors">
                <RefreshCw className="w-3 h-3" />
              </button>
            </div>
          </div>

          {sessionsLoading ? (
            <div className="flex items-center justify-center py-16">
              <div className="w-8 h-8 border-2 border-emerald-200 border-t-emerald-500 rounded-full animate-spin" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center text-gray-400">
              <div className="w-16 h-16 bg-gray-100 rounded-full flex items-center justify-center mb-3 text-2xl">📞</div>
              <p className="font-semibold text-gray-600 text-sm">No Campaign Sessions</p>
              <p className="text-xs mt-1">Upload a campaign template above to start executing calling sessions.</p>
            </div>
          ) : (
            <div className="divide-y divide-gray-100">
              {filtered.map(s => {
                const done = s.completedCount + s.failedCount;
                const pct = s.totalCount > 0 ? Math.round((done / s.totalCount) * 100) : 0;
                const isOpen = expandedId === s.sessionId;
                return (
                  <div key={s.sessionId}>
                    <div className="p-4 hover:bg-gray-50 transition-colors">
                      <div className="flex items-center justify-between gap-4">
                        <button onClick={() => toggleExpand(s.sessionId)} className="flex-1 text-left">
                          <div className="flex items-center gap-2">
                            <p className="font-semibold text-gray-800 text-sm">{s.sessionName || s.sessionId}</p>
                            {isOpen ? <ChevronUp className="w-4 h-4 text-gray-400" /> : <ChevronDown className="w-4 h-4 text-gray-400" />}
                          </div>
                          <div className="flex items-center gap-4 text-xs text-gray-400 mt-1 flex-wrap">
                            <span>Created: {new Date(s.createdAt).toLocaleString()}</span>
                            <span className="flex items-center gap-1 text-emerald-600 font-medium">
                              <Clock className="w-3 h-3" /> Trigger: {s.triggerTime ? new Date(s.triggerTime).toLocaleString() : "Not triggered yet"}
                            </span>
                            <span className="flex items-center gap-1 text-purple-600 font-medium">
                              ⏱ End: {s.endTime ? new Date(s.endTime).toLocaleString() : (s.inProgressCount > 0 || s.pendingCount > 0 ? "Running..." : "-")}
                            </span>
                          </div>
                          <div className="flex items-center gap-3 mt-2">
                            <div className="flex-1 bg-gray-100 h-1.5 rounded-full overflow-hidden max-w-xs">
                              <div className="bg-emerald-500 h-full rounded-full transition-all" style={{ width: `${pct}%` }} />
                            </div>
                            <span className="text-xs text-gray-500">{done}/{s.totalCount}</span>
                          </div>
                        </button>
                        <div className="flex items-center gap-3 text-center">
                          <div><p className="text-sm font-bold text-green-600">{s.completedCount}</p><p className="text-[10px] text-gray-400">Done</p></div>
                          <div><p className="text-sm font-bold text-red-500">{s.failedCount}</p><p className="text-[10px] text-gray-400">Failed</p></div>
                          <div><p className="text-sm font-bold text-yellow-500">{s.inProgressCount}</p><p className="text-[10px] text-gray-400">Active</p></div>
                          <div><p className="text-sm font-bold text-gray-500">{s.pendingCount}</p><p className="text-[10px] text-gray-400">Pending</p></div>
                        </div>
                        <div className="flex items-center gap-2">
                          <button onClick={() => startCampaign(s.sessionId)} disabled={s.pendingCount === 0}
                            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-semibold rounded-lg flex items-center gap-1">
                            <Play className="w-3 h-3" /> Start
                          </button>
                          <button onClick={() => retrigger(s.sessionId)} disabled={s.failedCount === 0}
                            className="px-3 py-1.5 border border-gray-200 hover:bg-gray-50 disabled:opacity-40 text-gray-600 text-xs font-semibold rounded-lg flex items-center gap-1">
                            <RefreshCw className="w-3 h-3" /> Retry Failed
                          </button>
                          <button onClick={(e) => { e.stopPropagation(); deleteSession(s.sessionId); }}
                            className="p-1.5 border border-red-200 hover:bg-red-50 text-red-500 rounded-lg flex items-center gap-1 transition-colors" title="Delete Session">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>

                    {isOpen && (
                      <div className="bg-gray-50 border-t border-gray-100 px-4 pb-4">
                        {entriesLoading ? (
                          <div className="flex justify-center py-8"><div className="w-6 h-6 border-2 border-emerald-200 border-t-emerald-500 rounded-full animate-spin" /></div>
                        ) : entries.length === 0 ? (
                          <p className="text-center text-xs text-gray-400 py-6">No contacts in this session.</p>
                        ) : (
                          <div className="overflow-x-auto mt-3 rounded-xl border border-gray-200 bg-white">
                            <table className="w-full text-xs">
                              <thead><tr className="bg-gray-50 border-b border-gray-100 text-gray-500 uppercase font-bold">
                                <th className="px-4 py-2.5 text-left">Customer</th>
                                <th className="px-4 py-2.5 text-left">Agent</th>
                                <th className="px-4 py-2.5 text-center">Status</th>
                                <th className="px-4 py-2.5 text-center">Retries</th>
                                <th className="px-4 py-2.5 text-left">Metadata</th>
                                <th className="px-4 py-2.5 text-right">Actions</th>
                              </tr></thead>
                              <tbody className="divide-y divide-gray-100">
                                {entries.map(e => (
                                  <tr key={e.id} className="hover:bg-gray-50">
                                    <td className="px-4 py-2.5 font-medium text-gray-800">{e.customerPhone}</td>
                                    <td className="px-4 py-2.5 text-gray-500">{e.agentPhone}</td>
                                    <td className="px-4 py-2.5 text-center"><span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${statusColor(e.status)}`}>{e.status}</span></td>
                                    <td className="px-4 py-2.5 text-center text-gray-500">{e.retryCount}/{e.maxRetries}</td>
                                    <td className="px-4 py-2.5 text-gray-400 max-w-[180px] truncate">
                                      {e.metadata ? Object.entries(e.metadata).map(([k, v]) => `${k}: ${v}`).join(", ") : "-"}
                                    </td>
                                    <td className="px-4 py-2.5 text-right">
                                      <div className="flex items-center justify-end gap-1">
                                        {e.status === "failed" && <button onClick={() => retryEntry(e.id)} className="px-2 py-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-600 rounded font-bold text-[10px]">Retry</button>}
                                        {e.status === "in-progress" && e.roomName && <button onClick={() => hangupEntry(e.id)} className="p-1 bg-red-50 hover:bg-red-100 text-red-500 rounded" title="Hangup Call"><PhoneOff className="w-3 h-3" /></button>}
                                        <button onClick={() => deleteEntry(e.id)} className="p-1 bg-red-50 hover:bg-red-100 text-red-500 rounded transition-colors" title="Delete Entry"><Trash2 className="w-3 h-3" /></button>
                                      </div>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
