import { useNavigation } from "@react-navigation/native";
import { AuthEnvironmentMaintainScope } from "@zerocode/contracts";
import { useGT } from "gt-react-native";

import { useEnvironmentsWithScope } from "../../../state/session";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/** Opens the export and import page of every environment that has one for this connection. */
export function DataTransferSection({ targets }: { readonly targets: readonly SettingsTarget[] }) {
  const gt = useGT();
  const navigation = useNavigation();
  const maintainable = useEnvironmentsWithScope(targets, AuthEnvironmentMaintainScope);
  const visible = targets.filter((target) => maintainable.has(target.environmentId));
  if (visible.length === 0) return null;
  return (
    <SettingsSection title={gt("Move to another computer")}>
      {visible.map(({ environmentId, label }) => (
        <SettingsRow
          key={environmentId}
          icon="arrow.left.arrow.right"
          label={label}
          value={gt("Export or import your data")}
          valuePosition="below"
          onPress={() => navigation.navigate("SettingsDataTransfer", { environmentId })}
        />
      ))}
    </SettingsSection>
  );
}
