import { Shape, type ShapeJSXElement } from "@expo/ui/jetpack-compose";

import type { MobileUiStyleTokens } from "../../lib/designTokens";

const rectangleShape = Shape.Rectangle;
const roundedCornerShape = Shape.RoundedCorner;

export function composeControlShape(
  uiStyleTokens: MobileUiStyleTokens,
): ShapeJSXElement | undefined {
  if (!uiStyleTokens.flatSurface) return undefined;
  const radius = uiStyleTokens.controlRadius;
  if (radius === 0) return rectangleShape({});
  return roundedCornerShape({
    cornerRadii: {
      topStart: radius,
      topEnd: radius,
      bottomStart: radius,
      bottomEnd: radius,
    },
  });
}

export function composeFontFamily(uiStyleTokens: MobileUiStyleTokens): "monospace" | undefined {
  return uiStyleTokens.preferMonospace ? "monospace" : undefined;
}
