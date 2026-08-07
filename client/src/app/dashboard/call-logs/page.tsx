"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { FileText, Download, ChevronDown, Filter, RotateCcw, Loader2, X } from "lucide-react";
import { authManager } from "@/lib/auth";
import { getApiBaseUrl } from "@/lib/api";

// Global request cache to prevent duplicate requests across all instances
const globalRequestCache = new Map<
  string,
  { timestamp: number; promise: Promise<any> }
>();
const CACHE_DURATION = 1000; // 1 second cache

interface CallLog {
  id: string;
  roomName?: string;
  sessionId?: string;
  assistantId: string;
  assistantName?: string;
  assistantPhone: string;
  customerPhone: string;
  type: string;
  callStatus: string;
  startTime: string;
  duration: string;
  cost: number;
  createdAt: string;
}

interface Message {
  role: "assistant" | "user" | string;
  content: string;
  interrupted?: boolean;
}

interface ChatLog {
  id: string;
  callLogId: string;
  roomName: string;
  history: Message[];
  createdAt: string;
  updatedAt: string;
  assistantPhone: string;
  customerPhone: string;
  assistantName: string;
}

interface PaginationMeta {
  currentPage: number;
  itemsPerPage: number;
  totalItems: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

interface CallLogsResponse {
  data: CallLog[];
  pagination: PaginationMeta;
}

export default function CallLogsPage() {
  // Filter states
  const [statusFilter, setStatusFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [customerPhoneFilter, setCustomerPhoneFilter] = useState("");
  const [assistantFilter, setAssistantFilter] = useState("");
  const [fromDateFilter, setFromDateFilter] = useState("");
  const [toDateFilter, setToDateFilter] = useState("");
  const [roomNameFilter, setRoomNameFilter] = useState("");
  const [isFiltersExpanded, setIsFiltersExpanded] = useState(true);

  // Data states
  const [callLogs, setCallLogs] = useState<CallLog[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [isExporting, setIsExporting] = useState(false);

  // Modal / Transcript states
  const [selectedCall, setSelectedCall] = useState<CallLog | null>(null);
  const [chatLog, setChatLog] = useState<ChatLog | null>(null);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [toolConfigs, setToolConfigs] = useState<any[]>([]);
  const [loadingTools, setLoadingTools] = useState(false);

  const itemsPerPage = 50;
  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(false);
  const lastRequestRef = useRef<string>("");
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null);
  const isRequestInFlightRef = useRef(false);

  // Helper function to get authenticated headers
  const getAuthHeaders = () => {
    const token = authManager.getToken();
    return {
      accept: "application/json",
      Authorization: token ? `Bearer ${token}` : "",
    };
  };

  // Fetch call logs from backend with global deduplication
  const fetchCallLogs = useCallback(
    async (
      page: number = 1,
      filters: {
        type?: string;
        callStatus?: string;
        customerPhone?: string;
        assistant?: string;
        fromDate?: string;
        toDate?: string;
        roomName?: string;
      } = {},
    ) => {
      // Build request key for deduplication
      const requestKey = `call-logs-${page}-${filters.type || ""}-${filters.callStatus || ""}-${filters.customerPhone || ""}-${filters.assistant || ""}-${filters.fromDate || ""}-${filters.toDate || ""}-${filters.roomName || ""}`;
      const now = Date.now();

      // Check global cache first
      const cached = globalRequestCache.get(requestKey);
      if (cached && now - cached.timestamp < CACHE_DURATION) {
        console.log("[CallLogs] Using cached request:", requestKey);
        try {
          await cached.promise;
          return;
        } catch (e) {
          // If cached promise failed, continue to make new request
          globalRequestCache.delete(requestKey);
        }
      }

      // Skip if this exact request is already in flight locally
      if (
        isRequestInFlightRef.current ||
        lastRequestRef.current === requestKey
      ) {
        console.log("[CallLogs] Skipping duplicate local request:", requestKey);
        return;
      }

      console.log("[CallLogs] Making new request:", requestKey);
      isRequestInFlightRef.current = true;
      lastRequestRef.current = requestKey;

      const requestPromise = (async () => {
        try {
          // Cancel any pending requests
          if (abortControllerRef.current) {
            abortControllerRef.current.abort();
          }

          // Create new abort controller for this request
          abortControllerRef.current = new AbortController();

          const token = authManager.getToken();
          if (!token) {
            console.error("No authentication token found");
            setError("Authentication token not found. Please log in again.");
            isRequestInFlightRef.current = false;
            return;
          }

          // Build query parameters
          const params = new URLSearchParams({
            page: page.toString(),
            limit: itemsPerPage.toString(),
          });

          if (filters.type) {
            params.append("type", filters.type);
          }
          if (filters.callStatus) {
            params.append("callStatus", filters.callStatus);
          }
          if (filters.customerPhone) {
            params.append("customerPhone", filters.customerPhone);
          }
          if (filters.assistant) {
            params.append("assistant", filters.assistant);
          }
          if (filters.fromDate) {
            params.append("fromDate", filters.fromDate);
          }
          if (filters.toDate) {
            params.append("toDate", filters.toDate);
          }
          if (filters.roomName) {
            params.append("roomName", filters.roomName);
          }

          const url = `${getApiBaseUrl()}/call-logs?${params.toString()}`;
          console.log("[CallLogs] Fetching:", url);

          const response = await fetch(url, {
            headers: getAuthHeaders(),
            signal: abortControllerRef.current.signal,
          });

          if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
          }

          const data: CallLogsResponse = await response.json();
          setCallLogs(data.data);
          setPagination(data.pagination);
          setError(null);
          console.log("[CallLogs] Request successful:", requestKey);
        } catch (error) {
          // Ignore abort errors
          if (error instanceof Error && error.name === "AbortError") {
            console.log("[CallLogs] Request aborted:", requestKey);
            return;
          }
          console.error("Error fetching call logs:", error);
          setError(
            error instanceof Error
              ? error.message
              : "Failed to fetch call logs",
          );
          setCallLogs([]);
          setPagination(null);
        } finally {
          isRequestInFlightRef.current = false;
          // Clean up cache after delay
          setTimeout(() => {
            globalRequestCache.delete(requestKey);
          }, CACHE_DURATION);
        }
      })();

      // Store in global cache
      globalRequestCache.set(requestKey, {
        timestamp: now,
        promise: requestPromise,
      });

      await requestPromise;
    },
    [itemsPerPage],
  );

  // Helper function to get current filters
  const getCurrentFilters = () => {
    const filters: {
      type?: string;
      callStatus?: string;
      customerPhone?: string;
      assistant?: string;
      fromDate?: string;
      toDate?: string;
      roomName?: string;
    } = {};
    if (statusFilter) {
      filters.callStatus = statusFilter;
    }
    if (typeFilter) {
      filters.type = typeFilter;
    }
    if (customerPhoneFilter) {
      filters.customerPhone = customerPhoneFilter;
    }
    if (assistantFilter) {
      filters.assistant = assistantFilter;
    }
    if (fromDateFilter) {
      filters.fromDate = fromDateFilter;
    }
    if (toDateFilter) {
      filters.toDate = toDateFilter;
    }
    if (roomNameFilter) {
      filters.roomName = roomNameFilter;
    }
    return filters;
  };

  // Consolidated effect for fetching data with debouncing
  useEffect(() => {
    // Clear any pending debounce
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }

    // Skip the first render to avoid duplicate initial load
    if (!isMountedRef.current) {
      isMountedRef.current = true;
      console.log("[CallLogs] Initial mount");
      setLoading(true);
      fetchCallLogs(currentPage, getCurrentFilters()).finally(() => {
        setLoading(false);
      });
      return;
    }

    // Debounce subsequent requests by 500ms
    console.log("[CallLogs] Scheduling request after debounce");
    debounceTimerRef.current = setTimeout(() => {
      fetchCallLogs(currentPage, getCurrentFilters());
    }, 500);

    // Cleanup function
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [
    currentPage,
    statusFilter,
    typeFilter,
    customerPhoneFilter,
    assistantFilter,
    fromDateFilter,
    toDateFilter,
    roomNameFilter,
    fetchCallLogs,
  ]);

  // Reset to first page ONLY when filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [
    statusFilter,
    typeFilter,
    customerPhoneFilter,
    assistantFilter,
    fromDateFilter,
    toDateFilter,
    roomNameFilter,
  ]);

  // Fetch call logs, history, and tool configurations to extract collected parameter values
  const handleShowData = async (call: CallLog) => {
    setSelectedCall(call);
    setChatLog(null);
    setToolConfigs([]);
    setTranscriptError(null);
    setLoadingTranscript(true);
    setLoadingTools(true);

    try {
      const url = `${getApiBaseUrl()}/chat-logs/by-call-log/${call.id}`;
      const response = await fetch(url, {
        headers: getAuthHeaders(),
      });

      if (response.status === 404) {
        setTranscriptError("No conversation history recorded for this call yet.");
      } else if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      } else {
        const data = await response.json();
        setChatLog(data);
      }
    } catch (err) {
      console.error("Error fetching transcript:", err);
      setTranscriptError("Failed to load call details. Please try again.");
    } finally {
      setLoadingTranscript(false);
    }

    try {
      const url = `${getApiBaseUrl()}/assistants/tool-config/${call.assistantId}`;
      const response = await fetch(url, {
        headers: getAuthHeaders(),
      });

      if (response.ok) {
        const resData = await response.json();
        if (resData.success) {
          setToolConfigs(resData.data || []);
        }
      }
    } catch (err) {
      console.error("Error fetching tool configs:", err);
    } finally {
      setLoadingTools(false);
    }
  };

  // Use pagination from API response
  const totalPages = pagination?.totalPages || 1;
  const paginatedCalls = callLogs;
  const filteredCalls = callLogs;

  const formatStartTime = (isoString: string) => {
    const date = new Date(isoString);
    return (
      date.toLocaleDateString() +
      " " +
      date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    );
  };

  const formatCost = (cost: any) => {
    const numericCost = parseFloat(cost);
    return isNaN(numericCost) ? "0.00" : numericCost.toFixed(2);
  };

  const getStatusColor = (status: string) => {
    if (!status) return "text-gray-600 bg-gray-50";
    switch (status.toLowerCase().replace(/-/g, " ").trim()) {
      case "completed":
      case "success":
        return "text-green-600 bg-green-50";
      case "failed":
        return "text-red-600 bg-red-50";
      case "missed":
        return "text-yellow-600 bg-yellow-50";
      case "unanswered":
        return "text-orange-600 bg-orange-50";
      case "in progress":
      case "inprogress":
        return "text-blue-600 bg-blue-50";
      default:
        return "text-gray-600 bg-gray-50";
    }
  };

  const getTypeColor = (type: string) => {
    return type.toLowerCase() === "inbound"
      ? "text-blue-600 bg-blue-50"
      : "text-orange-600 bg-orange-50";
  };

  const exportToCSV = async () => {
    setIsExporting(true);
    try {
      const filters = getCurrentFilters();
      const params = new URLSearchParams({
        export: "true",
      });

      if (filters.type) params.append("type", filters.type);
      if (filters.callStatus) params.append("callStatus", filters.callStatus);
      if (filters.customerPhone) params.append("customerPhone", filters.customerPhone);
      if (filters.assistant) params.append("assistant", filters.assistant);
      if (filters.fromDate) params.append("fromDate", filters.fromDate);
      if (filters.toDate) params.append("toDate", filters.toDate);
      if (filters.roomName) params.append("roomName", filters.roomName);

      const url = `${getApiBaseUrl()}/call-logs?${params.toString()}`;
      const response = await fetch(url, {
        headers: getAuthHeaders(),
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const responseData: CallLogsResponse = await response.json();
      const exportData = responseData.data;

      const headers = [
        "Room Name",
        "Assistant ID",
        "Assistant",
        "Assistant Phone",
        "Customer Phone",
        "Type",
        "Call Status",
        "Start Time",
        "Duration",
        "Cost",
      ];

      const csvContent = [
        headers.join(","),
        ...exportData.map((call) =>
          [
            `"${call.roomName ?? call.sessionId ?? ""}"`,
            `"${call.assistantId}"`,
            `"${call.assistantName ?? ""}"`,
            `"${call.assistantPhone}"`,
            `"${call.customerPhone}"`,
            `"${call.type}"`,
            `"${call.callStatus}"`,
            `"${call.startTime}"`,
            `"${call.duration}"`,
            call.cost,
          ].join(","),
        ),
      ].join("\n");

      const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
      const link = document.createElement("a");
      const urlBlob = URL.createObjectURL(blob);
      link.setAttribute("href", urlBlob);
      link.setAttribute(
        "download",
        `call-logs-${new Date().toISOString().split("T")[0]}.csv`,
      );
      link.style.visibility = "hidden";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(urlBlob);
    } catch (err) {
      console.error("Export failed:", err);
      alert("Failed to export call logs. Please try again.");
    } finally {
      setIsExporting(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-[#f8f9fa] p-6 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-teal-600 mx-auto mb-4"></div>
          <p className="text-gray-600 font-medium">Loading call logs...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-[#f8f9fa] p-6 flex items-center justify-center">
        <div className="text-center">
          <p className="text-red-600 mb-4 font-semibold">Error loading call logs: {error}</p>
          <button
            onClick={() => window.location.reload()}
            className="px-5 py-2.5 bg-teal-600 text-white rounded-xl hover:bg-teal-700 font-bold transition-all shadow"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f8f9fa] p-4 md:p-6 space-y-6 relative">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 bg-gray-100 rounded-xl">
            <FileText className="h-6 w-6 text-gray-700" />
          </div>
          <div>
            <h2 className="text-lg md:text-xl font-bold text-gray-900">
              Call Logs
            </h2>
            <p className="text-xs md:text-sm text-gray-500 font-semibold">
              View and manage call logs for your assistants.
            </p>
          </div>
        </div>

        <button
          onClick={exportToCSV}
          disabled={isExporting}
          className="flex items-center gap-2 px-5 py-2.5 bg-[#8b5cf6] hover:bg-[#7c3aed] text-white rounded-xl transition-all text-sm font-semibold shadow-sm hover:shadow active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed justify-center w-full sm:w-auto"
        >
          {isExporting ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Download className="h-4 w-4" />
          )}
          {isExporting ? "Exporting..." : "Export CSV"}
        </button>
      </div>

      {/* Filters Card */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        <button
          onClick={() => setIsFiltersExpanded(!isFiltersExpanded)}
          className="w-full px-6 py-4 flex items-center justify-between bg-white hover:bg-gray-50/50 transition-colors border-b border-gray-100"
        >
          <div className="flex items-center gap-2 text-gray-700 font-bold">
            <Filter className="h-4 w-4 text-gray-500" />
            <span className="text-sm font-semibold tracking-wide">Filters</span>
          </div>
          <ChevronDown
            className={`h-5 w-5 text-gray-400 transition-transform duration-200 ${
              isFiltersExpanded ? "transform rotate-180" : ""
            }`}
          />
        </button>

        {isFiltersExpanded && (
          <div className="p-6 bg-white space-y-4 animate-in slide-in-from-top-2 duration-200">
            {/* Row 1 */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <div>
                <label className="block text-[11px] font-black text-gray-400 uppercase tracking-wider mb-2">
                  Call Status
                </label>
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="w-full px-4 py-2 bg-white border border-gray-200 rounded-lg text-sm text-gray-855 focus:ring-2 focus:ring-teal-500 focus:border-teal-500 outline-none transition-all font-medium text-gray-700"
                >
                  <option value="">All Statuses</option>
                  <option value="completed">Completed</option>
                  <option value="success">Success</option>
                  <option value="failed">Failed</option>
                  <option value="missed">Missed</option>
                  <option value="unanswered">Unanswered</option>
                  <option value="in-progress">In Progress</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-black text-gray-400 uppercase tracking-wider mb-2">
                  Type
                </label>
                <select
                  value={typeFilter}
                  onChange={(e) => setTypeFilter(e.target.value)}
                  className="w-full px-4 py-2 bg-white border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-teal-500 focus:border-teal-500 outline-none transition-all font-medium text-gray-700"
                >
                  <option value="">All Types</option>
                  <option value="inbound">Inbound</option>
                  <option value="outbound">Outbound</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-black text-gray-400 uppercase tracking-wider mb-2">
                  Customer Phone
                </label>
                <input
                  type="text"
                  placeholder="Search phone..."
                  value={customerPhoneFilter}
                  onChange={(e) => setCustomerPhoneFilter(e.target.value)}
                  className="w-full px-4 py-2 bg-white border border-gray-200 rounded-lg text-sm text-gray-800 focus:ring-2 focus:ring-teal-500 focus:border-teal-500 outline-none transition-all placeholder-gray-400 font-medium"
                />
              </div>
            </div>

            {/* Row 2 */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <div>
                <label className="block text-[11px] font-black text-gray-400 uppercase tracking-wider mb-2">
                  Assistant
                </label>
                <input
                  type="text"
                  placeholder="Search assistant..."
                  value={assistantFilter}
                  onChange={(e) => setAssistantFilter(e.target.value)}
                  className="w-full px-4 py-2 bg-white border border-gray-200 rounded-lg text-sm text-gray-800 focus:ring-2 focus:ring-teal-500 focus:border-teal-500 outline-none transition-all placeholder-gray-400 font-medium"
                />
              </div>

              <div>
                <label className="block text-[11px] font-black text-gray-400 uppercase tracking-wider mb-2">
                  From Date
                </label>
                <input
                  type="date"
                  value={fromDateFilter}
                  onChange={(e) => setFromDateFilter(e.target.value)}
                  className="w-full px-4 py-2 bg-white border border-gray-200 rounded-lg text-sm text-gray-800 focus:ring-2 focus:ring-teal-500 focus:border-teal-500 outline-none transition-all placeholder-gray-400 font-medium"
                />
              </div>

              <div>
                <label className="block text-[11px] font-black text-gray-400 uppercase tracking-wider mb-2">
                  To Date
                </label>
                <input
                  type="date"
                  value={toDateFilter}
                  onChange={(e) => setToDateFilter(e.target.value)}
                  className="w-full px-4 py-2 bg-white border border-gray-200 rounded-lg text-sm text-gray-800 focus:ring-2 focus:ring-teal-500 focus:border-teal-500 outline-none transition-all placeholder-gray-400 font-medium"
                />
              </div>
            </div>

            {/* Row 3 */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <div>
                <label className="block text-[11px] font-black text-gray-400 uppercase tracking-wider mb-2">
                  Room Name
                </label>
                <input
                  type="text"
                  placeholder="Search session ID..."
                  value={roomNameFilter}
                  onChange={(e) => setRoomNameFilter(e.target.value)}
                  className="w-full px-4 py-2 bg-white border border-gray-200 rounded-lg text-sm text-gray-800 focus:ring-2 focus:ring-teal-500 focus:border-teal-500 outline-none transition-all placeholder-gray-400 font-medium"
                />
              </div>

              {/* Reset Filters Button */}
              <div className="md:col-span-2 flex items-end justify-end">
                <button
                  type="button"
                  onClick={() => {
                    setStatusFilter("");
                    setTypeFilter("");
                    setCustomerPhoneFilter("");
                    setAssistantFilter("");
                    setFromDateFilter("");
                    setToDateFilter("");
                    setRoomNameFilter("");
                  }}
                  className="flex items-center gap-2 px-4 py-2 text-sm text-gray-500 hover:text-gray-700 bg-gray-50 hover:bg-gray-100 rounded-lg transition-colors font-semibold border border-gray-200 shadow-sm"
                >
                  <RotateCcw className="h-4 w-4" />
                  Clear Filters
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Table Card */}
      <div className="border rounded-xl overflow-x-auto bg-white shadow-sm border-gray-200">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
            <tr>
              <th className="px-4 py-3.5 text-left font-semibold">
                Room Name
              </th>
              <th className="px-4 py-3.5 text-left font-semibold">
                Assistant ID
              </th>
              <th className="px-4 py-3.5 text-left font-semibold">
                Assistant
              </th>
              <th className="px-4 py-3.5 text-left font-semibold">
                Assistant Phone
              </th>
              <th className="px-4 py-3.5 text-left font-semibold">
                Customer Phone
              </th>
              <th className="px-4 py-3.5 text-left font-semibold">Type</th>
              <th className="px-4 py-3.5 text-left font-semibold">
                Call Status
              </th>
              <th className="px-4 py-3.5 text-left font-semibold">
                Start Time
              </th>
              <th className="px-4 py-3.5 text-left font-semibold">
                Duration
              </th>
              <th className="px-4 py-3.5 text-left font-semibold">Cost</th>
              <th className="px-4 py-3.5 text-left font-semibold">Collected Data</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {paginatedCalls.length === 0 ? (
              <tr>
                <td
                  colSpan={11}
                  className="px-4 py-12 text-center text-gray-500 font-semibold"
                >
                  No call logs match the selected filters.
                </td>
              </tr>
            ) : (
              paginatedCalls.map((call) => (
                <tr
                  key={call.id}
                  className="text-gray-800 hover:bg-gray-50/50 transition-colors"
                >
                  <td className="px-4 py-3.5 font-mono text-xs font-semibold text-gray-700">
                    {call.roomName ?? call.sessionId ?? "N/A"}
                  </td>
                  <td
                    className="px-4 py-3.5 font-mono text-xs text-gray-400"
                    title={call.assistantId}
                  >
                    {call.assistantId.length > 20
                      ? `${call.assistantId.substring(0, 20)}...`
                      : call.assistantId}
                  </td>
                  <td className="px-4 py-3.5 font-semibold text-gray-900">
                    {call.assistantName ?? "Unknown Assistant"}
                  </td>
                  <td className="px-4 py-3.5 font-mono text-xs text-gray-500">
                    {call.assistantPhone}
                  </td>
                  <td className="px-4 py-3.5 font-mono text-xs text-gray-500">
                    {call.customerPhone}
                  </td>
                  <td className="px-4 py-3.5">
                    <span
                      className={`px-2.5 py-1 rounded-full text-xs font-bold capitalize ${getTypeColor(call.type)}`}
                    >
                      {call.type}
                    </span>
                  </td>
                  <td className="px-4 py-3.5">
                    <span
                      className={`px-2.5 py-1 rounded-full text-xs font-bold capitalize ${getStatusColor(call.callStatus)}`}
                    >
                      {call.callStatus}
                    </span>
                  </td>
                  <td className="px-4 py-3.5 text-xs text-gray-500 font-semibold">
                    {formatStartTime(call.startTime)}
                  </td>
                  <td className="px-4 py-3.5 text-xs text-gray-700 font-mono font-medium">
                    {call.duration}
                  </td>
                  <td className="px-4 py-3.5 font-semibold text-gray-900">
                    ₹{formatCost(call.cost)}
                  </td>
                  <td className="px-4 py-3.5">
                    <button
                      onClick={() => handleShowData(call)}
                      className="text-teal-600 hover:text-teal-700 font-bold text-xs flex items-center gap-1 group transition-colors"
                    >
                      <span className="group-hover:translate-x-0.5 transition-transform font-bold">&gt;</span> Show Data
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Footer */}
      <div className="flex justify-between items-center text-sm text-gray-500 font-semibold pt-2">
        <span>
          Showing {paginatedCalls.length} of {filteredCalls.length} calls (Page{" "}
          {currentPage} of {totalPages})
        </span>
        <div className="flex gap-2">
          <button
            onClick={() => setCurrentPage((prev) => Math.max(prev - 1, 1))}
            disabled={currentPage === 1}
            className="px-3.5 py-1.5 border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-all font-bold text-gray-700 text-xs shadow-sm"
          >
            Previous
          </button>
          <button
            onClick={() =>
              setCurrentPage((prev) => Math.min(prev + 1, totalPages))
            }
            disabled={currentPage === totalPages}
            className="px-3.5 py-1.5 border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-all font-bold text-gray-700 text-xs shadow-sm"
          >
            Next
          </button>
        </div>
      </div>

      {/* Collected Data Modal Overlay */}
      {selectedCall && (() => {
        // Extract collected parameters from the chat log history
        const collectedParams: Record<string, string> = {};
        if (chatLog && chatLog.history) {
          chatLog.history.forEach((msg: any) => {
            if (msg.role === "tool" && msg.arguments) {
              try {
                const args = typeof msg.arguments === "string" 
                  ? JSON.parse(msg.arguments) 
                  : msg.arguments;
                if (args) {
                  // Format A: {"key": "name", "value": "Praveen"}
                  if (args.key !== undefined && args.value !== undefined) {
                    const keyName = String(args.key).trim();
                    collectedParams[keyName] = String(args.value);
                  } else {
                    // Format B: {"name": "Praveen", "phone": "12345"}
                    Object.entries(args).forEach(([k, v]) => {
                      const keyName = String(k).trim();
                      collectedParams[keyName] = String(v);
                    });
                  }
                }
              } catch (e) {
                console.error("Failed to parse tool arguments:", e);
              }
            }
          });
        }

        const hasConfiguredTools = toolConfigs && toolConfigs.length > 0;
        const hasCollectedData = Object.keys(collectedParams).length > 0;

        return (
          <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-in fade-in duration-200">
            <div className="bg-white rounded-2xl shadow-2xl max-w-3xl w-full max-h-[85vh] overflow-hidden flex flex-col animate-in zoom-in-95 duration-200">
              {/* Modal Header */}
              <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between bg-gray-50/50">
                <div>
                  <h3 className="text-lg font-bold text-gray-900">
                    Collected Call Data
                  </h3>
                  <p className="text-xs text-gray-500 font-semibold mt-0.5">
                    Assistant: <span className="text-gray-700 font-bold">{selectedCall.assistantName || "Unknown"}</span> | Customer: <span className="text-gray-700 font-bold">{selectedCall.customerPhone}</span>
                  </p>
                </div>
                <button
                  onClick={() => setSelectedCall(null)}
                  className="p-1.5 hover:bg-gray-200 rounded-lg transition-colors text-gray-400 hover:text-gray-600"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>

              {/* Modal Body */}
              <div className="flex-1 overflow-y-auto p-6 min-h-[300px] bg-gray-50/20">
                {loadingTranscript || loadingTools ? (
                  <div className="flex flex-col items-center justify-center py-20 text-gray-500">
                    <Loader2 className="h-8 w-8 animate-spin text-teal-500 mb-2" />
                    <p className="text-sm font-semibold">Retrieving collected data...</p>
                  </div>
                ) : transcriptError && !hasCollectedData ? (
                  <div className="flex flex-col items-center justify-center py-20 text-center text-gray-500">
                    <p className="text-sm font-semibold max-w-sm">{transcriptError}</p>
                  </div>
                ) : hasCollectedData ? (
                  <div className="border border-gray-200 rounded-xl overflow-hidden shadow-sm bg-white">
                    <table className="min-w-full text-sm divide-y divide-gray-100">
                      <thead className="bg-gray-50/20 text-gray-500 text-[10px] uppercase font-black tracking-wider border-b">
                        <tr>
                          <th className="px-5 py-3 text-left">Parameter Name</th>
                          <th className="px-5 py-3 text-left">Collected Value</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 text-gray-700 font-mono text-xs">
                        {Object.entries(collectedParams).map(([key, val]) => (
                          <tr key={key} className="hover:bg-gray-50/30 transition-colors">
                            <td className="px-5 py-3.5 font-semibold text-gray-900">
                              {key}
                            </td>
                            <td className="px-5 py-3.5 text-teal-600 font-bold">
                              <span className="inline-flex items-center gap-1 text-teal-600 bg-teal-50/50 px-2 py-1 rounded-md">
                                <span className="text-teal-500 font-bold">✓</span> {val}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center py-20 text-gray-500 text-center">
                    <p className="text-sm font-semibold">No tool data or parameters collected during this call.</p>
                  </div>
                )}
              </div>

              {/* Modal Footer */}
              <div className="px-6 py-4 border-t border-gray-100 flex justify-end bg-gray-50/50">
                <button
                  onClick={() => setSelectedCall(null)}
                  className="px-5 py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl transition-all text-sm font-bold active:scale-95"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
