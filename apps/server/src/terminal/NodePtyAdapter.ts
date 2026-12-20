import * as NodePtyAdapter from "@zerocode/shared/NodePtyAdapter";

export const NodePtyModuleLoaderRef = NodePtyAdapter.NodePtyModuleLoaderRef;
export const layer = NodePtyAdapter.layer(import.meta.url);
