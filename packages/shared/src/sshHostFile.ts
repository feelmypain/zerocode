import {
  parseSshDestination,
  SshHostCandidate,
  type SshImportPreview,
  sshImportLimit,
} from "@zerocode/contracts/ssh";
import * as Schema from "effect/Schema";

export const sshImportBytes = 4 * 1024 * 1024;
const isCandidate = Schema.is(SshHostCandidate);
type Source = SshHostCandidate["source"];
type Entry = {
  source: Source;
  label?: string | undefined;
  hostname?: string | undefined;
  username?: string | undefined;
  port?: string | undefined;
  group?: string | undefined;
};
type Add = (entry: Entry) => void;

function decode(bytes: Uint8Array) {
  // Registry Editor writes UTF-16LE. The native app only has a UTF-8 TextDecoder.
  if (bytes[0] === 255 && bytes[1] === 254) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let text = "";
    for (let i = 2; i + 1 < bytes.length; i += 2)
      text += String.fromCharCode(view.getUint16(i, true));
    return text;
  }
  const utf8 = new TextDecoder().decode(bytes).replace(/^\uFEFF/, "");
  if (!utf8.includes("\uFFFD")) return utf8;
  // Older MobaXterm exports and PuTTY session names use Windows-1252.
  const extended =
    "€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8DŽ\x8F\x90‘’“”•–" + String.fromCharCode(0x2014) + "˜™š›œ\x9DžŸ";
  let text = "";
  for (const byte of bytes) text += extended[byte - 128] ?? String.fromCharCode(byte);
  return text;
}

function puttyLabel(value: string) {
  if (value.length > 3072) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/%([a-f\d]{2})/gi, (_, hex: string) =>
      decode(Uint8Array.of(parseInt(hex, 16))),
    );
  }
}

