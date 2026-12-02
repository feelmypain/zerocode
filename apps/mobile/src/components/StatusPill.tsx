import { View } from "react-native";

import { useOptionalUiStyleTokens } from "./ui/uiStyleContext";
import { AppText as Text } from "./ui/AppText";
import { cn } from "../lib/cn";

export interface StatusTone {
  readonly label: string;
  readonly pillClassName: string;
  readonly textClassName: string;
}

export function StatusPill(
  props: StatusTone & {
    readonly size?: "default" | "compact";
  },
) {
  const uiStyleTokens = useOptionalUiStyleTokens();
  const size = props.size ?? "default";
  return (
    <View
      className={cn(
        !uiStyleTokens?.flatSurface && "rounded-full",
        size === "compact" ? "px-2.5 py-1" : "px-3 py-1.5",
        props.pillClassName,
      )}
      style={
        uiStyleTokens?.flatSurface
          ? { borderRadius: uiStyleTokens.controlRadius === 0 ? 0 : 6 }
          : undefined
      }
    >
      <Text
        className={cn(
          "font-zerocode-bold",
          size === "compact" ? "text-2xs" : "text-xs",
          props.textClassName,
        )}
      >
        {props.label}
      </Text>
    </View>
  );
}
