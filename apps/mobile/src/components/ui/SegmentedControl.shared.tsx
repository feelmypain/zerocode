import { useState } from "react";
import { I18nManager, Platform, Pressable, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  withTiming,
} from "react-native-reanimated";

import { cn } from "../../lib/cn";
import { segmentedControlColors } from "./segmentedControlColors";
import { AppText } from "./AppText";
import { useControlTheme } from "./useControlTheme";
import type { SegmentedControlProps } from "./SegmentedControl.types";

export type { SegmentedControlProps } from "./SegmentedControl.types";

export function SegmentedControl<Value extends string | number>(
  props: SegmentedControlProps<Value>,
) {
  const { colorScheme, colors, themeId, uiStyleTokens } = useControlTheme();
  const flatSurface = uiStyleTokens.flatSurface;
  const trackRadius = flatSurface ? uiStyleTokens.controlRadius : undefined;
  const segmentRadius = flatSurface ? Math.max(0, uiStyleTokens.controlRadius - 2) : undefined;
  const [layout, setLayout] = useState({ width: 0, height: 0 });
  const { width } = layout;
  const reduceMotion = useReducedMotion();
  const selectedIndex = props.options.findIndex((option) => option.value === props.selected);
  const segmentWidth = props.options.length ? Math.max(0, width - 6) / props.options.length : 0;
  const direction = I18nManager.isRTL ? -1 : 1;
  // The index animates, not the offset, so a resize moves the selection without sliding it.
  const selectedPosition = useDerivedValue(() =>
    withTiming(selectedIndex, { duration: reduceMotion ? 0 : 160 }),
  );
  const selectionStyle = useAnimatedStyle(() => ({
    width: segmentWidth,
    transform: [{ translateX: selectedPosition.value * segmentWidth * direction }],
  }));
  const { trackColor, selectedColor, selectedTextColor, mutedColor } = segmentedControlColors(
    colors,
    colorScheme,
    props.variant,
    Platform.OS,
    themeId,
  );
  const minHeight = props.size === "compact" ? 32 : Platform.OS === "android" ? 40 : 36;

  return (
    <View collapsable={false} className={props.className}>
      <View
        onLayout={(event) => setLayout(event.nativeEvent.layout)}
        className={cn("flex-row p-[3px]", !flatSurface && "rounded-full")}
        style={{
          minHeight,
          backgroundColor: trackColor,
          ...(flatSurface
            ? {
                borderRadius: trackRadius,
                borderWidth: uiStyleTokens.borderWidth,
                borderColor: colors["--color-border"],
              }
            : undefined),
        }}
      >
        {selectedIndex >= 0 && width > 0 ? (
          <Animated.View
            pointerEvents="none"
            className={cn(
              "absolute bottom-[3px] start-[3px] top-[3px]",
              !flatSurface && "rounded-full",
            )}
            style={[
              {
                backgroundColor: selectedColor,
                ...(flatSurface ? { borderRadius: segmentRadius } : undefined),
              },
              selectionStyle,
            ]}
          />
        ) : null}
        {props.options.map((option) => {
          const selected = option.value === props.selected;
          return (
            <Pressable
              key={`${typeof option.value}:${option.value}`}
              accessibilityRole={props.role ?? "button"}
              accessibilityLabel={option.accessibilityLabel ?? option.label}
              accessibilityState={{ selected }}
              onPress={() => props.onSelect(option.value)}
              className={cn(
                "flex-1 items-center justify-center px-2 py-1 active:opacity-70",
                !flatSurface && "rounded-full",
              )}
              style={{
                minHeight: minHeight - 6,
                ...(flatSurface ? { borderRadius: segmentRadius } : undefined),
              }}
            >
              <AppText
                textRole="footnote"
                className={selected ? "font-zerocode-bold" : "font-zerocode-medium"}
                style={{
                  color: selected ? selectedTextColor : mutedColor,
                }}
              >
                {option.label}
              </AppText>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
