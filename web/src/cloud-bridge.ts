import type {CloudWorkspace} from "./cloud-workspace";
import type {CloudAccess} from './cloud-scopes';

/** Workbench retains sole ownership of pending form edits and their validation. */
export const cloudBridge: {
  workspace: CloudWorkspace | null;
  active: boolean;
  access?: CloudAccess;
  prepare: () => Promise<boolean>;
  hasEdits: () => boolean;
  canTransfer: () => boolean;
  refresh: () => void;
} = {workspace: null, active: true, prepare: async () => false, hasEdits: () => false, canTransfer: () => false, refresh: () => {}};
