# SSH hosts

Open **SSH hosts** in the sidebar, command palette or mobile home screen to get a
shell on a server. You only need SSH running there. To run projects and agents on
that server too, see [Desktop-managed SSH](./remote-access.md#desktop-managed-ssh).

## Connect for the first time

1. Choose where the connection starts. **This computer** on desktop and **This
   device** on mobile connect directly. **Via** uses a [connected ZeroCode
   machine](./remote-access.md) and its network. Browsers always use a machine.
   Choose one you trust with your credentials. Hosts, keys and trusted server
   identities stay with the selected machine or device.
2. Enter an address such as `sam@example.com` or `ssh -p 2222 sam@example.com`.
   Check the username and port. The usual port is 22.
3. Choose a password, a saved SSH key or the system SSH agent where available.
   Choose **Connect once** to try it or **Save and connect** to keep the host.
4. Compare the server fingerprint with one from your hosting panel or
   administrator before accepting it. Enter passwords only in the sign-in prompt.

If a fingerprint changes, stop and check why. After confirming a replacement,
disconnect all sessions to that address and port, edit the host and reset trust.
Check the new fingerprint when you reconnect.

Use **New group** to organize hosts. Deleting a group moves its hosts to
**Ungrouped**. Leaving a terminal view keeps a live session available.
**Disconnect** ends it. **Reconnect** starts a fresh shell.

## Import saved hosts

Open **SSH hosts → Hosts → Import hosts**. The machine or device selected under
**Connect from** is where the hosts will be saved.

- **Scan machine** looks on the selected computer for PuTTY sessions, MobaXterm
  bookmarks and existing Termius exports. In a browser or when using **Via**,
  this scans the connected computer. It runs only when you ask.
- **Scan Termius** reads the open Termius app on a Windows computer. To use it
  from a phone, choose **Via** and select that computer first.
- **Choose files** reads exports on the device in your hands, including a phone.
  You can select multiple files. Only the host details you confirm are sent to
  the selected machine.

| Source    | What to use                                                                                                                                                                                                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PuTTY     | Scan the Windows account that saved the sessions, or choose a registry export of the PuTTY Sessions key (a .reg file). On Linux and macOS, scan or choose individual PuTTY session files.                                                                                                 |
| MobaXterm | Scan the installed edition or choose MobaXterm.ini or a .mxtsessions export. Folder paths become groups such as **Team / Staging**.                                                                                                                                                       |
| Termius   | Choose an exported OpenSSH config or a CSV with an address column. Optional columns include label, username, port and group. The scan checks your home folder, Documents and Downloads for termius/sshconfig, termius.csv and termius-hosts.csv. ZeroCode never opens your Termius vault. |

Review the addresses, enter a username for any hosts missing one, then choose
**Import selected**. An existing host with the same address, port and username
is skipped. You can run the import again without overwriting existing profiles.
For large libraries, import up to 500 hosts and 4 MB at a time.

Importing leaves the original sessions untouched and opens no connections.
Passwords, keys, trusted fingerprints, commands and tunnels stay out of the
import. Edit a host to choose a key or use the password prompt on first login.
Check the fingerprint before trusting each server.

### Import directly from Termius on Windows

1. Unlock Termius and open **Hosts**. Finish editing, then select an SSH host
   with a unique label so **Host Details** is visible.
2. In ZeroCode, choose **Scan Termius**. Leave the Termius window open and
   let ZeroCode select each visible host in turn. It reads the label, address,
   SSH port, username when shown, and parent group. It restores the original
   selection when finished.
3. Check the preview and choose **Import selected**. For additional hosts,
   scroll or open another group and scan again. Filter the list to separate
   hosts that share a label.

The scan uses the Windows accessibility interface in the same signed-in desktop
session. It works with the English **Hosts** view in Termius 10.4.1 and leaves
the encrypted vault alone. If the button is missing, check that **Connect from**
points to the Windows computer where you use Termius. You can also use **Choose
files** on any platform with an existing SSH config or CSV.

## Set up key-based sign-in

Choose **Keys → Generate key pair**, name the key and set a passphrase. Keep
the default Ed25519 unless your server needs another type. You can also import
an existing key directly on desktop or mobile. Eligible desktop keys support
encrypted backups.

Use **Copy public key** to add it in your hosting panel. If you can already
sign in to a Unix server, choose **Install public key** in the terminal menu.
Keep that session open while ZeroCode tests a second login. Once it works, edit
the saved host to use the key. To revoke access, remove the public key from the
server. Deleting the local key alone leaves the server entry in place.

## Check connection security

Open **Connection details** to inspect the SSH exchange, cipher and server
fingerprint. When available, **Require post-quantum exchange** still works with
an Ed25519 sign-in key. **Strict hybrid** also requires hybrid server and sign-in
keys. Direct mobile connections use **Automatic**. Choose a capable ZeroCode
machine if you need a specific policy.

## Ask an agent for help

In a connected chat, try “Save sam@example.com as Staging.” Review the host
and choose how to sign in privately. Saving a host grants no terminal access.
Keep private keys and passphrases out of chat.

Open SSH from that chat and use **Explain selection** to share an excerpt. For
live help, attach the terminal to the chat. Each action needs separate approval,
including reading output. Approve a command only at an empty shell prompt.
Sending it doesn’t confirm success.

Typing in the terminal or choosing **Stop AI control** ends sharing. A running
command can continue. These approvals cover the SSH integration. Full-access
agents can also use system tools on their own machine.
