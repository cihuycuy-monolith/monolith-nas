export type UpdatePackageFormatId = 'legacy_sh' | 'monas';

export type MonasContainerFlavor = 'encrypted_v1' | 'legacy_v1';

export interface VerifiedUpdateMetadata {
  format: UpdatePackageFormatId;
  containerFlavor?: MonasContainerFlavor;
  version: string;
  entriesCount: number;
}

export interface UpdateFormatDescriptor {
  id: UpdatePackageFormatId;
  extension: '.sh' | '.monas';
  label: string;
  active: boolean;
  plannedVersion: string | null;
  executionModel: 'bash_self_extracting' | 'monolith_structured_package';
}

export interface UpdateApplyResult {
  version: string;
  helperSynced: boolean;
  powerHelperReady: boolean;
  rebootTriggered?: boolean;
  helperNote?: string;
}

export interface UpdateStatusSnapshot {
  status: 'idle' | 'running' | 'completed' | 'failed';
  phase: string;
  progress: number;
  targetVersion?: string;
  message: string;
  rebooting?: boolean;
  error?: string | null;
  updatedAt: string;
}

export type MonasInstructionType =
  | 'sync_application_tree'
  | 'install_system_helper'
  | 'install_storage_helper'
  | 'install_update_helper'
  | 'install_docker_helper'
  | 'sync_sudoers_policy'
  | 'update_systemd_unit'
  | 'build_frontend'
  | 'restart_service';

export interface MonasInstruction {
  op: MonasInstructionType;
  target?: string;
  sha256?: string;
  mode?: string;
}

export interface MonasManifestV1 {
  format: 'monas';
  formatVersion: 1;
  targetOs: 'debian-13';
  minFromVersion: string;
  targetVersion: string;
  createdAt: string;
  payloadSha256: string;
  instructions: MonasInstruction[];
}

export interface MonasEncryptedManifestV1 {
  format: 'monas';
  formatVersion: 2;
  packageType: 'monolith_encrypted_v1';
  version: string;
  targetOs: 'debian-13';
  createdAt: string;
  instructions?: MonasInstructionType[];
}

export interface VerifyPackageOptions {
  currentVersion?: string;
  onProgress?: (progress: number, phase: string, message: string) => void;
}

export interface ApplyPackageOptions {
  skipNpmBuild?: boolean;
  syncHostPrivileges?: boolean;
  testRootfsDir?: string;
  onProgress?: (progress: number, phase: string, message: string) => void;
}

export interface UpdatePackageDriver {
  readonly id: UpdatePackageFormatId;
  readonly extension: '.sh' | '.monas';
  readonly active: boolean;
  verifyPackage(
    packagePath: string,
    extractDir: string,
    options?: VerifyPackageOptions
  ): Promise<VerifiedUpdateMetadata>;
  applyPackage(
    extractDir: string,
    targetBackendDir: string,
    targetFrontendDir: string | null,
    options?: ApplyPackageOptions
  ): Promise<UpdateApplyResult>;
}
