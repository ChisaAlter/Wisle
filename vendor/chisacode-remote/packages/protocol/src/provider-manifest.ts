import { z } from "zod/v3";
import type { AgentMode } from "./agent-types.js";

export type AgentModeColorTier = "safe" | "moderate" | "dangerous" | "planning" | `#${string}`;
// Open string by design: the client looks icons up in a registry and falls back
// to a default for unknown values. Daemon downgrades unknown icons for clients
// that pre-date the open-string contract (see CLIENT_CAPS.customModeIcons).
export type AgentModeIcon = string;

export interface AgentModeVisuals {
  icon: AgentModeIcon;
  colorTier: AgentModeColorTier;
}

export type AgentProviderModeDefinition = Omit<AgentMode, "icon" | "colorTier"> &
  AgentModeVisuals & {
    // Marks the provider's most-permissioned no-prompt mode. Selecting it means tools run without approval; the runtime mechanism is provider-specific.
    isUnattended?: boolean;
  };

// TODO: `modes` should not be static. Providers (especially ACP) report their
// own modes at runtime via session/new. We should fetch modes from the provider
// as source of truth and enrich with UI metadata (icons, colorTier) on top.
export interface AgentProviderDefinition {
  id: string;
  label: string;
  description: string;
  defaultModeId: string | null;
  modes: AgentProviderModeDefinition[];
  voice?: {
    enabled: boolean;
    defaultModeId: string;
    defaultModel?: string;
  };
}

const CLAUDE_MODES: AgentProviderModeDefinition[] = [
  {
    id: "default",
    label: "每次询问",
    description: "首次使用工具时请求权限",
    icon: "ShieldCheck",
    colorTier: "safe",
  },
  {
    id: "auto",
    label: "自动模式",
    description: "使用模型分类器自动审查权限请求",
    icon: "ShieldQuestionMark",
    colorTier: "moderate",
  },
  {
    id: "acceptEdits",
    label: "接受文件编辑",
    description: "自动批准以编辑为主的工具，无需每次询问",
    icon: "ShieldAlert",
    colorTier: "moderate",
  },
  {
    id: "plan",
    label: "计划模式",
    description: "在不执行工具或编辑的情况下分析代码库",
    icon: "ShieldCheck",
    colorTier: "planning",
  },
  {
    id: "bypassPermissions",
    label: "跳过权限",
    description: "跳过全部权限询问（请谨慎使用）",
    icon: "ShieldAlert",
    colorTier: "dangerous",
    isUnattended: true,
  },
];

const CODEX_MODES: AgentProviderModeDefinition[] = [
  {
    id: "auto",
    label: "默认权限",
    description: "使用 Codex 的默认审批流程编辑文件并运行命令。",
    icon: "ShieldAlert",
    colorTier: "moderate",
  },
  {
    id: "auto-review",
    label: "Auto-review",
    description:
      "拥有默认写入权限，但常规审批交由自动审查子智能体处理。",
    icon: "ShieldQuestionMark",
    colorTier: "moderate",
  },
  {
    id: "full-access",
    label: "完全权限",
    description: "编辑文件、运行命令并访问网络，无需额外询问。",
    icon: "ShieldAlert",
    colorTier: "dangerous",
    isUnattended: true,
  },
];

const OPENCODE_MODES: AgentProviderModeDefinition[] = [
  {
    id: "build",
    label: "构建",
    description: "允许编辑和执行工具以完成实现工作",
    icon: "Bot",
    colorTier: "moderate",
  },
  {
    id: "plan",
    label: "计划",
    description: "只读规划模式，不修改文件",
    icon: "Bot",
    colorTier: "planning",
  },
];

const MOCK_LOAD_TEST_MODES: AgentProviderModeDefinition[] = [
  {
    id: "load-test",
    label: "Load Test",
    description: "Streams repeated markdown, reasoning, and tool calls for app stress testing",
    icon: "ShieldOff",
    colorTier: "dangerous",
  },
];

const MOCK_SLOW_MODES: AgentProviderModeDefinition[] = [
  {
    id: "default",
    label: "Default",
    description: "Dev-only mode for the mock slow provider",
    icon: "ShieldOff",
    colorTier: "dangerous",
  },
];

const KIMI_MODES: AgentProviderModeDefinition[] = [
  {
    id: "default",
    label: "默认",
    description: "Kimi Code 智能体默认模式",
    icon: "Bot",
    colorTier: "moderate",
  },
];

