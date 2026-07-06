"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CreditCard, Loader2, ShieldCheck, Zap, ArrowRight, Wallet } from "lucide-react";
import { authManager } from "@/lib/auth";
import { getApiBaseUrl, User as UserType } from "@/lib/api";
import { motion, AnimatePresence } from "framer-motion";
import { cn } from "@/lib/utils";

interface BuyCreditsDialogProps {
  trigger?: React.ReactNode;
  onSuccess?: () => void;
  onPaymentInitiated?: () => void;
  user?: UserType | null;
}

// Load Razorpay checkout script dynamically
const loadRazorpayScript = (): Promise<boolean> =>
  new Promise((resolve) => {
    if (typeof window !== "undefined" && (window as any).Razorpay) {
      resolve(true);
      return;
    }
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.body.appendChild(s);
  });

export function BuyCreditsDialog({
  trigger,
  onSuccess,
  onPaymentInitiated,
  user,
}: BuyCreditsDialogProps) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [gateway, setGateway] = useState<"razorpay" | "payu" | "instamojo">("razorpay");

  const getAuthHeaders = () => {
    const token = authManager.getToken();
    return {
      accept: "application/json",
      Authorization: token ? `Bearer ${token}` : "",
    };
  };

  const calculateTotal = (baseAmount: number) => {
    const gst = Math.round(baseAmount * 0.18);
    return { gst, total: baseAmount + gst };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    const amountValue = parseInt(amount, 10);
    if (!amount || isNaN(amountValue)) {
      setError("Please enter a valid numeric amount");
      return;
    }
    if (amountValue < 2000) {
      setError("Amount must be at least 2000.");
      return;
    }
    if (amountValue > 100000) {
      setError("Maximum amount is ₹100,000");
      return;
    }

    setIsLoading(true);

    try {
      const reference = `ORDER-${Date.now()}-${Math.random().toString(36).substring(2, 9).toUpperCase()}`;
      const { total } = calculateTotal(amountValue);

      const response = await fetch(`${getApiBaseUrl()}/payment/create-payment`, {
        method: "POST",
        headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: total,        // total including GST
          baseAmount: amountValue, // base for credit calculation
          reference,
          gateway,              // user's chosen gateway: 'razorpay' | 'payu'
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.message || "Failed to create payment");
      }

      const result = await response.json();

      if (!result.success || !result.data) {
        setError(result.message || "Payment initiation failed");
        return;
      }

      const paymentData = result.data;

      // ─── Razorpay Modal Flow ────────────────────────────────────────────
      if (paymentData.paymentUrl === "razorpay") {
        const rzpKey = paymentData.formData.key || "";
        const isPlaceholder =
          rzpKey.includes("placeholder") ||
          rzpKey.includes("yourUserKeyHere") ||
          rzpKey === "" ||
          rzpKey === "rzp_test_StuD6DjVAqqoBF" &&
          typeof window !== "undefined" &&
          !window.confirm("Do you want to open the real Razorpay test modal? (Click 'Cancel' to simulate successful payment instantly in developer mode)");

        if (isPlaceholder) {
          console.log("Simulating successful Razorpay payment in development mode.");
          setIsLoading(true);
          setTimeout(async () => {
            try {
              const verifyRes = await fetch(`${getApiBaseUrl()}/payment/verify-razorpay`, {
                method: "POST",
                headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
                body: JSON.stringify({
                  razorpay_payment_id: "pay_mock_" + Date.now(),
                  razorpay_order_id: paymentData.formData.orderId || "order_mock_" + Date.now(),
                  razorpay_signature: "mock_signature",
                  txnid: paymentData.txnid,
                }),
              });
              const verifyData = await verifyRes.json();
              if (verifyData.success) {
                setOpen(false);
                onSuccess?.();
              } else {
                setError("Mock payment verification failed on server.");
              }
            } catch (err: any) {
              setError(err.message || "Mock payment verification failed.");
            } finally {
              setIsLoading(false);
            }
          }, 1000);
          return;
        }

        const isLoaded = await loadRazorpayScript();
        if (!isLoaded) {
          throw new Error("Failed to load Razorpay SDK. Please check your internet connection.");
        }

        const options = {
          key: paymentData.formData.key,
          amount: paymentData.formData.amount,
          currency: paymentData.formData.currency || "INR",
          name: paymentData.formData.name || "Anas Ai Agent",
          description: paymentData.formData.description || "Wallet Top Up",
          order_id: paymentData.formData.orderId,
          handler: async function (response: any) {
            setIsLoading(true);
            try {
              const verifyRes = await fetch(`${getApiBaseUrl()}/payment/verify-razorpay`, {
                method: "POST",
                headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
                body: JSON.stringify({
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_signature: response.razorpay_signature,
                  txnid: paymentData.txnid,
                }),
              });
              const verifyData = await verifyRes.json();
              if (verifyData.success) {
                setOpen(false);
                onSuccess?.();
              } else {
                setError("Payment verification failed. Please contact support.");
              }
            } catch (err: any) {
              setError(err.message || "Payment verification failed.");
            } finally {
              setIsLoading(false);
            }
          },
          prefill: paymentData.formData.prefill,
          theme: { color: "#0d9488" },
          modal: {
            ondismiss: () => {
              setIsLoading(false);
            },
          },
        };

        setOpen(false);
        onPaymentInitiated?.();

        const rzp = new (window as any).Razorpay(options);
        rzp.open();
        return;
      }

      // ─── Instamojo Redirect Flow ────────────────────────────────────────
      if (paymentData.paymentUrl && paymentData.paymentUrl !== "razorpay" && gateway === "instamojo") {
        setOpen(false);
        onPaymentInitiated?.();
        window.location.href = paymentData.paymentUrl;
        return;
      }

      // ─── PayU Form Submit Flow ──────────────────────────────────────────
      setOpen(false);
      onPaymentInitiated?.();

      const form = document.createElement("form");
      form.method = "POST";
      form.action = paymentData.paymentUrl;
      for (const key in paymentData.formData) {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = key;
        input.value = paymentData.formData[key];
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();

      onSuccess?.();
    } catch (err) {
      console.error("Payment error:", err);
      setError(err instanceof Error ? err.message : "An unexpected error occurred");
    } finally {
      setIsLoading(false);
    }
  };

  const handleAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    if (value === "" || /^\d+$/.test(value)) {
      setAmount(value);
      const numValue = parseInt(value, 10);
      if (value !== "" && numValue < 2000) {
        setError("Amount must be at least 2000.");
      } else {
        setError("");
      }
    }
  };

  const handleOpenChange = (newOpen: boolean) => {
    setOpen(newOpen);
    if (!newOpen && !isLoading) {
      setAmount("");
      setError("");
    }
  };

  const quickAmounts = [2000, 5000, 8000, 10000, 15000];
  const amountValue = parseInt(amount || "0", 10);
  const { gst, total } = calculateTotal(amountValue);
  const costPerMinute = user?.costPerMinute || 5.0;
  const calculatedCredits = Math.floor(amountValue / costPerMinute);
  const isAdminPoolExceeded = user?.role === "user" && user?.adminCredits !== undefined && calculatedCredits > user.adminCredits;
  const isAdminError = !!error && (error.toLowerCase().includes("admin") || error.toLowerCase().includes("contact"));
  const isBlocked = isAdminPoolExceeded || isAdminError;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        {trigger || (
          <Button className="w-full bg-gradient-to-r from-teal-500 to-teal-600 hover:from-teal-600 hover:to-teal-700 text-white h-11 text-sm font-bold shadow-lg shadow-teal-500/20 group transition-all duration-300 active:scale-95">
            <CreditCard className="w-4 h-4 mr-2 group-hover:rotate-12 transition-transform" />
            Buy Credits
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-[600px] p-0 overflow-hidden border-none bg-white/95 backdrop-blur-xl shadow-2xl">
        <div className="h-1.5 w-full bg-gradient-to-r from-teal-400 via-teal-500 to-teal-500" />

        <DialogHeader className="px-6 pt-6 pb-2">
          <div className="flex items-center gap-3 mb-1">
            <div className="p-2.5 rounded-2xl bg-teal-50 text-teal-600 ring-1 ring-teal-100/50">
              <Wallet className="w-6 h-6" />
            </div>
            <div>
              <DialogTitle className="text-xl font-bold tracking-tight text-gray-900">
                Top Up Wallet
              </DialogTitle>
            </div>
          </div>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="px-6 py-4 space-y-6">
          {/* Amount Input */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <Label htmlFor="amount" className="text-sm font-semibold text-gray-700">Amount (₹)</Label>
              <span className="text-[11px] font-bold text-teal-600 bg-teal-50 px-2 py-0.5 rounded-full uppercase tracking-wider">INR Currency</span>
            </div>
            <div className="relative group">
              <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none">
                <span className="text-gray-400 font-medium text-lg group-focus-within:text-teal-500 transition-colors">₹</span>
              </div>
              <Input
                id="amount"
                type="text"
                placeholder="0.00"
                value={amount}
                onChange={handleAmountChange}
                disabled={isLoading}
                className="pl-8 text-2xl font-bold h-14 border-gray-200 focus:border-emerald-500 focus:ring-emerald-500/20 transition-all bg-gray-50/30"
                autoFocus
              />
            </div>
            <AnimatePresence mode="wait">
              {error && (
                <motion.p
                  initial={{ opacity: 0, y: -5 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -5 }}
                  className="text-xs font-medium text-red-500 bg-red-50 p-2 rounded-lg border border-red-100 flex items-center gap-2"
                >
                  <span className="w-1 h-1 rounded-full bg-red-500" />
                  {error}
                </motion.p>
              )}
              {isAdminPoolExceeded && !error && (
                <motion.p
                  initial={{ opacity: 0, y: -5 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -5 }}
                  className="text-xs font-medium text-emerald-600 bg-emerald-50 p-2 rounded-lg border border-emerald-100 flex items-center gap-2"
                >
                  <Zap className="w-3 h-3 text-emerald-500 fill-emerald-500" />
                  Insufficient admin credits. Please contact admin.
                </motion.p>
              )}
            </AnimatePresence>

            {amountValue > 0 && !error && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                className="bg-gray-50 rounded-xl p-3 space-y-2 border border-dashed border-gray-200"
              >
                <div className="flex justify-between items-center text-sm">
                  <span className="text-gray-500 font-medium">Base Amount:</span>
                  <span className="font-semibold text-gray-700">₹{amountValue.toLocaleString()}</span>
                </div>
                <div className="flex justify-between items-center text-sm">
                  <div className="flex items-center gap-1.5">
                    <span className="text-gray-500 font-medium">GST (18%):</span>
                    <span className="text-[10px] bg-gray-200 text-gray-600 px-1.5 py-0.5 rounded">Tax</span>
                  </div>
                  <span className="font-semibold text-gray-700">₹{gst.toLocaleString()}</span>
                </div>
                <div className="flex justify-between items-center text-sm">
                  <span className="text-teal-600 font-medium">Calculated Credits:</span>
                  <span className="font-bold text-teal-600">{calculatedCredits} Minutes</span>
                </div>
                <div className="h-px bg-gray-200 my-1" />
                <div className="flex justify-between items-center text-sm">
                  <span className="text-teal-700 font-bold">Total Payable:</span>
                  <span className="font-bold text-xl text-teal-700">₹{total.toLocaleString()}</span>
                </div>
                <p className="text-[11px] text-gray-400 text-right pt-1">
                  Includes 18% Goods and Services Tax (Government Mandated)
                </p>
              </motion.div>
            )}
          </div>

          {/* Quick Amounts */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-gray-700">
              <Zap className="w-4 h-4 text-emerald-500 fill-emerald-500" />
              Quick Top Up
            </div>
            <div className="grid grid-cols-5 gap-2">
              {quickAmounts.map((quickAmount) => (
                <button
                  key={quickAmount}
                  type="button"
                  onClick={() => { setAmount(quickAmount.toString()); setError(""); }}
                  disabled={isLoading}
                  className={cn(
                    "flex flex-col items-center justify-center p-2 rounded-xl border text-[13px] font-bold transition-all duration-200",
                    amount === quickAmount.toString()
                      ? "bg-teal-600 border-teal-600 text-white shadow-md shadow-teal-200"
                      : "bg-white border-gray-200 text-gray-600 hover:border-teal-300 hover:bg-teal-50/50"
                  )}
                >
                  <span className="text-[20px] opacity-80 font-small leading-none mb-0.5">₹</span>
                  {quickAmount}
                </button>
              ))}
            </div>
          </div>

          {/* Payment Method Selector */}
          <div className="space-y-2">
            <Label className="text-sm font-semibold text-gray-700">Payment Method</Label>
            <div className="grid grid-cols-3 gap-3">
              <button
                type="button"
                onClick={() => setGateway("razorpay")}
                disabled={isLoading}
                className={cn(
                  "flex items-center justify-center gap-2 p-3 rounded-xl border-2 font-semibold text-sm transition-all duration-200",
                  gateway === "razorpay"
                    ? "border-teal-500 bg-teal-50 text-teal-700 shadow-sm shadow-teal-100"
                    : "border-gray-200 text-gray-500 hover:border-teal-300 hover:bg-gray-50"
                )}
              >
                <span className="text-base">🏦</span>
                Razorpay
                {gateway === "razorpay" && (
                  <span className="ml-1 text-[10px] font-black bg-teal-600 text-white px-1.5 py-0.5 rounded-full">✓</span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setGateway("payu")}
                disabled={isLoading}
                className={cn(
                  "flex items-center justify-center gap-2 p-3 rounded-xl border-2 font-semibold text-sm transition-all duration-200",
                  gateway === "payu"
                    ? "border-teal-500 bg-teal-50 text-teal-700 shadow-sm shadow-teal-100"
                    : "border-gray-200 text-gray-500 hover:border-teal-300 hover:bg-gray-50"
                )}
              >
                <span className="text-base">💳</span>
                PayU
                {gateway === "payu" && (
                  <span className="ml-1 text-[10px] font-black bg-teal-600 text-white px-1.5 py-0.5 rounded-full">✓</span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setGateway("instamojo")}
                disabled={isLoading}
                className={cn(
                  "flex items-center justify-center gap-2 p-3 rounded-xl border-2 font-semibold text-sm transition-all duration-200",
                  gateway === "instamojo"
                    ? "border-teal-500 bg-teal-50 text-teal-700 shadow-sm shadow-teal-100"
                    : "border-gray-200 text-gray-500 hover:border-teal-300 hover:bg-gray-50"
                )}
              >
                <span className="text-base">⚡</span>
                Instamojo
                {gateway === "instamojo" && (
                  <span className="ml-1 text-[10px] font-black bg-teal-600 text-white px-1.5 py-0.5 rounded-full">✓</span>
                )}
              </button>
            </div>
          </div>

          {/* Security Note */}
          <div className="bg-emerald-50/50 rounded-2xl p-4 border border-emerald-100/50">
            <div className="flex items-start gap-3">
              <div className="mt-0.5">
                <ShieldCheck className="w-5 h-5 text-emerald-600" />
              </div>
              <div className="space-y-1">
                <p className="text-xs font-bold text-emerald-900 uppercase tracking-wide">Secure Payment</p>
                <p className="text-[11px] text-emerald-700/80 leading-relaxed font-medium">
                  Your transaction is encrypted and secured by{" "}
                  {gateway === "razorpay" ? "Razorpay" : gateway === "payu" ? "PayU" : "Instamojo"}.
                  Credits are added instantly after success.
                </p>
              </div>
            </div>
          </div>

          <DialogFooter className="px-0 pt-2 pb-6 flex flex-col-reverse sm:flex-row gap-3">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOpen(false)}
              disabled={isLoading}
              className="flex-1 h-12 font-semibold text-gray-500 hover:text-gray-900 hover:bg-gray-100/50 border-none"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={isLoading || !amount || parseInt(amount, 10) < 2000 || isBlocked}
              className={`flex-[2] h-12 ${isBlocked
                ? "bg-gray-400 cursor-not-allowed"
                : "bg-gradient-to-r from-emerald-500 to-emerald-600 hover:from-emerald-600 hover:to-emerald-700 shadow-lg shadow-emerald-500/20"
                } text-white font-bold group transition-all duration-300 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed`}
            >
              {isLoading ? (
                <>
                  <Loader2 className="w-5 h-5 mr-2 animate-spin" />
                  Processing Transaction...
                </>
              ) : (
                <>
                  <CreditCard className="w-5 h-5 mr-2 group-hover:rotate-12 transition-transform" />
                  {isBlocked ? "Contact Admin" : `Pay via ${gateway === "razorpay" ? "Razorpay" : gateway === "payu" ? "PayU" : "Instamojo"}`}
                  {amountValue > 0 && !isBlocked && <span className="ml-1 opacity-90">(₹{total.toLocaleString()})</span>}
                  <ArrowRight className="w-4 h-4 ml-2 group-hover:translate-x-1 transition-transform opacity-50" />
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
