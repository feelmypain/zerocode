import { useOptionalUiStyleTokens } from "./uiStyleContext";
import type { IconButtonProps } from "./IconButton.types";
import { cn } from "../../lib/cn";
import { Pressable } from "react-native";

import { SymbolView } from "./AppSymbol";

const VARIANT_CLASS_NAMES = {
  standard: ["", "accent-foreground"],
  primary: ["bg-primary", "accent-primary-foreground"],
  danger: ["bg-danger", "accent-danger-foreground"],
  tonal: ["bg-secondary", "accent-secondary-foreground"],
} as const;

export function IconButton(props: IconButtonProps) {
  const uiStyleTokens = useOptionalUiStyleTokens();
  const flatSurface = uiStyleTokens?.flatSurface ?? false;
  const variant = props.variant ?? "standard";
  const [containerClassName, iconTintClassName] = VARIANT_CLASS_NAMES[variant];
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(props.disabled), selected: props.selected }}
      className={cn(
        "size-12 items-center justify-center",
        variant !== "standard" && !flatSurface && "rounded-full",
        props.disabled && variant !== "standard" ? "bg-subtle-strong" : containerClassName,
      )}
      style={
        variant !== "standard" && uiStyleTokens?.flatSurface
          ? { borderRadius: uiStyleTokens.controlRadius }
          : undefined
      }
    >
      <SymbolView
        name={props.icon}
        size={24}
        tintColorClassName={
          props.disabled
            ? "accent-icon-subtle"
            : variant === "standard"
              ? (props.tintColorClassName ?? iconTintClassName)
              : iconTintClassName
        }
      />
    </Pressable>
  );
}
