import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { Response, SidecarApp } from 'sidecar_sdk';

const HERE = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();

const readLocal = (name) => readFileSync(join(HERE, name), 'utf8');

// Subscription Quota Cache (5h and weekly limits)
let cachedSubscription = null;
let lastSubscriptionFetchTime = 0;
let isFetchingSubscription = false;
const SUBSCRIPTION_CACHE_TTL = 120_000; // 2 minutes

function resolveAgyCommand() {
  const home = homedir();
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : null,
        join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
        join(home, '.gemini', 'antigravity', 'bin', 'agy.exe'),
      ]
    : [
        join(home, '.local', 'bin', 'agy'),
        join(home, 'bin', 'agy'),
        '/opt/homebrew/bin/agy',
        '/usr/local/bin/agy',
        '/usr/bin/agy',
        join(home, '.gemini', 'antigravity', 'bin', 'agy'),
      ];

  for (const c of candidates) {
    if (c && existsSync(c)) {
      return c;
    }
  }
  return isWin ? 'agy.exe' : 'agy';
}

function getAugmentedEnv(agyCmd) {
  const home = homedir();
  const isWin = process.platform === 'win32';

  // On Windows, agy.exe initializes configured MCP servers (e.g. npx) even for
  // `usage`, spawning console child processes without CREATE_NO_WINDOW which
  // flash a terminal window. Clearing PATH when agyCmd is already an absolute
  // path prevents agy.exe from spawning those MCP subprocesses.
  if (isWin && agyCmd && isAbsolute(agyCmd)) {
    return { ...process.env, PATH: '' };
  }

  const sep = isWin ? ';' : ':';
  const extraPaths = isWin
    ? [
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'agy', 'bin') : null,
        join(home, 'AppData', 'Local', 'agy', 'bin'),
      ]
    : [
        join(home, '.local', 'bin'),
        join(home, 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
      ];

  const validExtras = extraPaths.filter(p => p && existsSync(p));
  const currentPath = process.env.PATH || '';
  const newPath = validExtras.length > 0 ? `${validExtras.join(sep)}${sep}${currentPath}` : currentPath;

  return { ...process.env, PATH: newPath };
}

function fetchSubscriptionUsage() {
  if (isFetchingSubscription) return;
  isFetchingSubscription = true;

  const agyCmd = resolveAgyCommand();
  const args = ['usage', '--json'];

  execFile(agyCmd, args, { env: getAugmentedEnv(agyCmd), timeout: 25000, windowsHide: true }, (error, stdout) => {
    isFetchingSubscription = false;
    if (error) {
      console.warn('Failed to fetch subscription quota via agy:', error.message);
      cachedSubscription = {
        error: 'Subscription quota unavailable (requires agy CLI)',
        updatedAt: new Date().toISOString(),
      };
      return;
    }
    try {
      const parsed = JSON.parse(stdout);
      const groups = parsed?.command?.data?.groups;
      if (Array.isArray(groups)) {
        cachedSubscription = {
          updatedAt: new Date().toISOString(),
          groups: groups.map(g => ({
            name: g.name,
            description: g.description,
            buckets: (g.buckets || []).map(b => ({
              id: b.id,
              name: b.name,
              window: b.window,
              remainingFraction: b.remaining_fraction,
              remainingPercentage: Number(((b.remaining_fraction ?? 0) * 100).toFixed(1)),
              usedPercentage: Number((Math.max(0, 1 - (b.remaining_fraction ?? 0)) * 100).toFixed(1)),
              description: b.description,
              resetTime: b.reset_time,
            })),
          })),
        };
        lastSubscriptionFetchTime = Date.now();
      }
    } catch (e) {
      console.warn('Failed to parse agy usage json:', e.message);
      cachedSubscription = {
        error: 'Unable to parse quota metrics',
        updatedAt: new Date().toISOString(),
      };
    }
  });
}

// Initial fetch on process start
fetchSubscriptionUsage();

// Static routes
app.page('/', () => readLocal('index.html'));
app.page('/app.js', () => readLocal('app.js'));
app.api('/styles.css', () => new Response(readLocal('styles.css'), { contentType: 'text/css' }), 'GET');

// API routes
app.api('/api/context', (data) => {
  const conversationId = data?.conversationId;
  const targetConversationId = data?.targetConversationId;
  const metrics = getContextMetrics(conversationId, targetConversationId);
  metrics.subscription = cachedSubscription;

  if (Date.now() - lastSubscriptionFetchTime > SUBSCRIPTION_CACHE_TTL && !isFetchingSubscription) {
    fetchSubscriptionUsage();
  }
  return metrics;
}, 'GET');

