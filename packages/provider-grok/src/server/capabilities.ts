import type { OrchestrationV2ProviderCapabilities } from "@zerocode/contracts";
import { ACP_BASE_PROVIDER_CAPABILITIES } from "@zerocode/provider-core/server/adapterDriver";

export const GROK_PROVIDER_CAPABILITIES = {
  ...ACP_BASE_PROVIDER_CAPABILITIES,
  sessions: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: false,
  },
  threads: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.threads,
    canReadThreadSnapshot: true,
    canForkThread: false,
    canForkFromTurn: false,
  },
  subagents: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.subagents,
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
  },
  tools: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.tools,
    supportsMcpTools: true,
  },
  checkpointing: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.checkpointing,
    providerCanReadConversationSnapshot: true,
  },
  turns: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.turns,
    // `_x.ai/interject` lets the running tool finish; the model reads the message at its next step.
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    // Cancelling a Grok prompt kills its running foreground tool.
    supportsSteeringByInterruptRestart: false,
  },
} satisfies OrchestrationV2ProviderCapabilities;
