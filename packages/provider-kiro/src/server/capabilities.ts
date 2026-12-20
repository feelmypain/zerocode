import type { OrchestrationV2ProviderCapabilities } from "@zerocode/contracts";
import { ACP_BASE_PROVIDER_CAPABILITIES } from "@zerocode/provider-core/server/adapterDriver";

export const KIRO_PROVIDER_CAPABILITIES = {
  ...ACP_BASE_PROVIDER_CAPABILITIES,
  sessions: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.sessions,
    supportsModelSwitchInSession: true,
  },
  // Kiro 2.27 and later fork at a turn's prompt (`_meta.kiro.messageId`); see kiroForkFromTurn.
  threads: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.threads,
    canForkThread: true,
    canForkFromTurn: true,
  },
  // `_session/steer` waits for the running tool, then Kiro reads the message at its next step.
  turns: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.turns,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    // `_session/steer` takes a string, so a message with images restarts the turn.
    activeSteeringAcceptsAttachments: false,
  },
  tools: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...ACP_BASE_PROVIDER_CAPABILITIES.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;
