// @effect-diagnostics nodeBuiltinImport:off - Node-only discovery on the selected SSH machine.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { sshImportLimit, type SshHostCandidate } from "@zerocode/contracts/ssh";
import { createSshHostReader } from "@zerocode/shared/sshHostFile";
import * as Schema from "effect/Schema";
import { run, windows } from "./native.ts";

// Read only the connection fields. Never enumerate registry values or interpolate a session name in a command.
const puttyScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$root = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\SimonTatham\PuTTY\Sessions')
$literal = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
$hosts = @()
if ($root) {
  foreach ($name in $root.GetSubKeyNames()) {
    if ($name -eq 'Default%20Settings') { continue }
    $key = $root.OpenSubKey($name)
    if (!$key) { continue }
    try {
      if ($key.GetValue('Protocol','ssh',$literal) -ne 'ssh' -or $key.GetValue('ProxyMethod',0,$literal) -ne 0) { continue }
      $hosts += @{
        label = $name
        hostname = [string]$key.GetValue('HostName','',$literal)
        username = [string]$key.GetValue('UserName','',$literal)
        port = [string]$key.GetValue('PortNumber',22,$literal)
      }
      if ($hosts.Count -gt ${sshImportLimit}) { break }
    } finally { $key.Close() }
  }
}
@{ documents = [Environment]::GetFolderPath('MyDocuments'); hosts = $hosts } | ConvertTo-Json -Compress -Depth 3
`;

const decodeRegistry = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      documents: Schema.String,
      hosts: Schema.Array(
        Schema.Struct({
          label: Schema.String,
          hostname: Schema.String,
          username: Schema.String,
          port: Schema.String,
        }),
      ),
    }),
  ),
);

async function windowsSessions(signal: AbortSignal) {
  const root = NodeProcess.env.SystemRoot ?? "C:\\Windows";
  const executable = NodePath.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = await run(
    executable,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", puttyScript],
    { timeout: 6000, signal, maxBuffer: 2 * 1024 * 1024 },
  );
  if (!result.ok) throw new Error("Cannot read saved PuTTY sessions.");
  return decodeRegistry(result.stdout);
}

function missing(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export async function scanSshHosts(
  signal: AbortSignal,
  locations = {
    home: NodeOS.homedir(),
    windowsSessions: windows ? windowsSessions : undefined,
  },
) {
  const reader = createSshHostReader();
  const { home } = locations;
  const read = async (path: string, source: SshHostCandidate["source"]) => {
    signal.throwIfAborted();
    try {
      const info = await NodeFSP.lstat(path);
      if (!info.isFile()) return;
      if (info.size > reader.remaining) return reader.truncate();
      const file = await NodeFSP.open(path, "r");
      try {
        const bytes = new Uint8Array(info.size);
        const { bytesRead } = await file.read(bytes);
        if (bytesRead !== info.size) return reader.skip();
        reader.read(bytes, NodePath.basename(path), source);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!missing(error)) reader.skip();
    }
  };

  let documents = NodePath.join(home, "Documents");
  if (locations.windowsSessions) {
    try {
      const registry = await locations.windowsSessions(signal);
      if (/^[A-Za-z]:[\\/]/.test(registry.documents)) documents = registry.documents;
      for (const host of registry.hosts) reader.putty(host);
    } catch {
      reader.skip();
    }
  } else {
    for (const folder of [".putty", ".config/putty"]) {
      const directory = NodePath.join(home, folder, "sessions");
      try {
        if (!(await NodeFSP.lstat(directory)).isDirectory()) continue;
        let count = 0;
        for await (const entry of await NodeFSP.opendir(directory)) {
          if (!entry.isFile() || entry.name.startsWith(".")) continue;
          if (++count > sshImportLimit) {
            reader.truncate();
            break;
          }
          await read(NodePath.join(directory, entry.name), "PuTTY");
        }
      } catch (error) {
        if (!missing(error)) reader.skip();
      }
    }
  }
  await read(NodePath.join(documents, "MobaXterm", "MobaXterm.ini"), "MobaXterm");
  await read(NodePath.join(home, "AppData", "Roaming", "MobaXterm", "MobaXterm.ini"), "MobaXterm");
  for (const folder of [home, documents, NodePath.join(home, "Downloads")]) {
    await read(NodePath.join(folder, "termius", "sshconfig"), "Termius");
    await read(NodePath.join(folder, "termius.csv"), "Termius");
    await read(NodePath.join(folder, "termius-hosts.csv"), "Termius");
  }
  return reader.preview();
}
