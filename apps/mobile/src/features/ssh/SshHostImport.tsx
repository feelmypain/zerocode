import type { SshCatalog, SshImportPreview, SshReply } from "@zerocode/contracts/ssh";
import { createSshHostReader } from "@zerocode/shared/sshHostFile";
import { reviewSshHosts } from "@zerocode/shared/sshHostImport";
import { getDocumentAsync } from "expo-document-picker";
import { File, Paths } from "expo-file-system";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListRow } from "../../components/ui/ListRow";
import { Help, SshField, sshProblem, type SshOrigin } from "./sshUi";

async function chooseExports() {
  const result = await getDocumentAsync({ copyToCacheDirectory: true, multiple: true });
  if (result.canceled) return;
  const reader = createSshHostReader();
  for (const asset of result.assets) {
    const file = new File(asset.uri);
    if (!file.uri.startsWith(Paths.cache.uri.replace(/\/?$/, "/"))) {
      reader.skip();
      continue;
    }
    try {
      if (file.size > reader.remaining) reader.truncate();
      else reader.read(await file.bytes(), asset.name);
    } catch {
      reader.skip();
    } finally {
      if (file.exists) file.delete();
    }
  }
  return reader.preview();
}

export function SshHostImport({
  catalog,
  origin,
  onImported,
  onCancel,
}: {
  catalog: SshCatalog;
  origin: SshOrigin;
  onImported: (reply: SshReply) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [preview, setPreview] = useState<SshImportPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [username, setUsername] = useState("");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(20);
  const [excluded, setExcluded] = useState<ReadonlySet<number>>(new Set());
  const hosts = preview?.hosts ?? [];
  const { rows, selected, needsUsername, toggle } = reviewSshHosts(
    catalog.hosts,
    hosts,
    username,
    excluded,
    query,
  );
  const load = async (scan: boolean) => {
    setBusy(true);
    setError("");
    try {
      let result: SshImportPreview | undefined;
      if (scan) result = (await origin.transport.request({ type: "scanHosts" })).preview;
      else result = await chooseExports();
      if (result) {
        setPreview(result);
        setExcluded(new Set());
        setQuery("");
        setUsername("");
        setLimit(20);
      }
    } catch (cause) {
      if (scan) setError(sshProblem(cause));
      else setError(gt("Could not read the file. Choose a different export."));
    }
    setBusy(false);
  };
  const save = async () => {
    if (busy || !selected.length) return;
    setBusy(true);
    setError("");
    try {
      onImported(await origin.transport.request({ type: "importHosts", hosts: selected }));
    } catch (cause) {
      setError(sshProblem(cause));
      setBusy(false);
    }
  };
  return (
    <>
      <Help>
        {gt(
          "Review hosts and groups before saving. ZeroCode skips passwords, keys and trusted fingerprints.",
        )}
      </Help>
      {catalog.capabilities.hostImport === "scan" && (
        <Button
          label={gt("Scan machine")}
          fullWidth
          disabled={busy}
          onPress={() => void load(true)}
        />
      )}
      <Button
        fullWidth
        label={gt("Choose files")}
        disabled={busy}
        onPress={() => void load(false)}
      />
      {!hosts.length && (
        <Help>
          {gt(
            "Choose a Termius SSH config or CSV, a PuTTY .reg file, or a MobaXterm .ini or .mxtsessions file.",
          )}
        </Help>
      )}
      {preview && !hosts.length && <Help>{gt("No SSH hosts found. Try another export.")}</Help>}
      {preview?.truncated && (
        <Help error>
          {gt("Import limit reached. Split the export into files under 4 MB and 500 hosts.")}
        </Help>
      )}
      {!!preview?.skipped && (
        <Help>
          {gt(
            "{count, plural, one {Skipped # unreadable entry} other {Skipped # unreadable entries}}",
            { count: preview.skipped },
          )}
        </Help>
      )}
      {needsUsername && (
        <SshField
          label={gt("Username for hosts without one")}
          value={username}
          onChangeText={setUsername}
        />
      )}
      {hosts.length > 5 && (
        <SshField label={gt("Search hosts and groups")} value={query} onChangeText={setQuery} />
      )}
      {hosts.length > 0 && (
        <>
          <View className="flex-row flex-wrap items-center justify-between gap-1">
            <AppText textRole="body">
              {gt("{count} of {total} selected", { count: selected.length, total: hosts.length })}
            </AppText>
            <Button
              tone="text"
              size="compact"
              label={selected.length ? gt("Clear selection") : gt("Select all")}
              onPress={() => setExcluded(selected.length ? new Set(hosts.keys()) : new Set())}
            />
          </View>
          <View className="overflow-hidden rounded-2xl">
            {rows.length === 0 && <Help>{gt("No hosts match your search.")}</Help>}
            {rows
              .slice(0, limit)
              .map(({ index, host, endpoint, checked, missing, duplicate, disabled }) => (
                <ListRow
                  key={index}
                  label={host.label}
                  description={endpoint}
                  meta={
                    <Help>
                      {[
                        host.source,
                        host.group,
                        missing ? gt("Needs username") : duplicate ? gt("Duplicate host") : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Help>
                  }
                  selected={checked}
                  disabled={disabled}
                  onPress={() => setExcluded(toggle(index))}
                />
              ))}
          </View>
          {rows.length > limit && (
            <Button fullWidth label={gt("Show more")} onPress={() => setLimit(limit + 20)} />
          )}
        </>
      )}
      {!!error && <Help error>{error}</Help>}
      <Button
        tone="primary"
        fullWidth
        loading={busy}
        disabled={!selected.length}
        label={gt("Import selected ({count})", { count: selected.length })}
        onPress={() => void save()}
      />
      <Button fullWidth label={gt("Cancel")} disabled={busy} onPress={onCancel} />
    </>
  );
}
