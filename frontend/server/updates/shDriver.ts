import { LegacyShUpdateUnsupportedError } from './monasSpec.ts';
import type { UpdateApplyResult, UpdatePackageDriver, VerifiedUpdateMetadata } from './types.ts';

export const shPackageDriver: UpdatePackageDriver = {
  id: 'legacy_sh',
  extension: '.sh',
  active: false,

  async verifyPackage(_packagePath: string, _extractDir: string): Promise<VerifiedUpdateMetadata> {
    throw new LegacyShUpdateUnsupportedError();
  },

  async applyPackage(
    _extractDir: string,
    _targetBackendDir: string,
    _targetFrontendDir: string | null
  ): Promise<UpdateApplyResult> {
    throw new LegacyShUpdateUnsupportedError();
  },
};
