import type { SshGroup, SshHost } from "@zerocode/contracts/ssh";
import { T, useGT } from "gt-react";
import {
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  PencilIcon,
  PlusIcon,
  StarIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SshGroupDialog } from "./SshControls";
import { SshHostImport } from "./SshHostImport";
import { groupSshHosts, sshAddress } from "./sshWorkspace.logic";
import { reportSshError, type SshWorkspace } from "./useSshWorkspace";

export function SshLibrary({
  workspace,
  activeId,
  edit,
  connect,
  remove,
}: {
  workspace: SshWorkspace;
  activeId?: string | undefined;
  edit: (host?: SshHost) => void;
  connect: (host: SshHost) => void;
  remove: (id: string) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [groupDialog, setGroupDialog] = useState<SshGroup | "new">();
  const [dragged, setDragged] = useState<string>();
  const [hovered, setHovered] = useState<string>();
  const { catalog } = workspace;
  const grouped = groupSshHosts(catalog, query);
  const destroy = async (item: SshHost | SshGroup) => {
    const isHost = "hostname" in item;
    if (
      !(await requestConfirmDialog(
        isHost
          ? gt("Remove {name} from the saved hosts? Open sessions will stay connected.", {
              name: item.label,
            })
          : gt("Delete {name}? Its hosts move to Ungrouped and keep their credentials.", {
              name: item.name,
            }),
        { variant: "destructive", confirmLabel: isHost ? gt("Remove host") : gt("Delete group") },
      ))
    )
      return;
    await workspace.change({ type: isHost ? "deleteHost" : "deleteGroup", id: item.id });
    if (isHost) remove(item.id);
  };
  const save = (host: SshHost) =>
    void workspace.change({ type: "saveHost", host }).catch(reportSshError);
  const recent = catalog.hosts
    .filter((host) => host.lastUsedAt)
    .toSorted((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""))
    .slice(0, 3);
  return (
    <>
      <div className="flex items-center justify-between gap-2 p-3 pb-0">
        <Button size="sm" onClick={() => edit()}>
          <PlusIcon />
          <T>New host</T>
        </Button>
        <Button variant="ghost-muted" size="sm" onClick={() => setGroupDialog("new")}>
          <FolderPlusIcon />
          <T>New group</T>
        </Button>
      </div>
      <div className="grid gap-2 p-3">
        <SshHostImport workspace={workspace} onImported={() => setQuery("")} />
        <Input
          type="search"
          size="sm"
          aria-label={gt("Search SSH hosts")}
          placeholder={gt("Search hosts and groups")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {!query && recent.length > 0 && (
          <div className="mb-3 grid gap-1">
            <h3 className="px-2 text-xs font-medium text-muted-foreground">
              <T>Recently used</T>
            </h3>
            {recent.map((host) => (
              <Button
                variant="ghost"
                size="sm"
                key={host.id}
                onClick={() => connect(host)}
                aria-label={gt("Connect to {address}", { address: sshAddress(host) })}
              >
                <TerminalIcon />
                <span className="min-w-0 flex-1 truncate text-start">{host.label}</span>
                {host.production && (
                  <Badge variant="warning" size="sm">
                    <T>Production</T>
                  </Badge>
                )}
              </Button>
            ))}
          </div>
        )}
        {!grouped.length && (
          <p className="p-2 text-sm text-muted-foreground">
            <T>No hosts match your search.</T>
          </p>
        )}
        {grouped.map(({ group, hosts }) => {
          const section = group?.id ?? "";
          return (
            <section
              key={section}
              className={cn("mb-2 rounded-lg", hovered === section && "bg-accent ring-1 ring-ring")}
              onDragOver={(event) => {
                if (dragged) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setHovered(section);
                }
              }}
              onDragLeave={(event) => {
                if (
                  !(event.relatedTarget instanceof Node) ||
                  !event.currentTarget.contains(event.relatedTarget)
                )
                  setHovered(undefined);
              }}
              onDrop={(event) => {
                if (!dragged) return;
                event.preventDefault();
                setDragged(undefined);
                setHovered(undefined);
                const host = catalog.hosts.find((item) => item.id === dragged);
                if (host && host.groupId !== group?.id) save({ ...host, groupId: group?.id });
              }}
            >
              <div className="flex min-h-7 items-center gap-1.5 ps-2 pe-1 text-xs text-muted-foreground">
                <FolderIcon className="size-3.5 shrink-0" />
                <h3 className="min-w-0 flex-1 truncate font-medium">
                  {group?.name ?? gt("Ungrouped")}
                </h3>
                <span className="tabular-nums">{hosts.length}</span>
                {group && (
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt("Manage {name}", { name: group.name })}
                        />
                      }
                    >
                      <EllipsisIcon />
                    </MenuTrigger>
                    <MenuPopup align="end">
                      <MenuItem onClick={() => setGroupDialog(group)}>
                        <T>Rename group</T>
                      </MenuItem>
                      <MenuItem
                        variant="destructive"
                        onClick={() => void destroy(group).catch(reportSshError)}
                      >
                        <T>Delete group</T>
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                )}
              </div>
              {hosts.map((host) => (
                <div
                  key={host.id}
                  className={cn(
                    "flex items-center gap-1 rounded-lg pe-1 hover:bg-accent",
                    activeId === host.id && "bg-accent",
                  )}
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("application/x-zerocode-ssh-host", host.id);
                    setDragged(host.id);
                  }}
                  onDragEnd={() => {
                    setDragged(undefined);
                    setHovered(undefined);
                  }}
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 cursor-pointer rounded-lg px-2 py-2 text-start focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    aria-label={gt("Connect to {address}", { address: sshAddress(host) })}

                    onClick={() => connect(host)}
                  >
                    <span className="flex items-center gap-1 text-sm font-medium">
                      {host.favorite && (
                        <StarIcon className="size-3.5 shrink-0 fill-current text-warning" />
                      )}
                      <span className="truncate">{host.label}</span>
                      {host.production && (
                        <Badge variant="warning" size="sm">
                          <T>Production</T>
                        </Badge>
                      )}
                    </span>
                    <span
                      className="mt-0.5 block truncate text-start font-mono text-xs text-muted-foreground"
                      dir="ltr"
                    >
                      {sshAddress(host)}
                    </span>
                  </button>
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          aria-label={gt("Manage {name}", { name: host.label })}
                        />
                      }
                    >
                      <EllipsisIcon />
                    </MenuTrigger>
                    <MenuPopup align="end">
                      <MenuItem onClick={() => connect(host)}>
                        <TerminalIcon />
                        <T>Connect</T>
                      </MenuItem>
                      <MenuItem onClick={() => edit(host)}>
                        <PencilIcon />
                        <T>Edit host</T>
                      </MenuItem>
                      <MenuItem onClick={() => save({ ...host, favorite: !host.favorite })}>
                        <StarIcon />
                        {host.favorite ? gt("Remove from favorites") : gt("Add to favorites")}
                      </MenuItem>
                      <MenuSub>
                        <MenuSubTrigger>
                          <FolderIcon />
                          <T>Move to group</T>
                        </MenuSubTrigger>
                        <MenuSubPopup>
                          <MenuItem
                            disabled={!host.groupId}
                            onClick={() => save({ ...host, groupId: undefined })}
                          >
                            <T>Ungrouped</T>
                          </MenuItem>
                          {catalog.groups.map((destination) => (
                            <MenuItem
                              key={destination.id}
                              disabled={host.groupId === destination.id}
                              onClick={() => save({ ...host, groupId: destination.id })}
                            >
                              {destination.name}
                            </MenuItem>
                          ))}
                        </MenuSubPopup>
                      </MenuSub>
                      <MenuSeparator />
                      <MenuItem
                        variant="destructive"
                        onClick={() => void destroy(host).catch(reportSshError)}
                      >
                        <T>Remove host</T>
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                </div>
              ))}
              {!hosts.length && (
                <p className="px-2 py-2 text-xs leading-relaxed text-muted-foreground">
                  {catalog.hosts.length
                    ? gt("Drop a host here or move it from the host menu.")
                    : gt("Saved hosts will appear here.")}
                </p>
              )}
            </section>
          );
        })}
      </div>
      {groupDialog && (
        <SshGroupDialog
          workspace={workspace}
          group={groupDialog === "new" ? undefined : groupDialog}
          onClose={() => setGroupDialog(undefined)}
        />
      )}
    </>
  );
}
