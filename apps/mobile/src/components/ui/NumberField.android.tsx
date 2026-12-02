import { useGT } from "gt-react-native";
import { View } from "react-native";

import { useOptionalUiStyleTokens } from "./uiStyleContext";
import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { IconButton } from "./IconButton";
import type { NumberFieldProps } from "./NumberField.types";

export function NumberField(props: NumberFieldProps) {
  const gt = useGT();
  const uiStyleTokens = useOptionalUiStyleTokens();
  const adjust = (amount: number) => {
    if (props.disabled) return;
    const next = Math.max(props.min, Math.min(props.max, props.value + amount));
    if (next !== props.value) props.onValueChange(next);
  };

  return (
    <View className="shrink-0 flex-row items-center">
      <View
        pointerEvents="none"
        className={cn(
          "absolute inset-x-0 bg-subtle",
          !uiStyleTokens?.flatSurface && "rounded-full",
        )}
        style={{
          height: 32,
          ...(uiStyleTokens?.flatSurface
            ? { borderRadius: uiStyleTokens.controlRadius }
            : undefined),
        }}
      />
      <IconButton
        icon="minus"
        accessibilityLabel={gt("Decrease {label}", { label: props.label })}
        disabled={props.disabled || props.value <= props.min}
        onPress={() => adjust(-1)}
      />
      <AppText
        textRole="body"
        className="min-w-8 text-center"
        style={{ fontVariant: ["tabular-nums"] }}
        accessibilityLabel={gt("{label}: {value}", {
          label: props.label,
          value: props.formatValue?.(props.value) ?? props.value,
        })}
        accessibilityLiveRegion="polite"
      >
        {props.value}
      </AppText>
      <IconButton
        icon="plus"
        accessibilityLabel={gt("Increase {label}", { label: props.label })}
        disabled={props.disabled || props.value >= props.max}
        onPress={() => adjust(1)}
      />
    </View>
  );
}
