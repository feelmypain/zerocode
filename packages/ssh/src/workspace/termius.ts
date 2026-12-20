// @effect-diagnostics nodeBuiltinImport:off - Termius for Windows exposes its unlocked Hosts view via UI Automation.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { SshHostCandidate, type SshImportPreview, sshImportLimit } from "@zerocode/contracts/ssh";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { fail, run, windows } from "./native.ts";

export async function hasTermiusProfile(appData = NodeProcess.env.APPDATA) {
  if (!appData) return false;
  const folder = NodePath.join(appData, "Termius", "IndexedDB");
  return NodeFSP.lstat(folder).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

export const termiusSelection = String.raw`
function Select-TermiusCard($card, $from) {
  if ($card.button.Current.Name -cne $card.name -or !$card.button.Current.IsEnabled) { return }
  $card.button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  $until = $watch.ElapsedMilliseconds + 1300
  $previous = $null
  $refreshed = $false
  # The host label can change before the group and inherited SSH settings finish rendering.
  do {
    Start-Sleep -Milliseconds 110
    try { $row = Read-TermiusDetails $card } catch { continue }
    if (!$row) { continue }
    if ($row.label -cne $card.label) {
      # Idle Chromium windows can keep exposing the previous panel. Refresh the visible
      # item once without a second click, which could start a connection.
      if (!$refreshed -and $row.label -ceq $from.label -and $row.hostname -ceq $from.hostname -and
          !$card.button.Current.IsOffscreen -and $card.button.Current.Name -ceq $card.name) {
        $refreshed = $true
        $scroll = $null
        if ($card.button.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scroll)) {
          $scroll.ScrollIntoView()
        }
      }
      $previous = $null
      continue
    }
    if ($previous -and $previous.hostname -ceq $row.hostname -and $previous.port -eq $row.port -and
        $previous.group -ceq $row.group -and $previous.username -ceq $row.username) { return $row }
    $previous = $row
  } while ($watch.ElapsedMilliseconds -lt $until)
}
`;

// Never open the encrypted database. Only the single selection on a host card is invoked,
// never a connection button. Keep this separate from the passive file scan.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$ae = [Windows.Automation.AutomationElement]
$ct = [Windows.Automation.ControlType]
$scope = [Windows.Automation.TreeScope]
$walker = [Windows.Automation.TreeWalker]::ControlViewWalker
$all = [Windows.Automation.Condition]::TrueCondition
$watch = [Diagnostics.Stopwatch]::StartNew()

function Find-TermiusControl($node, $type, $name) {
  if (!$node) { return }
  $condition = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $type),
    [Windows.Automation.PropertyCondition]::new($ae::NameProperty, $name, [Windows.Automation.PropertyConditionFlags]::IgnoreCase))
  $node.FindFirst($scope::Descendants, $condition)
}

function Read-TermiusField($field) {
  if ($field -and !$field.Current.IsPassword) {
    $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
  }
}

function Read-TermiusIdentity {
  $heading = Find-TermiusControl $doc $ct::Text 'Host Details'
  if (!$heading) { return }
  $panel = $walker.GetParent($heading)
  $address = Read-TermiusField (Find-TermiusControl $panel $ct::Edit 'IP or hostname')
  $label = Read-TermiusField (Find-TermiusControl $panel $ct::Edit 'Label')
  if (!$address) { return }
  if (!$label) { $label = $address }
  @{ label = $label; hostname = $address; panel = $panel }
}

function Read-TermiusDetails($card) {
  $identity = Read-TermiusIdentity
  if (!$identity) { return }
  $panel = $identity.panel
  $ssh = Find-TermiusControl $panel $ct::Text 'SSH'
  if (!$ssh) { return }
  $form = $walker.GetParent($ssh)
  $marker = Find-TermiusControl $form $ct::Text 'port'
  if (!$marker) { return }
  $field = $walker.GetPreviousSibling($marker).FindFirst($scope::Children, [Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Edit))
  $port = Read-TermiusField $field
  if (!$port -and $field -and !$field.Current.IsPassword) { $port = $field.Current.Name }
  if ($port -notmatch '^\d{1,5}$') { return }
  $row = @{ label = $identity.label; hostname = $identity.hostname; port = [int]$port; source = 'Termius' }
  $group = Read-TermiusField (Find-TermiusControl $panel $ct::ComboBox 'Parent group')
  if ($group) { $row.group = $group }
  if ($card.user -match '^[a-z0-9_][a-z0-9_.@\\$-]{0,255}$') {
    $user = Find-TermiusControl $form $ct::Edit $card.user
    if ($user -and !$user.Current.IsPassword) { $row.username = $card.user }
  }
  $row
}

${termiusSelection}