// DSH (DeepSeek Harness) rides an automation-only ACP transport with no runtime
// mode discovery; a single inert default mode keeps the selector stable.
const DSH_MODES: AgentProviderModeDefinition[] = [
  {
    id: "default",
    label: "默认",
    description: "DeepSeek Harness 默认模式",
    icon: "Bot",
    colorTier: "moderate",
  },
];

export const AGENT_PROVIDER_DEFINITIONS: AgentProviderDefinition[] = [
  {
    id: "claude",
    label: "Claude",
    description: "Anthropic 多工具助手，支持 MCP、流式输出与深度推理",
    defaultModeId: "default",
    modes: CLAUDE_MODES,
    voice: {
      enabled: true,
      defaultModeId: "default",
      defaultModel: "haiku",
    },
  },
  {
    id: "codex",
    label: "Codex",
    description: "OpenAI 的工作区智能体，支持沙箱控制和可选联网。",
    defaultModeId: "auto",
    modes: CODEX_MODES,
    voice: {
      enabled: true,
      defaultModeId: "auto",
      defaultModel: "gpt-5.4-mini",
    },
  },
  {
    id: "opencode",
    label: "OpenCode",
    description: "开源编码助手，支持多家模型提供商",
    defaultModeId: "build",
    modes: OPENCODE_MODES,
    voice: {
      enabled: true,
      defaultModeId: "build",
    },
  },
  {
    id: "pi",
    label: "Pi",
    description: "极简的终端编码智能体，支持多家 LLM 提供商",
    defaultModeId: null,
    modes: [],
  },
  {
    id: "kimi",
    label: "Kimi Code",
    description: "Moonshot AI 的开源终端编码智能体（通过 ACP）",
    defaultModeId: "default",
    modes: KIMI_MODES,
  },
  {
    id: "grokbuild",
    label: "Grok Build",
    description: "xAI 的终端编码智能体（通过 ACP）",
    defaultModeId: null,
    modes: [],
  },
  {
    id: "dsh",
    label: "DeepSeek Harness",
    description: "DeepSeek 官方编码智能体（通过 ACP 接入）",
    defaultModeId: "default",
    modes: DSH_MODES,
  },
];

export const DEV_AGENT_PROVIDER_DEFINITIONS: AgentProviderDefinition[] = [
  {
    id: "mock",
    label: "Mock Load Test",
    description:
      "Development-only provider that emits synthetic agent traffic for performance tests",
    defaultModeId: "load-test",
    modes: MOCK_LOAD_TEST_MODES,
  },
  {
    id: "mock-slow",
    label: "Mock Slow Provider",
    description: "Dev-only: hangs during model discovery to test loading and timeout UI",
    defaultModeId: "default",
    modes: MOCK_SLOW_MODES,
  },
];

export function getAgentProviderDefinition(
  provider: string,
  definitions: AgentProviderDefinition[] = [
    ...AGENT_PROVIDER_DEFINITIONS,
    ...DEV_AGENT_PROVIDER_DEFINITIONS,
  ],
): AgentProviderDefinition {
  const definition = definitions.find((entry) => entry.id === provider);
  if (!definition) {
    throw new Error(`Unknown agent provider: ${provider}`);
  }
  return definition;
}

export const BUILTIN_PROVIDER_IDS = AGENT_PROVIDER_DEFINITIONS.map((d) => d.id);

/**
 * Legacy alias kept for consumers that imported provider IDs before
 * BUILTIN_PROVIDER_IDS was introduced.
 */
export const AGENT_PROVIDER_IDS = BUILTIN_PROVIDER_IDS;

export const AgentProviderSchema = z.string();

export function isValidAgentProvider(
  value: string,
  validIds: Iterable<string> = BUILTIN_PROVIDER_IDS,
): boolean {
  return Array.isArray(validIds) ? validIds.includes(value) : new Set(validIds).has(value);
}

export function getUnattendedModeId(
  provider: string,
  definitions: AgentProviderDefinition[] = [
    ...AGENT_PROVIDER_DEFINITIONS,
    ...DEV_AGENT_PROVIDER_DEFINITIONS,
  ],
): string | undefined {
  const definition = definitions.find((entry) => entry.id === provider);
  return definition?.modes.find((mode) => mode.isUnattended)?.id;
}

export function getModeVisuals(
  provider: string,
  modeId: string,
  definitions: AgentProviderDefinition[],
): AgentModeVisuals | undefined {
  const definition = definitions.find((entry) => entry.id === provider);
  const mode = definition?.modes.find((m) => m.id === modeId);
  if (!mode) return undefined;
  return { icon: mode.icon, colorTier: mode.colorTier };
}
