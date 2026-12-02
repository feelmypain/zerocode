import { T, useGT } from "gt-react-native";
import { Pressable, type StyleProp, type ViewStyle } from "react-native";

import { useOptionalUiStyleTokens } from "./ui/uiStyleContext";
import { cn } from "../lib/cn";
import { AppText } from "./ui/AppText";
import { SymbolView } from "./ui/AppSymbol";

export function NewThreadButton(props: {
  readonly onPress: () => void;
  readonly extended?: boolean;
  readonly expanded?: boolean;
  readonly className?: string;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const gt = useGT();
  const uiStyleTokens = useOptionalUiStyleTokens();
  const flatSurface = uiStyleTokens?.flatSurface ?? false;
  return (
    <Pressable
      accessibilityLabel={gt("New thread")}
      accessibilityRole="button"
      onPress={props.onPress}
      className={cn(
        "items-center justify-center bg-primary active:opacity-70",
        !flatSurface && "shadow-lg",
        props.extended
          ? cn("h-[56px] flex-row gap-[8px] px-[16px]", !flatSurface && "rounded-[16px]")
          : cn("size-[80px]", !flatSurface && "rounded-[20px]"),
        props.className,
      )}
      style={[
        uiStyleTokens?.flatSurface ? { borderRadius: uiStyleTokens.controlRadius } : undefined,
        props.style,
      ]}
    >
      <SymbolView
        name="square.and.pencil"
        size={props.extended ? 24 : 28}
        tintColorClassName="accent-primary-foreground"
        type="monochrome"
      />
      {props.extended && props.expanded !== false ? (
        <AppText className="text-[16px] font-zerocode-medium text-primary-foreground">
          <T>New thread</T>
        </AppText>
      ) : null}
    </Pressable>
  );
}