$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$app = Get-Process -Name Termius -ErrorAction SilentlyContinue | Where-Object {
  $_.SessionId -eq $session -and $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match '\bHosts\b'
} | Select-Object -First 1
if (!$app) { exit 1 }
$created = $false
$gate = [Threading.Mutex]::new($false, "Local\ZeroCodeTermius-$($app.Id)", [ref]$created)
if (!$created) { exit 1 }
try {
  $window = $ae::FromHandle($app.MainWindowHandle)
  if ($window.Current.ProcessId -ne $app.Id) { exit 1 }
  $document = [Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Document)
  # Chromium may not expose its document until the first accessibility request.
  do {
    $doc = $window.FindFirst($scope::Descendants, $document)
    if ($doc) { break }
    Start-Sleep -Milliseconds 80
  } while ($watch.ElapsedMilliseconds -lt 2000)
  if (!$doc) { exit 1 }
  $heading = Find-TermiusControl $doc $ct::Text 'Hosts'
  if (!$heading) { exit 1 }
  $grid = $walker.GetParent($heading)
  if ($grid.Current.ClassName -notmatch 'ConnectedVirtualizedEntities-(grid|list)Wrapper') { exit 1 }
  $start = Read-TermiusDetails
  if (!$start) { exit 1 }
  $cards = @()
  $counts = @{}
  $truncated = $false
  foreach ($button in $grid.FindAll($scope::Children, $all)) {
    if ($button.Current.ControlType -ne $ct::Button -or $button.Current.ClassName -notmatch '-draggableItem\b') { continue }
    $item = $walker.GetFirstChild($button)
    if (!$item -or $item.Current.ControlType -ne $ct::ListItem) { continue }
    $texts = $item.FindAll($scope::Children, [Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty, $ct::Text))
    if ($texts.Count -lt 2 -or $texts[1].Current.Name -notmatch '^ssh(?:,\s*(.+))?$') { continue }
    $label = $texts[0].Current.Name
    if ($cards.Count -ge ${sshImportLimit}) { $truncated = $true; break }
    $cards += @{ button = $button; label = $label; name = $button.Current.Name; user = $Matches[1] }
    $counts[$label]++
  }
  $original = $cards | Where-Object { $_.label -ceq $start.label } | Select-Object -First 1
  if (!$original -or $counts[$start.label] -ne 1) { exit 1 }
  $rows = @()
  $last = $start
  $expected = $start.label
  try {
    foreach ($card in $cards) {
      if ($counts[$card.label] -ne 1) { continue }
      if ($watch.ElapsedMilliseconds -gt 18000) { $truncated = $true; break }
      $current = Read-TermiusIdentity
      if (!$current -or $current.label -cne $last.label -or $current.hostname -cne $last.hostname) { $truncated = $true; break }
      if ($card.label -cne $current.label) {
        $expected = $card.label
        $current = Select-TermiusCard $card $current
        if (!$current) { $truncated = $true; break }
      } else {
        $current = Read-TermiusDetails $card
        if (!$current -or $current.label -cne $card.label) { $truncated = $true; break }
      }
      $last = $current
      $rows += $current
    }
  } finally {
    $current = Read-TermiusIdentity
    if ($current -and $current.label -ceq $expected -and $current.label -cne $start.label) {
      $null = Select-TermiusCard $original $current
    }
  }
  @{hosts = $rows; skipped = $cards.Count - $rows.Count; truncated = $truncated} | ConvertTo-Json -Compress -Depth 3
} finally {
  $gate.Dispose()
}
`;

const decodeOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      hosts: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(sshImportLimit)),
      skipped: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: sshImportLimit })),
      truncated: Schema.Boolean,
    }),
  ),
);
const decodeCandidate = Schema.decodeUnknownOption(SshHostCandidate);

export function readTermiusPreview(output: string): SshImportPreview {
  const result = decodeOutput(output);
  if (Option.isNone(result)) return fail("Could not read the open Termius host list.");
  const hosts: SshHostCandidate[] = [];
  let skipped = result.value.skipped;
  for (const raw of result.value.hosts) {
    const row = decodeCandidate(raw);
    if (Option.isSome(row) && row.value.source === "Termius") hosts.push(row.value);
    else skipped++;
  }
  return { hosts, skipped, truncated: result.value.truncated };
}

export async function scanTermius(signal: AbortSignal) {
  signal.throwIfAborted();
  if (!windows) return fail("Direct Termius import requires Windows.");
  const root = NodeProcess.env.SystemRoot ?? "C:\\Windows";
  const executable = NodePath.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = await run(
    executable,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      timeout: 25_000,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    },
  );
  signal.throwIfAborted();
  if (!result.ok)
    return fail(
      "Open Hosts in Termius on this computer, select one SSH host with a unique label and leave Host Details open. Then scan again.",
    );
  return readTermiusPreview(result.stdout);
}
