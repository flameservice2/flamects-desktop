// Daily to-do: reads the sales mailbox and calendar from Outlook classic on
// this Windows PC (through Outlook's own automation interface, so it works
// whoever hosts the mail and needs no password). The page asks for a read
// at most every few hours; this file only gathers the raw items and hands
// them back as JSON. Nothing is sent, moved, marked as read or deleted.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCRIPT = String.raw`
param([string]$Mailbox = '', [int]$Hours = 24, [int]$OldDays = 7, [int]$AheadDays = 2)
$ErrorActionPreference = 'Stop'
function Iso($d) {
  if ($null -eq $d) { return '' }
  try { $t = [DateTime]$d; if ($t.Year -gt 4000) { return '' }; return ([DateTimeOffset]$t).ToString('yyyy-MM-ddTHH:mm:sszzz') } catch { return '' }
}
function Clip($s, $n) {
  if ($null -eq $s) { return '' }
  $t = ([string]$s) -replace '\s+', ' '
  $t = $t.Trim()
  if ($t.Length -gt $n) { $t = $t.Substring(0, $n) }
  return $t
}
function Prop($item, $tag) { try { return $item.PropertyAccessor.GetProperty($tag) } catch { return $null } }
$out = @{ ok = $true; mailbox = $Mailbox; store = ''; usedDefault = $false; stores = @(); mail = @(); sent = @(); calendar = @(); errors = @() }
try {
  $ol = $null
  try { $ol = [Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application') } catch { $ol = $null }
  if ($null -eq $ol) { $ol = New-Object -ComObject Outlook.Application }
  $ns = $ol.GetNamespace('MAPI')
  $store = $null
  $want = $Mailbox.ToLower()
  foreach ($a in $ns.Accounts) {
    $addr = ''
    try { $addr = ([string]$a.SmtpAddress).ToLower() } catch { $addr = '' }
    if ($want -ne '' -and $addr -eq $want) { try { $store = $a.DeliveryStore } catch { $store = $null } }
  }
  foreach ($s in $ns.Stores) {
    $name = [string]$s.DisplayName
    $out.stores += $name
    if ($null -eq $store -and $want -ne '' -and $name.ToLower().Contains($want)) { $store = $s }
  }
  if ($null -eq $store) { $store = $ns.DefaultStore; $out.usedDefault = $true }
  $out.store = [string]$store.DisplayName

  $now = Get-Date
  $since = $now.AddHours(-$Hours)
  $old = $now.AddDays(-$OldDays)

  # Inbox: newest first; mail from the last day, plus older unread or flagged mail
  $items = $store.GetDefaultFolder(6).Items
  $items.Sort('[ReceivedTime]', $true)
  $n = 0
  $m = $items.GetFirst()
  while ($null -ne $m -and $n -lt 400) {
    $n++
    if ($m.Class -eq 43) {
      $rt = [DateTime]$m.ReceivedTime
      if ($rt -lt $old) { break }
      $flag = [int]$m.FlagStatus
      if ($rt -ge $since -or $m.UnRead -or $flag -eq 2) {
        $hdr = [string](Prop $m 'http://schemas.microsoft.com/mapi/proptag/0x007D001F')
        $verb = Prop $m 'http://schemas.microsoft.com/mapi/proptag/0x10810003'
        $v = 0
        if ($null -ne $verb) { $v = [int]$verb }
        $from = ''
        try { $from = [string]$m.SenderEmailAddress } catch { $from = '' }
        try { if ($m.SenderEmailType -eq 'EX') { $from = [string]$m.Sender.GetExchangeUser().PrimarySmtpAddress } } catch { }
        $bulk = $false
        if ($hdr -match '(?im)^(List-Unsubscribe|List-Id|Precedence:\s*(bulk|list|junk)|Auto-Submitted:\s*auto)') { $bulk = $true }
        $att = 0
        try { $att = [int]$m.Attachments.Count } catch { $att = 0 }
        $out.mail += @{
          'id' = [string]$m.EntryID; 'conv' = [string]$m.ConversationID; 'fromName' = Clip $m.SenderName 120; 'from' = Clip $from 160
          'to' = Clip $m.To 400; 'cc' = Clip $m.CC 400; 'subject' = Clip $m.Subject 200; 'at' = Iso $rt
          'unread' = [bool]$m.UnRead; 'flag' = $flag; 'due' = Iso $m.TaskDueDate; 'importance' = [int]$m.Importance
          'verb' = $v; 'bulk' = $bulk; 'body' = Clip $m.Body 700; 'attach' = $att
        }
      }
    }
    $m = $items.GetNext()
  }

  # Sent items: to tell which mails were already answered
  try {
    $sent = $store.GetDefaultFolder(5).Items
    $sent.Sort('[SentOn]', $true)
    $n = 0
    $m = $sent.GetFirst()
    while ($null -ne $m -and $n -lt 400) {
      $n++
      if ($m.Class -eq 43) {
        $so = [DateTime]$m.SentOn
        if ($so -lt $old) { break }
        $out.sent += @{ 'conv' = [string]$m.ConversationID; 'subject' = Clip $m.Subject 200; 'to' = Clip $m.To 400; 'at' = Iso $so }
      }
      $m = $sent.GetNext()
    }
  } catch { $out.errors += ('sent: ' + $_.Exception.Message) }

  # Calendar: today and the next days (repeating meetings included)
  try {
    $cal = $null
    try { $cal = $store.GetDefaultFolder(9) } catch { $cal = $null }
    if ($null -eq $cal) { $cal = $ns.GetDefaultFolder(9) }
    $start = $now.Date
    $end = $start.AddDays($AheadDays + 1)
    $ci = $cal.Items
    $ci.Sort('[Start]')
    $ci.IncludeRecurrences = $true
    # (assigned directly, never returned from a function: PowerShell would try to list every repeat)
    $r = $null
    try { $r = $ci.Restrict("[Start] < '" + $end.ToString('g') + "' AND [End] > '" + $start.ToString('g') + "'") } catch { $r = $null }
    if ($null -eq $r) {
      $inv = [Globalization.CultureInfo]::InvariantCulture
      try { $r = $ci.Restrict("[Start] < '" + $end.ToString('MM/dd/yyyy hh:mm tt', $inv) + "' AND [End] > '" + $start.ToString('MM/dd/yyyy hh:mm tt', $inv) + "'") } catch { $r = $null }
    }
    if ($null -ne $r) {
      $n = 0
      $a = $r.GetFirst()
      while ($null -ne $a -and $n -lt 100) {
        $n++
        if ($a.Class -eq 26) {
          $as = [DateTime]$a.Start
          if ($as -ge $end) { break }
          $online = $false
          $txt = ([string]$a.Location) + ' ' + (Clip $a.Body 3000)
          if ($txt -match '(?i)teams\.microsoft\.com|zoom\.us|meet\.google\.com|webex\.com') { $online = $true }
          $out.calendar += @{
            'id' = ([string]$a.GlobalAppointmentID) + '|' + (Iso $as); 'start' = Iso $as; 'end' = Iso $a.End; 'allDay' = [bool]$a.AllDayEvent
            'title' = Clip $a.Subject 200; 'where' = Clip $a.Location 160; 'who' = Clip $a.RequiredAttendees 500; 'organizer' = Clip $a.Organizer 120
            'online' = $online; 'status' = [int]$a.MeetingStatus
          }
        }
        $a = $r.GetNext()
      }
    } else { $out.errors += 'calendar: the date filter was not accepted' }
  } catch { $out.errors += ('calendar: ' + $_.Exception.Message) }
} catch {
  $out.ok = $false
  $out.error = $_.Exception.Message
}
# Plain ASCII on the way out (other letters as JSON escapes), whatever the console code page
$json = $out | ConvertTo-Json -Depth 5 -Compress
$bs = [string][char]92
$esc = [Text.RegularExpressions.MatchEvaluator]{ param($mm) $bs + 'u' + ([int][char]$mm.Value[0]).ToString('x4') }
[Text.RegularExpressions.Regex]::Replace($json, '[^\x00-\x7F]', $esc)
`;

const MAILBOX_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

function readOutlook(app, mailbox) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ ok: false, error: 'Outlook classic can only be read on a Windows PC.' });
    if (mailbox && !MAILBOX_RE.test(mailbox)) return resolve({ ok: false, error: 'That mailbox address does not look right.' });
    const file = path.join(app.getPath('temp'), 'flamects-outlook-read.ps1');
    try { fs.writeFileSync(file, '\ufeff' + SCRIPT, 'utf8'); } catch (e) { return resolve({ ok: false, error: 'Could not prepare the Outlook reader: ' + e.message }); }
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-Mailbox', mailbox || ''],
      { windowsHide: true, timeout: 150000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const text = String(stdout || '').replace(/^\ufeff/, '').trim();
        const start = text.indexOf('{');
        if (start >= 0) {
          let data = null;
          try { data = JSON.parse(text.slice(start)); } catch (e) { data = null; }
          if (data) {
            if (data.ok === false && /80040154|class factory|not registered|Invalid class string/i.test(String(data.error || ''))) {
              data.error = 'Outlook classic was not found on this PC. (The new Outlook app cannot be read; open Outlook classic instead.)';
            }
            return resolve({ ok: true, data });
          }
        }
        const why = (err && err.killed) ? 'Outlook took too long to answer.' :
          (String(stderr || '').trim().split('\n')[0] || (err && err.message) || 'No answer from Outlook.');
        resolve({ ok: false, error: why.slice(0, 300) });
      });
  });
}

function registerOutlookIpc(ipcMain, { app, isTrusted }) {
  let busy = null;
  ipcMain.handle('flame:outlook-available', () => process.platform === 'win32');
  ipcMain.handle('flame:outlook-read', (e, mailbox) => {
    if (!isTrusted(e.sender)) return { ok: false, error: 'Not allowed.' };
    if (!busy) busy = readOutlook(app, String(mailbox || '').trim()).finally(() => { busy = null; });
    return busy;
  });
}

module.exports = { registerOutlookIpc, readOutlook, SCRIPT };
