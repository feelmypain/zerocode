import { AppActivityIndicator } from "./AppActivityIndicator";
import { Column, Text as NativeText, RNHostView } from "@expo/ui/jetpack-compose";
import { useGT } from "gt-react-native";
import { use, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import type { AppBarSubtitleBadge } from "./AppBar.types";
import type { AppSymbolName } from "./AppSymbol";
import { AppText as Text } from "./AppText";
import { NativeAppBar } from "./NativeAppBar.android";
import { IconButton } from "./IconButton";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { splitAndroidHeaderActions } from "./headerMenu.android";
import { useScaledTextRole } from "../../features/settings/appearance/useScaledTextRole";
import { cn } from "../../lib/cn";
import { composeFontFamily } from "./composeUiStyle.android";
import { useToolbarLayout } from "./useToolbarLayout";
import { useControlTheme } from "./useControlTheme";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";

export interface AndroidHeaderAction {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly selected?: boolean;
  readonly subtitle?: string;
  readonly destructive?: boolean;
  readonly iconScale?: number;
  readonly overflowOnly?: boolean;
}

export function AndroidHeaderIconButton(props: {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly iconScale?: number;
}) {
  return <IconButton {...props} tintColorClassName="accent-header-foreground" />;
}

export function AndroidScreenHeader(props: {
  readonly title: string;
  readonly titleContent?: ReactNode;
  readonly subtitle?: string | null;
  readonly subtitleBadge?: AppBarSubtitleBadge | null;
  readonly actions?: ReadonlyArray<AndroidHeaderAction>;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onBack?: () => void;
  readonly embedded?: boolean;
  readonly hideBottomBorder?: boolean;
}) {
  const gt = useGT();
  const { colors, uiStyleTokens } = useControlTheme();
  const fontFamily = composeFontFamily(uiStyleTokens);
  const baseTitleTypography = useScaledTextRole("title");
  const baseSubtitleTypography = useScaledTextRole("label");
  const titleTypography = fontFamily ? { ...baseTitleTypography, fontFamily } : baseTitleTypography;
  const subtitleTypography = fontFamily
    ? { ...baseSubtitleTypography, fontFamily }
    : baseSubtitleTypography;
  const inFormSheet = use(RoutedFormSheetContext);
  const { paddingTop, paddingBottom } = useToolbarLayout(props.embedded || inFormSheet);
  const [headerWidth, setHeaderWidth] = useState(0);
  const { visibleActions, overflowActions } = splitAndroidHeaderActions(
    props.actions ?? [],
    headerWidth >= 600,
  );
  const subtitleBadge = props.subtitleBadge ?? null;
  const plainSubtitle = [
    props.subtitle || null,
    subtitleBadge !== null && subtitleBadge.onPress === undefined ? subtitleBadge.label : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View
      onLayout={(event) => setHeaderWidth(event.nativeEvent.layout.width)}
      className="border-b border-header-border bg-header"
      style={{
        paddingTop,
        paddingBottom,
        borderBottomWidth: props.hideBottomBorder ? 0 : undefined,
      }}
    >
      {inFormSheet ? (
        <View
          pointerEvents="none"
          className="absolute top-1 h-1 w-8 self-center rounded-full bg-header-foreground/40"
        />
      ) : null}
      <NativeAppBar
        navigationIcon={
          props.onBack || props.leading ? (
            <View collapsable={false} className="flex-row items-center">
              {props.onBack ? (
                <IconButton
                  accessibilityLabel={gt("Navigate up")}
                  icon="arrow.left"
                  tintColorClassName="accent-header-foreground"
                  onPress={props.onBack}
                />
              ) : null}

              {props.leading}
            </View>
          ) : undefined
        }
        title={
          props.titleContent ? (
            <RNHostView matchContents={{ vertical: true }}>
              <View collapsable={false}>{props.titleContent}</View>
            </RNHostView>
          ) : subtitleBadge !== null && subtitleBadge.onPress !== undefined ? (
            <RNHostView matchContents={{ vertical: true }}>
              <View collapsable={false} className="justify-center">
                <Text
                  className="text-header-foreground"
                  style={titleTypography}
                  numberOfLines={1}
                  ellipsizeMode="tail"
                >
                  {props.title}
                </Text>
                <View className="flex-row items-center gap-1.5">
                  {props.subtitle ? (
                    <Text
                      className="shrink text-foreground-muted"
                      style={subtitleTypography}
                      numberOfLines={1}
                      ellipsizeMode="tail"
                    >
                      {props.subtitle}
                    </Text>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={subtitleBadge.accessibilityLabel ?? subtitleBadge.label}
                    hitSlop={8}
                    onPress={subtitleBadge.onPress}
                    className={cn(
                      "shrink-0 bg-subtle px-1.5 py-0.5 active:opacity-60",
                      !uiStyleTokens.flatSurface && "rounded-full",
                    )}
                    style={
                      uiStyleTokens.flatSurface
                        ? { borderRadius: uiStyleTokens.controlRadius === 0 ? 0 : 6 }
                        : undefined
                    }
                  >
                    <Text
                      className="font-zerocode-medium text-header-foreground"
                      style={{
                        fontSize: Math.max(10, subtitleTypography.fontSize - 1),
                        lineHeight: subtitleTypography.lineHeight,
                      }}
                      numberOfLines={1}
                    >
                      {subtitleBadge.label}
                    </Text>
                  </Pressable>
                </View>
              </View>
            </RNHostView>
          ) : !plainSubtitle ? (
            <NativeText
              color={colors["--color-header-foreground"]}
              maxLines={1}
              overflow="ellipsis"
              style={titleTypography}
            >
              {props.title}
            </NativeText>
          ) : (
            <Column>
              <NativeText
                color={colors["--color-header-foreground"]}
                maxLines={1}
                overflow="ellipsis"
                style={titleTypography}
              >
                {props.title}
              </NativeText>
              <NativeText
                color={colors["--color-foreground-muted"]}
                maxLines={1}
                overflow="ellipsis"
                style={subtitleTypography}
              >
                {plainSubtitle}
              </NativeText>
            </Column>
          )
        }
        actions={
          visibleActions.length > 0 || overflowActions.length > 0 || props.trailing ? (
            <View collapsable={false} className="flex-row items-center">
              {visibleActions.map((action) =>
                action.loading ? (
                  <View
                    key={action.accessibilityLabel}
                    accessibilityLabel={action.accessibilityLabel}
                    className="size-12 items-center justify-center"
                  >
                    <AppActivityIndicator colorClassName="accent-header-foreground" />
                  </View>
                ) : (
                  <AndroidHeaderIconButton
                    key={action.accessibilityLabel}
                    accessibilityLabel={action.accessibilityLabel}
                    disabled={action.disabled}
                    selected={action.selected}
                    icon={action.icon}
                    iconScale={action.iconScale}
                    onPress={action.onPress}
                  />
                ),
              )}
              {overflowActions.length > 0 ? (
                <AndroidAnchoredMenu
                  actions={overflowActions.map((action, index) => ({
                    id: String(index),
                    title: action.accessibilityLabel,
                    subtitle: action.subtitle,
                    state: action.selected ? "on" : undefined,
                    attributes: {
                      disabled: Boolean(action.disabled),
                      destructive: action.destructive,
                    },
                  }))}
                  onPressAction={({ nativeEvent }) =>
                    overflowActions[Number(nativeEvent.event)]?.onPress()
                  }
                >
                  {(open) => (
                    <IconButton
                      accessibilityLabel={gt("More actions")}
                      icon="ellipsis"
                      tintColorClassName="accent-header-foreground"
                      onPress={open}
                    />
                  )}
                </AndroidAnchoredMenu>
              ) : null}
              {props.trailing}
            </View>
          ) : undefined
        }
      />
    </View>
  );
}
