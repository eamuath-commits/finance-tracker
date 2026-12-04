import React, { useState, useEffect } from "react";
import api, { API_URL } from '../utils/api';
import { Send, CheckCircle, AlertTriangle, XCircle, Loader2, RefreshCw, Upload, Clock, Ban, ChevronDown, ChevronRight, Eye, Copy } from "lucide-react";
import { formatCurrency } from "./UI";


const STORAGE_KEY = "sms_ingest_results";

const SMSIngestTab = ({ accounts = [], creditCards = [], onTransactionCreated }) => {
    const [smsInput, setSmsInput] = useState("");
    const [processingQueue, setProcessingQueue] = useState([]);
    const [currentIndex, setCurrentIndex] = useState(-1);
    const [agentStatus, setAgentStatus] = useState("");
    const [isProcessing, setIsProcessing] = useState(false);
    const [results, setResults] = useState([]);
    const [expandedRows, setExpandedRows] = useState(new Set());
    const [statusFilter, setStatusFilter] = useState('all');

    // DISABLED: localStorage was causing stale results to accumulate
    // Results now reset on page refresh for cleaner experience
    // useEffect(() => {
    //     try {
    //         const saved = localStorage.getItem(STORAGE_KEY);
    //         if (saved) {
    //             const parsed = JSON.parse(saved);
    //             if (Array.isArray(parsed)) {
    //                 setResults(parsed);
    //             }
    //         }
    //     } catch (e) {
    //         console.error("Failed to load saved results:", e);
    //     }
    // }, []);

    // DISABLED: No longer saving to localStorage
    // useEffect(() => {
    //     if (results.length > 0) {
    //         try {
    //             localStorage.setItem(STORAGE_KEY, JSON.stringify(results));
    //         } catch (e) {
    //             console.error("Failed to save results:", e);
    //         }
    //     }
    // }, [results]);

    const parseSMSMessages = (text) => {
        // If explicit separator exists, use it
        if (text.includes('----')) {
            return text.split(/\n-{4,}\n/).map(s => s.trim()).filter(s => s.length > 0);
        }

        // Check if text contains timestamp headers (YYYY-MM-DD HH:MM:SS from BankName)
        const timestampPattern = /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+from\s+/i;
        const hasTimestamp = timestampPattern.test(text);

        if (hasTimestamp) {
            // Split on timestamp headers, keeping each timestamp with its body
            const splitPattern = /(?=\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+from\s+)/i;
            return text.split(splitPattern).map(s => s.trim()).filter(s => s.length > 0);
        }

        // No timestamp found - fall back to double-newline split
        return text.split(/\n\s*\n/).map(s => s.trim()).filter(s => s.length > 0);
    };

    const toggleExpand = (id) => {
        setExpandedRows(prev => {
            const next = new Set(prev);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            return next;
        });
    };

    const processSMS = async () => {
        const messages = parseSMSMessages(smsInput);
        if (messages.length === 0) return;

        // Clear old results when starting a fresh batch
        setResults([]);
        localStorage.removeItem(STORAGE_KEY);

        const initialQueue = messages.map((sms, idx) => ({
            id: Date.now() + idx,
            sms,
            status: "waiting",
            result: null,
            steps: [] // Track processing steps
        }));

        setProcessingQueue(initialQueue);
        setIsProcessing(true);
        setCurrentIndex(0);
        setSmsInput("");

        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i];
            const itemId = initialQueue[i].id;

            // Step 1: Starting
            setCurrentIndex(i);
            const addStep = (step) => {
                setProcessingQueue(prev => prev.map((item, idx) =>
                    idx === i ? { ...item, steps: [...item.steps, { time: new Date().toLocaleTimeString(), ...step }] } : item
                ));
            };

            addStep({ action: "Starting", detail: "Sending to Gemini AI for parsing..." });
            setAgentStatus(`🤖 Gemini: Parsing SMS ${i + 1} of ${messages.length}...`);
            setProcessingQueue(prev => prev.map((item, idx) =>
                idx === i ? { ...item, status: "parsing" } : item
            ));

            try {
                await new Promise(r => setTimeout(r, 100));

                addStep({ action: "Extracting", detail: "Gemini extracting transaction details..." });
                setAgentStatus(`🤖 Gemini: Extracting transaction from SMS ${i + 1}...`);

                const res = await api.post(`${API_URL}/api/sms/ingest`, {
                    sender: "WebUI",
                    body: msg
                });

                const result = {
                    id: itemId,
                    sms: msg,
                    ...res.data
                };

                // Add parsing result step
                if (res.data.parsed) {
                    addStep({
                        action: "Parsed",
                        detail: `Type: ${res.data.parsed.type || 'N/A'}, Amount: ${res.data.parsed.amount || 'N/A'}, Merchant: ${res.data.parsed.description || res.data.parsed.merchant || 'N/A'}`
                    });
                }

                let finalStatus = res.data.status;
                if (finalStatus === "pending_action") {
                    result.accounts = res.data.accounts;
                    result.credit_cards = res.data.credit_cards;
                    result.transaction_id = res.data.transaction_id;
                    addStep({ action: "Pending", detail: "Needs account selection" });
                } else if (finalStatus === "success") {
                    addStep({ action: "Created", detail: `Transaction created: ${res.data.transaction?.merchant || 'Transaction'}` });
                } else if (finalStatus === "ignored") {
                    addStep({ action: "Ignored", detail: res.data.reason || "Message ignored" });
                } else if (finalStatus === "blocked") {
                    addStep({ action: "Blocked", detail: `Queue blocked: ${res.data.blocked_count} pending transaction(s)` });
                }

                // Get final steps before updating
                let finalSteps = [];
                setProcessingQueue(prev => {
                    const item = prev.find((_, idx) => idx === i);
                    finalSteps = item?.steps || [];
                    return prev.map((item, idx) =>
                        idx === i ? { ...item, status: finalStatus, result: { ...result, steps: [...finalSteps, { time: new Date().toLocaleTimeString(), action: "Complete", detail: `Status: ${finalStatus}` }] } } : item
                    );
                });

                if (finalStatus === "pending_action") {
                    addStep({ action: "Paused", detail: `SMS ${i + 1} needs account selection — pausing for your review` });
                    setAgentStatus("⏸️ Paused: Resolve pending action to continue");
                    setIsProcessing(false);

                    // Move remaining items to results so they stay visible, and save state
                    setProcessingQueue(prev => {
                        const completed = prev.filter((_, idx) => idx <= i && prev[idx].result);
                        setResults(prev.filter(p => p.result));
                        return prev;
                    });

                    // Store remaining SMS for later resumption
                    const remainingMessages = messages.slice(i + 1);
                    if (remainingMessages.length > 0) {
                        sessionStorage.setItem('sms_ingest_remaining', JSON.stringify(remainingMessages));
                        setAgentStatus(`⏸️ Paused: ${remainingMessages.length} SMS waiting — resolve pending action to continue`);
                    }
                    return; // Exit the loop entirely
                }

                if (finalStatus === "blocked") {
                    addStep({ action: "Blocked", detail: `Queue blocked — continuing with next SMS` });
                }

            } catch (err) {
                console.error("[SMSIngest] Error:", err);
                setProcessingQueue(prev => prev.map((item, idx) =>
                    idx === i ? {
                        ...item,
                        status: "failed",
                        result: {
                            status: "failed",
                            reason: err.response?.data?.detail || err.message,
                            steps: [...(item.steps || []), { time: new Date().toLocaleTimeString(), action: "Failed", detail: err.response?.data?.detail || err.message }]
                        }
                    } : item
                ));
            }
        }

        setIsProcessing(false);
        setAgentStatus("");
        setCurrentIndex(-1);

        // REPLACE results instead of appending (fixes duplication issue)
        setProcessingQueue(prev => {
            const completed = prev.filter(p => p.result);
            setResults(completed);  // Replace, not append
            return [];
        });

        if (onTransactionCreated) {
            setTimeout(() => onTransactionCreated(), 200);
        }
    };

    const handleAccountSelect = async (resultId, accountId, isCreditCard = false) => {
        const result = results.find(r => r.result?.transaction_id === resultId || r.id === resultId);
        if (!result) return;

        try {
            const txId = result.result?.transaction_id || resultId;
            const params = new URLSearchParams();
            params.append("transaction_id", txId);
            if (isCreditCard) {
                params.append("credit_card_id", accountId);
            } else {
                params.append("account_id", accountId);
            }

            const res = await api.post(`${API_URL}/api/sms/assign-account?${params.toString()}`);

            setResults(prev => prev.map(r => {
                if ((r.result?.transaction_id === txId) || r.id === resultId) {
                    return {
                        ...r,
                        status: "success",
                        result: {
                            ...r.result,
                            status: "success",
                            transaction: res.data.transaction,
                            steps: [...(r.result?.steps || []), { time: new Date().toLocaleTimeString(), action: "Assigned", detail: `Account assigned successfully` }]
                        }
                    };
                }
                return r;
            }));

            if (onTransactionCreated) onTransactionCreated();

            // RESUME QUEUE: Process any waiting SMS items after resolving pending_action
            setTimeout(() => resumeWaitingItems(), 300);
        } catch (err) {
            alert(err.response?.data?.detail || "Failed to assign account");
        }
    };

    // Ignore a pending/blocked SMS and continue processing
    const handleIgnore = async (resultId, transactionId) => {
        // If there's a transaction in the database, delete it
        if (transactionId) {
            try {
                await api.delete(`${API_URL}/transactions/${transactionId}`);
            } catch (err) {
                // Do NOT mark the item ignored if the delete failed — the
                // transaction still exists in the DB and would be orphaned.
                console.error("Failed to delete transaction:", err);
                alert(err.response?.data?.detail || 'Failed to delete transaction');
                return;
            }
        }

        // Mark item as ignored in results
        setResults(prev => prev.map(r => {
            if (r.id === resultId || r.result?.transaction_id === transactionId) {
                return {
                    ...r,
                    status: "ignored",
                    result: {
                        ...r.result,
                        status: "ignored",
                        reason: "Skipped by user",
                        steps: [...(r.result?.steps || []), { time: new Date().toLocaleTimeString(), action: "Ignored", detail: "Skipped by user" }]
                    }
                };
            }
            return r;
        }));

        // Also check processingQueue
        setProcessingQueue(prev => prev.map(item => {
            if (item.id === resultId || item.result?.transaction_id === transactionId) {
                return {
                    ...item,
                    status: "ignored",
                    result: {
                        ...item.result,
                        status: "ignored",
                        reason: "Skipped by user",
                        steps: [...(item.result?.steps || item.steps || []), { time: new Date().toLocaleTimeString(), action: "Ignored", detail: "Skipped by user" }]
                    }
                };
            }
            return item;
        }));

        // Resume processing waiting items
        setTimeout(() => resumeWaitingItems(), 300);
    };

    // Resume processing waiting SMS items (called after pending_action is resolved)
    const resumeWaitingItems = async () => {
        // Check sessionStorage for remaining SMS from a paused bulk ingest
        const storedRemaining = sessionStorage.getItem('sms_ingest_remaining');
        if (storedRemaining) {
            try {
                const remainingMessages = JSON.parse(storedRemaining);
                sessionStorage.removeItem('sms_ingest_remaining');
                if (remainingMessages.length > 0) {
                    // Feed remaining messages back into the input and trigger processing
                    setSmsInput(remainingMessages.join('\n\n'));
                    // Use setTimeout to let state update, then trigger processSMS
                    setTimeout(() => {
                        // Directly process the remaining messages
                        processRemainingMessages(remainingMessages);
                    }, 300);
                    return;
                }
            } catch (e) {
                sessionStorage.removeItem('sms_ingest_remaining');
            }
        }

        // Fallback: check results for waiting items
        let waitingItems = [];
        setResults(prev => {
            waitingItems = prev.filter(r => r.status === 'waiting');
            return prev; // Don't modify, just read
        });

        // Wait a tick for state to settle
        await new Promise(r => setTimeout(r, 50));

        if (waitingItems.length === 0) return;

        // Process first waiting item, update in-place
        const firstWaiting = waitingItems[0];
        const itemId = firstWaiting.id;
        const msg = firstWaiting.sms;

        setIsProcessing(true);
        setAgentStatus(`🤖 Gemini: Processing queued SMS...`);

        // Update to parsing in-place
        setResults(prev => prev.map(r =>
            r.id === itemId ? { ...r, status: "parsing" } : r
        ));

        try {
            const res = await api.post(`${API_URL}/api/sms/ingest`, {
                sender: "WebUI",
                body: msg
            });

            const result = { id: itemId, sms: msg, ...res.data };

            if (res.data.status === "pending_action") {
                result.accounts = res.data.accounts;
                result.credit_cards = res.data.credit_cards;
                result.transaction_id = res.data.transaction_id;
            }

            // Update item in-place (no removal/addition)
            setResults(prev => prev.map(r =>
                r.id === itemId ? {
                    ...r,
                    status: res.data.status,
                    result: { ...result, steps: [{ time: new Date().toLocaleTimeString(), action: "Resumed", detail: `Status: ${res.data.status}` }] }
                } : r
            ));

            // If still pending_action, don't process more - user needs to resolve first
            if (res.data.status === "pending_action") {
                setIsProcessing(false);
                setAgentStatus(`⏳ Waiting: This SMS needs account selection before continuing`);
            } else if (res.data.status === "blocked") {
                setIsProcessing(false);
                setAgentStatus(`⚠️ Blocked: Transaction needs resolution`);
            } else {
                // Success - continue with remaining waiting items
                setIsProcessing(false);
                setAgentStatus("");
                setTimeout(() => resumeWaitingItems(), 300);
            }
        } catch (err) {
            setResults(prev => prev.map(r =>
                r.id === itemId ? {
                    ...r,
                    status: "failed",
                    result: { status: "failed", reason: err.response?.data?.detail || err.message }
                } : r
            ));
            setIsProcessing(false);
            setAgentStatus("");
        }
    };

    // Process remaining messages after resolving a pending_action
    const processRemainingMessages = async (messages) => {
        if (!messages || messages.length === 0) return;

        setIsProcessing(true);
        setAgentStatus(`▶️ Resuming: ${messages.length} SMS remaining...`);

        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i];
            const itemId = Date.now() + i;

            setAgentStatus(`🤖 Gemini: Parsing SMS ${i + 1} of ${messages.length} (resumed)...`);

            // Add to results as parsing
            setResults(prev => [...prev, { id: itemId, sms: msg, status: "parsing", result: null }]);

            try {
                const res = await api.post(`${API_URL}/api/sms/ingest`, {
                    sender: "WebUI",
                    body: msg
                });

                const result = { id: itemId, sms: msg, ...res.data };
                if (res.data.status === "pending_action") {
                    result.accounts = res.data.accounts;
                    result.credit_cards = res.data.credit_cards;
                    result.transaction_id = res.data.transaction_id;
                }

                setResults(prev => prev.map(r =>
                    r.id === itemId ? {
                        ...r,
                        status: res.data.status,
                        result: { ...result, steps: [{ time: new Date().toLocaleTimeString(), action: "Resumed", detail: `Status: ${res.data.status}` }] }
                    } : r
                ));

                // Pause again on pending_action
                if (res.data.status === "pending_action") {
                    const remainingMessages = messages.slice(i + 1);
                    if (remainingMessages.length > 0) {
                        sessionStorage.setItem('sms_ingest_remaining', JSON.stringify(remainingMessages));
                        setAgentStatus(`⏸️ Paused: ${remainingMessages.length} SMS waiting — resolve pending action to continue`);
                    } else {
                        setAgentStatus("⏸️ Paused: Resolve pending action");
                    }
                    setIsProcessing(false);
                    setSmsInput("");
                    return;
                }
            } catch (err) {
                setResults(prev => prev.map(r =>
                    r.id === itemId ? {
                        ...r,
                        status: "failed",
                        result: { status: "failed", reason: err.response?.data?.detail || err.message }
                    } : r
                ));
            }
        }

        setIsProcessing(false);
        setAgentStatus("");
        setSmsInput("");
        if (onTransactionCreated) setTimeout(() => onTransactionCreated(), 200);
    };
    const retryBlocked = async () => {
        // Get IDs of blocked/waiting/failed items to retry (in their current order in results)
        const retryableIds = results
            .filter(r => r.status === 'blocked' || r.result?.status === 'blocked' ||
                r.status === 'waiting' ||
                r.status === 'failed' || r.result?.status === 'failed')
            .map(r => r.id);

        if (retryableIds.length === 0) return;

        setIsProcessing(true);
        setCurrentIndex(0);

        // Process each blocked/waiting item ONE AT A TIME, updating IN-PLACE (no removal/re-add)
        for (let i = 0; i < retryableIds.length; i++) {
            const itemId = retryableIds[i];

            // Get current item from results (may have changed during processing)
            let currentItem = null;
            setResults(prev => {
                currentItem = prev.find(r => r.id === itemId);
                return prev;
            });
            await new Promise(r => setTimeout(r, 10)); // Let state settle

            if (!currentItem) continue;
            const msg = currentItem.sms;

            setCurrentIndex(i);
            setAgentStatus(`🤖 Gemini: Retrying SMS ${i + 1} of ${retryableIds.length}...`);

            // Update this item to 'parsing' status in-place
            setResults(prev => prev.map(r =>
                r.id === itemId ? { ...r, status: "parsing" } : r
            ));

            try {
                await new Promise(r => setTimeout(r, 100));

                const res = await api.post(`${API_URL}/api/sms/ingest`, {
                    sender: "WebUI",
                    body: msg
                });

                const result = { id: itemId, sms: msg, ...res.data };

                if (res.data.status === "pending_action") {
                    result.accounts = res.data.accounts;
                    result.credit_cards = res.data.credit_cards;
                    result.transaction_id = res.data.transaction_id;
                }

                // Update this item with result IN-PLACE (no appending)
                setResults(prev => prev.map(r =>
                    r.id === itemId ? {
                        ...r,
                        status: res.data.status,
                        result: { ...result, steps: [{ time: new Date().toLocaleTimeString(), action: "Retried", detail: `Status: ${res.data.status}` }] }
                    } : r
                ));

                // SEQUENTIAL: Stop on pending_action - user needs to resolve first
                if (res.data.status === "pending_action") {
                    setAgentStatus(`⏳ Waiting: This SMS needs account selection before continuing`);
                    setIsProcessing(false);
                    return; // Exit - resumeWaitingItems will handle remaining items after resolution
                }

                if (res.data.status === "blocked") {
                    setAgentStatus(`⚠️ Blocked: ${res.data.blocked_count} pending transaction(s) need resolution`);
                    setIsProcessing(false);
                    return;
                }
            } catch (err) {
                setResults(prev => prev.map(r =>
                    r.id === itemId ? {
                        ...r,
                        status: "failed",
                        result: { status: "failed", reason: err.response?.data?.detail || err.message }
                    } : r
                ));
            }
        }

        setIsProcessing(false);
        setAgentStatus("");
        setCurrentIndex(-1);

        if (onTransactionCreated) setTimeout(() => onTransactionCreated(), 200);
    };

    const getStatusIcon = (status) => {
        switch (status) {
            case "success": return <CheckCircle className="text-emerald-400" size={18} />;
            case "pending_action": return <AlertTriangle className="text-amber-400" size={18} />;
            case "declined": return <XCircle className="text-orange-400" size={18} />;
            case "ignored": return <XCircle className="text-gray-400" size={18} />;
            case "failed": return <XCircle className="text-red-400" size={18} />;
            case "blocked": return <Ban className="text-orange-400" size={18} />;
            case "duplicate": return <Copy className="text-purple-400" size={18} />;
            case "parsing": return <Loader2 className="text-blue-400 animate-spin" size={18} />;
            case "waiting": return <Clock className="text-gray-500" size={18} />;
            default: return <Clock className="text-gray-500" size={18} />;
        }
    };

    const getStatusBadge = (status) => {
        const styles = {
            success: "bg-emerald-500/20 text-emerald-400 border-emerald-500/30",
            pending_action: "bg-amber-500/20 text-amber-400 border-amber-500/30",
            declined: "bg-orange-500/20 text-orange-400 border-orange-500/30",
            ignored: "bg-gray-500/20 text-gray-400 border-gray-500/30",
            failed: "bg-red-500/20 text-red-400 border-red-500/30",
            blocked: "bg-orange-500/20 text-orange-400 border-orange-500/30",
            duplicate: "bg-purple-500/20 text-purple-400 border-purple-500/30",
            parsing: "bg-blue-500/20 text-blue-400 border-blue-500/30",
            waiting: "bg-slate-500/20 text-slate-400 border-slate-500/30"
        };
        return `px-2 py-0.5 rounded text-xs font-medium border ${styles[status] || styles.waiting}`;
    };

    const clearResults = () => {
        setResults([]);
        setProcessingQueue([]);
        localStorage.removeItem(STORAGE_KEY);
    };

    const hasBlockedMessages = results.some(r => r.status === 'blocked' || r.result?.status === 'blocked');
    const hasFailedMessages = results.some(r => r.status === 'failed' || r.result?.status === 'failed');
    const hasRetryableMessages = hasBlockedMessages || hasFailedMessages;
    const totalMessages = parseSMSMessages(smsInput).length;
    const allItems = [...processingQueue, ...results];

    // Status filter counts
    const statusCounts = {
        all: allItems.length,
        success: allItems.filter(i => (i.result?.status || i.status) === 'success').length,
        failed: allItems.filter(i => (i.result?.status || i.status) === 'failed').length,
        ignored: allItems.filter(i => (i.result?.status || i.status) === 'ignored').length,
        pending_action: allItems.filter(i => (i.result?.status || i.status) === 'pending_action').length,
        blocked: allItems.filter(i => (i.result?.status || i.status) === 'blocked').length,
        duplicate: allItems.filter(i => (i.result?.status || i.status) === 'duplicate').length,
    };

    const filteredItems = statusFilter === 'all'
        ? allItems
        : allItems.filter(i => (i.result?.status || i.status) === statusFilter);

    // Rows for the results list — computed once and shared by the desktop rows and the phone cards.
    const queueRows = filteredItems.filter(i => processingQueue.includes(i));
    const resultRows = filteredItems.filter(i => results.includes(i));
    const rowProps = (item) => ({
        item,
        index: allItems.indexOf(item),
        isExpanded: expandedRows.has(item.id),
        onToggle: () => toggleExpand(item.id),
        getStatusIcon,
        getStatusBadge,
        onAccountSelect: handleAccountSelect,
        onIgnore: handleIgnore,
        accounts,
    });

    return (
        <div className="space-y-6 animate-fade-in">
            {/* Input Section */}
            <div className="bg-slate-800 rounded-xl border border-slate-700 p-6 max-md:p-4 shadow-lg">
                <h2 className="text-lg font-bold text-white mb-4 flex items-center gap-2">
                    <Send size={20} className="text-blue-400" />
                    Direct SMS Ingest
                </h2>
                <p className="text-sm text-gray-400 mb-4">
                    Paste SMS messages below. Separate multiple messages with ---- or blank lines.
                </p>

                <textarea
                    className="w-full h-48 bg-slate-900/50 border border-slate-600 rounded-lg p-4 text-white font-mono text-sm focus:outline-none focus:border-blue-500 transition resize-none"
                    placeholder="AlRajhiBank —— PoS | By:9365;mada-Apple Pay | Amount:SAR 96.00
----
AlRajhiBank —— Credit Transfer Internal | Amount:SAR 5000 | To:7772"
                    value={smsInput}
                    onChange={(e) => setSmsInput(e.target.value)}
                    disabled={isProcessing}
                />

                <div className="flex justify-between items-center mt-4 max-md:gap-2">
                    <span className="text-xs text-gray-500">
                        {totalMessages} message{totalMessages !== 1 ? 's' : ''} detected
                    </span>
                    <button
                        type="button"
                        onClick={processSMS}
                        disabled={isProcessing || smsInput.trim().length === 0}
                        className="bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-600 disabled:cursor-not-allowed text-white px-4 py-2 max-md:min-h-[40px] rounded-lg flex items-center gap-2 text-sm font-medium transition shadow border border-emerald-500 disabled:border-slate-500"
                    >
                        {isProcessing ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
                        {isProcessing ? "Processing..." : "Process SMS"}
                    </button>
                </div>
            </div>

            {/* Live Processing Panel */}
            {isProcessing && processingQueue.length > 0 && (
                <div className="bg-slate-800 rounded-xl border border-blue-500/50 p-4 shadow-lg">
                    <div className="flex justify-between items-center mb-3 max-md:flex-wrap max-md:gap-2">
                        <h3 className="text-white font-bold flex items-center gap-2">
                            <Loader2 size={18} className="text-blue-400 animate-spin" />
                            Processing ({currentIndex + 1} of {processingQueue.length})
                        </h3>
                        <div className="flex gap-1 max-md:flex-wrap">
                            {processingQueue.map((item, idx) => (
                                <div
                                    key={idx}
                                    className={`w-4 h-2 rounded ${item.status === 'success' ? 'bg-emerald-500' :
                                        item.status === 'failed' ? 'bg-red-500' :
                                            item.status === 'pending_action' ? 'bg-amber-500' :
                                                item.status === 'parsing' ? 'bg-blue-500 animate-pulse' :
                                                    item.status === 'blocked' ? 'bg-orange-500' :
                                                        'bg-slate-600'
                                        }`}
                                />
                            ))}
                        </div>
                    </div>
                    {agentStatus && (
                        <div className="text-sm text-blue-300 bg-blue-900/30 rounded-lg px-3 py-2 font-mono max-md:break-words">
                            {agentStatus}
                        </div>
                    )}
                </div>
            )}

            {/* Results Table */}
            {allItems.length > 0 && (
                <div className="bg-slate-800 rounded-xl border border-slate-700 shadow-lg overflow-hidden">
                    <div className="p-4 border-b border-slate-700 flex justify-between items-center max-md:flex-wrap max-md:gap-2">
                        <h3 className="text-lg font-bold text-white flex items-center gap-2">
                            <Upload size={20} className="text-emerald-400" />
                            Processing Results ({allItems.length})
                        </h3>
                        <div className="flex gap-2">
                            {hasRetryableMessages && !isProcessing && (
                                <button
                                    type="button"
                                    onClick={retryBlocked}
                                    className="bg-orange-600 hover:bg-orange-700 text-white text-sm px-3 py-1.5 max-md:min-h-[40px] rounded-lg flex items-center gap-1.5 transition"
                                >
                                    <RefreshCw size={14} /> Retry Failed
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={clearResults}
                                className="text-gray-400 hover:text-white text-sm flex items-center gap-1 max-md:min-h-[40px] max-md:px-2"
                            >
                                <RefreshCw size={14} /> Clear
                            </button>
                        </div>
                    </div>
                    {/* Status Filter Buttons */}
                    <div className="px-4 pb-3 flex gap-2 flex-wrap">
                        {[
                            { key: 'all', label: 'All', color: 'slate' },
                            { key: 'success', label: 'Success', color: 'emerald' },
                            { key: 'failed', label: 'Failed', color: 'red' },
                            { key: 'ignored', label: 'Ignored', color: 'gray' },
                            { key: 'pending_action', label: 'Pending', color: 'amber' },
                            { key: 'blocked', label: 'Blocked', color: 'orange' },
                            { key: 'duplicate', label: 'Duplicate', color: 'purple' },
                        ].filter(f => f.key === 'all' || statusCounts[f.key] > 0).map(f => (
                            <button
                                key={f.key}
                                onClick={() => setStatusFilter(f.key)}
                                className={`px-3 py-1 max-md:min-h-[40px] rounded-lg text-xs font-medium border transition ${statusFilter === f.key
                                    ? `bg-${f.color}-500/30 text-${f.color}-300 border-${f.color}-500/50`
                                    : 'bg-slate-700/50 text-gray-400 border-slate-600 hover:text-white'
                                    }`}
                            >
                                {f.label}
                                <span className={`ml-1.5 px-1.5 py-0.5 rounded text-[10px] max-md:text-xs ${statusFilter === f.key ? `bg-${f.color}-500/30` : 'bg-slate-600/50'
                                    }`}>
                                    {statusCounts[f.key]}
                                </span>
                            </button>
                        ))}
                    </div>

                    {/* SMS Rows with Expandable Details — desktop / tablet (md and up) */}
                    <div className="hidden md:block divide-y divide-slate-700">
                        {queueRows.map((item) => (
                            <SMSRow key={`q-${item.id}`} {...rowProps(item)} />
                        ))}
                        {resultRows.map((item) => (
                            <SMSRow key={`r-${item.id}`} {...rowProps(item)} />
                        ))}
                    </div>

                    {/* Phone (below md): the same rows as stacked cards */}
                    <div className="md:hidden space-y-2 px-3 pb-3">
                        {queueRows.map((item) => (
                            <SMSRow key={`q-${item.id}`} {...rowProps(item)} card />
                        ))}
                        {resultRows.map((item) => (
                            <SMSRow key={`r-${item.id}`} {...rowProps(item)} card />
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
};

// Individual SMS Row Component with expandable details.
// `card` renders the phone (below md) stacked-card layout; without it the desktop row is rendered.
const SMSRow = ({ item, index, isExpanded, onToggle, getStatusIcon, getStatusBadge, onAccountSelect, onIgnore, accounts, card = false }) => {
    const r = item.result || {};
    const tx = r.transaction;
    const status = r.status || item.status;
    const steps = r.steps || item.steps || [];
    const parsed = r.parsed;

    // Derived once per row and shared by both layouts.
    const title = tx?.merchant || parsed?.description || parsed?.merchant || "Processing...";
    const smsPreview = item.sms.length > 80 ? item.sms.substring(0, 80) + "..." : item.sms;
    const statusLabel = status?.toUpperCase().replace("_", " ");
    const amountColor = tx?.type === 'credit' ? 'text-emerald-400' : 'text-red-400';
    const needsAccount = status === "pending_action" && r.accounts;
    const amountNode = (txClass, parsedClass) => (
        tx ? (
            <span className={`${txClass} ${amountColor}`}>
                {formatCurrency(tx.amount)}
            </span>
        ) : parsed?.amount ? (
            <span className={parsedClass}>{parsed.amount}</span>
        ) : "-"
    );
    // SMS / merchant text is often Arabic: let the phone card pick its own direction.
    const textDir = card ? "auto" : undefined;

    // Expanded details — identical content for both layouts.
    const details = isExpanded && (
        <div className="bg-slate-900/50 border-t border-slate-700 px-6 py-4 max-md:px-3 max-md:py-3 space-y-4">
            {/* Original SMS */}
            <div>
                <h4 className="text-xs font-bold text-gray-400 uppercase mb-2 flex items-center gap-2">
                    <Eye size={12} /> Original SMS
                </h4>
                <pre dir={textDir} className="text-xs text-gray-300 bg-black/30 p-3 rounded-lg font-mono whitespace-pre-wrap max-md:break-words max-h-32 overflow-y-auto border border-slate-700">
                    {item.sms}
                </pre>
            </div>

            {/* Parsed Data */}
            {parsed && (
                <div>
                    <h4 className="text-xs font-bold text-gray-400 uppercase mb-2">🤖 Gemini Parsed Data</h4>
                    <div className="bg-slate-800/50 p-3 rounded-lg border border-slate-700 grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                        <div>
                            <span className="text-gray-500">Type:</span>
                            <span className={`ml-2 font-bold ${parsed.type === 'credit' ? 'text-emerald-400' : 'text-red-400'}`}>
                                {parsed.type?.toUpperCase() || 'N/A'}
                            </span>
                        </div>
                        <div>
                            <span className="text-gray-500">Amount:</span>
                            <span className="ml-2 text-white font-mono">{parsed.amount || 'N/A'}</span>
                        </div>
                        <div className="max-md:min-w-0 max-md:break-words">
                            <span className="text-gray-500">Merchant:</span>
                            <span dir={textDir} className="ml-2 text-white">{parsed.description || parsed.merchant || 'N/A'}</span>
                        </div>
                        <div className="max-md:min-w-0 max-md:break-words">
                            <span className="text-gray-500">Category:</span>
                            <span className="ml-2 text-blue-400">{parsed.category || 'N/A'}</span>
                        </div>
                        {parsed.card_last_4 && (
                            <div>
                                <span className="text-gray-500">Card:</span>
                                <span className="ml-2 text-white font-mono">•••• {parsed.card_last_4}</span>
                            </div>
                        )}
                        {parsed.currency && (
                            <div>
                                <span className="text-gray-500">Currency:</span>
                                <span className="ml-2 text-white">{parsed.currency}</span>
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* Processing Steps Timeline */}
            {steps.length > 0 && (
                <div>
                    <h4 className="text-xs font-bold text-gray-400 uppercase mb-2">📋 Processing Timeline</h4>
                    <div className="space-y-1">
                        {steps.map((step, i) => (
                            <div key={i} className="flex items-start gap-2 text-xs">
                                <span className="text-gray-600 font-mono w-20 flex-shrink-0">{step.time}</span>
                                <span className={`font-bold w-16 flex-shrink-0 ${step.action === 'Complete' ? 'text-emerald-400' :
                                    step.action === 'Failed' || step.action === 'Blocked' ? 'text-red-400' :
                                        step.action === 'Pending' ? 'text-amber-400' :
                                            'text-blue-400'
                                    }`}>{step.action}</span>
                                <span dir={textDir} className="text-gray-400 max-md:min-w-0 max-md:flex-1 max-md:break-words">{step.detail}</span>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {/* Transaction Result */}
            {tx && (
                <div>
                    <h4 className="text-xs font-bold text-gray-400 uppercase mb-2">✅ Created Transaction</h4>
                    <div className="bg-emerald-900/20 p-3 rounded-lg border border-emerald-800/30 text-xs">
                        <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
                            <div><span className="text-gray-500">ID:</span> <span className="text-white font-mono">{tx.id?.substring(0, 8)}...</span></div>
                            <div className="max-md:min-w-0 max-md:break-words"><span className="text-gray-500">Merchant:</span> <span dir={textDir} className="text-white">{tx.merchant}</span></div>
                            <div><span className="text-gray-500">Amount:</span> <span className={`font-bold ${tx.type === 'credit' ? 'text-emerald-400' : 'text-red-400'}`}>{formatCurrency(tx.amount)}</span></div>
                            <div className="max-md:min-w-0 max-md:break-words"><span className="text-gray-500">Account:</span> <span dir={textDir} className="text-white">{tx.account_name || 'N/A'}</span></div>
                            <div className="max-md:min-w-0 max-md:break-words"><span className="text-gray-500">Category:</span> <span className="text-blue-400">{tx.category || 'N/A'}</span></div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );

    // Phone card (below md)
    if (card) {
        return (
            <div className={`rounded-xl border border-slate-700 overflow-hidden transition ${item.status === 'parsing' ? 'bg-blue-900/20' : ''}`}>
                <div className="p-3 cursor-pointer" onClick={onToggle}>
                    {/* Line 1: merchant + amount */}
                    <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                            <div className="text-sm font-medium text-white truncate" dir="auto">{title}</div>
                        </div>
                        <div className="text-sm tabular-nums font-semibold whitespace-nowrap text-right">
                            {amountNode("tabular-nums", "tabular-nums text-gray-400")}
                        </div>
                    </div>
                    {/* Line 2: SMS preview */}
                    <div className="mt-0.5 text-xs text-gray-500 font-mono line-clamp-2 break-words" dir="auto">
                        {smsPreview}
                    </div>
                    {/* Badges */}
                    <div className="mt-2 flex items-center gap-2 flex-wrap">
                        <span className="text-xs text-gray-500 tabular-nums">#{index + 1}</span>
                        {getStatusIcon(status)}
                        <span className={getStatusBadge(status)}>
                            {statusLabel}
                        </span>
                        {!needsAccount && (tx?.account_name ? (
                            <span className="text-xs text-gray-400 min-w-0 truncate" dir="auto">{tx.account_name}</span>
                        ) : r.reason ? (
                            <span className="text-xs text-gray-500 min-w-0 break-words" dir="auto">{r.reason}</span>
                        ) : null)}
                    </div>
                    {/* Actions */}
                    <div className="mt-2 flex items-center gap-2 flex-wrap">
                        {needsAccount && (
                            <>
                                {r.accounts.slice(0, 2).map(acc => (
                                    <button
                                        type="button"
                                        key={acc.id}
                                        onClick={(e) => { e.stopPropagation(); onAccountSelect(r.transaction_id || item.id, acc.id, false); }}
                                        className="min-h-[40px] max-w-[11rem] px-3 bg-slate-700 hover:bg-slate-600 text-white text-xs rounded-lg border border-slate-600 transition"
                                        title={acc.name}
                                    >
                                        <span className="block truncate" dir="auto">{acc.name}</span>
                                    </button>
                                ))}
                                <button
                                    type="button"
                                    onClick={(e) => { e.stopPropagation(); onIgnore(item.id, r.transaction_id); }}
                                    className="min-h-[40px] px-3 bg-gray-600 hover:bg-gray-500 text-gray-200 text-xs rounded-lg border border-gray-500 transition"
                                    title="Skip this SMS"
                                >
                                    Skip
                                </button>
                            </>
                        )}
                        <button
                            type="button"
                            aria-expanded={isExpanded}
                            className="ml-auto min-h-[40px] px-2 -mr-2 text-xs font-medium text-gray-400 hover:text-white flex items-center gap-1 transition"
                        >
                            {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                            Details
                        </button>
                    </div>
                </div>
                {details}
            </div>
        );
    }

    return (
        <div className={`transition ${item.status === 'parsing' ? 'bg-blue-900/20' : 'hover:bg-slate-700/30'}`}>
            {/* Main Row */}
            <div className="flex items-center gap-3 px-4 py-3 cursor-pointer" onClick={onToggle}>
                <button type="button" className="text-gray-400 hover:text-white p-1">
                    {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                </button>
                <span className="text-gray-500 text-sm w-6">{index + 1}</span>
                <div className="flex items-center gap-2 min-w-[120px]">
                    {getStatusIcon(status)}
                    <span className={getStatusBadge(status)}>
                        {statusLabel}
                    </span>
                </div>
                <div className="flex-1 min-w-0">
                    <div className="text-white font-medium truncate">
                        {title}
                    </div>
                    <div className="text-xs text-gray-500 font-mono truncate">
                        {smsPreview}
                    </div>
                </div>
                <div className="text-right min-w-[100px]">
                    {amountNode("font-bold", "text-gray-400 font-mono")}
                </div>
                <div className="min-w-[180px]">
                    {needsAccount ? (
                        <div className="flex flex-wrap gap-1 items-center">
                            {r.accounts.slice(0, 2).map(acc => (
                                <button
                                    type="button"
                                    key={acc.id}
                                    onClick={(e) => { e.stopPropagation(); onAccountSelect(r.transaction_id || item.id, acc.id, false); }}
                                    className="px-2 py-1 bg-slate-700 hover:bg-slate-600 text-white text-xs rounded border border-slate-600 transition"
                                >
                                    {acc.name.length > 10 ? acc.name.substring(0, 10) + "..." : acc.name}
                                </button>
                            ))}
                            <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); onIgnore(item.id, r.transaction_id); }}
                                className="px-2 py-1 bg-gray-600 hover:bg-gray-500 text-gray-200 text-xs rounded border border-gray-500 transition"
                                title="Skip this SMS"
                            >
                                Skip
                            </button>
                        </div>
                    ) : tx?.account_name ? (
                        <span className="text-gray-400 text-sm">{tx.account_name}</span>
                    ) : r.reason ? (
                        <span className="text-xs text-gray-500">{r.reason}</span>
                    ) : null}
                </div>
            </div>

            {/* Expanded Details */}
            {details}
        </div>
    );
};

export default SMSIngestTab;