function readPutty(lines: string[], filename: string, registry: boolean, add: Add) {
  let label = registry ? "" : puttyLabel(filename);
  const fields = new Map<string, string>();
  const flush = () => {
    if (!label || label === "Default Settings") return;
    if (
      (fields.get("protocol") ?? "ssh").toLowerCase() !== "ssh" ||
      Number(fields.get("proxymethod") ?? 0) !== 0
    )
      return;
    add({
      source: "PuTTY",
      label,
      hostname: fields.get("hostname"),
      username: fields.get("username"),
      port: fields.get("portnumber"),
    });
  };
  for (const line of lines) {
    if (registry && line.startsWith("[")) {
      flush();
      fields.clear();
      const session =
        /^\[(?:HKEY_CURRENT_USER|HKCU)\\Software\\SimonTatham\\PuTTY\\Sessions\\([^\\\]]+)\]$/i.exec(
          line,
        );
      label = puttyLabel(session?.[1] ?? "");
    } else if (label) {
      const match = registry
        ? /^"(hostname|username|portnumber|protocol|proxymethod)"=(?:"(.*)"|dword:([a-f\d]{1,8}))$/i.exec(
            line,
          )
        : /^(hostname|username|portnumber|protocol|proxymethod)=(.*)$/i.exec(line);
      if (!match?.[1]) continue;
      const value = match[3] ? String(parseInt(match[3], 16)) : (match[2] ?? "");
      fields.set(match[1].toLowerCase(), registry ? value.replace(/\\(["\\])/g, "$1") : value);
    }
  }
  flush();
}

function readMoba(lines: string[], add: Add) {
  let active = false;
  let group = "";
  for (const line of lines) {
    if (line.startsWith("[")) {
      active = /^\[Bookmarks(?:_\d+)*\]$/i.test(line);
      group = "";
    } else if (active && /^SubRep=/i.test(line)) {
      group = line.slice(7).split("\\").filter(Boolean).join(" / ");
    } else if (active) {
      const entry = /^(.+?)=\s*#-?\d+#0%([^%]*)%([^%]*)%([^%#]*)/.exec(line);
      if (entry)
        add({
          source: "MobaXterm",
          group,
          label: entry[1],
          hostname: entry[2],
          port: entry[3],
          username: entry[4] === "<default>" ? "" : entry[4],
        });
    }
  }
}

function readConfig(lines: string[], source: Source, add: Add) {
  let current: Entry | undefined;
  let proxy = false;
  const flush = () => {
    if (current && !proxy) add({ ...current, hostname: current.hostname ?? current.label });
  };
  for (const line of lines) {
    const match = /^\s*(\w+)(?:\s*=\s*|\s+)(?:"([^"]+)"|([^#\s]+))/.exec(line);
    if (!match) continue;
    const key = match[1]?.toLowerCase();
    const value = match[2] ?? match[3] ?? "";
    if (key === "host" || key === "match") {
      flush();
      current = key === "host" && !/[?!*%]/.test(value) ? { source, label: value } : undefined;
      proxy = false;
    } else if (current) {
      if (key === "hostname") current.hostname ??= value;
      if (key === "user") current.username ??= value;
      if (key === "port") current.port ??= value;
      if ((key === "proxyjump" || key === "proxycommand") && value !== "none") proxy = true;
    }
  }
  flush();
}

// Quoted fields can contain line breaks (including private-key columns). Only project
// explicitly named host fields, never split such a row into additional hosts.
function* csvRows(text: string, separator: string) {
  let quoted = false;
  let field = "";
  let row: string[] = [];
  for (let i = 0; i <= text.length; i++) {
    const char = text[i] ?? "\n";
    if (char === '"' && (quoted || field.length === 0)) {
      if (quoted && text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (char === separator || char === "\n" || char === "\r")) {
      if (row.length >= 128) return;
      row.push(field.trim());
      field = "";
      if (char !== separator) {
        if (row.length > 1 || row[0]) yield row;
        row = [];
      }
    } else if (field.length <= 512) field += char;
  }
}

function readCsv(text: string, add: Add) {
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const rows = csvRows(text, first.includes(",") ? "," : first.includes(";") ? ";" : "\t");
  const header = rows.next().value?.map((field) => field.toLowerCase().replace(/[\s_-]/g, ""));
  if (!header) return;
  const index = (...keys: string[]) => header.findIndex((key) => keys.includes(key));
  const address = index("address", "host", "hostname", "ip", "ipaddress");
  if (address < 0) return;
  const label = index("label", "name", "alias");
  const username = index("username", "user", "sshusername");
  const port = index("port", "sshport");
  const group = index("group", "groups", "groupname", "grouppath", "folder");
  const protocol = index("protocol");
  for (const row of rows) {
    if (row[protocol] && row[protocol].toLowerCase() !== "ssh") continue;
    add({
      source: "Termius",
      label: row[label],
      hostname: row[address],
      username: row[username],
      port: row[port],
      group: row[group],
    });
  }
}

export function createSshHostReader() {
  const hosts: SshHostCandidate[] = [];
  let skipped = 0;
  let truncated = false;
  let remaining = sshImportBytes;
  const add = (entry: Entry) => {
    if (hosts.length >= sshImportLimit) {
      truncated = true;
      return;
    }
    const raw = entry.hostname?.trim() ?? "";
    const target = /[\s%]/.test(raw) ? null : parseSshDestination(raw);
    if (!target) {
      skipped++;
      return;
    }
    const { hostname } = target;
    const username = target.username ?? entry.username?.trim();
    const port = entry.port?.trim() || String(target.port ?? 22);
    const group = entry.group?.trim();
    const candidate = {
      source: entry.source,
      label: entry.label?.trim() || hostname,
      hostname,
      port: /^\d{1,5}$/.test(port) ? Number(port) : 0,
      ...(username ? { username } : {}),
      ...(group ? { group } : {}),
    };
    if ((!target.port || target.port === candidate.port) && isCandidate(candidate))
      hosts.push(candidate);
    else skipped++;
  };
  return {
    putty(host: { label: string; hostname: string; port: string; username: string }) {
      add({ ...host, source: "PuTTY", label: puttyLabel(host.label) });
    },
    get remaining() {
      return remaining;
    },
    skip() {
      skipped++;
    },
    truncate() {
      truncated = true;
    },
    read(bytes: Uint8Array, filename: string, kind?: Source) {
      if (bytes.byteLength > remaining) {
        truncated = true;
        return;
      }
      remaining -= bytes.byteLength;
      const text = decode(bytes);
      if (text.includes("\0")) {
        skipped++;
        return;
      }
      const lines = text.split(/\r\n?|\n/, 100001);
      if (lines.length > 100000) {
        truncated = true;
        return;
      }
      if (kind === "PuTTY") readPutty(lines, filename, false, add);
      else if (/\.csv$/i.test(filename)) readCsv(text, add);
      else if (kind === "MobaXterm" || /^\[Bookmarks(?:_\d+)*\]$/im.test(text))
        readMoba(lines, add);
      else if (/^(?:Windows Registry Editor|REGEDIT4|\[(?:HKEY_CURRENT_USER|HKCU)\\)/im.test(text))
        readPutty(lines, filename, true, add);
      else if (/^HostName=/im.test(text) && /^Protocol=/im.test(text))
        readPutty(lines, filename, false, add);
      else if (/^(?:"?(?:label|address|hostname|name|group)"?[,;\t])/i.test(text))
        readCsv(text, add);
      else
        readConfig(
          lines,
          kind ?? (/termius|^sshconfig$/i.test(filename) ? "Termius" : "OpenSSH"),
          add,
        );
    },
    preview(): SshImportPreview {
      return { hosts, skipped, truncated };
    },
  };
}
