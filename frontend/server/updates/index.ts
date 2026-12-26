import path from 'node:path';
import { MONOLITH_VERSION } from '../config.ts';
import { monasPackageDriver } from './monasDriver.ts';
import {
  LegacyShUpdateUnsupportedError,
  MONAS_ENGINE_ENABLED,
  UnsupportedUpdatePackageError,
} from './monasSpec.ts';
import type { UpdateFormatDescriptor, UpdatePackageDriver } from './types.ts';

export * from './types.ts';
export * from './monasSpec.ts';
export * from './monasDriver.ts';
export * from './monasBuilder.ts';
export * from './shDriver.ts';

export function resolveUpdateDriverForFilename(filename: string): UpdatePackageDriver {
  const ext = path.extname(String(filename || '').trim()).toLowerCase();
  if (ext === '.sh') {
    throw new LegacyShUpdateUnsupportedError();
  }
  if (ext !== '.monas') {
    throw new UnsupportedUpdatePackageError();
  }
  return monasPackageDriver;
}

export function getUpdateArchitectureSummary(): {
  currentVersion: string;
  activeExtension: '.monas';
  formats: UpdateFormatDescriptor[];
} {
  return {
    currentVersion: MONOLITH_VERSION,
    activeExtension: '.monas',
    formats: [
      {
        id: 'monas',
        extension: '.monas',
        label: 'MONAS Structured Package (.monas)',
        active: MONAS_ENGINE_ENABLED,
        plannedVersion: null,
        executionModel: 'monolith_structured_package',
      },
      {
        id: 'legacy_sh',
        extension: '.sh',
        label: 'MONOLITH Initial Installer (.sh)',
        active: false,
        plannedVersion: null,
        executionModel: 'bash_self_extracting',
      },
    ],
  };
}
