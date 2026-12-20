import type { OrchestrationV2ProviderCapabilities } from "@zerocode/contracts";
import { ACP_BASE_PROVIDER_CAPABILITIES } from "@zerocode/provider-core/server/adapterDriver";

export const FX_PROVIDER_CAPABILITIES = {
  ...ACP_BASE_PROVIDER_CAPABILITIES,
  sessions: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.sessions,
    supportsModelSwitchInSession: true,
  },
  threads: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.threads,
    canReadThreadSnapshot: true,
  },
  tools: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.tools,
    supportsMcpTools: true,
  },
  checkpointing: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.checkpointing,
    providerCanReadConversationSnapshot: true,
  },
  subagents: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;
