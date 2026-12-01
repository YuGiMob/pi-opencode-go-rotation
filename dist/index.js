import { ConfigLoadError, DEFAULT_COOLDOWN_MINUTES, DEFAULT_WATCHDOG_IDLE_MS, createEmptyConfig, loadConfig, updateConfig, } from "./config-store.js";
import { openOpencodeConfig, removeKey } from "./config-ui.js";
import { formatDuration, formatResetIn } from "./format-time.js";
export { formatResetIn };
const PROVIDER = "opencode-go";
const OPENCODE_KEY_ENV = "OPENCODE_API_KEY";
const AMBIENT_ENV_KEY_NAME = "env";
const AMBIENT_AUTH_KEY_NAME = "auth";
const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const OPENCODE_GO_USAGE_TIMEOUT_MS = 10_000;
const FIXED_WINDOW_QUOTA_RE = /\b(?:5[- ]hour|weekly|monthly)\b[\s\S]*\b(?:usage\s+)?(?:quota|limit)\b|\b(?:usage|plan)\s+allocated\s+quota\s+exceeded\b|\b(?:quota|limit)\b[\s\S]*\b(?:will\s+reset|resets?\s+at|fixed[- ]window)\b/i;
const TRANSIENT_RATE_LIMIT_RE = /\b429\b|rate.?limit|too many requests|quota|usage limit|limit reached/i;
const USAGE_STATUS_KEY = "opencode-go-usage";
const USAGE_STATUS_REFRESH_MS = 60_000;
const USAGE_STATUS_STALE_MS = 300_000;
const USAGE_STATUS_DEBOUNCE_MS = 2_000;
const MENU_USAGE_PREFETCH_MS = 2_500;
const WATCHDOG_RETRY_MESSAGE_TYPE = "opencode-go-timeout-retry";
const WATCHDOG_RETRY_PROMPT = "Continue.";
function getCooldownMs(config) {
    return (config.cooldownMinutes || DEFAULT_COOLDOWN_MINUTES) * 60_000;
}
function getWatchdogIdleMs(config) {
    return config.watchdogIdleMs > 0 ? config.watchdogIdleMs : DEFAULT_WATCHDOG_IDLE_MS;
}
function retryEnabled(ctx) {
    try {
        const getSettings = ctx.getSettings;
        if (typeof getSettings !== "function")
            return true;
        const enabled = getSettings.call(ctx).retry?.enabled;
        return enabled !== false;
    }
    catch {
        return true;
    }
}
function hasUsableKey(config, currentTime) {
    if (config.keys.length === 0)
        return true;
    const keyIndex = pickAvailableKeyIndex(config, currentTime);
    if (keyIndex === undefined)
        return false;
    return getQuotaBlockedUntil(config, keyIndex, currentTime) === undefined;
}
export function shouldWatchProvider(provider) {
    return provider === PROVIDER;
}
export function classifyRateLimitError(message) {
    if (FIXED_WINDOW_QUOTA_RE.test(message))
        return "fixed-window-quota";
    if (TRANSIENT_RATE_LIMIT_RE.test(message))
        return "transient";
    return undefined;
}
export function shouldRotateAfterWatchdogTimeout(timeoutInfo, rateLimitAlreadyRotated) {
    return timeoutInfo.lastStatus !== 401 && (timeoutInfo.lastStatus !== 429 || !rateLimitAlreadyRotated);
}
export class ProviderIdleWatchdog {
    timer;
    active = false;
    timedOut = false;
    phase = "waiting-for-response";
    startedAt = 0;
    lastActivityAt = 0;
    lastStatus;
    timeoutInfo;
    options;
    constructor(options) {
        this.options = options;
    }
    start() {
        const now = this.now();
        this.active = true;
        this.timedOut = false;
        this.timeoutInfo = undefined;
        this.phase = "waiting-for-response";
        this.startedAt = now;
        this.lastActivityAt = now;
        this.lastStatus = undefined;
        this.schedule();
    }
    response(status) {
        if (!this.active || this.timedOut)
            return;
        this.phase = "waiting-for-stream";
        this.lastStatus = status;
        this.markActivity();
    }
    streamActivity() {
        if (!this.active || this.timedOut)
            return;
        this.phase = "streaming";
        this.markActivity();
    }
    activity() {
        if (!this.active || this.timedOut)
            return;
        this.markActivity();
    }
    stop() {
        this.active = false;
        this.clear();
    }
    consumeTimeoutInfo() {
        const result = this.timeoutInfo;
        this.timeoutInfo = undefined;
        this.timedOut = false;
        return result;
    }
    currentTimeoutInfo() {
        return this.timeoutInfo;
    }
    markActivity() {
        this.lastActivityAt = this.now();
        this.schedule();
    }
    now() {
        return this.options.clock?.now() ?? Date.now();
    }
    getTimers() {
        return this.options.timers ?? {
            setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
            clearTimeout: (timer) => globalThis.clearTimeout(timer),
        };
    }
    schedule() {
        this.clear();
        const timers = this.getTimers();
        this.timer = timers.setTimeout(() => {
            if (!this.active || this.timedOut)
                return;
            const now = this.now();
            this.timeoutInfo = {
                phase: this.phase,
                idleMs: this.options.idleMs,
                elapsedMs: Math.max(0, now - this.startedAt),
                idleForMs: Math.max(0, now - this.lastActivityAt),
                lastStatus: this.lastStatus,
            };
            this.timedOut = true;
            this.active = false;
            this.timer = undefined;
            this.options.onTimeout();
        }, this.options.idleMs);
    }
    clear() {
        if (this.timer === undefined)
            return;
        const timers = this.getTimers();
        timers.clearTimeout(this.timer);
        this.timer = undefined;
    }
}
function getQuotaBlockedUntil(config, keyIndex, now) {
    const blockedUntil = config.quotaBlockedUntil[keyIndex];
    return typeof blockedUntil === "number" && Number.isFinite(blockedUntil) && blockedUntil > now
        ? blockedUntil
        : undefined;
}
function allowsQuotaRotation(config) {
    return config.rotationPolicy !== "off";
}
function allowsTransientRotation(config) {
    return config.rotationPolicy === "full";
}
function allowsWatchdogRotation(config) {
    return config.rotationPolicy === "full";
}
function pickAvailableKeyIndex(config, now = Date.now()) {
    if (config.keys.length === 0)
        return undefined;
    if (!allowsQuotaRotation(config))
        return config.activeKeyIndex;
    const cdMs = getCooldownMs(config);
    for (let i = 0; i < config.keys.length; i++) {
        const idx = (config.activeKeyIndex + i) % config.keys.length;
        if (getQuotaBlockedUntil(config, idx, now) !== undefined)
            continue;
        if (!allowsTransientRotation(config))
            return idx;
        const cooldownStart = config.cooldowns[idx];
        if (cooldownStart === undefined || now - cooldownStart >= cdMs)
            return idx;
    }
    return undefined;
}
function listRotationCandidates(config, startIndex, currentTime) {
    const preferred = [];
    const cooling = [];
    const cooldownMs = getCooldownMs(config);
    for (let offset = 1; offset < config.keys.length; offset++) {
        const keyIndex = (startIndex + offset) % config.keys.length;
        if (getQuotaBlockedUntil(config, keyIndex, currentTime) !== undefined)
            continue;
        const cooldownStart = config.cooldowns[keyIndex];
        if (cooldownStart === undefined || currentTime - cooldownStart >= cooldownMs)
            preferred.push(keyIndex);
        else
            cooling.push(keyIndex);
    }
    return [...preferred, ...cooling];
}
function applyRotationMode(mode, config, keyIndex, currentTime) {
    if (mode.kind === "quota") {
        if (mode.authoritative)
            config.quotaBlockedUntil[keyIndex] = mode.blockedUntil;
        else
            setQuotaBlock(config, keyIndex, mode.blockedUntil, currentTime);
        return;
    }
    config.cooldowns[keyIndex] = currentTime;
}
function rotateToNextKey(config, options = {}) {
    if (config.keys.length === 0)
        return undefined;
    const now = options.now ?? Date.now();
    config.cooldowns[config.activeKeyIndex] = now;
    const next = listRotationCandidates(config, config.activeKeyIndex, now)[0];
    if (next === undefined)
        return undefined;
    config.activeKeyIndex = next;
    delete config.cooldowns[next];
    return next;
}
const droppedReasoningDetail = Symbol("dropped-caller-bound-reasoning");
function projectReasoningDetails(details) {
    return details
        .map((detail) => {
        if (!isRecord(detail))
            return detail;
        if (detail.type === "reasoning.encrypted")
            return droppedReasoningDetail;
        const { signature: _signature, ...unsigned } = detail;
        return unsigned;
    })
        .filter((detail) => detail !== droppedReasoningDetail);
}
function projectAssistantContent(content) {
    let projected = false;
    const result = [];
    for (const block of content) {
        if (!isRecord(block)) {
            result.push(block);
            continue;
        }
        if (block.type === "thinking") {
            projected = true;
            const thinking = typeof block.thinking === "string" ? block.thinking : "";
            if (block.redacted !== true && thinking.trim().length > 0)
                result.push({ type: "text", text: thinking });
            continue;
        }
        if (block.type === "redacted_thinking") {
            projected = true;
            continue;
        }
        result.push(block);
    }
    if (!projected)
        return content;
    return result.length === 0 ? undefined : result;
}
function sanitizeReasoningPayload(payload) {
    if (!isRecord(payload))
        return payload;
    const request = { ...payload };
    if (Array.isArray(request.messages)) {
        const messages = [];
        for (const message of request.messages) {
            if (!isRecord(message) || message.role !== "assistant") {
                messages.push(message);
                continue;
            }
            let projected = message;
            if (Array.isArray(message.content)) {
                const content = projectAssistantContent(message.content);
                if (content === undefined)
                    continue;
                if (content !== message.content)
                    projected = { ...projected, content };
            }
            if (Array.isArray(message.reasoning_details)) {
                const { reasoning_details: _details, ...visible } = projected;
                const reasoning_details = projectReasoningDetails(message.reasoning_details);
                projected = reasoning_details.length === 0 ? visible : { ...visible, reasoning_details };
            }
            messages.push(projected);
        }
        request.messages = messages;
    }
    if (Array.isArray(request.input)) {
        request.input = request.input.filter((item) => !isRecord(item) || item.type !== "reasoning");
    }
    return request;
}
const lastAppliedRuntimeKeys = new WeakMap();
function getRuntimeKeyStore(modelRegistry) {
    const host = modelRegistry;
    const store = host.authStorage ?? host.runtime;
    if (!store)
        throw new Error("Model registry does not expose runtime API key storage");
    return store;
}
function ignoreAsyncRefresh(result) {
    void result?.catch(() => { });
}
function applyActiveKey(config, modelRegistry, now = Date.now()) {
    const idx = pickAvailableKeyIndex(config, now);
    if (idx === undefined)
        return undefined;
    if (config.activeKeyIndex !== idx)
        config.activeKeyIndex = idx;
    const key = config.keys[idx].key;
    if (lastAppliedRuntimeKeys.get(modelRegistry) !== key) {
        lastAppliedRuntimeKeys.set(modelRegistry, key);
        ignoreAsyncRefresh(getRuntimeKeyStore(modelRegistry).setRuntimeApiKey(PROVIDER, key));
    }
    return config.keys[idx].name || `key-${idx + 1}`;
}
function getUsageTargetForKeyIndex(config, keyIndex) {
    const entry = config.keys[keyIndex];
    if (!entry)
        return undefined;
    return {
        keyIndex,
        keyName: entry.name || `key-${keyIndex + 1}`,
        bearerToken: entry.key,
    };
}
function getActiveUsageTarget(config) {
    return getUsageTargetForKeyIndex(config, config.activeKeyIndex);
}
function captureSelectionSnapshot(config, currentTime, keyIndex) {
    const target = getUsageTargetForKeyIndex(config, keyIndex);
    if (!target)
        return undefined;
    return {
        ...target,
        blockedUntil: getQuotaBlockedUntil(config, target.keyIndex, currentTime),
        cooldownStart: config.cooldowns[target.keyIndex],
    };
}
function matchesSelectionSnapshot(config, snapshot, currentTime) {
    const entry = config.keys[snapshot.keyIndex];
    if (entry === undefined)
        return false;
    if ((entry.name || `key-${snapshot.keyIndex + 1}`) !== snapshot.keyName)
        return false;
    if (entry.key !== snapshot.bearerToken)
        return false;
    if (getQuotaBlockedUntil(config, snapshot.keyIndex, currentTime) !== snapshot.blockedUntil)
        return false;
    return config.cooldowns[snapshot.keyIndex] === snapshot.cooldownStart;
}
function captureRotationOperation(config, currentTime, keyIndex, epoch) {
    const selection = captureSelectionSnapshot(config, currentTime, keyIndex);
    return selection ? { epoch, currentTime, selection } : undefined;
}
function isRotationOperationCurrent(operation, config, epoch) {
    return epoch === operation.epoch
        && config.activeKeyIndex === operation.selection.keyIndex
        && matchesSelectionSnapshot(config, operation.selection, operation.currentTime);
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readString(record, keys) {
    for (const key of keys) {
        const value = record[key];
        if (typeof value === "string")
            return value;
    }
    return undefined;
}
function readNumber(record, keys) {
    for (const key of keys) {
        const value = record[key];
        if (typeof value === "number" && Number.isFinite(value))
            return value;
    }
    return undefined;
}
function parseOpenCodeGoUsageWindow(value) {
    if (!isRecord(value))
        return undefined;
    const status = value.status === "ok" || value.status === "active"
        ? "active"
        : value.status === "rate-limited" ? "rate-limited" : "unknown";
    const name = readString(value, ["name", "window", "period", "label"]);
    const usagePercent = readNumber(value, ["usagePercent", "usage_percent", "percent"]);
    const resetInSec = readNumber(value, ["resetInSec", "reset_in_sec", "resetSeconds", "reset_seconds"]);
    const used = readNumber(value, ["used", "usage", "usedTokens"]);
    const limit = readNumber(value, ["limit", "quota", "total"]);
    const remaining = readNumber(value, ["remaining", "remainingTokens"]);
    const resetAt = readString(value, ["resetAt", "reset_at", "resetsAt", "resets_at"]);
    const startAt = readString(value, ["startAt", "start_at", "startsAt", "starts_at"]);
    const endAt = readString(value, ["endAt", "end_at", "endsAt", "ends_at"]);
    return {
        status,
        ...(name === undefined ? {} : { name }),
        ...(usagePercent === undefined ? {} : { usagePercent }),
        ...(resetInSec === undefined ? {} : { resetInSec }),
        ...(used === undefined ? {} : { used }),
        ...(limit === undefined ? {} : { limit }),
        ...(remaining === undefined ? {} : { remaining }),
        ...(resetAt === undefined ? {} : { resetAt }),
        ...(startAt === undefined ? {} : { startAt }),
        ...(endAt === undefined ? {} : { endAt }),
    };
}
export function parseOpenCodeGoUsage(value) {
    if (!isRecord(value))
        return undefined;
    const windows = [];
    if (Array.isArray(value.windows)) {
        for (const window of value.windows) {
            const parsed = parseOpenCodeGoUsageWindow(window);
            if (!parsed)
                return undefined;
            windows.push(parsed);
        }
        return { windows };
    }
    if (!isRecord(value.usage))
        return undefined;
    for (const [name, window] of Object.entries(value.usage)) {
        const parsed = parseOpenCodeGoUsageWindow(window);
        if (!parsed)
            return undefined;
        windows.push(parsed.name === undefined ? { ...parsed, name } : parsed);
    }
    return { windows };
}
async function fetchOpenCodeGoUsage(target, fetchApi, timers) {
    if (!target)
        return { ok: false, message: "No OpenCode keys configured." };
    const controller = new AbortController();
    const timeoutFailure = { ok: false, keyName: target.keyName, message: "Usage request timed out after 10s." };
    const timerApi = timers ?? {
        setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
        clearTimeout: (timer) => globalThis.clearTimeout(timer),
    };
    let didTimeout = false;
    let timeout;
    const request = (async () => {
        try {
            const response = await fetchApi(OPENCODE_GO_USAGE_URL, {
                method: "GET",
                headers: {
                    Accept: "application/json",
                    Authorization: `Bearer ${target.bearerToken}`,
                },
                signal: controller.signal,
            });
            if (!response.ok) {
                return { ok: false, keyName: target.keyName, message: `Usage request failed with HTTP ${response.status}.` };
            }
            const usage = parseOpenCodeGoUsage(await response.json());
            if (!usage)
                return { ok: false, keyName: target.keyName, message: "Usage response did not match the expected OpenCode Go shape." };
            return { ok: true, keyName: target.keyName, usage };
        }
        catch {
            if (didTimeout)
                return timeoutFailure;
            return { ok: false, keyName: target.keyName, message: "Usage request failed." };
        }
    })();
    const timedOut = new Promise((resolve) => {
        timeout = timerApi.setTimeout(() => {
            didTimeout = true;
            controller.abort();
            resolve(timeoutFailure);
        }, OPENCODE_GO_USAGE_TIMEOUT_MS);
    });
    try {
        return await Promise.race([request, timedOut]);
    }
    finally {
        timerApi.clearTimeout(timeout);
    }
}
function captureUsageDecision(config, epoch) {
    const target = getActiveUsageTarget(config);
    return target ? { epoch, target } : undefined;
}
function isValidUsageDecisionTarget(decision, config, epoch) {
    return epoch === decision.epoch && matchesUsageTarget(config, decision.target);
}
function matchesUsageTarget(config, target) {
    const entry = config.keys[target.keyIndex];
    return entry !== undefined
        && (entry.name || `key-${target.keyIndex + 1}`) === target.keyName
        && entry.key === target.bearerToken;
}
function usageWindowExhausted(window) {
    if (window.status === "rate-limited")
        return true;
    if (window.usagePercent !== undefined && window.usagePercent >= 100)
        return true;
    if (window.used !== undefined && window.limit !== undefined && window.limit > 0 && window.used >= window.limit)
        return true;
    return window.remaining !== undefined && window.remaining <= 0;
}
function hasExhaustedWindow(result) {
    return result.ok && result.usage.windows.some(usageWindowExhausted);
}
function getExhaustedUntil(usage, now, fallbackMs) {
    let blockedUntil = now;
    for (const window of usage.windows) {
        if (!usageWindowExhausted(window))
            continue;
        const resetTimes = [];
        if (window.resetInSec !== undefined) {
            const reset = now + window.resetInSec * 1000;
            if (Number.isFinite(reset) && reset > now)
                resetTimes.push(reset);
        }
        for (const timestamp of [window.resetAt, window.endAt]) {
            if (!timestamp)
                continue;
            const parsed = Date.parse(timestamp);
            if (Number.isFinite(parsed) && parsed > now)
                resetTimes.push(parsed);
        }
        blockedUntil = Math.max(blockedUntil, resetTimes.length > 0 ? Math.max(...resetTimes) : now + fallbackMs);
    }
    return blockedUntil > now ? blockedUntil : now + fallbackMs;
}
function parseFixedWindowQuotaReset(message, now) {
    const resetText = message.match(/\b(?:will\s+)?resets?(?:\s+at|\s+on)?\s+([^.;\n]+)/i)?.[1];
    if (resetText) {
        const parsed = Date.parse(resetText.trim());
        if (Number.isFinite(parsed) && parsed > now)
            return parsed;
    }
    return undefined;
}
function getEarliestQuotaReset(config, now) {
    const resets = Object.values(config.quotaBlockedUntil).filter((reset) => typeof reset === "number" && Number.isFinite(reset) && reset > now);
    return resets.length > 0 ? Math.min(...resets) : undefined;
}
function setQuotaBlock(config, keyIndex, blockedUntil, now) {
    config.quotaBlockedUntil[keyIndex] = Math.max(getQuotaBlockedUntil(config, keyIndex, now) ?? 0, blockedUntil);
}
function formatUsageAmount(value) {
    return value === undefined ? undefined : value.toLocaleString("en-US");
}
function formatUsageWindow(window, index) {
    const label = window.name ?? `window ${index + 1}`;
    const details = [`${label}: ${window.status}`];
    const used = formatUsageAmount(window.used);
    const limit = formatUsageAmount(window.limit);
    const remaining = formatUsageAmount(window.remaining);
    if (window.usagePercent !== undefined)
        details.push(`${Math.round(window.usagePercent)}% used`);
    if (used !== undefined && limit !== undefined)
        details.push(`${used}/${limit} used`);
    else if (used !== undefined)
        details.push(`${used} used`);
    if (remaining !== undefined)
        details.push(`${remaining} remaining`);
    if (window.resetInSec !== undefined)
        details.push(`resets in ${formatResetIn(window.resetInSec)}`);
    else if (window.resetAt)
        details.push(`resets ${window.resetAt}`);
    else if (window.endAt)
        details.push(`ends ${window.endAt}`);
    return details.join("; ");
}
export function formatUsageStatus(result) {
    if (!result.ok) {
        return `OpenCode usage unavailable${result.keyName ? ` for ${result.keyName}` : ""}: ${result.message}`;
    }
    if (result.usage.windows.length === 0)
        return `OpenCode usage for ${result.keyName}: no usage windows returned.`;
    return [`OpenCode usage for ${result.keyName}:`, ...result.usage.windows.map(formatUsageWindow)].join("\n");
}
export function shortUsageWindowLabel(name, index) {
    if (!name)
        return `w${index + 1}`;
    if (/roll|5.?h|hour/i.test(name))
        return "5h";
    if (/week|wk/i.test(name))
        return "wk";
    if (/month|mo/i.test(name))
        return "mo";
    return name;
}
export function formatUsageNumbers(windows, nowMs, options) {
    const labelled = windows.map((window, index) => ({ window, label: shortUsageWindowLabel(window.name, index) }));
    const withoutShort = labelled.filter((entry) => entry.label !== "5h");
    const visible = options.includeShortWindow || withoutShort.length === 0 ? labelled : withoutShort;
    const parts = [];
    for (const entry of visible) {
        const percent = usageWindowPercent(entry.window);
        const text = percent === undefined ? `${entry.label}:?` : `${entry.label}:${Math.round(percent)}%`;
        parts.push(entry.window.status === "rate-limited" ? `${text}!` : text);
    }
    const renewal = monthlyRenewalDate(windows, nowMs);
    if (renewal !== undefined) {
        const days = Math.max(1, Math.ceil((renewal - nowMs) / 86_400_000));
        parts.push(`${days}d`);
    }
    return parts.join(" ");
}
export function formatFooterUsage(windows, options = {}) {
    if (options.error !== undefined)
        return "usage unavailable";
    if (windows.length === 0)
        return "no usage windows";
    return formatUsageNumbers(windows, options.nowMs ?? Date.now(), { includeShortWindow: false });
}
function monthlyRenewalDate(windows, nowMs) {
    const monthly = windows.find((window, index) => shortUsageWindowLabel(window.name, index) === "mo");
    if (!monthly)
        return undefined;
    for (const value of [monthly.resetAt, monthly.endAt]) {
        if (!value)
            continue;
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed))
            return parsed;
    }
    if (monthly.resetInSec !== undefined && Number.isFinite(monthly.resetInSec))
        return nowMs + monthly.resetInSec * 1000;
    return undefined;
}
function usageWindowPercent(window) {
    if (window.usagePercent !== undefined)
        return window.usagePercent;
    if (window.used !== undefined && window.limit !== undefined && window.limit > 0)
        return (window.used / window.limit) * 100;
    return undefined;
}
function formatStatus(config, now = Date.now(), ambientKeyName) {
    const watchdogStatus = `Watchdog: ${config.watchdogEnabled ? "on" : "off"} (${Math.ceil(getWatchdogIdleMs(config) / 1000)}s idle)`;
    const policyStatus = `Rotation: ${config.rotationPolicy} (candidate verification ${config.verifyCandidates ? "on" : "off"})`;
    if (config.keys.length === 0) {
        const keyStatus = ambientKeyName === AMBIENT_ENV_KEY_NAME
            ? `Using ${AMBIENT_ENV_KEY_NAME} key from ${OPENCODE_KEY_ENV}.`
            : ambientKeyName === AMBIENT_AUTH_KEY_NAME
                ? "Using auth key from auth.json."
                : "No keys configured. Use /opencode add <name> <key>.";
        return `${keyStatus}\n${policyStatus}\n${watchdogStatus}`;
    }
    const cdMs = getCooldownMs(config);
    return `${config.keys.map((key, i) => {
        const marker = i === config.activeKeyIndex ? "→" : " ";
        const cooldownStart = config.cooldowns[i];
        let tag = "";
        const quotaReset = getQuotaBlockedUntil(config, i, now);
        if (quotaReset !== undefined) {
            tag = ` [quota-blocked ${formatResetIn(Math.ceil((quotaReset - now) / 1000))}]`;
        }
        else if (cooldownStart !== undefined) {
            const remaining = cdMs - (now - cooldownStart);
            if (remaining > 0)
                tag = ` [cooldown ${Math.ceil(remaining / 60_000)}m]`;
        }
        return `${marker} ${i + 1}. ${key.name}${tag}`;
    }).join("\n")}\n${policyStatus}\n${watchdogStatus}`;
}
function formatTimeoutInfo(info) {
    const status = info.lastStatus === undefined ? "" : `, last HTTP ${info.lastStatus}`;
    return `${info.phase.replaceAll("-", " ")} stalled after ${formatDuration(info.elapsedMs)} (${formatDuration(info.idleForMs)} idle${status})`;
}
function formatWatchdogEvents(events, now = Date.now()) {
    if (events.length === 0)
        return "No OpenCode Go watchdog timeouts recorded this session.";
    return events
        .slice()
        .reverse()
        .map((event, index) => {
        const age = formatDuration(now - event.time);
        const key = event.keyName ? ` key=${event.keyName}` : "";
        const rotation = event.rotatedTo ? ` rotated=${event.rotatedTo}` : event.activeKey ? ` using=${event.activeKey}` : " rotated=none";
        const status = event.lastStatus === undefined ? "" : ` status=${event.lastStatus}`;
        return `${index + 1}. ${age} ago ${event.phase.replaceAll("-", " ")}${status}${key}${rotation} elapsed=${formatDuration(event.elapsedMs)} idle=${formatDuration(event.idleForMs)}`;
    })
        .join("\n");
}
export function createOpencodeGoRotationExtension(options = {}) {
    return function opencodeGoRotationExtension(pi) {
        let config = createEmptyConfig();
        let configError;
        let watchdog;
        let watchdogAbortPending = false;
        let watchdogAbortMessage;
        let watchdogTimeoutInfo;
        let watchdogRequestTimedOut = false;
        let watchdogRetryPending = false;
        let usageDecisionEpoch = 0;
        let requestRateLimitState;
        const watchdogEvents = [];
        let usageStatusCtx;
        let usageStatusTimer;
        let usageStatusDebounce;
        let usageStatusKeyIndex;
        let usageStatusBearerToken;
        let usageStatusFetchedAt = 0;
        let usageStatusInFlight;
        let ambientKey;
        const statusTimerApi = options.timers ?? {
            setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
            clearTimeout: (timer) => globalThis.clearTimeout(timer),
        };
        const now = () => options.clock?.now() ?? Date.now();
        const fetchApi = options.fetch ?? globalThis.fetch.bind(globalThis);
        const usageSnapshots = new Map();
        const requestUsage = async (target) => {
            const result = await fetchOpenCodeGoUsage(target, fetchApi, options.timers);
            if (!result.ok || !target)
                return result;
            usageSnapshots.set(target.bearerToken, { windows: result.usage.windows, fetchedAt: now() });
            return result;
        };
        function formatConfigError(error) {
            if (error instanceof ConfigLoadError)
                return error.message;
            if (error instanceof Error)
                return error.message;
            return "Unknown configuration error";
        }
        function refreshConfig() {
            try {
                config = loadConfig();
                configError = undefined;
                return true;
            }
            catch (error) {
                configError = formatConfigError(error);
                return false;
            }
        }
        async function resolveAmbientKey(ctx, current) {
            if (current.keys.length > 0)
                return undefined;
            const resolved = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
            const envKey = process.env[OPENCODE_KEY_ENV]?.trim();
            if (envKey && (resolved === undefined || resolved === envKey)) {
                return { name: AMBIENT_ENV_KEY_NAME, key: envKey };
            }
            return resolved ? { name: AMBIENT_AUTH_KEY_NAME, key: resolved } : undefined;
        }
        function getAmbientUsageTarget() {
            return ambientKey
                ? { keyIndex: -1, keyName: ambientKey.name, bearerToken: ambientKey.key }
                : undefined;
        }
        function getStatusUsageTarget(current) {
            return getActiveUsageTarget(current) ?? getAmbientUsageTarget();
        }
        function usageTextForKeyIndex(keyIndex) {
            const entry = config.keys[keyIndex];
            if (!entry)
                return undefined;
            const snapshot = usageSnapshots.get(entry.key);
            if (!snapshot)
                return undefined;
            const currentTime = now();
            if (currentTime - snapshot.fetchedAt > USAGE_STATUS_STALE_MS)
                return undefined;
            return formatUsageNumbers(snapshot.windows, currentTime, { includeShortWindow: true });
        }
        async function prefetchMenuUsage() {
            let capTimer = undefined;
            const cap = new Promise((resolve) => {
                capTimer = statusTimerApi.setTimeout(resolve, MENU_USAGE_PREFETCH_MS);
            });
            const requests = config.keys.map((_entry, index) => requestUsage(getUsageTargetForKeyIndex(config, index)));
            try {
                await Promise.race([Promise.allSettled(requests), cap]).catch(() => undefined);
            }
            finally {
                if (capTimer !== undefined)
                    statusTimerApi.clearTimeout(capTimer);
            }
        }
        function mutateSharedConfig(mutator) {
            try {
                const updated = updateConfig(mutator);
                config = updated.config;
                configError = undefined;
                return updated.result;
            }
            catch (error) {
                configError = formatConfigError(error);
                return undefined;
            }
        }
        function ensureConfig(ctx) {
            if (refreshConfig())
                return true;
            ctx.ui.notify(`OpenCode: ${configError}. No configuration was changed.`, "error");
            return false;
        }
        function setUsageStatus(text) {
            const ctx = usageStatusCtx;
            if (!ctx)
                return;
            try {
                if (ctx.hasUI)
                    ctx.ui.setStatus(USAGE_STATUS_KEY, text);
            }
            catch {
                usageStatusCtx = undefined;
            }
        }
        function stopUsageStatusTimer() {
            if (usageStatusTimer !== undefined) {
                statusTimerApi.clearTimeout(usageStatusTimer);
                usageStatusTimer = undefined;
            }
            if (usageStatusDebounce !== undefined) {
                statusTimerApi.clearTimeout(usageStatusDebounce);
                usageStatusDebounce = undefined;
            }
        }
        function startUsageStatusTimer() {
            if (usageStatusTimer !== undefined)
                return;
            usageStatusTimer = statusTimerApi.setTimeout(() => {
                usageStatusTimer = undefined;
                const ctx = usageStatusCtx;
                if (!ctx || !ctx.hasUI || !config.footerUsageEnabled || !shouldWatchProvider(ctx.model?.provider))
                    return;
                fireUsageStatusRefresh(ctx);
                startUsageStatusTimer();
            }, USAGE_STATUS_STALE_MS);
        }
        function fireUsageStatusRefresh(ctx, force = false) {
            void refreshUsageStatus(ctx, force).catch(() => undefined);
        }
        function syncUsageStatus(ctx, force = false) {
            usageStatusCtx = ctx;
            if (config.footerUsageEnabled && shouldWatchProvider(ctx.model?.provider)) {
                startUsageStatusTimer();
                fireUsageStatusRefresh(ctx, force);
                return;
            }
            stopUsageStatusTimer();
            setUsageStatus(undefined);
        }
        function scheduleUsageStatusRefresh(ctx) {
            usageStatusCtx = ctx;
            if (!config.footerUsageEnabled || !shouldWatchProvider(ctx.model?.provider)) {
                stopUsageStatusTimer();
                setUsageStatus(undefined);
                return;
            }
            startUsageStatusTimer();
            if (usageStatusDebounce !== undefined)
                statusTimerApi.clearTimeout(usageStatusDebounce);
            usageStatusDebounce = statusTimerApi.setTimeout(() => {
                usageStatusDebounce = undefined;
                fireUsageStatusRefresh(ctx);
            }, USAGE_STATUS_DEBOUNCE_MS);
        }
        async function refreshUsageStatus(ctx, force = false) {
            usageStatusCtx = ctx;
            if (!ctx.hasUI)
                return;
            if (!refreshConfig())
                return;
            if (!config.footerUsageEnabled) {
                stopUsageStatusTimer();
                setUsageStatus(undefined);
                return;
            }
            ambientKey = config.keys.length === 0 ? await resolveAmbientKey(ctx, config) : undefined;
            const target = getStatusUsageTarget(config);
            if (!target) {
                setUsageStatus("opencode-go: no keys configured");
                return;
            }
            const currentTime = now();
            const keyChanged = target.keyIndex !== usageStatusKeyIndex || target.bearerToken !== usageStatusBearerToken;
            if (!force && !keyChanged && currentTime - usageStatusFetchedAt < USAGE_STATUS_REFRESH_MS)
                return;
            if (usageStatusInFlight)
                return;
            const request = (async () => {
                const usage = await requestUsage(target);
                const receivedAt = now();
                usageStatusKeyIndex = target.keyIndex;
                usageStatusBearerToken = target.bearerToken;
                usageStatusFetchedAt = receivedAt;
                if (usageStatusCtx !== ctx)
                    return;
                if (!refreshConfig() || !config.footerUsageEnabled || getStatusUsageTarget(config)?.bearerToken !== target.bearerToken)
                    return;
                if (target.keyIndex >= 0 && allowsQuotaRotation(config) && usage.ok && hasExhaustedWindow(usage) && getQuotaBlockedUntil(config, target.keyIndex, receivedAt) === undefined) {
                    mutateSharedConfig((freshConfig) => {
                        if (!matchesUsageTarget(freshConfig, target))
                            return;
                        if (getQuotaBlockedUntil(freshConfig, target.keyIndex, receivedAt) !== undefined)
                            return;
                        setQuotaBlock(freshConfig, target.keyIndex, getExhaustedUntil(usage.usage, receivedAt, getCooldownMs(freshConfig)), receivedAt);
                    });
                }
                setUsageStatus(usage.ok
                    ? formatFooterUsage(usage.usage.windows, { nowMs: receivedAt })
                    : formatFooterUsage([], { nowMs: receivedAt, error: usage.message }));
            })();
            usageStatusInFlight = request;
            try {
                await request;
            }
            finally {
                if (usageStatusInFlight === request)
                    usageStatusInFlight = undefined;
            }
        }
        function applySynchronizedActiveKey(ctx) {
            if (!refreshConfig())
                return undefined;
            const availableIndex = pickAvailableKeyIndex(config, now());
            if (availableIndex !== undefined && availableIndex !== config.activeKeyIndex) {
                const selectedIndex = mutateSharedConfig((freshConfig) => {
                    const freshAvailableIndex = pickAvailableKeyIndex(freshConfig, now());
                    if (freshAvailableIndex !== undefined)
                        freshConfig.activeKeyIndex = freshAvailableIndex;
                    return freshAvailableIndex;
                });
                if (selectedIndex === undefined)
                    return undefined;
            }
            return applyActiveKey(config, ctx.modelRegistry, now());
        }
        function invalidateAutomaticDecisions() {
            usageDecisionEpoch++;
        }
        function beginProviderRequest(ctx) {
            invalidateAutomaticDecisions();
            if (applySynchronizedActiveKey(ctx) === undefined) {
                requestRateLimitState = undefined;
                return;
            }
            const decision = captureUsageDecision(config, usageDecisionEpoch);
            requestRateLimitState = decision ? { decision, responseHandled: false } : undefined;
        }
        function getCurrentRequestRateLimitState() {
            if (!requestRateLimitState)
                return undefined;
            return isValidUsageDecisionTarget(requestRateLimitState.decision, config, usageDecisionEpoch)
                ? requestRateLimitState
                : undefined;
        }
        function markResponseRateLimitHandled(decision) {
            requestRateLimitState = {
                decision: { ...decision, epoch: usageDecisionEpoch },
                responseHandled: true,
            };
        }
        function currentRotationOperation(currentTime) {
            return captureRotationOperation(config, currentTime, config.activeKeyIndex, usageDecisionEpoch);
        }
        function isCompletionCurrent(outcome) {
            return (outcome.kind === "rotated" || outcome.kind === "none")
                && refreshConfig()
                && isRotationOperationCurrent(outcome.completion, config, usageDecisionEpoch);
        }
        async function rotateWithRecovery(operation, currentTime, mode) {
            const startIndex = operation.selection.keyIndex;
            if (!refreshConfig())
                return { kind: "unavailable" };
            if (!isRotationOperationCurrent(operation, config, usageDecisionEpoch))
                return { kind: "cancelled" };
            for (const candidateIndex of listRotationCandidates(config, startIndex, currentTime)) {
                if (!refreshConfig())
                    return { kind: "unavailable" };
                if (getQuotaBlockedUntil(config, candidateIndex, currentTime) !== undefined)
                    continue;
                const candidate = captureSelectionSnapshot(config, currentTime, candidateIndex);
                if (!candidate)
                    continue;
                if (config.verifyCandidates) {
                    const usage = await requestUsage(candidate);
                    if (usageDecisionEpoch !== operation.epoch)
                        return { kind: "cancelled" };
                    if (usage.ok && hasExhaustedWindow(usage)) {
                        const blockedUntil = getExhaustedUntil(usage.usage, currentTime, getCooldownMs(config));
                        const blocked = mutateSharedConfig((freshConfig) => {
                            if (!isRotationOperationCurrent(operation, freshConfig, usageDecisionEpoch))
                                return { outcome: "cancelled" };
                            if (!matchesSelectionSnapshot(freshConfig, candidate, currentTime))
                                return { outcome: "cancelled" };
                            setQuotaBlock(freshConfig, candidate.keyIndex, blockedUntil, currentTime);
                            return { outcome: "done", value: true };
                        });
                        if (blocked === undefined)
                            return { kind: "unavailable" };
                        if (blocked.outcome === "cancelled")
                            return { kind: "cancelled" };
                        continue;
                    }
                }
                const committed = mutateSharedConfig((freshConfig) => {
                    if (!isRotationOperationCurrent(operation, freshConfig, usageDecisionEpoch))
                        return { outcome: "cancelled" };
                    if (!matchesSelectionSnapshot(freshConfig, candidate, currentTime))
                        return { outcome: "cancelled" };
                    applyRotationMode(mode, freshConfig, startIndex, currentTime);
                    delete freshConfig.cooldowns[candidate.keyIndex];
                    freshConfig.activeKeyIndex = candidate.keyIndex;
                    return { outcome: "done", value: candidate.keyIndex };
                });
                if (committed === undefined)
                    return { kind: "unavailable" };
                if (committed.outcome === "cancelled")
                    return { kind: "cancelled" };
                const completion = currentRotationOperation(currentTime);
                return completion ? { kind: "rotated", keyIndex: committed.value, completion } : { kind: "cancelled" };
            }
            const closed = mutateSharedConfig((freshConfig) => {
                if (!isRotationOperationCurrent(operation, freshConfig, usageDecisionEpoch))
                    return { outcome: "cancelled" };
                applyRotationMode(mode, freshConfig, startIndex, currentTime);
                return { outcome: "done", value: undefined };
            });
            if (closed === undefined)
                return { kind: "unavailable" };
            if (closed.outcome === "cancelled")
                return { kind: "cancelled" };
            const completion = currentRotationOperation(currentTime);
            return completion ? { kind: "none", completion } : { kind: "cancelled" };
        }
        function reportQuotaExhausted(ctx, exhaustedName, currentTime) {
            if (configError) {
                ctx.ui.notify(`OpenCode: ${configError}. Automatic rotation was skipped.`, "error");
                return;
            }
            invalidateAutomaticDecisions();
            const earliestReset = getEarliestQuotaReset(config, currentTime);
            const reset = earliestReset === undefined
                ? "an unknown reset time"
                : formatResetIn(Math.ceil((earliestReset - currentTime) / 1000));
            ctx.ui.notify(`OpenCode: ${exhaustedName} reached its plan quota; all configured keys are quota-blocked. Earliest reset in ${reset}.`, "warning");
        }
        function stopWatchdog() {
            const timeoutInfo = watchdog?.consumeTimeoutInfo();
            watchdog?.stop();
            watchdog = undefined;
            return timeoutInfo;
        }
        function resetWatchdogAbortState() {
            watchdogAbortPending = false;
            watchdogAbortMessage = undefined;
            watchdogTimeoutInfo = undefined;
        }
        function clearWatchdogTimeoutGuard() {
            watchdogRequestTimedOut = false;
        }
        function recordWatchdogEvent(event) {
            watchdogEvents.push(event);
            while (watchdogEvents.length > 10)
                watchdogEvents.shift();
        }
        function rotateForWatchdog(ctx, timeoutInfo, rateLimitAlreadyRotated) {
            if (!refreshConfig())
                return { rotated: false };
            const currentTime = now();
            if (config.keys.length <= 1 || !allowsWatchdogRotation(config)) {
                return { keyName: applyActiveKey(config, ctx.modelRegistry, currentTime) ?? ambientKey?.name, rotated: false };
            }
            if (shouldRotateAfterWatchdogTimeout(timeoutInfo, rateLimitAlreadyRotated)) {
                const previousIndex = config.activeKeyIndex;
                const nextIndex = mutateSharedConfig((freshConfig) => rotateToNextKey(freshConfig, { now: currentTime }));
                if (nextIndex === undefined)
                    return { keyName: applyActiveKey(config, ctx.modelRegistry, currentTime), rotated: false };
                const rotated = nextIndex !== previousIndex;
                if (rotated)
                    invalidateAutomaticDecisions();
                return { keyName: applyActiveKey(config, ctx.modelRegistry, currentTime), rotated };
            }
            return { keyName: applyActiveKey(config, ctx.modelRegistry, currentTime), rotated: false };
        }
        function startWatchdog(ctx) {
            if (!refreshConfig())
                return;
            applyActiveKey(config, ctx.modelRegistry, now());
            stopWatchdog();
            resetWatchdogAbortState();
            clearWatchdogTimeoutGuard();
            if (!config.watchdogEnabled)
                return;
            const idleMs = getWatchdogIdleMs(config);
            watchdog = new ProviderIdleWatchdog({
                idleMs,
                onTimeout: () => {
                    const rateLimitAlreadyHandled = getCurrentRequestRateLimitState()?.responseHandled ?? false;
                    invalidateAutomaticDecisions();
                    watchdogRequestTimedOut = true;
                    const timeoutInfo = watchdog?.currentTimeoutInfo() ?? {
                        phase: "waiting-for-response",
                        idleMs,
                        elapsedMs: idleMs,
                        idleForMs: idleMs,
                    };
                    const previousKey = config.keys[config.activeKeyIndex]?.name;
                    const rotation = rotateForWatchdog(ctx, timeoutInfo, rateLimitAlreadyHandled);
                    watchdogTimeoutInfo = timeoutInfo;
                    recordWatchdogEvent({
                        time: now(),
                        keyName: previousKey,
                        rotatedTo: rotation.rotated ? rotation.keyName : undefined,
                        activeKey: rotation.keyName,
                        ...timeoutInfo,
                    });
                    const currentTime = now();
                    const willRetry = rotation.keyName !== undefined && hasUsableKey(config, currentTime) && retryEnabled(ctx);
                    watchdogRetryPending = willRetry;
                    watchdogAbortPending = true;
                    watchdogAbortMessage = willRetry
                        ? `OpenCode Go timeout: ${formatTimeoutInfo(timeoutInfo)}; ${rotation.rotated ? "rotated to" : "using"} ${rotation.keyName}; retrying.`
                        : rotation.keyName
                            ? `OpenCode Go timeout: ${formatTimeoutInfo(timeoutInfo)}; using ${rotation.keyName}.`
                            : `OpenCode Go timeout: ${formatTimeoutInfo(timeoutInfo)}; no other key available.`;
                    ctx.ui.notify(watchdogAbortMessage, willRetry ? "info" : "warning");
                    ctx.abort();
                },
                timers: options.timers,
                clock: options.clock,
            });
            watchdog.start();
        }
        async function importAuthKey(authKey) {
            const imported = mutateSharedConfig((freshConfig) => {
                if (freshConfig.keys.some((entry) => entry.key === authKey))
                    return false;
                freshConfig.keys.push({ name: "auth", key: authKey });
                return true;
            });
            return imported === true;
        }
        async function promptAuthImport(ctx) {
            if (!ctx.hasUI || config.keys.length > 0 || config.authImportDeclined)
                return false;
            ambientKey = await resolveAmbientKey(ctx, config);
            if (ambientKey?.name === AMBIENT_ENV_KEY_NAME)
                return false;
            const authKey = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
            if (!authKey)
                return false;
            const confirmed = await ctx.ui.confirm("OpenCode Go key found", "An OpenCode Go API key exists in auth.json. Import it into the rotation config?");
            if (confirmed === true) {
                const imported = await importAuthKey(authKey);
                if (imported)
                    ambientKey = undefined;
                return imported;
            }
            const persisted = mutateSharedConfig((freshConfig) => {
                freshConfig.authImportDeclined = true;
                return true;
            });
            if (persisted === true)
                ctx.ui.notify("OpenCode: auth.json import declined; /opencode will not ask again.", "info");
            else if (configError)
                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
            return false;
        }
        pi.on("session_start", async (event, ctx) => {
            lastAppliedRuntimeKeys.delete(ctx.modelRegistry);
            invalidateAutomaticDecisions();
            requestRateLimitState = undefined;
            clearWatchdogTimeoutGuard();
            watchdogRetryPending = false;
            setUsageStatus(undefined);
            stopUsageStatusTimer();
            usageStatusCtx = ctx;
            if (!ensureConfig(ctx))
                return;
            ambientKey = config.keys.length === 0 ? await resolveAmbientKey(ctx, config) : undefined;
            if (event.reason === "reload") {
                applySynchronizedActiveKey(ctx);
                syncUsageStatus(ctx, true);
                return;
            }
            if (config.keys.length === 0) {
                if (ambientKey) {
                    const message = ambientKey.name === AMBIENT_ENV_KEY_NAME
                        ? `OpenCode: Using ${AMBIENT_ENV_KEY_NAME} key from ${OPENCODE_KEY_ENV}. Run /opencode add to store a managed copy.`
                        : "OpenCode: Using auth key from auth.json. Run /opencode to import it into rotation.";
                    ctx.ui.notify(message, "info");
                    syncUsageStatus(ctx, true);
                    return;
                }
                ctx.ui.notify("OpenCode: No keys configured. Run /opencode to add or import keys.", "warning");
                setUsageStatus(undefined);
                return;
            }
            applySynchronizedActiveKey(ctx);
            syncUsageStatus(ctx, true);
        });
        pi.on("model_select", (_event, ctx) => {
            syncUsageStatus(ctx, true);
        });
        pi.on("before_provider_request", (event, ctx) => {
            syncUsageStatus(ctx);
            if (!shouldWatchProvider(ctx.model?.provider)) {
                invalidateAutomaticDecisions();
                requestRateLimitState = undefined;
                stopWatchdog();
                resetWatchdogAbortState();
                clearWatchdogTimeoutGuard();
                return;
            }
            beginProviderRequest(ctx);
            startWatchdog(ctx);
            return sanitizeReasoningPayload(event.payload);
        });
        pi.on("message_update", (event) => {
            const message = event.message;
            if (message.role !== "assistant" || !shouldWatchProvider(message.provider))
                return;
            watchdog?.streamActivity();
        });
        pi.on("message_end", async (event, ctx) => {
            const message = event.message;
            if (message.role !== "assistant" || message.provider !== PROVIDER)
                return;
            const timeoutInfo = stopWatchdog() ?? watchdogTimeoutInfo;
            if (timeoutInfo || watchdogAbortPending) {
                const errorMessage = watchdogAbortMessage ?? `OpenCode Go timeout: ${timeoutInfo ? formatTimeoutInfo(timeoutInfo) : "no provider activity"}; retrying.`;
                resetWatchdogAbortState();
                return {
                    message: {
                        ...message,
                        stopReason: "error",
                        errorMessage,
                    },
                };
            }
            if (message.stopReason !== "error") {
                invalidateAutomaticDecisions();
                return;
            }
            const rateLimitKind = classifyRateLimitError(message.errorMessage ?? "");
            if (!rateLimitKind) {
                invalidateAutomaticDecisions();
                return;
            }
            if (!refreshConfig())
                return;
            const requestState = getCurrentRequestRateLimitState();
            if (!requestState)
                return;
            if (rateLimitKind === "fixed-window-quota") {
                const currentTime = now();
                const authoritativeReset = parseFixedWindowQuotaReset(message.errorMessage ?? "", currentTime);
                const blockedUntil = authoritativeReset ?? currentTime + getCooldownMs(config);
                const exhaustedName = config.keys[requestState.decision.target.keyIndex]?.name
                    || `key-${requestState.decision.target.keyIndex + 1}`;
                const persistQuotaBlock = () => mutateSharedConfig((freshConfig) => {
                    if (!matchesUsageTarget(freshConfig, requestState.decision.target))
                        return false;
                    if (authoritativeReset === undefined) {
                        setQuotaBlock(freshConfig, requestState.decision.target.keyIndex, blockedUntil, currentTime);
                    }
                    else {
                        freshConfig.quotaBlockedUntil[requestState.decision.target.keyIndex] = authoritativeReset;
                    }
                    return true;
                });
                if (requestState.responseHandled) {
                    const persisted = persistQuotaBlock();
                    if (persisted !== true && configError)
                        ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                    invalidateAutomaticDecisions();
                    return;
                }
                if (!allowsQuotaRotation(config) || (authoritativeReset === undefined && !allowsTransientRotation(config))) {
                    const persisted = persistQuotaBlock();
                    if (persisted !== true && configError)
                        ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                    invalidateAutomaticDecisions();
                    const reason = allowsQuotaRotation(config)
                        ? "no reset time was reported"
                        : `rotationPolicy is ${config.rotationPolicy}`;
                    ctx.ui.notify(`OpenCode: ${exhaustedName} reached its plan quota; not rotating automatically (${reason}).`, "warning");
                    return;
                }
                const operation = currentRotationOperation(currentTime);
                if (!operation || operation.selection.keyIndex !== requestState.decision.target.keyIndex)
                    return;
                const outcome = await rotateWithRecovery(operation, currentTime, {
                    kind: "quota",
                    blockedUntil,
                    authoritative: authoritativeReset !== undefined,
                });
                if (outcome.kind === "cancelled")
                    return;
                if (outcome.kind === "unavailable") {
                    if (usageDecisionEpoch !== operation.epoch)
                        return;
                    reportQuotaExhausted(ctx, exhaustedName, currentTime);
                    return;
                }
                if (!isCompletionCurrent(outcome))
                    return;
                if (outcome.kind === "none") {
                    reportQuotaExhausted(ctx, exhaustedName, currentTime);
                    return;
                }
                invalidateAutomaticDecisions();
                const keyName = applyActiveKey(config, ctx.modelRegistry, currentTime) ?? `key-${outcome.keyIndex + 1}`;
                ctx.ui.notify(`OpenCode: ${exhaustedName} reached its plan quota → rotated to ${keyName}`, "info");
                return;
            }
            if (requestState.responseHandled) {
                invalidateAutomaticDecisions();
                return;
            }
            if (!allowsTransientRotation(config)) {
                invalidateAutomaticDecisions();
                const limitedName = config.keys[requestState.decision.target.keyIndex]?.name || `key-${requestState.decision.target.keyIndex + 1}`;
                ctx.ui.notify(`OpenCode: ${limitedName} hit a rate limit; not rotating (rotationPolicy=${config.rotationPolicy}).`, "warning");
                return;
            }
            if (config.keys.length <= 1) {
                invalidateAutomaticDecisions();
                ctx.ui.notify("OpenCode: Rate limited — no other keys to rotate to.", "warning");
                return;
            }
            const currentTime = now();
            const operation = currentRotationOperation(currentTime);
            if (!operation || operation.selection.keyIndex !== requestState.decision.target.keyIndex)
                return;
            const outcome = await rotateWithRecovery(operation, currentTime, { kind: "cooldown" });
            if (outcome.kind === "cancelled")
                return;
            if (outcome.kind === "unavailable") {
                if (usageDecisionEpoch !== operation.epoch)
                    return;
                ctx.ui.notify(`OpenCode: ${configError}. Automatic rotation was skipped.`, "error");
                return;
            }
            if (!isCompletionCurrent(outcome))
                return;
            if (outcome.kind === "none") {
                invalidateAutomaticDecisions();
                ctx.ui.notify("OpenCode: Rate limited; all other keys are quota-blocked.", "warning");
                return;
            }
            invalidateAutomaticDecisions();
            const keyName = applyActiveKey(config, ctx.modelRegistry, currentTime);
            ctx.ui.notify(`OpenCode: Rate-limited → rotated to ${keyName ?? `key-${outcome.keyIndex + 1}`}`, "info");
        });
        pi.on("after_provider_response", async (event, ctx) => {
            if (ctx.model?.provider !== PROVIDER)
                return;
            watchdog?.response(event.status);
            if (event.status !== 429 && event.status !== 401)
                return;
            if (watchdogRequestTimedOut)
                return;
            if (!refreshConfig())
                return;
            const requestState = getCurrentRequestRateLimitState();
            if (!requestState)
                return;
            const decision = requestState.decision;
            const operation = currentRotationOperation(now());
            if (!operation || operation.selection.keyIndex !== decision.target.keyIndex)
                return;
            const markHandledIfOwned = () => {
                if (requestRateLimitState === requestState)
                    markResponseRateLimitHandled(decision);
            };
            if (event.status === 401)
                requestRateLimitState = undefined;
            const usage = await requestUsage(decision.target);
            if (!refreshConfig())
                return;
            if (!isRotationOperationCurrent(operation, config, usageDecisionEpoch))
                return;
            const currentTime = now();
            const exhaustedName = config.keys[decision.target.keyIndex]?.name || `key-${decision.target.keyIndex + 1}`;
            if (usage.ok && hasExhaustedWindow(usage)) {
                if (!allowsQuotaRotation(config)) {
                    invalidateAutomaticDecisions();
                    if (event.status === 429)
                        markHandledIfOwned();
                    ctx.ui.notify(`OpenCode: ${exhaustedName} reached its plan quota; not rotating (rotationPolicy=${config.rotationPolicy}).`, "warning");
                    ctx.ui.notify(formatUsageStatus(usage), "warning");
                    return;
                }
                const outcome = await rotateWithRecovery(operation, currentTime, {
                    kind: "quota",
                    blockedUntil: getExhaustedUntil(usage.usage, currentTime, getCooldownMs(config)),
                    authoritative: false,
                });
                if (outcome.kind === "cancelled")
                    return;
                if (outcome.kind === "unavailable") {
                    if (usageDecisionEpoch !== operation.epoch)
                        return;
                    reportQuotaExhausted(ctx, exhaustedName, currentTime);
                }
                else if (!isCompletionCurrent(outcome)) {
                    return;
                }
                else if (outcome.kind === "rotated") {
                    invalidateAutomaticDecisions();
                    const keyName = applyActiveKey(config, ctx.modelRegistry, currentTime) ?? `key-${outcome.keyIndex + 1}`;
                    ctx.ui.notify(`OpenCode: ${exhaustedName} reached its plan quota → rotated to ${keyName}`, "info");
                }
                else {
                    reportQuotaExhausted(ctx, exhaustedName, currentTime);
                }
                if (event.status === 429)
                    markHandledIfOwned();
                ctx.ui.notify(formatUsageStatus(usage), "warning");
                return;
            }
            if (event.status === 401) {
                if (!allowsTransientRotation(config)) {
                    invalidateAutomaticDecisions();
                    ctx.ui.notify(`OpenCode: ${exhaustedName} was rejected with HTTP 401; not rotating (rotationPolicy=${config.rotationPolicy}).`, "warning");
                }
                return;
            }
            if (!allowsTransientRotation(config))
                return;
            if (config.keys.length <= 1) {
                markHandledIfOwned();
                return;
            }
            const outcome = await rotateWithRecovery(operation, currentTime, { kind: "cooldown" });
            if (outcome.kind === "cancelled")
                return;
            if (outcome.kind === "unavailable") {
                if (usageDecisionEpoch !== operation.epoch)
                    return;
                if (configError)
                    ctx.ui.notify(`OpenCode: ${configError}. Automatic rotation was skipped.`, "error");
                else {
                    invalidateAutomaticDecisions();
                    markHandledIfOwned();
                    ctx.ui.notify("OpenCode: HTTP 429; all other keys are quota-blocked.", "warning");
                }
                return;
            }
            if (!isCompletionCurrent(outcome))
                return;
            if (outcome.kind === "none") {
                if (configError)
                    ctx.ui.notify(`OpenCode: ${configError}. Automatic rotation was skipped.`, "error");
                else {
                    invalidateAutomaticDecisions();
                    markHandledIfOwned();
                    ctx.ui.notify("OpenCode: HTTP 429; all other keys are quota-blocked.", "warning");
                }
                return;
            }
            invalidateAutomaticDecisions();
            markHandledIfOwned();
            const keyName = applyActiveKey(config, ctx.modelRegistry, currentTime);
            ctx.ui.notify(`OpenCode: Proactive rate-limit detection (HTTP 429) → rotated to ${keyName ?? `key-${outcome.keyIndex + 1}`}`, "info");
        });
        pi.registerCommand("opencode", {
            description: "Manage OpenCode API key rotation",
            handler: async (args, ctx) => {
                if (!ensureConfig(ctx))
                    return;
                ambientKey = config.keys.length === 0 ? await resolveAmbientKey(ctx, config) : undefined;
                const parts = args.trim().split(/\s+/);
                const subcommand = parts[0] || "";
                const indexArg = parseInt(parts[1] ?? "", 10);
                switch (subcommand) {
                    case "":
                    case "config":
                    case "ui": {
                        if (await promptAuthImport(ctx)) {
                            const importedName = applySynchronizedActiveKey(ctx);
                            if (importedName)
                                ctx.ui.notify(`OpenCode: Imported key from auth.json → ${importedName}`, "info");
                        }
                        if (ctx.mode !== "tui") {
                            ctx.ui.notify(formatStatus(config, now(), ambientKey?.name), "info");
                            break;
                        }
                        await prefetchMenuUsage();
                        const result = await openOpencodeConfig(ctx, { usage: usageTextForKeyIndex });
                        if (!ensureConfig(ctx))
                            return;
                        if (result.usageKeyIndex !== undefined) {
                            const target = getUsageTargetForKeyIndex(config, result.usageKeyIndex);
                            const usage = await requestUsage(target);
                            ctx.ui.notify(formatUsageStatus(usage), usage.ok ? "info" : "warning");
                        }
                        applySynchronizedActiveKey(ctx);
                        syncUsageStatus(ctx, true);
                        break;
                    }
                    case "status":
                    case "list":
                    case "ls": {
                        const status = formatStatus(config, now(), ambientKey?.name);
                        ctx.ui.notify(status, "info");
                        break;
                    }
                    case "events":
                    case "timeouts": {
                        ctx.ui.notify(formatWatchdogEvents(watchdogEvents, now()), "info");
                        break;
                    }
                    case "usage":
                    case "quota": {
                        applySynchronizedActiveKey(ctx);
                        ambientKey = config.keys.length === 0 ? await resolveAmbientKey(ctx, config) : undefined;
                        const usage = await requestUsage(getStatusUsageTarget(config));
                        ctx.ui.notify(formatUsageStatus(usage), usage.ok ? "info" : "warning");
                        break;
                    }
                    case "use": {
                        const targetIndex = indexArg - 1;
                        invalidateAutomaticDecisions();
                        const result = mutateSharedConfig((freshConfig) => {
                            if (isNaN(targetIndex) || targetIndex < 0 || targetIndex >= freshConfig.keys.length) {
                                return { error: `Invalid index. Use 1-${freshConfig.keys.length}.` };
                            }
                            freshConfig.activeKeyIndex = targetIndex;
                            delete freshConfig.cooldowns[targetIndex];
                            delete freshConfig.quotaBlockedUntil[targetIndex];
                            return { index: targetIndex };
                        });
                        if (!result) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        if ("error" in result && typeof result.error === "string") {
                            ctx.ui.notify(result.error, "warning");
                            return;
                        }
                        const keyName = applyActiveKey(config, ctx.modelRegistry, now());
                        ctx.ui.notify(`Switched to ${keyName}`, "info");
                        syncUsageStatus(ctx, true);
                        break;
                    }
                    case "next": {
                        invalidateAutomaticDecisions();
                        const result = mutateSharedConfig((freshConfig) => {
                            if (freshConfig.keys.length === 0)
                                return { error: "No keys configured. Use /opencode add <name> <key>." };
                            freshConfig.activeKeyIndex = (freshConfig.activeKeyIndex + 1) % freshConfig.keys.length;
                            delete freshConfig.cooldowns[freshConfig.activeKeyIndex];
                            delete freshConfig.quotaBlockedUntil[freshConfig.activeKeyIndex];
                            return { index: freshConfig.activeKeyIndex };
                        });
                        if (!result) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        if ("error" in result && typeof result.error === "string") {
                            ctx.ui.notify(result.error, "warning");
                            return;
                        }
                        const keyName = applyActiveKey(config, ctx.modelRegistry, now());
                        ctx.ui.notify(`Switched to ${keyName}`, "info");
                        syncUsageStatus(ctx, true);
                        break;
                    }
                    case "add": {
                        const name = parts[1];
                        const key = parts[2];
                        if (!name || !key) {
                            ctx.ui.notify("Usage: /opencode add <name> <key>", "warning");
                            return;
                        }
                        invalidateAutomaticDecisions();
                        const count = mutateSharedConfig((freshConfig) => {
                            freshConfig.keys.push({ name, key });
                            if (freshConfig.keys.length === 1)
                                freshConfig.activeKeyIndex = 0;
                            return freshConfig.keys.length;
                        });
                        if (count === undefined) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        if (count === 1)
                            applyActiveKey(config, ctx.modelRegistry, now());
                        ctx.ui.notify(`Added "${name}" (${count} keys)`, "info");
                        syncUsageStatus(ctx, true);
                        break;
                    }
                    case "import": {
                        const authKey = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
                        if (!authKey) {
                            ctx.ui.notify("OpenCode: no auth.json key found for opencode-go.", "warning");
                            return;
                        }
                        invalidateAutomaticDecisions();
                        const imported = await importAuthKey(authKey);
                        if (!imported) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            else
                                ctx.ui.notify("OpenCode: that auth.json key is already configured.", "info");
                            return;
                        }
                        ambientKey = undefined;
                        const importedName = applyActiveKey(config, ctx.modelRegistry, now()) ?? "auth";
                        ctx.ui.notify(`OpenCode: Imported key from auth.json → ${importedName}`, "info");
                        syncUsageStatus(ctx, true);
                        break;
                    }
                    case "remove":
                    case "rm": {
                        const removeIndex = indexArg - 1;
                        invalidateAutomaticDecisions();
                        const result = mutateSharedConfig((freshConfig) => {
                            if (isNaN(removeIndex) || removeIndex < 0 || removeIndex >= freshConfig.keys.length) {
                                return { error: `Invalid index. Use 1-${freshConfig.keys.length}.` };
                            }
                            const removed = freshConfig.keys[removeIndex];
                            removeKey(freshConfig, removeIndex);
                            return { removedName: removed.name, count: freshConfig.keys.length };
                        });
                        if (!result) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        if ("error" in result && typeof result.error === "string") {
                            ctx.ui.notify(result.error, "warning");
                            return;
                        }
                        if (config.keys.length > 0)
                            applyActiveKey(config, ctx.modelRegistry, now());
                        else {
                            lastAppliedRuntimeKeys.delete(ctx.modelRegistry);
                            ignoreAsyncRefresh(getRuntimeKeyStore(ctx.modelRegistry).removeRuntimeApiKey(PROVIDER));
                        }
                        ctx.ui.notify(`Removed "${result.removedName}" (${result.count} left)`, "info");
                        syncUsageStatus(ctx, true);
                        break;
                    }
                    case "reset": {
                        invalidateAutomaticDecisions();
                        const result = mutateSharedConfig((freshConfig) => {
                            freshConfig.cooldowns = {};
                            freshConfig.quotaBlockedUntil = {};
                            return true;
                        });
                        if (result !== true) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        ctx.ui.notify("All cooldowns and quota blocks cleared", "info");
                        syncUsageStatus(ctx, true);
                        break;
                    }
                    case "cooldown": {
                        const minutes = parseInt(parts[1], 10);
                        if (isNaN(minutes) || minutes < 1) {
                            ctx.ui.notify(`Cooldown: ${config.cooldownMinutes || DEFAULT_COOLDOWN_MINUTES} min`, "info");
                            return;
                        }
                        const result = mutateSharedConfig((freshConfig) => {
                            freshConfig.cooldownMinutes = minutes;
                            return true;
                        });
                        if (result !== true) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        ctx.ui.notify(`Cooldown set to ${minutes} min`, "info");
                        break;
                    }
                    case "watchdog": {
                        const value = parts[1];
                        if (!value || value === "status") {
                            const events = formatWatchdogEvents(watchdogEvents, now());
                            ctx.ui.notify(`Watchdog: ${config.watchdogEnabled ? "on" : "off"} (${Math.ceil(getWatchdogIdleMs(config) / 1000)}s idle)\n${events}`, "info");
                            return;
                        }
                        if (value === "on" || value === "off") {
                            const enabled = value === "on";
                            const result = mutateSharedConfig((freshConfig) => {
                                freshConfig.watchdogEnabled = enabled;
                                return true;
                            });
                            if (result !== true) {
                                if (configError)
                                    ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                                return;
                            }
                            if (!enabled) {
                                stopWatchdog();
                                resetWatchdogAbortState();
                            }
                            ctx.ui.notify(enabled ? `Watchdog enabled (${Math.ceil(getWatchdogIdleMs(config) / 1000)}s idle)` : "Watchdog disabled", "info");
                            return;
                        }
                        const seconds = parseInt(value, 10);
                        if (isNaN(seconds) || seconds < 1) {
                            ctx.ui.notify("Usage: /opencode watchdog [status|on|off|<seconds>]", "warning");
                            return;
                        }
                        const result = mutateSharedConfig((freshConfig) => {
                            freshConfig.watchdogEnabled = true;
                            freshConfig.watchdogIdleMs = seconds * 1000;
                            return true;
                        });
                        if (result !== true) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        ctx.ui.notify(`Watchdog enabled (${seconds}s idle)`, "info");
                        break;
                    }
                    case "policy": {
                        const value = parts[1];
                        if (value === undefined) {
                            ctx.ui.notify(`Rotation policy: ${config.rotationPolicy} (candidate verification ${config.verifyCandidates ? "on" : "off"})`, "info");
                            return;
                        }
                        const policy = value === "quota" ? "quota-only" : value;
                        if (policy !== "off" && policy !== "quota-only" && policy !== "full") {
                            ctx.ui.notify("Usage: /opencode policy [off|quota-only|full]", "warning");
                            return;
                        }
                        const result = mutateSharedConfig((freshConfig) => {
                            freshConfig.rotationPolicy = policy;
                            return true;
                        });
                        if (result !== true) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        invalidateAutomaticDecisions();
                        ctx.ui.notify(`Rotation policy set to ${policy}`, "info");
                        break;
                    }
                    case "verify": {
                        const value = parts[1];
                        if (value !== "on" && value !== "off") {
                            ctx.ui.notify(`Usage: /opencode verify <on|off> (currently ${config.verifyCandidates ? "on" : "off"})`, "info");
                            return;
                        }
                        const enabled = value === "on";
                        const result = mutateSharedConfig((freshConfig) => {
                            freshConfig.verifyCandidates = enabled;
                            return true;
                        });
                        if (result !== true) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        ctx.ui.notify(`Candidate verification ${enabled ? "enabled" : "disabled"}`, "info");
                        break;
                    }
                    case "footer": {
                        const value = parts[1];
                        if (value === undefined) {
                            ctx.ui.notify(`Footer usage: ${config.footerUsageEnabled ? "on" : "off"}`, "info");
                            return;
                        }
                        if (value !== "on" && value !== "off") {
                            ctx.ui.notify(`Usage: /opencode footer <on|off> (currently ${config.footerUsageEnabled ? "on" : "off"})`, "info");
                            return;
                        }
                        const enabled = value === "on";
                        const result = mutateSharedConfig((freshConfig) => {
                            freshConfig.footerUsageEnabled = enabled;
                            return true;
                        });
                        if (result !== true) {
                            if (configError)
                                ctx.ui.notify(`OpenCode: ${configError}.`, "error");
                            return;
                        }
                        ctx.ui.notify(enabled ? "Footer usage enabled" : "Footer usage disabled", "info");
                        syncUsageStatus(ctx, true);
                        break;
                    }
                    default:
                        ctx.ui.notify("Usage: /opencode [config|status|usage|quota|events|use <n>|next|add <name> <key>|import|rm <n>|reset|cooldown <min>|policy [off|quota-only|full]|verify <on|off>|footer [on|off]|watchdog [status|on|off|<seconds>]]", "info");
                }
            },
        });
        function cleanupLifecycleState() {
            invalidateAutomaticDecisions();
            requestRateLimitState = undefined;
            stopWatchdog();
            resetWatchdogAbortState();
            clearWatchdogTimeoutGuard();
        }
        pi.on("agent_end", (_event, ctx) => {
            cleanupLifecycleState();
            scheduleUsageStatusRefresh(ctx);
        });
        pi.on("agent_settled", (event, ctx) => {
            if (!watchdogRetryPending)
                return;
            watchdogRetryPending = false;
            if (!event.aborted || ctx.model?.provider !== PROVIDER || !ctx.isIdle())
                return;
            if (!refreshConfig())
                return;
            if (!hasUsableKey(config, now()))
                return;
            pi.sendMessage({
                customType: WATCHDOG_RETRY_MESSAGE_TYPE,
                content: [{ type: "text", text: WATCHDOG_RETRY_PROMPT }],
                display: false,
            }, { triggerTurn: true });
        });
        pi.on("session_shutdown", () => {
            stopUsageStatusTimer();
            setUsageStatus(undefined);
            usageStatusCtx = undefined;
            ambientKey = undefined;
            watchdogRetryPending = false;
            cleanupLifecycleState();
        });
    };
}
const extension = createOpencodeGoRotationExtension();
export default extension;