app.api('/api/subscription/refresh', () => {
  fetchSubscriptionUsage();
  return { status: 'refreshing', subscription: cachedSubscription };
}, 'GET');

function formatTokens(num) {
  if (num === 0) return '0';
  if (num >= 1_000_000) {
    const m = (num / 1_000_000).toFixed(1);
    return `${m.endsWith('.0') ? m.slice(0, -2) : m}M`;
  }
  if (num >= 1_000) {
    const k = (num / 1_000).toFixed(1);
    return `${k.endsWith('.0') ? k.slice(0, -2) : k}k`;
  }
  return String(num);
}

const DUMB_ZONE_TOKENS = 150_000;
const ACTIVE_WINDOW_MS = 15_000;
const MAX_CACHE_ENTRIES = 200;
const MAX_SUBAGENT_DEPTH = 3;
const DEFAULT_MODEL_NAME = 'Gemini 3.8 Flash (Medium)';
const DEFAULT_CAPACITY = 1_048_576;

// In-memory transcript cache keyed by conversationId: { path, mtimeMs, size, parsed }
const transcriptCache = new Map();

function resolveTranscriptPath(conversationId) {
  if (!conversationId) return null;
  const baseDir = homedir();
  const candidates = [
    join(baseDir, '.gemini', 'antigravity', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'),
    join(baseDir, '.gemini', 'antigravity', 'brain', conversationId, 'transcript.jsonl'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function unquoteArg(val) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string') return String(val);
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function parseJsonArrayArg(val) {
  if (Array.isArray(val)) return val.map(unquoteArg).filter(Boolean);
  if (typeof val !== 'string') return [];
  try {
    const parsed = JSON.parse(val);
    if (Array.isArray(parsed)) return parsed.map(unquoteArg).filter(Boolean);
  } catch {
    // Ignore malformed JSON
  }
  return [];
}

function extractJsonObject(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function formatModelId(modelId) {
  if (!modelId || typeof modelId !== 'string') return DEFAULT_MODEL_NAME;
  // Already a human-readable name (contains spaces or parentheses)
  if (/[\s()]/.test(modelId)) return modelId;
  // Convert slug like "gemini-4-neon-medium" -> "Gemini 4 Neon (Medium)"
  const parts = modelId.split('-').filter(Boolean);
  if (parts.length === 0) return DEFAULT_MODEL_NAME;
  const tiers = new Set(['low', 'medium', 'high', 'xhigh']);
  const last = parts[parts.length - 1].toLowerCase();
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  if (tiers.has(last) && parts.length > 1) {
    const base = parts.slice(0, -1).map(cap).join(' ');
    const tier = last === 'xhigh' ? 'XHigh' : cap(last);
    return `${base} (${tier})`;
  }
  return parts.map(cap).join(' ');
}

function parseTranscript(conversationId, fallbackModelName = null) {
  const transcriptPath = resolveTranscriptPath(conversationId);
  if (!transcriptPath) {
    return null;
  }

  let stat;
  try {
    stat = statSync(transcriptPath);
  } catch {
    return null;
  }

  const cached = transcriptCache.get(conversationId);
  if (cached && cached.path === transcriptPath && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.parsed;
  }

  let lines = [];
  try {
    const raw = readFileSync(transcriptPath, 'utf8');
    lines = raw.split('\n').filter(Boolean);
  } catch (err) {
    console.error(`Failed reading transcript ${transcriptPath}:`, err.message);
    return null;
  }

  let modelNameFromSettings = null;
  let modelIdFromPlanner = null;
  let userChars = 0;
  let agentChars = 0;
  let toolChars = 0;
  let latestInputTokens = 0;
  let latestCacheTokens = 0;
  let latestOutputTokens = 0;
  let hasTelemetry = false;

  // Subagent & swarm discovery state
  const pendingSubagentCalls = [];
  const childMap = new Map();
  const killedIds = new Set();
  const killedSwarmNames = new Set();
  let childOrder = 0;

  // Activity tracking for active/idle status inference
  let lastStepType = null;
  let lastStepStatus = null;
  let pendingToolCalls = 0;
  let lastWasSystemMessage = false;

  const registerChild = (id, info) => {
    if (!id || id === conversationId) return;
    const existing = childMap.get(id);
    if (existing) {
      if (info.name && (!existing.name || existing.name === 'Subagent' || existing.name === 'worker')) {
        existing.name = info.name;
      }
      if (info.kind) existing.kind = info.kind;
      if (info.typeName) existing.typeName = info.typeName;
      if (info.modelName) existing.modelName = info.modelName;
      return;
    }
    childMap.set(id, {
      id,
      name: info.name || (info.kind === 'swarm' ? 'worker' : 'Subagent'),
      kind: info.kind || 'subagent',
      typeName: info.typeName || null,
      modelName: info.modelName || null,
      killed: false,
      order: childOrder++,
    });
  };

  for (const line of lines) {
    try {
      const step = JSON.parse(line);
      lastStepType = step.type || null;
      lastStepStatus = step.status || null;

      // Model detection: only parse genuine system-injected setting events in USER_INPUT
      if (step.type === 'USER_INPUT' && typeof step.content === 'string' && step.content.includes('<USER_SETTINGS_CHANGE>')) {
        const m = step.content.match(/from\s+None\s+to\s+([^\n\r]+?)\.\s*(?:No need|<)/i)
          || step.content.match(/`Model Selection`\s+from\s+.*?\s+to\s+([^\n\r]+?)\.\s*(?:No need|<)/i);
        if (m) {
          const candidate = m[1].trim();
          if (candidate && !candidate.includes('[') && !candidate.includes('\\')) {
            modelNameFromSettings = candidate;
          }
        }
      }

      if (step.type === 'USER_INPUT') {
        userChars += (step.content || '').length;
        pendingToolCalls = 0;
        lastWasSystemMessage = false;
      } else if (step.type === 'SYSTEM_MESSAGE') {
        lastWasSystemMessage = true;
      } else if (step.type === 'PLANNER_RESPONSE') {
        lastWasSystemMessage = false;
        agentChars += (step.content || '').length;
        if (step.thinking) {
          agentChars += step.thinking.length;
        }
        if (typeof step.model === 'string' && step.model.trim()) {
          modelIdFromPlanner = step.model.trim();
        }
        if (Array.isArray(step.tool_calls)) {
          pendingToolCalls = step.tool_calls.length;
          for (const tc of step.tool_calls) {
            toolChars += JSON.stringify(tc.args || {}).length;
            if (tc.name === 'invoke_subagent') {
              const role = unquoteArg(tc.args?.Role);
              const typeName = unquoteArg(tc.args?.TypeName);
              const model = unquoteArg(tc.args?.Model);
              pendingSubagentCalls.push({ role, typeName, model });
            } else if (tc.name === 'swarm') {
              const action = unquoteArg(tc.args?.action);
              if (action === 'kill') {
                const name = unquoteArg(tc.args?.name);
                if (name) killedSwarmNames.add(name);
              }
            } else if (tc.name === 'manage_subagents') {
              const action = unquoteArg(tc.args?.Action);
              if (action === 'kill_all') {
                for (const c of childMap.values()) {
                  if (c.kind === 'subagent') c.killed = true;
                }
              } else if (action === 'kill') {
                for (const id of parseJsonArrayArg(tc.args?.ConversationIds)) {
                  killedIds.add(id);
                }
              }
            }
          }
        } else {
          pendingToolCalls = 0;
        }
        if (typeof step.input_tokens === 'number') {
          latestInputTokens = step.input_tokens;
          latestCacheTokens = step.cache_read_tokens || 0;
          latestOutputTokens = step.output_tokens || 0;
          hasTelemetry = true;
        }
      } else if (step.type === 'GENERIC' || step.source === 'MODEL' || step.source === 'SYSTEM') {
        const content = step.content || '';
        toolChars += content.length;
        if (pendingToolCalls > 0) pendingToolCalls--;

        // Detect invoke_subagent creation response
        if (content.includes('Created the following subagent:') || content.includes('"conversationId"')) {
          const obj = extractJsonObject(content);
          const cid = obj?.conversationId;
          if (typeof cid === 'string' && cid.length > 8) {
            const callMeta = pendingSubagentCalls.shift() || {};
            const modelName = callMeta.model && callMeta.model !== 'inherit' ? formatModelId(callMeta.model) : null;
            registerChild(cid, {
              name: callMeta.role || callMeta.typeName || 'Subagent',
              kind: 'subagent',
              typeName: callMeta.typeName || null,
              modelName,
            });
          }
        }

        // Detect swarm add / kill / model switch responses
        if (content.includes('"conversation_id"') || content.includes('"status":"killed"') || content.includes('"status":"added"')) {
          const obj = extractJsonObject(content);
          if (obj) {
            if (obj.status === 'added' && typeof obj.conversation_id === 'string') {
              registerChild(obj.conversation_id, {
                name: obj.name || 'worker',
                kind: 'swarm',
                modelName: obj.model_display_name || (obj.model ? formatModelId(obj.model) : null),
              });
            }
            const list = obj.workers || obj.members || obj.added;
            if (Array.isArray(list)) {
              for (const item of list) {
                if (item && typeof item.conversation_id === 'string') {
                  registerChild(item.conversation_id, {
                    name: item.name || 'worker',
                    kind: 'swarm',
                    modelName: item.model_display_name || (item.model ? formatModelId(item.model) : null),
                  });
                }
              }
            }
            if (obj.status === 'killed' && typeof obj.name === 'string') {
              killedSwarmNames.add(obj.name);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt lines
    }
  }

  // Apply kills to discovered children
  for (const child of childMap.values()) {
    if (killedIds.has(child.id) || (child.kind === 'swarm' && killedSwarmNames.has(child.name))) {
      child.killed = true;
    }
  }

  const modelName = modelNameFromSettings
    || fallbackModelName
    || (modelIdFromPlanner ? formatModelId(modelIdFromPlanner) : DEFAULT_MODEL_NAME);

  let capacity = DEFAULT_CAPACITY;
  if (modelName.toLowerCase().includes('pro') || (modelIdFromPlanner && modelIdFromPlanner.toLowerCase().includes('pro'))) {
    capacity = 2_097_152;
  }

  let totalUsed = 0;
  let userTokens = 0;
  let agentTokens = 0;
  let toolTokens = 0;
  let systemTokens = 0;
  let awaitingGeneration = false;

  if (hasTelemetry) {
    totalUsed = latestInputTokens + latestCacheTokens + latestOutputTokens;
    const approxUser = Math.round(userChars / 4);
    const approxAgent = Math.round(agentChars / 4);
    const approxTool = Math.round(toolChars / 4);
    const convTotal = approxUser + approxAgent + approxTool;

    if (totalUsed >= convTotal) {
      userTokens = approxUser;
      agentTokens = approxAgent;
      toolTokens = approxTool;
      systemTokens = totalUsed - convTotal;
    } else if (convTotal > 0) {
      const ratio = totalUsed / convTotal;
      userTokens = Math.round(approxUser * ratio);
      agentTokens = Math.round(approxAgent * ratio);
      toolTokens = Math.round(approxTool * ratio);
    }
  } else {
    userTokens = Math.round(userChars / 4);
    totalUsed = userTokens;
    awaitingGeneration = true;
  }

  const freeTokens = Math.max(0, capacity - totalUsed);
  const usedPercentage = ((totalUsed / capacity) * 100);
  const userPct = ((userTokens / capacity) * 100);
  const agentPct = ((agentTokens / capacity) * 100);
  const toolPct = ((toolTokens / capacity) * 100);
  const systemPct = ((systemTokens / capacity) * 100);
  const freePct = ((freeTokens / capacity) * 100);

  const parsed = {
    metrics: {
      modelName,
      capacity,
      capacityFormatted: formatTokens(capacity),
      totalUsed,
      totalUsedFormatted: formatTokens(totalUsed),
      usedPercentage: Number(usedPercentage.toFixed(1)),
      inDumbZone: totalUsed >= DUMB_ZONE_TOKENS,
      awaitingGeneration,
      categories: {
        user: { tokens: userTokens, percentage: Number(userPct.toFixed(1)), label: 'User messages' },
        agent: { tokens: agentTokens, percentage: Number(agentPct.toFixed(1)), label: 'Agent responses' },
        tool: { tokens: toolTokens, percentage: Number(toolPct.toFixed(1)), label: 'Tool calls' },
        system: { tokens: systemTokens, percentage: Number(systemPct.toFixed(1)), label: 'System & instructions' },
        free: { tokens: freeTokens, percentage: Number(freePct.toFixed(1)), label: 'Free space' },
      },
    },
    children: Array.from(childMap.values()).sort((a, b) => a.order - b.order),
    activity: {
      mtimeMs: stat.mtimeMs,
      lastStepType,
      lastStepStatus,
      pendingToolCall: pendingToolCalls > 0,
      pendingSystemMessage: lastWasSystemMessage,
    },
  };

  if (transcriptCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = transcriptCache.keys().next().value;
    if (oldestKey !== undefined) transcriptCache.delete(oldestKey);
  }
  transcriptCache.set(conversationId, {
    path: transcriptPath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    parsed,
  });

  return parsed;
}

function inferChildStatus(childDescriptor, childParsed) {
  if (childDescriptor.killed) return 'killed';
  if (!childParsed) return 'active';
  const isRecent = (Date.now() - childParsed.activity.mtimeMs) < ACTIVE_WINDOW_MS;
  const isMidTurn = childParsed.activity.pendingToolCall
    || childParsed.activity.pendingSystemMessage
    || childParsed.activity.lastStepStatus === 'RUNNING';
  return (isRecent || isMidTurn) ? 'active' : 'idle';
}

function collectSubagents(rootConversationId, rootParsed) {
  const results = [];
  const visited = new Set([rootConversationId]);

  const walk = (children, depth, parentName) => {
    if (!Array.isArray(children) || depth > MAX_SUBAGENT_DEPTH) return;
    for (const child of children) {
      if (!child.id || visited.has(child.id)) continue;
      visited.add(child.id);

      const childParsed = parseTranscript(child.id, child.modelName);
      const status = inferChildStatus(child, childParsed);
      const m = childParsed?.metrics || createEmptyMetrics(child.modelName || DEFAULT_MODEL_NAME, DEFAULT_CAPACITY);

      results.push({
        id: child.id,
        name: child.name,
        kind: child.kind,
        typeName: child.typeName,
        depth,
        parentName,
        status,
        modelName: child.modelName || m.modelName,
        totalUsed: m.totalUsed,
        totalUsedFormatted: m.totalUsedFormatted,
        capacity: m.capacity,
        capacityFormatted: m.capacityFormatted,
        usedPercentage: m.usedPercentage,
        inDumbZone: m.totalUsed >= DUMB_ZONE_TOKENS,
        awaitingGeneration: m.awaitingGeneration,
        categories: m.categories,
        updatedAtMs: childParsed?.activity?.mtimeMs || null,
      });

      if (childParsed?.children?.length > 0 && depth < MAX_SUBAGENT_DEPTH) {
        walk(childParsed.children, depth + 1, child.name);
      }
    }
  };

  if (rootParsed?.children?.length > 0) {
    walk(rootParsed.children, 0, null);
  }

  return results;
}

function getContextMetrics(conversationId, targetConversationId = null) {
  if (!conversationId) {
    const empty = createEmptyMetrics(DEFAULT_MODEL_NAME, DEFAULT_CAPACITY);
    empty.subagents = [];
    empty.subagentSummary = { total: 0, active: 0, totalTokens: 0, totalTokensFormatted: '0' };
    return empty;
  }

  const rootParsed = parseTranscript(conversationId);
  const subagents = collectSubagents(conversationId, rootParsed);
  const activeCount = subagents.filter((s) => s.status === 'active').length;
  const subagentTotalTokens = subagents.reduce((acc, s) => acc + (s.totalUsed || 0), 0);
  const subagentSummary = {
    total: subagents.length,
    active: activeCount,
    totalTokens: subagentTotalTokens,
    totalTokensFormatted: formatTokens(subagentTotalTokens),
  };

  let displayedMetrics = rootParsed?.metrics
    ? { ...rootParsed.metrics }
    : createEmptyMetrics(DEFAULT_MODEL_NAME, DEFAULT_CAPACITY);
  let inspectedSubagent = null;
  let activeConversationId = conversationId;

  if (targetConversationId && targetConversationId !== conversationId) {
    const match = subagents.find((s) => s.id === targetConversationId);
    const targetParsed = parseTranscript(targetConversationId, match?.modelName || null);
    if (targetParsed?.metrics) {
      displayedMetrics = { ...targetParsed.metrics };
      if (match?.modelName && displayedMetrics.modelName === DEFAULT_MODEL_NAME) {
        displayedMetrics.modelName = match.modelName;
      }
    } else if (match) {
      displayedMetrics = createEmptyMetrics(match.modelName || DEFAULT_MODEL_NAME, match.capacity || DEFAULT_CAPACITY);
    }
    activeConversationId = targetConversationId;
    inspectedSubagent = match
      ? { id: match.id, name: match.name, kind: match.kind, status: match.status }
      : { id: targetConversationId, name: 'Subagent', kind: 'subagent', status: 'idle' };
  }

  return {
    ...displayedMetrics,
    rootConversationId: conversationId,
    activeConversationId,
    inspectedSubagent,
    subagents,
    subagentSummary,
  };
}

function createEmptyMetrics(modelName, capacity) {
  return {
    modelName,
    capacity,
    capacityFormatted: formatTokens(capacity),
    totalUsed: 0,
    totalUsedFormatted: '0',
    usedPercentage: 0.0,
    inDumbZone: false,
    awaitingGeneration: true,
    categories: {
      user: { tokens: 0, percentage: 0.0, label: 'User messages' },
      agent: { tokens: 0, percentage: 0.0, label: 'Agent responses' },
      tool: { tokens: 0, percentage: 0.0, label: 'Tool calls' },
      system: { tokens: 0, percentage: 0.0, label: 'System & instructions' },
      free: { tokens: capacity, percentage: 100.0, label: 'Free space' },
    },
  };
}

app.run();
