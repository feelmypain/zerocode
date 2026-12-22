# Move to another computer

ZeroCode can write the data of one environment to a single file. Import that file on another
computer and you have the same threads, projects, and settings there.

## What moves

The file holds your threads with their messages, tool activity, and attachments, your projects,
scheduled tasks, and workflows, and ZeroCode's settings, keyboard shortcuts, themes, and saved SSH
hosts.

These stay behind:

- **Project folders.** Copy or clone them yourself, also those ZeroCode created under `~/.zerocode`.
  Copy a folder with its hidden `.git` folder to keep uncommitted work and the checkpoints of its
  threads.
- **Sign-ins and keys.** Provider accounts, API keys, saved secrets, and SSH private keys.
- **What belongs to one device.** Unsent drafts, browser sessions and screenshots, paired devices,
  linked computers, and preferences set in a web browser or the mobile app. The new computer keeps
  its own.

The file is not encrypted: anyone who has it can read your threads. Only import files you trust,
because their settings decide which programs ZeroCode runs.

## Export

1. Open **Settings → Maintenance → Move to another computer**. If you use several environments,
   choose one at the top of the page.
2. Select **Export**. Agents can keep working, but only what is saved by then is in the file.
3. Select **Download**, or **Save or share** in the mobile app. ZeroCode keeps its own copy for up
   to a day, or until you select **Delete**.

## Import

An import replaces the threads, projects, and settings on the computer. It does not merge them.

1. Install ZeroCode on the new computer, in the same version as on the old one or a newer one, and
   put your project folders in place.
2. Open **Settings → Maintenance → Move to another computer** there and select **Choose file**.
   Keep ZeroCode open until the file is sent.
3. Check where each project goes. ZeroCode suggests folders and marks the ones it cannot find.
   Select **Change**, or the project itself in the mobile app, to pick another. Without a folder a
   project still brings its threads, but agents cannot work in it until the folder exists.
4. Select **Import and restart**. Agents running on this computer stop. If you started the server
   by hand, stop it and start it again when ZeroCode asks you to.

Then sign in to your providers and turn on the scheduled tasks and workflows you want. They are off
after an import, so nothing runs on both computers. Tasks that start through a webhook need a new
address.

Work that was going on during the export is stopped, and queued messages wait until you send them.
The first message in an imported thread starts a new provider session with
[context from the conversation](./portable-handoffs.md).

## Switch back

The data an import replaced stays on the computer, with its saved API keys. Under **Replaced
data**, select **Switch back** to use it again, or **Delete** to free the disk space.

Only one such copy is kept: the next import deletes it and keeps the data it replaces instead. If
you imported the wrong file, switch back before you import the right one.

## From the command line

On the old computer, also while ZeroCode is running:

```sh
zerocode export
```

On the new one, after quitting the desktop app or a server you started by hand:

```sh
zerocode import zerocode-export-2026-12-22.sqlite.zst
```

The import shows every project, asks for the folders it cannot find, and changes nothing until you
confirm. An installed background service is paused for it and started again afterwards.

In a script, name the folders that differ and confirm with `--yes`:

```sh
zerocode import export.sqlite.zst --folder "/Users/me/shop=/home/me/shop" --yes
```

`zerocode import --undo` switches back to the replaced data. Use `--base-dir` for a different data
directory.
